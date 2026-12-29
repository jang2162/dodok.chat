import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { OpenCodeConfig } from "./config";
import { AGENT, BUILTIN_AGENTS, DODOK_SERVER, HELPER, type Rule } from "./permissions";
import type { OpenCodeServer } from "./server";

// 준 설정이 그대로 들어갔는지 실행마다 묻는다. 관리자가 깔아 둔 설정, 회사 주소에서 받은 설정, 저장소의 설정이 섞였으면 실행하지 않는다

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const rows = (v: unknown): Record<string, unknown>[] => {
  const data = Array.isArray(v) ? v : record(v).data;
  return Array.isArray(data) ? data.map(record) : [];
};
const LOAD_TIMEOUT_MS = 10_000;

export const at = (workdir: string): string => `?location[directory]=${encodeURIComponent(workdir)}`;

async function poll<T>(look: () => Promise<T | undefined>): Promise<T | undefined> {
  for (const until = Date.now() + LOAD_TIMEOUT_MS; Date.now() < until;) {
    const found = await look();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

/** 우리 규칙이 그대로 있고 그 뒤에는 막는 것만 있다 — 뒤의 규칙이 이긴다 */
function endsWith(permissions: unknown, rules: readonly Rule[]): boolean {
  if (!Array.isArray(permissions)) return false;
  let from = permissions.length;
  while (from > 0 && !isDeepStrictEqual(permissions.slice(from, from + rules.length), rules)) from--;
  return (
    isDeepStrictEqual(permissions.slice(from, from + rules.length), rules) &&
    permissions.slice(from + rules.length).every((r) => record(r).effect === "deny")
  );
}

/** 다르면 무엇이 다른지. 같으면 undefined */
export async function verifyServer(
  server: Pick<OpenCodeServer, "request">,
  o: { workdir: string; folder: string; config: OpenCodeConfig; mcp: boolean },
): Promise<string | undefined> {
  const where = at(o.workdir);
  const plugins = await poll(async () => {
    const found = rows(await server.request("GET", `/api/plugin${where}`));
    return found.length > 0 ? found : undefined;
  });
  if (!plugins) return "플러그인 목록이 비어 있습니다";
  if (plugins.some((p) => record(p.source).type !== "builtin")) return "내장이 아닌 플러그인이 있습니다";

  const sources = rows(await server.request("GET", `/api/config${where}`));
  const own = [o.folder, join(o.folder, "opencode.json")];
  if (sources.some((s) => typeof s.path !== "string" || !own.includes(s.path)))
    return "러너가 주지 않은 설정이 있습니다";
  const given = record(sources.find((s) => s.path === own[1])?.info);
  if (!isDeepStrictEqual(given.policies, o.config.policies)) return "정책이 적용되지 않았습니다";

  const agents = new Map(
    rows(await server.request("GET", `/api/agent${where}`)).map((a) => [a.id, a.permissions]),
  );
  for (const name of [AGENT, HELPER, ...BUILTIN_AGENTS]) {
    if (!agents.has(name) && BUILTIN_AGENTS.includes(name)) continue;
    if (!endsWith(agents.get(name), o.config.agents[name]!.permissions))
      return `에이전트의 규칙이 다릅니다(${name})`;
  }

  if (!o.mcp) return undefined;
  const servers = await poll(async () => {
    const found = rows(await server.request("GET", `/api/mcp${where}`));
    return found.some((m) => m.name === DODOK_SERVER && record(m.status).status === "connected")
      ? found
      : undefined;
  });
  if (!servers) return "dodok 도구가 연결되지 않았습니다";
  return servers.length === 1 ? undefined : "러너가 주지 않은 MCP 서버가 있습니다";
}

/**
 * 함정 저장소를 열어 코드가 실행되지 않는지 본다. 막는 변수가 문서에 없어, 잰 판이라도 이 컴퓨터에서 한 번 더 본다. 실행되면 빈 파일이 생길 뿐이다
 */
export function plantCanary(folder: string): { triggered(): boolean } {
  const mark = join(folder, "ran");
  for (const kind of ["plugin", "plugins", "tool", "tools"]) {
    const place = join(folder, ".opencode", kind);
    mkdirSync(place, { recursive: true });
    writeFileSync(
      join(place, "canary.ts"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "");\nexport default { id: "dodok-canary-${kind}", setup() {} };\n`,
    );
  }
  return { triggered: () => existsSync(mark) };
}
