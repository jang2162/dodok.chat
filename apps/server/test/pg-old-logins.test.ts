/**
 * 0.21 까지의 로그인 표를 지우는 마이그레이션(0020). 계정을 옮기는 코드는 0.22.0 에만 있으므로, 거치지 않은 DB 에서는 아무것도 바꾸지 않고
 * 멈춰야 한다
 */
import { authSource } from "@sillplate/auth";
import { coreDbSource, MigrationError, runMigrations } from "@sillplate/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as drizzleMigrate } from "drizzle-orm/node-postgres/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runDbCommand } from "../src/db-cli";
import { assertMigrated, migratePg } from "../src/db/pg-migrate";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { migrationsFolder } from "../src/runtime";
import { testEnv } from "./helpers/env";
import { appLogin, createDatabase, createLogin, type TestDb } from "./helpers/pg";

const OPTS = { sqliteFile: ":memory:" };
const GO_FIRST = /0\.22\.0으로 먼저 올린 뒤/;
/** 그 버전이 모르는 첫 마이그레이션 */
const AFTER = { "0.21.0": "0018_login_sessions", "0.22.0": "0020_drop_old_logins" };
type Version = keyof typeof AFTER;
const dirs = {} as Record<Version, string>;
let login: Awaited<ReturnType<typeof createLogin>>;

beforeAll(async () => {
  for (const [version, tag] of Object.entries(AFTER) as [Version, string][]) {
    const dir = (dirs[version] = mkdtempSync(join(tmpdir(), "dodok-old-logins-")));
    cpSync(migrationsFolder(), dir, { recursive: true });
    const file = join(dir, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === tag);
    expect(at).toBeGreaterThan(0);
    writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
  }
  login = await createLogin();
});
afterAll(async () => {
  await login?.drop();
  for (const dir of Object.values(dirs)) rmSync(dir, { recursive: true, force: true });
});

const service = (dir: string) => ({
  name: "dodok",
  migrate: ({ pool }: { pool: TestDb["pg"]["pool"] }) =>
    drizzleMigrate(drizzle(pool), {
      migrationsFolder: dir,
      migrationsSchema: "drizzle",
      migrationsTable: "__drizzle_migrations",
    }),
  pending: async () => 0,
});
/** 그 버전의 `migrate`. 로그인의 새 표는 0.22.0 부터다 */
const migrateAs = (version: Version, db: TestDb) =>
  runMigrations({
    pool: db.pg.pool,
    sources: version === "0.21.0" ? [coreDbSource] : [coreDbSource, authSource],
    service: service(dirs[version]),
  });

// single 은 슈퍼유저가 아닌 소유자다 — 정책이 소유자에게도 걸려, 푸는 것을 빠뜨리면 사람이 한 줄도 보이지 않는다
describe.each(["roles", "single"] as const)("%s 모드", (mode) => {
  let db: TestDb;
  beforeEach(async () => void (db = await createDatabase(mode === "single" ? login : undefined)));
  afterEach(() => db?.drop());

  const q = async <R extends object>(text: string, values: unknown[] = []): Promise<R[]> =>
    (await db.pg.pool.query<R>(text, values)).rows;
  async function asOrg(text: string, values: unknown[] = []): Promise<void> {
    const client = await db.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [DEFAULT_ORG_ID]);
      await client.query(text, values);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  }

  type Person = { handle: string; role?: string; email?: string; orphan?: boolean; password?: string | null };
  /** 0.21 에서 가입한 사람 */
  async function joinOld({ handle, role = "member", orphan, ...p }: Person): Promise<string> {
    const id = uuidv7();
    const email = p.email ?? `${handle}@example.com`;
    await q(`INSERT INTO public."user" (id, name, email, updated_at) VALUES ($1, $2, $3, now())`, [
      id,
      handle,
      email,
    ]);
    if (p.password !== null)
      await q(
        `INSERT INTO public.account (id, account_id, provider_id, user_id, password, updated_at)
         VALUES ($1, $2::text, 'credential', $2::uuid, $3, now())`,
        [uuidv7(), id, p.password ?? `hash-${handle}`],
      );
    if (orphan) return id;
    await asOrg(
      "INSERT INTO users (org_id, id, handle, display_name, email, auth_provider, created_at) VALUES ($1, $2, $3, $3, $4, 'local', now())",
      [DEFAULT_ORG_ID, id, handle, email],
    );
    await asOrg("INSERT INTO memberships (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)", [
      uuidv7(),
      DEFAULT_ORG_ID,
      id,
      role,
    ]);
    return id;
  }
  /** 0.22.0 이 옮긴 줄 */
  async function move(id: string, name: string, hash: string | null = `hash-${name}`): Promise<void> {
    await q('INSERT INTO core."user" (id, username, name, email) VALUES ($1, $2, $2, $3)', [
      id,
      name,
      `${name}@example.com`,
    ]);
    if (hash !== null)
      await q(
        `INSERT INTO core.account (id, user_id, provider_id, account_id, password) VALUES ($1, $2::uuid, 'credential', $2::text, $3)`,
        [uuidv7(), id, hash],
      );
  }
  const session = async (userId: string): Promise<string> => {
    const id = uuidv7();
    await q(
      "INSERT INTO core.session (id, user_id, token, expires_at) VALUES ($1, $2, $3, now() + interval '9 days')",
      [id, userId, id],
    );
    return id;
  };
  /** 구조와 모든 줄. 무엇이든 바뀌면 달라진다 */
  async function everything(): Promise<Record<string, unknown>> {
    const tables = await q<{ t: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND n.nspname IN ('public', 'core', 'drizzle') ORDER BY 1`,
    );
    const out: Record<string, unknown> = {
      columns: await q(
        `SELECT table_schema, table_name, column_name, is_nullable FROM information_schema.columns
         WHERE table_schema IN ('public', 'core', 'drizzle') ORDER BY 1, 2, 3`,
      ),
      policies: await q("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class ORDER BY oid"),
    };
    // 정책이 걸린 표는 그 조직으로 읽는다
    const client = await db.pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [DEFAULT_ORG_ID]);
      for (const { t } of tables)
        out[t] = (await client.query(`SELECT x::text AS row FROM ${t} x ORDER BY 1`)).rows;
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    return out;
  }
  const refused = async () => {
    const before = await everything();
    await expect(migratePg(db.pg, OPTS)).rejects.toThrow(GO_FIRST);
    expect(await everything()).toEqual(before);
    await expect(assertMigrated(db.pg, OPTS)).rejects.toThrow(GO_FIRST);
  };
  const workspace = () =>
    asOrg("INSERT INTO workspaces (org_id, name, created_at) VALUES ($1, 'w', now())", [DEFAULT_ORG_ID]);
  const OLD_TABLES = ["user", "account", "session", "verification", "previous_token"];
  const left = async () =>
    (
      await q<{ t: string }>(
        "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)",
        [OLD_TABLES],
      )
    ).map((r) => r.t);

  describe("0.21.0 에서 바로 올린다", () => {
    beforeEach(async () => {
      await migrateAs("0.21.0", db);
      await workspace();
    });

    it("계정이 있으면 아무것도 바꾸지 않고 멈춘다. 서버도 뜨지 않는다", async () => {
      await joinOld({ handle: "owner", role: "owner", email: "owner@dodok.local", password: "hash-token" });
      await refused();
      expect(await q(`SELECT to_regclass('core."user"') AS t`)).toEqual([{ t: null }]);
    });

    it("비밀번호가 없는 사람도 센다", async () => {
      await joinOld({ handle: "bare", password: null });
      await refused();
    });

    it("아무도 없으면 올라간다", async () => {
      await migratePg(db.pg, OPTS);
      expect(await left()).toEqual([]);
    });
  });

  describe("0.22.0 에서 올린다", () => {
    let ids: Record<"owner" | "mia" | "jun" | "locked", string>;
    beforeEach(async () => {
      await migrateAs("0.22.0", db);
      await workspace();
      ids = {
        // 소유자가 새로 정한 비밀번호는 옛 표에 없다
        owner: await joinOld({
          handle: "owner",
          role: "owner",
          email: "owner@dodok.local",
          password: "hash-token",
        }),
        mia: await joinOld({ handle: "mia" }),
        jun: await joinOld({ handle: "jun" }),
        locked: await joinOld({ handle: "locked", password: "locked:hash-locked" }),
      };
      await move(ids.owner, "owner", "hash-new-words");
      await move(ids.mia, "mia");
      // 2단계 인증을 켠 사람
      await move(ids.jun, "jun", "second-factor:hash-jun");
      await move(ids.locked, "locked", "second-factor:hash-locked");
      await q("INSERT INTO previous_token (hash, expires_at) VALUES ('hash-token', now())");
    });

    it("옛 표가 사라지고, 계정과 로그인은 글자까지 그대로다. 가입하다 끊긴 사람은 막지 않는다", async () => {
      await joinOld({ handle: "half", orphan: true });
      await session(ids.mia);
      const core = async () => {
        const all = await everything();
        return Object.fromEntries(Object.entries(all).filter(([t]) => t.startsWith("core.")));
      };
      const before = await core();
      await migratePg(db.pg, OPTS);
      expect(await left()).toEqual([]);
      expect(await core()).toEqual(before);
      await expect(assertMigrated(db.pg, OPTS)).resolves.toBeUndefined();
      // 두 번 불러도 된다
      await migratePg(db.pg, OPTS);
      expect(await core()).toEqual(before);
      // 세느라 푼 정책의 강제가 되돌아와 있다
      expect(
        await q(
          "SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE oid = 'users'::regclass",
        ),
      ).toEqual([{ forced: true }]);
    });

    it("새 로그인에 묶인 알림은 남고 그 로그인과 함께 지워진다. 0.22.0 에서 열지 않은 기기의 것은 지워진다", async () => {
      const mine = await session(ids.mia);
      await q(
        "INSERT INTO public.session (id, token, user_id, expires_at, updated_at) VALUES ('old', 't', $1, now() + interval '9 days', now())",
        [ids.jun],
      );
      for (const [name, user, old, now] of [
        ["mia", ids.mia, null, mine],
        ["jun", ids.jun, "old", null],
      ]) {
        await q(
          "INSERT INTO push_subscriptions (id, user_id, session_id, login_session_id, endpoint, keys_json, created_at) VALUES ($1, $2, $3, $4, $5, '{}', now())",
          [uuidv7(), user, old, now, name],
        );
        await q(
          "INSERT INTO push_devices (id, user_id, session_id, login_session_id, platform, token, app_id, created_at, last_seen_at) VALUES ($1, $2, $3, $4, 'ios', $5, 'a', now(), now())",
          [uuidv7(), user, old, now, name],
        );
      }
      await migratePg(db.pg, OPTS);
      const rows = () =>
        q(
          "SELECT endpoint AS k, login_session_id AS s FROM push_subscriptions UNION ALL SELECT token, login_session_id FROM push_devices",
        );
      expect(await rows()).toEqual(Array(2).fill({ k: "mia", s: mine }));
      await q("DELETE FROM core.session WHERE id = $1", [mine]);
      expect(await rows()).toEqual([]);
    });

    it("core 에 없는 사람이 하나라도 있으면 멈춘다 — 되돌린 동안 가입한 사람이다. 옮기고 나면 올라간다", async () => {
      const late = await joinOld({ handle: "late" });
      await refused();
      await move(late, "late");
      await migratePg(db.pg, OPTS);
      expect(await left()).toEqual([]);
    });

    it("되돌린 동안 비밀번호를 바꾼 사람이 있으면 멈춘다 — 그대로 올리면 앞의 비밀번호로 돌아간다", async () => {
      for (const id of [ids.mia, ids.jun]) {
        const [was] = await q<{ password: string }>(
          "SELECT password FROM public.account WHERE user_id = $1",
          [id],
        );
        await q("UPDATE public.account SET password = 'hash-changed' WHERE user_id = $1", [id]);
        await refused();
        await q("UPDATE public.account SET password = $2 WHERE user_id = $1", [id, was!.password]);
      }
      await migratePg(db.pg, OPTS);
    });

    it("확인한 뒤에 가입한 사람이 있으면 마이그레이션이 스스로 멈춘다 — 표와 정책이 그대로다", async () => {
      await joinOld({ handle: "late" });
      const before = await everything();
      // migratePg 의 확인을 거치지 않고 파일만 돌린다
      const failed = await service(migrationsFolder())
        .migrate({ pool: db.pg.pool })
        .then(
          () => undefined,
          (err: unknown) => err as { cause?: Error },
        );
      expect(failed?.cause?.message).toMatch(/0\.22\.0으로 먼저 올리세요/);
      expect(await everything()).toEqual(before);
    });

    it("모르는 표가 옛 표를 가리키면 함께 지우지 않고 멈춘다", async () => {
      await q(`CREATE TABLE public.extra (user_id uuid REFERENCES public."user" (id))`);
      await expect(migratePg(db.pg, OPTS)).rejects.toThrow();
      expect((await left()).toSorted()).toEqual(OLD_TABLES.toSorted());
    });
  });

  it("새로 설치한 서버는 첫 설정을 기다린다", async () => {
    await migratePg(db.pg, OPTS);
    expect(await left()).toEqual([]);
    expect(await q("SELECT setup_completed_at, adopted_at FROM core.instance")).toEqual([
      { setup_completed_at: null, adopted_at: null },
    ]);
  });
});

it("명령은 까닭과 할 일을 말하고 1로 끝난다. 계정이 누구인지는 적지 않는다", async () => {
  const db = await createDatabase();
  try {
    await migrateAs("0.21.0", db);
    const id = uuidv7();
    await db.pg.pool.query("INSERT INTO workspaces (org_id, name, created_at) VALUES ($1, 'w', now())", [
      DEFAULT_ORG_ID,
    ]);
    await db.pg.pool.query(
      `INSERT INTO public."user" (id, name, email, updated_at) VALUES ($1, 'mia', 'mia@example.com', now())`,
      [id],
    );
    await db.pg.pool.query(
      "INSERT INTO users (org_id, id, handle, display_name, auth_provider, created_at) VALUES ($1, $2, 'mia', 'mia', 'local', now())",
      [DEFAULT_ORG_ID, id],
    );
    const lines: string[] = [];
    const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
    const env = { ...testEnv, DATABASE_URL: db.url, DATABASE_POOL_MAX: "4" };
    expect(await runDbCommand(["migrate"], env, io)).toBe(1);
    expect(lines.join("\n")).toMatch(/계정이 1개[\s\S]*0\.22\.0으로 먼저 올린 뒤[\s\S]*변경하지 않았습니다/);
    expect(lines.join("\n")).not.toMatch(/mia/);
  } finally {
    await db.drop();
  }
});

it("서버의 DB 로그인은 로그인의 표를 읽고 쓸 수 있고, 조직의 표는 직접 읽지 못한다", async () => {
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

it("옮기지 않은 DB 에 서버의 로그인으로 붙어도 같은 말을 한다", async () => {
  const admin = await createDatabase();
  try {
    await migrateAs("0.22.0", admin);
    const id = uuidv7();
    await admin.pg.pool.query("INSERT INTO workspaces (org_id, name, created_at) VALUES ($1, 'w', now())", [
      DEFAULT_ORG_ID,
    ]);
    await admin.pg.pool.query(
      `INSERT INTO public."user" (id, name, email, updated_at) VALUES ($1, 'mia', 'mia@example.com', now())`,
      [id],
    );
    await admin.pg.pool.query(
      "INSERT INTO users (org_id, id, handle, display_name, auth_provider, created_at) VALUES ($1, $2, 'mia', 'mia', 'local', now())",
      [DEFAULT_ORG_ID, id],
    );
    const app = await appLogin(admin);
    try {
      // 그 버전이 준 권한
      await admin.pg.pool.query(`GRANT SELECT ON public."user", public.account TO ${app.name}`);
      const err = await assertMigrated(app.pg, OPTS).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MigrationError);
      expect((err as Error).message).toMatch(GO_FIRST);
    } finally {
      await app.close();
    }
  } finally {
    await admin.drop();
  }
});
