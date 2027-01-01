import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** 디바이스 키나 토큰이 든 파일 하나. 어떻게 보관하는지는 서버가 정한다 — 어댑터는 글만 주고받는다 */
export type DeviceFile = {
  /** 없으면 undefined. 있는데 읽지 못하면 던진다 — 없는 줄 알고 새 키를 만들면 안 된다 */
  read(): string | undefined;
  write(text: string): void;
  remove(): void;
};
export type OpenDeviceFile = (path: string) => DeviceFile;

/** 파일 그대로. 서버가 다른 것을 주지 않을 때(시험, 스파이크) */
export const plainDeviceFile: OpenDeviceFile = (path) => ({
  read() {
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  write(text) {
    const directory = dirname(path);
    mkdirSync(directory, { mode: 0o700, recursive: true });
    // 같은 디렉터리에 쓰고 rename 해야 부분 기록된 파일이 남지 않는다.
    const temporaryPath = join(directory, `.${Date.now()}-${process.pid}.tmp`);
    writeFileSync(temporaryPath, text, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
    chmodSync(path, 0o600);
  },
  remove() {
    rmSync(path, { force: true });
  },
});
