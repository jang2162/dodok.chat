import { one } from "../src/db/client";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type Conversation, type Message, messageLinkPath } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { attachments, channels, conversations, messageReactions, messages, runs } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { insertDelegation } from "../src/modules/delegations/store";
import { resetAutoTitleOf } from "../src/modules/conversations/service";
import { createConversation, getConversation } from "../src/modules/conversations/store";
import {
  createAgentMessage,
  createSystemMessage,
  createUserMessage,
  deleteMessage,
  getMessage,
  threadSummaryOf,
} from "../src/modules/messages/service";
import { setReaction } from "../src/modules/reactions/service";
import { unreadFor } from "../src/modules/reads/store";
import { linkedMessagesFor } from "../src/modules/runs/context";
import { insertSubsession } from "../src/modules/subsessions/store";
import { appendRunEvent, getRun, insertRun } from "../src/modules/runs/store";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { createDirectChannelForTest, createDmChannelForTest, seedConversation } from "./helpers/seed";

// 메시지 지우기(메시지 수정·삭제 스펙 결정 2·3·5.1·5.5) — DELETE /api/v1/messages/:id. 행은 흔적으로 남고 본문·첨부·반응은 비며, 권한은
// 대화 종류마다(channel: 작성자 + owner·admin / dm: 작성자 + 주인 / direct: 작성자만)

const ORIGIN = "http://app.test";

describe("DELETE /api/v1/messages/:id — 지우기", () => {
  let app: App;
  let owner: { authorization: string };
  let admin: { id: string; headers: { authorization: string } };
  let mia: { id: string; headers: { authorization: string } };
  let bob: { id: string; headers: { authorization: string } };
  let n = 0;
  const updated: Message[] = [];
  const convUpdated: Conversation[] = [];

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()] });
    ({ headers: owner } = await login(app));
    const as = async (handle: string, role: "admin" | "member") => {
      const u = await userWithRole(app, handle, role);
      return { id: u.id, headers: { authorization: `Bearer ${u.token}` } };
    };
    admin = await as("adm-del", "admin");
    mia = await as("mia-del", "member");
    bob = await as("bob-del", "member");
    app.bus.on("message.updated", ({ message }) => updated.push(message));
    app.bus.on("conversation.updated", ({ conversation }) => convUpdated.push(conversation));
  });
  afterAll(async () => {
    await app.close();
  });

  const newChannel = async () => {
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: `del-${++n}`,
    });
    return { channel, conversationId: await seedConversation(app.db, channel.id) };
  };
  const newAgent = async () =>
    createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: `dl${++n}`,
      handle: `dl${n}`,
      name: `dl${n}`,
    });
  const post = async (
    conversationId: string,
    authorId: string,
    bodyMd: string,
    extra: { threadRootId?: string; attachments?: string[] } = {},
  ) =>
    createUserMessage(app.db, app.bus, {
      conversationId,
      authorId,
      bodyMd,
      clientMsgId: `del-${++n}`,
      ...extra,
    });
  const answer = async (conversationId: string, agentId: string, bodyMd = "에이전트 답") =>
    createAgentMessage(app.db, app.bus, { conversationId, agentId, bodyMd, externalId: `ext-${++n}` });
  const del = (id: string, headers: { authorization: string }) =>
    app.fastify.inject({ method: "DELETE", url: `/api/v1/messages/${id}`, headers });
  const row = async (id: string) => one(app.db.select().from(messages).where(eq(messages.id, id)));
  const upload = async (channelId: string, uploaderId: string, name: string) => {
    const id = uuid();
    await app.db.insert(attachments).values({
      id,
      channelId,
      uploaderType: "user",
      uploaderId,
      kind: "image",
      name,
      mime: "image/png",
      size: 10,
      width: 4,
      height: 3,
      sha256: "0".repeat(64),
      messageId: null,
      createdAt: new Date(),
    });
    return id;
  };

  describe("권한", () => {
    it("일반 채널 — 작성자·owner·admin 은 200, 남인 member 는 FORBIDDEN", async () => {
      const { conversationId } = await newChannel();
      const byAuthor = await post(conversationId, mia.id, "작성자가 지움");
      expect((await del(byAuthor.id, mia.headers)).statusCode).toBe(200);
      const byOwner = await post(conversationId, mia.id, "owner 가 지움");
      expect((await del(byOwner.id, owner)).statusCode).toBe(200);
      const byAdmin = await post(conversationId, mia.id, "admin 이 지움");
      expect((await del(byAdmin.id, admin.headers)).statusCode).toBe(200);
      const byOther = await post(conversationId, mia.id, "남이 지움");
      const res = await del(byOther.id, bob.headers);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
      expect((await row(byOther.id))?.deletedAt).toBeNull();
      expect((await row(byOther.id))?.bodyMd).toBe("남이 지움");
    });

    it("일반 채널 — admin 은 에이전트 글을 지우고 member 는 못 지운다", async () => {
      const { channel, conversationId } = await newChannel();
      const agent = await newAgent();
      await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
      const a = await answer(conversationId, agent.id);
      expect((await del(a.id, mia.headers)).statusCode).toBe(403);
      const res = await del(a.id, admin.headers);
      expect(res.statusCode, res.body).toBe(200);
      expect((await row(a.id))?.deletedBy).toBe(admin.id);
    });

    it("에이전트 DM — 주인이 에이전트 글을 지운다, 남은 읽지 못해 404", async () => {
      // 주인은 admin — 에이전트 dmAccess 기본값(admins)이라 member 주인의 DM 은 읽기 전용(DM_READ_ONLY)이다
      const agent = await newAgent();
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: admin.id,
        agentId: agent.id,
      });
      const conversationId = await seedConversation(app.db, dm.id, { createdBy: admin.id });
      const a = await answer(conversationId, agent.id);
      expect((await del(a.id, owner)).statusCode).toBe(404);
      const res = await del(a.id, admin.headers);
      expect(res.statusCode, res.body).toBe(200);
      expect((await row(a.id))?.deletedAt).toBeInstanceOf(Date);
    });

    it("읽기 전용 DM 은 주인도 DM_READ_ONLY — 보내기와 같은 거절", async () => {
      const agent = await newAgent();
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId: agent.id,
      });
      const conversationId = await seedConversation(app.db, dm.id, { createdBy: mia.id });
      const a = await answer(conversationId, agent.id);
      const res = await del(a.id, mia.headers);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: "DM_READ_ONLY" });
      expect((await row(a.id))?.deletedAt).toBeNull();
    });

    it("admin·owner·작성자도 보관 채널은 CHANNEL_ARCHIVED, 닫힌 세션은 CONVERSATION_CLOSED — 행은 그대로", async () => {
      const a = await newChannel();
      const inArchived = await post(a.conversationId, mia.id, "보관 전");
      await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, a.channel.id));
      for (const headers of [admin.headers, owner, mia.headers]) {
        const res = await del(inArchived.id, headers);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ code: "CHANNEL_ARCHIVED" });
      }
      expect((await row(inArchived.id))?.deletedAt).toBeNull();
      expect((await row(inArchived.id))?.bodyMd).toBe("보관 전");

      const b = await newChannel();
      const inClosed = await post(b.conversationId, mia.id, "닫기 전");
      await app.db
        .update(conversations)
        .set({ closedAt: new Date() })
        .where(eq(conversations.id, b.conversationId));
      for (const headers of [admin.headers, owner, mia.headers]) {
        const res = await del(inClosed.id, headers);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ code: "CONVERSATION_CLOSED" });
      }
      expect((await row(inClosed.id))?.deletedAt).toBeNull();
    });

    it("사람 간 DM(direct) — 작성자만, 참여한 owner 여도 남의 글은 FORBIDDEN", async () => {
      const direct = await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: app.ownerUserId,
        userIds: [mia.id],
      });
      const conversationId = await seedConversation(app.db, direct.id, { createdBy: app.ownerUserId });
      const m = await post(conversationId, mia.id, "mia 의 direct 글");
      const res = await del(m.id, owner);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
      expect((await row(m.id))?.bodyMd).toBe("mia 의 direct 글");
      expect((await del(m.id, mia.headers)).statusCode).toBe(200);
    });

    it("카드·시스템 글·위임 글은 VALIDATION", async () => {
      const { channel, conversationId } = await newChannel();
      const agent = await newAgent();
      await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
      const card = await createAgentMessage(app.db, app.bus, {
        conversationId,
        agentId: agent.id,
        bodyMd: "고르세요",
        externalId: `ext-${++n}`,
        components: { blocks: [{ type: "actions", items: [{ type: "button", id: "ok", label: "확인" }] }] },
      });
      const run = await insertRun(app.db, {
        channelId: channel.id,
        conversationId,
        agentId: agent.id,
        triggerKind: "mention",
        rootMessageId: uuid(),
        relayDepth: 0,
        sessionKey: `k:${++n}`,
        createdAt: new Date(),
      });
      const delegation = await createAgentMessage(app.db, app.bus, {
        conversationId,
        agentId: agent.id,
        runId: run.id,
        bodyMd: "맡김",
        externalId: `ext-${++n}`,
      });
      await insertDelegation(
        app.db,
        {
          id: delegation.id,
          channelId: channel.id,
          conversationId,
          threadRootId: null,
          delegatorAgentId: agent.id,
          delegatorRunId: run.id,
          deadlineAt: null,
          createdAt: new Date(),
        },
        [{ position: 0, agentId: agent.id, runId: null, blockedReason: "agent_unavailable" }],
      );
      const system = await createSystemMessage(app.db, app.bus, {
        conversationId,
        kind: "info",
        bodyMd: "알림",
      });
      const targets = [card.id, delegation.id, system.id];
      for (const id of targets) {
        const res = await del(id, owner);
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json()).toMatchObject({ code: "VALIDATION" });
        expect((await row(id))?.deletedAt).toBeNull();
      }
    });
  });

  it("서브세션을 연 글(앵커)은 위임 행이 없어도 VALIDATION", async () => {
    const { channel, conversationId } = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const anchorMsg = await answer(conversationId, agent.id, "맡길게요");
    await insertSubsession(app.db, {
      id: uuid(),
      channelId: channel.id,
      parentConversationId: conversationId,
      originMessageId: anchorMsg.id,
      depth: 1,
      brief: "조사",
      title: "조사",
      createdBy: { type: "agent", id: agent.id },
      agents: [],
      createdAt: new Date(),
    });
    const res = await del(anchorMsg.id, owner);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ code: "VALIDATION" });
    expect((await row(anchorMsg.id))?.deletedAt).toBeNull();
  });

  describe("자동 제목", () => {
    const autoConversation = async (channelId: string) =>
      (
        await createConversation(app.db, {
          channelId,
          title: "비밀 첫 글 앞부분",
          titleSource: "auto",
          createdBy: { type: "user", id: mia.id },
          createdAt: new Date(),
        })
      ).id;

    it("자동 제목의 출처(세션 첫 글)를 지우면 제목이 「새 세션」으로 되돌아가고 conversation.updated", async () => {
      const { channel } = await newChannel();
      const conversationId = await autoConversation(channel.id);
      const first = await post(conversationId, mia.id, "비밀 첫 글 앞부분 그리고 더");
      await post(conversationId, mia.id, "둘째 글");
      convUpdated.length = 0;
      expect((await del(first.id, mia.headers)).statusCode).toBe(200);
      expect(await getConversation(app.db, conversationId)).toMatchObject({
        title: "새 세션",
        titleSource: "auto",
      });
      expect(convUpdated.map((c) => [c.id, c.title])).toEqual([[conversationId, "새 세션"]]);
    });

    it("첫 글이 아닌 글·사람이 지은 제목·서브세션은 그대로", async () => {
      const { channel } = await newChannel();
      const auto = await autoConversation(channel.id);
      await post(auto, mia.id, "비밀 첫 글 앞부분");
      const second = await post(auto, mia.id, "둘째 글");
      const userTitled = await seedConversation(app.db, channel.id, { title: "사람이 지은 제목" });
      const userFirst = await post(userTitled, mia.id, "사람 제목 세션의 첫 글");
      convUpdated.length = 0;
      expect((await del(second.id, mia.headers)).statusCode).toBe(200);
      expect((await del(userFirst.id, mia.headers)).statusCode).toBe(200);
      expect((await getConversation(app.db, auto))?.title).toBe("비밀 첫 글 앞부분");
      expect((await getConversation(app.db, userTitled))?.title).toBe("사람이 지은 제목");
      expect(convUpdated).toEqual([]);

      const sub = await insertSubsession(app.db, {
        id: uuid(),
        channelId: channel.id,
        parentConversationId: auto,
        originMessageId: uuid(),
        depth: 1,
        brief: "조사",
        title: "브리프 제목",
        createdBy: { type: "user", id: mia.id },
        agents: [],
        createdAt: new Date(),
      });
      const subFirst = await post(sub.id, mia.id, "서브세션 첫 글");
      expect(await resetAutoTitleOf(app.db, subFirst)).toBeUndefined();
      expect((await getConversation(app.db, sub.id))?.title).toBe("브리프 제목");
    });
  });

  it("줄 선 런 하나를 닫다 실패해도 나머지를 닫고 지우기는 성공한다(실패는 로그)", async () => {
    const { channel, conversationId } = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const m = await post(conversationId, mia.id, "둘 다 해 줘");
    const queuedRun = async () =>
      (
        await insertRun(app.db, {
          channelId: channel.id,
          conversationId,
          agentId: agent.id,
          triggerKind: "mention",
          triggerMessageId: m.id,
          rootMessageId: m.id,
          relayDepth: 0,
          sessionKey: `k:${++n}`,
          createdAt: new Date(),
        })
      ).id;
    const ids = [await queuedRun(), await queuedRun()];
    const tried: string[] = [];
    const errors: object[] = [];
    const deleted = await deleteMessage(
      app.db,
      app.bus,
      {
        abortRun: async (runId) => {
          tried.push(runId);
          if (tried.length === 1) throw new Error("abort 실패");
        },
        logger: { error: (obj) => errors.push(obj) },
        resetAutoTitle: async () => undefined,
      },
      { messageId: m.id, userId: mia.id },
    );
    expect(deleted.deletedAt).toEqual(expect.any(String));
    expect(tried.sort()).toEqual([...ids].sort());
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ runId: tried[0] });
  });

  it("지운 뒤 — 흔적 행, 첨부·반응 행 없음, message.updated 한 번, 목록·단건·검색·파일함에 옛 본문·첨부가 없다", async () => {
    const { channel, conversationId } = await newChannel();
    const fileId = await upload(channel.id, mia.id, "비밀사진.png");
    const m = await post(conversationId, mia.id, "지울비밀 낱말", { attachments: [fileId] });
    await setReaction(
      app.db,
      app.bus,
      app.workspaceId,
      bob.id,
      { messageId: m.id, emoji: "👍", on: true },
      new Date(),
    );
    updated.length = 0;

    const res = await del(m.id, mia.headers);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { message: Message };
    expect(body.message).toMatchObject({ id: m.id, bodyMd: "", attachments: [], reactions: [] });
    expect(body.message.deletedAt).toEqual(expect.any(String));

    const r = await row(m.id);
    expect(r?.deletedAt).toBeInstanceOf(Date);
    expect(r?.deletedBy).toBe(mia.id);
    expect(r?.bodyMd).toBe("");
    expect(r?.attachments).toEqual([]);
    expect(r?.mentions).toEqual({ users: [], agents: [] });
    expect(await app.db.select().from(attachments).where(eq(attachments.id, fileId))).toEqual([]);
    expect(await app.db.select().from(messageReactions).where(eq(messageReactions.messageId, m.id))).toEqual(
      [],
    );
    expect(updated.filter((u) => u.id === m.id)).toHaveLength(1);
    expect(updated[0]).toMatchObject({ bodyMd: "", attachments: [] });

    const json = async (url: string) =>
      (await app.fastify.inject({ method: "GET", url, headers: mia.headers })).body;
    for (const url of [
      `/api/v1/conversations/${conversationId}/messages`,
      `/api/v1/messages/${m.id}`,
      `/api/v1/search?q=${encodeURIComponent("지울비밀")}`,
      `/api/v1/attachments?channelId=${channel.id}`,
      `/api/v1/attachments`,
    ]) {
      const text = await json(url);
      expect(text, url).not.toContain("지울비밀");
      expect(text, url).not.toContain("비밀사진");
      expect(text, url).not.toContain(fileId);
    }
    const list = JSON.parse(await json(`/api/v1/conversations/${conversationId}/messages`)) as {
      messages: Message[];
    };
    expect(list.messages.find((x) => x.id === m.id)).toMatchObject({
      bodyMd: "",
      deletedAt: expect.any(String),
    });
  });

  it("지운 글에 다시 DELETE·PATCH 하면 CONFLICT — 행은 그대로", async () => {
    const { conversationId } = await newChannel();
    const m = await post(conversationId, mia.id, "한 번만");
    expect((await del(m.id, mia.headers)).statusCode).toBe(200);
    const before = await row(m.id);
    const again = await del(m.id, mia.headers);
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json()).toMatchObject({ code: "CONFLICT" });
    const edit = await app.fastify.inject({
      method: "PATCH",
      url: `/api/v1/messages/${m.id}`,
      headers: mia.headers,
      payload: { bodyMd: "되살리기" },
    });
    expect(edit.statusCode, edit.body).toBe(409);
    expect(edit.json()).toMatchObject({ code: "CONFLICT" });
    expect(await row(m.id)).toEqual(before);
  });

  it("스레드 — 루트를 지워도 답글은 남고 수는 그대로, 답글을 지우면 수가 준다", async () => {
    const { conversationId } = await newChannel();
    const root = await post(conversationId, mia.id, "루트");
    const r1 = await post(conversationId, mia.id, "답 하나", { threadRootId: root.id });
    const r2 = await post(conversationId, bob.id, "답 둘", { threadRootId: root.id });
    expect((await del(root.id, mia.headers)).statusCode).toBe(200);
    expect((await row(r1.id))?.bodyMd).toBe("답 하나");
    expect((await row(r2.id))?.bodyMd).toBe("답 둘");
    expect((await threadSummaryOf(app.db, root.id))?.count).toBe(2);
    const thread = await app.fastify.inject({
      method: "GET",
      url: `/api/v1/conversations/${conversationId}/threads/${root.id}/messages`,
      headers: mia.headers,
    });
    expect(thread.statusCode).toBe(200);
    expect(thread.json()).toMatchObject({ root: { id: root.id, bodyMd: "", deletedAt: expect.any(String) } });

    updated.length = 0;
    expect((await del(r2.id, bob.headers)).statusCode).toBe(200);
    expect((await threadSummaryOf(app.db, root.id))?.count).toBe(1);
    // 루트의 새 요약도 알린다
    expect(updated.find((u) => u.id === root.id)?.threadSummary?.count).toBe(1);
  });

  it("읽지 않음 — 안 읽은 글이 지워지면 배지 수가 줄고, 다 지워지면 굵게도 풀린다", async () => {
    const { conversationId } = await newChannel();
    const a = await post(conversationId, mia.id, `<@u:${bob.id}> 하나`);
    const b = await post(conversationId, mia.id, `<@u:${bob.id}> 둘`);
    const count = async () =>
      (await unreadFor(app.db, app.workspaceId, bob.id)).find((u) => u.conversationId === conversationId);
    expect(await count()).toMatchObject({ unread: true, mentions: 2 });
    expect((await del(a.id, mia.headers)).statusCode).toBe(200);
    expect(await count()).toMatchObject({ unread: true, mentions: 1 });
    // 안 읽은 글이 모두 지워지면 굵게도 풀린다
    expect((await del(b.id, mia.headers)).statusCode).toBe(200);
    expect(await count()).toMatchObject({ unread: false, mentions: 0 });
  });

  it("트리거 글을 지우면 줄 선 런은 aborted, 도는 런은 그대로", async () => {
    const { channel, conversationId } = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const m = await post(conversationId, mia.id, "해 줘");
    const run = async (triggerMessageId: string | undefined) =>
      insertRun(app.db, {
        channelId: channel.id,
        conversationId,
        agentId: agent.id,
        triggerKind: "mention",
        ...(triggerMessageId ? { triggerMessageId } : {}),
        rootMessageId: m.id,
        relayDepth: 0,
        sessionKey: `k:${++n}`,
        createdAt: new Date(),
      });
    const queued = await run(m.id);
    const running = await run(m.id);
    await app.db.update(runs).set({ status: "streaming" }).where(eq(runs.id, running.id));
    const other = await post(conversationId, mia.id, "다른 글");
    const untouched = await run(other.id);

    expect((await del(m.id, mia.headers)).statusCode).toBe(200);
    expect((await getRun(app.db, queued.id))?.status).toBe("aborted");
    expect((await getRun(app.db, running.id))?.status).toBe("streaming");
    expect((await getRun(app.db, untouched.id))?.status).toBe("queued");
  });

  it("지운 에이전트 답의 런 이벤트 — REST·wire 재생 모두 텍스트·추론 본문을 싣지 않는다(같은 런의 다른 글이 남아도)", async () => {
    const { channel, conversationId } = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    await addMember(app.db, channel.id, { memberType: "user", memberId: bob.id }, app.logger);
    const trigger = await post(conversationId, mia.id, "알려 줘");
    const r = await insertRun(app.db, {
      channelId: channel.id,
      conversationId,
      agentId: agent.id,
      triggerKind: "mention",
      triggerMessageId: trigger.id,
      rootMessageId: trigger.id,
      relayDepth: 0,
      sessionKey: `k:${++n}`,
      createdAt: new Date(),
    });
    const at = new Date();
    const lane = r.id; // OpenClaw 는 런 하나가 한 줄(messageId = runId)로 여러 글을 낸다 — 줄과 글이 1:1 이 아니다
    await appendRunEvent(
      app.db,
      r.id,
      { runId: r.id, type: "REASONING_MESSAGE_START", messageId: "think" },
      at,
    );
    await appendRunEvent(
      app.db,
      r.id,
      { runId: r.id, type: "REASONING_MESSAGE_CONTENT", messageId: "think", delta: "비밀추론" },
      at,
    );
    await appendRunEvent(
      app.db,
      r.id,
      { runId: r.id, type: "REASONING_MESSAGE_END", messageId: "think" },
      at,
    );
    await appendRunEvent(
      app.db,
      r.id,
      { runId: r.id, type: "TEXT_MESSAGE_START", messageId: lane, role: "assistant" },
      at,
    );
    await appendRunEvent(
      app.db,
      r.id,
      { runId: r.id, type: "TEXT_MESSAGE_CONTENT", messageId: lane, delta: "비밀스트림본문" },
      at,
    );
    await appendRunEvent(
      app.db,
      r.id,
      { runId: r.id, type: "TEXT_MESSAGE_REPLACE", messageId: lane, text: "비밀스트림본문 전체" },
      at,
    );
    await appendRunEvent(app.db, r.id, { runId: r.id, type: "TEXT_MESSAGE_END", messageId: lane }, at);
    const secret = await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId: agent.id,
      runId: r.id,
      bodyMd: "비밀스트림본문 전체",
      externalId: `ext-${++n}`,
    });
    await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId: agent.id,
      runId: r.id,
      bodyMd: "남는 둘째 글",
      externalId: `ext-${++n}`,
    });
    const rest = () =>
      app.fastify.inject({
        method: "GET",
        url: `/api/v1/runs/${r.id}/events?afterSeq=0`,
        headers: bob.headers,
      });
    expect((await rest()).body).toContain("비밀스트림본문");

    const res = await del(secret.id, owner);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().message.runId).toBe(r.id);

    const after = await rest();
    expect(after.statusCode, after.body).toBe(200);
    expect(after.body).not.toContain("비밀스트림본문");
    expect(after.body).not.toContain("비밀추론");
    const types = (after.json().events as { type: string }[]).map((e) => e.type);
    // 줄의 시작·끝은 남아 활동 패널이 행 모양을 잃지 않는다 — 본문 조각만 빠지고 통째 갈아 끼우기는 빈 글이 된다
    expect(types).toEqual([
      "REASONING_MESSAGE_START",
      "REASONING_MESSAGE_END",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_REPLACE",
      "TEXT_MESSAGE_END",
    ]);
    const wire = await app.db.section(async () => app.services.runs.replay(r.id, 0, bob.id));
    expect(JSON.stringify(wire.events)).not.toContain("비밀스트림본문");
    expect(JSON.stringify(wire.events)).not.toContain("비밀추론");
  });

  it("링크한 답글의 루트가 지워졌으면 linkedMessages 의 root 는 「(삭제된 메시지)」", async () => {
    const { channel, conversationId } = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const root = await post(conversationId, mia.id, "지울 루트 본문");
    const replyMsg = await post(conversationId, mia.id, "남은 답글", { threadRootId: root.id });
    expect((await del(root.id, mia.headers)).statusCode).toBe(200);
    const link = `${ORIGIN}${messageLinkPath({ channelId: channel.id, conversationId, messageId: replyMsg.id })}`;
    const trigger = await post(conversationId, mia.id, `이거 봐 ${link}`);
    const r = await insertRun(app.db, {
      channelId: channel.id,
      conversationId,
      agentId: agent.id,
      triggerKind: "mention",
      triggerMessageId: trigger.id,
      rootMessageId: trigger.id,
      relayDepth: 0,
      sessionKey: `k:${++n}`,
      requestedBy: mia.id,
      createdAt: new Date(),
    });
    const [linked] = await linkedMessagesFor(app.db, { run: r, text: trigger.bodyMd, origin: ORIGIN });
    expect(linked?.messageId).toBe(replyMsg.id);
    expect(linked?.root?.text).toBe("(삭제된 메시지)");
  });

  it("링크한 글이 지워지면 에이전트의 linkedMessages 에서 빠진다", async () => {
    const { channel, conversationId } = await newChannel();
    const agent = await newAgent();
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const target = await post(conversationId, mia.id, "링크될 글");
    const link = `${ORIGIN}${messageLinkPath({ channelId: channel.id, conversationId, messageId: target.id })}`;
    const trigger = await post(conversationId, mia.id, `이거 봐 ${link}`);
    const r = await insertRun(app.db, {
      channelId: channel.id,
      conversationId,
      agentId: agent.id,
      triggerKind: "mention",
      triggerMessageId: trigger.id,
      rootMessageId: trigger.id,
      relayDepth: 0,
      sessionKey: `k:${++n}`,
      requestedBy: mia.id,
      createdAt: new Date(),
    });
    const linked = async () =>
      (await linkedMessagesFor(app.db, { run: r, text: trigger.bodyMd, origin: ORIGIN })).map(
        (x) => x.messageId,
      );
    expect(await linked()).toEqual([target.id]);
    expect((await del(target.id, mia.headers)).statusCode).toBe(200);
    expect(await linked()).toEqual([]);
    expect((await getMessage(app.db, target.id))?.deletedAt).toEqual(expect.any(String));
  });
});
