import type { RunnerContextBreakdown, RunUsage } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { agents, conversationAgentSettings, conversations, runs } from "../src/db/schema";
import { addMember, createChannel, removeMember } from "../src/modules/channels/service";
import { archiveAgent } from "../src/modules/agents/service";
import {
  contextOf,
  contextPercentOf,
  getEffectiveSettings,
  getSettingsRow,
  toConversationAgentSettings,
  upsertSettings,
} from "../src/modules/conversations/agent-settings";
import { insertRun } from "../src/modules/runs/store";
import { newTestDb } from "./helpers/db";
import { createRunnerAgentForTest, seedConversation, seedWorkspace } from "./helpers/seed";

const silent = { warn: () => {} };

async function setup() {
  const db = await newTestDb();
  const { workspaceId, userId } = await seedWorkspace(db, { userHandle: "mia" });
  const { agent } = await createRunnerAgentForTest(db, { workspaceId, handle: "coder" });
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "general" });
  const conversationId = await seedConversation(db, channel.id);
  const key = { conversationId, agentId: agent.id };
  return { db, workspaceId, userId, agent, channel, conversationId, key };
}

describe("세션 설정 저장소 — getEffectiveSettings·upsertSettings [세션 설정 스펙 S5·S10]", () => {
  it("행이 없고 시작값도 없으면 셋 다 null(「기본」)", async () => {
    const { db, key } = await setup();
    expect(await getEffectiveSettings(db, key)).toMatchObject({
      model: null,
      effort: null,
      permissionMode: null,
    });
  });

  it("행이 없으면 에이전트 시작값, 행이 있으면 그 값", async () => {
    const { db, key, userId } = await setup();
    await db
      .update(agents)
      .set({
        sessionDefaultModel: "sonnet",
        sessionDefaultEffort: "low",
        sessionDefaultPermissionMode: "plan",
      })
      .where(eq(agents.id, key.agentId));
    expect(await getEffectiveSettings(db, key)).toMatchObject({
      model: "sonnet",
      effort: "low",
      permissionMode: "plan",
    });
    await upsertSettings(db, { ...key, patch: { model: "opus" }, userId });
    expect(await getEffectiveSettings(db, key)).toMatchObject({
      model: "opus",
      effort: "low",
      permissionMode: "plan",
    });
  });

  it("부분 갱신은 보낸 필드만 바꾸고, null 은 「기본」으로 되돌린다 — 누가 언제 바꿨는지 남는다", async () => {
    const { db, key, userId } = await setup();
    await upsertSettings(db, {
      ...key,
      patch: { model: "opus", effort: "high", permissionMode: "dontAsk" },
      userId,
    });
    await upsertSettings(db, { ...key, patch: { effort: null }, userId });
    const row = await getSettingsRow(db, key);
    expect(row).toMatchObject({ model: "opus", effort: null, permissionMode: "dontAsk", updatedBy: userId });
    expect(row?.updatedAt).toBeInstanceOf(Date);
  });

  it("채널에서 에이전트를 빼거나 보관해도 행이 남아, 다시 넣으면 그 값이 돌아온다 [Review Focus 4]", async () => {
    const { db, key, userId, channel, workspaceId } = await setup();
    await addMember(db, channel.id, { memberType: "agent", memberId: key.agentId }, silent);
    await upsertSettings(db, { ...key, patch: { model: "opus" }, userId });
    await removeMember(db, channel.id, key.agentId);
    expect((await getSettingsRow(db, key))?.model).toBe("opus");
    await addMember(db, channel.id, { memberType: "agent", memberId: key.agentId }, silent);
    expect((await getEffectiveSettings(db, key)).model).toBe("opus");
    await archiveAgent(db, { orchestrator: { abort: async () => {} } }, key.agentId, workspaceId);
    expect((await getSettingsRow(db, key))?.model).toBe("opus");
  });

  it("대화를 지우면 그 대화의 행도 함께 지워진다 — 다른 대화의 행은 남는다 [Review Focus 4]", async () => {
    const { db, key, userId, channel } = await setup();
    const other = await seedConversation(db, channel.id);
    await upsertSettings(db, { ...key, patch: { model: "opus" }, userId });
    await upsertSettings(db, {
      conversationId: other,
      agentId: key.agentId,
      patch: { model: "haiku" },
      userId,
    });
    await db.delete(conversations).where(eq(conversations.id, key.conversationId));
    expect(await getSettingsRow(db, key)).toBeUndefined();
    expect(
      (await db.select().from(conversationAgentSettings)).map((r) => [r.conversationId, r.model]),
    ).toEqual([[other, "haiku"]]);
  });
});

describe("컨텍스트 % 와 세부 — 같은 런에서 [작성기 칩 스펙 C8·5.3]", () => {
  const breakdown = (percentage: number, maxTokens = 1_000_000): RunnerContextBreakdown => ({
    model: "claude-opus-5-5",
    totalTokens: Math.round((maxTokens * percentage) / 100),
    maxTokens,
    percentage,
    categories: [
      { name: "Messages", tokens: Math.round((maxTokens * percentage) / 100), kind: "used" },
      { name: "Free space", tokens: maxTokens - Math.round((maxTokens * percentage) / 100), kind: "free" },
    ],
  });
  let t = Date.parse("2026-11-17T00:00:00Z");
  const run = async (
    fx: Awaited<ReturnType<typeof setup>>,
    usage: RunUsage | null,
    threadRootId?: string,
  ) => {
    const row = await insertRun(fx.db, {
      channelId: fx.channel.id,
      conversationId: fx.conversationId,
      agentId: fx.agent.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `k-${uuid()}`,
      createdAt: new Date((t += 1000)),
      ...(threadRootId === undefined ? {} : { threadRootId }),
    });
    if (usage !== null) await fx.db.update(runs).set({ usage }).where(eq(runs.id, row.id));
  };

  it("contextPercent comes from breakdown percentage (1M window: tokens 50k, window 1M, breakdown percentage 25 → 25)", async () => {
    const fx = await setup();
    // 옛 계산이면 5 — 세부가 있으면 세부의 percentage 를 쓴다(게이지와 팝오버 합계가 같은 수)
    await run(fx, { contextTokens: 50_000, contextWindow: 1_000_000, contextBreakdown: breakdown(25) });
    expect(await contextPercentOf(fx.db, fx.key)).toBe(25);
    expect(await contextOf(fx.db, fx.key)).toEqual(breakdown(25));
  });

  it("percentage 130 → 100", async () => {
    const fx = await setup();
    await run(fx, { contextBreakdown: breakdown(130) });
    expect(await contextPercentOf(fx.db, fx.key)).toBe(100);
    // 세부는 그대로 — 팝오버가 「창 초과」를 보인다
    expect((await contextOf(fx.db, fx.key))?.percentage).toBe(130);
  });

  it("소수 percentage 는 반올림", async () => {
    const fx = await setup();
    await run(fx, { contextBreakdown: breakdown(31.6) });
    expect(await contextPercentOf(fx.db, fx.key)).toBe(32);
  });

  it("run without breakdown keeps old percent", async () => {
    const fx = await setup();
    expect(await contextPercentOf(fx.db, fx.key)).toBeNull();
    expect(await contextOf(fx.db, fx.key)).toBeNull();
    await run(fx, { contextBreakdown: breakdown(25) });
    // 더 최근의 옛 러너 런 — 그 런의 계산, 세부는 없다(앞 런의 세부를 빌리지 않는다)
    await run(fx, { contextTokens: 42_000, contextWindow: 100_000 });
    expect(await contextPercentOf(fx.db, fx.key)).toBe(42);
    expect((await contextOf(fx.db, fx.key))?.categories).toEqual([]);
    // 사용량이 없는 런은 건너뛴다
    await run(fx, null);
    await run(fx, { inputTokens: 3 });
    expect(await contextPercentOf(fx.db, fx.key)).toBe(42);
  });

  it("old runner run fills context with usage/window and no categories", async () => {
    const fx = await setup();
    await run(fx, { model: "claude-opus-5-5", contextTokens: 42_000, contextWindow: 100_000 });
    expect(await contextOf(fx.db, fx.key)).toEqual({
      model: "claude-opus-5-5",
      totalTokens: 42_000,
      maxTokens: 100_000,
      percentage: 42,
      categories: [],
    });
    // 응답의 context 도 같은 것 — 게이지 퍼센트와 한 런
    const settings = await toConversationAgentSettings(fx.db, fx.key, null);
    expect(settings.contextPercent).toBe(42);
    expect(settings.context).toEqual(await contextOf(fx.db, fx.key));
    // 창을 넘은 옛 런 — 게이지는 100, 세부 percentage 는 그대로(팝오버의 「창 초과」)
    await run(fx, { contextTokens: 120_000, contextWindow: 100_000 });
    expect(await contextPercentOf(fx.db, fx.key)).toBe(100);
    expect(await contextOf(fx.db, fx.key)).toMatchObject({ model: "", percentage: 120, categories: [] });
  });

  it("thread run uses its own breakdown", async () => {
    const fx = await setup();
    const root = uuid();
    await run(fx, { contextBreakdown: breakdown(10) });
    expect(await contextPercentOf(fx.db, { ...fx.key, threadRootId: root })).toBeNull();
    expect(await contextOf(fx.db, { ...fx.key, threadRootId: root })).toBeNull();
    await run(fx, { contextBreakdown: breakdown(60) }, root);
    expect(await contextPercentOf(fx.db, { ...fx.key, threadRootId: root })).toBe(60);
    expect((await contextOf(fx.db, { ...fx.key, threadRootId: root }))?.percentage).toBe(60);
    // 스레드 런은 대화 세션 값에 섞이지 않는다
    expect(await contextPercentOf(fx.db, fx.key)).toBe(10);
  });
});
