import { describe, expect, it } from "vitest";
import { approval, uid } from "../../../test/fixtures";
import { replyElsewhere } from "./replyElsewhere";

const [HERE, OTHER, SESSION, SECOND] = [uid(1), uid(2), uid(3), uid(4)];
const waits = { agentIds: [], needsReply: true };
const mine = (conversationId: string) => [approval({ channelId: HERE, conversationId })];
const here = { channelId: HERE, conversationId: SESSION };

describe("replyElsewhere", () => {
  it.each([
    ["답할 것이 없다", {}, [], false],
    ["다른 채널에서 작업 중일 뿐이다", { [OTHER]: { agentIds: ["a"], needsReply: false } }, [], false],
    ["다른 채널에 답할 것이 있다", { [OTHER]: waits }, [], true],
    ["보고 있는 세션의 카드다", { [HERE]: waits }, mine(SESSION), false],
    ["보고 있는 채널의 다른 세션 카드다", { [HERE]: waits }, mine(SECOND), true],
    ["서버가 끝났다고 알렸다", {}, mine(SECOND), false],
  ])("%s", (_, byChannel, approvals, expected) => {
    expect(replyElsewhere(byChannel, { ...here, mine: approvals })).toBe(expected);
  });
});
