import { AGENT_TOOL_DESCRIPTION_MAX } from "@dodok/shared";

/**
 * claude-cli 방식의 에이전트가 쓰는 환경. Gateway 의 환경이 CLI 로 이어진다. 사람이 정한 값은 빈 값이어도 그대로 둔다
 */
const ENV = {
  // 채널의 글을 쓴 그대로 전한다 — `@` 로 시작하는 낱말은 멘션이나 글자다. OpenClaw 는 2026.12.15 부터 스스로 켠다
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  // CLI 는 MCP 도구의 설명을 2,048자(2.1.296 부터 4,096자)에서 자른다. 카드 도구의 설명이 그보다 길다. 이 변수는 2.1.280 부터 안다
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: String(AGENT_TOOL_DESCRIPTION_MAX),
};

export function setClaudeCliEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of Object.entries(ENV)) if (env[name] === undefined) env[name] = value;
}
