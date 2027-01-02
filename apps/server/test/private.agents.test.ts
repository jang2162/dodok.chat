/** 참여자만 읽는 채널과 에이전트 — 무엇을 읽고, 내보낸 뒤에 무엇이 멈추는가. 앞 버전에서 표시만 남은 채널이 섞이지 않는지도 여기서 본다 */
import type { ControlResult } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { canReadChannel, readableChannelSql } from "../src/auth/channel-access";
import { channelMembers, channels, messages, opsEvents, runs } from "../src/db/schema";
import { insertInvite } from "../src/modules/conversations/invited-agents";
import { automationWarnings } from "../src/modules/automations/summary";
import { createUserMessage } from "../src/modules/messages/service";
import { LIMITS } from "../src/modules/ops/limits";
import { testEnv } from "./helpers/env";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { errorOf, expectOk, newAgent, newChannel, openRun } from "./helpers/control";
import { signedIn, leaks, makePrivate, removeSeat, type Room, seedRoom, type User } from "./helpers/private";
import { seedConversation } from "./helpers/seed";
import { surfaceSetup } from "./helpers/surfaces";

describe("참여자만 읽는 채널 — 에이전트", () => {
  let app: App;
  let mia: User;
  let kai: User;
  let owner: User;
  let scribe: Awaited<ReturnType<typeof newAgent>>;
  let room: Room;
  const reads = (r: Room): [string, object][] => [
    ["get_channel", { channelId: r.channelId }],
    ["list_conversations", { channelId: r.channelId }],
    ["read_messages", { conversationId: r.conversationId }],
    ["get_run", { runId: r.runId }],
  ];
  const text = (r: ControlResult) => JSON.stringify(r);
  const inRoom = async (requestedBy: string | null, agent = scribe, conversationId = room.conversationId) =>
    (
      await openRun(app, requestedBy, {
        channel: { id: room.channelId } as never,
        agent,
        conversationId,
      })
    ).principal;

  beforeAll(async () => {
    const many = 100_000;
    app = await bootTestApp(
      {},
      { limits: { ...LIMITS, restPerMin: many, controlPerMin: many, controlWritePerMin: many } },
    );
    owner = { id: app.ownerUserId, cookie: (await login(app)).cookie };
    mia = await userWithRole(app, "mia", "member");
    kai = await userWithRole(app, "kai", "admin");
    scribe = await newAgent(app, "scribe");
    room = await seedRoom(app, {
      mark: "비밀표시가나다",
      creator: mia,
      people: [kai],
      agentId: scribe.id,
      admin: kai,
    });
    await makePrivate(app, room.channelId);
  }, 60_000);
  afterAll(async () => app.close());

  it("다른 채널의 실행은 시킨 사람이 참여자여도, 그 에이전트가 참여자여도 읽지 못한다", async () => {
    const elsewhere = await newChannel(app, { members: [mia.id] });
    for (const agent of [scribe, await newAgent(app)]) {
      const { principal } = await openRun(app, mia.id, { channel: elsewhere, agent });
      for (const [tool, args] of reads(room)) {
        const result = await app.control.call(principal, tool, args);
        expect(errorOf(result).code, tool).toBe("OUT_OF_SCOPE");
        expect(leaks(text(result), room)).toEqual([]);
      }
      for (const [tool, args] of [
        ["list_channels", {}],
        ["search_messages", { q: "비밀표시" }],
      ] as const)
        expect(leaks(text(await app.control.call(principal, tool, args)), room), tool).toEqual([]);
    }
  });

  it("시킨 사람이 참여자가 아니면 있다는 것도 알리지 않는다", async () => {
    const { principal } = await openRun(app, owner.id);
    for (const [tool, args] of reads(room))
      expect(errorOf(await app.control.call(principal, tool, args)).code, tool).toBe("NOT_FOUND");
  });

  it("그 채널의 실행은 그 채널을 읽는다 — 시킨 사람과 에이전트가 모두 참여자일 때", async () => {
    const principal = await inRoom(mia.id);
    for (const [tool, args] of reads(room)) expectOk(await app.control.call(principal, tool, args));
    const { channels: listed } = expectOk(await app.control.call(principal, "list_channels", {})) as {
      channels: { id: string; kind: string; visibility: string }[];
    };
    expect(listed.find((c) => c.id === room.channelId)).toMatchObject({
      kind: "channel",
      visibility: "private",
    });
    // 그사이 시킨 사람이 나갔다
    const [seat] = await app.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, room.channelId), eq(channelMembers.memberId, mia.id)));
    await removeSeat(app, room.channelId, mia.id);
    try {
      for (const [tool, args] of reads(room))
        expect(errorOf(await app.control.call(principal, tool, args)).code, tool).toBe("NOT_FOUND");
    } finally {
      await app.db.insert(channelMembers).values(seat!);
    }
  });

  it("사람 없이 도는 실행은 자기가 도는 그 채널만 읽는다", async () => {
    const principal = await inRoom(null);
    for (const [tool, args] of reads(room)) expectOk(await app.control.call(principal, tool, args));
    const other = await openRun(app, null);
    for (const [tool, args] of reads(room))
      expect(errorOf(await app.control.call(other.principal, tool, args)).code, tool).toBe("NOT_FOUND");
  });

  it("세션에만 초대된 에이전트는 그 세션만 읽는다", async () => {
    const guest = await newAgent(app);
    const only = await seedConversation(app.db, room.channelId, { createdBy: mia.id, title: "초대한 세션" });
    await insertInvite(app.db, { conversationId: only, agentId: guest.id, invitedBy: mia.id });
    const principal = await inRoom(mia.id, guest, only);
    expectOk(await app.control.call(principal, "read_messages", { conversationId: only }));
    for (const [tool, args] of reads(room))
      expect(errorOf(await app.control.call(principal, tool, args)).code, tool).toBe("OUT_OF_SCOPE");
  });

  it("사람이 붙인 링크는 그 대화 하나만, 그 사람이 읽을 때만 연다", async () => {
    const elsewhere = await newChannel(app, { members: [mia.id] });
    const conversationId = await seedConversation(app.db, elsewhere.id, { createdBy: mia.id });
    const linked = async (who: User) => {
      const m = await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: who.id,
        bodyMd: `${new URL(testEnv.PUBLIC_URL!).origin}/c/${room.channelId}/s/${room.conversationId} 봐 줘`,
        clientMsgId: uuid(),
      });
      return (await openRun(app, who.id, { channel: elsewhere, conversationId, triggerMessageId: m.id }))
        .principal;
    };
    const read = { conversationId: room.conversationId };
    const mine = await linked(mia);
    expectOk(await app.control.call(mine, "read_messages", read));
    expect(errorOf(await app.control.call(mine, "get_channel", { channelId: room.channelId })).code).toBe(
      "OUT_OF_SCOPE",
    );
    expect(errorOf(await app.control.call(await linked(owner), "read_messages", read)).code).toBe(
      "NOT_FOUND",
    );
  });

  it("에이전트에게는 채널의 이름과 지시, 참여자만 간다", async () => {
    const { buildInboundDeliver } = await import("../src/modules/runs/context");
    const { ensureSession } = await import("../src/modules/sessions/service");
    const { dodokSessionKey } = await import("@dodok/shared");
    const { getRun } = await import("../src/modules/runs/store");
    const { getMessage } = await import("../src/modules/messages/service");
    const { session } = await ensureSession(
      app.db,
      { sessionKeyFor: dodokSessionKey },
      { conversationId: room.conversationId, agentId: scribe.id },
    );
    const sent = await buildInboundDeliver(app.db, {
      run: (await getRun(app.db, room.runId))!,
      trigger: { message: (await getMessage(app.db, room.messageId))! },
      session,
      needsPromptContext: true,
    });
    expect(sent.channelName).toBe(`${room.mark}-방`);
    expect(sent.groupDm).toBeUndefined();
    expect(sent.context.channelPrompt).toBe(`${room.mark} 지시`);
    expect(sent.context.participants.map((p) => p.handle).sort()).toEqual(["kai", "mia", "scribe"]);
  });

  it("다른 채널의 글과 자동화의 경고로 별칭을 알 수 없다", async () => {
    const elsewhere = await newChannel(app);
    const warnings = async (handle: string) =>
      automationWarnings(app.db, {
        workspaceId: app.workspaceId,
        channelId: elsewhere.id,
        bodyMd: `@${handle} 해 줘`,
      });
    const known = await warnings("비밀표시가나다별칭");
    const unknown = await warnings("없는별칭입니다");
    expect(known.map((w) => w.kind)).toEqual(unknown.map((w) => w.kind));
  });

  it("에이전트가 남긴 운영 기록에 채널이 실리지 않는다", async () => {
    const events = JSON.stringify(await app.db.select().from(opsEvents));
    expect(leaks(events, room)).toEqual([]);
  });

  it("내보낸 에이전트의 늦은 답은 조용히 저장하고 다른 에이전트를 깨우지 않는다", async () => {
    const helper = await newAgent(app, "helper");
    const add = async (agentId: string) =>
      app.db.insert(channelMembers).values({
        id: uuid(),
        channelId: room.channelId,
        memberType: "agent",
        memberId: agentId,
        joinedAt: new Date(),
      });
    const late = await newAgent(app, "late");
    await add(helper.id);
    await add(late.id);
    const { run } = await openRun(app, mia.id, {
      channel: { id: room.channelId } as never,
      agent: late,
      conversationId: room.conversationId,
    });
    await removeSeat(app, room.channelId, late.id);
    await app.orchestrator.onCanonical(
      {
        outboundId: uuid(),
        conversationId: room.conversationId,
        agentId: late.providerAgentId,
        sessionKey: run.sessionKey,
        text: "@helper 이어서 해 줘",
        attachmentIds: [],
        runId: run.id,
        ts: new Date().toISOString(),
      } as never,
      "openclaw",
      (await app.db.select().from(runs).where(eq(runs.id, run.id)))[0]!.connectionId!,
    );
    expect(await app.db.select().from(messages).where(eq(messages.runId, run.id))).toHaveLength(1);
    expect(await app.db.select().from(runs).where(eq(runs.agentId, helper.id))).toEqual([]);
  });

  it("내보낸 에이전트는 보낸 카드를 고치지 못한다", async () => {
    const t = await surfaceSetup();
    const card = await t.card();
    await t.db
      .update(channels)
      .set({ kind: "private" as never })
      .where(eq(channels.id, t.channelId));
    t.pass(2000);
    expect(await t.update(card.surfaceId, "$/done = 4")).toMatchObject({ surfaceId: card.surfaceId });
    await t.db
      .delete(channelMembers)
      .where(and(eq(channelMembers.channelId, t.channelId), eq(channelMembers.memberId, t.agentId)));
    t.pass(2000);
    await expect(t.update(card.surfaceId, "$/done = 5")).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("채널의 하루 실행 한도가 걸리고, 그 기록에 채널이 실리지 않는다", async () => {
    await app.db
      .update(channels)
      .set({ relayPolicy: { maxRelayTurns: 4, allowPairs: "all", dailyRunLimit: 1 } })
      .where(eq(channels.id, room.channelId));
    const message = await createUserMessage(app.db, app.bus, {
      conversationId: room.conversationId,
      authorId: mia.id,
      bodyMd: `<@a:${scribe.id}> 해 줘`,
      clientMsgId: uuid(),
    });
    const before = (await app.db.select().from(runs)).length;
    await app.services.router.routeMessage(message);
    expect(await app.db.select().from(runs)).toHaveLength(before);
    const limits = await app.db.select().from(opsEvents).where(eq(opsEvents.kind, "run_limit"));
    expect(limits).toHaveLength(1);
    expect(leaks(JSON.stringify(limits), room)).toEqual([]);
    const rows = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/orgs/default/ops/runs?days=7",
      headers: signedIn(owner),
    });
    expect(leaks(rows.body, room)).toEqual([]);
  });

  it("앞 버전에서 표시만 남은 채널은 고르기 전까지 공개 채널로 다룬다", async () => {
    const marked = await newChannel(app);
    await app.db.update(channels).set({ visibility: "private" }).where(eq(channels.id, marked.id));
    const [row] = await app.db.select().from(channels).where(eq(channels.id, marked.id));
    expect(row).toMatchObject({ kind: "channel", visibility: "private" });
    expect(await canReadChannel(app.db, { userId: kai.id }, row!)).toBe(true);
    expect(
      await app.db
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.id, marked.id), readableChannelSql(kai.id))),
    ).toHaveLength(1);
    const got = await app.fastify.inject({
      method: "GET",
      url: `/api/v1/orgs/default/channels/${marked.id}`,
      headers: signedIn(kai),
    });
    expect(got.json().channel).toMatchObject({ kind: "channel", visibility: "public" });
    // 고치는 요청이 표시를 지우지 않는다 — 지우면 물어볼 것이 사라진다
    for (const payload of [{ name: "새 이름" }, { name: "또 새 이름", visibility: "public" }]) {
      const res = await app.fastify.inject({
        method: "PATCH",
        url: `/api/v1/orgs/default/channels/${marked.id}`,
        headers: signedIn(kai),
        payload,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((await app.db.select().from(channels).where(eq(channels.id, marked.id)))[0]).toMatchObject({
        kind: "channel",
        visibility: "private",
      });
    }
  });
});
