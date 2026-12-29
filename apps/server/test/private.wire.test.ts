/**
 * 참여자만 읽는 채널의 일이 실시간으로 남에게 가지 않는가 — 받는 사람, 이미 들어와 있던 연결, 알림. 이벤트는 계약의 이름을 모두 표에 둔다:
 * 새 이름을 더하면 타입 검사가 떨어지고, 팬아웃이 내는 이름이 표와 다르면 시험이 떨어진다
 */
import { readFileSync } from "node:fs";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import type { ClientToServerEvents, ServerToClientEvents } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { approvals, channels, runs } from "../src/db/schema";
import { getApproval } from "../src/modules/approvals/store";
import { addMember, getChannel, listMembers } from "../src/modules/channels/service";
import { getConversation } from "../src/modules/conversations/store";
import { createAgentMessage, createUserMessage, getMessage } from "../src/modules/messages/service";
import { createTriggerLookups, attachPushTriggers } from "../src/modules/push/service";
import type { PushTarget } from "../src/modules/push/triggers";
import { LIMITS } from "../src/modules/ops/limits";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { newAgent } from "./helpers/control";
import {
  bearer,
  blurred,
  ghostOf,
  leaks,
  makePrivate,
  type Room,
  seedRoom,
  type User,
} from "./helpers/private";
import { connectWire, type WireClient } from "./helpers/wire";

/** 채널의 것이 어떻게 가는가 — room 은 들어온 사람, readers 는 읽는 사람 각자, self 는 그 사람 자신, open 은 채널의 것이 없어 모두에게 */
const EVENTS: Record<keyof ServerToClientEvents, "room" | "readers" | "self" | "open"> = {
  "message.created": "room",
  "message.updated": "room",
  "run.state": "room",
  "run.event": "room",
  "tasks.updated": "room",
  "approval.requested": "readers",
  "approval.resolved": "readers",
  "channel.created": "readers",
  "channel.updated": "readers",
  "channel.member.changed": "room",
  "channel.hidden": "readers",
  "conversation.created": "room",
  "conversation.updated": "room",
  "document.changed": "room",
  "board.changed": "room",
  "conversation.agent_settings": "room",
  "conversation.agents": "room",
  "conversation.read": "self",
  "channel.activity": "readers",
  "channel.work": "readers",
  "channel.work.snapshot": "self",
  "people.changed": "open",
  "agents.changed": "open",
  typing: "room",
  "adapter.status": "open",
  "setup.status": "open",
  "connections.changed": "open",
  "ops.event": "open",
  "system.notice": "readers",
  "me.status": "self",
  "me.sidebar": "self",
  "me.sessionLayout": "self",
  "me.notify": "self",
  "presence.changed": "open",
  "presence.snapshot": "open",
};

const CALLS: Record<keyof ClientToServerEvents, ((r: Room) => object) | null> = {
  "channel.subscribe": (r) => ({ channelId: r.channelId }),
  "channel.unsubscribe": null, // 나가기만 한다
  "message.send": (r) => ({
    channelId: r.channelId,
    conversationId: r.conversationId,
    clientMsgId: "같은 값",
    bodyMd: "글",
  }),
  "run.abort": (r) => ({ runId: r.runId }),
  "task.stop": (r) => ({ runId: r.runId, taskId: "t" }),
  "run.events.replay": (r) => ({ runId: r.runId }),
  "component.interact": (r) => ({
    messageId: r.cardMessageId,
    componentId: "c",
    itemId: "i",
    values: {},
  }),
  "surface.action": (r) => ({
    messageId: r.cardMessageId,
    surfaceId: r.surfaceId,
    sourceComponentId: "stop",
    componentsRevision: 1,
    inputs: {},
    seenContext: { total: 8 },
    seenTexts: ["중지", "배포 중지"],
  }),
  "approval.resolve": (r) => ({ approvalId: r.approvalId, decision: "deny" }),
  "reaction.set": (r) => ({ messageId: r.messageId, emoji: "👍", on: true }),
  typing: null, // 답이 없다 — 아래가 방에 없는 소켓의 것이 퍼지지 않는지 본다
  "presence.update": null, // 자기 화면의 상태
  "conversation.read": (r) => ({ conversationId: r.conversationId, seq: 1 }),
};

const settle = async () => new Promise((resolve) => setTimeout(resolve, 150));

describe("참여자만 읽는 채널 — 실시간", () => {
  let app: App;
  const adapter = new FakeAdapter();
  let mia: User;
  let kai: User;
  let jun: User;
  let owner: User;
  let agentId: string;
  let room: Room;
  let sockets: WireClient[] = [];
  type Seen = { event: string; text: string }[];
  const listen = async (user: User): Promise<{ socket: WireClient; seen: Seen }> => {
    const socket = await connectWire(app, user.token);
    sockets.push(socket);
    const seen: Seen = [];
    socket.onAny((event: string, payload: unknown) => {
      seen.push({ event, text: JSON.stringify(payload) ?? "" });
    });
    return { socket, seen };
  };
  const subscribe = async (socket: WireClient) =>
    socket.emitWithAck("channel.subscribe", { channelId: room.channelId } as never);
  const ofRoom = (seen: Seen) => seen.filter((s) => leaks(s.text, room).length > 0).map((s) => s.event);

  beforeAll(async () => {
    const wire = { perMin: 100_000, burst: 100_000 };
    app = await bootTestApp(
      {},
      {
        adapters: [adapter],
        limits: {
          ...LIMITS,
          restPerMin: 100_000,
          wire: { heavy: wire, replay: wire, approval: wire, chatter: wire },
        },
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = { id: app.ownerUserId, token: (await login(app)).token };
    mia = await userWithRole(app, "mia", "member");
    kai = await userWithRole(app, "kai", "admin");
    jun = await userWithRole(app, "jun", "member");
    agentId = (await newAgent(app, "scribe")).id;
  }, 60_000);
  beforeEach(async () => {
    for (const s of sockets) s.close();
    sockets = [];
    room = await seedRoom(app, {
      mark: `비밀표시${uuid().slice(-6)}`,
      creator: mia,
      people: [kai],
      agentId,
      admin: kai,
    });
    await makePrivate(app, room.channelId);
  });
  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });

  const row = async () => (await getChannel(app.db, room.channelId))!;
  /** 그 채널에서 일어날 수 있는 일을 한 번씩 */
  async function everything() {
    const { conversationId, channelId } = room;
    const { bus, db } = app;
    await createUserMessage(db, bus, {
      conversationId,
      authorId: mia.id,
      bodyMd: `${room.mark} 새 글`,
      clientMsgId: uuid(),
    });
    await createAgentMessage(db, bus, { conversationId, agentId, externalId: uuid(), bodyMd: room.mark });
    await bus.emit("message.updated", { message: (await getMessage(db, room.messageId))! });
    const [run] = await db.select().from(runs).where(eq(runs.id, room.runId));
    await app.orchestrator.signal(run!.id, { kind: "gateway_started" });
    const approval = (await getApproval(db, room.approvalId))!;
    await bus.emit("approval.requested", { approval });
    await bus.emit("approval.resolved", { approval });
    await bus.emit("channel.created", { channel: await row() });
    await bus.emit("channel.updated", { channel: await row() });
    await bus.emit("channel.member.changed", { channelId, members: await listMembers(db, channelId) });
    const conversation = (await getConversation(db, conversationId))!;
    await bus.emit("conversation.created", { conversation });
    await bus.emit("conversation.updated", { conversation });
    await bus.emit("conversation.agents", { channelId, conversationId, invited: [] });
    await bus.emit("document.changed", { channelId, documentId: room.documentId });
    await bus.emit("board.changed", { channelId, itemId: room.itemId });
    await bus.emit("tasks.updated", { channelId, conversationId, agentId, tasks: [] } as never);
    await bus.emit("typing", { channelId, conversationId, actorType: "agent", actorId: agentId });
    // 작업 중 신호 — 도는 실행이 끝나 값이 바뀐다
    await app.orchestrator.abort(room.runId);
  }

  it("팬아웃이 내는 이름이 모두 표에 있다", () => {
    const src = ["events.ts", "socket.ts"].map((f) =>
      readFileSync(new URL(`../src/realtime/${f}`, import.meta.url), "utf8"),
    );
    const names = new Set(src.flatMap((s) => [...s.matchAll(/emit\(\s*"([a-zA-Z._]+)"/g)].map((m) => m[1]!)));
    expect([...names].filter((n) => !(n in EVENTS))).toEqual([]);
    expect(names.size).toBeGreaterThan(30);
  });

  it("구독은 참여자만 되고, 남에게는 어떤 이벤트도 가지 않는다", async () => {
    const inside = await listen(mia);
    const out = [await listen(owner), await listen(jun)];
    expect(await subscribe(inside.socket)).toMatchObject({ ok: true });
    for (const o of out) {
      const real = await subscribe(o.socket);
      const none = await o.socket.emitWithAck("channel.subscribe", { channelId: uuid() } as never);
      expect(real).toEqual(none);
    }
    await everything();
    await settle();
    for (const o of out) expect(ofRoom(o.seen)).toEqual([]);
    // 참여자에게는 갔다 — 아무것도 내지 않아 통과한 것이 아니다
    const got = new Set(ofRoom(inside.seen));
    for (const name of [
      "message.created",
      "message.updated",
      "run.state",
      "approval.requested",
      "approval.resolved",
      "channel.created",
      "channel.updated",
      "channel.member.changed",
      "channel.activity",
      "channel.work",
      "conversation.created",
      "conversation.updated",
      "document.changed",
      "board.changed",
      "tasks.updated",
      "typing",
    ])
      expect(got, name).toContain(name);
  });

  it("구독하지 않은 참여자에게는 목록에 쓰는 신호만 간다", async () => {
    const away = await listen(kai);
    await everything();
    await settle();
    const got = new Set(ofRoom(away.seen));
    for (const name of got) expect(["readers", "self"], name).toContain(EVENTS[name as never]);
    expect(got).toContain("channel.activity");
  });

  it("채널의 행은 옛 화면도 아는 모양으로 나간다", async () => {
    const inside = await listen(mia);
    await app.bus.emit("channel.updated", { channel: await row() });
    await settle();
    const sent = JSON.parse(inside.seen.find((s) => s.event === "channel.updated")!.text);
    expect(sent.channel).toMatchObject({ kind: "channel", visibility: "private" });
  });

  for (const [name, body] of Object.entries(CALLS)) {
    if (body === null) continue;
    it(`${name} — 못 읽는 사람에게는 없는 것과 같다`, async () => {
      const ghost = ghostOf(room);
      for (const user of [owner, jun]) {
        const { socket } = await listen(user);
        const ask = async (r: Room) =>
          blurred(JSON.stringify(await socket.emitWithAck(name as "reaction.set", body(r) as never)), r);
        const real = await ask(room);
        expect(real).toBe(await ask(ghost));
        expect(real).toContain("NOT_FOUND");
      }
    });
  }

  it("방에 없는 사람의 입력 중 표시는 퍼지지 않는다", async () => {
    const inside = await listen(mia);
    await subscribe(inside.socket);
    const { socket } = await listen(jun);
    socket.emit("typing", { channelId: room.channelId, conversationId: room.conversationId } as never);
    await settle();
    expect(ofRoom(inside.seen)).not.toContain("typing");
  });

  it("이미 들어와 있던 사람을 내보내면 그 뒤로 아무것도 가지 않는다 — 탭이 둘이어도, 다시 붙어도", async () => {
    const inside = await listen(mia);
    await subscribe(inside.socket);
    const tabs = [await listen(kai), await listen(kai)];
    for (const t of tabs) await subscribe(t.socket);
    await settle();
    // 접속하면서 받은 작업 중 목록은 아직 참여자일 때의 것이다
    for (const t of tabs) t.seen.length = 0;
    const res = await app.fastify.inject({
      method: "DELETE",
      url: `/api/v1/orgs/default/channels/${room.channelId}/members/${kai.id}`,
      headers: bearer(mia),
    });
    expect(res.statusCode, res.body).toBe(200);
    await settle();
    for (const t of tabs) {
      // 목록에서 뺄 수 있게 한 번 알리고, 남은 사람의 목록은 보내지 않는다
      expect(ofRoom(t.seen)).toEqual(["channel.hidden"]);
      t.seen.length = 0;
    }
    await everything();
    await settle();
    for (const t of tabs) {
      expect(ofRoom(t.seen)).toEqual([]);
      expect(await subscribe(t.socket)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    }
    const again = await listen(kai);
    await settle();
    expect(ofRoom(again.seen)).toEqual([]);
    expect(ofRoom(inside.seen)).not.toContain("channel.hidden");
    expect(ofRoom(inside.seen)).toContain("message.created");
  });

  it("다른 길로 참여자에서 빠졌어도, 참여자가 바뀌었다는 알림이 방을 맞춘다", async () => {
    const stale = await listen(kai);
    await subscribe(stale.socket);
    const { removeSeat } = await import("./helpers/private");
    await removeSeat(app, room.channelId, kai.id);
    await app.bus.emit("channel.member.changed", {
      channelId: room.channelId,
      members: await listMembers(app.db, room.channelId),
    });
    await settle();
    stale.seen.length = 0;
    await everything();
    await settle();
    expect(ofRoom(stale.seen)).toEqual([]);
  });

  it("목록에서 지우면 참여자에게만 알린다", async () => {
    const inside = await listen(mia);
    const out = await listen(owner);
    await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, room.channelId));
    const res = await app.fastify.inject({
      method: "POST",
      url: `/api/v1/orgs/default/channels/${room.channelId}/hide`,
      headers: bearer(kai),
    });
    expect(res.statusCode, res.body).toBe(200);
    await settle();
    expect(ofRoom(inside.seen)).toContain("channel.hidden");
    expect(ofRoom(out.seen)).toEqual([]);
  });

  it("작업 중 신호의 스냅숏과 답할 사람 — 참여하지 않은 관리자는 들지 않고, 요청한 사람은 답할 수 있다", async () => {
    await app.db
      .update(approvals)
      .set({ kind: "exec", requestedBy: mia.id })
      .where(eq(approvals.id, room.approvalId));
    const work = async (user: User) => {
      const { seen } = await listen(user);
      await settle();
      const all = JSON.parse(seen.find((s) => s.event === "channel.work.snapshot")!.text) as {
        channels: { channelId: string; needsReply: boolean }[];
      };
      return all.channels.find((c) => c.channelId === room.channelId);
    };
    expect(await work(owner)).toBeUndefined();
    expect(await work(jun)).toBeUndefined();
    expect(await work(mia)).toMatchObject({ needsReply: true });
    expect(await work(kai)).toMatchObject({ needsReply: true });
  });

  it("승인은 요청한 사람과 참여한 관리자만 결정한다", async () => {
    await addMember(app.db, room.channelId, { memberType: "user", memberId: jun.id }, app.logger);
    const decide = async (user: User) => {
      await app.db
        .update(approvals)
        .set({ kind: "exec", requestedBy: mia.id, status: "pending" })
        .where(eq(approvals.id, room.approvalId));
      const { socket } = await listen(user);
      const ack = (await socket.emitWithAck("approval.resolve", {
        approvalId: room.approvalId,
        decision: "deny",
      } as never)) as { ok: boolean; error?: { code: string } };
      return ack.ok ? "ok" : ack.error?.code;
    };
    expect(await decide(jun)).toBe("FORBIDDEN");
    expect(await decide(owner)).toBe("NOT_FOUND");
    expect(adapter.calls.resolveApproval).toEqual([]);
    // 어댑터까지 갔으면 판정을 지난 것이다 — 가짜 어댑터는 심어 둔 이 승인을 모른다
    for (const [i, user] of [mia, kai].entries()) {
      await decide(user);
      expect(adapter.calls.resolveApproval).toHaveLength(i + 1);
    }
  });

  it("푸시와 데스크톱 알림은 참여자에게만 — 받을 사람을 잘못 골라도 걷는다", async () => {
    const sent: PushTarget[] = [];
    const { ServerBus } = await import("../src/realtime/bus");
    const bus = new ServerBus();
    const real = createTriggerLookups(app.db, app.workspaceId);
    const off = attachPushTriggers(
      bus,
      { dispatch: async (t) => void sent.push(...t) },
      // 멤버 조회가 모두를 돌려주는 잘못
      { ...real, humanMembers: async () => [owner.id, jun.id, mia.id, kai.id] },
      app.logger,
    );
    const mention = await createUserMessage(app.db, app.bus, {
      conversationId: room.conversationId,
      authorId: mia.id,
      bodyMd: `<@u:${kai.id}> 봐 주세요`,
      clientMsgId: uuid(),
    });
    await bus.emit("message.created", {
      message: { ...mention, mentions: { users: [owner.id, jun.id, kai.id], agents: [] } },
    });
    const approval = (await getApproval(app.db, room.approvalId))!;
    await bus.emit("approval.requested", { approval: { ...approval, id: uuid(), kind: "exec" } });
    off.close();
    const got = [...new Set(sent.map((t) => t.userId))].sort();
    expect(got).toEqual([kai.id, mia.id].sort());
    expect(sent[0]!.payload.body).toContain(`#${room.mark}-방`);
  });

  it("프롬프트를 적용하지 못한 알림도 참여자에게만", async () => {
    const inside = await listen(mia);
    const out = await listen(owner);
    const original = adapter.syncChannelConfig;
    adapter.syncChannelConfig = async () => {
      throw new Error("닿지 않음");
    };
    try {
      const res = await app.fastify.inject({
        method: "PATCH",
        url: `/api/v1/orgs/default/channels/${room.channelId}`,
        headers: bearer(kai),
        payload: { prompt: `${room.mark} 새 지시` },
      });
      expect(res.statusCode, res.body).toBe(200);
      await settle();
    } finally {
      adapter.syncChannelConfig = original;
    }
    const notices = (seen: Seen) => seen.filter((s) => s.event === "system.notice");
    expect(notices(inside.seen)).toHaveLength(1);
    expect(notices(out.seen)).toEqual([]);
  });

  it("멘션은 참여자만 가리키고, 멘션했다고 참여자가 되지 않는다", async () => {
    const message = await createUserMessage(app.db, app.bus, {
      conversationId: room.conversationId,
      authorId: mia.id,
      bodyMd: `@jun <@u:${jun.id}> @kai 봐 주세요`,
      clientMsgId: uuid(),
    });
    expect(message.mentions.users).toEqual([kai.id]);
    const people = (await listMembers(app.db, room.channelId)).filter((m) => m.memberType === "user");
    expect(people.map((m) => m.memberId).sort()).toEqual([kai.id, mia.id].sort());
  });
});
