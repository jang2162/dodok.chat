/**
 * 받는 추론 강도 — 여기 없는 이름은 강도가 아니라 다른 방식이다. Codex 0.180.0 에서 재니 `ultra` 는 여러 에이전트를 띄우는 모드라 그 기능을 끈
 * 우리에게서는 `xhigh` 로, `persistent` 는 `disabled` 로 갔다. 고른 사람은 더 세다고 믿는다. OpenCode 도 같은 모델에 같은 이름을 낸다
 */
export const EFFORT_LEVELS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
