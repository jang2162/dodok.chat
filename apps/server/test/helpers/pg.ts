import { createTestDatabase } from "@sillplate/testing";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { openPg, type Pg } from "../../src/db/pg";
import { grantAppLogin, migratePg } from "../../src/db/pg-migrate";

/** 시험용 PostgreSQL 17 의 슈퍼유저 주소. 띄우는 법: `bash scripts/test-db.sh`(저장소 루트) */
const SERVER = process.env.TEST_DATABASE_URL ?? "postgres://postgres:dodok-test@127.0.0.1:55417/postgres";

export type TestDb = { url: string; pg: Pg; drop(): Promise<void> };

async function admin<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: SERVER, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
  } catch (err) {
    throw new Error(
      "시험용 PostgreSQL 에 붙지 못했다 — 저장소 루트에서 bash scripts/test-db.sh 를 먼저 돌린다",
      {
        cause: err,
      },
    );
  }
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** 이 시험만 쓰는 빈 DB. `drop` 으로 지운다. `owner` 를 주면 그 로그인의 것이고 그 로그인으로 붙는다 */
export async function createDatabase(owner?: { name: string; password: string }): Promise<TestDb> {
  await admin(async () => {});
  const url = new URL(await createTestDatabase(SERVER));
  const name = url.pathname.slice(1);
  if (owner) {
    await admin((c) => c.query(`ALTER DATABASE ${name} OWNER TO ${owner.name}`));
    url.username = owner.name;
    url.password = owner.password;
  }
  return attach(url);
}

function attach(url: URL): TestDb {
  const name = url.pathname.slice(1);
  const db = openPg({ url: url.href, poolMax: 4 }, { limits: false });
  return {
    url: url.href,
    pg: db,
    drop: async () => {
      await db.close();
      await admin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`));
    },
  };
}

/** 스키마까지 올린 DB 하나를 본으로 두고 복제한다 — 시험마다 마이그레이션을 돌리지 않는다. 본에는 붙지 않는다(붙어 있으면 복제가 안 된다) */
export async function createTemplate(): Promise<{ clone(): Promise<TestDb>; drop(): Promise<void> }> {
  const base = await createDatabase();
  await migratePg(base.pg, { sqliteFile: ":memory:" });
  await base.pg.close();
  const template = new URL(base.url).pathname.slice(1);
  return {
    clone: async () => {
      const name = `test_${randomBytes(8).toString("hex")}`;
      await admin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${template}`));
      const url = new URL(base.url);
      url.pathname = `/${name}`;
      return attach(url);
    },
    drop: () => admin((c) => c.query(`DROP DATABASE ${template} WITH (FORCE)`)).then(() => {}),
  };
}

/** 슈퍼유저가 아닌 로그인 — 역할은 서버 전체에 남으므로 `drop` 으로 치운다(그 로그인의 DB 를 지운 뒤에) */
export async function createLogin(): Promise<{ name: string; password: string; drop(): Promise<void> }> {
  const name = `test_${randomBytes(8).toString("hex")}`;
  const password = randomBytes(16).toString("hex");
  await admin((c) => c.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`));
  return { name, password, drop: () => admin((c) => c.query(`DROP ROLE ${name}`)).then(() => {}) };
}

/** 운영처럼 서버 전용 로그인으로 붙는 풀 — `withTenant` 를 빠뜨린 질의가 권한 오류로 드러난다 */
export async function appLogin(db: TestDb): Promise<{ pg: Pg; name: string; close(): Promise<void> }> {
  const name = `test_app_${randomBytes(8).toString("hex")}`;
  const password = randomBytes(16).toString("hex");
  await grantAppLogin(db.pg, name, password);
  const url = new URL(db.url);
  url.username = name;
  url.password = password;
  const app = openPg({ url: url.href, poolMax: 4 });
  return {
    pg: app,
    name,
    close: async () => {
      await app.close();
      await db.pg.pool.query(`DROP OWNED BY ${name}`);
      await db.pg.pool.query(`DROP ROLE ${name}`);
    },
  };
}
