/** 자동화의 글을 채널로 보내기(`--to channel:<채널 ID>`) — 어느 세션에 올릴지는 서버가 정하고, 글이 고르는 것은 그 채널의 열린 세션뿐이다 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type ChannelPost, dodokSessionKey, type OutboundMessage } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { agents, attachments, channels, conversations, messages, proactiveSessions } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { insertInvite } from "../src/modules/conversations/invited-agents";
import { conversationActor } from "../src/modules/conversations/service";
import { getConversation } from "../src/modules/conversations/store";
import { createUserMessage } from "../src/modules/messages/service";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { bootTestApp, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { createDirectChannelForTest, createDmChannelForTest, seedConversation } from "./helpers/seed";

const NOON = new Date("2026-12-31T03:00:00Z"); // 서울 12:00

describe("채널로 보낸 자동화의 글", () => {
  let app: App;
  // 저장하는 시각까지 함께 움직이게 Date 만 바꾼다
  const at = (time: Date | number) => vi.setSystemTime(time);
  let owner: string;
  let mia: string;
  let dev: string;
  let fin: string;
  let n = 0;

  const channelWith = async (agentIds: string[]) => {
    const { id } = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: owner,
      name: `room-${++n}`,
    });
    for (const memberId of agentIds)
      await addMember(app.db, id, { memberType: "agent", memberId }, app.logger);
    return id;
  };
  const post = (over: Partial<ChannelPost> = {}): ChannelPost => ({
    daily: false,
    jobId: "job-1",
    runId: `run-${++n}`,
    jobName: "아침 브리핑",
    ...over,
  });
  const message = (
    to: string,
    channelPost: ChannelPost | undefined,
    over: Partial<OutboundMessage> = {},
  ): OutboundMessage => {
    const agentId = over.agentId ?? "dev";
    return {
      outboundId: `ps-${++n}`,
      conversationId: to,
      agentId,
      sessionKey: dodokSessionKey(agentId, to),
      unprompted: "proactive",
      channelPost,
      text: "오늘의 요약",
      attachmentIds: [],
      ts: new Date().toISOString(),
      ...over,
    };
  };
  const send = async (msg: OutboundMessage) => {
    const { messageId } = await app.orchestrator.onCanonical(msg, "openclaw", FAKE_GATEWAY_ID);
    const row = (await app.db.select().from(messages).where(eq(messages.id, messageId!)))[0]!;
    const session = (
      await app.db.select().from(conversations).where(eq(conversations.id, row.conversationId))
    )[0]!;
    return { messageId: row.id, body: row.bodyMd, id: session.id, title: session.title, session };
  };
  const sessionsOf = (channelId: string) =>
    app.db.select().from(conversations).where(eq(conversations.channelId, channelId));
  const refusal = async (msg: OutboundMessage): Promise<{ code: string; message: string }> => {
    const count = async () => (await app.db.select({ id: conversations.id }).from(conversations)).length;
    const before = await count();
    const err = await send(msg).then(
      () => undefined,
      (e: unknown) => e as { code?: string; body?: { code: string }; message: string },
    );
    expect(err, "거절해야 한다").toBeDefined();
    expect(await count(), "거절하면 빈 세션이 남지 않는다").toBe(before);
    return { code: err!.code ?? err!.body!.code, message: err!.message };
  };
  const rename = (id: string, set: Partial<typeof conversations.$inferInsert>) =>
    app.db.update(conversations).set(set).where(eq(conversations.id, id));

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()] });
    owner = app.ownerUserId;
    mia = (await userWithRole(app, "mia", "member")).id;
    const agent = async (handle: string) =>
      (
        await createAgent(app.db, {
          workspaceId: app.workspaceId,
          providerAgentId: handle,
          handle,
          name: handle,
          gatewayId: FAKE_GATEWAY_ID,
        })
      ).id;
    dev = await agent("dev");
    fin = await agent("fin");
  }, 60_000);
  afterAll(async () => app.close());
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(NOON);
    await patchOpsSettings(app.db, app.workspaceId, { dailyProactiveLimit: null, timeZone: "Asia/Seoul" });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("만들 때 고른 대로", () => {
    it("channel: 은 실행마다 새 세션이고, 제목은 작업 이름과 날짜다", async () => {
      const room = await channelWith([dev]);
      const created: string[] = [];
      const off = app.bus.on("conversation.created", ({ conversation }) => {
        created.push(conversation.id);
      });
      const a = await send(message(room, post()));
      at(new Date(NOON.getTime() + 6 * 60 * 60_000));
      const b = await send(message(room, post()));
      off();
      expect(a.title).toBe("아침 브리핑 · 12월 31일");
      expect(b.title).toBe("아침 브리핑 · 12월 31일 18:00");
      expect(created).toEqual([a.id, b.id]);
      expect(a.session).toMatchObject({ createdByType: "agent", createdById: dev, titleSource: "user" });
    });

    it("/daily 는 날마다 하나다 — 사람이 바꾼 제목은 그대로 두고, 닫으면 새로 연다", async () => {
      const room = await channelWith([dev]);
      const first = await send(message(room, post({ daily: true })));
      await rename(first.id, { title: "내가 지은 이름" });
      const second = await send(message(room, post({ daily: true })));
      expect(second).toMatchObject({ id: first.id, title: "내가 지은 이름" });
      expect((await send(message(room, post({ daily: true, jobId: "job-2" })))).id).not.toBe(first.id);
      await rename(first.id, { closedAt: NOON });
      const third = await send(message(room, post({ daily: true })));
      expect(third.id).not.toBe(first.id);
      expect((await send(message(room, post({ daily: true })))).id).toBe(third.id);
    });

    it.each([
      ["Asia/Seoul", "2026-12-31T14:59:59Z", "2026-12-31T15:00:00Z", "12월 31일", "1월 1일"],
      // 서머타임이 시작하는 날(23시간)과 끝나는 날(25시간)
      ["America/New_York", "2027-03-15T03:59:59Z", "2027-03-15T04:00:00Z", "3월 14일", "3월 15일"],
      ["America/New_York", "2027-11-08T04:59:59Z", "2027-11-08T05:00:00Z", "11월 7일", "11월 8일"],
    ])("%s 의 자정에 바뀐다(%s)", async (timeZone, before, after, day, next) => {
      await patchOpsSettings(app.db, app.workspaceId, { timeZone });
      const room = await channelWith([dev]);
      at(new Date(new Date(before).getTime() - 20 * 60 * 60_000));
      const morning = await send(message(room, post({ daily: true })));
      at(new Date(before));
      const late = await send(message(room, post({ daily: true })));
      expect(late.id).toBe(morning.id);
      expect(late.title).toBe(`아침 브리핑 · ${day}`);
      at(new Date(after));
      const tomorrow = await send(message(room, post({ daily: true })));
      expect(tomorrow.id).not.toBe(morning.id);
      expect(tomorrow.title).toBe(`아침 브리핑 · ${next}`);
    });

    describe("기간(/2w, /10d, /3mo)", () => {
      const kst = (wall: string) => new Date(`${wall}+09:00`);
      const every = (n: number, unit: "day" | "week" | "month", over: Partial<ChannelPost> = {}) =>
        post({ period: { every: n, unit }, ...over });
      const on = async (room: string, wall: string, channelPost: ChannelPost) => {
        at(kst(wall));
        const { id, title } = await send(message(room, channelPost));
        return { id, title: title.replace("아침 브리핑 · ", "") };
      };

      it("처음 보낸 때가 든 기간부터 세고, 그 안에서는 한 세션이다 — 건너뛴 기간에 밀리지 않는다", async () => {
        const room = await channelWith([dev]);
        const got = [];
        for (const t of [
          "2027-01-06T07:00",
          "2027-01-07T07:00",
          "2027-01-17T23:59",
          "2027-01-18T00:00",
          "2027-03-14T07:00",
        ])
          got.push(await on(room, t, every(2, "week")));
        expect(got.map((g) => g.title)).toEqual([
          "1월 4일~17일",
          "1월 4일~17일",
          "1월 4일~17일",
          "1월 18일~31일",
          "3월 1일~14일",
        ]);
        expect(new Set(got.map((g) => g.id)).size).toBe(3);
      });

      it("10일과 3개월 — 그사이 다른 작업이 오래된 줄을 치워도 셈의 처음이 남는다", async () => {
        const room = await channelWith([dev]);
        const ten = (t: string) => on(room, t, every(10, "day", { jobId: "ten" }));
        const quarter = (t: string) => on(room, t, every(3, "month", { jobId: "quarter" }));
        const a = await ten("2027-01-06T07:00");
        const q = await quarter("2027-01-31T07:00");
        await on(room, "2027-02-20T07:00", post({ jobId: "other" }));
        expect([a.title, q.title]).toEqual(["1월 6일~15일", "1월~3월"]);
        // 6일부터 열흘씩 — 2월 20일은 2월 15일에 시작한 기간이다
        expect((await ten("2027-02-20T07:00")).title).toBe("2월 15일~24일");
        expect((await quarter("2027-03-31T23:59")).id).toBe(q.id);
        expect((await quarter("2027-04-01T00:00")).title).toBe("4월~6월");
      });

      it("--to 의 기간을 바꾸면 그때부터 다시 센다 — 돌아와도 처음부터", async () => {
        const room = await channelWith([dev]);
        const go = (t: string, over: Partial<ChannelPost>) => on(room, t, post({ jobId: "edited", ...over }));
        const two = { period: { every: 2, unit: "week" as const } };
        const first = await go("2027-01-06T07:00", two);
        const three = await go("2027-01-13T07:00", { period: { every: 3, unit: "week" } });
        expect(three.title).toBe("1월 11일~31일");
        const day = await go("2027-01-13T08:00", { daily: true });
        expect(day.title).toBe("1월 13일");
        const again = await go("2027-01-13T09:00", two);
        expect(again.title).toBe("1월 11일~24일");
        expect([first.id, three.id, day.id]).not.toContain(again.id);
        expect((await go("2027-01-13T10:00", { daily: true })).id).not.toBe(day.id);
        // 실행마다로 바꿨다가 돌아와도
        await go("2027-01-14T07:00", {});
        expect((await go("2027-01-14T08:00", two)).id).not.toBe(again.id);
      });

      it("닫거나 목록에서 지우면 새로 열고 번호를 붙인다 — 이름을 바꾼 것은 잇는다", async () => {
        const room = await channelWith([dev]);
        const go = (t: string) => on(room, t, every(2, "week", { jobId: "closing" }));
        const a = await go("2027-01-06T07:00");
        await rename(a.id, { closedAt: new Date() });
        const b = await go("2027-01-07T07:00");
        expect(b.title).toBe("1월 4일~17일 (2)");
        await rename(b.id, { closedAt: new Date(), hiddenAt: new Date() });
        const c = await go("2027-01-08T07:00");
        expect(c.title).toBe("1월 4일~17일 (3)");
        await rename(c.id, { title: "내가 지은 이름" });
        expect((await go("2027-01-09T07:00")).id).toBe(c.id);
      });

      it("두 채널로 보내는 같은 작업도, 이름이 같은 다른 작업도 섞이지 않는다", async () => {
        const [x, y] = [await channelWith([dev]), await channelWith([dev])];
        const a = await on(x, "2027-01-06T07:00", every(2, "week", { jobId: "same" }));
        const b = await on(y, "2027-01-13T07:00", every(2, "week", { jobId: "same" }));
        const other = await on(x, "2027-01-13T07:00", every(2, "week", { jobId: "namesake" }));
        // 셈의 처음도 저마다다
        expect([a.title, b.title, other.title]).toEqual(["1월 4일~17일", "1월 11일~24일", "1월 11일~24일"]);
        expect((await on(x, "2027-01-14T07:00", every(2, "week", { jobId: "same" }))).id).toBe(a.id);
        expect((await on(x, "2027-01-14T07:00", every(2, "week", { jobId: "namesake" }))).id).toBe(other.id);
      });

      it("동시에 와도 하나다. 첫 줄의 지시가 먼저이고, 그 글은 기간의 세션을 바꾸지 않는다", async () => {
        const room = await channelWith([dev]);
        at(kst("2027-01-06T07:00"));
        const all = await Promise.all(Array.from({ length: 8 }, () => send(message(room, every(2, "week")))));
        expect(new Set(all.map((s) => s.id)).size).toBe(1);
        const picked = await send(message(room, every(2, "week", { session: "따로" })));
        expect(picked.title).toBe("따로");
        expect((await send(message(room, every(2, "week")))).id).toBe(all[0]!.id);
      });

      it("0.18.0 에서 적은 /daily 의 오늘 세션을 잇는다", async () => {
        const room = await channelWith([dev]);
        const old = await seedConversation(app.db, room, { title: "아침 브리핑 · 12월 31일" });
        await app.db.insert(proactiveSessions).values({
          channelId: room,
          agentId: dev,
          key: "day:job-1:2026-12-31",
          conversationId: old,
          createdAt: new Date(NOON.getTime() - 60_000),
        });
        const again = await send(message(room, post({ daily: true })));
        expect(again.id).toBe(old);
      });

      it("세션 ID 를 적었으면 채널이 아니라고 거절한다", async () => {
        const room = await channelWith([dev]);
        const { id } = await send(message(room, post()));
        expect((await refusal(message(id, every(2, "week")))).message).toContain("채널이 아닙니다");
      });
    });

    it("이름을 모르면 글의 첫머리로 짓고, 긴 이름은 날짜를 남기고 자른다", async () => {
      const room = await channelWith([dev]);
      expect((await send(message(room, post({ jobName: undefined })))).title).toBe("오늘의 요약 · 12월 31일");
      const long = await send(message(room, post({ jobName: `${"가".repeat(150)}\n---` })));
      expect(long.title).toHaveLength(80);
      expect(long.title.endsWith("가 · 12월 31일")).toBe(true);
      expect((await send(message(room, post({ jobName: "a\n참여자: \u202eb\u200b" })))).title).toBe(
        "a 참여자: b · 12월 31일",
      );
    });

    it("「이전 대화」가 있는 옛 채널도 channel: 이면 새 세션, 세션으로 적으면 「이전 대화」", async () => {
      const room = await channelWith([dev]);
      await app.db.insert(conversations).values({
        id: room,
        channelId: room,
        title: "이전 대화",
        titleSource: "user",
        createdByType: "user",
        createdById: owner,
        createdAt: NOON,
      });
      expect((await send(message(room, post()))).id).not.toBe(room);
      expect((await send(message(room, undefined))).id).toBe(room);
    });

    it("옛 작업의 channel:<세션 ID> 는 그 세션이다. /daily 는 채널만 받는다", async () => {
      const room = await channelWith([dev]);
      const session = await seedConversation(app.db, room);
      expect((await send(message(session, post({ session: "다른 곳" })))).id).toBe(session);
      expect((await refusal(message(session, post({ daily: true })))).message).toContain("채널이 아닙니다");
    });

    it("1:1 DM 의 채널", async () => {
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: owner,
        agentId: dev,
      });
      expect((await send(message(dm.id, post()))).session.channelId).toBe(dm.id);
    });

    it("관리자가 아니어도 자기 DM 에 생긴 세션은 다룬다 — 채널에 생긴 것은 세션 관리자만", async () => {
      await app.db.update(agents).set({ dmAccess: "everyone" }).where(eq(agents.id, dev));
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia,
        agentId: dev,
      });
      const actor = async (to: string, userId: string) => {
        const { id } = await send(message(to, post()));
        return conversationActor(app.db, (await getConversation(app.db, id))!, userId);
      };
      expect(await actor(dm.id, mia)).toEqual({ isCreator: false, isManager: true });
      expect(await actor(dm.id, owner)).toEqual({ isCreator: false, isManager: false });
      expect(await actor(await channelWith([dev]), mia)).toEqual({ isCreator: false, isManager: false });
    });
  });

  describe("세션이 하나인 것", () => {
    it("같은 실행의 둘째 글은 첫 글의 세션으로 — 지시가 없어도, 달라도", async () => {
      const room = await channelWith([dev]);
      const run = post({ session: "그림" });
      const a = await send(message(room, run));
      expect(a.title).toBe("그림");
      expect((await send(message(room, { ...run, session: undefined }, { text: "" }))).id).toBe(a.id);
      expect((await send(message(room, { ...run, session: "딴 곳" }))).id).toBe(a.id);
      expect(await sessionsOf(room)).toHaveLength(1);
    });

    it("동시에 와도, 다시 보내도 하나다", async () => {
      const room = await channelWith([dev]);
      const all = await Promise.all(
        Array.from({ length: 8 }, () => send(message(room, post({ daily: true })))),
      );
      expect(new Set(all.map((s) => s.id)).size).toBe(1);
      const again = message(room, post());
      const [a, b] = await Promise.all([send(again), send(again)]);
      expect(b.messageId).toBe(a.messageId);
      expect((await send(again)).messageId).toBe(a.messageId);
      expect(await sessionsOf(room)).toHaveLength(2);
    });

    it("에이전트와 채널마다 따로다", async () => {
      const [x, y] = [await channelWith([dev, fin]), await channelWith([dev])];
      const daily = post({ daily: true });
      const ids = [
        (await send(message(x, daily))).id,
        (await send(message(x, daily, { agentId: "fin" }))).id,
        (await send(message(y, daily))).id,
      ];
      expect(new Set(ids).size).toBe(3);
    });

    it("지난 줄은 지운다", async () => {
      const room = await channelWith([dev]);
      await send(message(room, post()));
      at(new Date(NOON.getTime() + 8 * 24 * 60 * 60_000));
      await send(message(room, post()));
      expect(
        await app.db.select().from(proactiveSessions).where(eq(proactiveSessions.channelId, room)),
      ).toHaveLength(1);
    });
  });

  describe("글이 고르기", () => {
    it("제목이 똑같은 열린 세션으로 — 사람이 연 것도, 여럿이면 최근 것. 없으면 그 제목으로 연다", async () => {
      const room = await channelWith([dev]);
      const old = await seedConversation(app.db, room);
      const recent = await seedConversation(app.db, room);
      await rename(old, { title: "AI 뉴스", lastMessageAt: new Date(NOON.getTime() - 60_000) });
      await rename(recent, { title: "AI 뉴스", lastMessageAt: NOON });
      expect((await send(message(room, post({ session: "AI 뉴스" })))).id).toBe(recent);
      const fresh = await send(message(room, post({ session: "경제 뉴스" })));
      expect(fresh.title).toBe("경제 뉴스");
      expect((await send(message(room, post({ session: "경제 뉴스" })))).id).toBe(fresh.id);
      await rename(recent, { closedAt: NOON });
      expect((await send(message(room, post({ session: "AI 뉴스" })))).id).toBe(old);
    });

    it("세션 ID 로", async () => {
      const room = await channelWith([dev]);
      const session = await seedConversation(app.db, room);
      for (const pick of [`session:${session}`, session.toUpperCase()])
        expect((await send(message(room, post({ session: pick })))).id).toBe(session);
    });

    it("고른 것이 하루의 세션을 바꾸지 않는다", async () => {
      const room = await channelWith([dev]);
      const picked = await send(message(room, post({ daily: true, session: "따로" })));
      const day = await send(message(room, post({ daily: true })));
      expect(day.id).not.toBe(picked.id);
      expect((await send(message(room, post({ daily: true })))).id).toBe(day.id);
    });

    it("채널을 벗어날 수 없다 — 쓸 수 없는 것은 모두 기본 자리로 가고, 있는 세션인지 드러나지 않는다", async () => {
      const room = await channelWith([dev]);
      const other = await seedConversation(app.db, await channelWith([dev]));
      const hidden = await channelWith([dev]);
      const secret = await seedConversation(app.db, hidden);
      await app.db
        .update(channels)
        .set({ kind: "private", visibility: "private" })
        .where(eq(channels.id, hidden));
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: owner,
        agentId: fin,
      });
      const group = await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: owner,
        userIds: [mia],
        agentIds: [dev],
      });
      const closed = await seedConversation(app.db, room);
      await rename(closed, { closedAt: NOON });
      const child = await seedConversation(app.db, room);
      await rename(child, { parentConversationId: closed, depth: 1 });
      const picks = {
        다른채널: other,
        비공개: secret,
        남의DM: await seedConversation(app.db, dm.id),
        그룹DM: await seedConversation(app.db, group.id),
        닫힘: closed,
        서브세션: child,
        없는것: uuid(),
      };
      const warn = vi.spyOn(app.logger, "warn");
      const seen: string[] = [];
      for (const id of Object.values(picks)) {
        warn.mockClear();
        const msg = message(room, post({ session: `session:${id}` }));
        const got = await send(msg);
        expect(Object.values(picks)).not.toContain(got.id);
        expect(got.session.channelId).toBe(room);
        expect(got.title).toMatch(/^아침 브리핑 · /);
        expect(got.body).toBe("오늘의 요약");
        const line = JSON.stringify(warn.mock.calls);
        expect(line).not.toContain(id);
        seen.push(line.replaceAll(msg.outboundId, "OUT"));
      }
      expect(seen[0]).toContain("default used");
      expect(new Set(seen).size, "까닭이 갈리면 있는 세션인지 드러난다").toBe(1);
      for (const pick of ["", "  \u200b ", `channel:${room}`])
        expect((await send(message(room, post({ session: pick })))).title).toMatch(/^아침 브리핑 · /);
    });

    it("제목은 글자다 — 줄바꿈과 보이지 않는 글자는 접고, 길면 자르고, 멘션과 마크다운은 그대로", async () => {
      const room = await channelWith([dev, fin]);
      const title = async (session: string) => (await send(message(room, post({ session })))).title;
      expect(await title("주간\n--- \u202e정리\u200b")).toBe("주간 --- 정리");
      expect(await title("@fin **굵게** <b>x</b>")).toBe("@fin **굵게** <b>x</b>");
      expect(await title("😀".repeat(100))).toBe("😀".repeat(40));
      // 자른 제목으로도 다시 찾는다
      expect((await sessionsOf(room)).length).toBe(3);
      await title("😀".repeat(100));
      expect((await sessionsOf(room)).length).toBe(3);
    });

    it("세션을 정해 보낸 글, 사람의 글, 늦은 답장에 있는 같은 줄은 건드리지 않는다", async () => {
      const room = await channelWith([dev]);
      const session = await seedConversation(app.db, room);
      const text = "[[dodok session: 딴 곳]]\n본문";
      const byHand = await createUserMessage(app.db, app.bus, {
        conversationId: session,
        authorId: owner,
        bodyMd: text,
        clientMsgId: `h-${++n}`,
      });
      expect(byHand.bodyMd).toBe(text);
      expect(await send(message(session, undefined, { text }))).toMatchObject({ id: session, body: text });
      expect(await sessionsOf(room)).toHaveLength(1);
    });
  });

  describe("거절", () => {
    it("멤버가 아니거나 없는 채널은 같은 글이다 — 세션에만 초대된 것도, 채널이 아닌 것도", async () => {
      const hidden = await refusal(message(uuid(), post()));
      expect(hidden.code).toBe("FORBIDDEN");
      const invited = await channelWith([]);
      const conversationId = await seedConversation(app.db, invited);
      await insertInvite(app.db, { conversationId, agentId: dev, invitedBy: owner });
      const secret = await channelWith([]);
      await app.db
        .update(channels)
        .set({ kind: "private", visibility: "private" })
        .where(eq(channels.id, secret));
      const managed = await channelWith([]);
      await app.db
        .update(channels)
        .set({ sessionPolicy: { create: "managers" } })
        .where(eq(channels.id, managed));
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia,
        agentId: fin,
      });
      const elsewhere = await seedConversation(app.db, await channelWith([]));
      for (const id of [invited, secret, managed, dm.id, elsewhere])
        for (const daily of [false, true])
          expect(await refusal(message(id, post({ daily })))).toEqual(hidden);
    });

    it("비공개 채널, 그룹 DM, 보관한 채널은 멤버여도", async () => {
      const secret = await channelWith([dev]);
      await app.db
        .update(channels)
        .set({ kind: "private", visibility: "private" })
        .where(eq(channels.id, secret));
      expect((await refusal(message(secret, post()))).message).toContain("비공개 채널");
      const group = await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: owner,
        userIds: [mia],
        agentIds: [dev],
      });
      expect((await refusal(message(group.id, post()))).message).toContain("그룹 DM");
      const gone = await channelWith([dev]);
      await app.db.update(channels).set({ archivedAt: NOON }).where(eq(channels.id, gone));
      expect((await refusal(message(gone, post()))).message).toContain("보관한 채널");
    });

    it("세션 관리자만 여는 채널 — 새 세션은 거절하고, 고른 세션이 있으면 거기에 올린다", async () => {
      const room = await channelWith([dev]);
      await app.db
        .update(channels)
        .set({ sessionPolicy: { create: "managers" } })
        .where(eq(channels.id, room));
      const session = await seedConversation(app.db, room);
      await rename(session, { title: "브리핑" });
      for (const to of [post(), post({ daily: true }), post({ session: "없는 제목" })])
        expect((await refusal(message(room, to))).message).toContain("세션 관리자만");
      expect((await send(message(room, post({ session: "브리핑" })))).id).toBe(session);
    });

    it("옛 플러그인이 보낸 채널 ID 에는 플러그인을 올리라고 적는다", async () => {
      const room = await channelWith([dev]);
      expect((await refusal(message(room, undefined))).message).toContain("플러그인 0.12.0 이상");
    });
  });

  it("하루 한도는 채널로 센다 — 넘으면 세션도 만들지 않는다", async () => {
    const [room, other] = [await channelWith([dev]), await channelWith([dev])];
    await patchOpsSettings(app.db, app.workspaceId, { dailyProactiveLimit: 2 });
    await send(message(room, post()));
    await send(message(room, post()));
    expect((await refusal(message(room, post()))).message).toContain("이 채널에 하루에");
    await send(message(other, post()));
  });

  it("먼저 올린 첨부를 묶는다", async () => {
    const room = await channelWith([dev]);
    const id = uuid();
    await app.db.insert(attachments).values({
      id,
      channelId: room,
      uploaderType: "bridge",
      gatewayId: FAKE_GATEWAY_ID,
      kind: "file",
      name: "a.png",
      mime: "image/png",
      size: 1,
      sha256: "0".repeat(64),
      createdAt: NOON,
    });
    const { messageId } = await send(message(room, post(), { attachmentIds: [id] }));
    expect(
      await app.db
        .select({ id: attachments.id })
        .from(attachments)
        .where(and(eq(attachments.id, id), eq(attachments.messageId, messageId))),
    ).toHaveLength(1);
  });
});
