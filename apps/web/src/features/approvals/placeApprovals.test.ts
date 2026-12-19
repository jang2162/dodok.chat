import type { Message } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { type BundleRun, computeBundles } from "@/features/messages/bundles";
import { AGENT, APPROVAL, APPROVAL2, approval, msg, RUN, RUN2, uid } from "../../../test/fixtures";
import { placeApprovals } from "./placeApprovals";

const agentMsg = (seq: number, runId: string, over: Partial<Message> = {}) =>
  msg(seq, { authorType: "agent", authorId: AGENT, runId, ...over });
const settled = { status: "allowed", decision: "allow-once", decidedAt: "2027-01-15T08:00:40.000Z" } as const;
const ids = (m: ReadonlyMap<string, readonly { id: string }[]>) =>
  Object.fromEntries([...m].map(([k, v]) => [k, v.map((a) => a.id)]));

describe("placeApprovals", () => {
  const a = approval({ id: APPROVAL, runId: RUN });
  const b = approval({ id: APPROVAL2, runId: RUN2 });

  it("버블 둘이 저마다 기다리면 카드는 각자의 버블에 하나씩, 목록에는 없다", () => {
    const places = placeApprovals({ approvals: [b, a], messages: [], bubbleRunIds: [RUN, RUN2] });
    expect(ids(places.byBubble)).toEqual({ [RUN]: [APPROVAL], [RUN2]: [APPROVAL2] });
    expect(places.byMessage.size).toBe(0);
    expect(places.list).toEqual([]);
  });

  it("버블과 그 런의 도중 글이 함께 있으면 버블이 이긴다 — 확정된 것도", () => {
    const places = placeApprovals({
      approvals: [a, { ...b, runId: RUN, ...settled }],
      messages: [agentMsg(1, RUN)],
      bubbleRunIds: [RUN],
    });
    expect(ids(places.byBubble)).toEqual({ [RUN]: [APPROVAL, APPROVAL2] });
    expect(places.byMessage.size).toBe(0);
    expect(places.list).toEqual([]);
  });

  it("확정 + 버블 없음 + 그 런의 글 둘 → seq 가 작은 글", () => {
    const [first, second] = [agentMsg(1, RUN), agentMsg(2, RUN)];
    const places = placeApprovals({
      approvals: [{ ...a, ...settled }],
      messages: [second, first],
      bubbleRunIds: [],
    });
    expect(ids(places.byMessage)).toEqual({ [first.id]: [APPROVAL] });
    expect(places.list).toEqual([]);
  });

  it("대기 + 버블 없음 + 글 있음 → 목록", () => {
    const places = placeApprovals({ approvals: [a], messages: [agentMsg(1, RUN)], bubbleRunIds: [] });
    expect(places.byMessage.size).toBe(0);
    expect(places.list.map((x) => x.id)).toEqual([APPROVAL]);
  });

  it("runId 가 없거나 그 런의 글을 받지 않았으면 목록", () => {
    const places = placeApprovals({
      approvals: [
        { ...a, runId: undefined },
        { ...b, ...settled },
      ],
      messages: [agentMsg(1, RUN)],
      bubbleRunIds: [RUN],
    });
    expect(places.byBubble.size).toBe(0);
    expect(places.byMessage.size).toBe(0);
    expect(places.list.map((x) => x.id)).toEqual([APPROVAL, APPROVAL2]);
  });

  it("한 자리의 순서는 createdAt, 같으면 id", () => {
    const late = approval({ id: uid(200), runId: RUN, createdAt: "2027-01-15T08:00:30.000Z" });
    const places = placeApprovals({
      approvals: [late, { ...b, runId: RUN }, a],
      messages: [],
      bubbleRunIds: [RUN],
    });
    expect(ids(places.byBubble)).toEqual({ [RUN]: [APPROVAL, APPROVAL2, late.id] });
  });

  describe("묶음 줄", () => {
    const [FIN, C, D] = [uid(12), uid(31), uid(32)];
    const [RA, RB, RC, RD] = [uid(301), uid(302), uid(331), uid(332)];
    const root = msg(1, { bodyMd: "@dev @fin 봐줘" });
    const run = (runId: string, agentId: string, triggerMessageId = root.id): BundleRun => ({
      runId,
      agentId,
      rootMessageId: root.id,
      triggerMessageId,
      status: "streaming",
    });
    const devAnswer = agentMsg(2, RA);

    it("줄의 런과 그 줄을 따라온 런 → 둘 다 그 줄의 런 id 아래(버블이 있어도)", () => {
      const messages = [root, devAnswer];
      const bundles = computeBundles(messages, [run(RA, AGENT), run(RB, FIN), run(RC, C, devAnswer.id)]);
      const places = placeApprovals({
        approvals: [
          { ...a, runId: RA },
          { ...b, runId: RC },
        ],
        messages,
        bubbleRunIds: [RA, RC],
        bundles,
      });
      expect(ids(places.byLane)).toEqual({ [RA]: [APPROVAL, APPROVAL2] });
      expect(places.byBubble.size).toBe(0);
      expect(places.list).toEqual([]);
    });

    it("하위 묶음 줄의 런 → 바깥 줄이 아니라 하위 줄", () => {
      const messages = [root, devAnswer];
      const bundles = computeBundles(messages, [
        run(RA, AGENT),
        run(RB, FIN),
        run(RC, C, devAnswer.id),
        run(RD, D, devAnswer.id),
      ]);
      const places = placeApprovals({
        approvals: [{ ...a, runId: RC }],
        messages,
        bubbleRunIds: [],
        bundles,
      });
      expect(ids(places.byLane)).toEqual({ [RC]: [APPROVAL] });
    });
  });
});
