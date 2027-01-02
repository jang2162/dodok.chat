// 0.3.0 앞의 데이터 폴더 사본에서 로그인을 지운다 — 이 버전은 계정이 든 SQLite 를 옮기지 않는데, 옮기는 길은 시험해야 한다.
// 사용: node scripts/drop-logins.mjs <dodok.sqlite>. 강제로 꺼진 서버의 `-wal` 은 그대로 `-wal` 로 남긴다
import Database from "better-sqlite3";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const LOGINS = ["push_subscriptions", "push_devices", "session", "account", "verification", "user"];

export function dropLogins(file) {
  const dir = mkdtempSync(join(tmpdir(), "dodok-drop-logins-"));
  const copy = join(dir, basename(file));
  const wal = existsSync(`${file}-wal`);
  try {
    for (const suffix of ["", "-wal"]) if (existsSync(file + suffix)) cpSync(file + suffix, copy + suffix);
    const db = new Database(copy);
    try {
      db.pragma("wal_autocheckpoint = 0");
      db.pragma("foreign_keys = OFF");
      const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
      for (const table of LOGINS) if (has.get(table)) db.prepare(`DELETE FROM "${table}"`).run();
      if (!wal) db.pragma("wal_checkpoint(TRUNCATE)");
      // 닫으면 -wal 이 본파일로 합쳐진다. 그 전에 옮긴다
      cpSync(copy, file);
      if (wal) cpSync(`${copy}-wal`, `${file}-wal`);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  rmSync(join(dirname(file), `${basename(file)}-shm`), { force: true });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) dropLogins(process.argv[2]);
