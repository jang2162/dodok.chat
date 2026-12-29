import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isInside } from "./ceiling";

// 파일 변경이 닿는 자리 — 승인을 대신 판정하는 드라이버(Codex, OpenCode)가 함께 쓴다

/** 묻지 않고 고치지 않는 자리 — 여기 쓴 것은 다음에 저절로 실행되거나 권한을 바꾼다. 대소문자를 가리지 않는 디스크가 있다 */
const PROTECTED = new Set([
  ".git",
  ".codex",
  ".opencode",
  "opencode.json",
  "opencode.jsonc",
  ".claude",
  ".agents",
  ".cursor",
  ".husky",
  ".vscode",
  ".idea",
  ".gitconfig",
  ".gitmodules",
  ".mcp.json",
  ".claude.json",
  ".ripgreprc",
  ".npmrc",
  ".pnpmfile.cjs",
  ".envrc",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".bash_login",
]);

/** 링크를 끝까지 푼 자리 — 아직 없는 파일이면 있는 부모까지 풀고 나머지를 붙인다. 풀 수 없으면(끊긴 링크, 권한) undefined */
export function finalPath(path: string): string | undefined {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(realpathSync.native(at), ...rest);
    } catch (error) {
      // 끊긴 링크도 ENOENT 다 — 링크 자체는 있으므로 부모 목록으로 넘어가면 밖을 안으로 본다
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || isLink(at) || dirname(at) === at)
        return undefined;
      rest.unshift(basename(at));
    }
  }
}
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 이 파일 변경이 닿는 자리 */
export function placeOf(path: string, workdir: string): "inside" | "protected" | "outside" {
  const final = finalPath(resolve(workdir, path));
  const root = finalPath(workdir);
  if (final === undefined || root === undefined || !isInside(root, final) || final === root) return "outside";
  const parts = final.slice(root.length).split("/");
  return parts.some((p) => PROTECTED.has(p.normalize("NFC").toLowerCase())) ? "protected" : "inside";
}
