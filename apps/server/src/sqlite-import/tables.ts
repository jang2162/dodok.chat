import { createHash } from "node:crypto";
import { is, type Table } from "drizzle-orm";
import { getTableConfig as pgConfig, type PgColumn, PgTable } from "drizzle-orm/pg-core";
import { getTableConfig as sqliteConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import * as authSchema from "../db/auth-schema";
import * as pgSchema from "../db/schema.pg";
import * as sqliteSchema from "../db/schema.sqlite";
import { DEFAULT_ORG_ID } from "../default-org";

/** 값의 종류 — 두 DB 의 값을 같은 글자로 바꿔 견준다 */
export type Kind = "text" | "uuid" | "integer" | "bigint" | "boolean" | "time" | "json";

export type ColumnSpec = {
  name: string;
  kind: Kind;
  nullable: boolean;
  /** SQLite 에서 읽는 식. 없으면 늘 기본 조직의 id 를 넣는다 — 워크스페이스 id 가 이 값으로 바뀐다 */
  from: string | null;
};

export type TableSpec = {
  name: string;
  columns: ColumnSpec[];
  /** 줄을 세우는 열(org_id 는 뺀다). 두 DB 가 같은 순서로 내야 해시가 맞는다 */
  order: ColumnSpec[];
  /** 자기 테이블을 가리키는 열 — 부모를 먼저 넣는다 */
  parent: string | null;
};

const quote = (name: string): string => `"${name}"`;

const KINDS: Record<string, Kind> = {
  PgCustomColumn: "text",
  PgUUID: "uuid",
  PgInteger: "integer",
  PgBigInt53: "bigint",
  PgBoolean: "boolean",
  PgTimestamp: "time",
  PgJsonb: "json",
};

function kindOf(column: PgColumn): Kind {
  const kind = KINDS[column.columnType];
  if (!kind) throw new Error(`옮길 줄 모르는 열의 형이다: ${column.columnType}`);
  return kind;
}

const sqliteTables = new Map(
  (Object.values({ ...sqliteSchema, ...authSchema }) as unknown[])
    .filter((t): t is SQLiteTable => is(t, SQLiteTable))
    .map((t) => [sqliteConfig(t).name, new Set(sqliteConfig(t).columns.map((c) => c.name))]),
);

function specOf(table: PgTable): TableSpec {
  const { name, columns, primaryKeys, foreignKeys } = pgConfig(table);
  const old = sqliteTables.get(name);
  if (!old) throw new Error(`SQLite 에 없는 테이블이다: ${name}`);
  const specs = columns.map((column): ColumnSpec => {
    const kind = kindOf(column);
    const spec = { name: column.name, kind, nullable: !column.notNull };
    if (column.name === "org_id") return { ...spec, from: null };
    // 반응의 순서 — SQLite 에서는 넣은 순서인 rowid 가 정했다
    if (name === "message_reactions" && column.name === "position") return { ...spec, from: "rowid" };
    if (!old.has(column.name)) throw new Error(`SQLite 에 없는 열이다: ${name}.${column.name}`);
    // PostgreSQL 의 uuid 는 소문자로 나온다
    return { ...spec, from: kind === "uuid" ? `lower(${quote(column.name)})` : quote(column.name) };
  });
  const key =
    primaryKeys[0]?.columns.map((c) => c.name) ?? columns.filter((c) => c.primary).map((c) => c.name);
  const self = foreignKeys.map((f) => f.reference()).find((r) => r.foreignTable === table);
  return {
    name,
    columns: specs,
    order: specs.filter((c) => key.includes(c.name) && c.from !== null),
    parent: self?.columns.at(-1)?.name ?? null,
  };
}

/** 부모가 먼저 오게 세운다 — 넣는 순서다. 지울 때는 거꾸로 */
function inInsertOrder(tables: PgTable[]): PgTable[] {
  const done = new Set<Table>();
  const out: PgTable[] = [];
  const visit = (table: PgTable) => {
    if (done.has(table)) return;
    done.add(table);
    for (const fk of pgConfig(table).foreignKeys) visit(fk.reference().foreignTable as PgTable);
    out.push(table);
  };
  tables.forEach(visit);
  return out;
}

/**
 * 옮기는 테이블 — 새 스키마에서 뽑는다. 손으로 적으면 새 열을 빠뜨려도 드러나지 않는다. SQLite 에만 있는 테이블·열은
 * `unmovedColumns` 가 찾는다
 */
export const TABLES: TableSpec[] = inInsertOrder(
  (Object.values(pgSchema) as unknown[]).filter(
    (t): t is PgTable => is(t, PgTable) && t !== pgSchema.sqliteImport,
  ),
).map(specOf);

/** 옛 스키마에는 있는데 옮기지 않는 것. `workspace_id` 는 `org_id` 가 대신한다 */
export function unmovedColumns(actual: ReadonlyMap<string, Iterable<string>>): string[] {
  const out: string[] = [];
  for (const [table, columns] of actual) {
    const spec = TABLES.find((t) => t.name === table);
    if (!spec) {
      out.push(table);
      continue;
    }
    const moved = new Set(spec.columns.map((c) => c.name));
    if (moved.has("org_id")) moved.add("workspace_id");
    if (table === "workspaces") moved.add("id");
    for (const column of columns) if (!moved.has(column)) out.push(`${table}.${column}`);
  }
  return out;
}

export const sqliteSchemaColumns: ReadonlyMap<string, Iterable<string>> = sqliteTables;

// ── 값 ────────────────────────────────────────────────────────────────────────

/** PostgreSQL 에 넣을 값과, 견줄 때 쓸 글자. `replaced` 는 담을 수 없는 글자를 바꿨다는 뜻이다 */
export type Converted = { value: unknown; canonical: string | null; replaced: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_TIME = 8_640_000_000_000_000;

/** PostgreSQL 은 NUL 과 짝 없는 서로게이트를 담지 못한다. 에이전트의 도구 출력에 섞일 수 있다 */
const storable = (text: string): string => text.toWellFormed().replaceAll("\0", "\uFFFD");

function storableJson(value: unknown): unknown {
  if (typeof value === "string") return storable(value);
  if (Array.isArray(value)) return value.map(storableJson);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [storable(k), storableJson(v)]));
}

/** 열쇠의 순서와 빈칸이 달라도 같은 글자 — jsonb 는 둘 다 바꾼다 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** SQLite 에서 읽은 값을 바꾼다. 같은 값으로 담을 수 없으면 까닭을 글로 돌려준다 */
export function convert(raw: unknown, column: ColumnSpec): Converted | string {
  if (column.from === null) return { value: DEFAULT_ORG_ID, canonical: DEFAULT_ORG_ID, replaced: false };
  if (raw === null) {
    return column.nullable ? { value: null, canonical: null, replaced: false } : "값이 없습니다";
  }
  const { kind } = column;
  if (kind === "integer" || kind === "bigint" || kind === "boolean" || kind === "time") {
    if (typeof raw !== "number" || !Number.isSafeInteger(raw)) return "정수가 아닙니다";
    if (kind === "integer" && Math.abs(raw) > 0x7fffffff) return "너무 큰 수입니다";
    if (kind === "boolean") {
      if (raw !== 0 && raw !== 1) return "참과 거짓이 아닙니다";
      return { value: raw === 1, canonical: String(raw === 1), replaced: false };
    }
    if (kind === "time") {
      if (Math.abs(raw) > MAX_TIME) return "시각이 아닙니다";
      return { value: new Date(raw).toISOString(), canonical: String(raw), replaced: false };
    }
    return { value: raw, canonical: String(raw), replaced: false };
  }
  if (typeof raw !== "string") return "글자가 아닙니다";
  if (kind === "uuid") {
    return UUID.test(raw) ? { value: raw, canonical: raw, replaced: false } : "UUID가 아닙니다";
  }
  if (kind === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return "JSON이 아닙니다";
    }
    const before = canonicalJson(parsed);
    const canonical = canonicalJson(storableJson(parsed));
    const replaced = before !== canonical;
    // 바꿀 것이 없으면 원문을 넣는다 — 다시 쓰면 큰 수의 자릿수를 잃는다
    return { value: replaced ? JSON.stringify(storableJson(parsed)) : raw, canonical, replaced };
  }
  const text = storable(raw);
  return { value: text, canonical: text, replaced: text !== raw };
}

/** PostgreSQL 에서 읽은 값을 견줄 글자로 */
export function canonicalPg(value: unknown, kind: Kind): string | null {
  if (value === null || value === undefined) return null;
  if (kind === "time") return String((value as Date).getTime());
  if (kind === "json") return canonicalJson(value);
  return String(value);
}

export type TableDigest = { table: string; rows: number; sha256: string };

/** 줄을 차례로 받아 줄 수와 해시를 낸다 */
export class Digester {
  readonly #hash = createHash("sha256");
  #rows = 0;
  constructor(private readonly table: string) {}

  /** NULL 과 빈 글자를 가르고, JSON 배열이라 값의 경계가 섞이지 않는다 */
  add(values: (string | null)[]): void {
    this.#hash.update(`${JSON.stringify(values)}\n`);
    this.#rows++;
  }

  result(): TableDigest {
    return { table: this.table, rows: this.#rows, sha256: this.#hash.digest("hex") };
  }
}

export const overallDigest = (digests: TableDigest[]): string =>
  createHash("sha256")
    .update(digests.map((d) => `${d.table} ${d.rows} ${d.sha256}\n`).join(""))
    .digest("hex");
