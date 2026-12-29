import { AsyncLocalStorage } from "node:async_hooks";
import type { QueryConfig, QueryResult } from "pg";
import type { TenantTx } from "./tenant-tx";

/** 가짜 시계를 쓰는 시험에서도 감시가 돌게, 그리고 감시가 그 시계를 건드리지 않게 불러올 때의 것을 쥔다 */
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

/** 구역 하나가 이만큼 길면 안에서 바깥 일(네트워크·다른 구역)을 기다리는 것이다 — 그동안 그 조직의 모두가 멈춘다 */
export const SLOW_SECTION_MS = 10_000;

type Scope = {
  /** 어느 줄의 구역인가 — 조직마다 줄이 다르다 */
  line: object;
  open: boolean;
  /** 첫 질의가 열고, 구역이 끝나거나 자리를 비울 때 커밋한다. 질의가 없으면 열지 않는다 */
  tx: Promise<TenantTx> | undefined;
  /** 앞 질의가 끝난 뒤에 다음을 보낸다 — 연결 하나는 한 번에 하나만 한다 */
  last: Promise<unknown>;
  /** 아직 끝나지 않은 질의의 수 */
  pending: number;
  /** 저장점의 깊이. 0 이면 `tx` 밖 */
  depth: number;
  /** DB 가 문장을 거절하면 그 트랜잭션은 저장점까지 되돌리기 전에는 아무것도 받지 않는다 — 그 오류 */
  broken: unknown;
  after: (() => void)[];
  /** 지금까지 쓴 것을 저장하고 저장된 뒤의 일을 한다 */
  flush(): Promise<void>;
  /** 자리를 비웠다가 다시 줄을 선다(released) */
  leave(): () => Promise<void>;
  follow<T>(work: () => T): T;
};

const current = new AsyncLocalStorage<Scope | undefined>();

/**
 * 바깥 일(어댑터·네트워크·파일·비밀번호 해시·로그인 DB)을 기다리는 동안 구역을 비운다. 지금까지 쓴 것을 먼저 저장하고, 끝나면 줄 뒤에 다시
 * 서서 이어 돈다. 돌아온 뒤에는 그사이 상태가 바뀌었을 수 있다. 구역 밖에서 부르면 그냥 한다. `tx` 안에서는 쓸 수 없다. `next` 면
 * `work` 가 곧바로 여는 구역이 줄의 맨 앞에 선다 — 저장한 글의 라우팅처럼 사이에 아무도 끼면 안 되지만 오래 걸려도 줄을 막으면 안 되는 일
 */
export async function released<T>(work: () => Promise<T> | T, opts: { next?: boolean } = {}): Promise<T> {
  const scope = current.getStore();
  if (!scope?.open) return work();
  if (scope.depth > 0) throw new Error("트랜잭션 안에서 외부 작업을 기다릴 수 없습니다");
  await scope.flush();
  const outside = async () => await work();
  const started = opts.next ? scope.follow(outside) : current.run(undefined, outside);
  started.catch(() => {}); // 거절은 아래에서 받는다 — 다시 줄을 서는 사이 「처리 안 된 거절」 로 세지 않게
  const back = scope.leave();
  try {
    return await started;
  } finally {
    await back();
  }
}

/** 구역 안에서 시작하지만 그 구역에 들지 않는 일 — 기다리지 않고 띄우는 일(`void send()`)이 남의 트랜잭션에 섞이지 않게 */
export const detached = <T>(work: () => T): T => current.run(undefined, work);

export type Sections = {
  /**
   * 끼어들 수 없는 구간 하나 — 조직마다 한 번에 하나만 돌고, 부른 순서대로 선다. 안에서 다시 부르면 그 구역을 이어 쓴다. 안의 질의는
   * 트랜잭션 하나에 들고 구역이 끝날 때 저장된다. **던져도 이미 쓴 것은 저장된다**(되돌려야 하면 `tx`) — 쓴 것을 이미 알렸을 수 있다.
   * DB 가 거절한 문장이 있으면 모두 되돌리고 던진다. 안에서 어댑터·네트워크·다른 구역의 일을 기다리지 않는다 — 서로 기다리면 풀리지 않는다
   */
  section<T>(work: () => Promise<T>): Promise<T>;
  /** 함께 저장하거나 함께 되돌리는 묶음. 던지면(DB 의 거절도) 이 묶음만 되돌린다. 안에서 다시 부르면 안쪽만 되돌릴 수 있다 */
  tx<T>(work: () => Promise<T>): Promise<T>;
  /** 저장된 뒤에 할 일(소켓으로 보내기, 답하기) — 되돌리면 하지 않는다. 구역 밖이면 바로 한다. 순서는 저장된 순서와 같다 */
  afterCommit(work: () => void): void;
  /**
   * 지금 구역에 바로 이어 돌 일을 띄운다 — `work` 가 곧바로 여는 구역은 줄의 맨 앞에 선다(여럿이면 띄운 순서대로). 사이에 아무도 끼지 않으면서도, `work` 가 구역
   * 밖에서 오래 걸릴 때 줄을 막지 않는다. 지금 구역 안에서 그 결과를 기다리지 않는다(서로 기다린다)
   */
  follow<T>(work: () => T): T;
  /** 줄 뒤에 세우고 기다리지 않는다 — 타이머·이벤트처럼 받아 줄 사람이 없는 일. 던지면 `failed` 로 간다 */
  later(work: () => Promise<unknown>, failed: (err: unknown) => void): void;
  /** 모듈의 `detached` */
  detached<T>(work: () => T): T;
  /** 지금 구역의 트랜잭션으로 문장 하나를 보낸다. 구역 밖이면 던진다 */
  query(query: QueryConfig | string, values?: unknown[]): Promise<QueryResult>;
  /** 지금까지 쓴 것을 저장하고 저장된 뒤의 일을 한다 — 답을 보내기 직전에. 구역 밖이나 `tx` 안이면 아무 일도 없다 */
  commit(): Promise<void>;
  /** 열린 구역 안인가 */
  inside(): boolean;
  /** 줄이 빌 때까지. 바깥 일을 기다리느라 자리를 비운 구역은 기다리지 않는다. 시험과 종료가 쓴다 */
  idle(): Promise<void>;
  /** 오래 걸리는 구역을 알린다 — 어디서 들어갔는지의 스택과 함께 */
  onSlow(report: (entered: Error) => void): void;
};

/**
 * 조직 하나의 일을 줄 세운다. 서버는 한 DB 에 하나만 돈다(server-lock.ts) — 그래서 이 줄이 곧 잠금이고, 읽고 정한 뒤 쓰는 사이에 아무도
 * 끼어들지 않는다. 행 잠금으로 바꾸지 않은 까닭은 계획서 「동기에서 비동기로」 에 있다
 */
export function createSections(open: () => Promise<TenantTx>): Sections {
  const line: (() => void)[] = [];
  /** 줄 앞쪽에서 이어 띄운(follow) 일의 수 — 뒤에 이어 띄운 것은 이들 다음에 선다 */
  let ahead = 0;
  let busy = false;
  /**
   * 돌거나 줄을 선 구역의 수. 빌 때까지 기다리기만 하는 것(idle)은 세지 않는다 — 둘이 서로를 기다려 끝없이 돌지 않게. 자리를 비운
   * 구역(released)도 세지 않는다 — 언제 올지 모르는 바깥의 답을 종료가 기다리게 되고, 줄은 비어 있어 마이크로태스크로 헛돈다
   */
  let working = 0;
  let first = false;
  let slow: ((entered: Error) => void) | undefined;

  const openScope = (): Scope | undefined => {
    const scope = current.getStore();
    return scope?.open && scope.line === line ? scope : undefined;
  };

  async function enter(following = false): Promise<void> {
    if (busy)
      await new Promise<void>((resolve) => {
        if (following) line.splice(ahead++, 0, resolve);
        else line.push(resolve);
      });
    else busy = true;
  }
  /** 줄이 있으면 자리를 넘긴다(busy 는 그대로) — 풀었다 다시 잡으면 그 틈에 온 일이 새치기한다 */
  function leave(): void {
    const next = line.shift();
    if (ahead > 0) ahead--;
    if (next) next();
    else busy = false;
  }

  function follow<T>(work: () => T): T {
    first = true;
    try {
      return current.run(undefined, work);
    } finally {
      first = false;
    }
  }

  async function send(scope: Scope, query: QueryConfig | string, values?: unknown[]): Promise<QueryResult> {
    if (scope.broken !== undefined)
      throw new Error("이전 DB 오류로 되돌릴 구역에 문장을 더 보냈습니다", { cause: scope.broken });
    scope.tx ??= open();
    try {
      return await (await scope.tx).query(query, values);
    } catch (err) {
      scope.broken = err;
      throw err;
    }
  }
  /** 겹쳐 부른 질의(Promise.all)도 하나씩 보낸다 */
  function queued(scope: Scope, query: QueryConfig | string, values?: unknown[]): Promise<QueryResult> {
    scope.pending++;
    const result = scope.last.then(() => send(scope, query, values)).finally(() => scope.pending--);
    scope.last = result.catch(() => {});
    return result;
  }

  async function flush(scope: Scope): Promise<void> {
    await scope.last;
    const { tx, broken } = scope;
    const after = scope.after.splice(0);
    scope.tx = undefined;
    scope.broken = undefined;
    if (broken !== undefined) {
      // 여는 것부터 실패했으면 되돌릴 것도 없다
      const opened = await tx?.catch(() => undefined);
      await opened?.rollback().catch(() => {});
      throw broken;
    }
    if (tx) await (await tx).commit();
    for (const work of after) work();
  }

  /**
   * 저장하고 구역을 닫는다. 저장하는 사이 기다리지 않은 질의가 끼면 그것까지 저장한 뒤 닫는다 — 그냥 닫으면 그 질의가 연 트랜잭션을 끝낼
   * 사람이 없어 연결이 새고, 풀이 마르면 서버가 멈춘다
   */
  async function finish(scope: Scope): Promise<void> {
    do await flush(scope);
    while (scope.pending > 0 || scope.tx !== undefined);
    scope.open = false;
  }

  async function section<T>(work: () => Promise<T>): Promise<T> {
    if (openScope()) return work();
    working++;
    try {
      return await alone(work);
    } finally {
      working--;
    }
  }

  async function alone<T>(work: () => Promise<T>): Promise<T> {
    const entered = new Error("slow section");
    await enter(first);
    const watched = () => {
      const timer = realSetTimeout(() => slow?.(entered), SLOW_SECTION_MS);
      timer.unref?.();
      return timer;
    };
    let watch = watched();
    const scope: Scope = {
      line,
      open: true,
      tx: undefined,
      last: Promise.resolve(),
      pending: 0,
      depth: 0,
      broken: undefined,
      after: [],
      flush: () => flush(scope),
      follow,
      leave() {
        scope.open = false;
        realClearTimeout(watch);
        working--;
        leave();
        return async () => {
          working++;
          await enter();
          scope.open = true;
          watch = watched();
        };
      },
    };
    try {
      let result: T;
      try {
        // 안에서 기다린다 — Drizzle 의 질의는 기다릴 때 나가므로, 돌려받아 밖에서 기다리면 구역 밖의 질의가 된다
        result = await current.run(scope, async () => await work());
      } catch (err) {
        // 던져도 쓴 것은 저장한다. 저장이나 되돌리기가 실패해도 일이 낸 오류를 앞세운다
        await finish(scope).catch(() => {});
        throw err;
      }
      await finish(scope);
      return result;
    } finally {
      realClearTimeout(watch);
      scope.open = false;
      leave();
    }
  }

  async function tx<T>(work: () => Promise<T>): Promise<T> {
    return section(async () => {
      const scope = openScope() as Scope;
      const { depth } = scope;
      const kept = scope.after.length;
      // 구역의 첫 일이면 저장점 없이 트랜잭션을 통째로 되돌린다 — 왕복 둘을 아낀다
      const whole = scope.tx === undefined;
      const point = `sp${depth}`;
      if (!whole) await queued(scope, `SAVEPOINT ${point}`);
      scope.depth = depth + 1;
      try {
        const result = await work();
        await scope.last;
        // 안에서 DB 오류를 삼켰으면 묶음이 온전하지 않다
        if (scope.broken !== undefined) throw scope.broken;
        if (!whole) await queued(scope, `RELEASE SAVEPOINT ${point}`);
        return result;
      } catch (err) {
        scope.after.length = kept;
        await scope.last;
        scope.broken = undefined;
        if (whole) {
          const opened = await scope.tx?.catch(() => undefined);
          scope.tx = undefined;
          await opened?.rollback().catch(() => {});
        } else {
          // 되돌리지 못하면(연결이 끊겼다) send 가 broken 으로 남겨 구역 전체를 되돌린다
          await queued(scope, `ROLLBACK TO SAVEPOINT ${point}; RELEASE SAVEPOINT ${point}`).catch(() => {});
        }
        throw err;
      } finally {
        scope.depth = depth;
      }
    });
  }

  return {
    section,
    tx,
    afterCommit(work) {
      const scope = openScope();
      if (scope) scope.after.push(work);
      else work();
    },
    follow,
    later(work, failed) {
      current.run(undefined, () => section(work)).catch(failed);
    },
    detached,
    async query(query, values) {
      const scope = openScope();
      if (!scope) throw new Error("구역 밖에서 질의했습니다. db.section 안에서 호출하세요");
      return queued(scope, query, values);
    },
    async commit() {
      const scope = openScope();
      if (scope?.depth === 0) await scope.flush();
    },
    inside: () => openScope() !== undefined,
    async idle() {
      do await current.run(undefined, () => alone(async () => {}));
      while (working > 0);
    },
    onSlow(report) {
      slow = report;
    },
  };
}
