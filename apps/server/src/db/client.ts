import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pg } from "./pg";
import * as schema from "./schema";
import { createSections, type Sections } from "./section";
import { createTenantOpener } from "./tenant-tx";

type Statements = Pick<
  NodePgDatabase<typeof schema>,
  "select" | "selectDistinct" | "insert" | "update" | "delete" | "execute"
>;

/**
 * 로그인(Better Auth)과 알림 받을 기기의 테이블 — 조직의 것이 아니라 RLS 가 없고, 조직의 트랜잭션에서는 권한이 없다. 문장마다 따로
 * 저장된다: 구역이 뒤에 되돌려져도 여기 쓴 것은 남는다
 */
export type LoginDb = NodePgDatabase<typeof schema>;

/**
 * 조직 하나의 DB. 질의는 모두 구역 안에서만 나가고 자기 조직의 줄만 보인다(RLS). `transaction` 은 없다 — `tx` 를 쓴다: Drizzle 의
 * `transaction()` 은 이 연결에서 바깥 트랜잭션을 먼저 커밋해 조직까지 풀어 버린다
 */
export type Db = Statements &
  Omit<Sections, "tx"> & {
    readonly orgId: string;
    readonly login: LoginDb;
    /** 연결 풀 — 상태 확인과 종료만 쓴다. 조직의 질의는 구역으로만 나간다 */
    readonly pg: Pg;
    tx<T>(work: (tx: Db) => Promise<T>): Promise<T>;
  };
/** 트랜잭션 안팎 어디서나 쓰는 쿼리 함수의 첫 인자 타입 */
export type DbOrTx = Db;

export function createOrgDb(pg: Pg, orgId: string): Db {
  const { tx, ...sections } = createSections(createTenantOpener(pg, orgId));
  const db: Db = {
    ...statementsOn(sections.query),
    ...sections,
    orgId,
    pg,
    login: drizzle(pg.pool, { schema }),
    tx: (work) => tx(() => work(db)),
  };
  return db;
}

/** 문장을 `query` 로 보내는 Drizzle — 시험이 구역 밖의 질의를 감쌀 때도 쓴다 */
export function statementsOn(query: Sections["query"]): Statements {
  const d = drizzle({ client: { query } as never, schema });
  return {
    select: d.select.bind(d) as Statements["select"],
    selectDistinct: d.selectDistinct.bind(d) as Statements["selectDistinct"],
    insert: d.insert.bind(d),
    update: d.update.bind(d),
    delete: d.delete.bind(d),
    execute: d.execute.bind(d),
  };
}

/** 첫 줄. 없으면 undefined */
export async function one<T>(rows: PromiseLike<T[]>): Promise<T | undefined> {
  return (await rows)[0];
}

/** 꼭 있는 한 줄 — 넣은 줄이나, 같은 구역에서 방금 읽은 줄을 고친 결과 */
export async function sole<T>(rows: PromiseLike<T[]>): Promise<T> {
  const row = (await rows)[0];
  if (row === undefined) throw new Error("반환된 행이 없습니다");
  return row;
}

/** 고치거나 지운 줄의 수 */
export async function changed(result: PromiseLike<{ rowCount: number | null }>): Promise<number> {
  return (await result).rowCount ?? 0;
}
