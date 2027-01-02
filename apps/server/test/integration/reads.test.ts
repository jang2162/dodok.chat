/**
 * 읽지 않음 팬아웃(읽지 않음 스펙 「서버」·「wire」 절, 계획 판정 PU2~PU4) — 사용자 A 의 소켓 둘과 B 의 소켓 하나, 셋 다 채널 룸에
 * 들어가지 않은 채로 workspace 룸·user 룸 신호만 본다. 실제 서버를 띄우고(FakeAdapter) wire 로 보낸다.
 */
import { ChannelActivity } from "@dodok/shared";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../../src/app";
import { eq } from "drizzle-orm";
import { channels } from "../../src/db/schema";
import { createChannel } from "../../src/modules/channels/service";
import {
  createAutomationMessage,
  createSystemMessage,
  createUserMessage,
} from "../../src/modules/messages/service";
import { bootTestApp, login, userWithRole } from "../helpers/app";
import { connectWire, recordEvents, type WireClient, waitFor } from "../helpers/wire";
import { channelConversation, sendTarget } from "../helpers/seed";

describe("통합 — 읽지 않음 팬아웃", () => {
  let app: App;
  let a: { id: string; cookie: string };
  let b: { id: string; cookie: string };
  let a1: WireClient;
  let a2: WireClient;
  let bs: WireClient;
  let n = 0;
  const sockets: WireClient[] = [];

  beforeAll(async () => {
    app = await bootTestApp();
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    a = await userWithRole(app, "reads-a", "member");
    b = await userWithRole(app, "reads-b", "member");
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
  /** 같은 연결의 ack 왕복 — 그 앞에 서버가 이 소켓에 보낸 이벤트는 모두 도착해 있다 */
  const roundTrip = (socket: WireClient) => socket.emitWithAck("channel.unsubscribe", { channelId: uuid() });
  const channel = async () =>
    createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: `reads-${++n}`,
    });
  // extra 에 conversationId: undefined 와 newConversation 을 주면 새 세션으로 보낸다(sendTarget 이 고른 세션을 지운다)
  const send = async (socket: WireClient, channelId: string, extra: Record<string, unknown> = {}) =>
    socket.emitWithAck(
      "message.send",
      JSON.parse(
        JSON.stringify({
          channelId,
          ...(await sendTarget(app.db, channelId, extra["threadRootId"] as string | undefined)),
          clientMsgId: `c-${++n}`,
          bodyMd: "hi",
          ...extra,
        }),
      ),
    );
  const ready = async () => {
    [a1, a2, bs] = [await wire(a.cookie), await wire(a.cookie), await wire(b.cookie)];
  };
  const unwrap = <T>(res: { ok: true; data: T } | { ok: false; error: { code: string } }): T => {
    if (!res.ok) throw new Error(res.error.code);
    return res.data;
  };

  describe("channel.activity", () => {
    /**
     * 반드시 activity 가 나갈 에이전트 글 하나를 내고 기다려 그 작성자 id 를 돌려준다. 「내지 않는다」 사례는 이것을 끝에 내고 받은 것이
     * 이것 하나뿐인지 본다 — 팬아웃 자체가 멈춰도(하이드레이션 예외 등) 아무것도 안 와 통과하지 않게. 같은 버스·같은 소켓이라 앞서
     * 낸 것이 나갔다면 이것보다 먼저 와 있다
     */
    const control = async (channelId: string): Promise<string> => {
      const authorId = uuid();
      const seen = waitFor(a1, "channel.activity", (p) => p.authorId === authorId);
      await app.db.section(async () =>
        app.bus.emit("message.created", {
          message: {
            id: uuid(),
            channelId,
            conversationId: channelId,
            seq: 1,
            kind: "normal",
            authorType: "agent",
            authorId,
            bodyMd: "x",
            mentions: { users: [], agents: [] },
            reactions: [],
          } as never,
        }),
      );
      await seen;
      return authorId;
    };
    const authorsOf = (seen: { payload: unknown }[]) =>
      seen.map((e) => (e.payload as { authorId: string }).authorId);

    it("B 가 최상위를 보내면 A 의 두 소켓이 본문 없는 신호를 받는다", async () => {
      await ready();
      const ch = await channel();
      const got = [waitFor(a1, "channel.activity"), waitFor(a2, "channel.activity")];
      const sent = unwrap(await send(bs, ch.id)).message;
      for (const p of await Promise.all(got)) {
        expect(ChannelActivity.parse(p)).toEqual({
          channelId: ch.id,
          conversationId: sent.conversationId,
          seq: sent.seq,
          authorType: "user",
          authorId: b.id,
          mentionedUserIds: [],
        });
        expect(p).not.toHaveProperty("threadRootId");
        expect(p).not.toHaveProperty("bodyMd");
      }
    });

    it("B 가 A 를 멘션한 스레드 답글 — threadRootId·mentionedUserIds 에 A", async () => {
      await ready();
      const ch = await channel();
      const root = unwrap(await send(bs, ch.id)).message;
      const seen = waitFor(a1, "channel.activity", (p) => p.threadRootId === root.id);
      await send(bs, ch.id, { bodyMd: "@reads-a ping", threadRootId: root.id });
      expect(await seen).toMatchObject({
        channelId: ch.id,
        conversationId: root.conversationId,
        threadRootId: root.id,
        authorId: b.id,
        mentionedUserIds: [a.id],
      });
    });

    it("시스템 메시지는 activity 를 내지 않는다", async () => {
      await ready();
      const ch = await channel();
      const seen = recordEvents(a1, ["channel.activity"]);
      await createSystemMessage(app.db, app.bus, {
        conversationId: await channelConversation(app.db, ch.id),
        bodyMd: "공지",
        kind: "info",
      });
      const controlId = await control(ch.id);
      expect(authorsOf(seen)).toEqual([controlId]);
    });

    // 시스템 메시지는 kind·authorType·authorId 거름 셋이 모두 막는다(위 사례는 셋을 다 빼야 실패한다) — kind·authorType 거름은
    // 작성자가 있는 꼴로 하나씩 따로 잠근다
    it("kind 가 normal 이 아니면 작성자가 있어도 activity 를 내지 않는다", async () => {
      await ready();
      const ch = await channel();
      const seen = recordEvents(a1, ["channel.activity"]);
      await app.db.section(async () =>
        app.bus.emit("message.created", {
          message: {
            id: uuid(),
            channelId: ch.id,
            conversationId: ch.id,
            seq: 1,
            kind: "system",
            authorType: "agent",
            authorId: uuid(),
            bodyMd: "x",
            mentions: { users: [], agents: [] },
            reactions: [],
          } as never,
        }),
      );
      const controlId = await control(ch.id);
      expect(authorsOf(seen)).toEqual([controlId]);
    });

    it("authorType 이 user·agent·automation 이 아니면 작성자가 있어도 activity 를 내지 않는다", async () => {
      await ready();
      const ch = await channel();
      const seen = recordEvents(a1, ["channel.activity"]);
      for (const authorType of ["system", "bogus"])
        await app.db.section(async () =>
          app.bus.emit("message.created", {
            message: {
              id: uuid(),
              channelId: ch.id,
              conversationId: ch.id,
              seq: 1,
              kind: "normal",
              authorType,
              authorId: uuid(),
              bodyMd: "x",
              mentions: { users: [], agents: [] },
              reactions: [],
            } as never,
          }),
        );
      const controlId = await control(ch.id);
      expect(authorsOf(seen)).toEqual([controlId]);
    });

    // 새 글마다 하이드레이션이 리액션을 질의하므로 던질 수 있다(DB 오류) — 그래도 읽지 않음 신호는 잃지 않는다
    it("하이드레이션이 던져도 channel.activity 는 나간다", async () => {
      await ready();
      const ch = await channel();
      const agentId = uuid();
      const failed = vi.spyOn(app.logger, "warn");
      try {
        const seen = waitFor(a1, "channel.activity");
        // reactions 가 없는 꼴 — withReactions 가 그것을 읽다 던진다
        await app.db.section(async () =>
          app.bus.emit("message.created", {
            message: {
              id: uuid(),
              channelId: ch.id,
              conversationId: ch.id,
              seq: 1,
              kind: "normal",
              authorType: "agent",
              authorId: agentId,
              bodyMd: "x",
              mentions: { users: [], agents: [] },
            } as never,
          }),
        );
        expect(await seen).toMatchObject({ channelId: ch.id, authorType: "agent", authorId: agentId });
        // 전제 — 하이드레이션이 실제로 던졌다(아니면 이 사례는 아무것도 보지 않는다). 채널 룸에는 원본으로 냈다(realtime.events.test.ts)
        expect(failed).toHaveBeenCalledWith(
          expect.objectContaining({ messageId: expect.any(String) }),
          "message.created hydration failed — sent unhydrated",
        );
      } finally {
        failed.mockRestore();
      }
    });

    // 푸시 트리거는 silent 를 건너뛰지만 activity 는 아니다 — 연결을 닫은 런·보관한 에이전트의 늦은 정본도 저장된 새 글이다
    it("silent 메시지(늦게 온 정본)도 activity 를 낸다", async () => {
      await ready();
      const ch = await channel();
      const agentId = uuid();
      const seen = waitFor(a1, "channel.activity");
      await app.db.section(async () =>
        app.bus.emit("message.created", {
          message: {
            id: uuid(),
            channelId: ch.id,
            conversationId: ch.id,
            seq: 1,
            kind: "normal",
            authorType: "agent",
            authorId: agentId,
            bodyMd: "x",
            mentions: { users: [], agents: [] },
            reactions: [],
          } as never,
          silent: true,
        }),
      );
      expect(await seen).toMatchObject({ channelId: ch.id, authorType: "agent", authorId: agentId });
    });

    it("자동화 글은 authorType automation·authorId 자동화 id 로 나가고, 멘션된 사람이 실린다", async () => {
      await ready();
      const ch = await channel();
      const automationId = uuid();
      const seen = waitFor(a1, "channel.activity", (p) => p.channelId === ch.id);
      const message = await createAutomationMessage(app.db, app.bus, {
        conversationId: await channelConversation(app.db, ch.id),
        automationId,
        bodyMd: "@reads-a 확인해 주세요",
      });
      const activity = await seen;
      expect(ChannelActivity.parse(activity)).toEqual({
        channelId: ch.id,
        conversationId: message.conversationId,
        seq: message.seq,
        authorType: "automation",
        authorId: automationId,
        mentionedUserIds: [a.id],
      });
    });

    it("에이전트 글은 authorType agent 로 나간다", async () => {
      await ready();
      const ch = await channel();
      const agentId = uuid();
      const seen = waitFor(a1, "channel.activity");
      await app.db.section(async () =>
        app.bus.emit("message.created", {
          message: {
            id: uuid(),
            channelId: ch.id,
            conversationId: ch.id,
            seq: 1,
            kind: "normal",
            authorType: "agent",
            authorId: agentId,
            bodyMd: "x",
            mentions: { users: [], agents: [] },
            reactions: [],
          } as never,
        }),
      );
      expect(await seen).toMatchObject({ authorType: "agent", authorId: agentId });
    });
  });

  describe("conversation.read", () => {
    it("A 의 소켓 1 이 보내면 ack 에 저장된 위치, 소켓 2 가 conversation.read 를 받는다 — B 는 받지 않는다", async () => {
      await ready();
      const ch = await channel();
      const ownRead = waitFor(bs, "conversation.read");
      const sent = unwrap(await send(bs, ch.id)).message;
      await ownRead; // 자기 글의 읽음은 답보다 늦게 온다
      const seenB = recordEvents(bs, ["conversation.read"]);
      const got = waitFor(a2, "conversation.read");
      const res = await a1.emitWithAck("conversation.read", {
        conversationId: sent.conversationId,
        seq: sent.seq,
      });
      expect(res).toEqual({ ok: true, data: { lastReadSeq: sent.seq } });
      expect(await got).toEqual({
        conversationId: sent.conversationId,
        channelId: ch.id,
        lastReadSeq: sent.seq,
      });
      await roundTrip(bs);
      expect(seenB).toEqual([]);
    });

    it.each(["owner", "admin"] as const)(
      "%s 소켓도 같다 — ack 에 저장된 위치, 같은 사람의 다른 소켓이 받고 B 는 받지 않는다(역할 매트릭스)",
      async (role) => {
        const token =
          role === "owner"
            ? (await login(app)).cookie
            : (await userWithRole(app, `reads-${role}-${++n}`, "admin")).cookie;
        const [s1, s2] = [await wire(token), await wire(token)];
        bs = await wire(b.cookie);
        const ch = await channel();
        const ownRead = waitFor(bs, "conversation.read");
        const sent = unwrap(await send(bs, ch.id)).message;
        await ownRead;
        const seenB = recordEvents(bs, ["conversation.read"]);
        const got = waitFor(s2, "conversation.read");
        expect(
          await s1.emitWithAck("conversation.read", { conversationId: sent.conversationId, seq: sent.seq }),
        ).toEqual({ ok: true, data: { lastReadSeq: sent.seq } });
        expect(await got).toEqual({
          conversationId: sent.conversationId,
          channelId: ch.id,
          lastReadSeq: sent.seq,
        });
        await roundTrip(bs);
        expect(seenB).toEqual([]);
      },
    );

    it("그 대화의 last_seq 보다 큰 seq 는 깎이고(같은 채널 다른 세션의 뒤 글 자리가 아니라), 낮은 seq 는 위치를 내리지 않는다", async () => {
      await ready();
      const ch = await channel();
      const sent = unwrap(await send(bs, ch.id)).message;
      // 같은 채널의 다른 세션에 뒤 글 — 채널 끝(seq 2)은 첫 세션의 읽음 위치가 될 수 없다
      const other = unwrap(await send(bs, ch.id, { conversationId: undefined, newConversation: {} })).message;
      expect(other.conversationId).not.toBe(sent.conversationId);
      expect(
        await a1.emitWithAck("conversation.read", { conversationId: sent.conversationId, seq: 999 }),
      ).toEqual({
        ok: true,
        data: { lastReadSeq: sent.seq },
      });
      expect(
        await a1.emitWithAck("conversation.read", { conversationId: sent.conversationId, seq: 0 }),
      ).toEqual({
        ok: true,
        data: { lastReadSeq: sent.seq },
      });
    });

    it("형식이 틀리면 VALIDATION(채널 단위 꼴 포함), 없는 대화는 NOT_FOUND", async () => {
      await ready();
      expect(
        await a1.emitWithAck("conversation.read", { conversationId: "nope", seq: 1 } as never),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
      expect(
        await a1.emitWithAck("conversation.read", { channelId: (await channel()).id, seq: 1 } as never),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
      expect(await a1.emitWithAck("conversation.read", { conversationId: uuid(), seq: 1 })).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
    });

    it("보관한 채널의 conversation.read 도 받는다 — 읽기는 막지 않는다", async () => {
      await ready();
      const ch = await channel();
      const conversationId = await channelConversation(app.db, ch.id);
      await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: b.id,
        bodyMd: "old",
        clientMsgId: `arch-${++n}`,
      });
      await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, ch.id));
      expect(await a1.emitWithAck("conversation.read", { conversationId, seq: 1 })).toEqual({
        ok: true,
        data: { lastReadSeq: 1 },
      });
    });
  });

  describe("작성자 읽음", () => {
    it("A 가 최상위를 보내면 그 세션의 읽음이 그 seq 로 오른다 — 소켓 2 가 conversation.read 를 받는다", async () => {
      await ready();
      const ch = await channel();
      const got = waitFor(a2, "conversation.read");
      const sent = unwrap(await send(a1, ch.id)).message;
      expect(await got).toEqual({
        conversationId: sent.conversationId,
        channelId: ch.id,
        lastReadSeq: sent.seq,
      });
    });

    it("새 세션의 첫 글이면 그 새 세션의 읽음이 오르고, 같은 채널의 다른 세션은 그대로다", async () => {
      await ready();
      const ch = await channel();
      const first = unwrap(await send(bs, ch.id)).message;
      const seen = recordEvents(a2, ["conversation.read"]);
      const got = waitFor(a2, "conversation.read");
      const sent = unwrap(await send(a1, ch.id, { conversationId: undefined, newConversation: {} })).message;
      await got;
      await roundTrip(a2);
      expect(sent.conversationId).not.toBe(first.conversationId);
      expect(seen.map((e) => e.payload)).toEqual([
        { conversationId: sent.conversationId, channelId: ch.id, lastReadSeq: sent.seq },
      ]);
    });

    it("스레드 답글은 읽음을 올리지 않는다", async () => {
      await ready();
      const ch = await channel();
      const root = unwrap(await send(bs, ch.id)).message;
      const seen = recordEvents(a2, ["conversation.read"]);
      unwrap(await send(a1, ch.id, { threadRootId: root.id }));
      await roundTrip(a2);
      expect(seen).toEqual([]);
    });

    it("같은 clientMsgId 재전송은 다시 내지 않는다", async () => {
      await ready();
      const ch = await channel();
      const first = waitFor(a2, "conversation.read");
      unwrap(await send(a1, ch.id, { clientMsgId: "dup-1" }));
      await first;
      const seen = recordEvents(a2, ["conversation.read"]);
      unwrap(await send(a1, ch.id, { clientMsgId: "dup-1" }));
      await roundTrip(a2);
      expect(seen).toEqual([]);
    });
  });
});
