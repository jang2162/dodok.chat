import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// 사용자가 터미널의 Codex 에서 「항상 허용」 한 명령은 `CODEX_HOME/rules/*.rules` 에 쌓인다. 여기 있는 명령은 어느 모드에서든 묻지 않고
// 샌드박스 밖에서 돈다(0.180.0, 끄는 설정이 없다). 있는지 보고 permissions.ts 가 그것을 가두는 프로필을 고른다. 자격 증명은 여기 없다

type Token = { kind: "name" | "text" | "mark"; value: string };

/** 규칙 파일의 글 — 아는 것(이름, 이스케이프 없는 한 줄 글, 괄호와 쉼표)만 읽는다. 그 밖의 것이 있으면 undefined */
function tokensOf(source: string): Token[] | undefined {
  const pattern =
    /\s+|#[^\n]*|(?<name>[A-Za-z_]\w*)|"(?!"")(?<double>[^"\\\n]*)"|'(?!'')(?<single>[^'\\\n]*)'|(?<mark>[()[\],=])/y;
  const out: Token[] = [];
  while (pattern.lastIndex < source.length) {
    const groups = pattern.exec(source)?.groups;
    if (!groups) return undefined;
    const text = groups.double ?? groups.single;
    if (groups.name !== undefined) out.push({ kind: "name", value: groups.name });
    else if (text !== undefined) out.push({ kind: "text", value: text });
    else if (groups.mark !== undefined) out.push({ kind: "mark", value: groups.mark });
  }
  return out;
}

/**
 * 허용이 하나라도 있을 수 있는 글인가. `prefix_rule(…, decision="prompt"|"forbidden", …)` 만 늘어선 글일 때만 아니라고 본다. 결정을 안
 * 적으면 허용이고, 읽지 못하는 꼴이면 있다고 본다
 */
export function mayAllow(source: string): boolean {
  const tokens = tokensOf(source);
  if (!tokens) return true;
  const is = (at: number, value: string) => tokens[at]?.kind === "mark" && tokens[at].value === value;
  let at = 0;
  while (at < tokens.length) {
    if (tokens[at]!.kind !== "name" || tokens[at]!.value !== "prefix_rule" || !is(at + 1, "(")) return true;
    const decisions: string[] = [];
    let depth = 1;
    for (at += 2; depth > 0; at++) {
      const token = tokens[at];
      if (!token) return true;
      if (is(at, "(") || is(at, "[")) depth++;
      else if (is(at, ")") || is(at, "]")) depth--;
      else if (depth === 1 && token.kind === "name" && token.value === "decision" && is(at + 1, "=")) {
        const value = tokens[at + 2];
        // 글 하나가 값 전부여야 한다
        if (value?.kind !== "text" || !(is(at + 3, ",") || is(at + 3, ")"))) return true;
        decisions.push(value.value);
      }
    }
    if (decisions.length !== 1 || !["prompt", "forbidden"].includes(decisions[0]!)) return true;
  }
  return false;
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
