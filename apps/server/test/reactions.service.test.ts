/**
 * 리액션 서비스(리액션 스펙 docs/superpowers/specs/2026-10-05-reactions-design.md 「`modules/reactions/`」 절) — 켜기/끄기·집계·
 * 「에이전트에게 아직 안 알린 것」 질의·커서.
 * 메시지·리액션은 시각을 정해 DB 에 직접 넣는다 — 커서 비교(created_at > since)를 시계 없이 재려고.
 */
import { eachAsync, mapAsync } from "../src/async";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { InboundReaction, type Message, REACTION_EMOJIS } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { type Db, one } from "../src/db/client";
import {
  agentSessions,
  agents,
  channels,
  memberships,
  messageReactions,
  messages,
  users,
} from "../src/db/schema";
import { allocateSeq } from "../src/modules/messages/seq";
import { createAutomationMessage, hydrateForClient, rowToMessage } from "../src/modules/messages/service";
import {
  advanceReactionCursor,
  pendingReactionsFor,
  setReaction,
  withReactions,
} from "../src/modules/reactions/service";
import { ensureSession } from "../src/modules/sessions/service";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb, inOrg } from "./helpers/db";
import { channelConversation, seedChannelWithAgent, seedConversation } from "./helpers/seed";

const T0 = new Date("2026-10-07T00:00:00.000Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

async function setup() {
  const db = await newTestDb();
  const seeded = await seedChannelWithAgent(db);
  const bus = new ServerBus();
  const updated: Message[] = [];
  bus.on("message.updated", (p) => updated.push(p.message));
  const addUser = async (handle: string): Promise<string> => {
    const id = uuid();
    await db.insert(users).values({
      id,
      workspaceId: seeded.workspaceId,
      handle,
      displayName: handle,
      authProvider: "local",
      createdAt: T0,
    });
    return id;
  };
  const mia = await addUser("mia");
  return { db, bus, updated, addUser, mia, ...seeded };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

type Post = {
  channelId: string;
  /** 없으면 그 채널의 최근 열린 대화 */
  conversationId?: string;
  authorType?: "user" | "agent" | "system";
  authorId: string;
  threadRootId?: string;
  bodyMd?: string;
  mentionUsers?: string[];
  mentionAgents?: string[];
};
async function post(db: Db, p: Post): Promise<string> {
  return db.tx(async (tx) => {
    const id = uuid();
    await tx.insert(messages).values({
      id,
      channelId: p.channelId,
      conversationId: p.conversationId ?? (await channelConversation(tx, p.channelId)),
      seq: await allocateSeq(tx, p.channelId),
      kind: p.authorType === "system" ? "system" : "normal",
      authorType: p.authorType ?? "agent",
      authorId: p.authorType === "system" ? null : p.authorId,
      bodyMd: p.bodyMd ?? "답",
      mentions: { agents: p.mentionAgents ?? [], users: p.mentionUsers ?? [] },
      threadRootId: p.threadRootId ?? null,
      createdAt: T0,
    });
    return id;
  });
}
const react = async (db: Db, messageId: string, userId: string, emoji: string, when: Date) =>
  db.insert(messageReactions).values({ messageId, userId, emoji, createdAt: when });

const set = async (c: Ctx, userId: string, messageId: string, emoji: string, on: boolean, now = at(1)) =>
  setReaction(c.db, c.bus, c.workspaceId, userId, { messageId, emoji: emoji as never, on }, now);

describe("setReaction", () => {
  it("켜기 → 행 1·이벤트 1, 같은 켜기 다시 → 이벤트 없음, 끄기 → 행 0·이벤트 1, 같은 끄기 다시 → 이벤트 없음", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const rows = async () => c.db.select().from(messageReactions);

    await set(c, c.mia, m, "👍", true);
    expect(await rows()).toHaveLength(1);
    expect(c.updated.map((u) => u.id)).toEqual([m]);

    await set(c, c.mia, m, "👍", true);
    expect(await rows()).toHaveLength(1);
    expect(c.updated).toHaveLength(1);

    await set(c, c.mia, m, "👍", false);
    expect(await rows()).toHaveLength(0);
    expect(c.updated).toHaveLength(2);

    await set(c, c.mia, m, "👍", false);
    expect(c.updated).toHaveLength(2);
  });

  it("끄기는 그 (메시지, 사람, 이모지) 한 행만 지운다 — 남의 같은 이모지·자기 다른 이모지·다른 메시지의 것은 남는다", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const other = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await set(c, c.mia, m, "👍", true);
    await set(c, c.mia, m, "👎", true);
    await set(c, c.userId, m, "👍", true);
    await set(c, c.mia, other, "👍", true);

    await set(c, c.mia, m, "👍", false);
    const who = (id: string) => (id === c.mia ? "mia" : "owner");
    const left = (await c.db.select().from(messageReactions))
      .map((r) => `${r.messageId === m ? "m" : "other"} ${who(r.userId)} ${r.emoji}`)
      .sort();
    expect(left).toEqual(["m mia 👎", "m owner 👍", "other mia 👍"]);
  });

  it("같은 켜기를 다시 해도 처음 단 시각이 남는다(커서 비교가 되살아나지 않게)", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await set(c, c.mia, m, "👍", true, at(1));
    await set(c, c.mia, m, "👍", true, at(50));
    expect((await one(c.db.select().from(messageReactions)))?.createdAt).toEqual(at(1));
  });

  it("시스템 메시지는 VALIDATION, 없는 메시지·다른 워크스페이스는 NOT_FOUND", async () => {
    const c = await setup();
    const sys = await post(c.db, { channelId: c.channelId, authorType: "system", authorId: "" });
    await expect(async () => set(c, c.mia, sys, "👍", true)).rejects.toThrow(
      expect.objectContaining({ body: expect.objectContaining({ code: "VALIDATION" }) }),
    );
    await expect(async () => set(c, c.mia, uuid(), "👍", true)).rejects.toThrow(
      expect.objectContaining({ body: expect.objectContaining({ code: "NOT_FOUND" }) }),
    );

    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await expect(async () =>
      setReaction(c.db, c.bus, uuid(), c.mia, { messageId: m, emoji: "👍", on: true }, at(1)),
    ).rejects.toThrow(expect.objectContaining({ body: expect.objectContaining({ code: "NOT_FOUND" }) }));
    expect(await c.db.select().from(messageReactions)).toHaveLength(0);
  });

  it("다른 워크스페이스의 시스템 메시지는 VALIDATION 이 아니라 NOT_FOUND — 존재를 알리지 않는다", async () => {
    const c = await setup();
    const foreign = await seedChannelWithAgent(c.db, { agentHandle: "dev2" });
    const sys = await post(inOrg(c.db, foreign.workspaceId), {
      channelId: foreign.channelId,
      authorType: "system",
      authorId: "",
    });
    await expect(async () => set(c, c.mia, sys, "👍", true)).rejects.toThrow(
      expect.objectContaining({ body: expect.objectContaining({ code: "NOT_FOUND" }) }),
    );
  });

  it("보관한 채널의 메시지는 켜기·끄기 모두 CHANNEL_ARCHIVED 이고 이미 달린 것은 그대로다", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await set(c, c.mia, m, "👍", true);
    c.updated.length = 0;
    await c.db
      .update(channels)
      .set({ archivedAt: at(5) })
      .where(eq(channels.id, c.channelId));

    await expect(async () => set(c, c.mia, m, "👎", true)).rejects.toThrow(
      expect.objectContaining({ body: expect.objectContaining({ code: "CHANNEL_ARCHIVED" }) }),
    );
    await expect(async () => set(c, c.mia, m, "👍", false)).rejects.toThrow(
      expect.objectContaining({ body: expect.objectContaining({ code: "CHANNEL_ARCHIVED" }) }),
    );
    expect(await c.db.select().from(messageReactions)).toHaveLength(1);
    expect(c.updated).toHaveLength(0);
  });
});

describe("withReactions", () => {
  it("이모지는 REACTION_EMOJIS 순, userIds 는 단 순서, 리액션 없는 메시지는 []", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const bare = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    // ❓ 를 먼저 달아도 👍 뒤에 온다. 👍 은 owner 가 먼저, mia 가 나중
    await react(c.db, m, c.mia, "❓", at(1));
    await react(c.db, m, c.userId, "👍", at(2));
    await react(c.db, m, c.mia, "👍", at(3));

    const out = await withReactions(
      c.db,
      await mapAsync([m, bare], async (id) =>
        rowToMessage((await one(c.db.select().from(messages).where(eq(messages.id, id))))!),
      ),
    );
    expect(out[0]?.reactions).toEqual([
      { emoji: "👍", count: 2, userIds: [c.userId, c.mia] },
      { emoji: "❓", count: 1, userIds: [c.mia] },
    ]);
    expect(out[1]?.reactions).toEqual([]);
    expect(REACTION_EMOJIS.indexOf("👍")).toBeLessThan(REACTION_EMOJIS.indexOf("❓"));
  });

  it("같은 시각에 단 것은 넣은 순서다(rowid) — 사람 id 순도, 거꾸로도 아니다", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    // mia 의 id 가 owner 보다 크다(uuid v7, 나중에 만듦) — mia 를 먼저 넣어 id 순과 넣은 순서를 가른다
    await react(c.db, m, c.mia, "👍", at(1));
    await react(c.db, m, c.userId, "👍", at(1));
    const row = (await one(c.db.select().from(messages).where(eq(messages.id, m))))!;
    expect((await withReactions(c.db, [rowToMessage(row)]))[0]?.reactions).toEqual([
      { emoji: "👍", count: 2, userIds: [c.mia, c.userId] },
    ]);
  });

  it("hydrateForClient 가 리액션을 붙인다", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await react(c.db, m, c.mia, "🎉", at(1));
    const row = (await one(c.db.select().from(messages).where(eq(messages.id, m))))!;
    expect((await hydrateForClient(c.db, [rowToMessage(row)]))[0]?.reactions).toEqual([
      { emoji: "🎉", count: 1, userIds: [c.mia] },
    ]);
  });

  it("자동화 글(kind normal)에도 사람이 반응을 단다 — 켜기·집계가 되고 에이전트 몫(pendingReactionsFor)에는 들지 않는다", async () => {
    const c = await setup();
    const automationId = uuid();
    const m = await createAutomationMessage(c.db, c.bus, {
      conversationId: c.conversationId,
      automationId,
      bodyMd: "알림",
    });
    await setReaction(c.db, c.bus, c.workspaceId, c.mia, { messageId: m.id, emoji: "👀", on: true }, at(1));
    expect(c.updated.map((u) => u.id)).toEqual([m.id]);
    expect((await hydrateForClient(c.db, [m]))[0]?.reactions).toEqual([
      { emoji: "👀", count: 1, userIds: [c.mia] },
    ]);
    const scope = { conversationId: c.conversationId, threadRootId: null, since: at(0) };
    expect(await pendingReactionsFor(c.db, { ...scope, agentId: c.agentId })).toEqual({ reactions: [] });
    expect(await pendingReactionsFor(c.db, { ...scope, agentId: automationId })).toEqual({ reactions: [] });
  });

  it("메시지가 없으면 질의 없이 그대로 돌려준다", async () => {
    const c = await setup();
    expect(await withReactions(c.db, [])).toEqual([]);
  });
});

describe("pendingReactionsFor", () => {
  const channelScope = (c: Ctx, since: Date | null, agentId = c.agentId) => ({
    conversationId: c.conversationId,
    agentId,
    threadRootId: null,
    since,
  });

  it("since 가 null 이면 빈 결과(실을 것이 없다)", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await react(c.db, m, c.mia, "👍", at(5));
    expect(await pendingReactionsFor(c.db, channelScope(c, null))).toEqual({ reactions: [] });
  });

  it("채널 범위는 그 에이전트의 최상위 메시지만 — 스레드 루트 포함, 스레드 답글·사람·다른 에이전트 메시지·시스템 제외", async () => {
    const c = await setup();
    const otherAgent = uuid();
    await c.db.insert(agents).values({
      id: otherAgent,
      workspaceId: c.workspaceId,
      provider: "openclaw",
      providerAgentId: "fin",
      handle: "fin",
      name: "fin",
      createdAt: T0,
    });
    const top = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const root = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const reply = await post(c.db, { channelId: c.channelId, authorId: c.agentId, threadRootId: root });
    const human = await post(c.db, { channelId: c.channelId, authorType: "user", authorId: c.userId });
    const other = await post(c.db, { channelId: c.channelId, authorId: otherAgent });
    const elsewhere = await seedChannelOf(c);
    const foreignChannel = await post(c.db, { channelId: elsewhere, authorId: c.agentId });
    for (const [i, id] of [top, root, reply, human, other, foreignChannel].entries())
      await react(c.db, id, c.mia, "👍", at(10 + i));

    const out = await pendingReactionsFor(c.db, channelScope(c, at(0)));
    expect(out.reactions.map((r) => r.messageId)).toEqual([top, root]);
    expect(out.omitted).toBeUndefined();
  });

  it("같은 채널의 다른 세션(대화)에 단 리액션은 이 세션 몫이 아니다 — 세션마다 커서가 따로라 좁히지 않으면 두 세션에 다 실린다", async () => {
    const c = await setup();
    const mine = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const otherSession = await seedConversation(c.db, c.channelId, { createdBy: c.userId, createdAt: T0 });
    const theirs = await post(c.db, {
      channelId: c.channelId,
      conversationId: otherSession,
      authorId: c.agentId,
    });
    await react(c.db, mine, c.mia, "👍", at(10));
    await react(c.db, theirs, c.mia, "👀", at(11));

    expect(
      (await pendingReactionsFor(c.db, channelScope(c, at(0)))).reactions.map((r) => r.messageId),
    ).toEqual([mine]);
    const other = await pendingReactionsFor(c.db, {
      ...channelScope(c, at(0)),
      conversationId: otherSession,
    });
    expect(other.reactions.map((r) => r.messageId)).toEqual([theirs]);
  });

  it("스레드 범위는 루트 + 그 스레드 답글 — 다른 스레드·최상위 글 제외", async () => {
    const c = await setup();
    const root = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const reply = await post(c.db, { channelId: c.channelId, authorId: c.agentId, threadRootId: root });
    const otherRoot = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const otherReply = await post(c.db, {
      channelId: c.channelId,
      authorId: c.agentId,
      threadRootId: otherRoot,
    });
    for (const [i, id] of [root, reply, otherRoot, otherReply].entries())
      await react(c.db, id, c.mia, "👀", at(10 + i));

    const out = await pendingReactionsFor(c.db, {
      conversationId: c.conversationId,
      agentId: c.agentId,
      threadRootId: root,
      since: at(0),
    });
    expect(out.reactions.map((r) => r.messageId)).toEqual([root, reply]);
  });

  it("스레드를 열기 전 루트에 단 반응 — 그 루트에서 스레드를 처음 부르면 스레드 런에 실린다(새 스레드 커서 = 채널 세션 커서)", async () => {
    const c = await setup();
    const adapter = new FakeAdapter();
    const channelSession = (
      await ensureSession(c.db, adapter, {
        conversationId: c.conversationId,
        agentId: c.agentId,
      })
    ).session;
    // 채널 런이 at(0) 까지 알렸다
    await c.db
      .update(agentSessions)
      .set({ reactionsSeenAt: at(0) })
      .where(eq(agentSessions.id, channelSession.id));
    const root = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await react(c.db, root, c.mia, "👍", at(5));

    const thread = (
      await ensureSession(c.db, adapter, {
        conversationId: c.conversationId,
        agentId: c.agentId,
        threadRootId: root,
      })
    ).session;
    const out = await pendingReactionsFor(c.db, {
      conversationId: c.conversationId,
      agentId: c.agentId,
      threadRootId: root,
      since: thread.reactionsSeenAt,
    });
    expect(out.reactions.map((r) => [r.messageId, r.emoji])).toEqual([[root, "👍"]]);
  });

  it("since 와 같거나 이른 리액션은 뺀다 — 이후만", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await react(c.db, m, c.mia, "👍", at(5));
    await react(c.db, m, c.userId, "👍", at(6));
    const out = await pendingReactionsFor(c.db, channelScope(c, at(5)));
    expect(out.reactions.map((r) => r.by)).toEqual(["owner"]);
    expect(out.latestAt).toEqual(at(6));
  });

  it("알리기 전에 지운 리액션은 없다", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    await set(c, c.mia, m, "👍", true, at(5));
    await set(c, c.mia, m, "👍", false, at(6));
    expect((await pendingReactionsFor(c.db, channelScope(c, at(0)))).reactions).toEqual([]);
  });

  it("25개면 최근 20개를 at 오름차순으로, omitted 5, latestAt 은 가장 늦은 것", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const emojis = [...REACTION_EMOJIS];
    // 사용자 25명 × 이모지 하나 — 시각은 1..25초
    const users25 = await mapAsync(Array.from({ length: 25 }), async (_, i) =>
      c.addUser(`u${String(i).padStart(2, "0")}`),
    );
    await eachAsync(users25, async (u, i) =>
      react(c.db, m, u, emojis[i % emojis.length] as string, at(i + 1)),
    );

    const out = await pendingReactionsFor(c.db, channelScope(c, at(0)));
    expect(out.reactions).toHaveLength(20);
    expect(out.omitted).toBe(5);
    expect(out.reactions.map((r) => r.by)).toEqual(
      users25.slice(5).map((_, i) => `u${String(i + 5).padStart(2, "0")}`),
    );
    expect(out.reactions[0]?.at).toBe(at(6).toISOString());
    expect(out.latestAt).toEqual(at(25));
  });

  it("omitted 는 고른 것과 같은 조건으로 센다 — since 이전·범위 밖 리액션이 섞여도 범위 안 22개면 2", async () => {
    const c = await setup();
    const top = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const reply = await post(c.db, { channelId: c.channelId, authorId: c.agentId, threadRootId: top });
    const human = await post(c.db, { channelId: c.channelId, authorType: "user", authorId: c.userId });
    const foreignChannel = await post(c.db, { channelId: await seedChannelOf(c), authorId: c.agentId });
    // 범위 안 22개 — 사람 셋 × 이모지 8종에서 앞 22개, 시각 10..31초
    const reactors = [c.mia, c.userId, await c.addUser("kai")];
    const combos = reactors.flatMap((u) => REACTION_EMOJIS.map((e) => [u, e] as const)).slice(0, 22);
    await eachAsync(combos, async ([u, e], i) => react(c.db, top, u, e, at(10 + i)));
    // since(5초) 이전 셋은 같은 메시지, 범위 밖 셋은 since 뒤 — 어느 것도 세지 않는다
    await react(c.db, top, await c.addUser("early1"), "👍", at(1));
    await react(c.db, top, await c.addUser("early2"), "👍", at(2));
    await react(c.db, top, await c.addUser("early3"), "👍", at(3));
    await react(c.db, reply, c.mia, "👍", at(40));
    await react(c.db, human, c.mia, "👍", at(41));
    await react(c.db, foreignChannel, c.mia, "👍", at(42));

    const out = await pendingReactionsFor(c.db, channelScope(c, at(5)));
    expect(out.reactions).toHaveLength(20);
    expect(out.omitted).toBe(2);
    expect(out.reactions[0]?.at).toBe(at(12).toISOString());
    expect(out.latestAt).toEqual(at(31));
  });

  it("비활성 멤버의 리액션도 by 가 그 핸들이다", async () => {
    const c = await setup();
    const m = await post(c.db, { channelId: c.channelId, authorId: c.agentId });
    const gone = await c.addUser("gone");
    // 멤버 비활성화는 membership 에 시각만 적고 users 행(계정·핸들)은 남긴다 — 질의는 u.handle 을 읽는다
    await c.db
      .insert(memberships)
      .values({ id: uuid(), workspaceId: c.workspaceId, userId: gone, role: "member", deactivatedAt: at(3) });
    await react(c.db, m, gone, "✅", at(2));
    expect((await pendingReactionsFor(c.db, channelScope(c, at(0)))).reactions[0]?.by).toBe("gone");
  });

  it("excerpt 는 멘션 토큰이 @핸들로 풀리고 마크다운 표시가 걷힌 앞 60자다", async () => {
    const c = await setup();
    const m = await post(c.db, {
      channelId: c.channelId,
      authorId: c.agentId,
      bodyMd: `**<@u:${c.mia}>** 님, ${"가".repeat(80)}`,
      mentionUsers: [c.mia],
    });
    await react(c.db, m, c.userId, "👍", at(5));
    const excerpt = (await pendingReactionsFor(c.db, channelScope(c, at(0)))).reactions[0]?.excerpt;
    expect(excerpt?.startsWith("@mia 님, 가가")).toBe(true);
    expect(excerpt?.length).toBe(60);
  });

  it("excerpt 는 에이전트 멘션 토큰도 @핸들로 푼다", async () => {
    const c = await setup();
    const m = await post(c.db, {
      channelId: c.channelId,
      authorId: c.agentId,
      bodyMd: `<@a:${c.agentId}> 에게 넘깁니다`,
      mentionAgents: [c.agentId],
    });
    await react(c.db, m, c.userId, "👍", at(5));
    expect((await pendingReactionsFor(c.db, channelScope(c, at(0)))).reactions[0]?.excerpt).toBe(
      "@dev 에게 넘깁니다",
    );
  });

  it("excerpt 는 UTF-16 60 안에서 글자 단위로 자른다 — 서로게이트 쌍을 가르지 않고 계약 스키마를 지난다", async () => {
    const c = await setup();
    const m = await post(c.db, {
      channelId: c.channelId,
      authorId: c.agentId,
      bodyMd: `가${"😀".repeat(40)}`,
    });
    await react(c.db, m, c.userId, "👍", at(5));
    const reaction = (await pendingReactionsFor(c.db, channelScope(c, at(0)))).reactions[0];
    // 가(1) + 😀 29개(58) = 59 — 30번째 😀 를 넣으면 61 이라 멈춘다
    expect(reaction?.excerpt).toBe(`가${"😀".repeat(29)}`);
    expect(InboundReaction.safeParse(reaction).success).toBe(true);
  });
});

describe("advanceReactionCursor", () => {
  it("올리기만 하고 뒤로 가지 않는다", async () => {
    const c = await setup();
    const sessionId = uuid();
    await c.db.insert(agentSessions).values({
      id: sessionId,
      channelId: c.channelId,
      conversationId: c.conversationId,
      agentId: c.agentId,
      sessionKey: "k",
      promptRevisionAtStart: 1,
      reactionsSeenAt: at(10),
    });
    const read = async () =>
      (await one(c.db.select().from(agentSessions).where(eq(agentSessions.id, sessionId))))?.reactionsSeenAt;

    await advanceReactionCursor(c.db, sessionId, at(20));
    expect(await read()).toEqual(at(20));
    await advanceReactionCursor(c.db, sessionId, at(15));
    expect(await read()).toEqual(at(20));
  });

  it("커서가 null 인 행은 주어진 시각으로 채운다", async () => {
    const c = await setup();
    const sessionId = uuid();
    await c.db.insert(agentSessions).values({
      id: sessionId,
      channelId: c.channelId,
      conversationId: c.conversationId,
      agentId: c.agentId,
      sessionKey: "k",
      promptRevisionAtStart: 1,
    });
    await advanceReactionCursor(c.db, sessionId, at(7));
    expect((await one(c.db.select().from(agentSessions)))?.reactionsSeenAt).toEqual(at(7));
  });
});

/** 같은 워크스페이스의 다른 채널 — 범위 질의가 채널 밖을 안 보는지 */
async function seedChannelOf(c: Ctx): Promise<string> {
  const id = uuid();
  await c.db.insert(channels).values({
    id,
    workspaceId: c.workspaceId,
    name: "other",
    relayPolicy: { maxRelayTurns: 4, allowPairs: "all" },
    visibility: "public",
    createdBy: c.userId,
    createdAt: T0,
  });
  await seedConversation(c.db, id, { createdBy: c.userId, createdAt: T0 });
  return id;
}
