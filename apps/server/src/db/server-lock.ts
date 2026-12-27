import { acquireServerLock, ServerLockedError } from "@sillplate/db/lock";
import type { ServerLock } from "@sillplate/db/lock";
import type { Pg } from "./pg";

/** 앞 서버가 내려가는 동안 기다려 주는 시간 — 컨테이너를 바꿀 때 둘이 잠깐 겹친다 */
export const SERVER_LOCK_WAIT_MS = 60_000;
/** 이 앱의 잠금 이름. 바꾸지 않는다 — 바꾸면 옛 버전과 새 버전의 서버가 서로를 모르고 함께 돈다 */
export const SERVER_LOCK_KEY = "dodok-server:serve";

export class ServerLockError extends Error {
  override name = "ServerLockError";
  constructor() {
    super("같은 DB로 실행 중인 dodok 서버가 있습니다. 먼저 실행한 서버를 중지한 뒤 다시 시작하세요.");
  }
}

/**
 * 한 DB 에 서버 하나 — 구역의 줄(section.ts)과 메모리의 런 상태가 프로세스 안에만 있어, 둘이 함께 돌면 서로의 런을 끝내고 순서를 어긴다.
 * 연결 하나를 서버가 사는 동안 쥔다. 그 연결이 끊기면(DB 재시작) 다시 잡고, 그사이 다른 서버가 잡았으면 `onTaken` 을 부른다
 */
export async function lockServer(
  pg: Pg,
  opts: { waitMs?: number; onTaken: (err: Error) => void },
): Promise<ServerLock> {
  try {
    return await acquireServerLock(pg.pool, {
      key: SERVER_LOCK_KEY,
      waitMs: opts.waitMs ?? SERVER_LOCK_WAIT_MS,
      onTaken: () => opts.onTaken(new ServerLockError()),
    });
  } catch (err) {
    throw err instanceof ServerLockedError ? new ServerLockError() : err;
  }
}
