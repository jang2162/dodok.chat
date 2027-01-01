/** VAPID 키(스펙 5.1). 환경변수 둘이 다 있으면 그것, 아니면 <dataDir>/vapid.json(0600). 망가진 파일은 덮어쓰지 않고 던진다 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import webpush from "web-push";
import { z } from "zod";
import { keyFile, KeyFileLockedError, SEALED_SUFFIX } from "../../key-files";

export const VAPID_FILE = "vapid.json";

const Keys = z.object({ publicKey: z.string().min(1), privateKey: z.string().min(1) });
export type VapidKeys = z.infer<typeof Keys>;

function parse(text: string): VapidKeys | undefined {
  try {
    return Keys.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}
export const isVapidText = (text: string): boolean => parse(text) !== undefined;

/** 잠근 사본만 있는데 풀지 못하면 null — 새 키를 만들지 않는다. 그동안 웹 푸시는 꺼진다 */
export function loadVapidKeys(opts: {
  dataDir: string;
  publicKey?: string;
  privateKey?: string;
}): VapidKeys | null {
  if (opts.publicKey && opts.privateKey) return { publicKey: opts.publicKey, privateKey: opts.privateKey };
  const path = join(opts.dataDir, VAPID_FILE);
  const file = keyFile(path, VAPID_FILE);
  let text: string | undefined;
  try {
    text = file.read();
  } catch (err) {
    if (err instanceof KeyFileLockedError) return null;
    throw err;
  }
  if (text !== undefined) {
    const keys = parse(text);
    if (keys) return keys;
    throw new Error(
      existsSync(path + SEALED_SUFFIX)
        ? `${path}: VAPID 키 파일이 손상되었습니다. 이 파일만 삭제하고 다시 시작하면 ${VAPID_FILE}${SEALED_SUFFIX}에서 복구합니다`
        : `${path}: VAPID 키 파일이 손상되었습니다. 삭제하면 새로 만들지만 모든 푸시 구독이 무효가 됩니다`,
    );
  }
  const keys = webpush.generateVAPIDKeys();
  file.write(JSON.stringify(keys));
  return keys;
}
