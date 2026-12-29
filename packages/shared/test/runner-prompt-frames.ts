/** 지시 틀의 모든 갈래 — `runner-prompt-frames.json` 은 프로그램 이름을 넣기 전의 코드가 이 입력으로 낸 글이다. 다시 만들지 않는다 */
const RELAY = "Mention an agent with @handle to hand work over.";
const BOT = { purpose: "Watch CI", watches: "main", does: "report", reports: "failures" };

export const CLAUDE_FRAME_INPUTS = [
  { channelName: "general", relayRules: RELAY },
  { channelName: "general", channelPrompt: "Be brief.", promptOverride: "You review.", relayRules: RELAY },
  { channelName: "general", agentInstructions: "Answer in Korean.", relayRules: RELAY },
  { channelName: "general", bot: BOT, relayRules: RELAY },
  { channelName: "dm", dm: { ownerHandle: "mia" }, promptOverride: "Short.", relayRules: RELAY },
  {
    channelName: "dm",
    dm: { ownerHandle: "mia" },
    agentInstructions: "Answer in Korean.",
    relayRules: RELAY,
  },
  { channelName: "direct", groupDm: true as const, channelPrompt: "Be brief.", relayRules: RELAY },
];
