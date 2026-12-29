/**
 * attachWireFanout 의 message.created 두 처리기 — 가짜 io 로 룸별 emit 순서를 본다. 실제 소켓 없이 처리기 자체만 잰다
 * (소켓을 붙이는 팬아웃은 realtime.dm-fanout.test.ts).
 */
import type { Message, PushPayload, RunEvent } from "@dodok/shared";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logger";
import { createAgentMessage, createUserMessage } from "../src/modules/messages/service";
import { insertRun, updateRun } from "../src/modules/runs/store";
import { withReactions } from "../src/modules/reactions/service";
import { ServerBus } from "../src/realtime/bus";
import { attachWireFanout } from "../src/realtime/events";
import { orgRooms } from "../src/realtime/rooms";
import type { WireServer } from "../src/realtime/types";
import { newTestDb } from "./helpers/db";
import { seedChannelWithAgent } from "./helpers/seed";
import { surfaceSetup } from "./helpers/surfaces";

vi.mock("../src/modules/reactions/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/modules/reactions/service")>();
  return { ...real, withReactions: vi.fn(real.withReactions) };
});

type Emitted = { room: string | string[]; event: string; payload: unknown };

async function setup() {
  const db = await newTestDb();
  const bus = new ServerBus();
  const ids = await seedChannelWithAgent(db);
  const emitted: Emitted[] = [];
  const io = {
    to: (room: string | string[]) => ({
      emit: (event: string, payload: unknown) => void emitted.push({ room, event, payload }),
    }),
  } as unknown as WireServer;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const fanout = attachWireFanout(io, bus, {
    db,
    logger: logger as unknown as Logger,
    workspaceId: ids.workspaceId,
  });
  let n = 0;
  const say = async (bodyMd = "안녕", over: { threadRootId?: string; alsoInChannel?: boolean } = {}) =>
    createUserMessage(db, bus, {
      conversationId: ids.conversationId,
      authorId: ids.userId,
      bodyMd,
      clientMsgId: `c${++n}`,
      ...over,
    });
  return { db, bus, ids, emitted, logger, fanout, say };
}

describe("attachWireFanout — message.created", () => {
  afterEach(() => {
    vi.mocked(withReactions).mockReset();
  });

  it("채널 룸의 message.created 가 사이드바 channel.activity 보다 먼저 나간다(처리기 등록 순서)", async () => {
    const t = await setup();
    const message = await t.say();
    expect(t.emitted.map((e) => [e.event, e.room])).toEqual([
      ["message.created", orgRooms(t.ids.workspaceId).channel(t.ids.channelId)],
      // channelAudience 는 룸 목록을 낸다(direct 는 참여자마다 user 룸) — 일반 채널은 workspace 룸 하나
      ["channel.activity", [orgRooms(t.ids.workspaceId).everyone]],
    ]);
    expect(t.emitted[0]?.payload).toMatchObject({ message: { id: message.id } });
    t.fanout.close();
  });

  it("channel.activity 는 채널에도 보낸 답글에만 alsoInChannel 을 싣는다", async () => {
    const t = await setup();
    const root = await t.say("루트");
    const also = await t.say("채널에도", { threadRootId: root.id, alsoInChannel: true });
    const plain = await t.say("스레드만", { threadRootId: root.id, alsoInChannel: false });
    const activity = (id: string) => {
      const seq = [root, also, plain].find((m) => m.id === id)?.seq;
      return t.emitted.find(
        (e) => e.event === "channel.activity" && (e.payload as { seq: number }).seq === seq,
      )?.payload;
    };
    expect(activity(also.id)).toMatchObject({ threadRootId: root.id, alsoInChannel: true });
    expect(activity(plain.id)).toMatchObject({ threadRootId: root.id });
    expect(activity(plain.id)).not.toHaveProperty("alsoInChannel");
    expect(activity(root.id)).not.toHaveProperty("alsoInChannel");
    t.fanout.close();
  });

  it("message.created of a gather run reply carries runRoot.gather", async () => {
    const t = await setup();
    const m = await t.say("@dev 맡긴 글");
    const wake = await insertRun(t.db, {
      channelId: t.ids.channelId,
      conversationId: t.ids.conversationId,
      agentId: t.ids.agentId,
      triggerKind: "gather",
      triggerMessageId: m.id,
      rootMessageId: m.id,
      relayDepth: 1,
      sessionKey: "k",
      createdAt: new Date(),
    });
    t.emitted.length = 0;
    const reply = await createAgentMessage(t.db, t.bus, {
      conversationId: t.ids.conversationId,
      agentId: t.ids.agentId,
      runId: wake.id,
      externalId: "o-wake",
      bodyMd: "정리",
    });
    expect(t.emitted[0]).toMatchObject({
      event: "message.created",
      payload: {
        message: { id: reply.id, runRoot: { runId: wake.id, triggerMessageId: m.id, gather: true } },
      },
    });
    t.fanout.close();
  });

  it("카드를 보낸 새 글과 그 카드를 고친 글에 카드와 답한 프로그램이 함께 실린다", async () => {
    const t = await surfaceSetup();
    const emitted: Emitted[] = [];
    const to = (room: string | string[]) => ({
      emit: (event: string, payload: unknown) => void emitted.push({ room, event, payload }),
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
    const fanout = attachWireFanout({ to } as unknown as WireServer, t.bus, {
      db: t.db,
      logger,
      workspaceId: t.workspaceId,
    });
    const run = await insertRun(t.db, {
      channelId: t.channelId,
      conversationId: t.conversationId,
      agentId: t.agentId,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: "k",
      createdAt: t.now(),
    });
    await updateRun(t.db, run.id, { program: "codex", modelLabel: "GPT-6.3" });
    const { surfaceId } = await t.send(undefined, { runId: run.id });
    await t.update(surfaceId!, "$/done = 8");
    const sent = (event: string) =>
      emitted.filter((e) => e.event === event).map((e) => (e.payload as { message: Message }).message);
    const by = { program: "codex", model: "GPT-6.3" };
    expect(sent("message.created")).toMatchObject([{ answeredBy: by, surface: { revision: 1 } }]);
    expect(sent("message.updated")).toMatchObject([{ answeredBy: by, surface: { revision: 2 } }]);
    fanout.close();
  });

  it("하이드레이션이 던지면 원본 메시지로 낸다(+warn) — 채널 룸 구독자가 그 글을 잃지 않는다", async () => {
    const t = await setup();
    vi.mocked(withReactions).mockImplementationOnce(() => {
      throw new Error("db down");
    });
    const message = await t.say("하이드레이션 실패");
    expect(t.emitted.map((e) => e.event)).toEqual(["message.created", "channel.activity"]);
    expect(t.emitted[0]).toMatchObject({
      room: orgRooms(t.ids.workspaceId).channel(t.ids.channelId),
      payload: { message: { id: message.id, bodyMd: "하이드레이션 실패" } },
    });
    expect(t.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: message.id }),
      "message.created hydration failed — sent unhydrated",
    );
    expect(t.logger.error).not.toHaveBeenCalled();
    t.fanout.close();
  });
});

describe("attachWireFanout — run.event 와 서브에이전트 소속(S17)", () => {
  type Sent = { id: string; event: string; payload: unknown };
  /** 채널 룸의 소켓 — 이름이 aware 로 시작하면 소속 칸을 안다. queued 는 미전송 큐의 길이 */
  async function setupRoom(members: Record<string, { queued?: number }>) {
    const db = await newTestDb();
    const bus = new ServerBus();
    const ids = await seedChannelWithAgent(db);
    const sent: Sent[] = [];
    const room = orgRooms(ids.workspaceId).channel(ids.channelId);
    const socketOf = (id: string) => ({
      id,
      data: { features: new Set(id.startsWith("aware") ? ["subagentAttribution"] : []) },
      conn: { writeBuffer: Array.from({ length: members[id]?.queued ?? 0 }) },
      emit: (event: string, payload: unknown) => void sent.push({ id, event, payload }),
    });
    const names = Object.keys(members);
    const to = (except: string[]) => ({
      except: (more: string[]) => to([...except, ...more]),
      emit: (event: string, payload: unknown) => {
        for (const id of names) if (!except.includes(id)) sent.push({ id, event, payload });
      },
    });
    const io = {
      to: () => to([]),
      sockets: {
        adapter: { rooms: new Map([[room, new Set(names)]]) },
        sockets: new Map(names.map((id) => [id, socketOf(id)])),
      },
    } as unknown as WireServer;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    attachWireFanout(io, bus, {
      db,
      logger: logger as unknown as Logger,
      workspaceId: ids.workspaceId,
      maxPending: 1,
    });
    const run = await insertRun(db, {
      channelId: ids.channelId,
      conversationId: ids.conversationId,
      agentId: ids.agentId,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: "k",
      createdAt: new Date(),
    });
    const sub = uuid();
    const base = { runId: run.id, seq: 1, ts: new Date().toISOString(), subagentRunId: sub };
    const emit = async (event: RunEvent) => bus.emit("run.event", { event, channelId: ids.channelId });
    return { sent, logger, run, base, emit };
  }

  it("소속 붙은 이벤트는 아는 소켓에만, SUBAGENT_STARTED 는 모르는 소켓에 label 을 채워 보낸다", async () => {
    const t = await setupRoom({ aware: {}, old: {} });
    const inner: RunEvent = { ...t.base, type: "STEP_STARTED", stepName: "안" };
    await t.emit(inner);
    expect(t.sent).toEqual([{ id: "aware", event: "run.event", payload: { event: inner } }]);
    t.sent.length = 0;
    const started: RunEvent = { ...t.base, type: "SUBAGENT_STARTED", name: "Explore" };
    await t.emit(started);
    expect(t.sent).toHaveLength(2);
    expect(t.sent).toContainEqual({ id: "aware", event: "run.event", payload: { event: started } });
    expect(t.sent).toContainEqual({
      id: "old",
      event: "run.event",
      payload: { event: { ...started, label: "Explore" } },
    });
  });

  it("막힌 소켓 — 모르는 소켓은 소속 붙은 이벤트로 resync 하지 않고, 끝난 런의 늦은 활동은 저장된 상태로 resync 한다", async () => {
    const t = await setupRoom({ aware: { queued: 1 }, awareIdle: {}, old: { queued: 1 } });
    // run.state 를 본 적 없는(이미 끝나 잊은) 런
    const inner: RunEvent = { ...t.base, type: "STEP_STARTED", stepName: "안" };
    await t.emit(inner);
    await t.emit({ ...inner, seq: 2 });
    expect(t.sent.map((s) => [s.id, s.event])).toEqual([
      ["awareIdle", "run.event"],
      ["aware", "run.state"],
      ["awareIdle", "run.event"],
    ]);
    expect(t.sent[1]?.payload).toMatchObject({ run: { id: t.run.id }, resync: true });
    expect(t.logger.warn).not.toHaveBeenCalled();
  });

  it("끝난 런의 resync 기록은 서브에이전트가 끝나면 지운다 — 다른 서브에이전트의 다음 활동은 다시 resync 한다", async () => {
    const t = await setupRoom({ aware: { queued: 1 } });
    const inner: RunEvent = { ...t.base, type: "STEP_STARTED", stepName: "안" };
    await t.emit(inner);
    await t.emit({ ...t.base, seq: 2, type: "SUBAGENT_FINISHED" });
    expect(t.sent).toHaveLength(1);
    await t.emit({ ...inner, seq: 3, subagentRunId: uuid() });
    expect(t.sent.map((s) => s.event)).toEqual(["run.state", "run.state"]);
  });
});

describe("attachWireFanout — me.notify", () => {
  it("me.notify reaches only that user's sockets", async () => {
    const t = await setup();
    const notification: PushPayload = {
      kind: "mention",
      channelId: t.ids.channelId,
      title: "dodok",
      body: "@dev가 불렀습니다",
      url: `/c/${t.ids.channelId}/s/${t.ids.conversationId}`,
      tag: `mention:${t.ids.conversationId}`,
    };
    t.emitted.length = 0;
    await t.bus.emit("me.notify", { userId: t.ids.userId, notification });
    // userId 는 룸을 고르는 데만 — 페이로드에는 싣지 않는다
    expect(t.emitted).toEqual([
      { room: orgRooms(t.ids.workspaceId).user(t.ids.userId), event: "me.notify", payload: { notification } },
    ]);
    t.fanout.close();
  });
});
