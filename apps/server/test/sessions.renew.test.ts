import { one } from "../src/db/client";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agentSessions } from "../src/db/schema";
import { updateAgent } from "../src/modules/agents/service";
import {
  advanceDeliveredCursor,
  ensureProviderSessionId,
  ensureSession,
  getSessionRow,
  renewSessionOnPromptChange,
  storeProgramSessionId,
} from "../src/modules/sessions/service";
import { newTestDb } from "./helpers/db";
import { channelConversation, seedChannelWithAgent } from "./helpers/seed";

// 러너 일반화 계획 판정 PR2·PR3 — 에이전트 지시 리비전도 러너 세션을 새로 열고, 프로그램이 지은 세션 id 는 세션 행에 둔다

async function setup() {
  const db = await newTestDb();
  const ids = await seedChannelWithAgent(db);
  const { session } = await ensureSession(db, new FakeAdapter(), {
    conversationId: await channelConversation(db, ids.channelId),
    agentId: ids.agentId,
  });
  return { db, ...ids, sessionId: session.id };
}

describe("renewSessionOnPromptChange — 지시 리비전", () => {
  it("새 세션 행은 에이전트의 지금 지시 리비전으로 시작한다", async () => {
    const db = await newTestDb();
    const ids = await seedChannelWithAgent(db);
    await updateAgent(db, ids.agentId, { basePrompt: "하나" });
    await updateAgent(db, ids.agentId, { basePrompt: "둘" });
    const { session } = await ensureSession(db, new FakeAdapter(), {
      conversationId: await channelConversation(db, ids.channelId),
      agentId: ids.agentId,
    });
    expect(session.instructionsRevisionAtStart).toBe(2);
    expect(await renewSessionOnPromptChange(db, session.id)).toBe(false);
  });

  it("지시가 바뀌면 세션 id 를 비우고 리비전을 맞춘다 — 한 번만 true, 다음 세션 id 는 새 값", async () => {
    const { db, agentId, sessionId } = await setup();
    const old = await ensureProviderSessionId(db, sessionId);
    await updateAgent(db, agentId, { basePrompt: "커밋 전에 테스트를 돌린다" });
    expect(await renewSessionOnPromptChange(db, sessionId)).toBe(true);
    expect(await getSessionRow(db, sessionId)).toMatchObject({
      providerSessionId: null,
      instructionsRevisionAtStart: 1,
    });
    expect(await renewSessionOnPromptChange(db, sessionId)).toBe(false);
    expect(await ensureProviderSessionId(db, sessionId)).not.toBe(old);
  });

  it("새로 열면 전달 커서를 비운다 — 다음 런은 최근 대화를 전부 싣는다, 바뀐 것이 없으면 그대로", async () => {
    const { db, agentId, sessionId } = await setup();
    const at = new Date("2026-11-27T00:00:00.000Z");
    await advanceDeliveredCursor(db, sessionId, at);
    expect(await renewSessionOnPromptChange(db, sessionId)).toBe(false);
    expect((await getSessionRow(db, sessionId))?.deliveredUpTo).toEqual(at);
    await updateAgent(db, agentId, { basePrompt: "커밋 전에 테스트를 돌린다" });
    await renewSessionOnPromptChange(db, sessionId);
    expect((await getSessionRow(db, sessionId))?.deliveredUpTo).toBeNull();
  });

  it("전달 커서는 뒤로 가지 않는다 — null 이면 채운다", async () => {
    const { db, sessionId } = await setup();
    expect((await getSessionRow(db, sessionId))?.deliveredUpTo).toBeNull();
    const later = new Date("2026-11-27T00:01:00.000Z");
    await advanceDeliveredCursor(db, sessionId, later);
    await advanceDeliveredCursor(db, sessionId, new Date("2026-11-27T00:00:00.000Z"));
    expect((await getSessionRow(db, sessionId))?.deliveredUpTo).toEqual(later);
  });

  it("이름만 바꾸면 세션은 그대로", async () => {
    const { db, agentId, sessionId } = await setup();
    const id = await ensureProviderSessionId(db, sessionId);
    await updateAgent(db, agentId, { name: "새 이름" });
    expect(await renewSessionOnPromptChange(db, sessionId)).toBe(false);
    expect(await ensureProviderSessionId(db, sessionId)).toBe(id);
  });

  it("세션 id 가 아직 없으면 리비전만 맞추고 false(버린 대화가 없다)", async () => {
    const { db, agentId, sessionId } = await setup();
    await updateAgent(db, agentId, { basePrompt: "x" });
    expect(await renewSessionOnPromptChange(db, sessionId)).toBe(false);
    expect((await getSessionRow(db, sessionId))?.instructionsRevisionAtStart).toBe(1);
  });
});

describe("storeProgramSessionId — 프로그램이 지은 세션 id(run.session)", () => {
  it("비어 있을 때만 저장한다 — 이미 있으면 덮지 않고 false", async () => {
    const { db, sessionId } = await setup();
    expect(await storeProgramSessionId(db, sessionId, "thread_a", "codex")).toBe(true);
    expect(await storeProgramSessionId(db, sessionId, "thread_b", "codex")).toBe(false);
    expect(
      (await one(db.select().from(agentSessions).where(eq(agentSessions.id, sessionId))))?.providerSessionId,
    ).toBe("thread_a");
  });
});

describe("ensureProviderSessionId — 서버가 짓는 세션 id 는 UUID 다 [태스크 3 리뷰 L3]", () => {
  it("저장된 값이 UUID 면 그대로, 프로그램이 지은 값(UUID 아님)이면 새 UUID 로 바꿔 둔다", async () => {
    const { db, sessionId } = await setup();
    const first = await ensureProviderSessionId(db, sessionId);
    expect(await ensureProviderSessionId(db, sessionId)).toBe(first);
    await db
      .update(agentSessions)
      .set({ providerSessionId: "thread_codex_1" })
      .where(eq(agentSessions.id, sessionId));
    const fresh = await ensureProviderSessionId(db, sessionId);
    expect(fresh).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect((await getSessionRow(db, sessionId))?.providerSessionId).toBe(fresh);
    expect(await ensureProviderSessionId(db, sessionId)).toBe(fresh);
  });
});
