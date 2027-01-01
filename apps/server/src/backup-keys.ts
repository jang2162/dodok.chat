import { DEVICE_IDENTITY_FILE, DEVICE_TOKENS_FILE } from "@dodok/openclaw-adapter";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type KeyFileField, open, seal } from "./db/secrets";
import { readIfExists, removeDurably, writeDurably } from "./durable-file";
import { gatewayDirs, gatewayField, SEALED_SUFFIX } from "./key-files";
import { VAPID_FILE } from "./modules/push/vapid";

/** 백업을 만드는 것은 compose.yaml 의 `backup` 이다. 그 폴더의 꼴(`<이름>/dodok.dump`, `vapid.json`, `orgs/…`)을 여기서도 안다 */
export const backupsDirOf = (dataDir: string): string => join(dataDir, "backups");
const DUMP = "dodok.dump";

/** `old` 는 0.3.0 앞의 백업이다 */
export type Backup = { name: string; dir: string; old: boolean };

/** 이름순. 만드는 중인 것(`.partial-…`)과 백업이 아닌 폴더는 뺀다 */
export function listBackups(dataDir: string): Backup[] {
  const root = backupsDirOf(dataDir);
  if (!existsSync(root)) return [];
  const found: Backup[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(root, entry.name);
    if (existsSync(join(dir, DUMP))) found.push({ name: entry.name, dir, old: false });
    else if (existsSync(join(dir, "dodok.sqlite"))) found.push({ name: entry.name, dir, old: true });
  }
  return found.toSorted((a, b) => (a.name < b.name ? -1 : 1));
}

export const dumpOf = (dir: string): string => join(dir, DUMP);

/**
 * 잠근 사본을 디스크에 쓰고, 다시 읽어 풀어 같은지 본 뒤에만 파일을 지운다. 하나라도 어긋나면 던지고 파일은 그대로 둔다.
 * 사본이 이미 있으면 덮지 않는다 — 내용이 다르면 어느 쪽이 맞는지 알 수 없다
 */
function sealInPlace(path: string, field: KeyFileField): boolean {
  const text = readIfExists(path);
  if (text === undefined) return false;
  // 글자로 되돌릴 수 없는 바이트면 잠근 것이 원본과 달라진다
  if (!Buffer.from(text).equals(readFileSync(path))) throw new Error(`${path}을 읽을 수 없습니다`);
  const sealed = path + SEALED_SUFFIX;
  if (!existsSync(sealed)) writeDurably(sealed, seal(text, field));
  if (open(readFileSync(sealed, "utf8"), field) !== text)
    throw new Error(`${sealed}을 확인하지 못했습니다. 원본은 그대로 있습니다`);
  removeDurably(path);
  return true;
}

export type SealResult = { name: string; sealed: number; failed: string[] };

/** 백업 폴더마다 잠기지 않은 키 파일을 잠근다. 여러 번 불러도 된다. 0.3.0 앞의 백업은 다루지 않는다 */
export function sealBackups(dataDir: string): SealResult[] {
  return listBackups(dataDir)
    .filter((b) => !b.old)
    .map(({ name, dir }) => {
      const result: SealResult = { name, sealed: 0, failed: [] };
      const one = (path: string, field: KeyFileField) => {
        try {
          if (sealInPlace(path, field)) result.sealed++;
        } catch (err) {
          result.failed.push(err instanceof Error ? err.message : String(err));
        }
      };
      one(join(dir, VAPID_FILE), VAPID_FILE);
      for (const gateway of gatewayDirs(dir))
        for (const file of [DEVICE_IDENTITY_FILE, DEVICE_TOKENS_FILE]) {
          const path = join(gateway, file);
          one(path, gatewayField(path));
        }
      return result;
    });
}
