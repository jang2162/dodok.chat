import { DEVICE_IDENTITY_FILE, DEVICE_TOKENS_FILE, isDeviceIdentityText } from "@dodok/openclaw-adapter";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type KeyFileField, open, seal, sealState } from "./db/secrets";
import { readIfExists, writeDurably } from "./durable-file";
import { gatewayDirs, gatewayField, keyFile, SEALED_SUFFIX } from "./key-files";
import type { Logger } from "./logger";
import { isVapidText, VAPID_FILE } from "./modules/push/vapid";

type Log = Pick<Logger, "info" | "error">;

/** 부팅 때 한 번, 키를 읽는 것들보다 먼저. 파일마다 사본을 맞추고, 파일이 없으면 사본에서 되살린다 */
export function syncKeyFiles(dataDir: string, logger: Log): void {
  const done = { sealed: 0, restored: 0 };
  const sync = (path: string, field: KeyFileField, usable: (text: string) => boolean) => {
    try {
      const text = readIfExists(path);
      const stored = readIfExists(path + SEALED_SUFFIX);
      if (text === undefined) {
        if (stored === undefined) return;
        keyFile(path, field).read();
        done.restored++;
        return;
      }
      if (!usable(text)) {
        // 깨진 파일로 멀쩡한 사본을 덮지 않는다
        logger.error({ file: path, sealed: stored !== undefined }, "key file is damaged");
        return;
      }
      const sealed = path + SEALED_SUFFIX;
      const fresh =
        stored !== undefined &&
        sealState(stored, field) === "current" &&
        open(stored, field) === text &&
        // 백업은 파일보다 오래된 사본을 낡은 것으로 본다
        statSync(path).mtimeMs <= statSync(sealed).mtimeMs;
      if (fresh) return;
      writeDurably(sealed, seal(text, field));
      done.sealed++;
    } catch (err) {
      logger.error({ err, file: path }, "key file could not be synced with its sealed copy");
    }
  };

  sweepTmp(dataDir, (name) => name.startsWith(`.${VAPID_FILE}`));
  sync(join(dataDir, VAPID_FILE), VAPID_FILE, isVapidText);
  for (const dir of gatewayDirs(dataDir)) {
    sweepTmp(dir, () => true);
    const identity = join(dir, DEVICE_IDENTITY_FILE);
    const tokens = join(dir, DEVICE_TOKENS_FILE);
    // 되돌린 서버는 주소를 바꿀 때 토큰 파일만 지운다. 남은 사본은 앞 주소의 것이라 되살리지 않는다
    if (existsSync(identity) && !existsSync(tokens)) rmSync(tokens + SEALED_SUFFIX, { force: true });
    sync(identity, gatewayField(identity), isDeviceIdentityText);
    sync(tokens, gatewayField(tokens), isJsonObject);
  }
  if (done.sealed + done.restored > 0) logger.info(done, "key files synced with their sealed copies");
}

/** 쓰다 꺼진 것을 치운다 — 서버는 한 대라 부팅 때는 쓰는 중인 것이 없다 */
function sweepTmp(dir: string, mine: (name: string) => boolean): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir))
    if (name.startsWith(".") && name.endsWith(".tmp") && mine(name)) rmSync(join(dir, name), { force: true });
}

function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}
