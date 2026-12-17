/**
 * attachWireFanout 의 message.created 두 처리기 — 가짜 io 로 룸별 emit 순서를 본다. 실제 소켓 없이 처리기 자체만 잰다
 * (소켓을 붙이는 팬아웃은 realtime.dm-fanout.test.ts).
 */
import type { PushPayload } from "@dodok/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logger";
import { createAgentMessage, createUserMessage } from "../src/modules/messages/service";
import { insertRun } from "../src/modules/runs/store";
import { withReactions } from "../src/modules/reactions/service";
import { ServerBus } from "../src/realtime/bus";
import { attachWireFanout } from "../src/realtime/events";
import { channelRoom, userRoom, workspaceRoom } from "../src/realtime/socket";
import type { WireServer } from "../src/realtime/types";
import { newTestDb } from "./helpers/db";
import { seedChannelWithAgent } from "./helpers/seed";

vi.mock("../src/modules/reactions/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/modules/reactions/service")>();
  return { ...real, withReactions: vi.fn(real.withReactions) };
});

type Emitted = { room: string | string[]; event: string; payload: unknown };

function setup() {
  const db = newTestDb();
  const bus = new ServerBus();
  const ids = seedChannelWithAgent(db);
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
  const say = (bodyMd = "안녕", over: { threadRootId?: string; alsoInChannel?: boolean } = {}) =>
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

  it("채널 룸의 message.created 가 사이드바 channel.activity 보다 먼저 나간다(처리기 등록 순서)", () => {
    const t = setup();
    const message = t.say();
    expect(t.emitted.map((e) => [e.event, e.room])).toEqual([
      ["message.created", channelRoom(t.ids.channelId)],
      // channelAudience 는 룸 목록을 낸다(direct 는 참여자마다 user 룸) — 일반 채널은 workspace 룸 하나
      ["channel.activity", [workspaceRoom(t.ids.workspaceId)]],
    ]);
    expect(t.emitted[0]?.payload).toMatchObject({ message: { id: message.id } });
    t.fanout.close();
  });

  it("channel.activity 는 채널에도 보낸 답글에만 alsoInChannel 을 싣는다", () => {
    const t = setup();
    const root = t.say("루트");
    const also = t.say("채널에도", { threadRootId: root.id, alsoInChannel: true });
    const plain = t.say("스레드만", { threadRootId: root.id, alsoInChannel: false });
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

  it("message.created of a gather run reply carries runRoot.gather", () => {
    const t = setup();
    const m = t.say("@dev 맡긴 글");
    const wake = insertRun(t.db, {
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
    const reply = createAgentMessage(t.db, t.bus, {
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

  it("하이드레이션이 던지면 원본 메시지로 낸다(+warn) — 채널 룸 구독자가 그 글을 잃지 않는다", () => {
    const t = setup();
    vi.mocked(withReactions).mockImplementationOnce(() => {
      throw new Error("db down");
    });
    const message = t.say("하이드레이션 실패");
    expect(t.emitted.map((e) => e.event)).toEqual(["message.created", "channel.activity"]);
    expect(t.emitted[0]).toMatchObject({
      room: channelRoom(t.ids.channelId),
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

describe("attachWireFanout — me.notify", () => {
  it("me.notify reaches only that user's sockets", () => {
    const t = setup();
    const notification: PushPayload = {
      kind: "mention",
      channelId: t.ids.channelId,
      title: "dodok",
      body: "@dev가 불렀습니다",
      url: `/c/${t.ids.channelId}/s/${t.ids.conversationId}`,
      tag: `mention:${t.ids.conversationId}`,
    };
    t.emitted.length = 0;
    t.bus.emit("me.notify", { userId: t.ids.userId, notification });
    // userId 는 룸을 고르는 데만 — 페이로드에는 싣지 않는다
    expect(t.emitted).toEqual([
      { room: userRoom(t.ids.userId), event: "me.notify", payload: { notification } },
    ]);
    t.fanout.close();
  });
});
