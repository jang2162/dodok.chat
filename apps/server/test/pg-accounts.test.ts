/** 0.21 까지의 계정을 core 로 옮긴다 — 로그인이 끊기지 않고, 되돌렸다가 다시 올려도 잃는 것이 없어야 한다 */
import { authSource } from "@sillplate/auth";
import { coreDbSource, runMigrations } from "@sillplate/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as drizzleMigrate } from "drizzle-orm/node-postgres/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assertMigrated, migratePg } from "../src/db/pg-migrate";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { migrationsFolder } from "../src/runtime";
import { appLogin, createDatabase, createLogin, type TestDb } from "./helpers/pg";

/** 이 판이 더한 첫 마이그레이션 — 이 앞까지가 0.21 이다 */
const ADDED = "0018_login_sessions";
const OPTS = { sqliteFile: ":memory:" };
let dir: string;
let login: Awaited<ReturnType<typeof createLogin>>;
let db: TestDb;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "dodok-accounts-"));
  cpSync(migrationsFolder(), dir, { recursive: true });
  const file = join(dir, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex((e) => e.tag === ADDED);
  expect(at).toBeGreaterThan(0);
  writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
  // 자기 서버에 설치한 사람처럼 — 슈퍼유저가 아닌 소유자라 정책이 소유자에게도 걸린다
  login = await createLogin();
});
afterAll(async () => {
  await login?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** 0.21 의 `migrate` — core 와 그때까지의 파일만 안다 */
const migrateOld = (to: TestDb) =>
  runMigrations({
    pool: to.pg.pool,
    sources: [coreDbSource],
    service: {
      name: "dodok",
      migrate: ({ pool }) =>
        drizzleMigrate(drizzle(pool), {
          migrationsFolder: dir,
          migrationsSchema: "drizzle",
          migrationsTable: "__drizzle_migrations",
        }),
      pending: async () => 0,
    },
  });

/** 조직의 표에 넣는다 — 정책이 걸려 있어 조직 없이는 써지지 않는다 */
async function asOrg(text: string, values: unknown[] = []): Promise<void> {
  const client = await db.pg.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.org_id', $1, true)", [DEFAULT_ORG_ID]);
    await client.query(text, values);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
const q = async <R extends object>(text: string, values: unknown[] = []): Promise<R[]> =>
  (await db.pg.pool.query<R>(text, values)).rows;

type Person = {
  handle: string;
  email: string;
  role?: string;
  password?: string | null;
  inactive?: boolean;
  /** 가입하다 끊긴 사람 — 옛 로그인의 표에만 있다 */
  orphan?: boolean;
};
let order = 0;
async function join021(p: Person): Promise<string> {
  const id = uuidv7();
  const at = new Date(Date.UTC(2026, 8, 1) + ++order * 60_000);
  await q(
    `INSERT INTO public."user" (id, name, email, email_verified, created_at, updated_at) VALUES ($1, $2, $3, true, $4, $4)`,
    [id, p.handle, p.email, at],
  );
  if (p.password !== null)
    await q(
      "INSERT INTO public.account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES ($1, $2::text, 'credential', $2::uuid, $3, $4, $4)",
      [uuidv7(), id, p.password ?? `hash-${p.handle}`, at],
    );
  if (p.orphan) return id;
  await asOrg(
    "INSERT INTO users (org_id, id, handle, display_name, email, auth_provider, created_at) VALUES ($1, $2, $3, $3, $4, 'local', $5)",
    [DEFAULT_ORG_ID, id, p.handle, p.email, at],
  );
  await asOrg(
    "INSERT INTO memberships (id, org_id, user_id, role, deactivated_at) VALUES ($1, $2, $3, $4, $5)",
    [uuidv7(), DEFAULT_ORG_ID, id, p.role ?? "member", p.inactive ? at : null],
  );
  return id;
}
const oldPassword = (id: string, hash: string) =>
  q("UPDATE public.account SET password = $2 WHERE user_id = $1", [id, hash]);

type Core = {
  id: string;
  username: string;
  email: string;
  signIn: boolean;
  role: string;
  hash: string | null;
};
const core = (): Promise<Core[]> =>
  q<Core>(
    `SELECT u.id, u.username, u.email, u.email_sign_in AS "signIn", u.role, a.password AS hash FROM core."user" u
     LEFT JOIN core.account a ON a.user_id = u.id AND a.provider_id = 'credential' ORDER BY u.username COLLATE "C"`,
  );
const coreOf = async (id: string) => (await core()).find((u) => u.id === id);

let ids: Record<"owner" | "mia" | "jun" | "junho" | "twin" | "bare" | "gone" | "orphan", string>;
let log: string[];
const migrate = () => migratePg(db.pg, OPTS, (line) => void log.push(line));

afterEach(() => db?.drop());
beforeEach(async () => {
  log = [];
  db = await createDatabase(login);
  await migrateOld(db);
  await asOrg("INSERT INTO workspaces (org_id, name, created_at) VALUES ($1, '도독 팀', now())", [
    DEFAULT_ORG_ID,
  ]);
  ids = {
    owner: await join021({
      handle: "haru",
      email: "owner@dodok.local",
      role: "owner",
      password: "hash-token",
    }),
    mia: await join021({ handle: "mia", email: "mia@example.com" }),
    jun: await join021({ handle: "jun", email: "jun@example.com", role: "admin" }),
    junho: await join021({ handle: "준호", email: "junho@example.com" }),
    twin: await join021({ handle: "twin", email: "Mia@Example.com" }),
    bare: await join021({ handle: "bare", email: "bare@example.com", password: null }),
    gone: await join021({ handle: "gone", email: "gone@example.com", inactive: true }),
    orphan: await join021({ handle: "half", email: "half@example.com", orphan: true }),
  };
});

describe("처음 올린다", () => {
  it("같은 ID 와 저장된 해시로 옮기고, 소유자는 owner 로 들어온다", async () => {
    await migrate();
    expect(await coreOf(ids.owner)).toMatchObject({
      username: "owner",
      signIn: false,
      role: "admin",
      hash: "hash-token",
    });
    expect(await coreOf(ids.mia)).toEqual({
      id: ids.mia,
      username: "mia",
      email: "mia@example.com",
      signIn: true,
      role: "user",
      hash: "hash-mia",
    });
    expect(await coreOf(ids.jun)).toMatchObject({ username: "jun", role: "user" });
  });

  it("규칙에 맞지 않는 핸들이면 이메일의 앞부분이 이름이 된다 — 이메일로는 그대로 들어온다", async () => {
    await migrate();
    expect(await coreOf(ids.junho)).toMatchObject({
      username: "junho",
      email: "junho@example.com",
      signIn: true,
    });
  });

  it("대소문자만 다른 이메일은 먼저 만든 사람이 갖고, 누구인지 알린다. 이메일은 적지 않는다", async () => {
    await migrate();
    expect(await coreOf(ids.mia)).toMatchObject({ signIn: true });
    expect(await coreOf(ids.twin)).toMatchObject({ username: "twin", signIn: false, hash: "hash-twin" });
    const warning = log.filter((l) => l.includes(ids.twin));
    expect(warning).toHaveLength(1);
    expect(log.join("\n")).not.toMatch(/example\.com/i);
  });

  it("비밀번호가 없는 계정과 비활성 멤버도 옮긴다", async () => {
    await migrate();
    expect(await coreOf(ids.bare)).toMatchObject({ username: "bare", hash: null });
    expect(await coreOf(ids.gone)).toMatchObject({ username: "gone", hash: "hash-gone" });
  });

  it("가입하다 끊긴 사람은 옮기지 않는다", async () => {
    await migrate();
    expect(await coreOf(ids.orphan)).toBeUndefined();
    expect(await core()).toHaveLength(7);
  });

  it("첫 설정이 끝난 서버가 되고, 조직은 지금의 워크스페이스다", async () => {
    await migrate();
    expect(
      await q("SELECT setup_completed_at IS NOT NULL AS done, sign_in_policy FROM core.instance"),
    ).toEqual([{ done: true, sign_in_policy: "password" }]);
    expect(await q("SELECT id, name FROM core.organization")).toEqual([
      { id: DEFAULT_ORG_ID, name: "도독 팀" },
    ]);
    expect(await q("SELECT role, count(*)::int AS n FROM core.member GROUP BY role ORDER BY role")).toEqual([
      { role: "admin", n: 1 },
      { role: "member", n: 5 },
      { role: "owner", n: 1 },
    ]);
  });

  it("푸시 구독과 기기의 줄이 남고, 새 세션이 없어도 들어간다", async () => {
    const at = new Date();
    await q(
      "INSERT INTO public.session (id, token, user_id, expires_at, created_at, updated_at) VALUES ('s1', 't1', $1, now() + interval '1 day', $2, $2)",
      [ids.mia, at],
    );
    await q(
      `INSERT INTO push_subscriptions (id, user_id, session_id, endpoint, keys_json, created_at) VALUES ($1, $2, 's1', 'https://push.example/1', '{}', $3)`,
      [uuidv7(), ids.mia, at],
    );
    await migrate();
    expect(await q("SELECT session_id, login_session_id FROM push_subscriptions")).toEqual([
      { session_id: "s1", login_session_id: null },
    ]);
    // 새 세션에 묶은 줄은 옛 세션이 지워져도 남는다
    const [moved] = await q<{ id: string }>(
      "INSERT INTO core.session (id, user_id, token, expires_at) VALUES ($1, $2, 'x', now() + interval '1 day') RETURNING id",
      [uuidv7(), ids.mia],
    );
    await q("UPDATE push_subscriptions SET login_session_id = $1, session_id = NULL", [moved!.id]);
    await q("DELETE FROM public.session");
    expect(await q("SELECT 1 FROM push_subscriptions")).toHaveLength(1);
    await q("DELETE FROM core.session");
    expect(await q("SELECT 1 FROM push_subscriptions")).toHaveLength(0);
  });

  it("두 번 돌려도 같다", async () => {
    await migrate();
    const before = await core();
    await migrate();
    expect(await core()).toEqual(before);
  });

  it("계정이 없는 새 서버는 첫 설정을 기다린다", async () => {
    const fresh = await createDatabase(login);
    try {
      await migratePg(fresh.pg, OPTS);
      const { rows } = await fresh.pg.pool.query("SELECT setup_completed_at, adopted_at FROM core.instance");
      expect(rows).toEqual([{ setup_completed_at: null, adopted_at: null }]);
    } finally {
      await fresh.drop();
    }
  });
});

describe("중간에 꺼진다", () => {
  it("옮기다 실패하면 한 사람도 옮기지 않은 채 멈춘다", async () => {
    await q("CREATE SCHEMA probe");
    await q(
      `CREATE FUNCTION probe.boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'power cut'; END $$`,
    );
    // core 의 표는 migrate 가 만든다. 표가 생긴 뒤, 옮기기 앞에서 걸어 둔다
    await runMigrations({
      pool: db.pg.pool,
      sources: [coreDbSource, authSource],
    });
    await q(
      `CREATE TRIGGER boom BEFORE INSERT ON core."user" FOR EACH ROW WHEN (NEW.username = 'gone') EXECUTE FUNCTION probe.boom()`,
    );
    await expect(migrate()).rejects.toThrow("power cut");
    expect(await core()).toHaveLength(0);
    await q(`DROP TRIGGER boom ON core."user"`);
    await migrate();
    expect(await core()).toHaveLength(7);
  });
});

describe("앞 버전으로 되돌렸다가 다시 올린다", () => {
  it("소유자가 새로 정한 비밀번호가 옛 토큰으로 돌아가지 않는다", async () => {
    await migrate();
    await q("UPDATE core.account SET password = 'hash-new-words' WHERE user_id = $1", [ids.owner]);
    // 앞 버전은 뜰 때마다 소유자의 해시를 LOCAL_AUTH_TOKEN 으로 맞춘다. 해시는 매번 다른 글자다
    await oldPassword(ids.owner, "hash-token-again");
    await migrate();
    expect(await coreOf(ids.owner)).toMatchObject({ hash: "hash-new-words" });
  });

  it("그사이 바꾼 멤버의 비밀번호와 가입한 사람을 가져온다", async () => {
    await migrate();
    await oldPassword(ids.mia, "hash-changed-while-back");
    const late = await join021({ handle: "late", email: "late@example.com" });
    await migrate();
    expect(await coreOf(ids.mia)).toMatchObject({ hash: "hash-changed-while-back" });
    expect(await coreOf(late)).toMatchObject({ username: "late", hash: "hash-late", signIn: true });
  });

  it("앞 버전의 migrate 와 기동 검사가 새 DB 에서 그대로 통과한다", async () => {
    await migrate();
    await expect(migrateOld(db)).resolves.toBeDefined();
    await expect(assertMigrated(db.pg, { ...OPTS, dir })).resolves.toBeUndefined();
  });
});

describe("서버의 DB 로그인", () => {
  it("로그인의 표를 읽고 쓸 수 있고, 조직의 표는 여전히 직접 읽지 못한다", async () => {
    const admin = await createDatabase();
    try {
      await migratePg(admin.pg, OPTS);
      const app = await appLogin(admin);
      try {
        for (const table of ['core."user"', "core.session", "core.instance", "core.passkey", "core.member"])
          await expect(app.pg.pool.query(`SELECT 1 FROM ${table} LIMIT 1`), table).resolves.toBeDefined();
        await expect(assertMigrated(app.pg, OPTS)).resolves.toBeUndefined();
        await expect(app.pg.pool.query("SELECT 1 FROM memberships")).rejects.toMatchObject({ code: "42501" });
      } finally {
        await app.close();
      }
    } finally {
      await admin.drop();
    }
  });
});
