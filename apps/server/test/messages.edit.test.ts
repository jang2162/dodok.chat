import { one } from "../src/db/client";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import type { Message } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { attachments, channels, conversations, messages, runs } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { createAgentMessage, createSystemMessage, createUserMessage } from "../src/modules/messages/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { seedConversation } from "./helpers/seed";

// 메시지 고치기(메시지 수정·삭제 스펙 5.1~5.3) — PATCH /api/v1/messages/:id. 작성자 본인(사람 글)만, 카드·시스템·에이전트 글은 VALIDATION,
// 보관·닫힘은 보내기와 같은 거절, 고치기는 런·알림을 만들지 않는다

describe("PATCH /api/v1/messages/:id — 고치기", () => {
  let app: App;
  let owner: { authorization: string };
  let mia: { id: string; headers: { authorization: string } };
  let n = 0;
  const updated: Message[] = [];
  const created: Message[] = [];

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()] });
    ({ headers: owner } = await login(app));
    const user = await userWithRole(app, "mia-edit", "member");
    mia = { id: user.id, headers: { authorization: `Bearer ${user.token}` } };
    app.bus.on("message.updated", ({ message }) => updated.push(message));
    app.bus.on("message.created", ({ message }) => created.push(message));
  });
  afterAll(async () => {
    await app.close();
  });

  const newChannel = async () => {
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: `edit-${++n}`,
    });
    return { channel, conversationId: await seedConversation(app.db, channel.id) };
  };
  const post = async (
    conversationId: string,
    authorId: string,
    bodyMd: string,
    attachmentIds: string[] = [],
  ) =>
    createUserMessage(app.db, app.bus, {
      conversationId,
      authorId,
      bodyMd,
      clientMsgId: `edit-${++n}`,
      attachments: attachmentIds,
    });
  const patch = (id: string, bodyMd: unknown, headers = mia.headers) =>
    app.fastify.inject({ method: "PATCH", url: `/api/v1/messages/${id}`, headers, payload: { bodyMd } });
  const row = async (id: string) => one(app.db.select().from(messages).where(eq(messages.id, id)));
  const newAgent = async () =>
    createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: `ed${++n}`,
      handle: `ed${n}`,
      name: `ed${n}`,
    });

  it("작성자가 고치면 본문·editedAt 이 바뀌고 message.updated 가 한 번", async () => {
    const { conversationId } = await newChannel();
    const m = await post(conversationId, mia.id, "처음 글");
    updated.length = 0;
    const res = await patch(m.id, "고친 글");
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { message: Message };
    expect(body.message).toMatchObject({ id: m.id, bodyMd: "고친 글" });
    expect(body.message.editedAt).toEqual(expect.any(String));
    expect((await row(m.id))?.bodyMd).toBe("고친 글");
    expect((await row(m.id))?.editedAt).toBeInstanceOf(Date);
    expect(updated.filter((u) => u.id === m.id)).toHaveLength(1);
    expect(updated[0]).toMatchObject({ id: m.id, bodyMd: "고친 글" });
  });

  it("남이 REST 로 직접 고치면 FORBIDDEN — owner 여도, 행은 그대로", async () => {
    const { conversationId } = await newChannel();
    const m = await post(conversationId, mia.id, "mia 의 글");
    const other = await userWithRole(app, `bob-edit-${++n}`, "member");
    for (const headers of [owner, { authorization: `Bearer ${other.token}` }]) {
      const res = await patch(m.id, "남이 고침", headers);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
    }
    expect((await row(m.id))?.bodyMd).toBe("mia 의 글");
    expect((await row(m.id))?.editedAt).toBeNull();
  });

  it("에이전트 글·시스템 글·카드는 VALIDATION", async () => {
    const { channel, conversationId } = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const answer = await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId: agent.id,
      bodyMd: "답",
      externalId: `ext-${++n}`,
    });
    const system = await createSystemMessage(app.db, app.bus, {
      conversationId,
      kind: "info",
      bodyMd: "알림",
    });
    const card = await createSystemMessage(app.db, app.bus, {
      conversationId,
      kind: "info",
      bodyMd: "카드",
      components: {
        blocks: [{ type: "actions", items: [{ type: "button", id: "ok", label: "확인" }] }],
      },
    });
    for (const id of [answer.id, system.id, card.id]) {
      const res = await patch(id, "고침", owner);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ code: "VALIDATION" });
    }
    // 사람이 쓴 글에 카드가 붙는 길은 없다 — 행에 components 를 직접 넣어 카드 판정이 작성자 판정보다 먼저인 것을 본다
    const mine = await post(conversationId, mia.id, "내 글");
    await app.db
      .update(messages)
      .set({ components: card.components ?? null, componentState: card.componentState ?? null })
      .where(eq(messages.id, mine.id));
    const res = await patch(mine.id, "고침");
    expect(res.statusCode, res.body).toBe(400);
    expect((await row(mine.id))?.bodyMd).toBe("내 글");
  });

  it("보관한 채널은 CHANNEL_ARCHIVED, 닫힌 세션은 CONVERSATION_CLOSED", async () => {
    const a = await newChannel();
    const inArchived = await post(a.conversationId, mia.id, "보관 전");
    await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, a.channel.id));
    const archived = await patch(inArchived.id, "보관 뒤 고침");
    expect(archived.statusCode, archived.body).toBe(409);
    expect(archived.json()).toMatchObject({ code: "CHANNEL_ARCHIVED" });
    expect((await row(inArchived.id))?.bodyMd).toBe("보관 전");

    const b = await newChannel();
    const inClosed = await post(b.conversationId, mia.id, "닫기 전");
    await app.db
      .update(conversations)
      .set({ closedAt: new Date() })
      .where(eq(conversations.id, b.conversationId));
    const closed = await patch(inClosed.id, "닫은 뒤 고침");
    expect(closed.statusCode, closed.body).toBe(409);
    expect(closed.json()).toMatchObject({ code: "CONVERSATION_CLOSED" });
  });

  it("새 @멘션을 넣어 고쳐도 런·새 글이 생기지 않고, 멘션은 새 본문으로 다시 센다", async () => {
    const { channel, conversationId } = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const m = await post(conversationId, mia.id, "그냥 글");
    expect(m.mentions.agents).toEqual([]);
    created.length = 0;
    const res = await patch(m.id, `@${agent.handle} 이것 좀`);
    expect(res.statusCode, res.body).toBe(200);
    expect((await row(m.id))?.mentions.agents).toEqual([agent.id]);
    expect((await row(m.id))?.bodyMd).toContain(`<@a:${agent.id}>`);
    await new Promise((r) => setTimeout(r, 50));
    expect(await app.db.select().from(runs).where(eq(runs.channelId, channel.id))).toEqual([]);
    expect(created).toEqual([]);
  });

  it("검색은 고친 본문으로 찾고 옛 본문으로는 못 찾는다", async () => {
    const { conversationId } = await newChannel();
    const m = await post(conversationId, mia.id, "옛낱말 바나나칩");
    const search = async (q: string) =>
      (
        (
          await app.fastify.inject({
            method: "GET",
            url: `/api/v1/search?q=${encodeURIComponent(q)}&conversationId=${conversationId}`,
            headers: mia.headers,
          })
        ).json() as { hits: Array<{ messageId: string }> }
      ).hits.map((h) => h.messageId);
    expect(await search("바나나칩")).toEqual([m.id]);
    expect((await patch(m.id, "새낱말 딸기잼")).statusCode).toBe(200);
    expect(await search("딸기잼")).toEqual([m.id]);
    expect(await search("바나나칩")).toEqual([]);
  });

  it("공백뿐인 본문 — 첨부가 없으면 VALIDATION, 있으면 200", async () => {
    const { channel, conversationId } = await newChannel();
    const plain = await post(conversationId, mia.id, "글만");
    const res = await patch(plain.id, "   \n ");
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ code: "VALIDATION" });
    expect((await row(plain.id))?.bodyMd).toBe("글만");

    const attachmentId = uuid();
    await app.db.insert(attachments).values({
      id: attachmentId,
      channelId: channel.id,
      uploaderType: "user",
      uploaderId: mia.id,
      kind: "image",
      name: "a.png",
      mime: "image/png",
      size: 10,
      width: 4,
      height: 3,
      sha256: "0".repeat(64),
      messageId: null,
      createdAt: new Date(),
    });
    const withFile = await post(conversationId, mia.id, "사진", [attachmentId]);
    const ok = await patch(withFile.id, "  ");
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await row(withFile.id))?.bodyMd).toBe("  ");
    expect((await row(withFile.id))?.attachments).toHaveLength(1);
  });

  it("못 읽는 대화의 글·없는 글은 NOT_FOUND, 본문이 너무 길면 VALIDATION", async () => {
    expect((await patch(uuid(), "x")).statusCode).toBe(404);
    const { conversationId } = await newChannel();
    const m = await post(conversationId, mia.id, "글");
    const res = await patch(m.id, "a".repeat(100_001));
    expect(res.statusCode).toBe(400);
  });
});
