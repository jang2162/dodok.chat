import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type Message, messageLinkPath } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { attachments, messageReactions, messages, runs } from "../src/db/schema.sqlite";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { insertDelegation } from "../src/modules/delegations/store";
import {
  createAgentMessage,
  createSystemMessage,
  createUserMessage,
  getMessage,
  threadSummaryOf,
} from "../src/modules/messages/service";
import { setReaction } from "../src/modules/reactions/service";
import { unreadFor } from "../src/modules/reads/store";
import { linkedMessagesFor } from "../src/modules/runs/context";
import { getRun, insertRun } from "../src/modules/runs/store";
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
  });
  afterAll(async () => {
    await app.close();
  });

  const newChannel = () => {
    const channel = createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: `del-${++n}`,
    });
    return { channel, conversationId: seedConversation(app.db, channel.id) };
  };
  const newAgent = () =>
    createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: `dl${++n}`,
      handle: `dl${n}`,
      name: `dl${n}`,
    });
  const post = (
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
  const answer = (conversationId: string, agentId: string, bodyMd = "에이전트 답") =>
    createAgentMessage(app.db, app.bus, { conversationId, agentId, bodyMd, externalId: `ext-${++n}` });
  const del = (id: string, headers: { authorization: string }) =>
    app.fastify.inject({ method: "DELETE", url: `/api/v1/messages/${id}`, headers });
  const row = (id: string) => app.db.select().from(messages).where(eq(messages.id, id)).get();
  const upload = (channelId: string, uploaderId: string, name: string) => {
    const id = uuid();
    app.db
      .insert(attachments)
      .values({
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
      })
      .run();
    return id;
  };

  describe("권한", () => {
    it("일반 채널 — 작성자·owner·admin 은 200, 남인 member 는 FORBIDDEN", async () => {
      const { conversationId } = newChannel();
      const byAuthor = post(conversationId, mia.id, "작성자가 지움");
      expect((await del(byAuthor.id, mia.headers)).statusCode).toBe(200);
      const byOwner = post(conversationId, mia.id, "owner 가 지움");
      expect((await del(byOwner.id, owner)).statusCode).toBe(200);
      const byAdmin = post(conversationId, mia.id, "admin 이 지움");
      expect((await del(byAdmin.id, admin.headers)).statusCode).toBe(200);
      const byOther = post(conversationId, mia.id, "남이 지움");
      const res = await del(byOther.id, bob.headers);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
      expect(row(byOther.id)?.deletedAt).toBeNull();
      expect(row(byOther.id)?.bodyMd).toBe("남이 지움");
    });

    it("일반 채널 — admin 은 에이전트 글을 지우고 member 는 못 지운다", async () => {
      const { channel, conversationId } = newChannel();
      const agent = newAgent();
      addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
      const a = answer(conversationId, agent.id);
      expect((await del(a.id, mia.headers)).statusCode).toBe(403);
      const res = await del(a.id, admin.headers);
      expect(res.statusCode, res.body).toBe(200);
      expect(row(a.id)?.deletedBy).toBe(admin.id);
    });

    it("에이전트 DM — 주인이 에이전트 글을 지운다, 남은 읽지 못해 404", async () => {
      // 주인은 admin — 에이전트 dmAccess 기본값(admins)이라 member 주인의 DM 은 읽기 전용(DM_READ_ONLY)이다
      const agent = newAgent();
      const dm = createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: admin.id,
        agentId: agent.id,
      });
      const conversationId = seedConversation(app.db, dm.id, { createdBy: admin.id });
      const a = answer(conversationId, agent.id);
      expect((await del(a.id, owner)).statusCode).toBe(404);
      const res = await del(a.id, admin.headers);
      expect(res.statusCode, res.body).toBe(200);
      expect(row(a.id)?.deletedAt).toBeInstanceOf(Date);
    });

    it("읽기 전용 DM 은 주인도 DM_READ_ONLY — 보내기와 같은 거절", async () => {
      const agent = newAgent();
      const dm = createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId: agent.id,
      });
      const conversationId = seedConversation(app.db, dm.id, { createdBy: mia.id });
      const a = answer(conversationId, agent.id);
      const res = await del(a.id, mia.headers);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: "DM_READ_ONLY" });
      expect(row(a.id)?.deletedAt).toBeNull();
    });

    it("사람 간 DM(direct) — 작성자만, 참여한 owner 여도 남의 글은 FORBIDDEN", async () => {
      const direct = createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: app.ownerUserId,
        userIds: [mia.id],
      });
      const conversationId = seedConversation(app.db, direct.id, { createdBy: app.ownerUserId });
      const m = post(conversationId, mia.id, "mia 의 direct 글");
      const res = await del(m.id, owner);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
      expect(row(m.id)?.bodyMd).toBe("mia 의 direct 글");
      expect((await del(m.id, mia.headers)).statusCode).toBe(200);
    });

    it("카드·시스템 글·위임 글은 VALIDATION", async () => {
      const { channel, conversationId } = newChannel();
      const agent = newAgent();
      addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
      const card = createAgentMessage(app.db, app.bus, {
        conversationId,
        agentId: agent.id,
        bodyMd: "고르세요",
        externalId: `ext-${++n}`,
        components: { blocks: [{ type: "actions", items: [{ type: "button", id: "ok", label: "확인" }] }] },
      });
      const run = insertRun(app.db, {
        channelId: channel.id,
        conversationId,
        agentId: agent.id,
        triggerKind: "mention",
        rootMessageId: uuid(),
        relayDepth: 0,
        sessionKey: `k:${++n}`,
        createdAt: new Date(),
      });
      const delegation = createAgentMessage(app.db, app.bus, {
        conversationId,
        agentId: agent.id,
        runId: run.id,
        bodyMd: "맡김",
        externalId: `ext-${++n}`,
      });
      insertDelegation(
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
      const system = createSystemMessage(app.db, app.bus, { conversationId, kind: "info", bodyMd: "알림" });
      const targets = [card.id, delegation.id, system.id];
      for (const id of targets) {
        const res = await del(id, owner);
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json()).toMatchObject({ code: "VALIDATION" });
        expect(row(id)?.deletedAt).toBeNull();
      }
    });
  });

  it("지운 뒤 — 흔적 행, 첨부·반응 행 없음, message.updated 한 번, 목록·단건·검색·파일함에 옛 본문·첨부가 없다", async () => {
    const { channel, conversationId } = newChannel();
    const fileId = upload(channel.id, mia.id, "비밀사진.png");
    const m = post(conversationId, mia.id, "지울비밀 낱말", { attachments: [fileId] });
    setReaction(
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

    const r = row(m.id);
    expect(r?.deletedAt).toBeInstanceOf(Date);
    expect(r?.deletedBy).toBe(mia.id);
    expect(r?.bodyMd).toBe("");
    expect(r?.attachments).toEqual([]);
    expect(r?.mentions).toEqual({ users: [], agents: [] });
    expect(app.db.select().from(attachments).where(eq(attachments.id, fileId)).all()).toEqual([]);
    expect(app.db.select().from(messageReactions).where(eq(messageReactions.messageId, m.id)).all()).toEqual(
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
    const { conversationId } = newChannel();
    const m = post(conversationId, mia.id, "한 번만");
    expect((await del(m.id, mia.headers)).statusCode).toBe(200);
    const before = row(m.id);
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
    expect(row(m.id)).toEqual(before);
  });

  it("스레드 — 루트를 지워도 답글은 남고 수는 그대로, 답글을 지우면 수가 준다", async () => {
    const { conversationId } = newChannel();
    const root = post(conversationId, mia.id, "루트");
    const r1 = post(conversationId, mia.id, "답 하나", { threadRootId: root.id });
    const r2 = post(conversationId, bob.id, "답 둘", { threadRootId: root.id });
    expect((await del(root.id, mia.headers)).statusCode).toBe(200);
    expect(row(r1.id)?.bodyMd).toBe("답 하나");
    expect(row(r2.id)?.bodyMd).toBe("답 둘");
    expect(threadSummaryOf(app.db, root.id)?.count).toBe(2);
    const thread = await app.fastify.inject({
      method: "GET",
      url: `/api/v1/conversations/${conversationId}/threads/${root.id}/messages`,
      headers: mia.headers,
    });
    expect(thread.statusCode).toBe(200);
    expect(thread.json()).toMatchObject({ root: { id: root.id, bodyMd: "", deletedAt: expect.any(String) } });

    updated.length = 0;
    expect((await del(r2.id, bob.headers)).statusCode).toBe(200);
    expect(threadSummaryOf(app.db, root.id)?.count).toBe(1);
    // 루트의 새 요약도 알린다
    expect(updated.find((u) => u.id === root.id)?.threadSummary?.count).toBe(1);
  });

  it("읽지 않음 — 안 읽은 글이 지워지면 배지 수가 줄고, 다 지워지면 굵게도 풀린다", async () => {
    const { conversationId } = newChannel();
    const a = post(conversationId, mia.id, `<@u:${bob.id}> 하나`);
    const b = post(conversationId, mia.id, `<@u:${bob.id}> 둘`);
    const count = () =>
      unreadFor(app.db, app.workspaceId, bob.id).find((u) => u.conversationId === conversationId);
    expect(count()).toMatchObject({ unread: true, mentions: 2 });
    expect((await del(a.id, mia.headers)).statusCode).toBe(200);
    expect(count()).toMatchObject({ unread: true, mentions: 1 });
    // 안 읽은 글이 모두 지워지면 굵게도 풀린다
    expect((await del(b.id, mia.headers)).statusCode).toBe(200);
    expect(count()).toMatchObject({ unread: false, mentions: 0 });
  });

  it("트리거 글을 지우면 줄 선 런은 aborted, 도는 런은 그대로", async () => {
    const { channel, conversationId } = newChannel();
    const agent = newAgent();
    addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const m = post(conversationId, mia.id, "해 줘");
    const run = (triggerMessageId: string | undefined) =>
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
    const queued = run(m.id);
    const running = run(m.id);
    app.db.update(runs).set({ status: "streaming" }).where(eq(runs.id, running.id)).run();
    const other = post(conversationId, mia.id, "다른 글");
    const untouched = run(other.id);

    expect((await del(m.id, mia.headers)).statusCode).toBe(200);
    expect(getRun(app.db, queued.id)?.status).toBe("aborted");
    expect(getRun(app.db, running.id)?.status).toBe("streaming");
    expect(getRun(app.db, untouched.id)?.status).toBe("queued");
  });

  it("링크한 글이 지워지면 에이전트의 linkedMessages 에서 빠진다", async () => {
    const { channel, conversationId } = newChannel();
    const agent = newAgent();
    addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const target = post(conversationId, mia.id, "링크될 글");
    const link = `${ORIGIN}${messageLinkPath({ channelId: channel.id, conversationId, messageId: target.id })}`;
    const trigger = post(conversationId, mia.id, `이거 봐 ${link}`);
    const r = insertRun(app.db, {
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
    const linked = () =>
      linkedMessagesFor(app.db, { run: r, text: trigger.bodyMd, origin: ORIGIN }).map((x) => x.messageId);
    expect(linked()).toEqual([target.id]);
    expect((await del(target.id, mia.headers)).statusCode).toBe(200);
    expect(linked()).toEqual([]);
    expect(getMessage(app.db, target.id)?.deletedAt).toEqual(expect.any(String));
  });
});
