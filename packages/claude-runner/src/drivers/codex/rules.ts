import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// 사용자가 터미널의 Codex 에서 「항상 허용」 한 명령은 `CODEX_HOME/rules/*.rules` 에 쌓인다. 여기 있는 명령은 어느 모드에서든 묻지 않고
// 샌드박스 밖에서 돈다(0.180.0, 끄는 설정이 없다). 있는지 보고 permissions.ts 가 그것을 가두는 프로필을 고른다. 자격 증명은 여기 없다

/** 허용이 하나라도 있을 수 있는 글인가 — 규칙마다 `prompt`·`forbidden` 이라고 적혀 있을 때만 아니라고 본다(결정을 안 적으면 허용이다) */
export function mayAllow(text: string): boolean {
  const code = text.replace(/^\s*#.*$/gm, "");
  if (code.trim() === "") return false;
  const rules = code.match(/\b\w*rule\w*\s*\(/g)?.length ?? 0;
  const narrow = code.match(/\bdecision\s*=\s*["'](?:prompt|forbidden)["']/g)?.length ?? 0;
  return rules === 0 || narrow < rules;
}

/** 이 폴더들의 규칙 가운데 허용이 있을 수 있는가 — 읽지 못하면 있다고 본다 */
export function hasSavedAllow(dirs: Iterable<string>): boolean {
  for (const dir of new Set(dirs)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      return true;
    }
    for (const name of names.filter((n) => n.endsWith(".rules")))
      try {
        if (mayAllow(readFileSync(join(dir, name), "utf8"))) return true;
      } catch {
        return true;
      }
  }
  return false;
}

/** 규칙을 읽는 자리 — 사용자의 것과 이 머신 모두의 것 */
export const rulesDirs = (codexHome: string): string[] => [join(codexHome, "rules"), "/etc/codex/rules"];

/** `config/read` 가 알려 준 설정 파일들 옆의 규칙 폴더 */
export function layerRulesDirs(configRead: unknown): string[] {
  const layers = (configRead as { layers?: unknown } | null)?.layers;
  return (Array.isArray(layers) ? layers : []).flatMap((layer) => {
    const file = (layer as { name?: { file?: unknown; type?: unknown } } | null)?.name?.file;
    return typeof file === "string" ? [join(dirname(file), "rules")] : [];
  });
}
