import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertMigrated, migratePg } from "../src/db/pg-migrate";
import { migrationsFolder } from "../src/runtime";
import { createDatabase, createLogin, type TestDb } from "./helpers/pg";

/** 0.8.0 까지의 마이그레이션만 든 폴더 — 앞 버전의 자료에서 올린다 */
const BEFORE = "0009_agent_programs";
let dir: string;
let login: Awaited<ReturnType<typeof createLogin>>;
let db: TestDb;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "dodok-upgrade-"));
  cpSync(migrationsFolder(), dir, { recursive: true });
  const file = join(dir, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex((e) => e.tag === BEFORE);
  expect(at).toBeGreaterThan(0);
  writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
  // 자기 서버에 설치한 사람처럼 — 슈퍼유저가 아닌 소유자라 정책이 소유자에게도 걸린다
  login = await createLogin();
  db = await createDatabase(login);
  await migratePg(db.pg, { sqliteFile: ":memory:", dir });
});
afterAll(async () => {
  await db?.drop();
  await login?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** 그 조직으로 — 정책이 걸려 있어 조직 없이는 보이지 않는다 */
async function asOrg<T>(
  org: string,
  work: (q: (text: string, values?: unknown[]) => Promise<T[]>) => Promise<void>,
) {
  const client = await db.pg.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.org_id', $1, true)", [org]);
    await work(async (text, values) => (await client.query(text, values)).rows as T[]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

describe("0.8.0 의 자료에서 올린다", () => {
  const orgs = [uuidv7(), uuidv7()];
  type Row = { handle: string; program: string | null; sess: string | null };

  beforeAll(async () => {
    for (const org of orgs)
      await asOrg(org, async (q) => {
        const [user, channel, conversation] = [uuidv7(), uuidv7(), uuidv7()];
        await q("INSERT INTO workspaces (org_id, name, created_at) VALUES ($1, 'w', now())", [org]);
        await q(
          "INSERT INTO users (org_id, id, handle, display_name, auth_provider, created_at) VALUES ($1, $2, 'mia', 'n', 'local', now())",
          [org, user],
        );
        await q(
          "INSERT INTO channels (org_id, id, name, relay_policy_json, visibility, created_by, created_at) VALUES ($1, $2, 'c', '{}', 'public', $3, now())",
          [org, channel, user],
        );
        await q(
          "INSERT INTO conversations (org_id, id, channel_id, title, title_source, created_by_type, created_by_id, created_at) VALUES ($1, $2, $3, 't', 'auto', 'user', $4, now())",
          [org, conversation, channel, user],
        );
        for (const [handle, provider, program] of [
          ["coder", "runner", "claude"],
          ["dev", "openclaw", null],
        ]) {
          const agent = uuidv7();
          await q(
            "INSERT INTO agents (org_id, id, provider, provider_agent_id, handle, name, program, created_at) VALUES ($1, $2, $3, $4, $5, 'n', $6, now())",
            [org, agent, provider, agent, handle, program],
          );
          await q(
            "INSERT INTO agent_sessions (org_id, id, channel_id, conversation_id, agent_id, session_key, prompt_revision_at_start, provider_session_id) VALUES ($1, $2, $3, $4, $5, $6, 0, $7)",
            [org, uuidv7(), channel, conversation, agent, agent, `sess-${handle}`],
          );
          await q(
            "INSERT INTO runs (org_id, id, channel_id, conversation_id, agent_id, trigger_kind, root_message_id, relay_depth, session_key, status, created_at) VALUES ($1, $2, $3, $4, $5, 'mention', $6, 0, 'k', 'done', now())",
            [org, uuidv7(), channel, conversation, agent, uuidv7()],
          );
        }
      });
    await migratePg(db.pg, { sqliteFile: ":memory:" });
  });

  it("옛 실행과 세션에 그 에이전트의 프로그램이 적히고, 세션 번호는 그대로다 — 조직이 여럿이어도", async () => {
    for (const org of orgs)
      await asOrg<Row>(org, async (q) => {
        const runs = await q(
          "SELECT a.handle, r.program FROM runs r JOIN agents a ON a.id = r.agent_id ORDER BY a.handle",
        );
        expect(runs).toEqual([
          { handle: "coder", program: "claude" },
          { handle: "dev", program: null },
        ]);
        const sessions = await q(
          "SELECT a.handle, s.program, s.provider_session_id AS sess FROM agent_sessions s JOIN agents a ON a.id = s.agent_id ORDER BY a.handle",
        );
        expect(sessions).toEqual([
          { handle: "coder", program: "claude", sess: "sess-coder" },
          { handle: "dev", program: null, sess: "sess-dev" },
        ]);
      });
  });

  it("뒤의 마이그레이션이 빠짐없이 적용됐다 — 카드의 테이블과 업데이트의 줄", async () => {
    const applied = await db.pg.pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations");
    const { entries } = JSON.parse(readFileSync(join(migrationsFolder(), "meta/_journal.json"), "utf8")) as {
      entries: unknown[];
    };
    expect(applied.rows).toEqual([{ n: entries.length }]);
    const { rows } = await db.pg.pool.query(
      `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
       WHERE (table_name = 'message_surfaces' AND column_name = 'org_id')
          OR (table_name IN ('gateways', 'runner_tokens') AND column_name LIKE 'update\\_%') ORDER BY 1`,
    );
    expect(rows.map((r) => r.c)).toEqual([
      "gateways.update_queued_at",
      "gateways.update_queued_by",
      "gateways.update_sent_at",
      "gateways.update_target",
      "message_surfaces.org_id",
      "runner_tokens.update_queued_at",
      "runner_tokens.update_queued_by",
      "runner_tokens.update_sent_at",
      "runner_tokens.update_target",
    ]);
  });

  it("옮기느라 푼 정책의 강제가 되돌아와 있다", async () => {
    const { rows } = await db.pg.pool.query(
      "SELECT relname FROM pg_class WHERE relname IN ('agents', 'runs', 'agent_sessions', 'agent_program_sessions') AND relrowsecurity AND relforcerowsecurity ORDER BY relname",
    );
    expect(rows.map((r) => r.relname)).toEqual([
      "agent_program_sessions",
      "agent_sessions",
      "agents",
      "runs",
    ]);
  });

  it("앞 버전으로 되돌린 서버는 더 새로운 DB 에서 뜬다", async () => {
    await expect(assertMigrated(db.pg, { sqliteFile: ":memory:", dir })).resolves.toBeUndefined();
  });
});
