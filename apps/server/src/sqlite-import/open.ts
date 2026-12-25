import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { sqliteMigrationsFolder } from "../runtime";
import * as authSchema from "./auth-schema";
import { assertTrigramSupport } from "./fts";
import { backfillNfcAttachmentNames } from "./nfc-backfill";
import * as schema from "./schema.sqlite";

/** 0.3.0 앞의 DB 파일을 열어 옛 마이그레이션을 끝까지 돌리고 첨부 이름을 NFC 로 맞춘다 — 원본이 아니라 사본에만 쓴다 */
export function openSqlite(file: string) {
  const sqlite = new Database(file);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    const db = drizzle(sqlite, { schema: { ...schema, ...authSchema } });
    assertTrigramSupport(sqlite);
    migrate(db, { migrationsFolder: sqliteMigrationsFolder() });
    backfillNfcAttachmentNames(db);
    return db;
  } catch (err) {
    sqlite.close();
    throw err;
  }
}

export type SqliteDb = ReturnType<typeof openSqlite>;
