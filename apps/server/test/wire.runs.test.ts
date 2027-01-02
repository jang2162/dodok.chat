import { isClosed, inOrg } from "./helpers/db";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  type Agent,
  type Message,
  Run,
  type RunEvent,
  type RunEventBody,
  RunEventsReplayResult,
  type RunState,
  WIRE_PROTOCOL,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { messages as messagesTable } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, type ChannelRecord, createChannel } from "../src/modules/channels/service";
import { createAgentMessage } from "../src/modules/messages/service";
import { appendRunEvent, getRun, insertRun, listOpenRuns } from "../src/modules/runs/store";
import { bootTestApp, login } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { channelConversation, seedWorkspace, sendTarget } from "./helpers/seed";
import { connectWire, openWire, recordEvents, type WireClient, waitFor } from "./helpers/wire";

describe("wire 런 핸들러·REST 런 조회 (앱 부팅, FakeAdapter 배선)", () => {
  let app: App;
  let adapter: FakeAdapter;
  let token: string;
  let headers: { cookie: string };
  let channel: ChannelRecord;
  let dev: Agent;
  const sockets: WireClient[] = [];
  let n = 0;

  beforeAll(async () => {
    adapter = new FakeAdapter();
    app = await bootTestApp({}, { adapters: [adapter] });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    ({ cookie: token, headers } = await login(app));
    channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "runs",
    });
    dev = await createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: "dev",
      handle: "dev",
      name: "Dev",
    });
    await addMember(app.db, channel.id, { memberType: "agent", memberId: dev.id }, app.logger);
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });
  afterAll(async () => {
    await app.close();
  });

  const connect = async () => {
    const socket = await connectWire(app, token);
    sockets.push(socket);
    const res = await socket.emitWithAck("channel.subscribe", { channelId: channel.id });
    if (!res.ok) throw new Error(res.error.code);
    return socket;
  };

  /** @dev 멘션 → 라우터 → 오케스트레이터 → send 까지 확인하고 그 런을 돌려준다 */
  async function mentionDev(socket: WireClient): Promise<RunState> {
    const queued = waitFor(socket, "run.state", (p) => p.run.status === "queued" && p.run.agentId === dev.id);
    const sent = await socket.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: `m-${++n}`,
      bodyMd: "@dev 부탁",
    });
    if (!sent.ok) throw new Error(sent.error.code);
    const { run } = await queued;
    await vi.waitFor(async () => expect((await getRun(app.db, run.id))?.providerRunId).toBe(run.id));
    expect(adapter.calls.send.find((s) => s.runId === run.id)).toMatchObject({
      kind: "message",
      agentId: "dev",
      message: { id: sent.data.message.id },
    });
    return run;
  }

  it("run.state 는 rootMessageId·triggerMessageId 를 싣는다", async () => {
    const socket = await connect();
    const run = await mentionDev(socket);
    const root = (await getRun(app.db, run.id))?.rootMessageId;
    expect(root).toBeDefined();
    expect(run.rootMessageId).toBe(root);
    expect(run.triggerMessageId).toBe(root);
    // 다음 시험의 멘션이 이 런 뒤에 줄 서지 않게 닫는다
    const aborted = waitFor(socket, "run.state", (p) => p.run.id === run.id && p.run.status === "aborted");
    await socket.emitWithAck("run.abort", { runId: run.id });
    await aborted;
  });

  it("실시간 message.created 의 에이전트 글에 runRoot", async () => {
    const socket = await connect();
    const conversationId = await channelConversation(app.db, channel.id);
    const rootId = uuid();
    const source = await insertRun(app.db, {
      channelId: channel.id,
      conversationId,
      agentId: dev.id,
      triggerKind: "mention",
      triggerMessageId: rootId,
      rootMessageId: rootId,
      relayDepth: 0,
      sessionKey: `agent:dev:dodok:channel:${conversationId}`,
      createdAt: new Date(),
    });
    const externalId = `root-${++n}`;
    const created = waitFor(socket, "message.created", (p) => p.message.externalId === externalId);
    await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId: dev.id,
      runId: source.id,
      externalId,
      bodyMd: "답",
    });
    expect((await created).message.runRoot).toEqual({
      runId: source.id,
      agentId: dev.id,
      rootMessageId: rootId,
      triggerMessageId: rootId,
    });
  });

  it("run.abort — ack null, adapter.calls.abort 에 남고 run.state aborted 팬아웃", async () => {
    const socket = await connect();
    const run = await mentionDev(socket);
    const aborted = waitFor(socket, "run.state", (p) => p.run.id === run.id && p.run.status === "aborted");

    expect(await socket.emitWithAck("run.abort", { runId: run.id })).toEqual({ ok: true, data: null });
    expect(adapter.calls.abort).toContainEqual({
      runId: run.id,
      sessionKey: `agent:dev:dodok:channel:${await channelConversation(app.db, channel.id)}`,
    });
    await aborted;
    expect((await getRun(app.db, run.id))?.status).toBe("aborted");

    expect(await socket.emitWithAck("run.abort", { runId: uuid() })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
  });

  it("run.events.replay { afterSeq } — RUN_QUEUED 부터, afterSeq 뒤의 이벤트만, run 은 RunState", async () => {
    const socket = await connect();
    const run = await mentionDev(socket);
    try {
      const all = await socket.emitWithAck("run.events.replay", { runId: run.id, afterSeq: 0 });
      if (!all.ok) throw new Error(all.error.code);
      const replay = RunEventsReplayResult.parse(all.data);
      expect(replay.events[0]).toMatchObject({ type: "RUN_QUEUED", seq: 1, runId: run.id, position: 0 });
      expect(replay.run).toMatchObject({
        id: run.id,
        channelId: channel.id,
        agentId: dev.id,
        status: "queued",
      });
      expect(all.data.run).not.toHaveProperty("sessionKey");

      // 기본 afterSeq 0 과 같다
      expect(await socket.emitWithAck("run.events.replay", { runId: run.id } as never)).toEqual(all);

      adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
      await vi.waitFor(async () => expect((await getRun(app.db, run.id))?.status).toBe("streaming"));
      const after = await socket.emitWithAck("run.events.replay", { runId: run.id, afterSeq: 1 });
      if (!after.ok) throw new Error(after.error.code);
      expect(after.data.events.length).toBeGreaterThan(0);
      expect(after.data.events.every((e) => e.seq > 1)).toBe(true);
      expect(after.data.events.map((e) => e.type)).toContain("RUN_STARTED");
      expect(after.data.run.status).toBe("streaming");

      expect(await socket.emitWithAck("run.events.replay", { runId: uuid(), afterSeq: 0 })).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
    } finally {
      await socket.emitWithAck("run.abort", { runId: run.id });
    }
  });

  it("component.interact — ack { interactionId }, message.updated 팬아웃, interaction 런 send, 재클릭 CONSUMED", async () => {
    const socket = await connect();
    const source = await insertRun(app.db, {
      channelId: channel.id,
      conversationId: await channelConversation(app.db, channel.id),
      agentId: dev.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `agent:dev:dodok:channel:${await channelConversation(app.db, channel.id)}`,
      createdAt: new Date(),
    });
    const card = await createAgentMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      agentId: dev.id,
      runId: source.id,
      externalId: `card-${++n}`,
      bodyMd: "진행할까요?",
      components: { blocks: [{ type: "actions", items: [{ type: "button", id: "go", label: "진행" }] }] },
    });
    const componentId = card.components?.id ?? "";
    const updated = waitFor(socket, "message.updated", (p) => p.message.id === card.id);

    const res = await socket.emitWithAck("component.interact", {
      messageId: card.id,
      componentId,
      itemId: "go",
      values: {},
    });
    expect(res).toEqual({ ok: true, data: { interactionId: expect.any(String) } });
    expect((await updated).message.componentState?.consumed).toEqual(["go"]);

    await vi.waitFor(() =>
      expect(
        adapter.calls.send.find((s) => s.kind === "interaction" && s.message.id === card.id),
      ).toBeDefined(),
    );
    const delivery = adapter.calls.send.find((s) => s.kind === "interaction" && s.message.id === card.id);
    expect(delivery).toMatchObject({ agentId: "dev", message: { author: { type: "user" } } });
    expect(delivery?.message.text).toContain(`component=${componentId} item=go`);
    const interactionRun = await getRun(app.db, delivery?.runId ?? "");
    expect(interactionRun).toMatchObject({
      triggerKind: "interaction",
      rootMessageId: card.id,
      relayDepth: 0,
    });

    expect(
      await socket.emitWithAck("component.interact", {
        messageId: card.id,
        componentId,
        itemId: "go",
        values: {},
      }),
    ).toMatchObject({ ok: false, error: { code: "CONSUMED" } });
    expect(
      await socket.emitWithAck("component.interact", {
        messageId: uuid(),
        componentId,
        itemId: "go",
        values: {},
      }),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });

    await socket.emitWithAck("run.abort", { runId: interactionRun?.id ?? "" });
  });

  it("상호작용 기록은 message.updated·새 구독 ack·REST 재조회 셋 다에 실린다 — reusable 카드도 누를 때마다 방송", async () => {
    const socket = await connect();
    const source = await insertRun(app.db, {
      channelId: channel.id,
      conversationId: await channelConversation(app.db, channel.id),
      agentId: dev.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `agent:dev:dodok:channel:${await channelConversation(app.db, channel.id)}`,
      createdAt: new Date(),
    });
    const externalId = `card-${++n}`;
    const created = waitFor(socket, "message.created", (p) => p.message.externalId === externalId);
    const card = await createAgentMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      agentId: dev.id,
      runId: source.id,
      externalId,
      bodyMd: "몇 번이든 눌러도 됩니다",
      components: {
        reusable: true,
        blocks: [{ type: "actions", items: [{ type: "button", id: "go", label: "진행" }] }],
      },
    });
    expect((await created).message.interactions).toEqual([]);
    const click = { messageId: card.id, componentId: card.components?.id ?? "", itemId: "go", values: {} };

    try {
      // ② message.updated — 누를 때마다 한 번씩, 결과 줄이 1 → 2 로 는다
      const first = waitFor(socket, "message.updated", (p) => p.message.id === card.id);
      const firstAck = await socket.emitWithAck("component.interact", click);
      if (!firstAck.ok) throw new Error(firstAck.error.code);
      expect((await first).message.interactions).toMatchObject([{ itemId: "go", userId: app.ownerUserId }]);
      const second = waitFor(socket, "message.updated", (p) => p.message.id === card.id);
      const secondAck = await socket.emitWithAck("component.interact", click);
      if (!secondAck.ok) throw new Error(secondAck.error.code);
      const updated = (await second).message;
      expect(updated.interactions).toHaveLength(2);
      // 기록 id 는 ack 의 interactionId 그대로, 누른 순서대로
      expect(updated.interactions.map((i) => i.id)).toEqual([
        firstAck.data.interactionId,
        secondAck.data.interactionId,
      ]);
      // 소비 규칙은 그대로 — reusable 은 consumed 가 비어 있다
      expect(updated.componentState?.consumed).toEqual([]);

      // ① 끊겼다 다시 붙은 탭 — 새 소켓의 재동기화 ack(처음 구독은 메시지를 싣지 않는다, 판정 PS5)
      const fresh = await connectWire(app, token);
      sockets.push(fresh);
      const ack = await fresh.emitWithAck("channel.subscribe", { channelId: channel.id, lastSeq: 0 });
      if (!ack.ok) throw new Error(ack.error.code);
      expect(ack.data.messages.find((m) => m.id === card.id)?.interactions).toEqual(updated.interactions);

      // ③ 새로고침 — 세션의 REST 히스토리
      const res = await app.fastify.inject({
        method: "GET",
        url: `/api/v1/conversations/${card.conversationId}/messages`,
        headers,
      });
      expect(res.statusCode).toBe(200);
      const { messages } = res.json() as { messages: Message[] };
      expect(messages.find((m) => m.id === card.id)?.interactions).toEqual(updated.interactions);
    } finally {
      // 상호작용 런 둘을 닫는다 — 같은 세션에 남으면 뒤 테스트의 멘션 런이 줄을 선다
      for (const run of (await listOpenRuns(app.db, { workspaceId: app.workspaceId })).filter(
        (r) => r.channelId === channel.id && r.id !== source.id,
      )) {
        await socket.emitWithAck("run.abort", { runId: run.id });
      }
    }
  });

  it("approval.resolve 는 없는 승인에 NOT_FOUND, channel.subscribe 는 진행 중 런을 싣는다", async () => {
    const socket = await connect();
    // 실제 승인 서비스로 배선돼 있다 — 없는 승인은 Gateway 로 나가기 전에 막힌다(설계 4.4)
    expect(
      await socket.emitWithAck("approval.resolve", { approvalId: uuid(), decision: "allow-once" }),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(adapter.calls.resolveApproval).toEqual([]);

    const run = await mentionDev(socket);
    try {
      const res = await socket.emitWithAck("channel.subscribe", { channelId: channel.id });
      if (!res.ok) throw new Error(res.error.code);
      expect(res.data.activeRuns.map((r) => r.id)).toContain(run.id);
    } finally {
      await socket.emitWithAck("run.abort", { runId: run.id });
    }
  });

  it("추론 이벤트는 run.event 로 팬아웃되고 REST GET /runs/:id/events 가 돌려준다 — 접근 검사는 그대로(아래 REST 시험의 워크스페이스 경계)", async () => {
    const socket = await connect();
    const run = await mentionDev(socket);
    try {
      adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
      const fanned = waitFor(socket, "run.event", (p) => p.event.type === "REASONING_MESSAGE_END");
      for (const event of [
        { type: "REASONING_MESSAGE_START", runId: run.id, messageId: "r0" },
        { type: "REASONING_MESSAGE_CONTENT", runId: run.id, messageId: "r0", delta: "생각" },
        { type: "REASONING_MESSAGE_END", runId: run.id, messageId: "r0" },
      ] as const)
        adapter.emit({ kind: "run_event", runId: run.id, event });
      await fanned;
      const res = await app.fastify.inject({ method: "GET", url: `/api/v1/runs/${run.id}/events`, headers });
      expect(res.statusCode).toBe(200);
      const reasoning = (res.json() as { events: { type: string }[] }).events.filter((e) =>
        e.type.startsWith("REASONING_"),
      );
      expect(reasoning).toEqual([
        expect.objectContaining({ type: "REASONING_MESSAGE_START", messageId: "r0" }),
        expect.objectContaining({ type: "REASONING_MESSAGE_CONTENT", messageId: "r0", delta: "생각" }),
        expect.objectContaining({ type: "REASONING_MESSAGE_END", messageId: "r0" }),
      ]);
    } finally {
      await socket.emitWithAck("run.abort", { runId: run.id });
    }
  });

  it("소속 붙은 이벤트는 subagentAttribution 을 알린 클라이언트에게만 간다 — 실시간·재생·REST", async () => {
    const plain = await connect();
    const aware = openWire(
      app,
      { protocol: WIRE_PROTOCOL, features: ["subagentAttribution", "모르는 기능", 3] },
      { cookie: token },
    );
    // features 가 배열이 아니어도 접속은 된다 — 모르는 것으로 다룬다
    const odd = openWire(
      app,
      { protocol: WIRE_PROTOCOL, features: "subagentAttribution" },
      { cookie: token },
    );
    sockets.push(aware, odd);
    for (const socket of [aware, odd])
      expect(await socket.emitWithAck("channel.subscribe", { channelId: channel.id })).toMatchObject({
        ok: true,
      });
    const all = [plain, aware, odd];
    const seen = all.map((socket) => recordEvents(socket, ["run.event"]));
    const run = await mentionDev(plain);
    try {
      const sub = uuid();
      const bodies: RunEventBody[] = [
        { type: "SUBAGENT_STARTED", runId: run.id, subagentRunId: sub, name: "Explore" },
        { type: "TEXT_MESSAGE_CONTENT", runId: run.id, messageId: "s", delta: "안의 글", subagentRunId: sub },
        { type: "SUBAGENT_FINISHED", runId: run.id, subagentRunId: sub },
      ];
      const done = all.map((socket) =>
        waitFor(socket, "run.event", (p) => p.event.type === "SUBAGENT_FINISHED"),
      );
      adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
      for (const event of bodies) adapter.emit({ kind: "run_event", runId: run.id, event });
      await Promise.all(done);

      const pick = (events: RunEvent[]) =>
        events.flatMap((e) =>
          "subagentRunId" in e && e.subagentRunId === sub
            ? [[e.type, e.type === "SUBAGENT_STARTED" ? e.label : undefined]]
            : [],
        );
      const hidden = [
        ["SUBAGENT_STARTED", "Explore"],
        ["SUBAGENT_FINISHED", undefined],
      ];
      const shown = [
        ["SUBAGENT_STARTED", undefined],
        ["TEXT_MESSAGE_CONTENT", undefined],
        ["SUBAGENT_FINISHED", undefined],
      ];
      const live = seen.map((s) => pick(s.map((e) => (e.payload as { event: RunEvent }).event)));
      expect(live).toEqual([hidden, shown, hidden]);

      const replayed = async (socket: WireClient) => {
        const res = await socket.emitWithAck("run.events.replay", { runId: run.id, afterSeq: 0 });
        if (!res.ok) throw new Error(res.error.code);
        return pick(res.data.events);
      };
      expect(await Promise.all(all.map(replayed))).toEqual([hidden, shown, hidden]);

      const rest = async (query: string) => {
        const url = `/api/v1/runs/${run.id}/events${query}`;
        const res = await app.fastify.inject({ method: "GET", url, headers });
        return res.statusCode === 200 ? pick(res.json().events) : res.statusCode;
      };
      expect(await rest("")).toEqual(hidden);
      expect(await rest("?subagents=0")).toEqual(hidden);
      expect(await rest("?afterSeq=0&subagents=1")).toEqual(shown);
      expect(await rest("?subagents=yes")).toBe(400);
    } finally {
      await plain.emitWithAck("run.abort", { runId: run.id });
    }
  });

  it("답 메시지를 지운 런의 SUBAGENT_ERROR 는 재생과 REST 모두 문구 없이 간다", async () => {
    const socket = await connect();
    const conversationId = await channelConversation(app.db, channel.id);
    const run = await insertRun(app.db, {
      channelId: channel.id,
      conversationId,
      agentId: dev.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `agent:dev:dodok:channel:${conversationId}`,
      createdAt: new Date(),
    });
    const head = { runId: run.id, subagentRunId: uuid() };
    const now = new Date();
    await appendRunEvent(app.db, run.id, { type: "SUBAGENT_STARTED", ...head, name: "Explore" }, now);
    await appendRunEvent(
      app.db,
      run.id,
      { type: "SUBAGENT_ERROR", ...head, message: "비밀", code: "failed" },
      now,
    );
    const reply = await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId: dev.id,
      runId: run.id,
      externalId: `deleted-${++n}`,
      bodyMd: "답",
    });
    const messages = async () => {
      const replay = await socket.emitWithAck("run.events.replay", { runId: run.id, afterSeq: 0 });
      if (!replay.ok) throw new Error(replay.error.code);
      const url = `/api/v1/runs/${run.id}/events?subagents=1`;
      const res = await app.fastify.inject({ method: "GET", url, headers });
      return [replay.data.events, res.json().events as RunEvent[]].map((events) =>
        events.flatMap((e) => (e.type === "SUBAGENT_ERROR" ? [[e.message, e.code]] : [])),
      );
    };
    expect(await messages()).toEqual([[["비밀", "failed"]], [["비밀", "failed"]]]);
    await app.db.update(messagesTable).set({ deletedAt: now }).where(eq(messagesTable.id, reply.id));
    expect(await messages()).toEqual([[["", "failed"]], [["", "failed"]]]);
  });

  it("REST GET /channels/:id/runs · /runs/:id · /runs/:id/events — 최근 순·limit·afterSeq·워크스페이스 경계", async () => {
    const api = (url: string, auth = true) =>
      app.fastify.inject({ method: "GET", url: `/api/v1${url}`, headers: auth ? headers : {} });

    const listed = await api(`/channels/${channel.id}/runs`);
    expect(listed.statusCode).toBe(200);
    const { runs } = listed.json() as { runs: Run[] };
    expect(runs.length).toBeGreaterThanOrEqual(3);
    for (const run of runs) Run.parse(run);
    const times = runs.map((r) => `${r.createdAt}|${r.id}`);
    expect(times).toEqual([...times].sort().reverse());

    const one = await api(`/channels/${channel.id}/runs?limit=1`);
    expect(one.json().runs).toEqual([runs[0]]);
    expect((await api(`/channels/${channel.id}/runs?limit=201`)).statusCode).toBe(400);
    expect((await api(`/channels/${channel.id}/runs?limit=0`)).statusCode).toBe(400);

    const target = runs[runs.length - 1] as Run;
    const detail = await api(`/runs/${target.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual({ run: target });

    const events = await api(`/runs/${target.id}/events?afterSeq=1`);
    expect(events.statusCode).toBe(200);
    const body = events.json() as { events: { seq: number }[]; run: Run };
    expect(body.run).toEqual(target);
    expect(body.events.length).toBeGreaterThan(0);
    expect(body.events.every((e) => e.seq > 1)).toBe(true);
    const allEvents = (await api(`/runs/${target.id}/events`)).json() as { events: { seq: number }[] };
    expect(allEvents.events[0]?.seq).toBe(1);
    expect((await api(`/runs/${target.id}/events?afterSeq=-1`)).statusCode).toBe(400);

    expect((await api(`/runs/${uuid()}`)).statusCode).toBe(404);
    expect((await api(`/runs/${uuid()}/events`)).statusCode).toBe(404);
    expect((await api(`/channels/${uuid()}/runs`)).statusCode).toBe(404);
    expect((await api(`/runs/not-a-uuid`)).statusCode).toBe(400);
    expect((await api(`/runs/${target.id}`, false)).statusCode).toBe(401);

    const other = await seedWorkspace(app.db, { userHandle: "stranger" });
    const otherChannel = await createChannel(inOrg(app.db, other.workspaceId), {
      workspaceId: other.workspaceId,
      createdBy: other.userId,
      name: "x",
    });
    const otherAgent = await createAgent(inOrg(app.db, other.workspaceId), {
      workspaceId: other.workspaceId,
      providerAgentId: "ext",
      handle: "ext",
      name: "ext",
    });
    const otherRun = await insertRun(inOrg(app.db, other.workspaceId), {
      channelId: otherChannel.id,
      conversationId: await channelConversation(inOrg(app.db, other.workspaceId), otherChannel.id),
      agentId: otherAgent.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: "agent:ext:dodok:channel:x",
      createdAt: new Date(),
    });
    expect((await api(`/channels/${otherChannel.id}/runs`)).statusCode).toBe(404);
    expect((await api(`/runs/${otherRun.id}`)).statusCode).toBe(404);
    expect((await api(`/runs/${otherRun.id}/events`)).statusCode).toBe(404);

    const socket = await connect();
    expect(await socket.emitWithAck("run.abort", { runId: otherRun.id })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await socket.emitWithAck("run.events.replay", { runId: otherRun.id, afterSeq: 0 })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
  });
});

describe("app.close — 배선된 오케스트레이터", () => {
  it("close() 뒤에는 어댑터 이벤트를 받지 않는다(orchestrator.stop)", async () => {
    const adapter = new FakeAdapter();
    const app = await bootTestApp({}, { adapters: [adapter] });
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "c",
    });
    const agent = await createAgent(app.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: app.workspaceId,
      providerAgentId: "dev",
      handle: "dev",
      name: "d",
    });
    const run = await insertRun(app.db, {
      channelId: channel.id,
      conversationId: await channelConversation(app.db, channel.id),
      agentId: agent.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: `agent:dev:dodok:channel:${await channelConversation(app.db, channel.id)}`,
      createdAt: new Date(),
    });
    // 닫기 전에는 배선되어 있다 — 신호가 런에 반영된다
    adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
    await vi.waitFor(async () => expect((await getRun(app.db, run.id))?.status).toBe("streaming"));

    // close() 는 DB 도 닫는다 — 런 행 대신 오케스트레이터에 신호가 닿는지를 본다
    const signal = vi.spyOn(app.orchestrator, "signal");
    await app.close();
    adapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "abort_requested" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signal).not.toHaveBeenCalled();
    expect(isClosed(app.db)).toBe(true);
  });
});
