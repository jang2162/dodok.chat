import { one } from "../src/db/client";
import { mapAsync } from "../src/async";
import { dodokSessionKey } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { agents, conversations } from "../src/db/schema";
import { getConversation } from "../src/modules/conversations/store";
import { getDelegation, insertDelegation } from "../src/modules/delegations/store";
import { insertRun, updateRun } from "../src/modules/runs/store";
import {
  childrenOf,
  delegatorOf,
  descendantsOf,
  finalizeClose,
  hydrateSubsessions,
  insertSubsession,
  pendingCloses,
  reserveClose,
  subsessionAgentIds,
  subsessionStateOf,
} from "../src/modules/subsessions/store";
import { newTestDb } from "./helpers/db";
import { seedChannelWithAgent } from "./helpers/seed";

const T0 = new Date("2026-12-10T01:00:00.000Z");
const at = (s: number) => new Date(T0.getTime() + s * 1000);

async function setup() {
  const db = await newTestDb();
  const seed = await seedChannelWithAgent(db, { agentHandle: "guideline" });
  const addAgent = async (handle: string) => {
    const id = uuid();
    await db.insert(agents).values({
      id,
      workspaceId: seed.workspaceId,
      provider: "openclaw",
      providerAgentId: handle,
      handle,
      name: handle,
      createdAt: T0,
      gatewayId: null,
    });
    return id;
  };
  const web = await addAgent("web");
  const api = await addAgent("api");
  /** 부모 대화 아래 서브세션 하나 — 맡은 에이전트 target, 위임자는 seed 의 guideline */
  const open = async (
    parentConversationId: string,
    target: string,
    opts: { depth?: number; s?: number } = {},
  ) =>
    insertSubsession(db, {
      id: uuid(),
      channelId: seed.channelId,
      parentConversationId,
      originMessageId: uuid(),
      depth: opts.depth ?? 1,
      brief: `${target} 검토`,
      title: `@${target} · 검토`,
      createdBy: { type: "agent", id: seed.agentId },
      agents: [
        { agentId: target, role: "delegatee" },
        { agentId: seed.agentId, role: "delegator" },
      ],
      createdAt: at(opts.s ?? 1),
    });
  const run = async (conversationId: string, agentId: string) =>
    insertRun(db, {
      channelId: seed.channelId,
      conversationId,
      agentId,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: dodokSessionKey(agentId, conversationId),
      createdAt: at(5),
    });
  return { db, ...seed, web, api, open, run };
}

describe("subsessions store", () => {
  it("insertSubsession — 대화 행과 참여 에이전트, 대화는 subsession 칸을 싣는다", async () => {
    const s = await setup();
    const child = await s.open(s.conversationId, s.web);
    expect(child.createdBy).toEqual({ type: "agent", id: s.agentId });
    expect(child.channelId).toBe(s.channelId);
    expect(child.subsession).toMatchObject({
      parentConversationId: s.conversationId,
      depth: 1,
      brief: `${s.web} 검토`,
      state: "open",
    });
    expect(child.subsession?.agentIds.sort()).toEqual([s.web, s.agentId].sort());
    expect((await subsessionAgentIds(s.db, child.id)).sort()).toEqual([s.web, s.agentId].sort());
    expect(await delegatorOf(s.db, child.id)).toBe(s.agentId);
    // 최상위 세션에는 subsession 이 없다
    expect((await getConversation(s.db, s.conversationId))?.subsession).toBeUndefined();
  });

  it("rowToConversation 은 행만으로 상태를 낸다 — 참여자·확인 필요는 hydrateSubsessions 가 채운다", async () => {
    const s = await setup();
    const child = await s.open(s.conversationId, s.web);
    const plain = await getConversation(s.db, child.id);
    expect(plain?.subsession?.state).toBe("open");
    expect(plain?.subsession?.agentIds).toEqual([]);
    const [hydrated] = await hydrateSubsessions(s.db, [plain!]);
    expect(hydrated?.subsession?.state).toBe("needs_attention");
    expect(hydrated?.subsession?.agentIds.sort()).toEqual([s.web, s.agentId].sort());
  });

  it("childrenOf·descendantsOf — 자식 둘, 손자까지 깊이 우선. openOnly 는 닫힌 것을 뺀다", async () => {
    const s = await setup();
    const a = await s.open(s.conversationId, s.web, { s: 1 });
    const b = await s.open(s.conversationId, s.api, { s: 2 });
    const grandchild = await s.open(a.id, s.api, { depth: 2, s: 3 });
    expect((await childrenOf(s.db, s.conversationId)).map((c) => c.id)).toEqual([a.id, b.id]);
    expect((await descendantsOf(s.db, s.conversationId)).map((c) => c.id)).toEqual([
      a.id,
      grandchild.id,
      b.id,
    ]);
    expect(await descendantsOf(s.db, grandchild.id)).toEqual([]);
    expect(await finalizeClose(s.db, b.id, { resultText: "끝" })).toBe(true);
    expect((await childrenOf(s.db, s.conversationId, { openOnly: true })).map((c) => c.id)).toEqual([a.id]);
    expect((await childrenOf(s.db, s.conversationId)).map((c) => c.id)).toEqual([a.id, b.id]);
  });

  it("subsessionStateOf — 런 없음 needs_attention · queued 런 open · 예약 closing · 닫힘 closed", async () => {
    const s = await setup();
    const child = await s.open(s.conversationId, s.web);
    const state = async () => subsessionStateOf(s.db, (await getConversation(s.db, child.id))!);
    expect(await state()).toBe("needs_attention");
    const r = await s.run(child.id, s.web);
    expect(await state()).toBe("open");
    await updateRun(s.db, r.id, { status: "streaming" });
    expect(await state()).toBe("open");
    await updateRun(s.db, r.id, { status: "done" });
    expect(await state()).toBe("needs_attention");
    // 다른 대화(부모)의 런은 세지 않는다
    await s.run(s.conversationId, s.agentId);
    expect(await state()).toBe("needs_attention");
    await reserveClose(s.db, child.id, { runId: r.id, resultText: "결과" });
    expect(await state()).toBe("closing");
    expect((await getConversation(s.db, child.id))?.subsession?.state).toBe("closing");
    expect(await finalizeClose(s.db, child.id, {})).toBe(true);
    expect(await state()).toBe("closed");
    const closed = (await getConversation(s.db, child.id))!;
    expect(closed.subsession).toMatchObject({ state: "closed", resultText: "결과" });
    expect(closed.closedAt).toBeDefined();
  });

  it("hydrateSubsessions 는 상태 넷을 한 번에 채우고 최상위 대화는 그대로 둔다", async () => {
    const s = await setup();
    const attention = await s.open(s.conversationId, s.web, { s: 1 });
    const running = await s.open(s.conversationId, s.api, { s: 2 });
    const closing = await s.open(s.conversationId, s.web, { s: 3 });
    const closed = await s.open(s.conversationId, s.api, { s: 4 });
    await s.run(running.id, s.api);
    const r = await s.run(closing.id, s.web);
    await reserveClose(s.db, closing.id, { runId: r.id, resultText: "곧" });
    await finalizeClose(s.db, closed.id, { byUserId: s.userId });
    const ids = [s.conversationId, attention.id, running.id, closing.id, closed.id];
    const out = await hydrateSubsessions(
      s.db,
      await mapAsync(ids, async (id) => (await getConversation(s.db, id))!),
    );
    expect(out.map((c) => c.subsession?.state)).toEqual([
      undefined,
      "needs_attention",
      "open",
      "closing",
      "closed",
    ]);
    expect(out[4]?.closedBy).toBe(s.userId);
    expect(await hydrateSubsessions(s.db, [])).toEqual([]);
  });

  it("hydrateSubsessions — 에이전트가 연 서브세션에 위임자 런을 시킨 사람(requestedBy), 사람이 연 것·위임 없는 것엔 없다", async () => {
    const s = await setup();
    const byAgent = await s.open(s.conversationId, s.web, { s: 1 });
    const noDelegation = await s.open(s.conversationId, s.api, { s: 2 });
    const byPerson = await insertSubsession(s.db, {
      id: uuid(),
      channelId: s.channelId,
      parentConversationId: s.conversationId,
      originMessageId: uuid(),
      depth: 1,
      brief: "사람이 맡김",
      title: "@web · 사람",
      createdBy: { type: "user", id: s.userId },
      agents: [{ agentId: s.web, role: "delegatee" }],
      createdAt: at(3),
    });
    const delegatorRun = await insertRun(s.db, {
      channelId: s.channelId,
      conversationId: s.conversationId,
      agentId: s.agentId,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: dodokSessionKey(s.agentId, s.conversationId),
      requestedBy: s.userId,
      createdAt: at(4),
    });
    await insertDelegation(
      s.db,
      {
        id: uuid(),
        channelId: s.channelId,
        conversationId: s.conversationId,
        threadRootId: null,
        delegatorAgentId: s.agentId,
        delegatorRunId: delegatorRun.id,
        deadlineAt: null,
        createdAt: at(5),
      },
      [{ position: 0, agentId: s.web, runId: null, subsessionId: byAgent.id, blockedReason: null }],
    );
    const out = await hydrateSubsessions(
      s.db,
      await mapAsync(
        [s.conversationId, byAgent.id, noDelegation.id, byPerson.id],
        async (id) => (await getConversation(s.db, id))!,
      ),
    );
    expect(out.map((c) => c.subsession?.requestedBy)).toEqual([undefined, [s.userId], undefined, undefined]);
  });

  it("finalizeClose 두 번째는 false — 결과를 주면 예약 때 결과를 갈아 끼운다", async () => {
    const s = await setup();
    const child = await s.open(s.conversationId, s.web);
    await reserveClose(s.db, child.id, { runId: uuid(), resultText: "예약 결과" });
    expect(await pendingCloses(s.db, s.workspaceId)).toEqual([
      { conversationId: child.id, runId: expect.any(String) },
    ]);
    expect(await finalizeClose(s.db, child.id, { resultText: "사람 결과", byUserId: s.userId })).toBe(true);
    expect(await finalizeClose(s.db, child.id, { resultText: "또" })).toBe(false);
    expect((await getConversation(s.db, child.id))?.subsession?.resultText).toBe("사람 결과");
    expect(await pendingCloses(s.db, s.workspaceId)).toEqual([]);
    const row = await one(s.db.select().from(conversations).where(eq(conversations.id, child.id)));
    expect(row?.closePendingRunId).toBeNull();
  });

  it("delegation_members — runId·subsessionId·blockedReason 가운데 정확히 하나", async () => {
    const s = await setup();
    const child = await s.open(s.conversationId, s.web);
    const base = {
      channelId: s.channelId,
      conversationId: s.conversationId,
      threadRootId: null,
      delegatorAgentId: s.agentId,
      delegatorRunId: uuid(),
      deadlineAt: null,
      createdAt: T0,
    };
    const rejected = uuid();
    await expect(async () =>
      insertDelegation(s.db, { ...base, id: rejected }, [
        { position: 0, agentId: s.web, runId: uuid(), subsessionId: child.id, blockedReason: null },
      ]),
    ).rejects.toThrow();
    // 검사는 위임 행을 넣기 전이다 — 실패하면 아무것도 남지 않는다
    expect(await getDelegation(s.db, rejected)).toBeUndefined();
    await expect(async () =>
      insertDelegation(s.db, { ...base, id: uuid() }, [
        { position: 0, agentId: s.web, runId: null, subsessionId: null, blockedReason: null },
      ]),
    ).rejects.toThrow();
    const d = await insertDelegation(s.db, { ...base, id: uuid() }, [
      { position: 0, agentId: s.web, runId: null, subsessionId: child.id, blockedReason: null },
      { position: 1, agentId: s.api, runId: null, blockedReason: "disabled" },
    ]);
    expect(d.deadlineAt).toBeNull();
  });
});
