/**
 * 에이전트에게 고쳐지거나 지워진 글 알리기(메시지 수정·삭제 스펙 5.4, 계획 Task 4) — 고르기(pendingMessageChangesFor)는 시각을 정해 DB 에
 * 직접 넣어 시계 없이 재고, 런에 싣기·커서·능력 판정은 실제 서버(실제 OpenClawAdapter) + 가짜 Gateway·플러그인으로 잰다. 에이전트 쪽
 * 경로가 지운 글을 「(삭제된 메시지)」 한 줄로 싣는 것(최근 대화·스레드 소식)도 여기서 본다
 */
import { one } from "../src/db/client";
import { mapAsync } from "../src/async";
import {
  type Channel,
  INBOUND_MESSAGE_CHANGES_MAX,
  type InboundDeliver,
  InboundMessageChange,
  type Message,
  type RunState,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentSessions, messages, users } from "../src/db/schema";
import { advanceMessageChangesCursor, pendingMessageChangesFor } from "../src/modules/messages/changes";
import { allocateSeq } from "../src/modules/messages/seq";
import { ensureSession, getSessionRow } from "../src/modules/sessions/service";
import { pendingThreadUpdatesFor } from "../src/modules/thread-updates/service";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { FAKE_PLUGIN_HELLO } from "./fakes/fake-plugin";
import { createScenario, type Scenario } from "./fakes/scenario";
import { newTestDb } from "./helpers/db";
import { bootLiveApp, type LiveApp, type LiveAppOptions, waitForAdapterConnected } from "./helpers/live-app";
import { openChannelWire, sendMessage, setupRelayChannel, type WireLog } from "./helpers/scenario-steps";
import { channelConversation, seedChannelWithAgent } from "./helpers/seed";
import type { WireClient } from "./helpers/wire";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const T0 = new Date("2026-12-16T08:00:00.000Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

async function setup() {
  const db = await newTestDb();
  const seeded = await seedChannelWithAgent(db);
  const mia = uuid();
  await db.insert(users).values({
    id: mia,
    workspaceId: seeded.workspaceId,
    handle: "mia",
    displayName: "Mia",
    authProvider: "local",
    createdAt: T0,
  });
  return { db, mia, ...seeded };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

type Post = {
  authorType?: "user" | "agent";
  authorId?: string;
  threadRootId?: string;
  bodyMd?: string;
  when?: number;
  editedAt?: number;
  deletedAt?: number;
  deletedBy?: string;
};
async function post(c: Ctx, p: Post = {}): Promise<string> {
  return c.db.tx(async (tx) => {
    const id = uuid();
    await tx.insert(messages).values({
      id,
      channelId: c.channelId,
      conversationId: c.conversationId,
      seq: await allocateSeq(tx, c.channelId),
      kind: "normal",
      authorType: p.authorType ?? "user",
      authorId: p.authorId ?? c.mia,
      bodyMd: p.deletedAt === undefined ? (p.bodyMd ?? "글") : "",
      mentions: { agents: [], users: [] },
      attachments: [],
      threadRootId: p.threadRootId ?? null,
      createdAt: at(p.when ?? 0),
      editedAt: p.editedAt === undefined ? null : at(p.editedAt),
      deletedAt: p.deletedAt === undefined ? null : at(p.deletedAt),
      deletedBy: p.deletedBy ?? (p.deletedAt === undefined ? null : (p.authorId ?? c.mia)),
    });
    return id;
  });
}
const pending = async (
  c: Ctx,
  q: { since: number | null; deliveredUpTo: number | null; threadRootId?: string; exclude?: string },
) =>
  pendingMessageChangesFor(c.db, {
    conversationId: c.conversationId,
    agentId: c.agentId,
    threadRootId: q.threadRootId ?? null,
    since: q.since === null ? null : at(q.since),
    deliveredUpTo: q.deliveredUpTo === null ? null : at(q.deliveredUpTo),
    ...(q.exclude === undefined ? {} : { excludeMessageId: q.exclude }),
  });

describe("pendingMessageChangesFor", () => {
  it("커서·전달 커서가 없으면 빈 결과", async () => {
    const c = await setup();
    await post(c, { when: 1, editedAt: 5 });
    expect(await pending(c, { since: null, deliveredUpTo: 10 })).toEqual({ changes: [] });
    expect(await pending(c, { since: 0, deliveredUpTo: null })).toEqual({ changes: [] });
  });

  it("받은 글(전달 커서 이하) 가운데 커서 뒤 고친 것은 새 본문과 함께, 지운 것은 본문 없이 — ts 오름차순", async () => {
    const c = await setup();
    const edited = await post(c, { when: 1, bodyMd: "고친 본문", editedAt: 8 });
    const deleted = await post(c, { when: 2, deletedAt: 7 });
    await post(c, { when: 3, bodyMd: "그대로" });
    await post(c, { when: 4, editedAt: 2 }); // 커서 앞에 고침
    const out = await pending(c, { since: 5, deliveredUpTo: 4 });
    expect(out.changes).toEqual([
      { messageId: deleted, kind: "deleted", author: { handle: "mia" }, ts: at(7).toISOString() },
      {
        messageId: edited,
        kind: "edited",
        author: { handle: "mia" },
        ts: at(8).toISOString(),
        text: "고친 본문",
      },
    ]);
    expect(out.latestAt).toEqual(at(8));
    expect(out.omitted).toBeUndefined();
    for (const ch of out.changes) expect(InboundMessageChange.safeParse(ch).success).toBe(true);
  });

  it("전달 커서 뒤에 만들어진 남의 글은 이번 런에 새 본문으로 실리므로 빼고, 그 에이전트 자기 글은 시각과 무관하게 싣는다(by = 지운 사람)", async () => {
    const c = await setup();
    await post(c, { when: 6, editedAt: 8 }); // 이번 런의 최근 대화로 새로 간다
    const own = await post(c, {
      authorType: "agent",
      authorId: c.agentId,
      when: 6,
      deletedAt: 9,
      deletedBy: c.userId,
    });
    const out = await pending(c, { since: 5, deliveredUpTo: 4 });
    expect(out.changes).toEqual([
      {
        messageId: own,
        kind: "deleted",
        author: { handle: "dev" },
        by: { handle: "owner" },
        ts: at(9).toISOString(),
      },
    ]);
  });

  it("작성자가 스스로 지우면 by 가 없다", async () => {
    const c = await setup();
    await post(c, { when: 1, deletedAt: 7, deletedBy: undefined });
    expect((await pending(c, { since: 5, deliveredUpTo: 4 })).changes[0]).not.toHaveProperty("by");
  });

  it("대화 세션은 최상위 글만, 스레드 세션은 그 스레드(루트 포함)만", async () => {
    const c = await setup();
    const root = await post(c, { when: 1, editedAt: 7 });
    const reply = await post(c, { when: 2, threadRootId: root, editedAt: 8 });
    const other = await post(c, { when: 2 });
    await post(c, { when: 3, threadRootId: other, editedAt: 9 });
    expect((await pending(c, { since: 5, deliveredUpTo: 4 })).changes.map((x) => x.messageId)).toEqual([
      root,
    ]);
    expect(
      (await pending(c, { since: 5, deliveredUpTo: 4, threadRootId: root })).changes.map((x) => x.messageId),
    ).toEqual([root, reply]);
  });

  it("트리거 글은 뺀다 — 이미 새 본문을 받는다", async () => {
    const c = await setup();
    const trigger = await post(c, { when: 1, editedAt: 7 });
    expect((await pending(c, { since: 5, deliveredUpTo: 4, exclude: trigger })).changes).toEqual([]);
  });

  it(`${INBOUND_MESSAGE_CHANGES_MAX + 1}건이면 최근 ${INBOUND_MESSAGE_CHANGES_MAX}건 + omitted 1, latestAt 은 가장 늦은 것`, async () => {
    const c = await setup();
    const ids = await mapAsync(Array.from({ length: INBOUND_MESSAGE_CHANGES_MAX + 1 }), async (_, i) =>
      post(c, { when: 1, editedAt: 10 + i }),
    );
    const out = await pending(c, { since: 5, deliveredUpTo: 4 });
    expect(out.changes).toHaveLength(INBOUND_MESSAGE_CHANGES_MAX);
    expect(out.omitted).toBe(1);
    expect(out.changes.map((x) => x.messageId)).toEqual(ids.slice(1));
    expect(out.latestAt).toEqual(at(10 + INBOUND_MESSAGE_CHANGES_MAX));
  });

  it("고친 본문은 1000자에서 자른다", async () => {
    const c = await setup();
    await post(c, { when: 1, editedAt: 7, bodyMd: "가".repeat(1500) });
    expect((await pending(c, { since: 5, deliveredUpTo: 4 })).changes[0]?.text).toHaveLength(1000);
  });

  it("advanceMessageChangesCursor 는 뒤로 가지 않는다", async () => {
    const c = await setup();
    const { session } = await ensureSession(c.db, new FakeAdapter(), {
      conversationId: c.conversationId,
      agentId: c.agentId,
    });
    await advanceMessageChangesCursor(c.db, session.id, at(10));
    await advanceMessageChangesCursor(c.db, session.id, at(5));
    expect((await getSessionRow(c.db, session.id))?.editsSeenAt).toEqual(at(10));
  });
});

describe("스레드 소식 — 지운 답글", () => {
  it("recent 에는 「(삭제된 메시지)」 한 줄로, newReplies 에서는 뺀다. 새 답글이 모두 지워진 스레드는 싣지 않는다", async () => {
    const c = await setup();
    const root = await post(c, { when: 0, bodyMd: "루트" });
    await post(c, { when: 2, threadRootId: root, bodyMd: "남은 답" });
    await post(c, { when: 3, threadRootId: root, deletedAt: 4 });
    const gone = await post(c, { when: 0, deletedAt: 1 });
    await post(c, { when: 5, threadRootId: gone, deletedAt: 6 });
    const out = await pendingThreadUpdatesFor(c.db, { conversationId: c.conversationId, since: at(1) });
    expect(out.updates.map((u) => [u.rootId, u.newReplies, u.recent.map((m) => m.text)])).toEqual([
      [root, 1, ["남은 답", "(삭제된 메시지)"]],
    ]);
    expect(out.omitted).toBeUndefined();
    expect(out.latestAt).toEqual(at(5));
  });

  it("지운 루트의 발췌는 「(삭제된 메시지)」", async () => {
    const c = await setup();
    const root = await post(c, { when: 0, deletedAt: 1 });
    await post(c, { when: 2, threadRootId: root, bodyMd: "답" });
    const [u] = (await pendingThreadUpdatesFor(c.db, { conversationId: c.conversationId, since: at(1) }))
      .updates;
    expect(u?.rootExcerpt).toBe("(삭제된 메시지)");
  });
});

// ── 런에 싣기 — 실제 서버 + 가짜 Gateway·플러그인 ─────────────────────────────

const RELAY_POLICY = { maxRelayTurns: 3, allowPairs: "all" as const };
const OLD_PLUGIN_HELLO = {
  ...FAKE_PLUGIN_HELLO,
  capabilities: FAKE_PLUGIN_HELLO.capabilities.filter((cap) => cap !== "messageChanges"),
};

type Started = { channel: Channel; owner: WireLog; scenario: Scenario; conversationId: string };
type Turn = { run: RunState; answer: Message | undefined; delivery: InboundDeliver | undefined };

describe("통합 — 고쳐지거나 지워진 글", () => {
  let live: LiveApp;
  const sockets: WireClient[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await live.close();
  });

  async function start(opts: LiveAppOptions = {}): Promise<Started> {
    live = await bootLiveApp(opts);
    const { channel } = await setupRelayChannel(live, RELAY_POLICY);
    const owner = await openChannelWire(live, channel.id, sockets);
    const scenario = createScenario({
      gateway: live.gateway,
      plugin: live.plugin,
      agents: { dev: ({ index }) => ({ reply: `답 ${index}` }) },
    });
    return { channel, owner, scenario, conversationId: await channelConversation(live.app.db, channel.id) };
  }

  async function turn(t: Started, body: string): Promise<Turn> {
    const seen = new Set(t.owner.states.map((s) => s.id));
    await sendMessage(t.owner.socket, t.channel.id, body, { conversationId: t.conversationId });
    const started = await t.owner.until(
      async () => t.owner.states.find((s) => !seen.has(s.id)),
      `「${body}」 런`,
    );
    const run = await t.owner.terminal(started.id);
    const answer =
      run.status === "done"
        ? await t.owner.until(
            async () => t.owner.created.find((m) => m.authorType === "agent" && m.runId === run.id),
            `「${body}」 답`,
          )
        : undefined;
    return { run, answer, delivery: live.plugin.received.find((d) => d.runId === run.id) };
  }

  const say = (t: Started, body: string) =>
    sendMessage(t.owner.socket, t.channel.id, body, { conversationId: t.conversationId });
  const edit = (id: string, bodyMd: string) =>
    live.app.fastify.inject({
      method: "PATCH",
      url: `/api/v1/messages/${id}`,
      headers: live.auth.headers,
      payload: { bodyMd },
    });
  const remove = (id: string) =>
    live.app.fastify.inject({ method: "DELETE", url: `/api/v1/messages/${id}`, headers: live.auth.headers });
  const changes = (d: InboundDeliver | undefined) =>
    d?.context.messageChanges?.map((x) => [x.kind, x.author.handle, x.by?.handle, x.text]);
  const ownerHandle = async () =>
    (
      await one(
        live.app.db.select({ handle: users.handle }).from(users).where(eq(users.id, live.app.ownerUserId)),
      )
    )?.handle;

  it("받은 글을 고치면 다음 런에 한 번 실리고 그다음 런에는 없다", async () => {
    const t = await start();
    const plain = await say(t, "원래 글");
    await turn(t, "@dev 시작");
    expect((await edit(plain.id, "고친 글")).statusCode).toBe(200);

    const second = await turn(t, "@dev 둘째");
    expect(changes(second.delivery)).toEqual([["edited", await ownerHandle(), undefined, "고친 글"]]);
    const third = await turn(t, "@dev 셋째");
    expect(third.delivery?.context).not.toHaveProperty("messageChanges");
  });

  it("관리자가 에이전트의 답을 지우면 다음 런에 deleted + by, 최근 대화에는 「(삭제된 메시지)」", async () => {
    const t = await start();
    const first = await turn(t, "@dev 시작");
    const answer = first.answer as Message;
    expect((await remove(answer.id)).statusCode).toBe(200);

    const second = await turn(t, "@dev 둘째");
    expect(changes(second.delivery)).toEqual([["deleted", "dev", await ownerHandle(), undefined]]);
    const recent = second.delivery?.context.recentMessages.map((m) => m.text) ?? [];
    expect(recent).toContain("(삭제된 메시지)");
    expect(recent).not.toContain("답 0");
  });

  it("커서가 생기기 전(세션의 첫 런 전)의 고침은 실리지 않는다", async () => {
    const t = await start();
    const plain = await say(t, "원래 글");
    expect((await edit(plain.id, "첫 런 전에 고침")).statusCode).toBe(200);
    const first = await turn(t, "@dev 시작");
    expect(first.delivery?.context).not.toHaveProperty("messageChanges");
    const second = await turn(t, "@dev 둘째");
    expect(second.delivery?.context).not.toHaveProperty("messageChanges");
  });

  it("능력 없는 플러그인이면 싣지 않고 커서도 그대로(비었으면 지금으로 채울 뿐) — 능력을 알린 뒤 첫 런에 그동안의 것이 실린다", async () => {
    const t = await start({ pluginHello: OLD_PLUGIN_HELLO });
    const plain = await say(t, "원래 글");
    await turn(t, "@dev 시작");
    const cursor = async () =>
      (
        await one(
          live.app.db
            .select({ seen: agentSessions.editsSeenAt })
            .from(agentSessions)
            .where(eq(agentSessions.conversationId, t.conversationId)),
        )
      )?.seen;
    const filled = await cursor();
    expect(filled).toBeInstanceOf(Date);
    expect((await edit(plain.id, "옛 플러그인 동안 고침")).statusCode).toBe(200);

    const old = await turn(t, "@dev 옛 플러그인");
    expect(old.delivery?.context).not.toHaveProperty("messageChanges");
    expect(await cursor()).toEqual(filled);

    await live.plugin.reconnect({ hello: FAKE_PLUGIN_HELLO });
    await waitForAdapterConnected(live.app);
    const upgraded = await turn(t, "@dev 새 플러그인");
    expect(changes(upgraded.delivery)).toEqual([
      ["edited", await ownerHandle(), undefined, "옛 플러그인 동안 고침"],
    ]);
  });
  /**
   * 다음 `inbound.deliver` 하나를 ack 하기 전에(런을 만든 뒤, 받아들여지기 전) `fn` 을 돌린다 — 그 사이의 고침이 커서에 묻히지 않는지 잰다.
   * 몇 ms 쉬고 돌려 고친 시각이 런을 만든 시각과 같은 ms 에 떨어지지 않게 한다
   */
  function beforeAck(fn: () => Promise<unknown>): void {
    const inner = live.plugin.onInbound;
    live.plugin.onInbound = async (delivery) => {
      live.plugin.onInbound = inner;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await fn();
      return inner(delivery);
    };
  }

  it("런을 만든 뒤 ack 전에 받은 글을 고치면 그 런에는 없고 다음 런에 「고침」 1건 — 커서는 받아들인 시각이 아니라 만든 시각", async () => {
    const t = await start();
    const plain = await say(t, "원래 글");
    await turn(t, "@dev 시작");
    beforeAck(async () => expect((await edit(plain.id, "ack 전 고침")).statusCode).toBe(200));

    const second = await turn(t, "@dev 둘째");
    expect(second.delivery?.context).not.toHaveProperty("messageChanges");
    const third = await turn(t, "@dev 셋째");
    expect(changes(third.delivery)).toEqual([["edited", await ownerHandle(), undefined, "ack 전 고침"]]);
  });

  it("옛 플러그인 런이 빈 커서를 채울 때도 만든 시각 — ack 전의 고침은 능력을 알린 뒤 첫 런에 실린다", async () => {
    const t = await start({ pluginHello: OLD_PLUGIN_HELLO });
    const plain = await say(t, "원래 글");
    beforeAck(async () => expect((await edit(plain.id, "ack 전 고침")).statusCode).toBe(200));
    const first = await turn(t, "@dev 시작");
    expect(first.delivery?.context).not.toHaveProperty("messageChanges");

    await live.plugin.reconnect({ hello: FAKE_PLUGIN_HELLO });
    await waitForAdapterConnected(live.app);
    const upgraded = await turn(t, "@dev 새 플러그인");
    expect(changes(upgraded.delivery)).toEqual([["edited", await ownerHandle(), undefined, "ack 전 고침"]]);
  });

  it("전달 커서 뒤에 쓰고 런 전에 고친 글 — 다음 런은 새 본문을 최근 대화로 받고, 그다음 런에 「고침」으로 다시 오지 않는다", async () => {
    const t = await start();
    await turn(t, "@dev 시작");
    const mid = await say(t, "중간 글");
    expect((await edit(mid.id, "중간 고침")).statusCode).toBe(200);

    const second = await turn(t, "@dev 둘째");
    expect(second.delivery?.context).not.toHaveProperty("messageChanges");
    expect(second.delivery?.context.recentMessages.map((m) => m.text)).toContain("중간 고침");
    const third = await turn(t, "@dev 셋째");
    expect(third.delivery?.context).not.toHaveProperty("messageChanges");
  });

  it("전달 커서 뒤에 쓰고 런 전에 지운 글 — 다음 런의 최근 대화에 「(삭제된 메시지)」, 그다음 런에 「지움」으로 다시 오지 않는다", async () => {
    const t = await start();
    await turn(t, "@dev 시작");
    const mid = await say(t, "중간 글");
    expect((await remove(mid.id)).statusCode).toBe(200);

    const second = await turn(t, "@dev 둘째");
    expect(second.delivery?.context).not.toHaveProperty("messageChanges");
    expect(second.delivery?.context.recentMessages.map((m) => m.text)).toContain("(삭제된 메시지)");
    const third = await turn(t, "@dev 셋째");
    expect(third.delivery?.context).not.toHaveProperty("messageChanges");
  });

  it("전달 커서가 빈 런(세션 리셋)은 최근 대화를 새 본문으로 실으므로 그 전의 고침을 다음 런에 다시 알리지 않는다", async () => {
    const t = await start();
    const plain = await say(t, "원래 글");
    await turn(t, "@dev 시작");
    expect((await edit(plain.id, "고친 글")).statusCode).toBe(200);
    await live.app.db
      .update(agentSessions)
      .set({ deliveredUpTo: null })
      .where(eq(agentSessions.conversationId, t.conversationId));

    const reset = await turn(t, "@dev 리셋 뒤");
    expect(reset.delivery?.context).not.toHaveProperty("messageChanges");
    expect(reset.delivery?.context.recentMessages.map((m) => m.text)).toContain("고친 글");
    const next = await turn(t, "@dev 그다음");
    expect(next.delivery?.context).not.toHaveProperty("messageChanges");
  });
});
