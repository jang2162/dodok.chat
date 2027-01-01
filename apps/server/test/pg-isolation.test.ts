import { getDbMode, withTenant } from "@sillplate/db";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { is } from "drizzle-orm";
import { sql } from "kysely";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pg } from "../src/db/pg";
import { migratePg } from "../src/db/pg-migrate";
import * as schema from "../src/db/schema";
import { appLogin, createDatabase, createLogin, type TestDb } from "./helpers/pg";

const NO_SQLITE = { sqliteFile: ":memory:" };
/** 조직의 것이 아닌 테이블 — 로그인과 기기, 이 DB 의 상태. 여기에 더하려면 까닭이 있어야 한다 */
const NOT_TENANT = [
  "account",
  "previous_token",
  "push_devices",
  "push_subscriptions",
  "session",
  "sqlite_import",
  "user",
  "verification",
];

const tables = (Object.values(schema) as unknown[])
  .filter((t): t is PgTable => is(t, PgTable))
  .map(getTableConfig);
const tenantTables = tables.filter((t) => !NOT_TENANT.includes(t.name));

type Org = { id: string; user: string; channel: string; conversation: string; messages: string[] };

/** 조직 하나의 최소한 — 사람, 채널, 대화, 글 */
async function seed(pg: Pg, bodies: string[], handle = "same"): Promise<Org> {
  const org: Org = { id: uuidv7(), user: uuidv7(), channel: uuidv7(), conversation: uuidv7(), messages: [] };
  const client = await pg.pool.connect();
  try {
    await client.query("BEGIN");
    // single 모드에서는 소유자에게도 정책이 걸린다
    await client.query("SELECT set_config('app.org_id', $1, true)", [org.id]);
    const run = (text: string, values: unknown[]) => client.query(text, values);
    await run("INSERT INTO workspaces (org_id, name, created_at) VALUES ($1, 'w', now())", [org.id]);
    await run(
      "INSERT INTO users (org_id, id, handle, display_name, auth_provider, created_at) VALUES ($1, $2, $3, 'n', 'local', now())",
      [org.id, org.user, handle],
    );
    await run(
      `INSERT INTO channels (org_id, id, name, relay_policy_json, visibility, created_by, created_at) VALUES ($1, $2, 'c', '{}', 'public', $3, now())`,
      [org.id, org.channel, org.user],
    );
    await run(
      `INSERT INTO conversations (org_id, id, channel_id, title, title_source, created_by_type, created_by_id, created_at) VALUES ($1, $2, $3, 't', 'auto', 'user', $4, now())`,
      [org.id, org.conversation, org.channel, org.user],
    );
    for (const [i, body] of bodies.entries()) {
      const id = uuidv7();
      org.messages.push(id);
      await run(
        `INSERT INTO messages (org_id, id, channel_id, conversation_id, seq, kind, author_type, body_md, mentions_json, attachments_json, created_at)
         VALUES ($1, $2, $3, $4, $5, 'normal', 'user', $6, '{}', $7, now())`,
        [
          org.id,
          id,
          org.channel,
          org.conversation,
          i + 1,
          body,
          JSON.stringify([{ name: `첨부${i} 보고서.pdf` }]),
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return org;
}

const search = async (
  pg: Pg,
  mode: "roles" | "single",
  org: Org,
  needles: string[],
  channels = [org.channel],
) =>
  withTenant(
    pg.db,
    org.id,
    async (trx) =>
      (
        await sql<{
          id: string;
          rank: number;
        }>`SELECT id, rank FROM search_message_ids(${needles}, ${channels}::uuid[]) ORDER BY rank, id`.execute(
          trx,
        )
      ).rows,
    mode,
  );

describe("스키마의 규칙", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createDatabase();
    await migratePg(db.pg, NO_SQLITE);
  });
  afterAll(() => db.drop());

  it("조직의 테이블은 모두 org_id(NOT NULL, 기본값 없음)와 강제된 정책을 갖는다", async () => {
    expect(tenantTables).toHaveLength(48);
    const { rows } = await db.pg.pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        (SELECT a.attnotnull AND NOT a.atthasdef FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id') AS org
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY 1`);
    expect(rows.map((r) => r.name).toSorted()).toEqual(tables.map((t) => t.name).toSorted());
    for (const r of rows)
      expect(r, r.name).toEqual(
        NOT_TENANT.includes(r.name)
          ? { name: r.name, forced: false, policies: 0, org: null }
          : { name: r.name, forced: true, policies: 1, org: true },
      );
  });

  it("조직의 테이블은 권한과 정책의 내용도 모두 같다", async () => {
    const { rows } = await db.pg.pool.query(
      `
      SELECT c.relname AS name, c.relacl::text AS acl,
        (SELECT string_agg(concat_ws(' ', p.polcmd, p.polpermissive, p.polroles::text,
          replace(pg_get_expr(p.polqual, p.polrelid), c.relname, 't'),
          replace(pg_get_expr(p.polwithcheck, p.polrelid), c.relname, 't')), ';')
         FROM pg_policy p WHERE p.polrelid = c.oid) AS policy
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> ALL ($1)`,
      [NOT_TENANT],
    );
    const [first] = rows;
    expect(first!.acl).toContain("app_user=");
    for (const r of rows) expect({ ...r, name: "" }, r.name).toEqual({ ...first, name: "" });
  });

  it("조직의 테이블을 가리키는 외래 키는 모두 org_id 를 함께 건다", () => {
    for (const t of tenantTables)
      for (const fk of t.foreignKeys) {
        const { columns, foreignTable, foreignColumns } = fk.reference();
        const parent = getTableConfig(foreignTable).name;
        expect(columns[0]?.name, `${t.name} → ${parent}`).toBe("org_id");
        expect(foreignColumns[0]?.name, `${t.name} → ${parent}`).toBe("org_id");
      }
  });

  it("인덱스와 기본 키는 org_id 로 시작한다 — 토큰 해시만 전체에서 하나다", async () => {
    const { rows } = await db.pg.pool.query(
      `
      SELECT i.relname AS name, x.indisunique AS uniq, pg_get_indexdef(x.indexrelid, 1, true) AS first
      FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
      WHERE t.relnamespace = 'public'::regnamespace AND t.relname <> ALL ($1)`,
      [NOT_TENANT],
    );
    const other = rows.filter((r) => r.first !== "org_id" && !r.name.endsWith("_pkey"));
    expect(other.map((r) => r.name).toSorted()).toEqual([
      "automations_token_hash",
      "bridge_tokens_hash",
      "document_links_token_hash",
      "invites_token_hash",
      "personal_tokens_hash",
      "runner_tokens_hash",
    ]);
  });

  it("글자는 DB 의 로캘과 상관없이 바이트 순이다", async () => {
    const { rows } = await db.pg.pool.query(`
      SELECT c.relname || '.' || a.attname AS col FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.atttypid = 'text'::regtype
        AND a.attcollation <> 'pg_catalog."C"'::regcollation`);
    expect(rows).toEqual([]);
  });

  it("부모가 지워지면 가리키던 열만 비고 org_id 는 남는다", async () => {
    const org = await seed(db.pg, []);
    const gateway = uuidv7();
    const agent = uuidv7();
    await db.pg.pool.query(
      "INSERT INTO gateways (org_id, id, name, url, token, created_at, updated_at) VALUES ($1, $2, 'g', 'u', 't', now(), now())",
      [org.id, gateway],
    );
    await db.pg.pool.query(
      `INSERT INTO agents (org_id, id, provider, provider_agent_id, handle, name, created_at, gateway_id) VALUES ($1, $2, 'openclaw', 'main', 'a', 'a', now(), $3)`,
      [org.id, agent, gateway],
    );
    await db.pg.pool.query("DELETE FROM gateways WHERE id = $1", [gateway]);
    const { rows } = await db.pg.pool.query("SELECT org_id, gateway_id FROM agents WHERE id = $1", [agent]);
    expect(rows).toEqual([{ org_id: org.id, gateway_id: null }]);
  });
});

// single 은 역할을 만들 수 없는 곳(관리형 DB 의 일반 로그인)의 모드다
describe.each(["roles", "single"] as const)("조직 둘 — %s 모드", (mode) => {
  let db: TestDb;
  let login: Awaited<ReturnType<typeof createLogin>> | undefined;
  let app: { pg: Pg; close(): Promise<void> };
  let a: Org;
  let b: Org;
  beforeAll(async () => {
    if (mode === "single") login = await createLogin();
    db = await createDatabase(login);
    await migratePg(db.pg, NO_SQLITE);
    app = mode === "roles" ? await appLogin(db) : { pg: db.pg, close: async () => {} };
    a = await seed(db.pg, ["에이전트가 배포를 끝냈습니다", "ÉCOLE 100%_확인", "짧다 배포를"]);
    b = await seed(db.pg, ["에이전트가 배포를 끝냈습니다"]);
  });
  afterAll(async () => {
    await app.close();
    await db.drop();
    await login?.drop();
  });

  it("모드가 맞다", async () => {
    expect(await getDbMode(db.pg.pool)).toBe(mode);
  });

  it("자기 조직의 것만 읽고 고친다 — 같은 핸들도 조직마다 쓴다", async () => {
    for (const [mine, other] of [
      [a, b],
      [b, a],
    ] as const) {
      await withTenant(
        app.pg.db,
        mine.id,
        async (trx) => {
          for (const t of tenantTables) {
            const { rows } = await sql<{
              n: number;
            }>`SELECT count(*)::int AS n FROM ${sql.table(t.name)} WHERE org_id <> ${mine.id}`.execute(trx);
            expect(rows[0]?.n, t.name).toBe(0);
          }
          const { rows } = await sql`SELECT id FROM messages ORDER BY seq`.execute(trx);
          expect(rows.map((r) => (r as { id: string }).id)).toEqual(mine.messages);
          const updated =
            await sql`UPDATE messages SET body_md = 'x' WHERE id = ${other.messages[0]}`.execute(trx);
          expect(updated.numAffectedRows).toBe(0n);
        },
        mode,
      );
    }
  });

  it("다른 조직의 이름으로 넣지 못한다", async () => {
    await expect(
      withTenant(
        app.pg.db,
        a.id,
        (trx) =>
          sql`INSERT INTO workspaces (org_id, name, created_at) VALUES (${uuidv7()}, 'x', now())`.execute(
            trx,
          ),
        mode,
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("남의 부모를 가리키지 못한다 — 외래 키 검사는 정책을 거치지 않는다", async () => {
    await expect(
      withTenant(
        app.pg.db,
        a.id,
        (trx) =>
          sql`INSERT INTO conversation_reads (org_id, user_id, conversation_id, last_read_seq, updated_at) VALUES (${a.id}, ${a.user}, ${b.conversation}, 1, now())`.execute(
            trx,
          ),
        mode,
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("쉬고 있는 프로그램 세션도 조직의 것이다 — 남의 것이 보이지 않고, 남의 세션에 걸지 못한다", async () => {
    const sessions = new Map<string, string>();
    for (const org of [a, b])
      await withTenant(
        app.pg.db,
        org.id,
        async (trx) => {
          const agent = uuidv7();
          const session = uuidv7();
          sessions.set(org.id, session);
          await sql`INSERT INTO agents (org_id, id, provider, provider_agent_id, handle, name, created_at) VALUES (${org.id}, ${agent}, 'runner', ${agent}, 'coder', 'Coder', now())`.execute(
            trx,
          );
          await sql`INSERT INTO agent_sessions (org_id, id, channel_id, conversation_id, agent_id, session_key, prompt_revision_at_start) VALUES (${org.id}, ${session}, ${org.channel}, ${org.conversation}, ${agent}, ${session}, 0)`.execute(
            trx,
          );
          await sql`INSERT INTO agent_program_sessions (org_id, session_id, program, provider_session_id, prompt_revision_at_start, instructions_revision_at_start, parked_at) VALUES (${org.id}, ${session}, 'claude', ${`sess-${org.id}`}, 0, 0, now())`.execute(
            trx,
          );
        },
        mode,
      );
    await withTenant(
      app.pg.db,
      a.id,
      async (trx) => {
        const { rows } = await sql`SELECT provider_session_id AS s FROM agent_program_sessions`.execute(trx);
        expect(rows).toEqual([{ s: `sess-${a.id}` }]);
        const gone = await sql`DELETE FROM agent_program_sessions WHERE org_id = ${b.id}`.execute(trx);
        expect(gone.numAffectedRows).toBe(0n);
      },
      mode,
    );
    const into = (org: string, session: string) =>
      withTenant(
        app.pg.db,
        a.id,
        (trx) =>
          sql`INSERT INTO agent_program_sessions (org_id, session_id, program, prompt_revision_at_start, instructions_revision_at_start, parked_at) VALUES (${org}, ${session}, 'codex', 0, 0, now())`.execute(
            trx,
          ),
        mode,
      );
    await expect(into(b.id, sessions.get(b.id)!)).rejects.toMatchObject({ code: "42501" });
    await expect(into(a.id, sessions.get(b.id)!)).rejects.toMatchObject({ code: "23503" });
  });

  it("조직의 일을 하는 동안에는 로그인의 표를 읽지 못한다", async () => {
    // single 은 역할이 없어 가르지 못한다 — 로그인 하나가 모두 한다
    if (mode === "single") return;
    const core = ["user", "account", "session", "member", "passkey", "recovery_code"].map(
      (t) => `core."${t}"`,
    );
    for (const table of [...NOT_TENANT.map((t) => `public."${t}"`), ...core])
      await expect(
        withTenant(app.pg.db, a.id, (trx) => sql.raw(`SELECT 1 FROM ${table}`).execute(trx), mode),
        table,
      ).rejects.toMatchObject({ code: "42501" });
  });

  it("조직 없이 부른 질의는 드러나거나 비어 있다", async () => {
    if (mode === "roles") {
      for (const t of tenantTables)
        await expect(app.pg.pool.query(`SELECT 1 FROM public."${t.name}"`), t.name).rejects.toMatchObject({
          code: "42501",
        });
      // 로그인과 기기는 앱이 직접 쓴다
      for (const t of NOT_TENANT) await app.pg.pool.query(`SELECT 1 FROM public."${t}"`);
    } else {
      expect((await app.pg.pool.query("SELECT 1 FROM public.messages")).rows).toEqual([]);
    }
  });

  it("검색은 자기 조직의 글만 찾고, 조직 없이는 0건이거나 부를 수 없다", async () => {
    expect((await search(app.pg, mode, a, ["배포를"])).map((r) => r.id).toSorted()).toEqual(
      [a.messages[0], a.messages[2]].toSorted(),
    );
    expect((await search(app.pg, mode, b, ["배포를"])).map((r) => r.id)).toEqual(b.messages);
    // 남의 채널을 넘겨도 찾지 못한다
    expect(await search(app.pg, mode, a, ["배포를"], [b.channel])).toEqual([]);
    const direct = app.pg.pool.query("SELECT * FROM search_message_ids(ARRAY['배포를'], ARRAY[$1]::uuid[])", [
      a.channel,
    ]);
    if (mode === "roles") await expect(direct).rejects.toMatchObject({ code: "42501" });
    else expect((await direct).rows).toEqual([]);
  });

  it("검색은 대소문자를 가리지 않고, 첨부 이름도 찾고, 와일드카드를 글자로 본다", async () => {
    const ids = async (...needles: string[]) => (await search(app.pg, mode, a, needles)).map((r) => r.id);
    expect(await ids("école")).toEqual([a.messages[1]]);
    expect(await ids("첨부2 보고")).toEqual([a.messages[2]]);
    expect(await ids("100%_확")).toEqual([a.messages[1]]);
    expect(await ids("배포%끝")).toEqual([]);
    expect(await ids("\\")).toEqual([]);
    // 본문의 끝과 첨부 이름의 처음에 걸친 것은 찾지 않는다
    expect(await ids("배포를첨부")).toEqual([]);
    expect(await ids("école", "첨부0 보")).toHaveLength(2);
    // 짧은 글에 나온 것이 위다(bm25)
    expect((await ids("배포를"))[0]).toBe(a.messages[2]);
  });
});

describe("검색의 색인", () => {
  it("글이 많아도 색인으로 찾는다 — 조직의 글을 모두 읽지 않는다", async () => {
    const db = await createDatabase();
    try {
      await migratePg(db.pg, NO_SQLITE);
      const app = await appLogin(db);
      const org = await seed(db.pg, ["바늘은 여기에 있습니다"]);
      await db.pg.pool.query(
        `INSERT INTO messages (org_id, id, channel_id, conversation_id, seq, kind, author_type, body_md, mentions_json, created_at)
         SELECT $1, gen_random_uuid(), $2, $3, g, 'normal', 'user', '흔한 글 ' || md5(g::text) || ' 오늘도 평범합니다', '{}', now() FROM generate_series(10, 20000) g`,
        [org.id, org.channel, org.conversation],
      );
      await db.pg.pool.query("ANALYZE messages");
      const scans = async () => {
        await db.pg.pool.query("SELECT pg_stat_force_next_flush()");
        const { rows } = await db.pg.pool.query(
          `SELECT (SELECT idx_scan::int FROM pg_stat_user_indexes WHERE indexrelname = 'messages_search') AS used,
                  (SELECT seq_scan::int FROM pg_stat_user_tables WHERE relname = 'messages') AS full`,
        );
        return rows[0];
      };
      const before = await scans();
      const found = await search(app.pg, "roles", org, ["바늘은 여기"]);
      await app.close();
      const after = await scans();
      expect(found.map((r) => r.id)).toEqual(org.messages);
      expect(after.used).toBeGreaterThan(before.used);
      expect(after.full).toBe(before.full);
    } finally {
      await db.drop();
    }
  });
});
