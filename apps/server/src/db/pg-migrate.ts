import { authGrants, authSource } from "@sillplate/auth";
import {
  assertMigrationsApplied,
  coreDbSource,
  getMigrationStatus,
  grantAppLogin as grantLogin,
  MigrationError,
  type MigrationSource,
  type MigrationStatus,
  runMigrations,
  type ServiceMigrator,
} from "@sillplate/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as drizzleMigrate } from "drizzle-orm/node-postgres/migrator";
import { type MigrationMeta, readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";
import { assertLoginsMoved } from "../accounts/old-logins";
import { migrationsFolder } from "../runtime";
import {
  assertNoLogins,
  assertUsable,
  importIfNeeded,
  type ImportState,
  importState,
} from "../sqlite-import/import";
import type { RelocateFiles } from "../sqlite-import/files";
import type { Pg } from "./pg";

/** 로그인의 표는 이 앱의 것보다 먼저다 — 푸시 구독이 그 세션을 가리킨다 */
const SOURCES: MigrationSource[] = [coreDbSource, authSource];

/** 기록의 자리는 한 번 정하면 바꾸지 않는다 — 다르면 이미 돌린 것을 처음부터 다시 돌린다 */
const RECORDS = { migrationsSchema: "drizzle", migrationsTable: "__drizzle_migrations" };

type Log = (line: string) => void;
/** `sqliteFile` 은 0.3.0 앞의 DB 파일 — 있으면 스키마 다음에 옮긴다 */
export type MigrateOptions = { sqliteFile: string; dir?: string; files?: RelocateFiles };

/**
 * 아직 적용하지 않은 파일. Drizzle 처럼 마지막 기록보다 늦은 것으로 센다 — 개수로 견주면 더 새로운 판이 올린 DB 에서 되돌린 앱이 뜨지
 * 않는다. 마지막 기록보다 이른데 기록에 없는 파일은 Drizzle 이 말없이 건너뛰므로(두 브랜치의 것이 뒤바뀌어 합쳐졌을 때) 여기서 멈춘다
 */
async function pendingFiles(pool: pg.Pool, dir: string): Promise<MigrationMeta[]> {
  const files = readMigrationFiles({ migrationsFolder: dir });
  const table = `${RECORDS.migrationsSchema}.${RECORDS.migrationsTable}`;
  const exists = await pool.query<{ ok: boolean }>("SELECT to_regclass($1) IS NOT NULL AS ok", [table]);
  if (!exists.rows[0]?.ok) return files;
  const { rows } = await pool.query<{ at: string }>(`SELECT created_at AS at FROM ${table}`);
  const applied = new Set(rows.map((r) => Number(r.at)));
  const last = Math.max(0, ...applied);
  const skipped = files.filter((f) => f.folderMillis < last && !applied.has(f.folderMillis));
  if (skipped.length > 0) {
    throw new MigrationError(
      `적용하지 않은 마이그레이션이 이미 적용한 것보다 앞에 있습니다(when: ${skipped.map((f) => f.folderMillis).join(", ")}). drizzle-pg/meta/_journal.json에서 when을 가장 늦은 값으로 변경하세요.`,
    );
  }
  return files.filter((f) => f.folderMillis > last);
}

/**
 * core 다음에 도는 이 앱의 것. 옮기지 않은 SQLite 도 남은 일로 센다 — 그 전에 서버가 뜨면 빈 자료를 지금 것으로 보인다
 */
function serviceMigrator(db: Pg, opts: MigrateOptions, log: Log = () => {}): ServiceMigrator {
  const dir = opts.dir ?? migrationsFolder();
  return {
    name: "dodok",
    async migrate({ pool }) {
      const pending = await pendingFiles(pool, dir);
      await drizzleMigrate(drizzle(pool), { migrationsFolder: dir, ...RECORDS }).catch(async (err) => {
        // 확인한 뒤에 가입한 사람이 있으면 마이그레이션이 멈춘다. 그 까닭을 말로 낸다
        await assertLoginsMoved(pool);
        throw err;
      });
      log(pending.length === 0 ? "dodok: 적용할 것이 없습니다" : `dodok: ${pending.length}건 적용`);
      await importIfNeeded(db, opts.sqliteFile, log, opts.files);
    },
    async pending({ pool }) {
      const state = await importState(db, opts.sqliteFile);
      return (await pendingFiles(pool, dir)).length + (state === "pending" || state === "stale" ? 1 : 0);
    },
  };
}

/** 0.22.0 을 거치지 않은 자료면 멈춘다. 계정을 옮기는 코드가 이 버전에 없다 */
export async function assertAfter022(db: Pg, state: ImportState, opts: MigrateOptions): Promise<void> {
  await assertLoginsMoved(db.pool);
  await assertNoLogins(state, opts.sqliteFile);
}

/** core, 이 앱의 스키마, SQLite 옮기기의 순서로 한다. 두 번 돌려도 된다. `limits: false` 로 연 풀을 준다 */
export async function migratePg(db: Pg, opts: MigrateOptions, log: Log = () => {}): Promise<void> {
  await assertAfter022(db, await importState(db, opts.sqliteFile), opts);
  await runMigrations({ pool: db.pool, sources: SOURCES, service: serviceMigrator(db, opts, log), log });
}

export const pgMigrationStatus = (db: Pg, opts: MigrateOptions): Promise<MigrationStatus> =>
  getMigrationStatus({ pool: db.pool, sources: SOURCES, service: serviceMigrator(db, opts) });

/** 적용하거나 옮기지 않은 것이 있으면 할 일을 담아 던진다. 서버가 뜨기 전에 부른다 */
export async function assertMigrated(db: Pg, opts: MigrateOptions): Promise<void> {
  const state = await importState(db, opts.sqliteFile);
  assertUsable(state, opts.sqliteFile);
  await assertAfter022(db, state, opts);
  await assertMigrationsApplied({
    pool: db.pool,
    sources: SOURCES,
    service: serviceMigrator(db, opts),
    command: "dodok-server migrate",
  });
}

/** 서버가 `withTenant` 밖에서 직접 읽고 쓰는 테이블 — 알림 받을 기기. 사람의 것이라 조직이 없다 */
const LOGIN_TABLES = ["public.push_subscriptions", "public.push_devices"];

/**
 * 서버(`serve`) 전용 DB 로그인에 필요한 권한만 준다. `migrate` 를 돌린 로그인으로 부르고 몇 번 불러도 같다. `password` 를 주면 로그인이
 * 없을 때 만들고 비밀번호를 그 값으로 맞춘다. 조직 테이블은 주지 않는다 — `withTenant` 를 빠뜨린 질의가 권한 오류로 드러나야 한다
 */
export async function grantAppLogin({ pool }: Pg, login: string, password?: string): Promise<void> {
  await grantLogin({
    pool,
    login,
    ...(password === undefined ? {} : { password }),
    grants: [
      // 뜨기 전에 남은 마이그레이션과 옮긴 기록을 본다
      {
        tables: [`${RECORDS.migrationsSchema}.${RECORDS.migrationsTable}`, "public.sqlite_import"],
        privileges: ["SELECT"],
      },
      { tables: LOGIN_TABLES, privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
      ...authGrants,
    ],
  });
  // 열 하나의 권한은 위에서 받지 않는다. 여기서 실패하면 명령이 실패해 서버가 뜨지 않고, 다시 돌리면 된다
  await pool.query(`GRANT UPDATE (served_at) ON public.sqlite_import TO ${pg.escapeIdentifier(login)}`);
}
