import { chmodSync, cpSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** 디렉터리를 통째로 복사하고 사본을 주인만 읽게(디렉터리 0700·파일 0600) 둔다. 이미 있는 파일은 덮어쓴다 */
export function copyPrivateTree(from: string, to: string): void {
  cpSync(from, to, { recursive: true });
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) {
      chmodSync(p, 0o700);
      for (const f of readdirSync(p)) walk(join(p, f));
    } else chmodSync(p, 0o600);
  };
  walk(to);
}
