import type Database from "better-sqlite3";
import { v7 as uuidv7 } from "uuid";
import { dropLogins } from "../../scripts/drop-logins.mjs";
import { openSqlite } from "../../src/sqlite-import/open";

/** JSON 열에 넣을 값 — 열쇠의 순서, 큰 수, 이스케이프, 겹친 구조 */
export const TRICKY_JSON = `{"z":1,"a":{"d":[1.50,-0.1,1e3,12345678901234567890],"c":null},"글":"가\\"\\\\u0000나\\n","빈":""}`;

/**
 * 모든 테이블에 줄이 있는 SQLite 를 만든다. 스키마를 읽어 채우므로 새 테이블·열이 생겨도 저절로 든다. 외래 키는 이미 넣은 부모를 가리키고,
 * NULL 이 되는 열은 줄마다 번갈아 비운다. `logins` 를 주지 않으면 로그인의 표는 비운다 — 계정이 든 것은 옮기지 못한다. 글자에는 PostgreSQL 이 다르게 다룰 만한 것을 섞는다
 */
export function writeSample(file: string, opts: { logins?: boolean } = {}): void {
  const perTable = 4;
  const db = openSqlite(file);
  const sqlite = db.$client;
  const ids = new Map<string, unknown[]>();
  const org = uuidv7();
  const texts = ["", "  앞뒤 공백 ", "가나다 é Я ẞ 👩‍👩‍👧 \t\r\n'\"\\ %_", "NUL\0뒤", "Zz", "zZ"];
  sqlite.pragma("foreign_keys = OFF");
  for (const table of tablesByParent(sqlite)) {
    const columns = sqlite.pragma(`table_info("${table}")`) as {
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }[];
    const parents = new Map(
      (sqlite.pragma(`foreign_key_list("${table}")`) as { from: string; table: string }[]).map((f) => [
        f.from,
        f.table,
      ]),
    );
    const own: unknown[] = [];
    const rows = table === "workspaces" ? 1 : perTable;
    for (let r = 0; r < rows; r++) {
      // 프로필(users)과 계정(user)의 id 는 같다
      const id = table === "workspaces" ? org : table === "users" ? ids.get("user")?.[r] : uuidv7();
      const values = columns.map((c): unknown => {
        const isKey = c.pk > 0;
        if (c.name === "id") return id;
        if (c.name === "workspace_id") return org;
        // 자기 부모 — 뒤에 넣는 줄을 가리키게 아래에서 채운다
        if (parents.get(c.name) === table) return null;
        if (!c.notnull && !isKey && (r + c.name.length) % 3 === 0) return null;
        const parent = parents.get(c.name);
        if (parent) return ids.get(parent)?.[r % (ids.get(parent)?.length ?? 1)] ?? null;
        if (c.name.endsWith("_json") || c.name === "runner_bot")
          return c.name === "ops_json" || c.name === "settings_json" ? "{망가진" : jsonFor(c.name, r);
        if (c.type.toLowerCase() === "integer") return integerFor(c.name, r);
        if (/_id$|_by$|^reply_to$/.test(c.name) && !TEXT_IDS.has(c.name)) return uuidv7();
        return `${texts[r % texts.length]}${isUnique(c.name) ? `#${table}${r}` : ""}`;
      });
      sqlite
        .prepare(
          `INSERT INTO "${table}" (${columns.map((c) => `"${c.name}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        )
        .run(...values);
      own.push(id);
    }
    ids.set(table, own);
  }
  // 부모가 자식보다 나중에 들어온 줄 — 넣은 순서대로 옮기면 외래 키가 깨진다
  for (const [table, column] of [
    ["conversations", "parent_conversation_id"],
    ["runner_projects", "parent_project_id"],
  ] as const) {
    const own = ids.get(table) ?? [];
    for (let i = 0; i + 1 < own.length; i++)
      sqlite.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE id = ?`).run(own[i + 1], own[i]);
  }
  const broken = sqlite.pragma("foreign_key_check") as unknown[];
  if (broken.length > 0) throw new Error(`표본의 외래 키가 깨졌다: ${JSON.stringify(broken[0])}`);
  sqlite.close();
  if (opts.logins !== true) dropLogins(file);
}

const TEXT_IDS = new Set([
  "provider_agent_id",
  "provider_session_id",
  "external_id",
  "client_msg_id",
  "provider_run_id",
  "root_id",
  "component_id",
  "block_id",
  "item_id",
  "tool_call_id",
  "plugin_id",
  "app_id",
  "provider_approval_id",
  "account_id",
  "provider_id",
]);
const isUnique = (name: string) =>
  /handle|email|^name$|token|hash|endpoint|key|_id$|emoji|rel_path|identifier/.test(name);
const jsonFor = (name: string, r: number): string =>
  /attachments|allowed|disallowed|aliases|seen/.test(name)
    ? `[{"name":"파일 ${r}.png","id":"${r}"}, "\\ud83d", "가\\u0000나", "정상"]`
    : TRICKY_JSON;
const integerFor = (name: string, r: number): number => {
  if (/_at$|_until$|_up_to$/.test(name)) return 1_798_000_000_123 + r;
  if (/enabled|allow|is_|auto_respond|timed_out|has_|also_|verified/.test(name)) return r % 2;
  return name === "seq" || name === "position" ? r + 1 : 2_147_483_647 - r;
};

function tablesByParent(sqlite: Database.Database): string[] {
  const all = sqlite
    .prepare(
      `SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE 'messages_fts%'
         AND name <> '__drizzle_migrations' ORDER BY name`,
    )
    .pluck()
    .all() as string[];
  const out: string[] = [];
  const visit = (t: string) => {
    if (out.includes(t)) return;
    for (const f of sqlite.pragma(`foreign_key_list("${t}")`) as { table: string }[])
      if (f.table !== t) visit(f.table);
    if (!out.includes(t)) out.push(t);
  };
  visit("user");
  all.forEach(visit);
  return out;
}
