import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { v7 as uuidv7 } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runDbCommand } from "../src/db-cli";
import { assertMigrated, migratePg } from "../src/db/pg-migrate";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { unseal } from "../src/db/secrets";
import { importSqlite, importState, markServed } from "../src/sqlite-import/import";
import { SqliteSource } from "../src/sqlite-import/source";
import { canonicalJson, sqliteSchemaColumns, TABLES, unmovedColumns } from "../src/sqlite-import/tables";
import { testEnv } from "./helpers/env";
import { createDatabase, createTemplate, type TestDb } from "./helpers/pg";
import { writeSample } from "./helpers/sqlite-sample";
import { dropLogins } from "../scripts/drop-logins.mjs";

const FIXTURES = resolve(import.meta.dirname, "fixtures/0.1.0");
const IMPORTED_BY_022 = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "fixtures/imported-by-0.22.0.json"), "utf8"),
) as { digest: string; tables: object[] };

const dirs: string[] = [];
const dbs: TestDb[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "dodok-import-test-"));
  dirs.push(dir);
  return dir;
};
async function emptyDb(): Promise<TestDb> {
  const db = await template.clone();
  dbs.push(db);
  return db;
}
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.drop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 모든 테이블에 줄이 있는 표본 — 한 번 만들어 복사해 쓴다 */
let sample: string;
/** 스키마만 있는 DB */
let template: Awaited<ReturnType<typeof createTemplate>>;
beforeAll(async () => {
  template = await createTemplate();
  sample = mkdtempSync(join(tmpdir(), "dodok-import-sample-"));
  writeSample(join(sample, "dodok.sqlite"));
});
afterAll(async () => {
  await template.drop();
  rmSync(sample, { recursive: true, force: true });
});
const sampleFile = () => {
  const dir = tempDir();
  cpSync(sample, dir, { recursive: true });
  return join(dir, "dodok.sqlite");
};

const hashDir = (dir: string) =>
  readdirSync(dir)
    .filter((f) => f.startsWith("dodok.sqlite") && !f.endsWith("-shm"))
    .map(
      (f) =>
        `${f} ${createHash("sha256")
          .update(readFileSync(join(dir, f)))
          .digest("hex")}`,
    );
const count = async (db: TestDb, table: string) =>
  Number((await db.pg.pool.query(`SELECT count(*) AS n FROM public."${table}"`)).rows[0].n);
const total = async (db: TestDb) => {
  let n = 0;
  for (const t of TABLES) n += await count(db, t.name);
  return n;
};
const edit = (file: string, sql: string, ...values: unknown[]) => {
  const db = new Database(file);
  db.pragma("foreign_keys = OFF");
  const { changes } = db.prepare(sql).run(...values);
  db.close();
  expect(changes, "고친 줄이 없으면 시험이 아무것도 보지 않는다").toBeGreaterThan(0);
};

describe("옮길 목록", () => {
  it("옛 스키마의 모든 테이블과 열이 새 스키마로 간다", () => {
    expect(unmovedColumns(sqliteSchemaColumns)).toEqual([]);
    expect(TABLES).toHaveLength(32);
  });
  it("부모를 먼저 넣는다", () => {
    const at = (name: string) => TABLES.findIndex((t) => t.name === name);
    expect(at("users")).toBeLessThan(at("gateways"));
    expect(at("messages")).toBeLessThan(at("attachments"));
    expect(TABLES.filter((t) => t.parent !== null).map((t) => t.name)).toEqual(
      expect.arrayContaining(["conversations", "runner_projects"]),
    );
  });
  it("JSON 은 열쇠의 순서만 다르면 같고, 값·배열의 순서·null 과 없음은 다르다", () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 1, c: 2 }] })).toBe(
      canonicalJson({ a: [1, { c: 2, d: 1 }], b: 1 }),
    );
    const all = [{ a: 1 }, { a: "1" }, { a: null }, {}, { a: [1, 2] }, { a: [2, 1] }].map(canonicalJson);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("0.1.0 의 표본을 옮긴다", () => {
  it.each([
    ["clean", 17],
    ["killed", 17],
    ["old-schema", 1],
  ])("%s — 모든 테이블이 같고 원본은 그대로다", async (kind, messages) => {
    const dir = tempDir();
    cpSync(join(FIXTURES, kind), dir, { recursive: true });
    dropLogins(join(dir, "dodok.sqlite"));
    const before = hashDir(dir);
    const db = await emptyDb();
    const lines: string[] = [];
    await migratePg(db.pg, { sqliteFile: join(dir, "dodok.sqlite") }, (l) => lines.push(l));
    expect(lines.filter((l) => l.endsWith("일치"))).toHaveLength(TABLES.length);
    expect(await count(db, "messages")).toBe(messages);
    const { rows } = await db.pg.pool.query("SELECT org_id FROM public.workspaces");
    expect(rows).toEqual([{ org_id: DEFAULT_ORG_ID }]);
    expect(hashDir(dir)).toEqual(before);
    // 옛 워크스페이스 id 가 어디에도 남지 않는다
    const sqlite = new Database(join(dir, "dodok.sqlite"), { readonly: true });
    const old = sqlite.prepare("SELECT id FROM workspaces").pluck().get() as string;
    sqlite.close();
    for (const t of TABLES) {
      const found = await db.pg.pool.query(
        `SELECT count(*)::int AS n FROM public."${t.name}" x WHERE x::text LIKE '%' || $1 || '%'`,
        [old],
      );
      expect(found.rows[0].n, t.name).toBe(0);
    }
  });
});

describe("모든 테이블에 까다로운 값이 든 자료", () => {
  it("Gateway 토큰과 봇의 MCP 비밀은 암호문으로 들어가고, 풀면 원본과 같다", async () => {
    const dir = tempDir();
    cpSync(join(FIXTURES, "clean"), dir, { recursive: true });
    dropLogins(join(dir, "dodok.sqlite"));
    const db = await emptyDb();
    await migratePg(db.pg, { sqliteFile: join(dir, "dodok.sqlite") });
    const { rows } = await db.pg.pool.query(
      "SELECT token AS x FROM public.gateways UNION ALL SELECT runner_bot::text FROM public.agents WHERE runner_bot IS NOT NULL",
    );
    const text = rows.map((r) => r.x).join("\n");
    expect(text.match(/sb1:/g)).toHaveLength(3);
    expect(text).not.toMatch(/fake-gateway-token|not-a-real-secret/);
    expect(unseal(rows[0].x, "gateways.token")).toBe("fake-gateway-token");
  });
  it("한 줄도 빠지지 않고 같은 내용으로 옮긴다", async () => {
    const file = sampleFile();
    const source = await SqliteSource.open(file);
    const { problems, digests, replaced } = source.check();
    source.close();
    expect(problems).toEqual([]);
    expect(digests.filter((d) => d.rows === 0)).toEqual([]);
    expect(replaced.map((r) => r.column)).toEqual(
      expect.arrayContaining(["messages.body_md", "messages.attachments_json"]),
    );
    const db = await emptyDb();
    await migratePg(db.pg, { sqliteFile: file });
    expect(await total(db)).toBe(digests.reduce((n, d) => n + d.rows, 0));
    // 도구의 견주기와 따로, 값 몇 개를 직접 본다
    const sqlite = new Database(file, { readonly: true });
    const old = sqlite
      .prepare("SELECT id, body_md, created_at, edited_at FROM messages ORDER BY id")
      .all() as {
      id: string;
      body_md: string;
      created_at: number;
      edited_at: number | null;
    }[];
    sqlite.close();
    const { rows } = await db.pg.pool.query(
      "SELECT id, body_md, created_at, edited_at FROM public.messages ORDER BY id",
    );
    expect(
      rows.map((r) => [r.id, r.body_md, r.created_at.getTime(), r.edited_at?.getTime() ?? null]),
    ).toEqual(old.map((o) => [o.id, o.body_md.replaceAll("\0", "\uFFFD"), o.created_at, o.edited_at]));
  });

  it("옮긴 뒤 새 반응의 순번이 이어진다", async () => {
    const db = await emptyDb();
    await migratePg(db.pg, { sqliteFile: sampleFile() });
    const { rows } = await db.pg.pool.query(
      `SELECT max(position)::int AS last, nextval('public.message_reactions_position_seq')::int AS next FROM public.message_reactions`,
    );
    expect(rows[0].next).toBe(rows[0].last + 1);
  });

  // 줄 수는 그대로 두고 값 하나만 바꾼다 — 줄 수만 견주면 모두 지나간다
  it.each([
    ["글 한 글자", `UPDATE public.messages SET body_md = body_md || ' ' WHERE seq = 1`],
    [
      "1밀리초",
      `UPDATE public.messages SET created_at = created_at + interval '1 millisecond' WHERE seq = 1`,
    ],
    [
      "NULL 이 빈 글자로",
      `UPDATE public.runs SET relay_hash = '' WHERE id = (SELECT id FROM public.runs WHERE relay_hash IS NULL LIMIT 1)`,
    ],
    [
      "JSON 의 한 값",
      `UPDATE public.run_events SET payload_json = jsonb_set(payload_json, '{a,d,0}', '1.51') WHERE seq = 1`,
    ],
    [
      "참과 거짓",
      `UPDATE public.agents SET enabled = NOT enabled WHERE id = (SELECT id FROM public.agents LIMIT 1)`,
    ],
    [
      "반응의 순서",
      `UPDATE public.message_reactions SET created_at = created_at + interval '1 ms' WHERE position = 1`,
    ],
    [
      "다른 조직",
      `UPDATE public.ops_events SET org_id = org_id, key = 'x' WHERE id = (SELECT id FROM public.ops_events LIMIT 1)`,
    ],
    ["한 줄 빠짐", `DELETE FROM public.run_events WHERE seq = 1`],
  ])("%s 이 다르면 모두 되돌린다", async (_what, tamper) => {
    const file = sampleFile();
    const db = await emptyDb();
    await expect(
      importSqlite(db.pg, file, () => {}, {
        beforeCompare: async (trx) => {
          // 옮기는 역할에 없는 권한도 있으므로 슈퍼유저로 돌아가 고친다 — 되돌리면 역할도 함께 돌아간다
          const { sql } = await import("kysely");
          await sql.raw("RESET ROLE").execute(trx);
          const { numAffectedRows } = await sql.raw(tamper).execute(trx);
          expect(numAffectedRows).toBeGreaterThan(0n);
        },
      }),
    ).rejects.toThrow(/원본과 다릅니다/);
    expect(await total(db)).toBe(0);
    expect(await count(db, "sqlite_import")).toBe(0);
    expect(existsSync(join(file, "../sqlite-import.json"))).toBe(false);
    // 다시 돌리면 된다
    await migratePg(db.pg, { sqliteFile: file });
    expect(await count(db, "sqlite_import")).toBe(1);
  });

  it("옮기는 동안 원본이 바뀌면 되돌린다", async () => {
    const file = sampleFile();
    const db = await emptyDb();
    await expect(
      importSqlite(db.pg, file, () => {}, {
        beforeCompare: async () => edit(file, "UPDATE channels SET topic = 'x'"),
      }),
    ).rejects.toThrow(/원본이 변경됐습니다/);
    expect(await total(db)).toBe(0);
  });

  it("이미 자료가 있는 DB 에는 넣지 않는다", async () => {
    const db = await emptyDb();
    await db.pg.pool.query(
      "INSERT INTO public.workspaces (org_id, name, created_at) VALUES ($1, 'x', now())",
      [uuidv7()],
    );
    await expect(migratePg(db.pg, { sqliteFile: sampleFile() })).rejects.toThrow(/이미 데이터가 있습니다/);
    expect(await total(db)).toBe(1);
  });
});

describe("계정이 든 자료는 옮기지 않는다", () => {
  /** 구조까지 비었는가 — 표를 먼저 만들면 0.22.0 이 그 DB 에 옮기지 못한다 */
  const objects = async (db: TestDb) =>
    (
      await db.pg.pool.query(
        "SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'core', 'drizzle')",
      )
    ).rows;

  it.each(["clean", "killed", "old-schema"])(
    "%s — 빈 DB 에 아무것도 만들지 않고 0.22.0 을 먼저 거치라고 한다. 원본도 그대로다",
    async (kind) => {
      const dir = tempDir();
      cpSync(join(FIXTURES, kind), dir, { recursive: true });
      const before = hashDir(dir);
      const file = join(dir, "dodok.sqlite");
      const db = await createDatabase();
      dbs.push(db);
      await expect(migratePg(db.pg, { sqliteFile: file })).rejects.toThrow(
        /계정 \d개[\s\S]*0\.22\.0으로 먼저/,
      );
      expect(await objects(db)).toEqual([]);
      expect(hashDir(dir)).toEqual(before);
      expect(existsSync(join(dir, "sqlite-import.json"))).toBe(false);
      await expect(assertMigrated(db.pg, { sqliteFile: file })).rejects.toThrow(/0\.22\.0으로 먼저/);
      const out: string[] = [];
      const io = { out: (l: string) => void out.push(l), err: (l: string) => void out.push(l) };
      expect(await runDbCommand(["sqlite", "check"], { DODOK_DB_PATH: file }, io)).toBe(1);
      expect(out.join("\n")).toMatch(/0\.22\.0으로 먼저/);
      expect(out.join("\n")).not.toContain("가져올 수 있습니다");
    },
  );

  it("가입하다 끊긴 사람만 있으면 옮긴다 — 0.22.0 도 그 계정은 두고 갔다", async () => {
    const file = sampleFile();
    edit(
      file,
      "INSERT INTO user (id, name, email) VALUES (?, 'half', 'half@example.com')",
      "0f000000-0000-7000-8000-000000000001",
    );
    const db = await emptyDb();
    await migratePg(db.pg, { sqliteFile: file });
    expect(await count(db, "sqlite_import")).toBe(1);
  });

  // 0.22.0 까지의 코드로 낸 지문이다(그 코드의 `source.check()`). 로그인의 표가 기록에 함께 있다
  it("앞 버전이 옮긴 기록이 있으면 계정이 든 SQLite 가 남아 있어도 뜬다 — 도구로 열어 바이트가 달라져도", async () => {
    const dir = tempDir();
    cpSync(join(FIXTURES, "clean"), dir, { recursive: true });
    const file = join(dir, "dodok.sqlite");
    const db = await emptyDb();
    await db.pg.pool.query(
      "INSERT INTO public.sqlite_import (files, digest, tables, imported_at, served_at) VALUES ('이전', $1, $2, now(), now())",
      [IMPORTED_BY_022.digest, JSON.stringify(IMPORTED_BY_022.tables)],
    );
    expect(await importState(db.pg, file)).toBe("done");
    await expect(assertMigrated(db.pg, { sqliteFile: file })).resolves.toBeUndefined();
    edit(file, "UPDATE channels SET topic = '그 뒤에 쓴 것'");
    expect(await importState(db.pg, file)).toBe("conflict");
  });
});

describe("다시 돌리거나 되돌렸을 때", () => {
  const imported = async () => {
    const file = sampleFile();
    const db = await emptyDb();
    await migratePg(db.pg, { sqliteFile: file });
    return { file, db };
  };

  it("두 번 돌려도 그대로이고, 옮겼으면 뜰 수 있다", async () => {
    const { file, db } = await imported();
    const before = await total(db);
    const lines: string[] = [];
    await migratePg(db.pg, { sqliteFile: file }, (l) => lines.push(l));
    expect(lines.join("\n")).not.toContain("가져옵니다");
    expect(await total(db)).toBe(before);
    await expect(assertMigrated(db.pg, { sqliteFile: file })).resolves.toBeUndefined();
  });

  it("열어 보기만 해서 바이트가 바뀐 것은 바뀐 것이 아니다", async () => {
    const { file, db } = await imported();
    const sqlite = new Database(file);
    sqlite.exec("VACUUM");
    sqlite.close();
    expect(await importState(db.pg, file)).toBe("done");
  });

  it("새 서버가 뜨기 전에 옛 서버가 더 썼으면 — 뜨지 않고, 다음 migrate 가 비우고 다시 옮긴다", async () => {
    const { file, db } = await imported();
    edit(file, "UPDATE channels SET topic = '옮긴 뒤에 쓴 것'");
    expect(await importState(db.pg, file)).toBe("stale");
    await expect(assertMigrated(db.pg, { sqliteFile: file })).rejects.toThrow(/migrate를 다시 실행/);
    await migratePg(db.pg, { sqliteFile: file });
    const { rows } = await db.pg.pool.query("SELECT DISTINCT topic FROM public.channels");
    expect(rows).toEqual([{ topic: "옮긴 뒤에 쓴 것" }]);
    expect(await importState(db.pg, file)).toBe("done");
  });

  it("다시 옮기다 틀리면 앞서 옮긴 것이 그대로 남는다", async () => {
    const { file, db } = await imported();
    const before = await total(db);
    edit(file, "UPDATE messages SET mentions_json = '{망가진' WHERE seq = 1");
    await expect(migratePg(db.pg, { sqliteFile: file })).rejects.toThrow(/JSON이 아닙니다/);
    expect(await total(db)).toBe(before);
  });

  it("새 서버가 뜬 뒤에 옛 서버도 썼으면 멈추고 아무것도 지우지 않는다", async () => {
    const { file, db } = await imported();
    await markServed(db.pg);
    edit(file, "UPDATE channels SET topic = 'x'");
    const before = await total(db);
    await expect(migratePg(db.pg, { sqliteFile: file })).rejects.toThrow(/한쪽만 사용할 수 있습니다/);
    await expect(assertMigrated(db.pg, { sqliteFile: file })).rejects.toThrow(/한쪽만 사용할 수 있습니다/);
    expect(await total(db)).toBe(before);
  });

  it("옮긴 적이 있는데 DB 가 비었으면 옛 자료를 되살리지 않고 멈춘다", async () => {
    const { file } = await imported();
    const lost = await emptyDb();
    await expect(migratePg(lost.pg, { sqliteFile: file })).rejects.toThrow(/그 기록이 없습니다/);
    expect(await total(lost)).toBe(0);
  });

  it("옮기지 않았으면 서버가 뜨지 않는다", async () => {
    const db = await emptyDb();
    await expect(assertMigrated(db.pg, { sqliteFile: sampleFile() })).rejects.toThrow(/dodok-server migrate/);
  });
});

describe("옮길 수 없는 자료는 살필 때 걸린다", () => {
  const problemsOf = async (file: string) => {
    const source = await SqliteSource.open(file);
    try {
      return source.check().problems.join("\n");
    } finally {
      source.close();
    }
  };
  it.each([
    [
      "UUID 가 아닌 id",
      "UPDATE messages SET run_id = 'run-1' WHERE seq = 1",
      /messages\.run_id.*UUID가 아닙니다/,
    ],
    [
      "망가진 JSON",
      "UPDATE messages SET mentions_json = '{' WHERE seq = 1",
      /mentions_json.*JSON이 아닙니다/,
    ],
    ["너무 큰 수", "UPDATE channels SET last_seq = 3000000000", /last_seq.*너무 큰 수/],
    ["글자 자리의 바이트", "UPDATE channels SET topic = x'00ff'", /topic.*텍스트가 아닙니다/],
    [
      "없는 부모",
      "UPDATE messages SET channel_id = '00000000-0000-7000-8000-00000000dead' WHERE seq = 1",
      /없는 것을 가리키는/,
    ],
  ])("%s", async (_what, sql, expected) => {
    const file = sampleFile();
    edit(file, sql);
    expect(await problemsOf(file)).toMatch(expected);
  });
  it("워크스페이스가 둘", async () => {
    const file = sampleFile();
    edit(file, "INSERT INTO workspaces (id, name, created_at) VALUES (?, 'x', 1)", uuidv7());
    expect(await problemsOf(file)).toMatch(/워크스페이스가 2개/);
  });
  it("모르는 테이블과 열", async () => {
    const file = sampleFile();
    const db = new Database(file);
    db.exec("CREATE TABLE extra (id text); ALTER TABLE channels ADD COLUMN mystery text");
    db.close();
    expect(await problemsOf(file)).toMatch(/extra[\s\S]*channels\.mystery|channels\.mystery[\s\S]*extra/);
  });
  it("깨진 파일과 더 새로운 판의 파일은 열지 않는다", async () => {
    const broken = join(tempDir(), "dodok.sqlite");
    writeFileSync(broken, "이것은 DB 가 아니다".repeat(500));
    await expect(SqliteSource.open(broken)).rejects.toThrow(/가져올 수 없습니다/);
    const newer = sampleFile();
    edit(newer, "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('x', 9999999999999)");
    await expect(SqliteSource.open(newer)).rejects.toThrow(/새로운 서버가 만든/);
  });
});

describe("명령", () => {
  const run = async (args: string[], env: Record<string, string | undefined>) => {
    const out: string[] = [];
    const code = await runDbCommand(args, env, { out: (l) => out.push(l), err: (l) => out.push(l) });
    return { code, text: out.join("\n") };
  };
  it("sqlite check 는 새 변수를 하나도 채우지 않아도 돌고 아무것도 쓰지 않는다", async () => {
    const file = sampleFile();
    const before = readdirSync(join(file, ".."));
    const { code, text } = await run(["sqlite", "check"], { DODOK_DB_PATH: file });
    expect(text).toContain("가져올 수 있습니다.");
    expect(code).toBe(0);
    expect(readdirSync(join(file, ".."))).toEqual(before);
    edit(file, "UPDATE messages SET run_id = 'run-1' WHERE seq = 1");
    expect(await run(["sqlite", "check"], { DODOK_DB_PATH: file })).toMatchObject({ code: 1 });
  });
  it("migrate 와 migrate status", async () => {
    const file = sampleFile();
    const db = await emptyDb();
    const env = { ...testEnv, DODOK_DB_PATH: file, DATABASE_URL: db.url };
    expect((await run(["migrate"], env)).code).toBe(0);
    const { text } = await run(["migrate", "status"], env);
    expect(text).toContain("DB 모드: roles");
    expect(text).toContain("dodok 남음: 0건");
    expect(text).toContain("SQLite: 가져옴");
  });
  it("없는 로그인에 권한을 주려 하면 할 일을 말한다", async () => {
    const db = await emptyDb();
    const env = { ...testEnv, DODOK_DB_PATH: ":memory:", DATABASE_URL: db.url };
    await run(["migrate"], env);
    const { code, text } = await run(["grant-app-login", "no_such_login"], env);
    expect(code).toBe(1);
    expect(text).toMatch(/^실패했습니다: DB 로그인 no_such_login이\(가\) 없습니다/);
  });
});
