import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDbMode, withSystem } from "@sillplate/db";
import { CompiledQuery, type Transaction } from "kysely";
import type { Pg } from "../db/pg";
import { avatarFileOf } from "../modules/profile/avatars";
import { SqliteImportError } from "./error";
import type { FileRefs, RelocateFiles } from "./files";
import { hashSourceFiles, type PgRow, type SourceCheck, SqliteSource } from "./source";
import { canonicalPg, Digester, overallDigest, TABLES, type TableDigest, type TableSpec } from "./tables";

/** 0.3.0 앞의 SQLite 를 PostgreSQL 로 옮긴다. 1.0.0 에서 이 폴더째 지운다 */

const MARKER = "sqlite-import.json";
/** PostgreSQL 의 문장 하나가 받는 매개변수는 65,535개까지다 */
const MAX_PARAMS = 30_000;
const MAX_BATCH_CHARS = 4_000_000;
const FETCH = 500;

type Log = (line: string) => void;
type Trx = Transaction<any>;

/**
 * - `none`: 옮길 SQLite 가 없다
 * - `pending`: 아직 옮기지 않았다
 * - `done`: 옮겼고 그 뒤로 SQLite 가 그대로다
 * - `stale`: 옮긴 뒤에 이전 서버가 SQLite 에 더 썼고, 새 서버는 아직 한 번도 뜨지 않았다. 비우고 다시 옮기면 된다
 * - `conflict`: 새 서버가 뜬 적이 있는데 SQLite 도 바뀌었다(되돌렸다가 다시 올렸다). 어느 쪽을 남길지 사람이 정한다
 * - `lost`: 이 폴더의 SQLite 를 옮긴 적이 있는데 이 DB 에는 기록이 없다(DB 를 잃었거나 다른 DB 를 가리킨다)
 */
export type ImportState = "none" | "pending" | "done" | "stale" | "conflict" | "lost";

export const markerOf = (file: string): string => join(dirname(file), MARKER);

type ImportRecord = { files: string; tables: TableDigest[]; served: boolean };

export async function readRecord(pg: Pg): Promise<ImportRecord | undefined> {
  const { rows } = await pg.pool.query<{ ready: boolean }>(
    "SELECT to_regclass('public.sqlite_import') IS NOT NULL AS ready",
  );
  if (!rows[0]?.ready) return undefined;
  const found = await pg.pool.query<ImportRecord>(
    "SELECT files, tables, served_at IS NOT NULL AS served FROM public.sqlite_import",
  );
  return found.rows[0];
}

export async function importState(pg: Pg, file: string): Promise<ImportState> {
  if (file === ":memory:" || !existsSync(file)) return "none";
  const record = await readRecord(pg);
  if (!record) return existsSync(markerOf(file)) ? "lost" : "pending";
  if ((await hashSourceFiles(file)) === record.files) return "done";
  // 도구로 열어 보기만 해도 바이트는 달라질 수 있다. 그때는 내용을 견준다
  const source = await SqliteSource.open(file);
  try {
    const { problems, digests } = source.check();
    // 앞 버전의 기록에는 이제 옮기지 않는 로그인의 표도 있다 — 지금 옮기는 표끼리만 견준다
    const then = new Map(record.tables.map((t) => [t.table, t.sha256]));
    if (problems.length === 0 && digests.every((d) => then.get(d.table) === d.sha256)) return "done";
    return record.served ? "conflict" : "stale";
  } finally {
    source.close();
  }
}

/** 이대로 뜨면 옛 자료나 빈 자료를 지금 것으로 보이게 되는 상태면 할 일을 담아 던진다 */
export function assertUsable(state: ImportState, file: string): void {
  const start = `PostgreSQL을 백업(pg_dump)한 뒤 비우고, ${markerOf(file)} 파일을 삭제하고 migrate를 다시 실행하세요.`;
  if (state === "stale") {
    throw new SqliteImportError(
      `SQLite 파일이 PostgreSQL로 가져온 뒤에 변경됐습니다: ${file}\n이전 버전의 서버가 저장한 데이터가 더 있습니다. 이전 서버를 중지하고 migrate를 다시 실행하세요(다시 배포하면 됩니다).`,
    );
  }
  if (state === "conflict") {
    throw new SqliteImportError(
      `SQLite 파일이 PostgreSQL로 가져온 뒤에 변경됐습니다: ${file}\n새 버전의 서버도 PostgreSQL에 데이터를 저장했을 수 있습니다. 한쪽만 사용할 수 있습니다.\n` +
        "PostgreSQL의 데이터를 사용하려면: SQLite 파일을 다른 폴더로 이동하세요.\n" +
        `SQLite의 데이터를 사용하려면: ${start}`,
    );
  }
  if (state === "lost") {
    throw new SqliteImportError(
      "이 폴더의 SQLite는 이미 가져온 적이 있는데 연결한 PostgreSQL에는 그 기록이 없습니다. DB 주소와 볼륨을 확인하고, 데이터를 잃었으면 백업을 복원하세요.\n" +
        `SQLite의 이전 데이터로 다시 시작하려면: ${start}`,
    );
  }
}

const query = <R>(trx: Trx, text: string, values: unknown[] = []) =>
  trx.executeQuery<R>(CompiledQuery.raw(text, values));

const nameOf = (spec: TableSpec): string => `public."${spec.name}"`;
const columnsOf = (spec: TableSpec): string => spec.columns.map((c) => `"${c.name}"`).join(", ");

async function insertAll(trx: Trx, spec: TableSpec, rows: Iterable<PgRow>): Promise<void> {
  const width = spec.columns.length;
  const maxRows = Math.floor(MAX_PARAMS / width);
  let batch: PgRow[] = [];
  let chars = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const tuples = batch.map(
      (_, r) => `(${spec.columns.map((__, c) => `$${r * width + c + 1}`).join(", ")})`,
    );
    // 반응의 순번은 DB 가 매기는 열이지만 옮길 때는 옛 순서를 그대로 넣는다
    await query(
      trx,
      `INSERT INTO ${nameOf(spec)} (${columnsOf(spec)}) OVERRIDING SYSTEM VALUE VALUES ${tuples.join(", ")}`,
      batch.flat(),
    );
    batch = [];
    chars = 0;
  };
  for (const row of rows) {
    batch.push(row);
    for (const value of row) if (typeof value === "string") chars += value.length;
    if (batch.length === maxRows || chars > MAX_BATCH_CHARS) await flush();
  }
  await flush();
}

async function digestTable(trx: Trx, spec: TableSpec): Promise<TableDigest> {
  const digester = new Digester(spec.name);
  const order = spec.order.map((c) => `"${c.name}"`).join(", ") || "1";
  await query(
    trx,
    `DECLARE import_rows NO SCROLL CURSOR FOR SELECT ${columnsOf(spec)} FROM ${nameOf(spec)} ORDER BY ${order}`,
  );
  for (;;) {
    const { rows } = await query<Record<string, unknown>>(trx, `FETCH ${FETCH} FROM import_rows`);
    for (const row of rows) digester.add(spec.columns.map((c) => canonicalPg(row[c.name], c)));
    if (rows.length < FETCH) break;
  }
  await query(trx, "CLOSE import_rows");
  return digester.result();
}

export function formatDigests(source: TableDigest[], target?: TableDigest[]): string[] {
  return source.map((a, i) => {
    const b = target?.[i];
    const same =
      b === undefined ? "" : b.sha256 === a.sha256 && b.rows === a.rows ? "  일치" : `  다름(${b.rows}행)`;
    return `${a.table.padEnd(28)}${String(a.rows).padStart(8)}행  ${a.sha256.slice(0, 16)}${same}`;
  });
}

async function fileRefs(trx: Trx): Promise<FileRefs> {
  const list = async (text: string) => (await query<{ x: string }>(trx, text)).rows.map((r) => r.x);
  const urls = await list(
    "SELECT DISTINCT avatar_url AS x FROM (SELECT avatar_url FROM public.users UNION ALL SELECT avatar_url FROM public.agents) a WHERE avatar_url IS NOT NULL",
  );
  return {
    attachments: await list("SELECT DISTINCT sha256 AS x FROM public.attachments"),
    avatars: urls.map(avatarFileOf).filter((f) => f !== null),
    gateways: await list("SELECT id::text AS x FROM public.gateways"),
  };
}

const REFUSED = "SQLite 데이터를 가져오지 않았습니다. PostgreSQL에는 아무것도 저장하지 않았습니다.";

export function assertImportable({ problems }: SourceCheck): void {
  if (problems.length === 0) return;
  throw new SqliteImportError(
    [`${REFUSED} 아래 문제를 해결하고 다시 실행하세요.`, ...problems.map((p) => `- ${p}`)].join("\n"),
  );
}

/**
 * 이 버전은 계정을 옮기지 못한다. 옮길 차례인 SQLite 에 계정이 있으면 무엇이든 쓰기 전에 던진다 — PostgreSQL 의 표를 먼저 만들면 0.22.0 도
 * 그 DB 에 옮기지 못한다
 */
export async function assertNoLogins(state: ImportState, file: string): Promise<void> {
  if (state !== "pending" && state !== "stale") return;
  const source = await SqliteSource.open(file);
  try {
    refuseLogins(source);
  } finally {
    source.close();
  }
}

export function refuseLogins(source: SqliteSource): void {
  const n = source.logins();
  if (n === 0) return;
  throw new SqliteImportError(
    `이 버전으로는 SQLite의 계정 ${n}개를 가져올 수 없습니다. 0.22.0으로 먼저 올려 데이터를 가져온 뒤 이 버전으로 올리세요. PostgreSQL에는 아무것도 저장하지 않았습니다.`,
  );
}

export type ImportHooks = {
  /** 파일을 조직의 폴더로 잇는다(files.ts). 던지면 DB 도 되돌린다 */
  files?: RelocateFiles;
  /** 시험용 — 넣은 뒤 견주기 전에 부른다 */
  beforeCompare?: (trx: Trx) => Promise<void>;
};

/**
 * SQLite 를 옮긴다. 원본은 읽기만 한다. 먼저 모든 값을 살피고, 한 트랜잭션에서 넣고 **다시 읽어 내용까지** 견준다. 하나라도 다르면 모두
 * 되돌린다. `replace` 면 앞서 옮긴 것을 같은 트랜잭션에서 비운다.
 * 조직을 가로지르는 시스템 작업(withSystem)이다
 */
export async function importSqlite(
  pg: Pg,
  file: string,
  log: Log,
  opts: ImportHooks & { replace?: boolean } = {},
): Promise<void> {
  const mode = await getDbMode(pg.pool);
  if (!mode) throw new SqliteImportError("DB 마이그레이션이 적용되지 않았습니다. migrate를 먼저 실행하세요.");
  log(`SQLite 데이터를 가져옵니다: ${file}`);
  const source = await SqliteSource.open(file);
  try {
    refuseLogins(source);
    const check = source.check();
    assertImportable(check);
    for (const { column, count } of check.replaced)
      log(`${column}: 저장할 수 없는 문자(NUL 등)를 바꿔서 저장한 값 ${count}개`);
    await withSystem(
      pg.db,
      async (trx: Trx) => {
        if (opts.replace) {
          log("이전에 가져온 데이터를 삭제하고 다시 가져옵니다.");
          for (const spec of TABLES.toReversed()) await query(trx, `DELETE FROM ${nameOf(spec)}`);
          await query(trx, "DELETE FROM public.sqlite_import");
        }
        for (const spec of TABLES) {
          const { rows } = await query(trx, `SELECT 1 FROM ${nameOf(spec)} LIMIT 1`);
          if (rows.length > 0) {
            throw new SqliteImportError(
              `${REFUSED} PostgreSQL의 ${spec.name}에 이미 데이터가 있습니다. 빈 DB를 연결하거나, PostgreSQL의 데이터를 사용하려면 SQLite 파일을 다른 폴더로 이동하세요.`,
            );
          }
        }
        for (const spec of TABLES) await insertAll(trx, spec, source.insertRows(spec));
        await query(
          trx,
          `SELECT setval('public.message_reactions_position_seq', greatest(max("position"), 1), max("position") IS NOT NULL)
           FROM public.message_reactions`,
        );
        await opts.beforeCompare?.(trx);

        const target: TableDigest[] = [];
        for (const spec of TABLES) target.push(await digestTable(trx, spec));
        for (const line of formatDigests(check.digests, target)) log(line);
        const different = check.digests.filter(
          (a, i) => a.rows !== target[i]?.rows || a.sha256 !== target[i]?.sha256,
        );
        if (different.length > 0) {
          throw new SqliteImportError(
            `${REFUSED} 가져온 내용이 원본과 다릅니다: ${different.map((d) => d.table).join(", ")}.`,
          );
        }
        // 마이그레이션은 빈 DB 에 먼저 돌았다 — 옮긴 실행과 세션의 프로그램은 여기서 적는다(0009 와 같은 일)
        for (const table of ["runs", "agent_sessions"])
          await query(
            trx,
            `UPDATE public.${table} t SET program = a.program FROM public.agents a
             WHERE a.org_id = t.org_id AND a.id = t.agent_id AND a.program IS NOT NULL`,
          );
        await opts.files?.(await fileRefs(trx), log);
        if ((await hashSourceFiles(file)) !== source.files) {
          throw new SqliteImportError(
            `${REFUSED} 가져오는 동안 원본이 변경됐습니다. 이전 서버를 중지하고 다시 실행하세요.`,
          );
        }
        await query(
          trx,
          "INSERT INTO public.sqlite_import (files, digest, tables, imported_at) VALUES ($1, $2, $3, now())",
          [source.files, overallDigest(check.digests), JSON.stringify(check.digests)],
        );
      },
      mode,
    );
  } finally {
    source.close();
  }
  writeMarker(file);
  log("SQLite 데이터를 모두 가져왔습니다. 원본 파일은 그대로 있습니다.");
}

/** DB 를 잃은 뒤 옛 SQLite 를 지금 자료인 듯 다시 옮기지 않게, 옮겼다는 표지를 폴더에도 남긴다 */
function writeMarker(file: string): void {
  const text = {
    note: "dodok.sqlite was imported into PostgreSQL. Do not delete this file.",
    importedAt: new Date().toISOString(),
  };
  writeFileSync(markerOf(file), `${JSON.stringify(text, null, 2)}\n`);
}

/** `migrate` 가 스키마를 적용한 뒤 부른다. 옮길 것이 없으면 아무것도 하지 않는다 */
export async function importIfNeeded(pg: Pg, file: string, log: Log, files?: RelocateFiles): Promise<void> {
  const state = await importState(pg, file);
  if (state === "pending" || state === "stale")
    return importSqlite(pg, file, log, {
      replace: state === "stale",
      ...(files === undefined ? {} : { files }),
    });
  assertUsable(state, file);
  // 커밋한 뒤 표지를 남기기 전에 꺼졌으면 여기서 남긴다
  if (state === "done" && !existsSync(markerOf(file))) writeMarker(file);
}

/** 새 서버가 떴다 — 이 뒤로 PostgreSQL 에 새 글이 있을 수 있으니 SQLite 가 바뀌어도 비우고 다시 옮기지 않는다 */
export async function markServed(pg: Pg): Promise<void> {
  await pg.pool.query("UPDATE public.sqlite_import SET served_at = now() WHERE served_at IS NULL");
}
