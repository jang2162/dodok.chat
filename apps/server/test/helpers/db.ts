import { createHash } from "node:crypto";
import type { QueryResultRow } from "pg";
import pg from "pg";
import { afterAll, afterEach, beforeEach, inject, onTestFinished } from "vitest";
import { createOrgDb, type Db } from "../../src/db/client";
import { openPg } from "../../src/db/pg";
import { DEFAULT_ORG_ID } from "../../src/default-org";
import { loose } from "../../scripts/loose-db";
import { cloneDatabase, dropDatabase } from "./pg";

/** 시험이 쓰는 DB 하나. 서버는 운영처럼 권한이 좁은 로그인으로 붙고, 시험이 직접 볼 때는 슈퍼유저로 본다 */
type Opened = { admin: string; serve: string; client: pg.Client | undefined; close: (() => Promise<void>)[] };

const { setTimeout: realSetTimeout, setImmediate: realSetImmediate } = globalThis;
const live = new Set<Db>();
const opened = new Map<string, Opened>();
/** 이 시험에서 만든 것 — 끝나면 지운다. `beforeAll` 에서 만든 것은 파일이 끝날 때 지운다 */
let inTest: Set<string> | undefined;

async function drop(serve: string): Promise<void> {
  const db = opened.get(serve);
  if (!db) return;
  opened.delete(serve);
  for (const l of live) if (urls.get(l.pg) === serve) live.delete(l);
  for (const [path, url] of byPath) if (url === serve) byPath.delete(path);
  await Promise.allSettled([...db.close.map((close) => close()), db.client?.end()]);
  await dropDatabase(db.admin);
}

/** vitest.config.ts 의 setupFiles 가 부른다 */
export function dropDatabasesAfterTests(): void {
  beforeEach(() => void (inTest = new Set()));
  afterEach(async () => {
    const mine = [...(inTest ?? [])];
    inTest = undefined;
    for (const url of mine) await drop(url);
  });
  afterAll(async () => {
    for (const url of Array.from(opened.keys())) await drop(url);
  });
}

export { loose };

/** 스키마까지 올린 새 DB 의 서버용 주소(DATABASE_URL) */
export async function newDatabaseUrl(): Promise<string> {
  const shared = inject("testDb");
  if (!shared)
    throw new Error("시험용 PostgreSQL 이 없다 — 저장소 루트에서 bash scripts/test-db.sh 를 먼저 돌린다");
  const admin = await cloneDatabase(shared.template);
  const url = new URL(admin);
  url.username = shared.login.name;
  url.password = shared.login.password;
  opened.set(url.href, { admin, serve: url.href, client: undefined, close: [] });
  inTest?.add(url.href);
  return url.href;
}

const byPath = new Map<string, string>();
/** 재부팅을 흉내 내는 시험 — 같은 이름이면 같은 DB */
export async function databaseUrlFor(name: string): Promise<string> {
  const known = byPath.get(name);
  if (known !== undefined) return known;
  const url = await newDatabaseUrl();
  byPath.set(name, url);
  return url;
}

/** 다음 `databaseUrlFor` 가 새 DB 를 주게 */
export const forgetDatabase = (name: string): void => void byPath.delete(name);

/** 새 DB 와 거기 붙은 조직의 DB. 닫지 않아도 시험이 끝나면 닫힌다 */
export async function newTestDb(orgId: string = DEFAULT_ORG_ID): Promise<Db> {
  return connect(await newDatabaseUrl(), orgId);
}

/** 앱이 `DODOK_DB_PATH` 에 같은 이름을 주고 뜰 DB 를 먼저 채울 때 */
export const openTestDb = async (name: string): Promise<Db> =>
  connect(await databaseUrlFor(name), DEFAULT_ORG_ID);

function connect(url: string, orgId: string): Db {
  // 제한 시간을 걸지 않는다 — 가짜 시계를 돌리면 도는 질의가 시간 초과로 끊긴다
  const handle = openPg({ url, poolMax: 3 }, { limits: false });
  // 놀고 있는 연결을 닫는 타이머를 두지 않는다 — 「타이머가 없다」를 보는 시험이 센다
  handle.pool.options.idleTimeoutMillis = 0;
  opened.get(url)?.close.push(() => handle.close());
  const db = loose(createOrgDb(handle, orgId));
  urls.set(db.pg, url);
  live.add(db);
  return db;
}

const orgs = new WeakMap<object, Map<string, Db>>();
/** 같은 DB 의 그 조직 — 한 조직의 DB 로는 다른 조직에 쓸 수 없다(RLS) */
export function inOrg(db: Db, orgId: string): Db {
  if (orgId === db.orgId) return db;
  const known = orgs.get(db.pg) ?? new Map<string, Db>();
  orgs.set(db.pg, known);
  const found = known.get(orgId) ?? loose(createOrgDb(db.pg, orgId));
  known.set(orgId, found);
  return found;
}

const urls = new WeakMap<object, string>();
/** 서버가 쥔 `Db` — 시험의 `app.db` 는 이것을 감싼 사본이라, 서버가 부르는 것을 지켜보려면 이쪽을 봐야 한다 */
const served = new WeakMap<object, Db>();
/** 앱을 띄운 헬퍼가 감싸기 전의 것으로 부른다 — rawSql 과 lineUp 이 그 DB 를 찾게 */
export function rememberDatabase(db: Db, url: string): void {
  urls.set(db.pg, url);
  served.set(db.pg, db);
}

/** 정책과 권한을 거치지 않고 본다. `$1` 로 값을 준다 */
export const rawSql = <R extends QueryResultRow = QueryResultRow>(
  db: Db,
  text: string,
  values: unknown[] = [],
): Promise<R[]> => asAdmin<R>(urls.get(db.pg) ?? "", text, values);

/** 앱을 띄우는 도중처럼 `Db` 가 아직 없을 때 — `DODOK_DB_PATH` 에 준 이름으로 찾는다 */
export const peekSql = <R extends QueryResultRow>(
  name: string,
  text: string,
  values: unknown[] = [],
): Promise<R[]> => asAdmin<R>(byPath.get(name) ?? "", text, values);

async function asAdmin<R extends QueryResultRow>(url: string, text: string, values: unknown[]): Promise<R[]> {
  const entry = opened.get(url);
  if (!entry) throw new Error("이 시험이 만든 DB 가 아니다");
  if (!entry.client) {
    entry.client = new pg.Client({
      connectionString: entry.admin,
      // count(*) 를 수로 읽는다
      types: { getTypeParser: (oid, format) => (oid === 20 ? Number : pg.types.getTypeParser(oid, format)) },
    });
    entry.client.on("error", () => {});
    await entry.client.connect();
  }
  return (await entry.client.query<R>(text, values)).rows;
}

/** 풀을 닫았는가 — `app.close()` 의 마지막 단계다 */
export const isClosed = (db: Db): boolean => (db.pg.pool as pg.Pool & { ended: boolean }).ended;

/** PostgreSQL 로 나간 문장을 적는다. 부른 뒤의 것만 — 끝나면 `restore` 를 부른다 */
export function watchQueries(): { texts: string[]; restore(): void } {
  const texts: string[] = [];
  // core 가 쓰는 pg 는 이 파일의 것과 다른 사본일 수 있다
  const probe = openPg({ url: "postgres://unused@127.0.0.1:1/unused", poolMax: 1 }, { limits: false });
  const proto = (probe.pool as unknown as { Client: typeof pg.Client }).Client.prototype;
  void probe.close();
  const real = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const [q] = args as [string | { text?: string }];
    texts.push(typeof q === "string" ? q : (q?.text ?? ""));
    return (real as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof real;
  return { texts, restore: () => void (proto.query = real) };
}

/** 이 서버가 DB 를 잃은 것처럼 — 새 질의가 모두 실패한다 */
export function breakDb(db: Db): void {
  const fail = async () => {
    throw new Error("connection lost");
  };
  Object.assign(db.pg.pool, { connect: fail, query: fail });
}

/** 질의를 수백 번 넘게 차례로 하는 시험의 제한 시간 — 왕복 하나가 몇 ms 라 머신이 바쁘면 기본 5초를 넘는다 */
export const MANY_ROUND_TRIPS_MS = 60_000;

/** 시험의 이름 붙은 ID(「g1」)를 늘 같은 UUID 로 — 열이 `uuid` 라 아무 글자나 넣을 수 없다 */
export function tid(name: string): string {
  const h = createHash("sha256").update(name).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** 띄워 놓은 일까지 끝나기를 기다린다 — 한 구역이 다음 구역을 이어 띄우므로 몇 번 되풀이한다 */
export async function quiet(db: Db): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => realSetImmediate(resolve));
    // 구역 안에서 부르면(시험의 대역) 자기 구역이 끝나기를 기다리게 된다
    if (!db.inside()) await db.idle();
  }
}

/**
 * 구역의 줄을 붙잡는다 — 돌려준 것을 부를 때까지 뒤에 온 일은 줄에 서기만 한다. 줄에 선 사이 타이머가 울리는 순서를 만들 때.
 * 붙잡은 동안에는 `vi.advanceTimersByTime`(동기)으로 시계를 돌린다 — Async 는 줄이 비기를 기다린다
 */
export function holdLine(db: Db): () => Promise<void> {
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  db.later(
    async () => gate,
    (err) => {
      throw err;
    },
  );
  return async () => {
    open();
    await quiet(db);
  };
}

/**
 * 구역의 줄을 붙잡고 일을 정한 차례로 세운다 — 얼마 동안 기다리는 대신 줄에 선 것을 보고 다음으로 간다.
 * REST 요청은 줄을 두 번 선다(역할 확인, 처리기). 처리기의 차례를 정하려면 `times` 를 2 로 준다
 */
export async function lineUp(appDb: Db) {
  const db = served.get(appDb.pg) ?? appDb;
  // 이미 돌던 일이 서는 것을 세우려는 일로 세지 않게
  await quiet(db);
  const real = db.section;
  let stood = 0;
  let seen = () => {};
  db.section = (work) => {
    const result = real(work);
    stood++;
    seen();
    return result;
  };
  /** 줄 끝에 막는 구역을 하나 세운다 */
  const block = () => {
    let free!: () => void;
    const gate = new Promise<void>((resolve) => (free = resolve));
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    void real(async () => {
      enter();
      await gate;
    });
    return { entered, free };
  };
  let head = block();
  const free = () => {
    db.section = real;
    head.free();
  };
  // 시험이 도중에 실패해도 줄을 막은 채 두지 않는다 — 앱을 함께 쓰는 뒤의 시험이 모두 멈춘다
  onTestFinished(free);
  await head.entered;
  return {
    /** 일을 시작하고, 그 일이 `times` 번째로 줄에 설 때까지 기다린다. 앞의 것들은 지나가게 한다 */
    async stand<T>(work: () => Promise<T>, times = 1): Promise<{ done: Promise<T> }> {
      const from = stood;
      const done = work();
      for (let n = 1; ; n++) {
        while (stood < from + n) await new Promise<void>((resolve) => (seen = resolve));
        if (n === times) return { done };
        const next = block();
        head.free();
        head = next;
        await head.entered;
      }
    },
    free,
  };
}

/** 가짜 시계를 돌린 뒤 그 때문에 시작된 구역이 끝나기를 기다린다 — DB 의 답은 진짜 시간에 온다 */
export async function settleDbs(): Promise<void> {
  const deadline = new Promise<void>((resolve) => realSetTimeout(resolve, 1_000).unref());
  for (const db of live) await Promise.race([quiet(db), deadline]);
}

/** 그 DB 의 슈퍼유저 주소 — 시험이 직접 옮기기를 돌릴 때 */
export const adminUrlOf = (serveUrl: string): string => opened.get(serveUrl)?.admin ?? "";

/** 그 이름의 DB 에 든 모든 줄을 글자로 — 비밀이 저장되지 않았는지 볼 때 */
export async function dumpText(name: string): Promise<string> {
  const tables = await peekSql<{ t: string }>(
    name,
    "SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public'",
  );
  const out: string[] = [];
  for (const { t } of tables)
    out.push(
      ...(await peekSql<{ row: string }>(name, `SELECT x::text AS row FROM ${t} x`)).map((r) => r.row),
    );
  return out.join("\n");
}
