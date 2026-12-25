import { createDb as createCoreDb, type DbHandle } from "@sillplate/db";

export type DatabaseConfig = { url: string; poolMax: number };
export type Pg = DbHandle;

/**
 * PostgreSQL 연결 풀. 연결을 15초, 질의를 30초 안에 얻지 못하면 실패한다 — 제한이 없으면 DB 가 멈췄을 때 요청이 끝없이 쌓인다.
 * 마이그레이션과 옮기기는 오래 걸릴 수 있어 `limits: false` 로 연다(core 도 제한이 있는 풀을 거절한다)
 */
export function openPg(
  config: DatabaseConfig,
  opts: { limits?: boolean; onError?: (err: Error) => void } = {},
): Pg {
  return createCoreDb(
    { DATABASE_URL: config.url, DATABASE_POOL_MAX: config.poolMax },
    {
      ...(opts.onError === undefined ? {} : { onError: opts.onError }),
      connectionTimeoutMs: 15_000,
      ...(opts.limits === false ? {} : { queryTimeoutMs: 30_000 }),
    },
  );
}
