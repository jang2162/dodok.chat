/**
 * claude-cli 방식의 에이전트에게 채널의 글을 쓴 그대로 전한다 — 채널에서 `@` 로 시작하는 낱말은 멘션이나 글자다. OpenClaw 는 2026.12.15 부터
 * 이 변수를 스스로 켜고, 그 전의 버전에서는 Gateway 의 환경이 CLI 로 이어진다. 사람이 정한 값은 빈 값이어도 그대로 둔다
 */
const NAME = "CLAUDE_CODE_DISABLE_FILE_MENTIONS";

export function keepChannelText(env: NodeJS.ProcessEnv = process.env): void {
  if (env[NAME] === undefined) env[NAME] = "1";
}
