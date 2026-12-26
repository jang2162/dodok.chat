import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { sqliteMigrationsFolder } from "../runtime";
import { SqliteImportError } from "./error";
import { openSqlite, type SqliteDb } from "./open";
import { assertSpace, type FreeBytes } from "./space";
import {
  convert,
  convertPlain,
  Digester,
  TABLES,
  type TableDigest,
  type TableSpec,
  unmovedColumns,
} from "./tables";

/** `-wal` 에는 강제로 꺼진 서버의 마지막 저장이 남아 있다. `-shm` 은 열 때 다시 만들어진다 */
const SUFFIXES = ["", "-wal", "-journal"];
/** 한 테이블에서 보여 줄 문제의 수 */
const MAX_SHOWN = 5;

/** 원본 파일들의 바이트 해시 — 옮기는 동안, 또는 옮긴 뒤에 누가 고쳤는지 본다 */
export async function hashSourceFiles(file: string): Promise<string> {
  const total = createHash("sha256");
  for (const suffix of SUFFIXES) {
    if (!existsSync(file + suffix)) continue;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file + suffix)) hash.update(chunk as Buffer);
    total.update(`${suffix} ${hash.digest("hex")}\n`);
  }
  return total.digest("hex");
}

export type SourceCheck = {
  /** 하나라도 있으면 옮기지 않는다 */
  problems: string[];
  digests: TableDigest[];
  /** 담을 수 없는 글자를 바꾼 값의 수 — 멈출 까닭은 아니고 알리기만 한다 */
  replaced: { column: string; count: number }[];
};

type Row = Record<string, unknown>;
export type PgRow = unknown[];

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * 0.3.0 앞의 SQLite. **원본은 읽기만 한다** — 임시 폴더에 복사한 사본을 열고, 옛 마이그레이션을 끝까지 돌린 다음(첨부 이름의 NFC 보정까지)
 * 읽는다. 그래서 어느 0.x 의 DB 에서나 바로 올라온다
 */
export class SqliteSource {
  private constructor(
    readonly sqlite: Database.Database,
    private readonly dir: string,
    /** 복사한 원본 파일들의 해시 */
    readonly files: string,
  ) {}

  /** 복사하는 동안 원본이 바뀌었거나, 손상됐거나, 이 판보다 새로운 DB 면 던진다 */
  static async open(file: string, free?: FreeBytes): Promise<SqliteSource> {
    const size = SUFFIXES.reduce((sum, x) => sum + (existsSync(file + x) ? statSync(file + x).size : 0), 0);
    // 사본만큼에, 옛 마이그레이션이 테이블을 다시 만들며 쓰는 만큼을 더한다
    assertSpace(tmpdir(), size * 2, "SQLite 사본을 만들 디스크 공간이 부족합니다.", free);
    const dir = mkdtempSync(join(tmpdir(), "dodok-sqlite-"));
    try {
      const copy = join(dir, "dodok.sqlite");
      const files = await hashSourceFiles(file);
      for (const suffix of SUFFIXES)
        if (existsSync(file + suffix)) copyFileSync(file + suffix, copy + suffix);
      if ((await hashSourceFiles(copy)) !== files || (await hashSourceFiles(file)) !== files) {
        throw new SqliteImportError(
          "SQLite 파일을 읽는 동안 내용이 변경됐습니다. 이전 서버를 중지하고 다시 실행하세요.",
        );
      }
      return new SqliteSource(openCopy(copy), dir, files);
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  close(): void {
    this.sqlite.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** 넣을 줄. 부모가 먼저 온다 */
  *insertRows(spec: TableSpec): Generator<PgRow> {
    for (const row of this.#read(spec, insertOrder(spec))) {
      yield spec.columns.map((column, i) => {
        const converted = convert(row[`v${i}`], column);
        // check 가 먼저 모두 보았다
        if (typeof converted === "string") throw new Error(`${spec.name}.${column.name}: ${converted}`);
        return converted.value;
      });
    }
  }

  /** 옮길 수 있는지 모든 값을 살피고 내용의 해시를 낸다. 아무것도 쓰지 않는다 */
  check(): SourceCheck {
    const problems = [...this.#schemaProblems(), ...this.#referenceProblems()];
    if (problems.length > 0) return { problems, digests: [], replaced: [] };
    const digests: TableDigest[] = [];
    const replaced = new Map<string, number>();
    for (const spec of TABLES) {
      const digester = new Digester(spec.name);
      const found: string[] = [];
      let at = 0;
      const order = spec.order.map((c) => c.from).join(", ");
      for (const row of this.#read(spec, order === "" ? "1" : order, true)) {
        at++;
        const values: (string | null)[] = [];
        for (const [i, column] of spec.columns.entries()) {
          const converted = convertPlain(row[`v${i}`], column);
          if (typeof converted === "string") {
            found.push(`${spec.name}.${column.name}(${at}번째 행): ${converted}.`);
            continue;
          }
          // 읽을 때 이미 바뀐 깨진 글자는 바이트 수로만 드러난다
          const raw = row[`v${i}`];
          const bytes = row[`b${i}`];
          const broken = typeof raw === "string" && bytes !== undefined && Buffer.byteLength(raw) !== bytes;
          if (converted.replaced || broken) {
            const name = `${spec.name}.${column.name}`;
            replaced.set(name, (replaced.get(name) ?? 0) + 1);
          }
          values.push(converted.canonical);
        }
        digester.add(values);
      }
      problems.push(...found.slice(0, MAX_SHOWN));
      if (found.length > MAX_SHOWN)
        problems.push(`${spec.name}에 문제가 ${found.length - MAX_SHOWN}개 더 있습니다.`);
      digests.push(digester.result());
    }
    return {
      problems,
      digests: problems.length > 0 ? [] : digests,
      replaced: [...replaced].map(([column, count]) => ({ column, count })),
    };
  }

  #read(spec: TableSpec, order: string, bytes = false): IterableIterator<Row> {
    const fields = spec.columns.flatMap((c, i) =>
      c.from === null
        ? []
        : [
            `${c.from} AS v${i}`,
            ...(bytes && (c.kind === "text" || c.kind === "json")
              ? [`length(CAST(${c.from} AS BLOB)) AS b${i}`]
              : []),
          ],
    );
    return this.sqlite
      .prepare(`SELECT ${fields.join(", ")} FROM "${spec.name}" ORDER BY ${order}`)
      .iterate() as IterableIterator<Row>;
  }

  /** 모르는 테이블이나 열을 두고 가면 그 내용이 말없이 사라진다 */
  #schemaProblems(): string[] {
    const tables = this.sqlite
      .prepare(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
           AND name <> '__drizzle_migrations' AND name NOT LIKE 'messages\\_fts%' ESCAPE '\\'`,
      )
      .pluck()
      .all() as string[];
    const actual = new Map(
      tables.map((t) => [
        t,
        this.sqlite.prepare(`SELECT name FROM pragma_table_info(?)`).pluck().all(t) as string[],
      ]),
    );
    return unmovedColumns(actual).map((name) => `${name}: 이 버전이 모르는 테이블이나 열입니다.`);
  }

  #referenceProblems(): string[] {
    const broken = this.sqlite.pragma("foreign_key_check") as { table: string }[];
    const orgs = this.sqlite.prepare("SELECT count(*) FROM workspaces").pluck().get() as number;
    // SQLite 에서는 users 를 가리켰다. 기기는 로그인의 것이라 이제 계정(user)을 가리킨다
    const devices = this.sqlite
      .prepare(
        `SELECT count(*) FROM (SELECT user_id FROM push_subscriptions UNION ALL SELECT user_id FROM push_devices)
         WHERE user_id NOT IN (SELECT id FROM user)`,
      )
      .pluck()
      .get() as number;
    return [
      ...[...new Set(broken.map((b) => b.table))].map((t) => `${t}: 없는 것을 가리키는 행이 있습니다.`),
      ...(orgs > 1 ? [`workspaces: 워크스페이스가 ${orgs}개입니다. 하나만 가져올 수 있습니다.`] : []),
      ...(devices > 0 ? [`알림 받을 기기 ${devices}개가 없는 계정을 가리킵니다.`] : []),
    ];
  }
}

/** 자기 테이블을 가리키면 뿌리부터 깊이 순으로 — 한 번에 넣는 묶음이 나뉘어도 부모가 먼저다 */
function insertOrder(spec: TableSpec): string {
  if (spec.parent === null) return "rowid";
  const t = `"${spec.name}"`;
  return `(WITH RECURSIVE up(id, depth) AS (
      SELECT p."${spec.parent}", 1 FROM ${t} p WHERE p.id = ${t}.id AND p."${spec.parent}" IS NOT NULL
      UNION ALL SELECT p."${spec.parent}", up.depth + 1 FROM up JOIN ${t} p ON p.id = up.id
        WHERE p."${spec.parent}" IS NOT NULL AND up.depth < 1000
    ) SELECT coalesce(max(depth), 0) FROM up), rowid`;
}

function openCopy(copy: string): Database.Database {
  const refuse = (why: string): never => {
    throw new SqliteImportError(`SQLite 데이터를 가져올 수 없습니다. ${why}`);
  };
  let db: SqliteDb | undefined;
  try {
    db = openSqlite(copy);
    const damage = (db.$client.pragma("integrity_check(5)") as { integrity_check: string }[])
      .map((r) => r.integrity_check)
      .filter((m) => m !== "ok");
    if (damage.length > 0) refuse(`파일이 손상됐습니다: ${damage.join("; ")}`);
    // Drizzle 은 자기가 모르는 더 새로운 기록을 말없이 지나친다
    const known = Math.max(
      ...readMigrationFiles({ migrationsFolder: sqliteMigrationsFolder() }).map((m) => m.folderMillis),
    );
    const last = db.$client.prepare("SELECT max(created_at) FROM __drizzle_migrations").pluck().get();
    if (Number(last) > known) refuse("이 버전보다 새로운 서버가 만든 파일입니다.");
    return db.$client;
  } catch (e) {
    db?.$client.close();
    if (e instanceof SqliteImportError) throw e;
    return refuse(`파일을 열거나 최신 스키마로 업데이트하지 못했습니다: ${reasonOf(e)}`);
  }
}
