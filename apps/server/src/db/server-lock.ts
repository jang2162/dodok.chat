import type { PoolClient } from "pg";
import type { Pg } from "./pg";

/** 앞 서버가 내려가는 동안 기다려 주는 시간 — 컨테이너를 바꿀 때 둘이 잠깐 겹친다 */
export const SERVER_LOCK_WAIT_MS = 60_000;
const RETRY_MS = 500;
/** 이 앱의 자문 잠금 이름 — 같은 DB 를 쓰는 다른 것(core 의 마이그레이션)과 겹치지 않는다 */
const LOCK = "hashtextextended('dodok-server:serve', 0)";

export class ServerLockError extends Error {
  override name = "ServerLockError";
  constructor() {
    super("같은 DB로 실행 중인 dodok 서버가 있습니다. 먼저 실행한 서버를 중지한 뒤 다시 시작하세요.");
  }
}

export type ServerLock = { release(): Promise<void> };

/**
 * 한 DB 에 서버 하나 — 구역의 줄(section.ts)과 메모리의 런 상태가 프로세스 안에만 있어, 둘이 함께 돌면 서로의 런을 끝내고 순서를 어긴다.
 * 연결 하나를 서버가 사는 동안 쥔다. 그 연결이 끊기면(DB 재시작) 다시 잡고, 그사이 다른 서버가 잡았으면 `onLost` 를 부른다
 */
export async function acquireServerLock(
  pg: Pg,
  opts: { waitMs?: number; onLost: (err: Error) => void },
): Promise<ServerLock> {
  let client: PoolClient | undefined;
  /** 잠금을 쥔 연결의 서버 쪽 번호 */
  let pid: number | undefined;
  let released = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const tryLock = async (): Promise<boolean> => {
    const next = await pg.pool.connect();
    try {
      const { rows } = await next.query<{ ok: boolean; pid: number }>(
        `SELECT pg_try_advisory_lock(${LOCK}) AS ok, pg_backend_pid() AS pid`,
      );
      if (!rows[0]?.ok || released) {
        next.release(released);
        return false;
      }
      pid = rows[0].pid;
    } catch (err) {
      next.release(true);
      throw err;
    }
    client = next;
    next.once("error", () => {
      client = undefined;
      next.release(true);
      if (!released) relock();
    });
    return true;
  };
  /** 끊긴 내 연결을 DB 가 아직 치우지 않았다 — 끊는다는 말이 잠금을 놓기보다 먼저 온다 */
  const lingering = async (): Promise<boolean> =>
    ((await pg.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rowCount ?? 0) > 0;
  async function again(): Promise<void> {
    const mine = await lingering();
    if (await tryLock()) return;
    if (mine) throw new Error("끊긴 연결이 아직 잠금을 유지하고 있습니다");
    if (!released) opts.onLost(new ServerLockError());
  }
  function relock(): void {
    again().then(
      () => {},
      // DB 가 아직 안 떴거나 옛 연결을 치우는 중이다 — 다시 묻는다
      () => {
        if (released) return;
        retry = setTimeout(relock, RETRY_MS);
        retry.unref();
      },
    );
  }

  const until = Date.now() + (opts.waitMs ?? SERVER_LOCK_WAIT_MS);
  while (!(await tryLock())) {
    if (Date.now() >= until) throw new ServerLockError();
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
  return {
    async release() {
      released = true;
      clearTimeout(retry);
      const held = client;
      client = undefined;
      // 연결을 닫으면 잠금도 풀린다
      held?.release(true);
    },
  };
}
