import { getDbMode, withTenantClient, type DbMode } from "@sillplate/db";
import type { PoolClient, QueryConfig, QueryResult } from "pg";
import type { Pg } from "./pg";

/** 조직 하나의 열린 트랜잭션 — 연결 하나를 쥐고 있다. 끝은 둘 중 하나를 한 번 부른다 */
export type TenantTx = {
  query(query: QueryConfig | string, values?: unknown[]): Promise<QueryResult>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
};

/**
 * core 의 `withTenantClient` 로 조직의 트랜잭션을 연다. DB 역할과 `app.org_id` 는 core 만 정한다 — 이 앱의 코드는 `SET ROLE` 도 `app.org_id` 도
 * 쓰지 않는다. `withTenantClient` 는 콜백이 끝날 때 커밋하므로, 끝낼 때까지 풀리지 않는 약속을 콜백으로 준다
 */
export function createTenantOpener(pg: Pg, orgId: string): () => Promise<TenantTx> {
  let known: DbMode | undefined;
  /** 한 번 정해지면 바뀌지 않는다. DB 에 닿지 못했으면 다음에 다시 묻는다 */
  const dbMode = async (): Promise<DbMode> => {
    known ??= (await getDbMode(pg.pool)) ?? undefined;
    if (known === undefined) throw new Error("DB 모드가 없습니다. dodok-server migrate를 먼저 실행하세요");
    return known;
  };
  return async () => {
    const mode = await dbMode();
    const undone = new Error("rollback");
    const ready = Promise.withResolvers<PoolClient>();
    const end = Promise.withResolvers<void>();
    const finished = withTenantClient(
      pg.pool,
      orgId,
      async (client) => {
        ready.resolve(client);
        await end.promise;
      },
      mode,
    );
    finished.catch(ready.reject);
    const client = await ready.promise;
    return {
      query: (query, values) =>
        typeof query === "string" ? client.query(query, values) : client.query(query, values as never),
      commit: async () => {
        end.resolve();
        await finished;
      },
      rollback: async () => {
        end.reject(undone);
        await finished.catch((err: unknown) => {
          if (err !== undone) throw err;
        });
      },
    };
  };
}
