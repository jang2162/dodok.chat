/** 에이전트가 먼저 보내는 글(OpenClaw 자동화의 announce) — 받는 곳은 서버가 저장하는 순간에 정한다. 플러그인이 붙인 표시는 믿지 않는다 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { dodokSessionKey, type OutboundMessage } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { agents, channels, conversations, messages, runs } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { startOfDay } from "../src/modules/automations/schedule";
import { addMember, createChannel } from "../src/modules/channels/service";
import { insertInvite } from "../src/modules/conversations/invited-agents";
import { createUserMessage, getMessage } from "../src/modules/messages/service";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { getRun } from "../src/modules/runs/store";
import { bootTestApp, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID, insertGateway } from "./helpers/gateways";
import {
  createDirectChannelForTest,
  createDmChannelForTest,
  seedAgentSession,
  seedConversation,
} from "./helpers/seed";

describe("에이전트가 먼저 보내는 글", () => {
  let app: App;
  let adapter: FakeAdapter;
  let owner: string;
  let mia: string;
  let dev: string;
  let n = 0;

  const agent = async (handle: string, gatewayId = FAKE_GATEWAY_ID) =>
    (
      await createAgent(app.db, {
        workspaceId: app.workspaceId,
        providerAgentId: handle,
        handle,
        name: handle,
        gatewayId,
      })
    ).id;
  const channelWith = async (agentIds: string[]) => {
    const { id } = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: owner,
      name: `room-${++n}`,
    });
    for (const memberId of agentIds)
      await addMember(app.db, id, { memberType: "agent", memberId }, app.logger);
    return { channelId: id, conversationId: await seedConversation(app.db, id) };
  };
  const message = (conversationId: string, over: Partial<OutboundMessage> = {}): OutboundMessage => {
    const agentId = over.agentId ?? "dev";
    return {
      outboundId: `out-${++n}`,
      conversationId,
      agentId,
      sessionKey: dodokSessionKey(agentId, conversationId, over.threadId),
      unprompted: "proactive",
      text: "아침 요약",
      attachmentIds: [],
      ts: new Date().toISOString(),
      ...over,
    };
  };
  const send = async (msg: OutboundMessage) => {
    const { messageId } = await app.orchestrator.onCanonical(msg, "openclaw", FAKE_GATEWAY_ID);
    return { messageId: messageId! };
  };
  const refusal = async (msg: OutboundMessage): Promise<{ code: string; message: string }> => {
    const err = await send(msg).then(
      () => undefined,
      (e: unknown) => e as { code?: string; body?: { code: string }; message: string },
    );
    expect(err, "거절해야 한다").toBeDefined();
    expect(
      await app.db.select().from(messages).where(eq(messages.externalId, msg.outboundId)),
      "거절한 글은 저장하지 않는다",
    ).toEqual([]);
    return { code: err!.code ?? err!.body!.code, message: err!.message };
  };
  const stored = async (conversationId: string) =>
    app.db.select().from(messages).where(eq(messages.conversationId, conversationId));

  beforeAll(async () => {
    adapter = new FakeAdapter();
    app = await bootTestApp({}, { adapters: [adapter] });
    owner = app.ownerUserId;
    mia = (await userWithRole(app, "mia", "member")).id;
    dev = await agent("dev");
    await agent("fin");
  }, 60_000);
  afterAll(async () => app.close());
  beforeEach(async () => {
    await patchOpsSettings(app.db, app.workspaceId, { dailyProactiveLimit: null });
  });

  describe("받는 곳", () => {
    it("멤버인 일반 채널의 열린 대화 — 한 번도 불리지 않았어도 받는다", async () => {
      const { conversationId } = await channelWith([dev]);
      const { messageId } = await send(message(conversationId));
      const saved = await getMessage(app.db, messageId);
      expect(saved).toMatchObject({
        conversationId,
        authorType: "agent",
        authorId: dev,
        bodyMd: "아침 요약",
      });
      // 화면과 API 에는 종류를 내지 않는다
      expect(JSON.stringify(saved)).not.toMatch(/proactive|unprompted/);
    });

    it("그 대화에 초대만 된 에이전트", async () => {
      const { conversationId } = await channelWith([]);
      await insertInvite(app.db, { conversationId, agentId: dev, invitedBy: owner });
      await send(message(conversationId));
      expect(await stored(conversationId)).toHaveLength(1);
    });

    it("그 에이전트와의 1:1 DM", async () => {
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: owner,
        agentId: dev,
      });
      const conversationId = await seedConversation(app.db, dm.id);
      await send(message(conversationId));
      expect(await stored(conversationId)).toHaveLength(1);
    });

    it("같은 outboundId 는 한 번만 저장한다", async () => {
      const { conversationId } = await channelWith([dev]);
      const msg = message(conversationId);
      const [a, b] = await Promise.all([send(msg), send(msg)]);
      expect(b).toEqual(a);
      expect(await send(msg)).toEqual(a);
      expect(await stored(conversationId)).toHaveLength(1);
    });

    it("글의 @가 다른 에이전트를 부르지 않는다", async () => {
      const fin = (await app.db.select().from(agents).where(eq(agents.handle, "fin")))[0]!.id;
      const { conversationId } = await channelWith([dev, fin]);
      const { messageId } = await send(message(conversationId, { text: "@fin 확인해 줘" }));
      await app.db.idle();
      expect((await getMessage(app.db, messageId))?.mentions.agents).toEqual([fin]);
      expect(await app.db.select().from(runs).where(eq(runs.conversationId, conversationId))).toEqual([]);
    });

    it("그 대화에서 실행 중이어도 그 실행의 답으로 붙지 않는다 — 늦은 답장도 같다", async () => {
      const { conversationId } = await channelWith([dev]);
      const asked = await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: owner,
        bodyMd: "@dev 오래 걸리는 일",
        clientMsgId: `q-${++n}`,
      });
      const before = adapter.calls.send.length;
      await app.services.router.routeMessage(asked);
      await vi.waitFor(() => expect(adapter.calls.send.length).toBe(before + 1));
      const runId = adapter.calls.send.at(-1)!.runId;
      const status = (await getRun(app.db, runId))?.status;
      for (const unprompted of ["proactive", "late"] as const) {
        const { messageId } = await send(message(conversationId, { unprompted }));
        expect((await getMessage(app.db, messageId))?.runId).toBeUndefined();
      }
      expect((await getRun(app.db, runId))?.status).toBe(status);
      // 진짜 답은 그대로 그 실행에 붙는다
      const { messageId } = await send(message(conversationId, { unprompted: undefined, runId }));
      expect((await getMessage(app.db, messageId))?.runId).toBe(runId);
    });
  });

  describe("거절 — 있는지 없는지가 드러나지 않는 것은 글까지 같다", () => {
    let hidden: { code: string; message: string };
    beforeAll(async () => {
      hidden = await refusal(message(uuid()));
      expect(hidden.code).toBe("FORBIDDEN");
      expect(hidden.message).toContain("list_conversations");
    });

    it("멤버가 아닌 채널", async () => {
      const { conversationId } = await channelWith([]);
      expect(await refusal(message(conversationId))).toEqual(hidden);
    });
    it("채널 ID를 준 것", async () => {
      const { channelId } = await channelWith([dev]);
      expect(await refusal(message(channelId))).toEqual(hidden);
    });
    it("남의 DM — 그 세션에 초대됐어도", async () => {
      const fin = (await app.db.select().from(agents).where(eq(agents.handle, "fin")))[0]!.id;
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: owner,
        agentId: fin,
      });
      const conversationId = await seedConversation(app.db, dm.id);
      expect(await refusal(message(conversationId))).toEqual(hidden);
      await insertInvite(app.db, { conversationId, agentId: dev, invitedBy: owner });
      expect(await refusal(message(conversationId))).toEqual(hidden);
    });
    it("멤버가 아닌 비공개 채널과 그룹 DM", async () => {
      const room = await channelWith([]);
      await app.db
        .update(channels)
        .set({ kind: "private", visibility: "private" })
        .where(eq(channels.id, room.channelId));
      expect(await refusal(message(room.conversationId))).toEqual(hidden);
      const people = await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: owner,
        userIds: [mia],
      });
      const talk = (
        await app.db.select().from(conversations).where(eq(conversations.channelId, people.id))
      )[0]!.id;
      expect(await refusal(message(talk))).toEqual(hidden);
    });

    it("멤버인 비공개 채널", async () => {
      const room = await channelWith([dev]);
      await app.db
        .update(channels)
        .set({ kind: "private", visibility: "private" })
        .where(eq(channels.id, room.channelId));
      expect((await refusal(message(room.conversationId))).message).toContain("비공개 채널");
    });
    it("참여한 그룹 DM", async () => {
      const group = await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: owner,
        userIds: [mia],
        agentIds: [dev],
      });
      const conversationId = await seedConversation(app.db, group.id);
      expect((await refusal(message(conversationId))).message).toContain("그룹 DM");
    });
    it("닫힌 세션", async () => {
      const { conversationId } = await channelWith([dev]);
      await app.db
        .update(conversations)
        .set({ closedAt: new Date() })
        .where(eq(conversations.id, conversationId));
      expect((await refusal(message(conversationId))).message).toContain("닫힌 세션");
    });
    it("서브세션", async () => {
      const { channelId, conversationId } = await channelWith([dev]);
      const child = await seedConversation(app.db, channelId);
      await app.db
        .update(conversations)
        .set({ parentConversationId: conversationId, depth: 1 })
        .where(eq(conversations.id, child));
      expect((await refusal(message(child))).message).toContain("서브세션");
    });
    it("보관한 채널", async () => {
      const { channelId, conversationId } = await channelWith([dev]);
      await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, channelId));
      expect((await refusal(message(conversationId))).message).toContain("보관한 채널");
    });
    it("읽기 전용 DM — 주인의 역할을 그 에이전트가 들이지 않는다", async () => {
      const shy = await agent("shy");
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia,
        agentId: shy,
      });
      const conversationId = await seedConversation(app.db, dm.id);
      expect((await refusal(message(conversationId, { agentId: "shy" }))).message).toContain("읽기 전용");
    });
    it.each([
      ["꺼 둔", "off", { enabled: false }],
      ["보관한", "gone", { archivedAt: new Date() }],
    ])("%s 에이전트", async (_label, handle, state) => {
      const id = await agent(handle);
      const { conversationId } = await channelWith([id]);
      await app.db.update(agents).set(state).where(eq(agents.id, id));
      expect((await refusal(message(conversationId, { agentId: handle }))).message).toContain(
        "꺼져 있거나 보관한 에이전트",
      );
    });
    it("다른 Gateway 의 에이전트와 등록하지 않은 에이전트 — 대화가 있든 없든 같은 글", async () => {
      const other = uuid();
      await insertGateway(app.db, app.workspaceId, { id: other, name: "둘째 Gateway" });
      const away = await agent("away", other);
      const { conversationId } = await channelWith([away]);
      const first = await refusal(message(conversationId, { agentId: "away" }));
      expect(first.code).toBe("NOT_FOUND");
      expect(await refusal(message(conversationId, { agentId: "nobody" }))).toEqual(first);
      expect(await refusal(message(uuid(), { agentId: "away" }))).toEqual(first);
    });
  });

  describe("표시를 믿지 않는다", () => {
    it("빼고 보내면 지금의 규칙 — 불린 적이 없는 대화에는 못 쓴다", async () => {
      const { conversationId } = await channelWith([dev]);
      for (const unprompted of [undefined, "late"] as const)
        expect((await refusal(message(conversationId, { unprompted }))).code).toBe("FORBIDDEN");
      await seedAgentSession(app.db, { conversationId, agentId: dev });
      await send(message(conversationId, { unprompted: "late" }));
      expect(await stored(conversationId)).toHaveLength(1);
    });
    it("붙이면 불린 적이 있어도 받는 곳의 범위를 넘지 못한다", async () => {
      const { conversationId } = await channelWith([dev]);
      await seedAgentSession(app.db, { conversationId, agentId: dev });
      await app.db
        .update(conversations)
        .set({ closedAt: new Date() })
        .where(eq(conversations.id, conversationId));
      await refusal(message(conversationId));
    });
    it("세션 키와 대화가 어긋나면 거절한다", async () => {
      const [a, b] = [await channelWith([dev]), await channelWith([dev])];
      await refusal(message(a.conversationId, { sessionKey: dodokSessionKey("dev", b.conversationId) }));
    });
    it("러너가 붙이면 보지 않는다", async () => {
      const { conversationId } = await channelWith([dev]);
      await expect(
        app.orchestrator.onCanonical(message(conversationId), "runner", uuid()),
      ).rejects.toMatchObject({ body: { code: "NOT_FOUND" } });
    });
  });

  describe("하루 한도", () => {
    const limit = (dailyProactiveLimit: number | null) =>
      patchOpsSettings(app.db, app.workspaceId, { dailyProactiveLimit });

    it("기본은 제한 없음이다. 켜면 그날 이미 보낸 글도 센다", async () => {
      const { conversationId } = await channelWith([dev]);
      for (let i = 0; i < 25; i++) await send(message(conversationId));
      await limit(25);
      expect((await refusal(message(conversationId))).message).toContain("25");
      await limit(26);
      await send(message(conversationId));
      await refusal(message(conversationId));
    });

    it("동시에 와도 한도를 넘겨 저장하지 않는다", async () => {
      const { conversationId } = await channelWith([dev]);
      await limit(3);
      const all = await Promise.allSettled(Array.from({ length: 10 }, () => send(message(conversationId))));
      expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(3);
      expect(await stored(conversationId)).toHaveLength(3);
    });

    it("에이전트와 대화마다 따로 세고, 늦은 답장은 세지도 막지도 않는다", async () => {
      const fin = (await app.db.select().from(agents).where(eq(agents.handle, "fin")))[0]!.id;
      const [a, b] = [await channelWith([dev, fin]), await channelWith([dev])];
      await seedAgentSession(app.db, { conversationId: a.conversationId, agentId: dev });
      await limit(1);
      await send(message(a.conversationId, { unprompted: "late" }));
      await send(message(a.conversationId));
      await refusal(message(a.conversationId));
      await send(message(a.conversationId, { unprompted: "late" }));
      await send(message(a.conversationId, { agentId: "fin" }));
      await send(message(b.conversationId));
    });

    it("이미 저장한 글을 다시 보내면 한도를 넘었어도 그 글의 id 를 준다", async () => {
      const { conversationId } = await channelWith([dev]);
      await limit(1);
      const msg = message(conversationId);
      const first = await send(msg);
      expect(await send(msg)).toEqual(first);
    });

    it("워크스페이스 시간대의 자정에 다시 센다", async () => {
      const { conversationId } = await channelWith([dev]);
      await patchOpsSettings(app.db, app.workspaceId, { dailyProactiveLimit: 1, timeZone: "Asia/Seoul" });
      const old = await send(message(conversationId));
      const at = (createdAt: Date) =>
        app.db.update(messages).set({ createdAt }).where(eq(messages.id, old.messageId));
      const midnight = startOfDay("Asia/Seoul", new Date()).getTime();
      await at(new Date(midnight));
      await refusal(message(conversationId));
      await at(new Date(midnight - 1));
      await send(message(conversationId));
    });
  });
});
