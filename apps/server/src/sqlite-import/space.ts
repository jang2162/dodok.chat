import { statfsSync } from "node:fs";
import { SqliteImportError } from "./error";

const MIB = 1024 * 1024;
/** 옮기는 동안 다른 것(로그, PostgreSQL)이 쓸 자리 */
const MARGIN = 100 * MIB;
const mib = (bytes: number): string => `${Math.ceil(bytes / MIB).toLocaleString("en")}MB`;

export type FreeBytes = (dir: string) => number;
const freeBytes: FreeBytes = (dir) => {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
};

/** 모자라면 쓰기 전에 멈춘다 — 도중에 디스크를 다 채우면 옛 서버까지 저장하지 못한다 */
export function assertSpace(dir: string, needed: number, what: string, free: FreeBytes = freeBytes): void {
  const left = free(dir);
  if (left >= needed + MARGIN) return;
  throw new SqliteImportError(
    `${what} 필요: ${mib(needed + MARGIN)}, 남음: ${mib(left)}, 위치: ${dir}. 공간을 확보한 뒤 다시 실행하세요. 이전 버전의 데이터는 그대로 있습니다.`,
  );
}
