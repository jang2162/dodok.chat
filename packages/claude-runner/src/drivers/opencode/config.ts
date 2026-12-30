import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT, BUILTIN_AGENTS, DODOK_SERVER, HELPER, type Rule } from "./permissions";

/**
 * 저장된 「항상 허용」 을 무시하게 하는 정책 — 사람이 터미널에서 허용한 것이 이 서버의 물음을 없애지 못한다. 실행하는 도중에 저장된 것도 같다
 * (잰 것). 로그인은 같은 DB 에서 그대로 읽는다. 나머지는 규칙이 이미 막지만 불러오는 것부터 막는다
 */
const POLICIES = [
  { action: "experimental.permission.save", resource: "*", effect: "deny" },
  { action: "plugin.use", resource: "*", effect: "deny" },
  { action: "skill.use", resource: "*", effect: "deny" },
  { action: "websearch.use", resource: "*", effect: "deny" },
  { action: "mcp.use", resource: "*", effect: "deny" },
  { action: "mcp.use", resource: DODOK_SERVER, effect: "allow" },
];
/** 끄는 내장 기능 — 홈의 기억, 스스로 이어 가는 목표, 회사 주소에서 받아 오는 설정(권한과 플러그인을 더할 수 있다) */
const PLUGINS = ["-opencode.home-memory", "-opencode.goal", "-opencode.wellknown"];

type AgentConfig = {
  mode?: "primary" | "subagent";
  description?: string;
  disabled?: true;
  permissions: Rule[];
};
export type OpenCodeConfig = Record<string, unknown> & { agents: Record<string, AgentConfig> };

export function lockdownConfig(rules: Rule[], more: Record<string, unknown> = {}): OpenCodeConfig {
  const none: Rule[] = [{ action: "*", resource: "*", effect: "deny" }];
  return {
    ...more,
    default_agent: AGENT,
    // 에이전트에 적지 않은 것에도 닿는다. 에이전트의 규칙이 뒤라 이긴다
    permissions: none,
    policies: POLICIES,
    plugins: PLUGINS,
    // 저장소의 `node_modules/.bin` 에 있는 것을 실행한다
    formatter: false,
    lsp: false,
    autoupdate: false,
    share: "disabled",
    agents: {
      [AGENT]: { mode: "primary", description: "dodok", permissions: rules },
      [HELPER]: {
        mode: "subagent",
        description: "General-purpose helper for a self-contained part of the task",
        permissions: rules,
      },
      // 쓰지 않는 세션 제목 때문에 첫 글 전체가 사람이 고르지 않은 작은 모델로 나간다
      title: { disabled: true, permissions: none },
      ...Object.fromEntries(BUILTIN_AGENTS.map((name) => [name, { permissions: none }])),
    },
  };
}

/** 실행 하나의 설정 폴더(0700). 토큰은 적지 않는다 — 러너가 강제로 죽으면 남는다 */
export function writeConfig(
  config: OpenCodeConfig,
  env: NodeJS.ProcessEnv,
): { folder: string; remove(): void } {
  const folder = realpathSync.native(mkdtempSync(join(env.TMPDIR || tmpdir(), "dodok-opencode-")));
  writeFileSync(join(folder, "opencode.json"), JSON.stringify(config), { mode: 0o600 });
  return { folder, remove: () => rmSync(folder, { recursive: true, force: true }) };
}
