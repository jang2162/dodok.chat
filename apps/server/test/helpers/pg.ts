import { createTestDatabase } from "@sillplate/testing";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { openPg, type Pg } from "../../src/db/pg";
import { grantAppLogin, migratePg } from "../../src/db/pg-migrate";

/** 시험용 PostgreSQL 17 의 슈퍼유저 주소. 띄우는 법: `bash scripts/test-db.sh`(저장소 루트) */
const SERVER = process.env.TEST_DATABASE_URL ?? "postgres://postgres:dodok-test@127.0.0.1:55417/postgres";

export type TestDb = { url: string; pg: Pg; drop(): Promise<void> };

export class NoTestServer extends Error {}

async function admin<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: SERVER, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
  } catch (err) {
    throw new NoTestServer(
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

/** 끝내지 않은 트랜잭션을 쥔 연결의 수 — 앱의 로그인에는 다른 연결의 상태가 보이지 않는다 */
export const openTransactions = (database: string): Promise<number> =>
  admin(async (c) => {
    const { rows } = await c.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity where datname = $1 and state like 'idle in transaction%'`,
      [database],
    );
    return rows[0]?.n ?? 0;
  });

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

/**
 * 스키마까지 올린 DB 하나를 본으로 두고 복제한다 — 시험마다 마이그레이션을 돌리지 않는다. 본에는 붙지 않는다(붙어 있으면 복제가 안 된다).
 * `serve` 를 주면 서버 전용 로그인도 만들어 권한까지 본에 넣는다
 */
export async function createTemplate(serve?: {
  name: string;
  password: string;
}): Promise<{ name: string; clone(): Promise<TestDb>; drop(): Promise<void> }> {
  const base = await createDatabase();
  await migratePg(base.pg, { sqliteFile: ":memory:" });
  if (serve) await grantAppLogin(base.pg, serve.name, serve.password);
  await base.pg.close();
  const name = new URL(base.url).pathname.slice(1);
  return {
    name,
    clone: async () => attach(new URL(await cloneDatabase(name))),
    drop: () => admin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`)).then(() => {}),
  };
}

let shared: Promise<pg.Client> | undefined;
/** 복제와 지우기가 함께 쓰는 연결 — 시험마다 새로 붙지 않는다. 프로세스가 끝나면 닫힌다 */
const adminQuery = async (text: string): Promise<void> => {
  shared ??= (async () => {
    const client = new pg.Client({ connectionString: SERVER, connectionTimeoutMillis: 5_000 });
    client.on("error", () => (shared = undefined));
    await client.connect();
    return client;
  })();
  await (await shared).query(text);
};

/** 본을 베낀 DB 의 슈퍼유저 주소 */
export async function cloneDatabase(template: string): Promise<string> {
  // 본의 이름을 앞에 붙인다 — 시험이 끝날 때 남은 것을 이 실행의 것만 골라 치운다(dropClones)
  const name = `${template}_${randomBytes(6).toString("hex")}`;
  await adminQuery(`CREATE DATABASE ${name} TEMPLATE ${template} STRATEGY FILE_COPY`);
  const url = new URL(SERVER);
  url.pathname = `/${name}`;
  return url.href;
}

/** 그 본에서 베낀 것 가운데 남은 것(시간 초과로 끊긴 시험 등)을 지운다 */
export async function dropClones(template: string): Promise<void> {
  await admin(async (c) => {
    const { rows } = await c.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
      [`${template}_`],
    );
    for (const { datname } of rows) await c.query(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
  });
}

export const dropDatabase = (url: string): Promise<void> =>
  adminQuery(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);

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

createLogin.drop = (name: string): Promise<void> =>
  admin((c) => c.query(`DROP ROLE IF EXISTS ${name}`)).then(() => {});
