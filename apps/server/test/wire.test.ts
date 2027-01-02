import { inOrg, MANY_ROUND_TRIPS_MS } from "./helpers/db";
import { sole } from "../src/db/client";
import {
  type AdapterStatus,
  ApiError,
  type Approval,
  type ApprovalDecision,
  Message,
  type RunEvent,
  type RunEventsReplayResult,
  type RunState,
  WIRE_PROTOCOL,
} from "@dodok/shared";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { attachments, componentInteractions, messageReactions } from "../src/db/schema";
import { apiError } from "../src/http/errors";
import type { Logger } from "../src/logger";
import { createAgent } from "../src/modules/agents/service";
import { upsertApproval } from "../src/modules/approvals/store";
import { toAttachment } from "../src/modules/attachments/service";
import { createChannel, getChannel, listMembers } from "../src/modules/channels/service";
import { createSystemMessage, createUserMessage, listMessages } from "../src/modules/messages/service";
import { ServerBus } from "../src/realtime/bus";
import { attachWire, type WireContext } from "../src/realtime/socket";
import type { RunsFacade, WireServer } from "../src/realtime/types";
import { bootTestApp, login } from "./helpers/app";
import { fakeGatewayStatus } from "./helpers/gateways";
import { channelConversation, seedWorkspace, sendTarget } from "./helpers/seed";
import { connectWire, openWire, recordEvents, type WireClient, waitFor } from "./helpers/wire";

async function listen(app: App): Promise<void> {
  await app.fastify.listen({ host: "127.0.0.1", port: 0 });
}

/** 같은 연결의 ack 왕복 — 그 전에 서버가 이 소켓에 보낸 이벤트는 모두 도착해 있다 */
async function roundTrip(socket: WireClient): Promise<void> {
  const res = await socket.emitWithAck("channel.unsubscribe", { channelId: uuid() });
  expect(res).toEqual({ ok: true, data: null });
}

function connectError(socket: WireClient): Promise<Error & { data?: unknown }> {
  return new Promise((resolve, reject) => {
    socket.once("connect", () => reject(new Error("접속이 거부되지 않았다")));
    socket.once("connect_error", (err) => resolve(err as Error & { data?: unknown }));
  });
}

function runState(channelId: string, patch: Partial<RunState> = {}): RunState {
  return {
    id: uuid(),
    channelId,
    conversationId: uuid(),
    agentId: uuid(),
    status: "streaming",
    relayDepth: 0,
    hasCanonical: false,
    ...patch,
  };
}

function pendingApproval(channelId: string): Approval {
  return {
    id: uuid(),
    providerApprovalId: `plugin:${uuid()}`,
    kind: "plugin",
    channelId,
    conversationId: uuid(),
    agentId: uuid(),
    title: "Write 실행",
    severity: "warning",
    allowedDecisions: ["allow-once", "deny"],
    status: "pending",
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    createdAt: new Date().toISOString(),
  };
}

function textDelta(runId: string, seq: number): RunEvent {
  return {
    type: "TEXT_MESSAGE_CONTENT",
    runId,
    seq,
    ts: new Date().toISOString(),
    messageId: "m1",
    delta: `d${seq}`,
  };
}

function fakeLogger() {
  return { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() };
}

describe("wire (앱 부팅, FakeAdapter)", () => {
  let app: App;
  let token: string;
  const sockets: WireClient[] = [];

  const connect = async () => {
    const socket = await connectWire(app, token);
    sockets.push(socket);
    return socket;
  };
  const newChannel = async (name: string) =>
    createChannel(app.db, { workspaceId: app.workspaceId, createdBy: app.ownerUserId, name });
  const subscribe = async (socket: WireClient, channelId: string, lastSeq?: number) => {
    const res = await socket.emitWithAck("channel.subscribe", {
      channelId,
      ...(lastSeq === undefined ? {} : { lastSeq }),
    });
    if (!res.ok) throw new Error(`subscribe 실패: ${res.error.code}`);
    return res.data;
  };

  beforeAll(async () => {
    app = await bootTestApp();
    await listen(app);
    // 앱당 login 1회 — /auth/local 은 5회/분 레이트리밋
    ({ cookie: token } = await login(app));
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });
  afterAll(async () => {
    await app.close();
  });

  it("(a) 쿠키가 없거나 틀리면 UNAUTHORIZED, 프로토콜이 다르면 세션보다 먼저 PROTOCOL_MISMATCH, 다른 조직은 NOT_FOUND", async () => {
    const cases = [
      { auth: { protocol: WIRE_PROTOCOL }, code: "UNAUTHORIZED" },
      {
        auth: { protocol: WIRE_PROTOCOL },
        cookie: "dodok.session_token=not-a-session",
        code: "UNAUTHORIZED",
      },
      // 악수에 실은 값으로는 붙지 못한다 — 0.22 까지의 스크립트가 쓰던 자리다
      { auth: { token, protocol: WIRE_PROTOCOL }, code: "UNAUTHORIZED" },
      { auth: { protocol: 99 }, cookie: token, code: "PROTOCOL_MISMATCH" },
      { auth: { protocol: 99 }, code: "PROTOCOL_MISMATCH" },
      { auth: {}, cookie: token, code: "PROTOCOL_MISMATCH" },
      { auth: { protocol: WIRE_PROTOCOL, org: "other" }, cookie: token, code: "NOT_FOUND" },
      { auth: { protocol: WIRE_PROTOCOL, org: 1 }, cookie: token, code: "NOT_FOUND" },
      { auth: { protocol: WIRE_PROTOCOL, org: "other" }, code: "UNAUTHORIZED" },
    ];
    for (const { auth, cookie, code } of cases) {
      const socket = openWire(app, auth, cookie === undefined ? {} : { cookie });
      sockets.push(socket);
      const err = await connectError(socket);
      expect(err.message).toBe(code);
      expect(ApiError.parse(err.data)).toMatchObject({ code });
    }
  });

  it("(a) 접속하면 user:<userId> 룸에 들어간다", async () => {
    const socket = await connect();
    const serverSocket = app.io.sockets.sockets.get(socket.id as string);
    expect(serverSocket?.data.userId).toBe(app.ownerUserId);
    expect(serverSocket?.rooms.has(`org:${app.workspaceId}:user:${app.ownerUserId}`)).toBe(true);
  });

  it("(a) 조직 이름을 실어도 기본 조직이면 붙는다", async () => {
    const socket = openWire(app, { protocol: WIRE_PROTOCOL, org: "default" }, { cookie: token });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
  });

  it("(a) 접속하면 조직 룸에 들어간다", async () => {
    const socket = await connect();
    await roundTrip(socket);
    const serverSocket = app.io.sockets.sockets.get(socket.id as string);
    expect(serverSocket?.rooms.has(`org:${app.workspaceId}`)).toBe(true);
  });

  it("채널을 만들면 그 채널을 아직 구독하지 않은 다른 소켓에도 channel.created 가 간다", async () => {
    const socket = await connect();
    const created = waitFor(socket, "channel.created");
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/channels",
      headers: { cookie: token },
      payload: { name: "wire-created" },
    });
    expect(res.statusCode).toBe(201);
    expect((await created).channel).toMatchObject({
      id: res.json().channel.id,
      name: "wire-created",
      workspaceId: app.workspaceId,
    });
  });

  it("(b) channel.subscribe — 빈 채널 ack, 없는 채널·다른 워크스페이스 채널 NOT_FOUND, 잘못된 입력 VALIDATION", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-b");
    expect(await socket.emitWithAck("channel.subscribe", { channelId: channel.id })).toEqual({
      ok: true,
      data: { messages: [], hasMore: false, latestSeq: 0, activeRuns: [], pendingApprovals: [], tasks: [] },
    });
    expect(
      app.io.sockets.sockets
        .get(socket.id as string)
        ?.rooms.has(`org:${app.workspaceId}:channel:${channel.id}`),
    ).toBe(true);

    const missing = await socket.emitWithAck("channel.subscribe", { channelId: uuid() });
    expect(missing).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });

    const other = await seedWorkspace(app.db, { userHandle: "stranger" });
    const foreign = await createChannel(inOrg(app.db, other.workspaceId), {
      workspaceId: other.workspaceId,
      createdBy: other.userId,
      name: "x",
    });
    const denied = await socket.emitWithAck("channel.subscribe", { channelId: foreign.id });
    expect(denied).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(
      app.io.sockets.sockets
        .get(socket.id as string)
        ?.rooms.has(`org:${app.workspaceId}:channel:${foreign.id}`),
    ).toBe(false);

    const invalid = await socket.emitWithAck("channel.subscribe", { channelId: "nope" } as never);
    expect(invalid).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
  });

  it("(c) message.send — ack seq 1, 다른 구독자 message.created, 같은 clientMsgId 재전송은 같은 id·이벤트 없음", async () => {
    const a = await connect();
    const b = await connect();
    const channel = await newChannel("wire-c");
    await subscribe(a, channel.id);
    await subscribe(b, channel.id);
    const seenB = recordEvents(b, ["message.created"]);

    const created = waitFor(b, "message.created");
    const res = await a.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: "c-1",
      bodyMd: "hi",
    });
    if (!res.ok) throw new Error(res.error.code);
    const message = Message.parse(res.data.message);
    expect(message).toMatchObject({ seq: 1, channelId: channel.id, authorId: app.ownerUserId, bodyMd: "hi" });
    expect((await created).message.id).toBe(message.id);

    const again = await a.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: "c-1",
      bodyMd: "hi",
    });
    expect(again).toMatchObject({ ok: true, data: { message: { id: message.id, seq: 1 } } });
    await roundTrip(a);
    await roundTrip(b);
    expect(seenB).toHaveLength(1);
  });

  it("(c) message.send — 없는 채널·다른 워크스페이스 채널 NOT_FOUND, 잘못된 입력 VALIDATION", async () => {
    const socket = await connect();
    const other = await seedWorkspace(app.db, { userHandle: "stranger2" });
    const foreign = await createChannel(inOrg(app.db, other.workspaceId), {
      workspaceId: other.workspaceId,
      createdBy: other.userId,
      name: "y",
    });
    for (const channelId of [uuid(), foreign.id]) {
      const res = await socket.emitWithAck("message.send", {
        channelId,
        conversationId: uuid(),
        clientMsgId: `x-${channelId}`,
        bodyMd: "x",
      });
      expect(res).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    }
    const invalid = await socket.emitWithAck("message.send", {
      channelId: foreign.id,
      conversationId: uuid(),
      clientMsgId: "",
      bodyMd: "",
    });
    expect(invalid).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
  });

  it("(d) channel.subscribe { lastSeq: 1 } 은 seq 2 만 돌려준다, lastSeq 없으면 메시지 없이 채널의 마지막 seq 만(판정 PS5)", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-d");
    for (const n of [1, 2]) {
      await createUserMessage(app.db, app.bus, {
        conversationId: await channelConversation(app.db, channel.id),
        authorId: app.ownerUserId,
        bodyMd: `m${n}`,
        clientMsgId: `d-${n}`,
      });
    }
    const page = await subscribe(socket, channel.id, 1);
    expect(page.messages.map((m) => m.seq)).toEqual([2]);
    expect(page.hasMore).toBe(false);
    expect(page.latestSeq).toBe(2);
    const first = await subscribe(socket, channel.id);
    expect(first).toMatchObject({ messages: [], hasMore: false, latestSeq: 2 });
  });

  it(
    "(d) 201개면 lastSeq: 0 은 가장 오래된 200개와 hasMore·latestSeq 201, lastSeq 없으면 메시지 없이 latestSeq 만",
    async () => {
      const socket = await connect();
      const channel = await newChannel("wire-d-many");
      for (let n = 1; n <= 201; n++) {
        await createUserMessage(app.db, app.bus, {
          conversationId: await channelConversation(app.db, channel.id),
          authorId: app.ownerUserId,
          bodyMd: `m${n}`,
          clientMsgId: `dm-${n}`,
        });
      }
      const recent = await subscribe(socket, channel.id);
      expect(recent).toMatchObject({ messages: [], hasMore: false, latestSeq: 201 });
      const oldest = await subscribe(socket, channel.id, 0);
      expect(oldest.messages.map((m) => m.seq)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
      expect(oldest.hasMore).toBe(true);
      expect(oldest.latestSeq).toBe(201);
    },
    MANY_ROUND_TRIPS_MS,
  );

  it("(e) typing 은 보낸 사람을 뺀 구독자에게 사람 타이핑으로 중계(그 세션을 싣고), 구독하지 않은 채널로는 안 보낸다", async () => {
    const a = await connect();
    const b = await connect();
    const outsider = await connect();
    const channel = await newChannel("wire-e");
    await subscribe(a, channel.id);
    await subscribe(b, channel.id);
    const seenA = recordEvents(a, ["typing"]);
    const seenB = recordEvents(b, ["typing"]);

    // 구독하지 않은 소켓의 typing — 서버가 처리한 뒤(왕복)에 a 가 보낸다
    const conversationId = await channelConversation(app.db, channel.id);
    outsider.emit("typing", { channelId: channel.id, conversationId });
    await roundTrip(outsider);
    const relayed = waitFor(b, "typing");
    a.emit("typing", { channelId: channel.id, conversationId });
    expect(await relayed).toEqual({
      channelId: channel.id,
      conversationId,
      actorType: "user",
      actorId: app.ownerUserId,
    });
    await roundTrip(a);
    expect(seenA).toEqual([]);
    expect(seenB).toHaveLength(1);
  });

  it("channel.unsubscribe 뒤에는 그 채널 이벤트가 오지 않는다", async () => {
    const a = await connect();
    const b = await connect();
    const channel = await newChannel("wire-unsub");
    await subscribe(a, channel.id);
    await subscribe(b, channel.id);
    const seenA = recordEvents(a, ["message.created"]);
    expect(await a.emitWithAck("channel.unsubscribe", { channelId: channel.id })).toEqual({
      ok: true,
      data: null,
    });

    const created = waitFor(b, "message.created");
    await b.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: "u-1",
      bodyMd: "after",
    });
    await created;
    await roundTrip(a);
    expect(seenA).toEqual([]);
  });

  it("bus 팬아웃 — 채널 이벤트는 channel 룸, channel.updated 는 workspace 룸, adapter.status·system.notice 는 전체", async () => {
    const member = await connect();
    const outsider = await connect();
    const channel = await newChannel("wire-fanout");
    await subscribe(member, channel.id);
    const seenOutsider = recordEvents(outsider, [
      "message.created",
      "message.updated",
      "run.state",
      "run.event",
      "channel.member.changed",
      "typing",
    ]);

    const record = await getChannel(app.db, channel.id);
    if (!record) throw new Error("channel");
    const members = await listMembers(app.db, channel.id);
    const run = runState(channel.id);
    const event = textDelta(run.id, 1);
    const message = await createUserMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      authorId: app.ownerUserId,
      bodyMd: "fan",
      clientMsgId: "f-1",
    });
    // 기록이 이미 있는 카드 — 지금 서버의 message.created 는 모두 새 메시지라 이런 페이로드를 내지 않지만,
    // 팬아웃이 하이드레이션하므로 앞으로 생길 emit 자리도 결과 줄이 실린다(Ruling 1). 저장은 앱 bus 밖에서.
    const card = await createSystemMessage(app.db, new ServerBus(), {
      conversationId: await channelConversation(app.db, channel.id),
      kind: "info",
      bodyMd: "card",
      components: { blocks: [{ type: "actions", items: [{ type: "button", id: "ok", label: "OK" }] }] },
    });
    await app.db.insert(componentInteractions).values({
      id: uuid(),
      messageId: card.id,
      componentId: card.components?.id ?? "",
      userId: app.ownerUserId,
      itemId: "ok",
      values: {},
      createdAt: new Date(),
    });

    const expected = Promise.all([
      waitFor(member, "message.created", (p) => p.message.id === card.id),
      waitFor(member, "message.updated"),
      waitFor(member, "run.state"),
      waitFor(member, "run.event"),
      waitFor(member, "channel.updated"),
      waitFor(member, "channel.member.changed"),
      waitFor(member, "typing"),
      waitFor(member, "adapter.status"),
      waitFor(outsider, "adapter.status"),
      waitFor(outsider, "system.notice"),
      // 채널을 구독하지 않은 탭도 받는다 — 보관·이름 바꾸기가 사이드바에 닿게
      waitFor(outsider, "channel.updated"),
    ]);
    await app.db.section(async () => app.bus.emit("message.created", { message: card }));
    await app.db.section(async () => app.bus.emit("message.updated", { message }));
    await app.db.section(async () => app.bus.emit("run.state", { run }));
    await app.db.section(async () => app.bus.emit("run.event", { event, channelId: channel.id }));
    await app.db.section(async () => app.bus.emit("channel.updated", { channel: record }));
    await app.db.section(async () =>
      app.bus.emit("channel.member.changed", { channelId: channel.id, members }),
    );
    await app.db.section(async () =>
      app.bus.emit("typing", {
        channelId: channel.id,
        conversationId: run.conversationId,
        actorType: "agent",
        actorId: run.agentId,
      }),
    );
    const adapterStatus: AdapterStatus = {
      provider: "openclaw",
      gateways: [fakeGatewayStatus({ gateway: "reconnecting", bridge: "down" })],
    };
    await app.db.section(async () => app.bus.emit("adapter.status", adapterStatus));
    await app.db.section(async () => app.bus.emit("system.notice", { level: "warn", message: "notice" }));

    const [
      cardCreated,
      updated,
      state,
      runEvent,
      channelUpdated,
      memberChanged,
      typing,
      status,
      outsiderStatus,
      notice,
      outsiderChannelUpdated,
    ] = await expected;
    expect(card.interactions).toEqual([]);
    expect(cardCreated.message.interactions).toMatchObject([{ itemId: "ok", userId: app.ownerUserId }]);
    expect(updated.message.id).toBe(message.id);
    expect(state).toEqual({ run });
    // bus 의 channelId 는 룸 선택용 — wire 페이로드에는 싣지 않는다
    expect(runEvent).toEqual({ event });
    expect(channelUpdated.channel.id).toBe(channel.id);
    expect(outsiderChannelUpdated).toEqual(channelUpdated);
    expect(memberChanged).toEqual({ channelId: channel.id, members });
    expect(typing).toEqual({
      channelId: channel.id,
      conversationId: run.conversationId,
      actorType: "agent",
      actorId: run.agentId,
    });
    expect(status).toEqual(adapterStatus);
    expect(outsiderStatus).toEqual(status);
    expect(notice).toEqual({ level: "warn", message: "notice" });

    await roundTrip(outsider);
    expect(seenOutsider).toEqual([]);
  });

  it("message.created 팬아웃도 리액션 집계를 붙인다 — 버스 페이로드의 reactions 가 아니라 표가 정본", async () => {
    const member = await connect();
    const channel = await newChannel("wire-reactions");
    await subscribe(member, channel.id);
    // 지금 서버의 message.created 는 새 메시지라 리액션이 없다 — 표에 미리 넣어 팬아웃이 표를 읽는지 본다. 저장은 앱 bus 밖에서
    const message = await createUserMessage(app.db, new ServerBus(), {
      conversationId: await channelConversation(app.db, channel.id),
      authorId: app.ownerUserId,
      bodyMd: "반응",
      clientMsgId: "r-1",
    });
    await app.db
      .insert(messageReactions)
      .values({ messageId: message.id, userId: app.ownerUserId, emoji: "👍", createdAt: new Date() });

    const created = waitFor(member, "message.created", (p) => p.message.id === message.id);
    await app.db.section(async () => app.bus.emit("message.created", { message }));
    expect((await created).message.reactions).toEqual([
      { emoji: "👍", count: 1, userIds: [app.ownerUserId] },
    ]);
  });

  it("ack 콜백 없이 보내도 서버가 죽지 않는다", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-noack");
    (socket.emit as (...args: unknown[]) => void)("channel.subscribe", { channelId: channel.id });
    (socket.emit as (...args: unknown[]) => void)("message.send", { channelId: "bad" });
    (socket.emit as (...args: unknown[]) => void)("run.abort", { runId: uuid() });
    await roundTrip(socket);
    expect((await subscribe(socket, channel.id)).messages).toEqual([]);
  });
});

describe("wire (attachWire 단독 — route·runs 주입)", () => {
  let app: App;
  let token: string;
  let io: WireServer | undefined;
  const sockets: WireClient[] = [];

  beforeAll(async () => {
    app = await bootTestApp();
    ({ cookie: token } = await login(app));
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await io?.close();
    io = undefined;
  });
  afterAll(async () => {
    await app.close();
  });

  async function start(over: Partial<WireContext>): Promise<WireClient> {
    const http = createServer();
    io = new Server(http);
    attachWire(io, {
      auth: app.auth,
      db: app.db,
      bus: app.bus,
      logger: app.logger,
      workspaceId: app.workspaceId,
      route: async () => {},
      runs: null,
      appOrigin: "http://localhost:5173",
      ...over,
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const { port } = http.address() as AddressInfo;
    const socket = await connectWire({ url: `http://127.0.0.1:${port}` }, token);
    sockets.push(socket);
    return socket;
  }
  const newChannel = async (name: string) =>
    createChannel(app.db, { workspaceId: app.workspaceId, createdBy: app.ownerUserId, name });
  /** 저장된 승인 — approval.resolve 는 없는 승인이면 runs 로 가기 전에 NOT_FOUND 로 답한다(남의 DM 승인과 같은 답) */
  const storedApprovalId = async (channelId: string): Promise<string> =>
    (
      await upsertApproval(app.db, {
        providerApprovalId: `plugin:${uuid()}`,
        kind: "plugin",
        channelId,
        conversationId: await channelConversation(app.db, channelId),
        agentId: (
          await createAgent(app.db, {
            workspaceId: app.workspaceId,
            providerAgentId: `ap${uuid().slice(-8)}`,
            handle: `ap${uuid().slice(-8)}`,
            name: "ap",
          })
        ).id,
        title: "Write 실행",
        severity: "warning",
        allowedDecisions: ["allow-once", "deny"],
        status: "pending",
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 120_000),
      })
    ).approval.id;

  it("런 핸들러 — runs 가 없으면 ADAPTER_UNAVAILABLE, 입력이 틀리면 VALIDATION", async () => {
    const socket = await start({});
    const unavailable = { ok: false, error: { code: "ADAPTER_UNAVAILABLE" } };
    expect(await socket.emitWithAck("run.abort", { runId: uuid() })).toMatchObject(unavailable);
    expect(await socket.emitWithAck("run.events.replay", { runId: uuid(), afterSeq: 0 })).toMatchObject(
      unavailable,
    );
    expect(
      await socket.emitWithAck("component.interact", {
        messageId: uuid(),
        componentId: "cmp",
        itemId: "ok",
        values: {},
      }),
    ).toMatchObject(unavailable);
    expect(
      await socket.emitWithAck("approval.resolve", {
        approvalId: await storedApprovalId((await newChannel("solo-unavailable")).id),
        decision: "allow-once",
      }),
    ).toMatchObject(unavailable);
    expect(await socket.emitWithAck("run.abort", { runId: "x" } as never)).toMatchObject({
      ok: false,
      error: { code: "VALIDATION" },
    });
    // 옛 결정 값은 경계에서 막힌다 — Gateway 로 넘어가면 조용히 거절로 확정된다(승인 스파이크 4.4)
    expect(
      await socket.emitWithAck("approval.resolve", { approvalId: uuid(), decision: "approve" } as never),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
  });

  it("message.send — 저장 뒤 ack 가 route 를 기다리지 않고, route 는 새 메시지에만 한 번", async () => {
    const route = vi.fn((_message: Message) => new Promise<void>(() => {}));
    const socket = await start({ route });
    const channel = await newChannel("solo-route");

    const res = await socket.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: "r-1",
      bodyMd: "go",
    });
    if (!res.ok) throw new Error(res.error.code);
    await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
    expect(route.mock.calls[0]?.[0]).toEqual(res.data.message);

    const again = await socket.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: "r-1",
      bodyMd: "go",
    });
    expect(again).toMatchObject({ ok: true, data: { message: { id: res.data.message.id } } });
    await roundTrip(socket);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it("message.send — route 예외는 로그만", async () => {
    const logger = fakeLogger();
    const route = vi.fn(async () => {
      throw new Error("route boom");
    });
    const socket = await start({ route, logger: logger as unknown as Logger });
    const channel = await newChannel("solo-route-boom");

    const res = await socket.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: "a-1",
      bodyMd: "hello",
    });
    if (!res.ok) throw new Error(res.error.code);
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: res.data.message.id }),
        "route failed",
      ),
    );
  });

  it("message.send — 쓸 수 없는 첨부 id 는 서비스까지 가서 VALIDATION, 빈 본문 + 그 첨부도 저장되지 않는다", async () => {
    const route = vi.fn(async () => {});
    const socket = await start({ route });
    const channel = await newChannel("solo-attach");

    for (const [clientMsgId, bodyMd] of [
      ["a-empty", ""],
      ["a-body", "with file"],
    ] as const) {
      const res = await socket.emitWithAck("message.send", {
        channelId: channel.id,
        ...(await sendTarget(app.db, channel.id)),
        clientMsgId,
        bodyMd,
        attachments: [uuid()],
      });
      expect(res).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    }
    expect((await listMessages(app.db, channel.id, { limit: 10 })).messages).toEqual([]);
    expect(route).not.toHaveBeenCalled();

    // 거절된 두 번이 seq 를 먹지 않았다 — 다음 메시지가 seq 1
    const next = await socket.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: "a-next",
      bodyMd: "plain",
    });
    expect(next).toMatchObject({ ok: true, data: { message: { seq: 1 } } });
  });

  it("message.send — 빈 본문 + 내 미묶음 첨부는 묶여 저장·라우팅되고, ack 를 잃은 재전송(같은 clientMsgId·같은 첨부)은 처음 메시지", async () => {
    const route = vi.fn(async () => {});
    const socket = await start({ route });
    const channel = await newChannel("solo-attach-ok");
    const row = await sole(
      app.db
        .insert(attachments)
        .values({
          id: uuid(),
          channelId: channel.id,
          uploaderType: "user",
          uploaderId: app.ownerUserId,
          kind: "image",
          name: "a.png",
          mime: "image/png",
          size: 10,
          width: 4,
          height: 3,
          sha256: "0".repeat(64),
          messageId: null,
          createdAt: new Date(),
        })
        .returning(),
    );
    const payload = {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id)),
      clientMsgId: "a-img",
      bodyMd: "",
      attachments: [row.id],
    };

    const first = await socket.emitWithAck("message.send", payload);
    expect(first).toMatchObject({
      ok: true,
      data: { message: { bodyMd: "", attachments: [toAttachment(row)] } },
    });
    const again = await socket.emitWithAck("message.send", payload);
    expect(again).toEqual(first);
    expect(route).toHaveBeenCalledTimes(1);
    expect((await listMessages(app.db, channel.id, { limit: 10 })).messages).toHaveLength(1);
  });

  it("런 핸들러 — runs 로 위임(userId 포함), HttpError 는 그 코드, 그 밖 예외는 INTERNAL + 로그", async () => {
    const logger = fakeLogger();
    const channel = await newChannel("solo-runs");
    const run = runState(channel.id);
    const replay: RunEventsReplayResult = { events: [textDelta(run.id, 1)], run };
    const interactionId = uuid();
    const approval = pendingApproval(channel.id);
    const runs = {
      activeRuns: vi.fn(async (_channelId: string) => [run]),
      pendingApprovals: vi.fn(async (_channelId: string) => [approval]),
      resolveApproval: vi.fn(
        async (_input: { approvalId: string; decision: ApprovalDecision; userId: string }) => {},
      ),
      abort: vi.fn(async (_runId: string, _userId: string) => {}),
      backgroundTasks: vi.fn((_channelId: string) => []),
      stopTask: vi.fn(async (_runId: string, _taskId: string, _userId: string) => {}),
      replay: vi.fn(
        async (_runId: string, _afterSeq: number, _userId: string, _attributed: boolean) => replay,
      ),
      interact: vi.fn(async () => ({ interactionId })),
      pressSurface: vi.fn(async () => ({ interactionId })),
    } satisfies RunsFacade;
    const socket = await start({ runs, logger: logger as unknown as Logger });

    const sub = await socket.emitWithAck("channel.subscribe", { channelId: channel.id });
    expect(sub).toMatchObject({ ok: true, data: { activeRuns: [run], pendingApprovals: [approval] } });
    expect(runs.activeRuns).toHaveBeenCalledWith(channel.id);
    expect(runs.pendingApprovals).toHaveBeenCalledWith(channel.id);

    expect(await socket.emitWithAck("run.abort", { runId: run.id })).toEqual({ ok: true, data: null });
    expect(runs.abort).toHaveBeenCalledWith(run.id, app.ownerUserId);
    expect(await socket.emitWithAck("task.stop", { runId: run.id, taskId: "bash_1" })).toEqual({
      ok: true,
      data: null,
    });
    expect(runs.stopTask).toHaveBeenCalledWith(run.id, "bash_1", app.ownerUserId);

    expect(await socket.emitWithAck("run.events.replay", { runId: run.id } as never)).toEqual({
      ok: true,
      data: replay,
    });
    expect(runs.replay).toHaveBeenCalledWith(run.id, 0, app.ownerUserId, false);

    const interact = { messageId: uuid(), componentId: "cmp_1", itemId: "ok", values: { a: 1 } };
    expect(await socket.emitWithAck("component.interact", interact)).toEqual({
      ok: true,
      data: { interactionId },
    });
    expect(runs.interact).toHaveBeenCalledWith({ ...interact, userId: app.ownerUserId });

    const approvalId = await storedApprovalId(channel.id);
    expect(await socket.emitWithAck("approval.resolve", { approvalId, decision: "deny" })).toEqual({
      ok: true,
      data: null,
    });
    expect(runs.resolveApproval).toHaveBeenCalledWith({
      approvalId,
      decision: "deny",
      userId: app.ownerUserId,
    });

    runs.abort.mockRejectedValueOnce(apiError("NOT_FOUND", "run not found"));
    expect(await socket.emitWithAck("run.abort", { runId: run.id })).toEqual({
      ok: false,
      error: { code: "NOT_FOUND", message: "run not found" },
    });
    expect(logger.error).not.toHaveBeenCalled();

    runs.abort.mockRejectedValueOnce(new Error("secret detail"));
    expect(await socket.emitWithAck("run.abort", { runId: run.id })).toEqual({
      ok: false,
      error: { code: "INTERNAL", message: "internal error" },
    });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "run.abort" }),
      "wire handler failed",
    );
  });
});

describe("wire 백프레셔 (wireMaxPending: 3)", () => {
  let app: App;
  let token: string;
  const sockets: WireClient[] = [];

  beforeAll(async () => {
    app = await bootTestApp({}, { wireMaxPending: 3 });
    await listen(app);
    ({ cookie: token } = await login(app));
  });
  afterAll(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await app.close();
  });

  it("(f) 미전송 큐가 차면 run.event 를 버리고 런별 1회 run.state { resync: true }, 비워지면 다시 보낸다", async () => {
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: "wire-f",
    });
    const slow = await connectWire(app, token);
    const fast = await connectWire(app, token);
    sockets.push(slow, fast);
    for (const socket of [slow, fast]) {
      expect(await socket.emitWithAck("channel.subscribe", { channelId: channel.id })).toMatchObject({
        ok: true,
      });
    }
    const seenSlow = recordEvents(slow, ["run.state", "run.event"]);
    const seenFast = recordEvents(fast, ["run.event"]);
    const run = runState(channel.id);
    const emitEvent = async (seq: number) =>
      app.db.section(async () =>
        app.bus.emit("run.event", { event: textDelta(run.id, seq), channelId: channel.id }),
      );
    const serverSlow = app.io.sockets.sockets.get(slow.id as string);
    if (!serverSlow) throw new Error("server socket");
    // engine.io Socket 의 writeBuffer — flush 때 새 배열로 바뀌므로 매번 프로퍼티로 읽는다
    const conn = serverSlow.conn as unknown as { writeBuffer: unknown[] };
    // 가짜 패킷은 noop 이어야 한다 — {} 는 flush 때 "undefined" 프레임으로 나가 클라이언트가 parser error 로 끊는다
    const clog = () =>
      conn.writeBuffer.push(
        { type: "noop", options: {} },
        { type: "noop", options: {} },
        { type: "noop", options: {} },
      );

    const started = waitFor(slow, "run.state");
    await app.db.section(async () => app.bus.emit("run.state", { run }));
    await started;
    const latest: RunState = { ...run, status: "tool" };
    await app.db.section(async () => app.bus.emit("run.state", { run: latest }));
    const first = waitFor(slow, "run.event", (p) => p.event.seq === 1);
    await emitEvent(1);
    await first;

    clog();
    await emitEvent(2); // 막힘 → 버림 + resync(보내면서 flush)
    clog(); // flush 직후 다시 막힘
    await emitEvent(3); // 버림, 같은 런 resync 는 이미 보냄
    await waitFor(fast, "run.event", (p) => p.event.seq === 3);
    await vi.waitFor(() => expect(conn.writeBuffer.length).toBe(0));

    const resumed = waitFor(slow, "run.event", (p) => p.event.seq === 4);
    await emitEvent(4); // 풀림 → 다시 보냄
    await resumed;

    clog();
    const again = waitFor(slow, "run.state", (p) => p.resync === true);
    await emitEvent(5); // 두 번째 막힘 → 다시 resync 1회
    await again;
    await vi.waitFor(() =>
      expect(seenFast.map((e) => (e.payload as { event: RunEvent }).event.seq)).toEqual([1, 2, 3, 4, 5]),
    );

    expect(seenSlow).toEqual([
      { event: "run.state", payload: { run } },
      { event: "run.state", payload: { run: latest } },
      { event: "run.event", payload: { event: expect.objectContaining({ seq: 1 }) } },
      { event: "run.state", payload: { run: latest, resync: true } },
      { event: "run.event", payload: { event: expect.objectContaining({ seq: 4 }) } },
      { event: "run.state", payload: { run: latest, resync: true } },
    ]);
  });
});
