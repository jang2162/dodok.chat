import { existsSync, readdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { backupsDirOf, dumpOf, listBackups } from "./backup-keys";
import type { ServerConfig } from "./config";
import type { Db } from "./db/client";
import type { Pg } from "./db/pg";
import { agents, attachments, gateways, users } from "./db/schema";
import { removeDurably, syncDir } from "./durable-file";
import { SEALED_SUFFIX } from "./key-files";
import type { Logger } from "./logger";
import { localBlobPath } from "./modules/attachments/blob-store";
import { AVATAR_FILE, avatarFileOf } from "./modules/profile/avatars";
import { attachmentsDirOf, avatarsDirOf, gatewaysDirOf } from "./org-files";
import { type ImportState, importState, readRecord } from "./sqlite-import/import";

/**
 * 0.3.0 앞의 서버가 남긴 것 — SQLite, 옛 자리의 첨부와 사진과 Gateway 폴더, 그때의 백업. 새 서버는 읽지 않는다. 서버는 알리기만 하고,
 * 사람이 `dodok-server old-data` 로 지운다. 1.0.0 에서 sqlite-import 와 함께 없앤다
 */
type Places = Pick<
  ServerConfig,
  "dbPath" | "DODOK_DATA_DIR" | "DODOK_ATTACHMENTS_DIR" | "attachmentsDir" | "attachmentsStorage"
>;

/** 지우기 시작했다는 표시이기도 하다 — 맨 먼저 이 이름이 되고 맨 나중에 지워진다 */
const REMOVING = ".removing";
const SQLITE_EXTRAS = ["-wal", "-shm", "-journal"];
const BLOB_DIR = /^[0-9a-f]{2}$/;
const BLOB_FILE = /^[0-9a-f]{64}(\.[\w.-]+\.tmp)?$/;
const RECENT_BACKUP_MS = 24 * 3600_000;

export class OldDataError extends Error {
  constructor(readonly reasons: string[]) {
    super(`지금은 삭제할 수 없습니다.\n${reasons.map((r) => `- ${r}`).join("\n")}`);
    this.name = "OldDataError";
  }
}

export type OldPart = { what: string; paths: string[]; bytes: number };
export type OldData = {
  sqlite: OldPart;
  gateways: OldPart;
  attachments: OldPart;
  avatars: OldPart;
  backups: OldPart;
};
export const partsOf = (old: OldData): OldPart[] =>
  [old.sqlite, old.gateways, old.attachments, old.avatars, old.backups].filter((p) => p.paths.length > 0);

/** 지우면 생기는 자리 — 하드 링크로 이은 첨부는 새 자리에 남으므로 세지 않는다 */
async function bytesOf(path: string): Promise<number> {
  const info = await lstat(path);
  if (!info.isDirectory()) return info.nlink > 1 ? 0 : info.size;
  let sum = 0;
  for (const name of await readdir(path)) sum += await bytesOf(join(path, name));
  return sum;
}

async function part(what: string, paths: string[]): Promise<OldPart> {
  let bytes = 0;
  for (const path of paths) bytes += await bytesOf(path);
  return { what, paths, bytes };
}

const namesIn = async (dir: string): Promise<string[]> =>
  existsSync(dir) ? (await readdir(dir)).toSorted() : [];

export async function scanOldData(config: Places): Promise<OldData> {
  const { dbPath, DODOK_DATA_DIR: data } = config;
  const sqlite = ["", REMOVING, ...SQLITE_EXTRAS].map((x) => dbPath + x).filter((p) => existsSync(p));
  const blobs: string[] = [];
  // S3 를 쓰는 서버에 남은 로컬 첨부는 다루지 않는다 — 새 자리가 버킷이라 여기서 견줄 수 없다.
  // 폴더를 따로 정했으면 새 첨부가 그 아래 `orgs/` 에 있다. 옛 꼴의 이름만 고른다
  if (config.attachmentsStorage === "fs")
    for (const shard of await namesIn(config.attachmentsDir))
      if (BLOB_DIR.test(shard))
        for (const name of await namesIn(join(config.attachmentsDir, shard)))
          if (BLOB_FILE.test(name) && name.startsWith(shard))
            blobs.push(join(config.attachmentsDir, shard, name));
  const avatars = join(data, "avatars");
  const gatewaysDir = join(data, "gateways");
  return {
    sqlite: await part("SQLite", sqlite),
    gateways: await part("Gateway 폴더", existsSync(gatewaysDir) ? [gatewaysDir] : []),
    attachments: await part("첨부", blobs),
    avatars: await part(
      "사진",
      (await namesIn(avatars)).filter((n) => AVATAR_FILE.test(n)).map((n) => join(avatars, n)),
    ),
    backups: await part(
      "0.2.x의 백업",
      listBackups(data)
        .filter((b) => b.old)
        .map((b) => b.dir),
    ),
  };
}

const OLD_DATA_CHECK_INTERVAL_MS = 10 * 60_000;

/**
 * 남은 것이 있는지 지금 한 번 재고 알린다. 있으면 주기마다 다시 재다가, 없어지면 그만둔다 — 지우는 명령은 다른 컨테이너에서 돈다.
 * `ready` 는 첫 번째가 끝나면 풀린다. 재지 못해도 서버는 뜬다
 */
export function watchOldData(deps: { config: Places; logger: Pick<Logger, "warn">; intervalMs?: number }): {
  current(): { bytes: number } | undefined;
  close(): void;
  ready: Promise<void>;
} {
  const { config, logger } = deps;
  let found: { bytes: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const measure = async (first: boolean) => {
    try {
      const parts = partsOf(await scanOldData(config));
      found = parts.length === 0 ? undefined : { bytes: parts.reduce((n, p) => n + p.bytes, 0) };
      if (first && found)
        logger.warn(
          { bytes: found.bytes, places: parts.map((p) => p.paths[0]) },
          "files from before 0.3.0 are still here — see `dodok-server old-data check`",
        );
    } catch (err) {
      logger.warn({ err }, "files from before 0.3.0 could not be measured");
    }
    if (closed || !found) return;
    timer = setTimeout(() => void measure(false), deps.intervalMs ?? OLD_DATA_CHECK_INTERVAL_MS);
    timer.unref();
  };
  return {
    current: () => found,
    close() {
      closed = true;
      clearTimeout(timer);
    },
    ready: measure(true),
  };
}

const NOT_DONE: Record<Exclude<ImportState, "done" | "none">, string> = {
  pending: "SQLite 데이터를 아직 가져오지 않았습니다. migrate를 먼저 실행하세요.",
  stale: "가져온 뒤에 SQLite가 변경됐습니다. migrate를 다시 실행하세요.",
  conflict: "가져온 뒤에 SQLite와 PostgreSQL이 모두 변경됐습니다. 어느 쪽을 사용할지 먼저 정하세요.",
  lost: "SQLite를 가져온 적이 있지만 이 DB에는 기록이 없습니다.",
};

/** 하나라도 걸리면 까닭을 모두 담아 던진다. 아무것도 바꾸지 않는다 */
export async function assertRemovable(
  at: { pg: Pg; db: Db; config: Places; now?: Date },
  old: OldData,
): Promise<void> {
  const { pg, db, config } = at;
  const reasons: string[] = [];
  const record = await readRecord(pg);
  if (!record) reasons.push("이 DB에는 이전 버전의 데이터를 가져온 기록이 없습니다.");
  else if (!record.served) reasons.push("가져온 뒤 새 버전의 서버를 시작한 적이 없습니다.");
  const main = existsSync(config.dbPath);
  if (main && existsSync(config.dbPath + REMOVING))
    reasons.push(
      `삭제하다 멈춘 뒤 SQLite 파일이 새로 생겼습니다: ${config.dbPath}. 이전 버전의 서버를 실행했다면 어느 쪽을 사용할지 먼저 정하세요.`,
    );
  else if (main) {
    const state = await importState(pg, config.dbPath);
    if (state !== "done" && state !== "none") reasons.push(NOT_DONE[state]);
  }
  if (record) reasons.push(...(await missingInPlace(db, config, old)));
  if (!(await recentBackup(config.DODOK_DATA_DIR, at.now ?? new Date())))
    reasons.push(
      `24시간 안에 만든 백업이 없습니다. 먼저 docker compose run --rm backup now를 실행하세요(${backupsDirOf(config.DODOK_DATA_DIR)}).`,
    );
  if (reasons.length > 0) throw new OldDataError(reasons);
}

/** 옛 자리에는 있는데 새 자리에 없는 것 — DB 가 가리키는 것만 본다. 나머지는 어느 글에도 없다 */
async function missingInPlace(db: Db, config: Places, old: OldData): Promise<string[]> {
  const used = await db.section(async () => ({
    shas: (await db.selectDistinct({ sha: attachments.sha256 }).from(attachments)).map((r) => r.sha),
    avatars: [
      ...(await db.select({ url: users.avatarUrl }).from(users)),
      ...(await db.select({ url: agents.avatarUrl }).from(agents)),
    ].flatMap((r) => avatarFileOf(r.url) ?? []),
    gateways: (await db.select({ id: gateways.id }).from(gateways)).map((r) => r.id),
  }));
  const oldPaths = new Set([...old.attachments.paths, ...old.avatars.paths]);
  const lacks = async (pairs: [from: string, to: string][]): Promise<number> => {
    let n = 0;
    for (const [from, to] of pairs) {
      if (!oldPaths.has(from)) continue;
      const size = existsSync(to) ? (await lstat(to)).size : -1;
      if (size !== (await lstat(from)).size) n++;
    }
    return n;
  };
  const dir = attachmentsDirOf(config, db.orgId);
  const blobs = await lacks(
    used.shas.map((sha) => [localBlobPath(config.attachmentsDir, sha), localBlobPath(dir, sha)]),
  );
  const photos = await lacks(
    used.avatars.map((name) => [
      join(config.DODOK_DATA_DIR, "avatars", name),
      join(avatarsDirOf(config, db.orgId), name),
    ]),
  );
  const devices = used.gateways.filter((id) => {
    const now = join(gatewaysDirOf(config, db.orgId), id, "device.json");
    return (
      existsSync(join(config.DODOK_DATA_DIR, "gateways", id, "device.json")) &&
      !existsSync(now) &&
      !existsSync(now + SEALED_SUFFIX)
    );
  }).length;
  const told = (n: number, what: string) =>
    n === 0 ? [] : [`새 위치에 없는 ${what} ${n}개가 이전 위치에 있습니다.`];
  return [...told(blobs, "첨부"), ...told(photos, "사진"), ...told(devices, "Gateway의 기기 정보")];
}

/** 백업을 만든 스크립트가 덤프를 읽어 본 뒤에만 이름을 준다(compose.yaml). 여기서는 그 뒤로 온전한지를 본다 */
async function recentBackup(dataDir: string, now: Date): Promise<boolean> {
  for (const { dir, old } of listBackups(dataDir)) {
    if (old) continue;
    const dump = dumpOf(dir);
    const info = await lstat(dump);
    if (now.getTime() - info.mtimeMs > RECENT_BACKUP_MS) continue;
    const file = await open(dump, "r");
    try {
      const { buffer } = await file.read(Buffer.alloc(5), 0, 5, 0);
      if (buffer.toString("latin1") === "PGDMP") return true;
    } finally {
      await file.close();
    }
  }
  return false;
}

/**
 * 지운다. 부르기 전에 `assertRemovable` 을 지난다. 어디서 꺼져도 서버는 뜨고, 다시 부르면 남은 것을 마저 지운다:
 * 본파일의 이름을 먼저 바꾼다 — 곁의 파일부터 지우다 꺼지면 내용이 달라진 것으로 보여 서버가 뜨지 않는다(sqlite-import/import.ts).
 * 이름을 바꾼 본파일은 맨 나중에 지운다 — 그때까지는 남은 것이 있다고 알린다.
 * `sqlite-import.json` 은 남긴다. `step` 은 시험이 단계 사이에서 끊는 자리다
 */
export function removeOldData(
  config: Places,
  old: OldData,
  opts: { backups: boolean; step?: (done: string) => void },
): void {
  const step = opts.step ?? (() => {});
  const { dbPath } = config;
  const removing = dbPath + REMOVING;
  if (existsSync(dbPath)) {
    renameSync(dbPath, removing);
    syncDir(dirname(dbPath));
  }
  step("rename");
  for (const x of SQLITE_EXTRAS) removeDurably(dbPath + x);
  step("extras");
  for (const dir of old.gateways.paths) rmSync(dir, { recursive: true, force: true });
  step("gateways");
  removeFiles(old.attachments.paths);
  // 폴더를 따로 정한 서버에서는 지금도 쓰는 폴더다
  if (config.DODOK_ATTACHMENTS_DIR === undefined) rmdirIfEmpty(config.attachmentsDir);
  step("attachments");
  removeFiles(old.avatars.paths);
  step("avatars");
  if (opts.backups)
    for (const dir of old.backups.paths) {
      // 이 파일로 옛 백업인 줄 안다 — 맨 나중에 지워야 꺼진 뒤에도 마저 지운다
      const last = join(dir, "dodok.sqlite");
      for (const name of readdirSync(dir))
        if (name !== basename(last)) rmSync(join(dir, name), { recursive: true });
      removeDurably(last);
      rmdirSync(dir);
      step("backup");
    }
  removeDurably(removing);
  step("done");
}

/** 파일을 지우고, 비게 된 폴더도 치운다. 모르는 파일이 남은 폴더는 그대로 둔다 */
function removeFiles(paths: string[]): void {
  for (const path of paths) rmSync(path, { force: true });
  for (const dir of new Set(paths.map((p) => dirname(p)))) rmdirIfEmpty(dir);
}

function rmdirIfEmpty(dir: string): void {
  try {
    rmdirSync(dir);
  } catch (err) {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
}
