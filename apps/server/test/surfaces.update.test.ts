import type { Message } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import {
  agents,
  channels,
  componentInteractions,
  conversations,
  messageSurfaces,
  surfaceUpdates,
} from "../src/db/schema";
import { insertGateway } from "./helpers/gateways";
import {
  createDmChannelForTest,
  seedAgentSession,
  seedChannelWithAgent,
  seedConversation,
} from "./helpers/seed";
import { surfaceSetup } from "./helpers/surfaces";

const NOT_FOUND = { code: "NOT_FOUND", message: "카드가 없습니다" };
const dataOf = (m: Message) => m.surface?.message.createSurface.dataModel;

describe("카드 고치기", () => {
  it("같은 자리에서 바뀌고, 번호가 오르고, message.updated 만 나간다", async () => {
    const t = await surfaceSetup();
    const created: string[] = [];
    t.bus.on("message.created", ({ message }) => created.push(message.id));
    const { messageId, surfaceId } = await t.card();
    expect(await t.update(surfaceId, '$/done = 8\n$/steps/1/state = "done"')).toEqual({
      surfaceId,
      revision: 2,
    });
    const card = await t.shown(messageId);
    expect(dataOf(card)).toMatchObject({ done: 8, steps: [{ state: "done" }, { state: "done" }] });
    // 데이터만 바뀌면 구조 번호는 그대로다
    expect(card.surface).toMatchObject({ revision: 2, componentsRevision: 1 });
    expect(t.updated.map((m) => m.id)).toEqual([messageId]);
    expect(created).toEqual([messageId]);
    t.pass(1000);
    await t.update(surfaceId, 'stop = Button(Text("다시"), action=Event("retry"))');
    expect((await t.shown(messageId)).surface).toMatchObject({ revision: 3, componentsRevision: 2 });
  });

  it("같은 수정을 두 번 보내면 한 번만 적용하고 그때의 답을 준다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    const first = await t.update(surfaceId, "$/done = 4", { outboundId: "u1" });
    t.pass(1000);
    await t.update(surfaceId, "$/done = 5");
    expect(await t.update(surfaceId, "$/done = 4", { outboundId: "u1" })).toEqual(first);
    expect(dataOf(await t.shown(messageId))).toMatchObject({ done: 5 });
    expect((await t.shown(messageId)).surface?.revision).toBe(3);
  });

  it("다른 카드가 먼저 쓴 outboundId 는 이 카드의 수정을 막지 않는다", async () => {
    const t = await surfaceSetup();
    const [a, b] = [await t.card(), await t.card()];
    await t.update(a.surfaceId, "$/done = 4", { outboundId: "u1" });
    expect(await t.update(b.surfaceId, "$/done = 7", { outboundId: "u1" })).toMatchObject({ revision: 2 });
    expect(dataOf(await t.shown(b.messageId))).toMatchObject({ done: 7 });
  });

  it("한 줄이라도 틀리면 아무것도 바뀌지 않는다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    for (const code of [
      '$/done = 4\n$/steps/9/state = "done"',
      "$/done = 4\n그리고",
      '$/steps/0/state = "ok"',
    ])
      await expect(t.update(surfaceId, code)).rejects.toMatchObject({ code: "VALIDATION" });
    expect(dataOf(await t.shown(messageId))).toMatchObject({ done: 3 });
    expect((await t.shown(messageId)).surface?.revision).toBe(1);
    expect(t.updated).toEqual([]);
  });

  it("다른 에이전트·다른 대화·다른 Gateway·다른 조직·없는 카드는 모두 같은 NOT_FOUND 다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    // 같은 채널의 다른 에이전트 — 자기 세션으로 남의 카드를 댄다
    const fin = await seedChannelWithAgent(t.db, { sameOrg: true, agentHandle: "fin" });
    await seedAgentSession(t.db, { conversationId: t.conversationId, agentId: fin.agentId });
    const elsewhere = await t.conversation();
    await seedAgentSession(t.db, { conversationId: elsewhere, agentId: t.agentId });
    const quiet = await t.conversation(); // 이 에이전트의 세션이 없는 대화
    const other = await insertGateway(t.db, t.workspaceId, { id: uuid(), name: "다른 Gateway" });
    const tries = {
      "다른 에이전트": t.update(surfaceId, "$/done = 9", {}, { agentId: "fin" }),
      "다른 대화": t.update(surfaceId, "$/done = 9", {}, { conversationId: elsewhere }),
      "세션 없는 대화": t.update(surfaceId, "$/done = 9", {}, { conversationId: quiet }),
      "세션 키가 다른 대화": t.update(surfaceId, "$/done = 9", {
        sessionKey: `agent:dev:dodok:channel:${elsewhere}`,
      }),
      "모르는 에이전트": t.update(surfaceId, "$/done = 9", {}, { agentId: "ghost" }),
      "다른 Gateway": t.update(surfaceId, "$/done = 9", {}, { connectionId: other.id }),
      "없는 카드": t.update(`srf_${uuid()}`, "$/done = 9"),
    };
    for (const [name, attempt] of Object.entries(tries))
      await expect(attempt, name).rejects.toMatchObject(NOT_FOUND);
    expect((await t.shown(messageId)).surface?.revision).toBe(1);
  });

  it("함께 온 수정 둘이 모두 남는다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    await t.update(surfaceId, "$/a = 0");
    // 한 카드는 1초에 한 번이라, 시계를 앞으로 보내며 겹쳐 보낸다
    const both = [1, 2, 3].map((n) => {
      t.pass(1000);
      return t.update(surfaceId, `$/k${n} = ${n}`);
    });
    const results = await Promise.allSettled(both);
    const kept = results.filter((r) => r.status === "fulfilled").length;
    const data = dataOf(await t.shown(messageId));
    expect(Object.keys(data ?? {}).filter((k) => k.startsWith("k"))).toHaveLength(kept);
    expect((await t.shown(messageId)).surface?.revision).toBe(2 + kept);
  });

  it("보낸 직후의 첫 수정은 받고, 그 뒤 1초 안이면 RATE_LIMITED 다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    await t.update(surfaceId, "$/done = 4");
    t.pass(999);
    await expect(t.update(surfaceId, "$/done = 5")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    t.pass(1);
    await t.update(surfaceId, "$/done = 6");
    expect(dataOf(await t.shown(messageId))).toMatchObject({ done: 6 });
  });

  it("만료된 카드의 표시는 고친다 — 만료 시각은 그대로다", async () => {
    const t = await surfaceSetup();
    const { messageId, surfaceId } = await t.card();
    const { expiresAt } = (await t.shown(messageId)).surface!;
    t.pass(24 * 3_600_000);
    await t.update(surfaceId, "$/done = 8");
    const { surface } = await t.shown(messageId);
    expect(surface).toMatchObject({ revision: 2, expiresAt });
  });

  it("카드를 없애면 본문과 누른 기록은 남고, 다시 보낸 같은 수정에는 같은 답, 다른 수정은 NOT_FOUND", async () => {
    const t = await surfaceSetup();
    const card = await t.card();
    await t.press(card);
    const remove = `deleteSurface("${card.surfaceId}")`;
    const done = await t.update(card.surfaceId, remove, { outboundId: "rm" });
    const message = await t.shown(card.messageId);
    expect(message.surface).toBeUndefined();
    expect(message.bodyMd).toBe("배포를 시작했습니다");
    expect(await t.db.select().from(componentInteractions)).toHaveLength(1);
    const row = (await t.db.select().from(messageSurfaces))[0];
    expect(row).toMatchObject({ components: [], dataModel: {} });
    expect(await t.update(card.surfaceId, remove, { outboundId: "rm" })).toEqual(done);
    t.pass(1000);
    await expect(t.update(card.surfaceId, "$/done = 1")).rejects.toMatchObject(NOT_FOUND);
  });

  it("중복 제거 키는 카드마다 최근 100개만 남긴다", async () => {
    const t = await surfaceSetup();
    const { surfaceId } = await t.card();
    const row = { surfaceId, createdAt: new Date() };
    await t.db
      .insert(surfaceUpdates)
      .values(Array.from({ length: 120 }, (_, i) => ({ ...row, outboundId: `o${i}`, revision: i + 2 })));
    await t.db.update(messageSurfaces).set({ revision: 121 }).where(eq(messageSurfaces.id, surfaceId));
    t.pass(2000);
    await t.update(surfaceId, "$/done = 4");
    expect(await t.db.select().from(surfaceUpdates)).toHaveLength(100);
  });
});

describe("쓸 수 없는 자리의 카드", () => {
  const code = async (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (e: { code?: string; body?: { code?: string } }) => e.code ?? e.body?.code,
    );

  it("닫힌 세션은 고치기도 누르기도 CONVERSATION_CLOSED, 다시 열면 둘 다 된다", async () => {
    const t = await surfaceSetup();
    const card = await t.card();
    const at = eq(conversations.id, t.conversationId);
    await t.db.update(conversations).set({ closedAt: new Date() }).where(at);
    expect(await code(t.update(card.surfaceId, "$/done = 4"))).toBe("CONVERSATION_CLOSED");
    expect(await code(t.press(card))).toBe("CONVERSATION_CLOSED");
    await t.db.update(conversations).set({ closedAt: null }).where(at);
    expect(await code(t.update(card.surfaceId, "$/done = 4"))).toBe("ok");
    expect(await code(t.press(card))).toBe("ok");
    expect(t.enqueue).toHaveBeenCalledTimes(1);
  });

  it("보관한 채널은 CHANNEL_ARCHIVED", async () => {
    const t = await surfaceSetup();
    const card = await t.card();
    await t.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, t.channelId));
    expect(await code(t.update(card.surfaceId, "$/done = 4"))).toBe("CHANNEL_ARCHIVED");
    expect(await code(t.press(card))).toMatch(/CHANNEL_ARCHIVED/);
  });

  it("보관한 에이전트는 AGENT_ARCHIVED", async () => {
    const t = await surfaceSetup();
    const card = await t.card();
    await t.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, t.agentId));
    expect(await code(t.update(card.surfaceId, "$/done = 4"))).toBe("AGENT_ARCHIVED");
    expect(await code(t.press(card))).toBe("AGENT_ARCHIVED");
  });

  it("읽기 전용 DM 은 DM_READ_ONLY", async () => {
    const t = await surfaceSetup();
    const dm = await createDmChannelForTest(t.db, {
      workspaceId: t.workspaceId,
      ownerId: t.userId,
      agentId: t.agentId,
    });
    const conversationId = await seedConversation(t.db, dm.id, { createdBy: t.userId });
    await seedAgentSession(t.db, { conversationId, agentId: t.agentId });
    const card = await t.card(undefined, {}, { conversationId });
    await t.db.update(agents).set({ dmAccess: "off" }).where(eq(agents.id, t.agentId));
    expect(await code(t.update(card.surfaceId, "$/done = 4", {}, { conversationId }))).toBe("DM_READ_ONLY");
    expect(await code(t.press(card))).toBe("DM_READ_ONLY");
  });
});
