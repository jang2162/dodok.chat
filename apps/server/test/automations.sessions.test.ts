/** 자동화가 게시할 세션 고르기(설계 2027-01-01-automation-session) — 늘 같은 세션, 기간마다, 게시마다 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type AutomationSession, type AutomationSummary, type SessionUnit } from "@dodok/shared";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { channels, conversations, messages } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { postAutomationMessage, storeAutomationMessage } from "../src/modules/automations/post";
import { tick } from "../src/modules/automations/scheduler";
import { getAutomation, updateAutomation } from "../src/modules/automations/store";
import { addMember, createChannel } from "../src/modules/channels/service";
import { getOpsSettings, patchOpsSettings } from "../src/modules/ops/settings";
import { bootTestApp, login } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";

const kst = (wall: string) => new Date(`${wall}+09:00`);
const START = kst("2027-01-06T10:00"); // 수요일

const every = (n: number, unit: SessionUnit): AutomationSession => ({
  mode: "period",
  period: { every: n, unit },
});
const DAILY = every(1, "day");
const EACH: AutomationSession = { mode: "each" };
const SAME: AutomationSession = { mode: "same" };

describe("자동화가 게시할 세션", () => {
  let app: App;
  let headers: { authorization: string };
  let dev: string;
  let n = 0;

  // 저장하는 시각까지 함께 움직이게 Date 만 바꾼다
  const at = (time: Date | string) => vi.setSystemTime(typeof time === "string" ? kst(time) : time);
  const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) => {
    const res = await app.fastify.inject({
      method,
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
    return { status: res.statusCode, body: res.body === "" ? undefined : res.json() };
  };
  const newChannel = async (over: Partial<Parameters<typeof createChannel>[1]> = {}) =>
    (
      await createChannel(app.db, {
        workspaceId: app.workspaceId,
        createdBy: app.ownerUserId,
        name: `방-${++n}`,
        ...over,
      })
    ).id;
  const create = async (session: AutomationSession | undefined, over: object = {}) => {
    const { status, body } = await call("POST", "/automations", {
      kind: "webhook",
      name: `정리 ${++n}`,
      channelId: await newChannel(),
      bodyMd: "정리해 주세요",
      ...(session ? { session } : {}),
      ...over,
    });
    expect(status, JSON.stringify(body)).toBe(201);
    return body.automation as AutomationSummary;
  };
  const patch = async (id: string, body: object) => {
    const res = await call("PATCH", `/automations/${id}`, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as AutomationSummary;
  };
  const row = async (id: string) => (await getAutomation(app.db, app.workspaceId, id))!;
  const session = async (id: string) =>
    (await app.db.select().from(conversations).where(eq(conversations.id, id)))[0]!;
  /** 그 시각에 게시하고 올라간 세션 */
  const post = async (a: { id: string }, time?: string) => {
    if (time) at(time);
    const { conversationId } = await storeAutomationMessage(app, await row(a.id));
    const { id, title } = await session(conversationId);
    return { id, title: title.replace(/^(⚙ )?정리 \d+/, "$1정리") };
  };
  const titles = async (a: { id: string }, times: string[]) => {
    const out: string[] = [];
    for (const time of times) out.push((await post(a, time)).title);
    return out;
  };
  const sessionsOf = async (channelId: string) =>
    app.db
      .select()
      .from(conversations)
      .where(eq(conversations.channelId, channelId))
      .orderBy(asc(conversations.createdAt), asc(conversations.id));
  const close = (id: string) =>
    app.db.update(conversations).set({ closedAt: new Date() }).where(eq(conversations.id, id));

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()] });
    headers = (await login(app)).headers;
    dev = (
      await createAgent(app.db, {
        workspaceId: app.workspaceId,
        providerAgentId: "dev",
        handle: "dev",
        name: "dev",
        gatewayId: FAKE_GATEWAY_ID,
      })
    ).id;
  }, 60_000);
  afterAll(async () => app.close());
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(START);
  });
  afterEach(() => void vi.useRealTimers());

  describe("늘 같은 세션", () => {
    it("적지 않으면 이것이고, 지금처럼 ⚙ 세션 하나에 쌓인다", async () => {
      const a = await create(undefined);
      expect(a.session).toEqual(SAME);
      expect(a.sessionSince).toBeUndefined();
      const first = await post(a, "2027-01-06T10:00");
      expect(first.title).toBe("⚙ 정리");
      expect((await post(a, "2027-03-09T10:00")).id).toBe(first.id);
    });

    it("다른 것을 골랐다가 돌아오면 그 세션을 잇는다", async () => {
      const a = await create(SAME);
      const own = await post(a);
      await patch(a.id, { session: DAILY });
      expect((await post(a)).title).toBe("정리 · 1월 6일");
      await patch(a.id, { session: SAME });
      expect((await post(a)).id).toBe(own.id);
    });
  });

  describe("기간마다 새 세션", () => {
    it("하루 — 자정에 바뀌고, 그날의 나머지는 한 세션이다", async () => {
      const a = await create(DAILY);
      expect(
        await titles(a, ["2027-01-06T11:00", "2027-01-06T23:59", "2027-01-07T00:00", "2027-01-07T18:00"]),
      ).toEqual(["정리 · 1월 6일", "정리 · 1월 6일", "정리 · 1월 7일", "정리 · 1월 7일"]);
      expect(await sessionsOf(a.channelId)).toHaveLength(2);
    });

    it("한 주 — 일요일과 월요일 사이에 바뀐다. 해를 넘는 주도", async () => {
      const a = await create(every(1, "week"));
      expect(
        await titles(a, [
          "2027-01-10T23:59",
          "2027-01-11T00:00",
          "2027-12-31T12:00",
          "2028-01-02T23:59",
          "2028-01-03T00:00",
        ]),
      ).toEqual([
        "정리 · 1월 4일~10일",
        "정리 · 1월 11일~17일",
        "정리 · 12월 27일~2028년 1월 2일",
        "정리 · 12월 27일~2028년 1월 2일",
        "정리 · 1월 3일~9일",
      ]);
      expect(await sessionsOf(a.channelId)).toHaveLength(4);
    });

    it("한 달 — 말일과 1일 사이에 바뀐다. 2월과 해가 바뀌는 때도", async () => {
      const a = await create(every(1, "month"));
      expect(
        await titles(a, [
          "2027-01-31T23:59",
          "2027-02-01T00:00",
          "2027-02-28T23:59",
          "2027-03-01T00:00",
          "2027-12-31T23:59",
          "2028-01-01T00:00",
        ]),
      ).toEqual(["정리 · 1월", "정리 · 2월", "정리 · 2월", "정리 · 3월", "정리 · 12월", "정리 · 1월"]);
      // 해마다 같은 제목이어도 지난해의 것을 잇지 않는다
      expect(await sessionsOf(a.channelId)).toHaveLength(5);
    });

    it("2주와 3개월 — 고른 때가 든 기간부터 세고, 게시가 없던 기간에 밀리지 않는다", async () => {
      const weeks = await create(every(2, "week"));
      expect(await titles(weeks, ["2027-01-17T23:59", "2027-01-18T00:00", "2027-03-14T12:00"])).toEqual([
        "정리 · 1월 4일~17일",
        "정리 · 1월 18일~31일",
        "정리 · 3월 1일~14일",
      ]);
      expect(await sessionsOf(weeks.channelId)).toHaveLength(3);
      at(START);
      const months = await create(every(3, "month"));
      expect(await titles(months, ["2027-03-31T23:59", "2027-04-01T00:00", "2027-11-05T12:00"])).toEqual([
        "정리 · 1월~3월",
        "정리 · 4월~6월",
        "정리 · 10월~12월",
      ]);
    });

    it("서머타임으로 자정이 없는 날도 그날의 것이다", async () => {
      const before = (await getOpsSettings(app.db, app.workspaceId)).timeZone;
      await patchOpsSettings(app.db, app.workspaceId, { timeZone: "America/Santiago" });
      try {
        // 2026-09-06 은 00:00 이 없고 01:00(-03:00)부터다
        at(new Date("2026-09-05T15:00:00Z"));
        const a = await create(DAILY);
        const on = async (iso: string) => {
          at(new Date(iso));
          return (await post(a)).title;
        };
        expect(await on("2026-09-06T03:59:00Z")).toBe("정리 · 9월 5일");
        expect(await on("2026-09-06T04:00:00Z")).toBe("정리 · 9월 6일");
        expect(await on("2026-09-07T02:59:00Z")).toBe("정리 · 9월 6일");
        expect(await on("2026-09-07T03:00:00Z")).toBe("정리 · 9월 7일");
        expect(await sessionsOf(a.channelId)).toHaveLength(3);
      } finally {
        await patchOpsSettings(app.db, app.workspaceId, { timeZone: before });
      }
    });

    it("숫자나 단위를 바꾸면 다음 게시부터 새로 센다 — 있던 세션은 그대로", async () => {
      const a = await create(every(2, "week"));
      const old = await post(a, "2027-01-06T11:00");
      at("2027-01-13T09:00");
      await patch(a.id, { session: every(3, "week") });
      const next = await post(a);
      expect(next).toEqual({ id: expect.not.stringMatching(old.id), title: "정리 · 1월 11일~31일" });
      expect((await post(a, "2027-01-31T23:59")).id).toBe(next.id);
      expect((await session(old.id)).closedAt).toBeNull();
      expect((await session(old.id)).title).toContain("1월 4일~17일");
    });

    it("같은 날 바꿔도 새 세션이다 — 같은 제목이면 시각이 붙는다", async () => {
      const a = await create(DAILY);
      const old = await post(a, "2027-01-06T11:00");
      at("2027-01-06T12:00");
      await patch(a.id, { session: EACH });
      await patch(a.id, { session: DAILY });
      const next = await post(a, "2027-01-06T14:05");
      expect(next.id).not.toBe(old.id);
      expect(next.title).toBe("정리 · 1월 6일 14:05");
    });

    it("고르기를 그대로 두고 저장하면 이어진다 — 대화상자는 모든 칸을 보낸다", async () => {
      const a = await create(every(2, "week"));
      const first = await post(a);
      at("2027-01-13T09:00");
      const saved = await patch(a.id, { bodyMd: "고친 문구", session: every(2, "week") });
      expect(saved.sessionSince).toBe(START.toISOString());
      await patch(a.id, { bodyMd: "옛 화면의 저장" });
      expect((await post(a)).id).toBe(first.id);
    });

    it("제목을 사람이 바꿔도 잇고, 닫혔으면 새로 연다 — 다시 연 것은 잇는다", async () => {
      const a = await create(every(1, "week"));
      const first = await post(a);
      await app.db
        .update(conversations)
        .set({ title: "내가 바꾼 이름" })
        .where(eq(conversations.id, first.id));
      expect((await post(a)).id).toBe(first.id);
      await app.db.update(conversations).set({ title: "정리" }).where(eq(conversations.id, first.id));
      const { name } = await row(a.id);
      await app.db
        .update(conversations)
        .set({ title: `${name} · 1월 4일~10일` })
        .where(eq(conversations.id, first.id));
      await close(first.id);
      const second = await post(a, "2027-01-07T10:00");
      expect(second.title).toBe("정리 · 1월 4일~10일 (2)");
      await close(second.id);
      expect((await post(a, "2027-01-08T10:00")).title).toBe("정리 · 1월 4일~10일 (3)");
    });

    it("목록에서 지운 세션은 잇지 않는다", async () => {
      const a = await create(DAILY);
      const first = await post(a);
      await close(first.id);
      const res = await call("POST", `/conversations/${first.id}/hide`);
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      expect((await post(a)).id).not.toBe(first.id);
    });

    it("거의 동시에 와도 하나다", async () => {
      const a = await create(DAILY);
      const all = await Promise.all(Array.from({ length: 8 }, () => post(a)));
      expect(new Set(all.map((s) => s.id)).size).toBe(1);
      expect(await sessionsOf(a.channelId)).toHaveLength(1);
    });
  });

  describe("밀린 예약", () => {
    const scheduled = (session: AutomationSession) =>
      create(session, { kind: "schedule", schedule: { repeat: "daily", time: "23:55" } });
    const deps = () => ({
      db: app.db,
      bus: app.bus,
      route: async () => undefined,
      logger: app.logger,
      ops: { record: vi.fn() },
      workspaceId: app.workspaceId,
      timeZone: async () => "Asia/Seoul",
    });

    it("자정을 넘겨 게시해도 예약된 날의 세션이고, 다시 시도해도 하나다", async () => {
      const a = await scheduled(DAILY);
      const late = kst("2027-01-07T00:03");
      at(late);
      await Promise.all([tick(deps(), late), tick(deps(), late)]);
      const [only, ...rest] = await sessionsOf(a.channelId);
      expect(only!.title).toMatch(/ · 1월 6일$/);
      expect(rest).toEqual([]);
      // 그날 밤의 회차는 그날의 세션으로
      const next = kst("2027-01-07T23:55");
      at(next);
      await tick(deps(), next);
      expect((await sessionsOf(a.channelId)).map((s) => s.title.split(" · ")[1])).toEqual([
        "1월 6일",
        "1월 7일",
      ]);
      await call("DELETE", `/automations/${a.id}`);
    });

    it("게시한 뒤 라우터가 던지고 다시 실행해도 기간의 세션은 하나다", async () => {
      const a = await create(DAILY);
      const boom = postAutomationMessage(
        { ...deps(), route: async () => Promise.reject(new Error("boom")) },
        await row(a.id),
      );
      await expect(boom).rejects.toThrow("boom");
      expect((await call("POST", `/automations/${a.id}/run`)).status).toBe(202);
      expect(await sessionsOf(a.channelId)).toHaveLength(1);
    });
  });

  describe("게시할 때마다 새 세션", () => {
    it("하나씩 만든다 — 같은 날 둘째부터 시각이 붙는다", async () => {
      const a = await create(EACH);
      expect(await titles(a, ["2027-01-06T11:00", "2027-01-06T14:05", "2027-01-07T09:00"])).toEqual([
        "정리 · 1월 6일",
        "정리 · 1월 6일 14:05",
        "정리 · 1월 7일",
      ]);
    });

    it("하루 30개까지 — 31번째부터 마지막 세션에 게시하고, 다음 날 다시 센다", async () => {
      const a = await create(EACH);
      for (let i = 0; i < 30; i++) await post(a, `2027-01-06T12:${String(i).padStart(2, "0")}`);
      const all = await sessionsOf(a.channelId);
      expect(all).toHaveLength(30);
      const last = all.at(-1)!;
      expect((await post(a, "2027-01-06T13:00")).id).toBe(last.id);
      expect((await post(a, "2027-01-06T23:59")).id).toBe(last.id);
      // 닫은 것도 센다. 마지막 것을 닫으면 그 앞의 열린 것으로
      await close(last.id);
      expect((await post(a)).id).toBe(all.at(-2)!.id);
      expect(await sessionsOf(a.channelId)).toHaveLength(30);
      expect((await post(a, "2027-01-07T00:00")).title).toBe("정리 · 1월 7일");
    });

    it("방식을 바꿨다 돌아와도 그날의 수는 이어 센다", async () => {
      const a = await create(EACH);
      for (let i = 0; i < 30; i++) await post(a, `2027-01-06T12:${String(i).padStart(2, "0")}`);
      at("2027-01-06T12:40");
      await patch(a.id, { session: SAME });
      await patch(a.id, { session: EACH });
      await post(a, "2027-01-06T13:00");
      // 바꾸기 전 것은 잇지 않아 하나를 열고, 그 뒤로는 거기에
      const opened = await sessionsOf(a.channelId);
      expect(opened).toHaveLength(31);
      expect((await post(a, "2027-01-06T13:01")).id).toBe(opened.at(-1)!.id);
    });

    it("거의 동시에 온 여럿도 30개를 넘지 않고, 글은 하나도 잃지 않는다", async () => {
      const a = await create(EACH);
      await Promise.all(Array.from({ length: 40 }, () => post(a)));
      expect(await sessionsOf(a.channelId)).toHaveLength(30);
      expect(await app.db.select().from(messages).where(eq(messages.authorId, a.id))).toHaveLength(40);
    });
  });

  describe("새지 않는 것", () => {
    it("다른 자동화와 다른 채널의 세션을 잇지 않는다 — 비공개 채널에서 옮겨 와도", async () => {
      const secret = await newChannel({ visibility: "private" });
      const a = await create(DAILY, { channelId: secret });
      const inside = await post(a);
      const room = await newChannel();
      const b = await create(DAILY, { channelId: room });
      const other = await post(b);
      await patch(a.id, { channelId: room });
      const moved = await post(a);
      expect([inside.id, other.id]).not.toContain(moved.id);
      expect((await session(moved.id)).channelId).toBe(room);
      expect(await sessionsOf(secret)).toHaveLength(1);
    });

    it("이름이 같은 OpenClaw 작업과 그날의 세션을 함께 쓰지 않는다", async () => {
      const room = await newChannel();
      await addMember(app.db, room, { memberType: "agent", memberId: dev }, app.logger);
      const a = await create(DAILY, { channelId: room, name: "아침 브리핑" });
      const cron = async () => {
        const id = `as-${++n}`;
        await app.orchestrator.onCanonical(
          {
            outboundId: id,
            conversationId: room,
            agentId: "dev",
            sessionKey: `agent:dev:dodok:channel:${room}`,
            unprompted: "proactive",
            channelPost: { daily: true, jobId: "job-1", runId: id, jobName: "아침 브리핑" },
            text: "요약",
            attachmentIds: [],
            ts: new Date().toISOString(),
          },
          "openclaw",
          FAKE_GATEWAY_ID,
        );
      };
      const first = await post(a, "2027-01-06T11:00");
      at("2027-01-06T11:10");
      await cron();
      await cron();
      expect((await post(a, "2027-01-06T12:00")).id).toBe(first.id);
      expect((await sessionsOf(room)).map((s) => [s.title, s.createdByType])).toEqual([
        ["아침 브리핑 · 1월 6일", "automation"],
        ["아침 브리핑 · 1월 6일 11:10", "agent"],
      ]);
    });

    it("보관한 채널이면 빈 세션을 남기지 않는다", async () => {
      for (const s of [DAILY, EACH]) {
        const a = await create(s);
        await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, a.channelId));
        await expect(post(a)).rejects.toThrow();
        expect(await sessionsOf(a.channelId)).toEqual([]);
      }
    });

    it("자동화를 지워도 만든 세션과 글은 남는다", async () => {
      const a = await create(DAILY);
      const made = await post(a);
      expect((await call("DELETE", `/automations/${a.id}`)).status).toBe(204);
      expect((await session(made.id)).closedAt).toBeNull();
      expect(await app.db.select().from(messages).where(eq(messages.conversationId, made.id))).toHaveLength(
        1,
      );
    });
  });

  it("틀린 기간은 만들 때도 고칠 때도 거절하고, 있던 것을 바꾸지 않는다", async () => {
    const a = await create(every(2, "week"));
    for (const bad of [0, -1, 1.5, 53, "", null]) {
      const s = { mode: "period", period: { every: bad, unit: "week" } };
      const made = await call("POST", "/automations", {
        kind: "webhook",
        name: `틀림 ${++n}`,
        channelId: a.channelId,
        bodyMd: "x",
        session: s,
      });
      expect(made.status).toBe(400);
      expect((await call("PATCH", `/automations/${a.id}`, { session: s })).status).toBe(400);
    }
    expect((await row(a.id)).sessionJson).toEqual(every(2, "week"));
    await updateAutomation(app.db, app.workspaceId, a.id, { enabled: false });
  });
});
