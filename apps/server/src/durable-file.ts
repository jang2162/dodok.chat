import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** 없으면 undefined. 그 밖의 읽기 오류는 던진다 */
export function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** 이름 바꾸기와 지우기가 전원이 나가도 남게 한다 */
export function syncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } catch (err) {
    // 디렉터리의 fsync 를 모르는 파일 시스템
    if (!["EINVAL", "ENOTSUP", "EISDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  } finally {
    closeSync(fd);
  }
}

/** 주인만 읽는 파일로 통째로 바꾼다. 돌아오면 디스크에 있다 */
export function writeDurably(path: string, text: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const tmp = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  syncDir(dir);
}

/** 지운다. 없으면 아무 일도 하지 않는다 */
export function removeDurably(path: string): void {
  rmSync(path, { force: true });
  try {
    syncDir(dirname(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}
