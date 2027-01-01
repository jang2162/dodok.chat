import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type KeyFileField, open, seal } from "./db/secrets";
import { readIfExists, removeDurably, writeDurably } from "./durable-file";

/**
 * 서버가 파일로 갖는 키 — Gateway 마다의 기기 키와 토큰, 웹 푸시의 VAPID. 파일마다 옆에 `SECRET_ENCRYPTION_KEYS` 로 잠근 사본(`<이름>.sealed`)을
 * 두고, 백업은 사본을 담는다(compose.yaml). 이 판에서는 **파일이 정본이고 사본은 거기서 만든다** — 되돌린 서버는 파일만 고치므로, 다시
 * 올렸을 때 낡은 사본이 이기면 안 된다. 파일이 없으면 사본에서 되살린다.
 *
 * **사본이 있는데 풀지 못하면 없는 것으로 치지 않는다.** 새 키를 만들면 Gateway 는 다시 페어링하고 푸시 구독은 모두 무효가 된다
 */
export const SEALED_SUFFIX = ".sealed";

export class KeyFileLockedError extends Error {
  constructor(path: string) {
    super(
      `${path}${SEALED_SUFFIX}을 풀 수 없습니다. 이 파일을 잠근 키를 SECRET_ENCRYPTION_KEYS에 다시 넣으세요. 키를 되찾을 수 없으면 이 파일을 삭제하세요. 새 키를 만듭니다`,
    );
    this.name = "KeyFileLockedError";
  }
}

export type KeyFile = {
  /** 둘 다 없으면 undefined. 사본만 있는데 풀지 못하면 `KeyFileLockedError` */
  read(): string | undefined;
  write(text: string): void;
  /** 사본도 함께. 사본을 먼저 지운다 — 사이에 꺼져도 지운 것이 되살아나지 않는다 */
  remove(): void;
};

/** Gateway 폴더의 파일은 `<Gateway id>/<이름>` 까지가 자리다 */
export const gatewayField = (path: string): KeyFileField =>
  `gateways/${basename(dirname(path))}/${basename(path)}`;

export function keyFile(
  path: string,
  field: KeyFileField,
  onSealFailed: (err: unknown) => void = () => {},
): KeyFile {
  const sealed = path + SEALED_SUFFIX;
  const sealCopy = (text: string) => writeDurably(sealed, seal(text, field));
  return {
    read() {
      const text = readIfExists(path);
      if (text !== undefined) return text;
      const stored = readIfExists(sealed);
      if (stored === undefined) return undefined;
      const opened = open(stored, field);
      if (opened === undefined) throw new KeyFileLockedError(path);
      writeDurably(path, opened);
      // 백업은 파일보다 오래된 사본을 낡은 것으로 본다
      sealCopy(opened);
      return opened;
    },
    write(text) {
      writeDurably(path, text);
      try {
        sealCopy(text);
      } catch (err) {
        // 키는 이미 남았다. 사본은 다음에 뜰 때 다시 만든다(key-files-sync.ts)
        onSealFailed(err);
      }
    },
    remove() {
      removeDurably(sealed);
      removeDurably(path);
    },
  };
}

/** `orgs/<조직>/gateways/<Gateway>/` 모두 */
export function gatewayDirs(root: string): string[] {
  const under = (dir: string): string[] =>
    existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => join(dir, e.name))
      : [];
  return under(join(root, "orgs")).flatMap((org) => under(join(org, "gateways")));
}
