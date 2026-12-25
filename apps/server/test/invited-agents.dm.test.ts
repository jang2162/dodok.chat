/**
 * DM·그룹 DM·새 세션 창의 세션 초대(세션 에이전트 초대 스펙 I14~I20) — 누가 초대하나(주인·참여자), 고를 수 있는 에이전트(dmAccess),
 * DM 의 「멘션만 + 릴레이 허용」(원래 에이전트는 모든 글, 초대 에이전트는 멘션만, 그 세션 안 릴레이·턴 한도), 런마다 다시 보는 허용,
 * 새 세션 첫 글과 함께 보내는 초대(한 트랜잭션 — 하나라도 잘못이면 통째로 거절)
 */
import { one } from "../src/db/client";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type Agent, type Conversation, type Message, MessageSend, messageLinkPath } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { conversations, messages, runs } from "../src/db/schema";
import { createAgent, updateAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { insertInvite, listInvited } from "../src/modules/conversations/invited-agents";
import { createAgentMessage, createUserMessage } from "../src/modules/messages/service";
import type { Principal } from "../src/modules/control/principal";
import { linkedMessagesFor } from "../src/modules/runs/context";
import { insertRun } from "../src/modules/runs/store";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { createDirectChannelForTest, createDmChannelForTest, seedConversation } from "./helpers/seed";
import { connectWire, type WireClient } from "./helpers/wire";

const apps: App[] = [];
const sockets: WireClient[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  for (const app of apps.splice(0)) await app.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

async function setup() {
  const adapter = new FakeAdapter();
  const app = await bootTestApp({}, { adapters: [adapter] });
  apps.push(app);
  let n = 0;
  const agent = async (handle: string, patch: Partial<Pick<Agent, "dmAccess">> = {}): Promise<Agent> =>
    createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: handle,
      handle,
      name: handle,
      ...patch,
    });
  const dev = await agent("dev", { dmAccess: "everyone" });
  const guest = await agent("guest", { dmAccess: "everyone" });
  const dm = await createDmChannelForTest(app.db, {
    workspaceId: app.workspaceId,
    ownerId: app.ownerUserId,
    agentId: dev.id,
  });
  const dmA = await seedConversation(app.db, dm.id, { title: "A" });
  const dmB = await seedConversation(app.db, dm.id, { title: "B" });
  const { headers, token } = await login(app);
  const as = (auth: { authorization: string }) => ({
    invite: (conversationId: string, agentId: string) =>
      app.fastify.inject({
        method: "POST",
        url: `/api/v1/conversations/${conversationId}/agents`,
        headers: auth,
        payload: { agentId },
      }),
    kick: (conversationId: string, agentId: string) =>
      app.fastify.inject({
        method: "DELETE",
        url: `/api/v1/conversations/${conversationId}/agents/${agentId}`,
        headers: auth,
      }),
  });
  const owner = as(headers);
  const say = async (conversationId: string, bodyMd: string, authorId = app.ownerUserId) => {
    const message = await createUserMessage(app.db, app.bus, {
      conversationId,
      authorId,
      bodyMd,
      clientMsgId: `dm-${++n}`,
    });
    await app.services.router.routeMessage(message);
    return message;
  };
  const runsOf = async (agentId: string, conversationId?: string) =>
    app.db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.agentId, agentId),
          conversationId === undefined ? undefined : eq(runs.conversationId, conversationId),
        ),
      );
  const systemLines = async (conversationId: string) =>
    (
      await app.db
        .select({ bodyMd: messages.bodyMd })
        .from(messages)
        .where(and(eq(messages.conversationId, conversationId), eq(messages.kind, "system")))
    ).map((r) => r.bodyMd);
  return {
    app,
    adapter,
    headers,
    token,
    agent,
    dev,
    guest,
    dm,
    dmA,
    dmB,
    as,
    owner,
    say,
    runsOf,
    systemLines,
  };
}

describe("DM 세션 초대 — 누가·무엇을 [I14·I15]", () => {
  it("주인이 초대하면 200 · 시스템 메시지 · 같은 DM 의 다른 세션은 따로", async () => {
    const t = await setup();
    const res = await t.owner.invite(t.dmA, t.guest.id);
    expect(res.statusCode).toBe(200);
    expect((await listInvited(t.app.db, t.dmA)).map((r) => r.agentId)).toEqual([t.guest.id]);
    expect(await listInvited(t.app.db, t.dmB)).toEqual([]);
    expect(await t.systemLines(t.dmA)).toEqual(["@owner 가 @guest 를 이 세션에 초대했습니다"]);
    expect((await t.owner.kick(t.dmA, t.guest.id)).statusCode).toBe(200);
    expect(await listInvited(t.app.db, t.dmA)).toEqual([]);
  });

  it("이미 그 DM 의 에이전트는 400, 주인이 DM 을 열 수 없는 에이전트(dmAccess off·꺼짐)는 403", async () => {
    const t = await setup();
    expect((await t.owner.invite(t.dmA, t.dev.id)).json()).toMatchObject({ code: "VALIDATION" });
    const closed = await t.agent("closed", { dmAccess: "off" });
    const res = await t.owner.invite(t.dmA, closed.id);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "FORBIDDEN" });
    const off = await t.agent("sleepy", { dmAccess: "everyone" });
    await updateAgent(t.app.db, off.id, { enabled: false });
    expect((await t.owner.invite(t.dmA, off.id)).statusCode).toBe(403);
    expect(await listInvited(t.app.db, t.dmA)).toEqual([]);
  });

  it("읽기 전용 DM(원래 에이전트 꺼짐)에는 초대·내보내기 모두 409 DM_READ_ONLY — 글 보내기와 같다", async () => {
    const t = await setup();
    expect((await t.owner.invite(t.dmA, t.guest.id)).statusCode).toBe(200);
    await updateAgent(t.app.db, t.dev.id, { enabled: false });
    const other = await t.agent("other", { dmAccess: "everyone" });
    const add = await t.owner.invite(t.dmA, other.id);
    expect(add.statusCode).toBe(409);
    expect(add.json()).toMatchObject({ code: "DM_READ_ONLY" });
    const kick = await t.owner.kick(t.dmA, t.guest.id);
    expect(kick.statusCode).toBe(409);
    expect(kick.json()).toMatchObject({ code: "DM_READ_ONLY" });
    expect((await listInvited(t.app.db, t.dmA)).map((r) => r.agentId)).toEqual([t.guest.id]);
  });

  it("member 의 자기 DM — admins 에이전트는 403, everyone 에이전트는 200. 남의 DM 은 404", async () => {
    const t = await setup();
    const mia = await userWithRole(t.app, "mia", "member");
    const asMia = t.as({ authorization: `Bearer ${mia.token}` });
    const miaDm = await createDmChannelForTest(t.app.db, {
      workspaceId: t.app.workspaceId,
      ownerId: mia.id,
      agentId: t.dev.id,
    });
    const session = await seedConversation(t.app.db, miaDm.id, { createdBy: mia.id });
    const admins = await t.agent("admins-only", { dmAccess: "admins" });
    expect((await asMia.invite(session, admins.id)).statusCode).toBe(403);
    expect((await asMia.invite(session, t.guest.id)).statusCode).toBe(200);
    // 남의 DM — 읽지 못하므로 없는 대화와 같다(owner 도)
    expect((await asMia.invite(t.dmA, t.guest.id)).statusCode).toBe(404);
    expect((await t.owner.invite(session, admins.id)).statusCode).toBe(404);
    expect((await t.owner.kick(session, t.guest.id)).statusCode).toBe(404);
  });
});

describe("그룹 DM·사람 DM 세션 초대 [I14·I15·I18]", () => {
  it("그룹 DM 은 사람 참여자 누구나 초대·내보내기, 비참여자는 404 · 사람 참여자 한 명이라도 허용 밖인 에이전트는 403", async () => {
    const t = await setup();
    const mia = await userWithRole(t.app, "mia", "member");
    const kai = await userWithRole(t.app, "kai", "member");
    const asMia = t.as({ authorization: `Bearer ${mia.token}` });
    const asKai = t.as({ authorization: `Bearer ${kai.token}` });
    const group = await createDirectChannelForTest(t.app.db, {
      workspaceId: t.app.workspaceId,
      createdBy: t.app.ownerUserId,
      userIds: [mia.id],
      agentIds: [t.dev.id],
    });
    const session = await seedConversation(t.app.db, group.id);
    expect((await asKai.invite(session, t.guest.id)).statusCode).toBe(404);
    const admins = await t.agent("admins-only", { dmAccess: "admins" });
    expect((await asMia.invite(session, admins.id)).statusCode).toBe(403);
    // owner 는 그 에이전트와 DM 을 열 수 있어도 member mia 가 못 열면 403 — 그룹 DM 을 열 때처럼 사람 참여자 모두를 본다
    const byOwner = await t.owner.invite(session, admins.id);
    expect(byOwner.statusCode).toBe(403);
    expect(byOwner.json()).toMatchObject({ code: "FORBIDDEN" });
    expect(await listInvited(t.app.db, session)).toEqual([]);
    expect((await asMia.invite(session, t.guest.id)).statusCode).toBe(200);
    expect((await t.owner.kick(session, t.guest.id)).statusCode).toBe(200);
  });

  it("사람끼리의 한 줄기 DM 은 400 — 세션이 없다", async () => {
    const t = await setup();
    const mia = await userWithRole(t.app, "mia", "member");
    const line = await createDirectChannelForTest(t.app.db, {
      workspaceId: t.app.workspaceId,
      createdBy: t.app.ownerUserId,
      userIds: [mia.id],
    });
    const only = (
      await one(
        t.app.db
          .select({ id: conversations.id })
          .from(conversations)
          .where(eq(conversations.channelId, line.id)),
      )
    )?.id as string;
    const res = await t.owner.invite(only, t.guest.id);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "VALIDATION" });
  });

  it("그룹 DM 의 초대 에이전트는 그 세션에서 멘션만 — 다른 세션의 @guest 는 글자로 남는다", async () => {
    const t = await setup();
    const mia = await userWithRole(t.app, "mia", "member");
    const group = await createDirectChannelForTest(t.app.db, {
      workspaceId: t.app.workspaceId,
      createdBy: t.app.ownerUserId,
      userIds: [mia.id],
      agentIds: [t.dev.id],
    });
    const a = await seedConversation(t.app.db, group.id, { title: "A" });
    const b = await seedConversation(t.app.db, group.id, { title: "B" });
    expect((await t.owner.invite(a, t.guest.id)).statusCode).toBe(200);
    await t.say(a, "멘션 없는 글");
    const other = await t.say(b, "@guest 여기는?");
    await settle();
    expect(await t.runsOf(t.guest.id)).toEqual([]);
    expect(other.mentions.agents).toEqual([]);
    await t.say(a, "@guest 봐 줘", mia.id);
    await vi.waitFor(async () => expect(await t.runsOf(t.guest.id, a)).toHaveLength(1));
  });
});

describe("그룹 DM 세션 안 릴레이 [I18]", () => {
  it("초대 에이전트의 @dev 는 그 세션에서 릴레이가 된다 — 시킨 사람을 물려받는다", async () => {
    const t = await setup();
    const mia = await userWithRole(t.app, "mia", "member");
    const group = await createDirectChannelForTest(t.app.db, {
      workspaceId: t.app.workspaceId,
      createdBy: t.app.ownerUserId,
      userIds: [mia.id],
      agentIds: [t.dev.id],
    });
    const session = await seedConversation(t.app.db, group.id);
    await t.owner.invite(session, t.guest.id);
    const human = await t.say(session, "@guest 보고 dev 에게 넘겨", mia.id);
    await vi.waitFor(async () => expect(await t.runsOf(t.guest.id, session)).toHaveLength(1));
    const source = (await t.runsOf(t.guest.id, session))[0] as typeof runs.$inferSelect;
    expect(source.requestedBy).toBe(mia.id);
    const reply = await createAgentMessage(t.app.db, t.app.bus, {
      conversationId: session,
      agentId: t.guest.id,
      runId: source.id,
      externalId: "group-relay",
      bodyMd: "@dev 이어서",
    });
    expect(reply.mentions.agents).toEqual([t.dev.id]);
    await t.app.services.router.routeMessage(reply);
    const relays = (await t.runsOf(t.dev.id, session)).filter((r) => r.triggerKind === "relay");
    expect(relays).toHaveLength(1);
    expect(relays[0]?.rootMessageId).toBe(human.id);
  });
});

describe("DM 의 「멘션만 + 릴레이 허용」 [I16]", () => {
  it("원래 에이전트는 모든 글에, 초대 에이전트는 멘션된 글에만 — 같은 DM 다른 세션에서는 불리지 않는다", async () => {
    const t = await setup();
    await t.owner.invite(t.dmA, t.guest.id);
    await t.say(t.dmA, "그냥 글");
    await vi.waitFor(async () => expect(await t.runsOf(t.dev.id, t.dmA)).toHaveLength(1));
    expect(await t.runsOf(t.guest.id)).toEqual([]);
    const mentioned = await t.say(t.dmA, "@guest 봐 줘");
    expect(mentioned.mentions.agents).toEqual([t.guest.id]);
    await vi.waitFor(async () => expect(await t.runsOf(t.guest.id, t.dmA)).toHaveLength(1));
    expect(await t.runsOf(t.dev.id, t.dmA)).toHaveLength(2);
    // 다른 세션 — 멘션이 토큰이 되지 않고 DM 에이전트만
    const elsewhere = await t.say(t.dmB, "@guest 여기도?");
    expect(elsewhere.mentions.agents).toEqual([]);
    await vi.waitFor(async () => expect(await t.runsOf(t.dev.id, t.dmB)).toHaveLength(1));
    await settle();
    expect(await t.runsOf(t.guest.id, t.dmB)).toEqual([]);
  });

  it("초대가 없는 DM 은 그대로 — 사람 글의 멘션은 토큰이 되지 않는다", async () => {
    const t = await setup();
    const message = await t.say(t.dmA, "@dev @guest 안녕");
    expect(message.mentions).toEqual({ users: [], agents: [] });
  });

  it("그 세션 안 릴레이 — 초대 에이전트가 @dev 를 부르면 dev 가 이어받고, 턴 한도(4)를 넘으면 relay_limit", async () => {
    const t = await setup();
    await t.owner.invite(t.dmA, t.guest.id);
    const human = await t.say(t.dmA, "@guest 정리해서 dev 에게 넘겨");
    const relayFrom = async (depth: number, body: string) => {
      const source = await insertRun(t.app.db, {
        channelId: t.dm.id,
        conversationId: t.dmA,
        agentId: t.guest.id,
        triggerKind: depth === 0 ? "mention" : "relay",
        triggerMessageId: human.id,
        rootMessageId: human.id,
        relayDepth: depth,
        sessionKey: `agent:guest:dodok:channel:${t.dmA}`,
        createdAt: new Date(),
      });
      const reply = await createAgentMessage(t.app.db, t.app.bus, {
        conversationId: t.dmA,
        agentId: t.guest.id,
        runId: source.id,
        externalId: `relay-${depth}`,
        bodyMd: body,
      });
      return { source, reply };
    };
    const first = await relayFrom(0, "@dev 이어서 해 줘");
    expect(first.reply.mentions.agents).toEqual([t.dev.id]);
    await t.app.services.router.routeMessage(first.reply);
    expect((await t.runsOf(t.dev.id, t.dmA)).filter((r) => r.triggerKind === "relay")).toHaveLength(1);
    // 사람 @멘션은 DM 에서 여전히 글자 — 에이전트 글도 같다
    expect(
      (
        await createAgentMessage(t.app.db, t.app.bus, {
          conversationId: t.dmA,
          agentId: t.guest.id,
          externalId: "plain-owner",
          bodyMd: "@owner 확인해 주세요",
        })
      ).mentions.users,
    ).toEqual([]);

    const last = await relayFrom(4, "@dev 또 넘길게");
    await t.app.services.router.routeMessage(last.reply);
    expect((await t.runsOf(t.dev.id, t.dmA)).filter((r) => r.triggerKind === "relay")).toHaveLength(1);
    expect((await t.systemLines(t.dmA)).some((l) => l.startsWith("릴레이 한도(4턴)"))).toBe(true);
  });

  it("런마다 주인의 지금 허용을 다시 본다 — 초대 뒤 dmAccess 를 끄면 멘션해도 런 없이 안내 한 줄", async () => {
    const t = await setup();
    await t.owner.invite(t.dmA, t.guest.id);
    await updateAgent(t.app.db, t.guest.id, { dmAccess: "off" });
    await t.say(t.dmA, "@guest 아직 돼?");
    await vi.waitFor(async () => expect(await t.runsOf(t.dev.id, t.dmA)).toHaveLength(1));
    expect(await t.runsOf(t.guest.id)).toEqual([]);
    expect(
      (await t.systemLines(t.dmA)).some((l) => l.startsWith("@guest 는 이 요청에 답하지 않았습니다")),
    ).toBe(true);
  });
});

describe("초대 에이전트의 제어 도구 읽기 범위 — 그 런의 대화 하나 [I21]", () => {
  const ORIGIN = "http://localhost:5173";
  type T = Awaited<ReturnType<typeof setup>>;
  /** 그 대화의 사람 글 하나와 그것을 트리거로 한 그 에이전트의 런 — 제어 도구 주체 */
  const runIn = async (
    t: T,
    input: { channelId: string; conversationId: string; agent: Agent; requestedBy: string; bodyMd: string },
  ) => {
    const trigger = await createUserMessage(t.app.db, t.app.bus, {
      conversationId: input.conversationId,
      authorId: input.requestedBy,
      bodyMd: input.bodyMd,
      clientMsgId: `scope-${crypto.randomUUID()}`,
    });
    const run = await insertRun(t.app.db, {
      channelId: input.channelId,
      conversationId: input.conversationId,
      agentId: input.agent.id,
      triggerKind: "mention",
      triggerMessageId: trigger.id,
      rootMessageId: trigger.id,
      relayDepth: 0,
      sessionKey: `agent:${input.agent.handle}:dodok:channel:${input.conversationId}`,
      connectionId: FAKE_GATEWAY_ID,
      requestedBy: input.requestedBy,
      createdAt: new Date(),
    });
    const principal: Principal = {
      userId: input.requestedBy,
      via: "agent",
      agentId: input.agent.id,
      runId: run.id,
      outOfScope: true,
    };
    return { run, trigger, principal };
  };
  const ok = (res: { ok: boolean }) => {
    expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
    return (res as { ok: true; data: unknown }).data;
  };

  it("DM — 초대 에이전트는 자기 세션만 읽고, 같은 DM 의 다른 세션·DM 전체는 OUT_OF_SCOPE·목록·검색 밖", async () => {
    const t = await setup();
    await insertInvite(t.app.db, {
      conversationId: t.dmA,
      agentId: t.guest.id,
      invitedBy: t.app.ownerUserId,
    });
    const word = `secretb${Date.now()}`;
    await createUserMessage(t.app.db, t.app.bus, {
      conversationId: t.dmB,
      authorId: t.app.ownerUserId,
      bodyMd: `B 의 비밀 ${word}`,
      clientMsgId: "secret-b",
    });
    const { principal } = await runIn(t, {
      channelId: t.dm.id,
      conversationId: t.dmA,
      agent: t.guest,
      requestedBy: t.app.ownerUserId,
      bodyMd: `@guest 봐 줘 ${word}`,
    });
    const call = (tool: string, args: object) => t.app.control.call(principal, tool, args);
    const own = ok(await call("read_messages", { conversationId: t.dmA })) as { messages: unknown[] };
    expect(own.messages.length).toBeGreaterThan(0);
    for (const [tool, args] of [
      ["read_messages", { conversationId: t.dmB }],
      ["list_conversations", { channelId: t.dm.id }],
      ["get_channel", { channelId: t.dm.id }],
    ] as const) {
      const res = await call(tool, args);
      expect(res, tool).toMatchObject({ ok: false, error: { code: "OUT_OF_SCOPE" } });
      expect(res.ok ? "" : res.error.message, tool).toContain("이 세션에만 초대");
    }
    const listed = ok(await call("list_channels", {})) as { channels: { id: string }[] };
    expect(listed.channels.map((c) => c.id)).not.toContain(t.dm.id);
    const found = ok(await call("search_messages", { q: word })) as { hits: { channelId: string }[] };
    expect(found.hits).toEqual([]);
    // 원래 DM 에이전트의 런은 그대로 그 DM 전체
    const dev = (
      await runIn(t, {
        channelId: t.dm.id,
        conversationId: t.dmA,
        agent: t.dev,
        requestedBy: t.app.ownerUserId,
        bodyMd: "dev 차례",
      })
    ).principal;
    expect(await t.app.control.call(dev, "read_messages", { conversationId: t.dmB })).toMatchObject({
      ok: true,
    });
    expect(await t.app.control.call(dev, "get_channel", { channelId: t.dm.id })).toMatchObject({ ok: true });
  });

  it("DM — 그 세션에 초대된 에이전트도 자기 세션에서 서브세션을 열고, 그 안의 런에서 닫는다(서브세션 도구의 접근은 그 런의 대화)", async () => {
    const t = await setup();
    await insertInvite(t.app.db, {
      conversationId: t.dmA,
      agentId: t.guest.id,
      invitedBy: t.app.ownerUserId,
    });
    const { principal } = await runIn(t, {
      channelId: t.dm.id,
      conversationId: t.dmA,
      agent: t.guest,
      requestedBy: t.app.ownerUserId,
      bodyMd: "@guest dev 에게 나눠 줘",
    });
    const opened = ok(
      await t.app.control.call(principal, "open_subsessions", {
        targets: [{ handle: "dev", brief: "봐 줘" }],
      }),
    ) as { subsessions: { conversationId: string }[] };
    const sub = opened.subsessions[0]?.conversationId as string;
    const inside = (
      await runIn(t, {
        channelId: t.dm.id,
        conversationId: sub,
        agent: t.guest,
        requestedBy: t.app.ownerUserId,
        bodyMd: "@guest 정리해 줘",
      })
    ).principal;
    expect(ok(await t.app.control.call(inside, "close_subsession", { result: "끝" }))).toEqual({
      closing: true,
      conversationId: sub,
      openDescendants: 0,
    });
  });

  it("DM — 링크 펼치기: 주인이 같은 DM 다른 세션 글의 링크를 붙여도 초대 에이전트에게는 펼치지 않는다, 자기 세션 글은 펼친다", async () => {
    const t = await setup();
    await insertInvite(t.app.db, {
      conversationId: t.dmA,
      agentId: t.guest.id,
      invitedBy: t.app.ownerUserId,
    });
    const inB = await createUserMessage(t.app.db, t.app.bus, {
      conversationId: t.dmB,
      authorId: t.app.ownerUserId,
      bodyMd: "B 의 글",
      clientMsgId: "link-b",
    });
    const inA = await createUserMessage(t.app.db, t.app.bus, {
      conversationId: t.dmA,
      authorId: t.app.ownerUserId,
      bodyMd: "A 의 글",
      clientMsgId: "link-a",
    });
    const url = (m: Message) =>
      `${ORIGIN}${messageLinkPath({ channelId: t.dm.id, conversationId: m.conversationId as string, messageId: m.id })}`;
    const bodyMd = `@guest ${url(inB)} ${url(inA)}`;
    const guest = await runIn(t, {
      channelId: t.dm.id,
      conversationId: t.dmA,
      agent: t.guest,
      requestedBy: t.app.ownerUserId,
      bodyMd,
    });
    expect(
      (await linkedMessagesFor(t.app.db, { run: guest.run, text: bodyMd, origin: ORIGIN })).map(
        (m) => m.messageId,
      ),
    ).toEqual([inA.id]);
    const dev = await runIn(t, {
      channelId: t.dm.id,
      conversationId: t.dmA,
      agent: t.dev,
      requestedBy: t.app.ownerUserId,
      bodyMd,
    });
    expect(
      (await linkedMessagesFor(t.app.db, { run: dev.run, text: bodyMd, origin: ORIGIN })).map(
        (m) => m.messageId,
      ),
    ).toEqual([inB.id, inA.id]);
  });

  it("그룹 DM — 초대 에이전트는 자기 세션만, 그룹 DM 의 에이전트는 그 그룹 DM 전체", async () => {
    const t = await setup();
    const mia = await userWithRole(t.app, "mia", "member");
    const group = await createDirectChannelForTest(t.app.db, {
      workspaceId: t.app.workspaceId,
      createdBy: t.app.ownerUserId,
      userIds: [mia.id],
      agentIds: [t.dev.id],
    });
    const a = await seedConversation(t.app.db, group.id, { title: "A" });
    const b = await seedConversation(t.app.db, group.id, { title: "B" });
    await insertInvite(t.app.db, { conversationId: a, agentId: t.guest.id, invitedBy: t.app.ownerUserId });
    const guest = (
      await runIn(t, {
        channelId: group.id,
        conversationId: a,
        agent: t.guest,
        requestedBy: mia.id,
        bodyMd: "@guest 봐 줘",
      })
    ).principal;
    expect(await t.app.control.call(guest, "read_messages", { conversationId: a })).toMatchObject({
      ok: true,
    });
    for (const [tool, args] of [
      ["read_messages", { conversationId: b }],
      ["list_conversations", { channelId: group.id }],
      ["get_channel", { channelId: group.id }],
    ] as const)
      expect(await t.app.control.call(guest, tool, args), tool).toMatchObject({
        ok: false,
        error: { code: "OUT_OF_SCOPE" },
      });
    const dev = (
      await runIn(t, {
        channelId: group.id,
        conversationId: a,
        agent: t.dev,
        requestedBy: mia.id,
        bodyMd: "@dev",
      })
    ).principal;
    expect(await t.app.control.call(dev, "read_messages", { conversationId: b })).toMatchObject({ ok: true });
  });

  it("일반 채널 — 초대 에이전트도 채널 단위 그대로(같은 채널의 다른 세션을 읽는다)", async () => {
    const t = await setup();
    const channel = await createChannel(t.app.db, {
      workspaceId: t.app.workspaceId,
      createdBy: t.app.ownerUserId,
      name: "open",
    });
    await addMember(t.app.db, channel.id, { memberType: "agent", memberId: t.dev.id }, t.app.logger);
    const a = await seedConversation(t.app.db, channel.id, { title: "A" });
    const b = await seedConversation(t.app.db, channel.id, { title: "B" });
    await insertInvite(t.app.db, { conversationId: a, agentId: t.guest.id, invitedBy: t.app.ownerUserId });
    const guest = (
      await runIn(t, {
        channelId: channel.id,
        conversationId: a,
        agent: t.guest,
        requestedBy: t.app.ownerUserId,
        bodyMd: "@guest",
      })
    ).principal;
    expect(await t.app.control.call(guest, "read_messages", { conversationId: b })).toMatchObject({
      ok: true,
    });
    expect(await t.app.control.call(guest, "list_conversations", { channelId: channel.id })).toMatchObject({
      ok: true,
    });
  });
});

describe("새 세션 첫 글과 함께 초대 [I20]", () => {
  const firstSend = (socket: WireClient, channelId: string, invitedAgentIds: string[], bodyMd: string) =>
    socket.emitWithAck("message.send", {
      channelId,
      clientMsgId: `new-${channelId}-${bodyMd}`,
      bodyMd,
      newConversation: {},
      invitedAgentIds,
    });
  const wire = async (app: App, token: string, channelId: string) => {
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const socket = await connectWire(app, token);
    sockets.push(socket);
    expect((await socket.emitWithAck("channel.subscribe", { channelId })).ok).toBe(true);
    return socket;
  };

  it("invitedAgentIds 는 newConversation 과 함께·겹침 없이·8까지(shared 스키마)", () => {
    const base = { channelId: crypto.randomUUID(), clientMsgId: "x", bodyMd: "안녕" };
    const id = crypto.randomUUID();
    expect(MessageSend.safeParse({ ...base, newConversation: {}, invitedAgentIds: [id] }).success).toBe(true);
    expect(MessageSend.safeParse({ ...base, conversationId: id, invitedAgentIds: [id] }).success).toBe(false);
    expect(MessageSend.safeParse({ ...base, newConversation: {}, invitedAgentIds: [id, id] }).success).toBe(
      false,
    );
    const nine = Array.from({ length: 9 }, () => crypto.randomUUID());
    expect(MessageSend.safeParse({ ...base, newConversation: {}, invitedAgentIds: nine }).success).toBe(
      false,
    );
  });

  it("일반 채널 — 세션·초대·시스템 글(첫 글 앞)이 한 번에, 첫 글이 멘션한 초대 에이전트가 답한다", async () => {
    const t = await setup();
    const channel = await createChannel(t.app.db, {
      workspaceId: t.app.workspaceId,
      createdBy: t.app.ownerUserId,
      name: "fresh",
    });
    await addMember(t.app.db, channel.id, { memberType: "agent", memberId: t.dev.id }, t.app.logger);
    const socket = await wire(t.app, t.token, channel.id);
    const res = await firstSend(socket, channel.id, [t.guest.id], "@guest 처음부터 같이 보자");
    if (!res.ok) throw new Error(`${res.error.code} ${res.error.message}`);
    const conversation = res.data.conversation as Conversation;
    const message = res.data.message as Message;
    expect((await listInvited(t.app.db, conversation.id)).map((r) => r.agentId)).toEqual([t.guest.id]);
    const rows = (
      await t.app.db
        .select({ kind: messages.kind, bodyMd: messages.bodyMd, seq: messages.seq })
        .from(messages)
        .where(eq(messages.conversationId, conversation.id))
    ).sort((a, b) => a.seq - b.seq);
    expect(rows.map((r) => r.kind)).toEqual(["system", "normal"]);
    expect(rows[0]?.bodyMd).toBe("@owner 가 @guest 를 이 세션에 초대했습니다");
    expect(message.mentions.agents).toEqual([t.guest.id]);
    await vi.waitFor(async () => expect(await t.runsOf(t.guest.id, conversation.id)).toHaveLength(1));
  });

  it("DM — 첫 글이 초대 에이전트를 멘션하면 둘 다 답한다", async () => {
    const t = await setup();
    const fresh = await createDmChannelForTest(t.app.db, {
      workspaceId: t.app.workspaceId,
      ownerId: t.app.ownerUserId,
      agentId: (await t.agent("solo", { dmAccess: "everyone" })).id,
    });
    const socket = await wire(t.app, t.token, fresh.id);
    const res = await firstSend(socket, fresh.id, [t.guest.id], "@guest 같이 봐 줘");
    if (!res.ok) throw new Error(`${res.error.code} ${res.error.message}`);
    const conversation = res.data.conversation as Conversation;
    expect((await listInvited(t.app.db, conversation.id)).map((r) => r.agentId)).toEqual([t.guest.id]);
    await vi.waitFor(async () => expect(await t.runsOf(t.guest.id, conversation.id)).toHaveLength(1));
    await vi.waitFor(async () =>
      expect(await t.runsOf(fresh.dmAgentId as string, conversation.id)).toHaveLength(1),
    );
  });

  it("같은 clientMsgId 재전송 — 새 세션·초대·시스템 글이 다시 생기지 않는다", async () => {
    const t = await setup();
    const fresh = await createDmChannelForTest(t.app.db, {
      workspaceId: t.app.workspaceId,
      ownerId: t.app.ownerUserId,
      agentId: (await t.agent("solo", { dmAccess: "everyone" })).id,
    });
    const socket = await wire(t.app, t.token, fresh.id);
    const first = await firstSend(socket, fresh.id, [t.guest.id], "같이 보자");
    if (!first.ok) throw new Error(`${first.error.code} ${first.error.message}`);
    const conversation = first.data.conversation as Conversation;
    const again = await firstSend(socket, fresh.id, [t.guest.id], "같이 보자");
    if (!again.ok) throw new Error(`${again.error.code} ${again.error.message}`);
    expect((again.data.message as Message).id).toBe((first.data.message as Message).id);
    expect(
      await t.app.db.select().from(conversations).where(eq(conversations.channelId, fresh.id)),
    ).toHaveLength(1);
    expect((await listInvited(t.app.db, conversation.id)).map((r) => r.agentId)).toEqual([t.guest.id]);
    expect(await t.systemLines(conversation.id)).toEqual(["@owner 가 @guest 를 이 세션에 초대했습니다"]);
  });

  it("잘못된 초대가 하나라도 섞이면 통째로 거절 — 세션·글·초대가 남지 않는다", async () => {
    const t = await setup();
    const closed = await t.agent("closed", { dmAccess: "off" });
    const socket = await wire(t.app, t.token, t.dm.id);
    const before = await t.app.db.select().from(conversations).where(eq(conversations.channelId, t.dm.id));
    const res = await firstSend(socket, t.dm.id, [t.guest.id, closed.id], "같이");
    expect(res).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    const after = await t.app.db.select().from(conversations).where(eq(conversations.channelId, t.dm.id));
    expect(after).toHaveLength(before.length);
    const dupe = await firstSend(socket, t.dm.id, [t.dev.id], "자기 자신");
    expect(dupe).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(
      await t.app.db.select().from(conversations).where(eq(conversations.channelId, t.dm.id)),
    ).toHaveLength(before.length);
  });

  it("이미 있는 세션의 글에는 invitedAgentIds 를 받지 않는다", async () => {
    const t = await setup();
    await insertInvite(t.app.db, {
      conversationId: t.dmA,
      agentId: t.guest.id,
      invitedBy: t.app.ownerUserId,
    });
    const socket = await wire(t.app, t.token, t.dm.id);
    const res = await socket.emitWithAck("message.send", {
      channelId: t.dm.id,
      clientMsgId: "existing",
      bodyMd: "안녕",
      conversationId: t.dmA,
      invitedAgentIds: [t.guest.id],
    });
    expect(res).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
  });
});
