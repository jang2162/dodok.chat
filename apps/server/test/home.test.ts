/**
 * 홈과 제목 찾기 — 무엇이 보이는가는 지금의 읽기 판정과 승인 판정이 정한다. 결정할 수 없는 승인은 개수에도, 읽을 수 없는 대화와 문서는
 * 「더 있음」 에도 드러나지 않는다
 */
import {
  HOME_APPROVAL_LIMIT,
  HomeApprovals,
  RecentConversations,
  TITLE_SEARCH_LIMIT,
  TitleSearchResult,
} from "@dodok/shared";
import { eq, sql } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { approvals, channels, conversations } from "../src/db/schema";
import { createUserMessage } from "../src/modules/messages/service";
import { LIMITS } from "../src/modules/ops/limits";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { newAgent } from "./helpers/control";
import { testEnv } from "./helpers/env";
import { signedIn, type Room, seedRoom, type User } from "./helpers/private";
import {
  channelConversation,
  createDirectChannelForTest,
  createDmChannelForTest,
  seedConversation,
} from "./helpers/seed";

const HOUR = 3_600_000;

describe("홈", () => {
  let app: App;
  let owner: User;
  let admin: User;
  let mia: User;
  let jun: User;
  let agentId: string;

  beforeAll(async () => {
    app = await bootTestApp(
      {},
      { privateChannels: true, limits: { ...LIMITS, restPerMin: 100_000, searchPerMin: 100_000 } },
    );
    owner = { id: app.ownerUserId, cookie: (await login(app)).cookie };
    admin = await userWithRole(app, "ada", "admin");
    mia = await userWithRole(app, "mia", "member");
    jun = await userWithRole(app, "jun", "member");
    agentId = (await newAgent(app, "scribe")).id;
  }, 60_000);
  afterAll(() => app.close());
  beforeEach(async () => {
    await app.db.delete(approvals);
    await app.db.update(conversations).set({ lastMessageAt: null });
  });

  const get = async (as: User, path: string) => {
    const res = await app.fastify.inject({
      method: "GET",
      url: `/api/v1/orgs/default${path}`,
      headers: signedIn(as),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as unknown;
  };
  const home = async (as: User) => HomeApprovals.parse(await get(as, "/home/approvals"));
  const recent = async (as: User) =>
    RecentConversations.parse(await get(as, "/home/conversations")).data.map((c) => c.title);
  const titles = async (as: User, q: string) =>
    TitleSearchResult.parse(await get(as, `/search/titles?q=${encodeURIComponent(q)}`));

  /** 글과 문서가 하나씩 있는 공개 채널 — 함께 심기는 승인과 최근 글은 지우고 시험마다 제 것을 둔다 */
  const room = async (creator: User, people: User[] = []): Promise<Room> => {
    const made = await seedRoom(app, { mark: `방${uuid().slice(-8)}`, creator, people, agentId, admin });
    await app.db.delete(approvals).where(eq(approvals.id, made.approvalId));
    await app.db
      .update(conversations)
      .set({ lastMessageAt: null })
      .where(eq(conversations.channelId, made.channelId));
    return made;
  };
  const makePrivate = async (r: Room, creator: User, people: User[]) => {
    const res = await app.fastify.inject({
      method: "POST",
      url: `/api/v1/orgs/default/channels/${r.channelId}/visibility`,
      headers: signedIn(creator),
      payload: { visibility: "private", participants: [creator, ...people].map((p) => p.id) },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
  };
  const ask = async (
    channelId: string,
    conversationId: string,
    over: Partial<typeof approvals.$inferInsert> = {},
  ): Promise<string> => {
    const id = uuid();
    const now = Date.now();
    await app.db.insert(approvals).values({
      id,
      providerApprovalId: id,
      kind: "exec",
      channelId,
      conversationId,
      agentId,
      severity: "warning",
      title: "Bash",
      description: "pnpm deploy --env staging",
      allowedDecisions: ["allow-once", "deny"],
      status: "pending",
      createdAt: new Date(now),
      expiresAt: new Date(now + HOUR),
      ...over,
    });
    return id;
  };
  const askIn = async (r: Room, over: Partial<typeof approvals.$inferInsert> = {}) =>
    ask(r.channelId, r.conversationId, over);
  const seen = async (as: User) => {
    const { data, total } = await home(as);
    expect(total).toBe(data.length);
    return data.map((a) => a.approval.id);
  };

  describe("GET /home/approvals", () => {
    it("공개 채널의 승인은 결정할 수 있는 관리자에게만 — 볼 수만 있는 멤버에게는 개수도 없다", async () => {
      const id = await askIn(await room(mia));
      expect(await seen(owner)).toEqual([id]);
      expect(await seen(admin)).toEqual([id]);
      expect(await home(mia)).toEqual({ data: [], total: 0 });
    });

    it("명령과 어느 세션인지를 모두 싣는다", async () => {
      const r = await room(mia);
      await askIn(r, { detail: "x".repeat(2_000) });
      const [row] = (await home(owner)).data;
      expect(row?.conversationTitle).toContain(r.mark);
      expect(row?.approval).toMatchObject({
        channelId: r.channelId,
        description: "pnpm deploy --env staging",
        detail: "x".repeat(2_000),
      });
    });

    it("확인 카드는 시킨 사람에게만", async () => {
      const r = await room(mia);
      const id = await askIn(r, { kind: "dodok_control", requestedBy: mia.id });
      expect(await seen(mia)).toEqual([id]);
      for (const who of [owner, admin, jun]) expect(await seen(who)).toEqual([]);
    });

    it("비공개 채널은 참여자 가운데 결정할 수 있는 사람만 — 참여하지 않은 관리자는 없다", async () => {
      const r = await room(mia, [jun]);
      await makePrivate(r, mia, [jun]);
      const id = await askIn(r, { requestedBy: mia.id });
      for (const who of [owner, admin]) expect(await seen(who)).toEqual([]);
      const allow = async (dmAccess: string) =>
        app.fastify.inject({
          method: "PATCH",
          url: `/api/v1/orgs/default/agents/${agentId}`,
          headers: signedIn(owner),
          payload: { dmAccess },
        });
      // 판정은 읽는 순간의 값이다
      await allow("everyone");
      expect(await seen(jun)).toEqual([id]);
      await allow("admins");
      expect(await seen(jun)).toEqual([]);
    });

    it("남의 DM 의 승인은 관리자에게도 없다", async () => {
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId,
      });
      const id = await ask(dm.id, await channelConversation(app.db, dm.id));
      expect(await seen(mia)).toEqual([id]);
      for (const who of [owner, admin, jun]) expect(await seen(who)).toEqual([]);
    });

    it("끝났거나 만료됐거나 보관한 채널의 것은 없고, 먼저 만료되는 것이 앞이다", async () => {
      const r = await room(mia);
      const old = await room(mia);
      await askIn(r, { status: "denied" });
      await askIn(r, { expiresAt: new Date(Date.now() - 1_000) });
      await askIn(old);
      await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, old.channelId));
      const late = await askIn(r, { expiresAt: new Date(Date.now() + 2 * HOUR) });
      const soon = await askIn(r, { expiresAt: new Date(Date.now() + HOUR / 2) });
      expect(await seen(owner)).toEqual([soon, late]);
    });

    it("아주 많으면 앞의 것만 싣고 개수는 모두 센다", async () => {
      const r = await room(mia);
      for (let i = 0; i < HOME_APPROVAL_LIMIT + 3; i++) await askIn(r);
      await askIn(r, { kind: "dodok_control", requestedBy: mia.id });
      const { data, total } = await home(owner);
      expect([data.length, total]).toEqual([HOME_APPROVAL_LIMIT, HOME_APPROVAL_LIMIT + 3]);
    });
  });

  const session = async (r: Room, title: string, over: Partial<typeof conversations.$inferInsert> = {}) => {
    const id = await seedConversation(app.db, r.channelId, { createdBy: mia.id });
    await app.db
      .update(conversations)
      .set({ title, lastMessageAt: new Date(), ...over })
      .where(eq(conversations.id, id));
    return id;
  };
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  describe("새지 않는다", () => {
    /** 세 주소에 그 대화가 드러나는가 — 본문 어디에든 채널 id 나 이름이 있으면 샌 것이다 */
    const shown = async (as: User, channelId: string, word: string) => {
      const [approvalsOf, recentOf, found] = [
        await get(as, "/home/approvals"),
        await get(as, "/home/conversations"),
        await get(as, `/search/titles?q=${encodeURIComponent(word)}`),
      ];
      const has = (body: unknown) => [channelId, word].some((x) => JSON.stringify(body).includes(x));
      return { approvals: has(approvalsOf), recent: has(recentOf), titles: has(found) };
    };
    const NONE = { approvals: false, recent: false, titles: false };
    const ALL = { approvals: true, recent: true, titles: true };
    const secretIn = async (channelId: string, conversationId: string, requestedBy: string) => {
      const word = `비밀${uuid().slice(-8)}`;
      await app.db
        .update(conversations)
        .set({ title: word, lastMessageAt: new Date() })
        .where(eq(conversations.id, conversationId));
      await ask(channelId, conversationId, { requestedBy });
      return word;
    };

    it("비공개 채널 — 참여하지 않은 소유자와 관리자에게 없고, 참여자여도 결정할 수 없으면 승인만 없다", async () => {
      const r = await room(mia, [jun]);
      await makePrivate(r, mia, [jun]);
      const word = await secretIn(r.channelId, r.conversationId, mia.id);
      for (const who of [owner, admin]) expect(await shown(who, r.channelId, word)).toEqual(NONE);
      expect(await shown(jun, r.channelId, word)).toEqual({ ...ALL, approvals: false });
    });

    it("그룹 DM — 참여자에게만, 승인은 시킨 사람에게만", async () => {
      const group = await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        userIds: [mia.id, jun.id],
        agentIds: [agentId],
        createdBy: mia.id,
      });
      const conversationId = await seedConversation(app.db, group.id, { createdBy: mia.id });
      const word = await secretIn(group.id, conversationId, mia.id);
      expect(await shown(mia, group.id, word)).toEqual(ALL);
      expect(await shown(jun, group.id, word)).toEqual({ ...ALL, approvals: false });
      for (const who of [owner, admin]) expect(await shown(who, group.id, word)).toEqual(NONE);
    });

    it("남의 DM 은 그 주소를 공개 채널에 붙여도 열리지 않는다", async () => {
      const dm = await createDmChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        ownerId: mia.id,
        agentId,
      });
      const conversationId = await channelConversation(app.db, dm.id);
      const word = await secretIn(dm.id, conversationId, mia.id);
      const open = await room(mia);
      await createUserMessage(app.db, app.bus, {
        conversationId: open.conversationId,
        authorId: mia.id,
        bodyMd: `여기를 보세요 ${new URL(testEnv.PUBLIC_URL!).origin}/c/${dm.id}/s/${conversationId}`,
        clientMsgId: uuid(),
      });
      expect(await shown(mia, dm.id, word)).toEqual(ALL);
      for (const who of [owner, admin, jun]) expect(await shown(who, dm.id, word)).toEqual(NONE);
    });

    it("목록에서 지운 채널의 것은 소유자에게도 없다", async () => {
      const r = await room(mia);
      const word = await secretIn(r.channelId, r.conversationId, mia.id);
      expect(await shown(owner, r.channelId, word)).toEqual(ALL);
      await app.db
        .update(channels)
        .set({ archivedAt: new Date(), hiddenAt: new Date() })
        .where(eq(channels.id, r.channelId));
      expect(await shown(owner, r.channelId, word)).toEqual(NONE);
    });
  });

  describe("GET /home/conversations", () => {
    it("읽을 수 있는 열린 세션만 최근 글의 차례로", async () => {
      const open = await room(mia);
      const secret = await room(mia, [jun]);
      await makePrivate(secret, mia, [jun]);
      const first = await session(open, "앞 세션", { lastMessageAt: ago(5) });
      await session(open, "새 세션", { lastMessageAt: ago(1) });
      await session(secret, "비밀 세션", { lastMessageAt: ago(3) });
      await session(open, "닫은 세션", { closedAt: new Date() });
      await session(open, "지운 세션", { hiddenAt: new Date() });
      await session(open, "글 없는 세션", { lastMessageAt: null });
      await session(open, "맡긴 일", { parentConversationId: first, depth: 1 });
      expect(await recent(jun)).toEqual(["새 세션", "비밀 세션", "앞 세션"]);
      expect(await recent(admin)).toEqual(["새 세션", "앞 세션"]);
    });
  });

  describe("GET /search/titles", () => {
    it("세션과 문서를 이름으로 찾는다 — 읽을 수 없는 것은 결과에도 「더 있음」 에도 없다", async () => {
      const open = await room(mia);
      const secret = await room(mia, [jun]);
      await makePrivate(secret, mia, [jun]);
      const word = `찾을말${uuid().slice(-6)}`;
      for (let i = 0; i < TITLE_SEARCH_LIMIT; i++)
        await session(open, `${word} ${i}`, { lastMessageAt: ago(i) });
      await session(secret, `비밀 ${word}`, { lastMessageAt: ago(0) });

      const out = (await titles(admin, word)).conversations;
      expect(out.data).toHaveLength(TITLE_SEARCH_LIMIT);
      expect(out.data.map((c) => c.title)).not.toContain(`비밀 ${word}`);
      expect(out.more).toBe(false);
      const inside = (await titles(jun, word)).conversations;
      expect(inside.more).toBe(true);
      expect(inside.data[0]?.title).toBe(`비밀 ${word}`);

      // 문서 — 방마다 글로 만든 문서가 하나 있다
      expect((await titles(jun, secret.mark)).documents.data.map((d) => d.id)).toEqual([secret.documentId]);
      expect((await titles(admin, secret.mark)).documents).toEqual({ data: [], more: false });
    });

    it("닫은 세션과 서브세션, 보관한 채널의 것은 표시해서 찾고, 지운 세션은 찾지 않는다", async () => {
      const r = await room(mia);
      const word = `표시${uuid().slice(-6)}`;
      const top = await session(r, `${word} 위`, { lastMessageAt: ago(1) });
      await session(r, `${word} 닫음`, { closedAt: new Date(), lastMessageAt: ago(2) });
      await session(r, `${word} 맡김`, { parentConversationId: top, depth: 1, lastMessageAt: ago(3) });
      await session(r, `${word} 지움`, { hiddenAt: new Date() });
      await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, r.channelId));
      const { data } = (await titles(jun, word)).conversations;
      expect(data.map((c) => [c.title, c.closed, c.subsession, c.channelArchived])).toEqual([
        [`${word} 위`, false, false, true],
        [`${word} 닫음`, true, false, true],
        [`${word} 맡김`, false, true, true],
      ]);
    });

    it("`%` 와 `_` 는 글자로, 조합형으로 온 한글은 완성형으로 찾는다", async () => {
      const r = await room(mia);
      await session(r, "할인율 50% 정하기");
      await session(r, "할인율 정하기");
      expect((await titles(mia, "50% 정")).conversations.data.map((c) => c.title)).toEqual([
        "할인율 50% 정하기",
      ]);
      expect((await titles(mia, "할인율".normalize("NFD"))).conversations.data).toHaveLength(2);
      await app.db.execute(sql`DELETE FROM conversations WHERE title LIKE '할인율%'`);
    });
  });
});
