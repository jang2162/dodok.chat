import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "better-sqlite3";

/** 가짜 시계를 쓰는 시험에서도 감시가 돌게, 그리고 감시가 그 시계를 건드리지 않게 불러올 때의 것을 쥔다 */
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

/** 구역 하나가 이만큼 길면 안에서 바깥 일(네트워크·다른 구역)을 기다리는 것이다 — 그동안 모두가 멈춘다 */
export const SLOW_SECTION_MS = 10_000;

type Scope = {
  /** 어느 줄의 구역인가 — 시험은 연결을 여럿 연다 */
  line: object;
  /** 자리를 비웠다가 다시 줄을 선다(released) */
  leave(): () => Promise<void>;
  follow<T>(work: () => T): T;
  open: boolean;
  /** 0 이면 트랜잭션 밖 — 문장마다 저장된다 */
  depth: number;
  after: (() => void)[];
};

const current = new AsyncLocalStorage<Scope | undefined>();

/**
 * 바깥 일(어댑터·네트워크·파일·비밀번호 해시)을 기다리는 동안 구역을 비운다 — 시작은 구역 안에서 하고, 끝나면 줄 뒤에 다시 서서 이어
 * 돈다. 돌아온 뒤에는 그사이 상태가 바뀌었을 수 있다. 구역 밖에서 부르면 그냥 한다. 트랜잭션 안에서는 쓸 수 없다. `next` 면 `work` 가
 * 곧바로 여는 구역이 줄의 맨 앞에 선다 — 저장한 글의 라우팅처럼 사이에 아무도 끼면 안 되지만 오래 걸려도 줄을 막으면 안 되는 일
 */
export async function released<T>(work: () => Promise<T> | T, opts: { next?: boolean } = {}): Promise<T> {
  const scope = current.getStore();
  if (!scope?.open) return work();
  if (scope.depth > 0) throw new Error("트랜잭션 안에서 바깥 일을 기다릴 수 없다");
  const started = (async () => (opts.next ? scope.follow(work) : current.run(undefined, work)))();
  started.catch(() => {}); // 거절은 아래에서 받는다 — 다시 줄을 서는 사이 「처리 안 된 거절」 로 세지 않게
  const back = scope.leave();
  try {
    return await started;
  } finally {
    await back();
  }
}

export type Sections = {
  /**
   * 끼어들 수 없는 구간 하나 — 한 번에 하나만 돌고, 부른 순서대로 선다. 안에서 다시 부르면 그 구역을 이어 쓴다. 트랜잭션이 아니다:
   * 던져도 이미 쓴 것은 남는다(되돌려야 하면 `tx`). 안에서 어댑터·네트워크·다른 구역의 일을 기다리지 않는다 — 서로 기다리면 풀리지 않는다
   */
  section<T>(work: () => Promise<T>): Promise<T>;
  /** 트랜잭션 하나이자 구역 하나. 던지면 되돌린다. 안에서 다시 부르면 안쪽만 되돌릴 수 있는 저장점이다 */
  tx<T>(work: () => Promise<T>): Promise<T>;
  /** 저장된 뒤에 할 일(소켓으로 보내기) — 되돌리면 하지 않는다. 트랜잭션 밖이면 바로 한다. 순서는 저장된 순서와 같다 */
  afterCommit(work: () => void): void;
  /**
   * 지금 구역에 바로 이어 돌 일을 띄운다 — `work` 가 곧바로 여는 구역은 줄의 맨 앞에 선다(여럿이면 띄운 순서대로). 사이에 아무도 끼지 않으면서도, `work` 가 구역
   * 밖에서 오래 걸릴 때 줄을 막지 않는다. 지금 구역 안에서 그 결과를 기다리지 않는다(서로 기다린다)
   */
  follow<T>(work: () => T): T;
  /** 줄 뒤에 세우고 기다리지 않는다 — 타이머·이벤트처럼 받아 줄 사람이 없는 일. 던지면 `failed` 로 간다 */
  later(work: () => Promise<unknown>, failed: (err: unknown) => void): void;
  /** 구역 안에서 시작하지만 그 구역에 들지 않는 일 — 기다리지 않고 띄우는 일(`void send()`)이 남의 구역에 섞이지 않게 */
  detached<T>(work: () => T): T;
  /** 문장 하나를 지금 보내도 되는가 — 열린 구역 안이면 참 */
  inside(): boolean;
  /** 줄이 빌 때까지. 시험과 종료가 쓴다 */
  idle(): Promise<void>;
  /** 오래 걸리는 구역을 알린다 — 어디서 들어갔는지의 스택과 함께 */
  onSlow(report: (entered: Error) => void): void;
};

/**
 * 연결 하나를 줄 세운다. better-sqlite3 가 동기라 `await` 없이 이어지던 코드는 아무도 끼어들 수 없었다. 그 성질을 비동기에서도
 * 지키는 것이 구역이다. 조직이 여럿이 되면 조직마다 하나씩 둔다
 */
export function createSections(sqlite: Database): Sections {
  const line: (() => void)[] = [];
  /** 줄 앞쪽에서 이어 띄운(follow) 일의 수 — 뒤에 이어 띄운 것은 이들 다음에 선다 */
  let ahead = 0;
  let busy = false;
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

  async function section<T>(work: () => Promise<T>): Promise<T> {
    if (openScope()) return work();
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
      depth: 0,
      after: [],
      follow,
      leave() {
        scope.open = false;
        realClearTimeout(watch);
        leave();
        return async () => {
          await enter();
          scope.open = true;
          watch = watched();
        };
      },
    };
    try {
      return await current.run(scope, work);
    } finally {
      realClearTimeout(watch);
      scope.open = false;
      leave();
    }
  }

  function tx<T>(work: () => Promise<T>): Promise<T> {
    return section(async () => {
      const scope = openScope() as Scope;
      const depth = scope.depth;
      const kept = scope.after.length;
      sqlite.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT sp${depth}`);
      scope.depth = depth + 1;
      let result: T;
      try {
        result = await work();
        sqlite.exec(depth === 0 ? "COMMIT" : `RELEASE sp${depth}`);
      } catch (err) {
        scope.depth = depth;
        scope.after.length = kept;
        // 큰 오류(디스크 가득 등)는 SQLite 가 이미 되돌렸다 — 다시 되돌리다 원래 오류를 덮지 않게
        if (sqlite.open && sqlite.inTransaction)
          sqlite.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO sp${depth}; RELEASE sp${depth}`);
        throw err;
      }
      scope.depth = depth;
      if (depth === 0) for (const after of scope.after.splice(0)) after();
      return result;
    });
  }

  return {
    section,
    tx,
    afterCommit(work) {
      const scope = openScope();
      if (scope && scope.depth > 0) scope.after.push(work);
      else work();
    },
    follow,
    later(work, failed) {
      current.run(undefined, () => section(work)).catch(failed);
    },
    detached: (work) => current.run(undefined, work),
    inside: () => openScope() !== undefined,
    async idle() {
      do await current.run(undefined, () => section(async () => {}));
      while (busy);
    },
    onSlow(report) {
      slow = report;
    },
  };
}
