/**
 * 확인 카드(제어 MCP 스펙 「확인 카드」 장) — 채널 안 에이전트의 쓰기는 그 런을 시킨 사람 본인이 허용해야 실행된다. 결정은 본인만·
 * allow-once 만, 10분 만료, 런이 끝나면 cancelled, 허용 때 역할을 다시 읽는다(Review Focus 2). 결정은 실제 wire(approval.resolve)로 한다
 */
import { one } from "../src/db/client";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  AGENT_BOARD_TOOLS,
  AGENT_DOCUMENT_TOOLS,
  type Approval,
  CONTROL_CONFIRM_TTL_BRIDGE_MS,
  CONTROL_TOOLS,
  type ControlResult,
  opensConfirmCard,
} from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { approvals, channels, memberships, messages, opsEvents } from "../src/db/schema";
import { getApprovalConnectionId } from "../src/modules/approvals/store";
import { addMember, getChannel } from "../src/modules/channels/service";
import { userHandle } from "../src/modules/control/confirm";
import { agentBoardHandlerFor, agentDocumentHandlerFor, handlerFor } from "../src/modules/control/handlers";
import { createAgentMessage, createUserMessage } from "../src/modules/messages/service";
import { getRun, insertRun, listRunEvents, updateRun } from "../src/modules/runs/store";
import { josa } from "../src/util/josa";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { errorOf, expectOk, newAgent, newChannel, openRun, pat } from "./helpers/control";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { connectWire, type WireClient } from "./helpers/wire";
import { channelConversation, seedConversation } from "./helpers/seed";

type Pending = { result: Promise<ControlResult>; settled(): boolean };

/** 부른 뒤 아직 끝나지 않았는지 볼 수 있게 감싼다 */
function track(result: Promise<ControlResult>): Pending {
  let done = false;
  void result.then(() => (done = true));
  return { result, settled: () => done };
}

/** 열린 확인 카드의 런 — 부르기 전부터 들어야 빠뜨리지 않는다 */
const openedCards = new Set<string>();
const waitingCards = new Map<string, () => void>();
function watchCards(app: App): void {
  app.bus.on("approval.requested", async ({ approval }) => {
    if (approval.kind !== "dodok_control" || approval.runId === undefined) return;
    openedCards.add(approval.runId);
    waitingCards.get(approval.runId)?.();
  });
}

/** 그 런의 확인 카드가 열릴 때까지 — 열기까지 질의가 많아 얼마나 걸릴지 모른다. 시간을 정해 되풀이해 읽지 않고 알림을 기다린다 */
async function cardOf(app: App, runId: string): Promise<Approval> {
  if (!openedCards.has(runId)) await new Promise<void>((resolve) => waitingCards.set(runId, resolve));
  const row = await one(
    app.db
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.runId, runId), eq(approvals.kind, "dodok_control"))),
  );
  const card = (
    await app.db.section(async () =>
      app.services.approvals.pendingForChannel((await getRun(app.db, runId))?.channelId ?? ""),
    )
  ).find((a) => a.id === row?.id);
  expect(card).toBeDefined();
  return card as Approval;
}

describe("확인 카드", () => {
  let app: App;
  let owner: string;
  let ownerHandle: string;
  let ownerToken: string;
  let mia: { id: string; token: string };
  let ada: { id: string; token: string };
  const sockets: WireClient[] = [];
  let clock = 0;

  beforeAll(async () => {
    app = await bootTestApp(
      {},
      { adapters: [new FakeAdapter()], limitClock: () => clock, privateChannels: false },
    );
    watchCards(app);
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = app.ownerUserId;
    ownerHandle = (await userHandle(app.db, owner)) ?? "";
    ({ token: ownerToken } = await login(app));
    mia = await userWithRole(app, "mia", "member");
    ada = await userWithRole(app, "ada", "admin");
  });
  beforeEach(() => {
    clock += 60_000;
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });
  afterAll(async () => {
    await app.close();
  });

  const wire = async (token: string) => {
    const socket = await connectWire(app, token);
    sockets.push(socket);
    return socket;
  };
  const decide = async (token: string, approvalId: string, decision: string) =>
    (await wire(token)).emitWithAck("approval.resolve", { approvalId, decision } as never);

  it("비공개 채널을 만드는 길이 닫혀 있으면 카드를 띄우지 않고 거절한다 — 공개로 대신 만들지 말고 알리라고 한다", async () => {
    const { run, principal } = await openRun(app, owner);
    const channelCount = async () => (await app.db.select({ id: channels.id }).from(channels)).length;
    const before = await channelCount();
    const result = await app.control.call(principal, "create_channel", {
      name: "급여",
      visibility: "private",
    });
    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    const message = result.ok ? "" : result.error.message;
    expect(message).toContain("공개 채널로 대신 만들지 말고 요청한 사람에게 알리세요");
    expect(message).toContain("그룹 DM");
    expect(await app.db.select().from(approvals).where(eq(approvals.runId, run.id))).toEqual([]);
    expect(await channelCount()).toBe(before);
    // 앞 버전의 러너와 플러그인은 공개도 적어 보낸다 — 그것은 전처럼 카드로 간다
    const call = track(app.control.call(principal, "create_channel", { name: "공개", visibility: "public" }));
    const card = await cardOf(app, run.id);
    expect(await decide(ownerToken, card.id, "deny")).toMatchObject({ ok: true });
    expect(await call.result).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(await channelCount()).toBe(before);
  });

  it("에이전트 주체의 쓰기는 카드를 연다 — 시킨 사람·allow-once·deny 만, 연결 없음, 런은 awaiting_approval, 호출은 기다린다", async () => {
    const { channel, agent, run, principal } = await openRun(app, owner);
    const requested = vi.fn();
    const off = app.bus.on("approval.requested", requested);
    const call = track(
      app.control.call(principal, "update_channel", { channelId: channel.id, name: "새이름" }),
    );
    const card = await cardOf(app, run.id);
    off();
    expect(card).toMatchObject({
      kind: "dodok_control",
      status: "pending",
      requestedBy: owner,
      runId: run.id,
      agentId: agent.id,
      channelId: channel.id,
      toolName: "update_channel",
      allowedDecisions: ["allow-once", "deny"],
      title: `@${agent.handle} ${josa(agent.handle, "이", "가")} #${channel.name}의 이름과 주제를 변경하려 합니다`,
      description: "이름: 새이름",
    });
    expect(Date.parse(card.expiresAt) - Date.parse(card.createdAt)).toBe(600_000);
    expect(await getApprovalConnectionId(app.db, card.id)).toBeNull();
    expect(requested).toHaveBeenCalledWith({ approval: card });
    await vi.waitFor(async () => expect((await getRun(app.db, run.id))?.status).toBe("awaiting_approval"));
    expect(call.settled()).toBe(false);
    expect((await getChannel(app.db, channel.id))?.name).toBe(channel.name);

    // 본인이 허용 → 실행, 런은 대기 직전(tool)으로
    const ack = await decide(ownerToken, card.id, "allow-once");
    expect(ack).toMatchObject({ ok: true });
    expect(expectOk(await call.result)).toMatchObject({ channel: { id: channel.id, name: "새이름" } });
    expect((await getRun(app.db, run.id))?.status).toBe("tool");
    expect(await one(app.db.select().from(approvals).where(eq(approvals.id, card.id)))).toMatchObject({
      status: "allowed",
      decision: "allow-once",
      decidedBy: owner,
    });
    const notice = (
      await app.db
        .select()
        .from(messages)
        .where(and(eq(messages.channelId, channel.id), eq(messages.kind, "system")))
    ).at(-1);
    expect(notice?.bodyMd).toMatch(
      new RegExp(
        `^@${ownerHandle}의 요청으로 @${agent.handle} ${josa(agent.handle, "이", "가")} 채널 이름과 주제를 변경했습니다$`,
      ),
    );
    const event = await one(
      app.db
        .select()
        .from(opsEvents)
        .where(
          and(eq(opsEvents.kind, "control_change"), eq(opsEvents.key, `control:update_channel:${owner}`)),
        ),
    );
    expect(event?.detail).toEqual({
      userId: owner,
      via: "agent",
      agentId: agent.id,
      tool: "update_channel",
      channelId: channel.id,
      targetAgentId: null,
    });
    expect((await listRunEvents(app.db, run.id, 0)).map((e) => e.type)).toEqual(
      expect.arrayContaining(["APPROVAL_REQUESTED", "APPROVAL_RESOLVED"]),
    );
  });

  it("카드 기한 — OpenClaw(브리지) 주체는 5분, 러너 주체는 10분", async () => {
    const bridge = await openRun(app, owner);
    const runner = await openRun(app, owner);
    const calls = [
      track(
        app.control.call({ ...bridge.principal, bridge: true }, "update_channel", {
          channelId: bridge.channel.id,
          name: "브리지기한",
        }),
      ),
      track(
        app.control.call(runner.principal, "update_channel", {
          channelId: runner.channel.id,
          name: "러너기한",
        }),
      ),
    ];
    const ttl = (c: Approval) => Date.parse(c.expiresAt) - Date.parse(c.createdAt);
    const bridgeCard = await cardOf(app, bridge.run.id);
    const runnerCard = await cardOf(app, runner.run.id);
    expect(ttl(bridgeCard)).toBe(CONTROL_CONFIRM_TTL_BRIDGE_MS);
    expect(ttl(bridgeCard)).toBe(300_000);
    expect(ttl(runnerCard)).toBe(600_000);
    // 카드를 닫아 호출이 매달리지 않게 한다
    await decide(ownerToken, bridgeCard.id, "deny");
    await decide(ownerToken, runnerCard.id, "deny");
    await Promise.all(calls.map((c) => c.result));
  });

  it("결정은 시킨 사람 본인만 — 남(admin)의 결정은 FORBIDDEN 이고 카드는 그대로, 「항상 허용」은 VALIDATION", async () => {
    const { channel, run, principal } = await openRun(app, owner);
    const call = track(app.control.call(principal, "update_channel", { channelId: channel.id, name: "x" }));
    const card = await cardOf(app, run.id);
    expect(await decide(ada.token, card.id, "allow-once")).toEqual({
      ok: false,
      error: { code: "FORBIDDEN", message: "이 확인은 요청한 사람만 할 수 있습니다" },
    });
    expect(await decide(ownerToken, card.id, "allow-always")).toMatchObject({
      ok: false,
      error: { code: "VALIDATION" },
    });
    expect((await one(app.db.select().from(approvals).where(eq(approvals.id, card.id))))?.status).toBe(
      "pending",
    );
    expect(call.settled()).toBe(false);

    // 본인의 거절 → 호출은 FORBIDDEN 「@owner 가 거절했습니다」, 아무것도 안 바뀐다
    expect(await decide(ownerToken, card.id, "deny")).toMatchObject({ ok: true });
    expect(errorOf(await call.result)).toEqual({
      code: "FORBIDDEN",
      message: `@${ownerHandle} ${josa(ownerHandle, "이", "가")} 거절했습니다`,
    });
    expect((await getChannel(app.db, channel.id))?.name).toBe(channel.name);
    expect(await one(app.db.select().from(approvals).where(eq(approvals.id, card.id)))).toMatchObject({
      status: "denied",
      decidedBy: owner,
    });
  });

  it("member 가 시킨 런의 카드는 그 member 가 결정한다 — wire 가 admin 을 요구하지 않는다", async () => {
    const { channel, run, principal } = await openRun(app, mia.id, {
      channel: await newChannel(app, { members: [mia.id] }),
    });
    const call = track(
      app.control.call(principal, "update_channel", { channelId: channel.id, topic: "mia 의 주제" }),
    );
    const card = await cardOf(app, run.id);
    expect(card.requestedBy).toBe(mia.id);
    expect(await decide(ownerToken, card.id, "allow-once")).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(await decide(mia.token, card.id, "allow-once")).toMatchObject({ ok: true });
    expectOk(await call.result);
    expect((await getChannel(app.db, channel.id))?.topic).toBe("mia 의 주제");
  });

  it("Review Focus 2 — 기다리는 사이 시킨 사람이 강등되면 허용해도 FORBIDDEN, 아무것도 안 바뀐다", async () => {
    const boss = await userWithRole(app, `boss${uuid().slice(0, 4)}`, "admin");
    const { channel, run, principal } = await openRun(app, boss.id);
    const call = track(
      app.control.call(principal, "set_channel_prompt", { channelId: channel.id, prompt: "새 규칙" }),
    );
    const card = await cardOf(app, run.id);
    expect(card.description).toBe("새 채널 프롬프트: 새 규칙");
    await app.db.update(memberships).set({ role: "member" }).where(eq(memberships.userId, boss.id));
    expect(await decide(boss.token, card.id, "allow-once")).toMatchObject({ ok: true });
    expect(errorOf(await call.result)).toEqual({
      code: "FORBIDDEN",
      message: `이 일은 admin 이상만 할 수 있습니다(요청한 사람: @${await userHandle(app.db, boss.id)}, member)`,
    });
    expect((await getChannel(app.db, channel.id))?.prompt).toBeUndefined();
    const system = await app.db
      .select()
      .from(messages)
      .where(and(eq(messages.channelId, channel.id), eq(messages.kind, "system")));
    expect(system).toEqual([]);
  });

  it("Review Focus 2 — 기다리는 사이 런이 끝나면 카드는 cancelled, 호출은 EXPIRED(오케스트레이터 런 종료 배선)", async () => {
    const { channel, run, principal } = await openRun(app, owner);
    const call = track(
      app.control.call(principal, "update_channel", { channelId: channel.id, name: "끝난런" }),
    );
    const card = await cardOf(app, run.id);
    await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
    expect((await getRun(app.db, run.id))?.status).toBe("aborted");
    expect(errorOf(await call.result)).toEqual({
      code: "EXPIRED",
      message: expect.stringMatching(/^실행이 끝나 확인 카드가 닫혔습니다\. 바뀐 것은 없습니다/),
    });
    expect(await one(app.db.select().from(approvals).where(eq(approvals.id, card.id)))).toMatchObject({
      status: "cancelled",
      reason: "run-aborted",
    });
    // 종료 전에 닫아 타임라인에 남는다
    expect((await listRunEvents(app.db, run.id, 0)).map((e) => e.type)).toContain("APPROVAL_RESOLVED");
    expect((await getChannel(app.db, channel.id))?.name).toBe(channel.name);
    // 끝난 런에는 새 카드를 열지 않는다
    expect(
      errorOf(await app.control.call(principal, "update_channel", { channelId: channel.id, name: "y" })).code,
    ).toBe("NOT_FOUND");
  });

  it("카드 출처 — 시킨 사람과 시작한 글, 끝난 런의 이름으로 온 릴레이 글이면 주의 줄", async () => {
    const channel = await newChannel(app, { members: [mia.id] });
    const a = await newAgent(app);
    const ops = await newAgent(app);
    for (const agent of [a, ops])
      await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const origin = await createUserMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      authorId: mia.id,
      bodyMd: `@${a.handle} 채널 주제 좀 정리해 줘`,
      clientMsgId: `l2-${channel.id}`,
    });
    const runOf = async (agentId: string, triggerMessageId: string, requestedBy: string) =>
      insertRun(app.db, {
        channelId: channel.id,
        conversationId: await channelConversation(app.db, channel.id),
        agentId,
        triggerKind: "mention",
        triggerMessageId,
        rootMessageId: origin.id,
        relayDepth: 0,
        sessionKey: `agent:${agentId}:dodok:channel:${await channelConversation(app.db, channel.id)}`,
        connectionId: FAKE_GATEWAY_ID,
        requestedBy,
        createdAt: new Date(),
      });
    // a 의 런은 끝났고, a 의 글은 그 뒤에 왔다
    const first = await runOf(a.id, origin.id, mia.id);
    await updateRun(app.db, first.id, { status: "done", endedAt: new Date(Date.now() - 60_000) });
    const relayed = await createAgentMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      agentId: a.id,
      runId: first.id,
      externalId: `o-${first.id}`,
      bodyMd: `@${ops.handle} 주제 바꿔`,
    });
    const second = await updateRun(app.db, (await runOf(ops.id, relayed.id, mia.id)).id, { status: "tool" });
    const call = track(
      app.control.call(
        { userId: mia.id, via: "agent", agentId: ops.id, runId: second.id },
        "update_channel",
        { channelId: channel.id, topic: "정리" },
      ),
    );
    const card = await cardOf(app, second.id);
    expect(card.detail?.split("\n")).toEqual([
      "요청한 사람: @mia",
      `주의: @${a.handle} 의 글은 그 실행이 끝난 뒤에 왔습니다. 직접 요청한 일인지 확인하세요`,
      `시작한 글: @mia · #${channel.name} · ${origin.seq}번째 글 「@${a.handle} 채널 주제 좀 정리해 줘」`,
      `릴레이: @${a.handle}`,
    ]);
    expect(await decide(mia.token, card.id, "deny")).toMatchObject({ ok: true });
    expect(errorOf(await call.result).code).toBe("FORBIDDEN");
  });

  it("카드 출처 — 앞 런이 열린 채 쓴 릴레이 글이면 릴레이 줄만, 주의 줄 없음", async () => {
    const channel = await newChannel(app, { members: [mia.id] });
    const a = await newAgent(app);
    const ops = await newAgent(app);
    for (const agent of [a, ops])
      await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
    const origin = await createUserMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      authorId: mia.id,
      bodyMd: `@${a.handle} 주제 정리 부탁`,
      clientMsgId: `relay-ok-${channel.id}`,
    });
    const runOf = async (agentId: string, triggerMessageId: string) =>
      insertRun(app.db, {
        channelId: channel.id,
        conversationId: await channelConversation(app.db, channel.id),
        agentId,
        triggerKind: "mention",
        triggerMessageId,
        rootMessageId: origin.id,
        relayDepth: 0,
        sessionKey: `agent:${agentId}:dodok:channel:${await channelConversation(app.db, channel.id)}`,
        connectionId: FAKE_GATEWAY_ID,
        requestedBy: mia.id,
        createdAt: new Date(),
      });
    // a 의 런이 열려 있을 때 글을 쓰고, 그 뒤에 끝났다
    const first = await updateRun(app.db, (await runOf(a.id, origin.id)).id, { status: "tool" });
    const relayed = await createAgentMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      agentId: a.id,
      runId: first.id,
      externalId: `o-${first.id}`,
      bodyMd: `@${ops.handle} 주제 바꿔`,
    });
    await updateRun(app.db, first.id, {
      status: "done",
      endedAt: new Date(Date.parse(relayed.createdAt) + 1_000),
    });
    const second = await updateRun(app.db, (await runOf(ops.id, relayed.id)).id, { status: "tool" });
    const call = track(
      app.control.call(
        { userId: mia.id, via: "agent", agentId: ops.id, runId: second.id },
        "update_channel",
        { channelId: channel.id, topic: "정리" },
      ),
    );
    const card = await cardOf(app, second.id);
    expect(card.detail?.split("\n")).toEqual([
      "요청한 사람: @mia",
      `시작한 글: @mia · #${channel.name} · ${origin.seq}번째 글 「@${a.handle} 주제 정리 부탁」`,
      `릴레이: @${a.handle}`,
    ]);
    expect(await decide(mia.token, card.id, "deny")).toMatchObject({ ok: true });
    expect(errorOf(await call.result).code).toBe("FORBIDDEN");
  });

  it("허용 뒤 상태를 다시 본다 — 런은 채널 A, 도구는 채널 B, 기다리는 사이 B 가 보관되면 CHANNEL_ARCHIVED, 아무것도 안 바뀐다", async () => {
    const { channel: home, run, principal } = await openRun(app, owner);
    const target = await newChannel(app);
    const call = track(
      app.control.call(principal, "update_channel", { channelId: target.id, name: "보관뒤이름" }),
    );
    const card = await cardOf(app, run.id);
    // B 의 보관은 B 의 런만 멈춘다 — A 의 런과 카드는 산다
    const archived = await app.fastify.inject({
      method: "POST",
      url: `/api/v1/channels/${target.id}/archive`,
      headers: { authorization: `Bearer ${ada.token}` },
    });
    expect(archived.statusCode).toBe(200);
    expect((await one(app.db.select().from(approvals).where(eq(approvals.id, card.id))))?.status).toBe(
      "pending",
    );
    expect(await decide(ownerToken, card.id, "allow-once")).toMatchObject({ ok: true });
    expect(errorOf(await call.result)).toEqual({ code: "CHANNEL_ARCHIVED", message: "보관된 채널입니다" });
    expect((await getChannel(app.db, target.id))?.name).toBe(target.name);
    for (const channelId of [home.id, target.id]) {
      const system = await app.db
        .select()
        .from(messages)
        .where(and(eq(messages.channelId, channelId), eq(messages.kind, "system")));
      expect(system).toEqual([]);
    }
  });

  it("wire 결정 — 소켓이 붙은 채 시킨 사람이 비활성화되면 FORBIDDEN, 카드는 그대로", async () => {
    const leaver = await userWithRole(app, `leaver${uuid().slice(0, 4)}`, "member");
    const { channel, run, principal } = await openRun(app, leaver.id, {
      channel: await newChannel(app, { members: [leaver.id] }),
    });
    const socket = await wire(leaver.token);
    const call = track(
      app.control.call(principal, "update_channel", { channelId: channel.id, topic: "떠남" }),
    );
    const card = await cardOf(app, run.id);
    await app.db
      .update(memberships)
      .set({ deactivatedAt: new Date() })
      .where(eq(memberships.userId, leaver.id));
    expect(
      await socket.emitWithAck("approval.resolve", { approvalId: card.id, decision: "allow-once" } as never),
    ).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "워크스페이스 멤버가 아닙니다" } });
    expect((await one(app.db.select().from(approvals).where(eq(approvals.id, card.id))))?.status).toBe(
      "pending",
    );
    expect(call.settled()).toBe(false);
    expect((await getChannel(app.db, channel.id))?.topic).toBeUndefined();
    await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
    expect(errorOf(await call.result).code).toBe("EXPIRED");
  });

  it("사건은 같은 사람·같은 도구만 묶이고, 묶여도 앞 기록의 에이전트·채널이 남지 않는다", async () => {
    const eventsOf = async (userId: string) =>
      app.db
        .select()
        .from(opsEvents)
        .where(
          and(eq(opsEvents.kind, "control_change"), eq(opsEvents.key, `control:update_channel:${userId}`)),
        );
    const before = (await eventsOf(owner)).at(0)?.count ?? 0;
    // 에이전트 주체(owner 가 시킨 런)가 채널 A 를 바꾼다
    const { channel: a, run, principal } = await openRun(app, owner);
    const call = track(app.control.call(principal, "update_channel", { channelId: a.id, name: "r1-a" }));
    const card = await cardOf(app, run.id);
    expect(await decide(ownerToken, card.id, "allow-once")).toMatchObject({ ok: true });
    expectOk(await call.result);
    // 같은 사람이 개인 토큰으로 채널 B 를 바꾼다 — 같은 줄로 묶이되 agentId 는 남지 않는다
    const b = await newChannel(app);
    expectOk(await app.control.call(pat(owner), "update_channel", { channelId: b.id, name: "r1-b" }));
    const ownerRows = await eventsOf(owner);
    expect(ownerRows).toHaveLength(1);
    expect(ownerRows[0]?.count).toBe(before + 2);
    expect(ownerRows[0]?.detail).toEqual({
      userId: owner,
      via: "pat",
      agentId: null,
      tool: "update_channel",
      channelId: b.id,
      targetAgentId: null,
    });
    // 다른 사람의 변경은 다른 줄 — owner 의 줄은 그대로
    const c = await newChannel(app);
    expectOk(await app.control.call(pat(ada.id), "update_channel", { channelId: c.id, name: "r1-c" }));
    expect(await eventsOf(owner)).toEqual(ownerRows);
    const adaRows = await eventsOf(ada.id);
    expect(adaRows).toHaveLength(1);
    expect(adaRows[0]?.detail).toEqual({
      userId: ada.id,
      via: "pat",
      agentId: null,
      tool: "update_channel",
      channelId: c.id,
      targetAgentId: null,
    });
  });

  describe("제어 변경 메시지의 자리 — 세션(채널 세션 스펙 「누가 답하나」 절)", () => {
    const ago = (ms: number) => new Date(Date.now() - ms);
    const noticesIn = async (conversationId: string) =>
      (
        await app.db
          .select({ bodyMd: messages.bodyMd })
          .from(messages)
          .where(and(eq(messages.conversationId, conversationId), eq(messages.kind, "system")))
      ).map((m) => m.bodyMd);
    const allowed = async (run: { id: string }, result: Promise<ControlResult>) => {
      const card = await cardOf(app, run.id);
      expect(await decide(ownerToken, card.id, "allow-once")).toMatchObject({ ok: true });
      return expectOk(await result);
    };

    it("채널 X 의 런(세션 A)이 X 를 바꾸면 메시지는 A — 더 최근에 활동한 세션 B 가 아니라", async () => {
      const channel = await newChannel(app);
      const a = await seedConversation(app.db, channel.id, { title: "A", createdAt: ago(60_000) });
      const b = await seedConversation(app.db, channel.id, { title: "B" });
      const { run, principal } = await openRun(app, owner, { channel, conversationId: a });
      await allowed(
        run,
        app.control.call(principal, "update_channel", { channelId: channel.id, name: "x-새" }),
      );
      expect(await noticesIn(a)).toEqual([expect.stringContaining("채널 이름과 주제를 변경했습니다")]);
      expect(await noticesIn(b)).toEqual([]);
    });

    it("다른 채널 Y 를 바꾸면 Y 의 최근 열린 세션, Y 에 열린 세션이 없으면 메시지 없이 운영 사건만", async () => {
      const { run, principal, channel: x } = await openRun(app, owner);
      const y = await newChannel(app);
      const older = await seedConversation(app.db, y.id, { title: "옛", createdAt: ago(60_000) });
      const recent = await seedConversation(app.db, y.id, { title: "새" });
      await allowed(run, app.control.call(principal, "update_channel", { channelId: y.id, name: "y-새" }));
      expect(await noticesIn(recent)).toEqual([expect.stringContaining("채널 이름과 주제를 변경했습니다")]);
      expect(await noticesIn(older)).toEqual([]);
      expect(await noticesIn(await channelConversation(app.db, x.id))).toEqual([]);

      // cardOf 는 그 런의 첫 카드를 찾는다 — 둘째 변경은 다른 런으로
      const second = await openRun(app, owner);
      const z = await newChannel(app);
      await allowed(
        second.run,
        app.control.call(second.principal, "update_channel", { channelId: z.id, name: "z-새" }),
      );
      expect(await app.db.select().from(messages).where(eq(messages.channelId, z.id))).toEqual([]);
      expect(
        (
          await one(
            app.db
              .select()
              .from(opsEvents)
              .where(
                and(
                  eq(opsEvents.kind, "control_change"),
                  eq(opsEvents.key, `control:update_channel:${owner}`),
                ),
              ),
          )
        )?.detail,
      ).toMatchObject({ channelId: z.id });
    });
  });
});

describe("확인 카드 — 만료", () => {
  let app: App;

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], controlConfirmTtlMs: 150 });
  });
  afterAll(async () => {
    await app.close();
  });

  it("기한이 지나면 카드는 expired, 호출은 EXPIRED, 런은 대기 직전 상태로", async () => {
    const { channel, run, principal } = await openRun(app, app.ownerUserId);
    const result = await app.control.call(principal, "update_channel", {
      channelId: channel.id,
      name: "늦음",
    });
    expect(errorOf(result)).toEqual({
      code: "EXPIRED",
      message: expect.stringMatching(/^확인 카드를 제때 누르지 않아 만료되었습니다\. 바뀐 것은 없습니다/),
    });
    const card = await one(app.db.select().from(approvals).where(eq(approvals.runId, run.id)));
    expect(card).toMatchObject({ kind: "dodok_control", status: "expired", reason: "timeout" });
    expect((await getRun(app.db, run.id))?.status).toBe("tool");
    expect((await getChannel(app.db, channel.id))?.name).toBe(channel.name);
  });
});

describe("확인 카드 — 재시작", () => {
  let app: App;

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()] });
  });
  afterAll(async () => {
    await app.close();
  });

  it("이 프로세스가 기다리지 않는 카드(재시작 전에 연 것)도 recoverOnBoot 가 런을 닫을 때 cancelled", async () => {
    const { channel, agent, run } = await openRun(app, app.ownerUserId);
    const createdAt = new Date();
    // 확인 서비스를 거치지 않고 행만 연다 — 재시작 전 프로세스가 열고 사라진 카드
    const card = await app.db.section(async () =>
      app.services.approvals.openControl({
        runId: run.id,
        channelId: channel.id,
        conversationId: await channelConversation(app.db, channel.id),
        agentId: agent.id,
        requestedBy: app.ownerUserId,
        toolName: "update_channel",
        title: "재시작 전 카드",
        createdAt,
        expiresAt: new Date(createdAt.getTime() + 600_000),
      }),
    );
    expect((await one(app.db.select().from(approvals).where(eq(approvals.id, card.id))))?.status).toBe(
      "pending",
    );
    await app.orchestrator.recoverOnBoot();
    expect((await getRun(app.db, run.id))?.status).not.toBe("tool");
    expect(await one(app.db.select().from(approvals).where(eq(approvals.id, card.id)))).toMatchObject({
      status: "cancelled",
      reason: "run-aborted",
    });
    expect(
      (await app.db.section(async () => app.services.approvals.pendingForChannel(channel.id))).map(
        (a) => a.id,
      ),
    ).not.toContain(card.id);
  });
});

it("카드를 여는 처리기의 도구에는 shared 의 표시가 있다 — 플러그인이 그 표시로 직접 부를 도구를 고른다", () => {
  const handlers = [
    ...CONTROL_TOOLS.map((tool) => ({ tool, handler: handlerFor(tool) })),
    ...AGENT_BOARD_TOOLS.map((tool) => ({ tool, handler: agentBoardHandlerFor(tool) })),
    ...AGENT_DOCUMENT_TOOLS.map((tool) => ({ tool, handler: agentDocumentHandlerFor(tool.name) })),
  ];
  for (const { tool, handler } of handlers) {
    const opens = ("access" in tool && tool.access === "write") || handler?.confirms !== undefined;
    expect(opensConfirmCard(tool), tool.name).toBe(opens);
  }
});
