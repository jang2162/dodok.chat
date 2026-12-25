import {
  assertMigrationsApplied,
  coreDbSource,
  getMigrationStatus,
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
import { migrationsFolder } from "../runtime";
import { importIfNeeded, importState, assertUsable } from "../sqlite-import/import";
import type { RelocateFiles } from "../sqlite-import/files";
import type { Pg } from "./pg";

const SOURCES: MigrationSource[] = [coreDbSource];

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
      `적용하지 않은 마이그레이션이 이미 적용한 것보다 앞에 있습니다(when: ${skipped.map((f) => f.folderMillis).join(", ")}). drizzle-pg/meta/_journal.json 에서 when 을 가장 늦은 값으로 바꾸세요.`,
    );
  }
  return files.filter((f) => f.folderMillis > last);
}

/** core 다음에 도는 이 앱의 것. 옮기지 않은 SQLite 도 남은 일로 센다 — 그 전에 서버가 뜨면 빈 자료를 지금 것으로 보인다 */
function serviceMigrator(db: Pg, opts: MigrateOptions, log: Log = () => {}): ServiceMigrator {
  const dir = opts.dir ?? migrationsFolder();
  return {
    name: "dodok",
    async migrate({ pool }) {
      const pending = await pendingFiles(pool, dir);
      await drizzleMigrate(drizzle(pool), { migrationsFolder: dir, ...RECORDS });
      log(pending.length === 0 ? "dodok: 적용할 것이 없습니다" : `dodok: ${pending.length}건 적용`);
      await importIfNeeded(db, opts.sqliteFile, log, opts.files);
    },
    async pending({ pool }) {
      const state = await importState(db, opts.sqliteFile);
      return (await pendingFiles(pool, dir)).length + (state === "pending" || state === "stale" ? 1 : 0);
    },
  };
}

/** core, 이 앱의 스키마, SQLite 옮기기의 순서로 한다. 두 번 돌려도 된다. `limits: false` 로 연 풀을 준다 */
export async function migratePg(db: Pg, opts: MigrateOptions, log: Log = () => {}): Promise<void> {
  await runMigrations({ pool: db.pool, sources: SOURCES, service: serviceMigrator(db, opts, log), log });
}

export const pgMigrationStatus = (db: Pg, opts: MigrateOptions): Promise<MigrationStatus> =>
  getMigrationStatus({ pool: db.pool, sources: SOURCES, service: serviceMigrator(db, opts) });

/** 적용하거나 옮기지 않은 것이 있으면 할 일을 담아 던진다. 서버가 뜨기 전에 부른다 */
export async function assertMigrated(db: Pg, opts: MigrateOptions): Promise<void> {
  assertUsable(await importState(db, opts.sqliteFile), opts.sqliteFile);
  await assertMigrationsApplied({
    pool: db.pool,
    sources: SOURCES,
    service: serviceMigrator(db, opts),
    command: "dodok-server migrate",
  });
}

/** 서버가 `withTenant` 밖에서 직접 읽고 쓰는 테이블 — 로그인과 알림 받을 기기. 조직의 것이 아니다 */
const LOGIN_TABLES = ["user", "session", "account", "verification", "push_subscriptions", "push_devices"];

/**
 * 서버(`serve`) 전용 DB 로그인에 필요한 권한만 준다. `migrate` 를 돌린 로그인으로 부르고 몇 번 불러도 같다. `password` 를 주면 로그인이
 * 없을 때 만들고 비밀번호를 그 값으로 맞춘다. 조직 테이블은 주지 않는다 — `withTenant` 를 빠뜨린 질의가 권한 오류로 드러나야 한다
 */
export async function grantAppLogin(db: Pg, login: string, password?: string): Promise<void> {
  const role = pg.escapeIdentifier(login);
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    if (password !== undefined) {
      const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [login]);
      // 역할을 고치는 문장은 매개변수를 받지 않는다. RLS 를 우회하는 로그인이면 아래에서 거절되어 비밀번호도 되돌아간다
      await client.query(
        `${rowCount ? "ALTER" : "CREATE"} ROLE ${role} LOGIN PASSWORD ${pg.escapeLiteral(password)}`,
      );
    }
    await client.query("SELECT core.grant_app_login($1::regrole)", [role]);
    // 뜨기 전에 남은 마이그레이션과 옮긴 기록을 본다
    await client.query(`GRANT USAGE ON SCHEMA ${RECORDS.migrationsSchema} TO ${role}`);
    await client.query(
      `GRANT SELECT ON ${RECORDS.migrationsSchema}.${RECORDS.migrationsTable}, public.sqlite_import TO ${role}`,
    );
    await client.query(`GRANT UPDATE (served_at) ON public.sqlite_import TO ${role}`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${LOGIN_TABLES.map((t) => `public."${t}"`).join(", ")} TO ${role}`,
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
