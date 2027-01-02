import { mapAsync } from "../src/async";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { dodokSessionKey, Message } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import type { Db } from "../src/db/client";
import { agentSessions, channelMembers, memberships, users } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import {
  createAgentMessage,
  createAutomationMessage,
  createSystemMessage,
  createUserMessage,
  getMessage,
  listMessages,
  markMultiCallInChannel,
  resolveAlsoInChannel,
  threadRootsOf,
  threadSummaryOf,
} from "../src/modules/messages/service";
import { insertRun } from "../src/modules/runs/store";
import { ensureSession } from "../src/modules/sessions/service";
import { ServerBus } from "../src/realtime/bus";
import { bootTestApp, login } from "./helpers/app";
import { newTestDb, watchQueries, rawSql, inOrg, tid } from "./helpers/db";
import { channelConversation, createDirectChannelForTest, seedWorkspace, sendTarget } from "./helpers/seed";
import { connectWire, recordEvents, type WireClient, waitFor } from "./helpers/wire";

async function setup() {
  const db = await newTestDb();
  const bus = new ServerBus();
  const created: Message[] = [];
  const updated: Message[] = [];
  const order: string[] = [];
  bus.on("message.created", ({ message }) => {
    created.push(message);
    order.push(`created:${message.id}`);
  });
  bus.on("message.updated", ({ message }) => {
    updated.push(message);
    order.push(`updated:${message.id}`);
  });
  const { workspaceId, userId } = await seedWorkspace(db, { userHandle: "jang" });
  const logger = { warn: vi.fn() };
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "general" });
  const other = await createChannel(db, { workspaceId, createdBy: userId, name: "other" });
  const agent = async (handle: string) => {
    const a = await createAgent(db, { workspaceId, providerAgentId: handle, handle, name: handle });
    await addMember(db, channel.id, { memberType: "agent", memberId: a.id }, logger);
    return a;
  };
  let n = 0;
  const human = async (
    bodyMd: string,
    over: { threadRootId?: string; channelId?: string; alsoInChannel?: boolean } = {},
  ) =>
    createUserMessage(db, bus, {
      conversationId: await channelConversation(db, over.channelId ?? channel.id),
      authorId: userId,
      bodyMd,
      clientMsgId: `c${++n}`,
      ...(over.threadRootId ? { threadRootId: over.threadRootId } : {}),
      ...(over.alsoInChannel === undefined ? {} : { alsoInChannel: over.alsoInChannel }),
    });
  const agentSays = async (agentId: string, bodyMd: string, threadRootId?: string) =>
    createAgentMessage(db, bus, {
      conversationId: await channelConversation(db, channel.id),
      agentId,
      externalId: `out-${++n}`,
      bodyMd,
      ...(threadRootId ? { threadRootId } : {}),
    });
  return { db, bus, created, updated, order, workspaceId, userId, channel, other, agent, human, agentSays };
}

/** messages 를 읽는 질의 수 — 쓰기(insert into)는 세지 않는다 */
function countMessageReads(): { count(): number; restore(): void } {
  const seen = watchQueries();
  return {
    count: () => seen.texts.filter((s) => /^select/i.test(s) && /from "messages"/.test(s)).length,
    restore: seen.restore,
  };
}

describe("스레드 답글 저장·요약", () => {
  it("답글은 threadRootId 를 싣고 seq 는 채널 하나로 이어진다", async () => {
    const t = await setup();
    const root = await t.human("루트");
    const reply = await t.human("답글", { threadRootId: root.id });
    const next = await t.human("다음 루트");
    expect(root.threadRootId).toBeUndefined();
    expect(reply).toMatchObject({ threadRootId: root.id, seq: 2 });
    expect(next.seq).toBe(3);
    expect(Message.parse(reply).threadRootId).toBe(root.id);
  });

  it("답글이 저장되면 message.created(답글) 뒤 message.updated(루트, 새 threadSummary)", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const fin = await t.agent("fin");
    const root = await t.human("루트");
    t.order.length = 0;
    const r1 = await t.human("질문", { threadRootId: root.id });
    expect(t.order).toEqual([`created:${r1.id}`, `updated:${root.id}`]);
    expect(t.updated.at(-1)?.threadSummary).toEqual({
      count: 1,
      lastAt: r1.createdAt,
      agentIds: [],
      participants: [{ kind: "user", id: t.userId }],
    });

    await t.agentSays(dev.id, "dev 답", root.id);
    await t.agentSays(fin.id, "fin 답", root.id);
    const last = await t.agentSays(dev.id, "dev 또", root.id);
    // 최근에 답한 에이전트부터
    expect(await threadSummaryOf(t.db, root.id)).toEqual({
      count: 4,
      lastAt: last.createdAt,
      agentIds: [dev.id, fin.id],
      participants: [
        { kind: "agent", id: dev.id },
        { kind: "agent", id: fin.id },
        { kind: "user", id: t.userId },
      ],
    });
    expect(t.updated.at(-1)).toMatchObject({ id: root.id, threadSummary: { count: 4 } });
    expect(Message.parse(t.updated.at(-1)).threadSummary?.count).toBe(4);
  });

  it("시스템 메시지도 스레드에 남고 답글 수에 든다", async () => {
    const t = await setup();
    const root = await t.human("루트");
    const notice = await createSystemMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      kind: "run_error",
      bodyMd: "실패",
      threadRootId: root.id,
    });
    expect(notice.threadRootId).toBe(root.id);
    expect((await threadSummaryOf(t.db, root.id))?.count).toBe(1);
    expect(t.updated.at(-1)?.id).toBe(root.id);
  });

  it("agentIds 는 최대 10 — 가장 오래전에 답한 에이전트가 빠진다", async () => {
    const t = await setup();
    const root = await t.human("루트");
    const agents = await mapAsync(Array.from({ length: 11 }), async (_, i) => t.agent(`a${i}`));
    for (const a of agents) await t.agentSays(a.id, "답", root.id);
    const summary = await threadSummaryOf(t.db, root.id);
    expect(summary?.agentIds).toHaveLength(10);
    expect(summary?.agentIds).not.toContain(agents[0]?.id);
    expect(summary?.agentIds[0]).toBe(agents[10]?.id);
  });

  async function person(t: Awaited<ReturnType<typeof setup>>, handle: string): Promise<string> {
    const id = uuid();
    await t.db.insert(users).values({
      id,
      workspaceId: t.workspaceId,
      handle,
      displayName: handle,
      authProvider: "local",
      createdAt: new Date(),
    });
    await t.db
      .insert(memberships)
      .values({ id: uuid(), workspaceId: t.workspaceId, userId: id, role: "member" });
    return id;
  }
  const personSays = async (
    t: Awaited<ReturnType<typeof setup>>,
    authorId: string,
    bodyMd: string,
    threadRootId: string,
  ) =>
    createUserMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      authorId,
      bodyMd,
      clientMsgId: `p-${uuid()}`,
      threadRootId,
    });

  it("summary participants are recent-first, deduped, root author last", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const mia = await person(t, "mia");
    const root = await t.human("루트");
    await t.agentSays(dev.id, "dev 답", root.id);
    await personSays(t, mia, "mia 답", root.id);
    await t.agentSays(dev.id, "dev 또", root.id);
    expect((await threadSummaryOf(t.db, root.id))?.participants).toEqual([
      { kind: "agent", id: dev.id },
      { kind: "user", id: mia },
      { kind: "user", id: t.userId },
    ]);
    // 사람이 마지막이면 사람이 맨 앞 — 종류가 아니라 시각 순
    await personSays(t, mia, "mia 또", root.id);
    expect((await threadSummaryOf(t.db, root.id))?.participants?.slice(0, 2)).toEqual([
      { kind: "user", id: mia },
      { kind: "agent", id: dev.id },
    ]);
  });

  it("participants — automation 루트 작성자는 넣지 않는다", async () => {
    const t = await setup();
    const root = await createAutomationMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      automationId: uuid(),
      bodyMd: "자동화 글",
    });
    await t.human("사람 답", { threadRootId: root.id });
    expect((await threadSummaryOf(t.db, root.id))?.participants).toEqual([{ kind: "user", id: t.userId }]);
  });

  it("root author who also replied appears once at reply position", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const root = await t.human("루트");
    await t.human("내 답", { threadRootId: root.id });
    await t.agentSays(dev.id, "dev 답", root.id);
    expect((await threadSummaryOf(t.db, root.id))?.participants).toEqual([
      { kind: "agent", id: dev.id },
      { kind: "user", id: t.userId },
    ]);
  });

  it("participants — 에이전트 루트 작성자도 맨 뒤, system 답글은 넣지 않는다", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const root = await t.agentSays(dev.id, "에이전트 루트");
    await t.human("사람 답", { threadRootId: root.id });
    await createSystemMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      kind: "run_error",
      bodyMd: "실패",
      threadRootId: root.id,
    });
    expect((await threadSummaryOf(t.db, root.id))?.participants).toEqual([
      { kind: "user", id: t.userId },
      { kind: "agent", id: dev.id },
    ]);
  });

  it("root author in participants — live updatedRoot and timeline read", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const root = await t.human("루트");
    t.updated.length = 0;
    await t.agentSays(dev.id, "dev 답", root.id);
    const expected = [
      { kind: "agent", id: dev.id },
      { kind: "user", id: t.userId },
    ];
    // 실시간 경로 — 답글 저장이 보내는 루트 message.updated(updatedRoot)
    expect(t.updated.at(-1)).toMatchObject({ id: root.id });
    expect(t.updated.at(-1)?.threadSummary?.participants).toEqual(expected);
    // 목록 경로 — 타임라인 읽기(withThreadSummaries)
    const page = await listMessages(t.db, t.channel.id, { limit: 50 });
    expect(page.messages.find((m) => m.id === root.id)?.threadSummary?.participants).toEqual(expected);
  });

  it("participants 는 최대 10 — 답글 작성자로 차면 루트 작성자는 빠진다", async () => {
    const t = await setup();
    const root = await t.human("루트");
    const agents = await mapAsync(Array.from({ length: 10 }), async (_, i) => t.agent(`a${i}`));
    for (const a of agents) await t.agentSays(a.id, "답", root.id);
    const participants = (await threadSummaryOf(t.db, root.id))?.participants;
    expect(participants).toHaveLength(10);
    expect(participants?.[0]).toEqual({ kind: "agent", id: agents[9]?.id });
    expect(participants).not.toContainEqual({ kind: "user", id: t.userId });
  });

  it("답글이 없으면 threadSummaryOf 는 undefined, 루트에 threadSummary 를 싣지 않는다", async () => {
    const t = await setup();
    const root = await t.human("루트");
    expect(await threadSummaryOf(t.db, root.id)).toBeUndefined();
    expect((await listMessages(t.db, t.channel.id, { limit: 50 })).messages[0]).not.toHaveProperty(
      "threadSummary",
    );
  });

  it("threadRootId 가 답글·다른 채널 메시지·없는 id 면 VALIDATION, 아무것도 저장·발행하지 않는다(Review Focus 1)", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const root = await t.human("루트");
    const reply = await t.human("답글", { threadRootId: root.id });
    const foreign = await t.human("다른 채널", { channelId: t.other.id });
    const before = { created: t.created.length, updated: t.updated.length };
    const invalid = expect.objectContaining({ body: expect.objectContaining({ code: "VALIDATION" }) });
    for (const threadRootId of [reply.id, foreign.id, uuid()]) {
      await expect(async () => t.human("x", { threadRootId })).rejects.toThrow(invalid);
      await expect(async () => t.agentSays(dev.id, "x", threadRootId)).rejects.toThrow(invalid);
      await expect(async () =>
        createSystemMessage(t.db, t.bus, {
          conversationId: await channelConversation(t.db, t.channel.id),
          kind: "run_error",
          bodyMd: "x",
          threadRootId,
        }),
      ).rejects.toThrow(invalid);
    }
    expect({ created: t.created.length, updated: t.updated.length }).toEqual(before);
    expect((await listMessages(t.db, t.channel.id, { limit: 50, scope: "all" })).messages).toHaveLength(2);
  });

  it("같은 clientMsgId 재전송은 처음 답글 그대로 — 이벤트 없음", async () => {
    const t = await setup();
    const root = await t.human("루트");
    const first = await createUserMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      authorId: t.userId,
      bodyMd: "답",
      clientMsgId: "same",
      threadRootId: root.id,
    });
    const events = t.order.length;
    const again = await createUserMessage(t.db, t.bus, {
      conversationId: await channelConversation(t.db, t.channel.id),
      authorId: t.userId,
      bodyMd: "답",
      clientMsgId: "same",
      threadRootId: root.id,
    });
    expect(again).toEqual(first);
    expect(t.order).toHaveLength(events);
  });
});

describe("alsoInChannel", () => {
  it("resolveAlsoInChannel — 명시가 이기고, 없으면 에이전트 둘 이상인 스레드 답글", () => {
    const r = (requested: boolean | undefined, threadRootId: string | undefined, agentMentionCount: number) =>
      resolveAlsoInChannel({ requested, threadRootId, agentMentionCount });
    expect(r(true, "root", 0)).toBe(true);
    expect(r(false, "root", 2)).toBe(false);
    expect(r(undefined, "root", 2)).toBe(true);
    expect(r(undefined, "root", 1)).toBe(false);
    expect(r(true, undefined, 2)).toBe(false);
  });

  it("true + 스레드 답글이면 저장된 메시지에 alsoInChannel", async () => {
    const t = await setup();
    const root = await t.human("루트");
    const reply = await t.human("답글", { threadRootId: root.id, alsoInChannel: true });
    expect(reply.alsoInChannel).toBe(true);
    expect((await getMessage(t.db, reply.id))?.alsoInChannel).toBe(true);
    expect(Message.parse(reply).alsoInChannel).toBe(true);
  });

  it("false 면 에이전트 둘을 멘션해도 싣지 않는다", async () => {
    const t = await setup();
    await t.agent("dev");
    await t.agent("fin");
    const root = await t.human("루트");
    const reply = await t.human("@dev @fin 봐줘", { threadRootId: root.id, alsoInChannel: false });
    expect(reply.mentions.agents).toHaveLength(2);
    expect(reply.alsoInChannel).toBeUndefined();
  });

  it("없으면 서로 다른 에이전트 둘 이상을 멘션한 스레드 답글만", async () => {
    const t = await setup();
    await t.agent("dev");
    await t.agent("fin");
    const root = await t.human("루트");
    expect((await t.human("@dev @fin 봐줘", { threadRootId: root.id })).alsoInChannel).toBe(true);
    expect((await t.human("@dev @dev 봐줘", { threadRootId: root.id })).alsoInChannel).toBeUndefined();
    expect((await t.human("@dev 봐줘", { threadRootId: root.id })).alsoInChannel).toBeUndefined();
  });

  it("true 라도 최상위 글이면 무시한다(오류 아님)", async () => {
    const t = await setup();
    const top = await t.human("최상위", { alsoInChannel: true });
    expect(top.alsoInChannel).toBeUndefined();
  });
});

describe("markMultiCallInChannel — 스레드 안 다중 호출도 채널에(부른 글 기준 설계 덧붙임)", () => {
  /** 그 글을 트리거로 한 런 — 스레드 런 */
  const runFor = async (t: Awaited<ReturnType<typeof setup>>, agentId: string, trigger: Message) =>
    insertRun(t.db, {
      channelId: t.channel.id,
      conversationId: trigger.conversationId,
      agentId,
      triggerKind: "mention",
      triggerMessageId: trigger.id,
      rootMessageId: trigger.id,
      relayDepth: 0,
      sessionKey: dodokSessionKey(agentId, trigger.conversationId, trigger.threadRootId),
      ...(trigger.threadRootId ? { threadRootId: trigger.threadRootId } : {}),
      createdAt: new Date(),
    });

  it("에이전트 스레드 답글 — 서로 다른 에이전트 둘째 런에서 켜고 message.updated 로 알린다, 같은 에이전트 둘은 켜지 않는다", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const fin = await t.agent("fin");
    const ops = await t.agent("ops");
    const root = await t.human("루트");
    const reply = await t.agentSays(ops.id, "둘에게 넘긴다", root.id);
    await runFor(t, dev.id, reply);
    await runFor(t, dev.id, reply);
    expect(await markMultiCallInChannel(t.db, t.bus, reply.id)).toBeUndefined();
    expect((await getMessage(t.db, reply.id))?.alsoInChannel).toBeUndefined();
    await runFor(t, fin.id, reply);
    t.updated.length = 0;
    expect((await markMultiCallInChannel(t.db, t.bus, reply.id))?.alsoInChannel).toBe(true);
    expect((await getMessage(t.db, reply.id))?.alsoInChannel).toBe(true);
    expect(t.updated.map((m) => [m.id, m.alsoInChannel])).toEqual([[reply.id, true]]);
    // 이미 켰으면 다시 알리지 않는다
    expect(await markMultiCallInChannel(t.db, t.bus, reply.id)).toBeUndefined();
    expect(t.updated).toHaveLength(1);
    // 채널(세션) 타임라인에 든다
    const page = await listMessages(t.db, t.channel.id, { limit: 50, scope: "channel" });
    expect(page.messages.map((m) => m.id)).toEqual([root.id, reply.id]);
  });

  it("사람 스레드 답글 — 멘션이 하나뿐이어도 실제 런이 둘이면 켠다", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const fin = await t.agent("fin");
    const root = await t.human("루트");
    const reply = await t.human("@dev 봐줘", { threadRootId: root.id, alsoInChannel: false });
    await runFor(t, dev.id, reply);
    await runFor(t, fin.id, reply);
    expect((await markMultiCallInChannel(t.db, t.bus, reply.id))?.alsoInChannel).toBe(true);
  });

  it("사람이 「채널에도 보내기」를 끈 글(에이전트 둘을 멘션했는데 0)은 런이 둘이어도 켜지 않는다", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const fin = await t.agent("fin");
    const root = await t.human("루트");
    const reply = await t.human("@dev @fin 봐줘", { threadRootId: root.id, alsoInChannel: false });
    await runFor(t, dev.id, reply);
    await runFor(t, fin.id, reply);
    expect(await markMultiCallInChannel(t.db, t.bus, reply.id)).toBeUndefined();
    expect((await getMessage(t.db, reply.id))?.alsoInChannel).toBeUndefined();
  });

  it("최상위 글·시스템 글은 대상이 아니다", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const fin = await t.agent("fin");
    const top = await t.human("최상위");
    await runFor(t, dev.id, top);
    await runFor(t, fin.id, top);
    expect(await markMultiCallInChannel(t.db, t.bus, top.id)).toBeUndefined();
    expect((await getMessage(t.db, top.id))?.alsoInChannel).toBeUndefined();
  });
});

describe("listMessages 스코프·around", () => {
  /** 루트 1·3·5·7, 답글 2(→1)·4(→3)·6(→1) */
  async function seeded() {
    const t = await setup();
    const r1 = await t.human("r1");
    await t.human("a1", { threadRootId: r1.id });
    const r3 = await t.human("r3");
    await t.human("a2", { threadRootId: r3.id });
    await t.human("r5");
    await t.human("a3", { threadRootId: r1.id });
    await t.human("r7");
    return { ...t, r1, r3 };
  }
  const seqs = (page: { messages: Message[] }) => page.messages.map((m) => m.seq);

  it("기본(roots)은 루트만, 루트에 threadSummary", async () => {
    const t = await seeded();
    const page = await listMessages(t.db, t.channel.id, { limit: 50 });
    expect(seqs(page)).toEqual([1, 3, 5, 7]);
    expect(page.messages[0]?.threadSummary?.count).toBe(2);
    expect(page.messages[1]?.threadSummary?.count).toBe(1);
    expect(page.messages[2]).not.toHaveProperty("threadSummary");
    expect(seqs(await listMessages(t.db, t.channel.id, { limit: 2, beforeSeq: 7 }))).toEqual([3, 5]);
    expect(seqs(await listMessages(t.db, t.channel.id, { limit: 2, afterSeq: 1 }))).toEqual([3, 5]);
  });

  it("all 은 답글까지 seq 순, 답글에는 threadRootId", async () => {
    const t = await seeded();
    const page = await listMessages(t.db, t.channel.id, { limit: 50, scope: "all" });
    expect(seqs(page)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(page.messages[1]?.threadRootId).toBe(t.r1.id);
    expect(seqs(await listMessages(t.db, t.channel.id, { limit: 3, afterSeq: 1, scope: "all" }))).toEqual([
      2, 3, 4,
    ]);
  });

  it("thread 스코프는 루트 + 그 답글, 오래된 순·before/after", async () => {
    const t = await seeded();
    const thread = await listMessages(t.db, t.channel.id, { limit: 50, scope: { threadRootId: t.r1.id } });
    expect(seqs(thread)).toEqual([1, 2, 6]);
    expect(thread.messages[0]?.threadSummary?.count).toBe(2);
    expect(thread.hasMore).toBe(false);
    const latest = await listMessages(t.db, t.channel.id, { limit: 2, scope: { threadRootId: t.r1.id } });
    expect(seqs(latest)).toEqual([2, 6]);
    expect(latest.hasMore).toBe(true);
    expect(
      seqs(
        await listMessages(t.db, t.channel.id, { limit: 50, beforeSeq: 6, scope: { threadRootId: t.r1.id } }),
      ),
    ).toEqual([1, 2]);
    expect(
      seqs(
        await listMessages(t.db, t.channel.id, { limit: 50, afterSeq: 1, scope: { threadRootId: t.r1.id } }),
      ),
    ).toEqual([2, 6]);
  });

  it("channel 은 루트 + 채널에도 보낸 답글, roots 에는 없다", async () => {
    const t = await seeded();
    const also = await t.human("a4", { threadRootId: t.r3.id, alsoInChannel: true });
    await t.human("r9");
    expect(also.seq).toBe(8);
    expect(seqs(await listMessages(t.db, t.channel.id, { limit: 50, scope: "channel" }))).toEqual([
      1, 3, 5, 7, 8, 9,
    ]);
    expect(seqs(await listMessages(t.db, t.channel.id, { limit: 50 }))).toEqual([1, 3, 5, 7, 9]);
    expect(
      seqs(await listMessages(t.db, t.channel.id, { limit: 2, beforeSeq: 9, scope: "channel" })),
    ).toEqual([7, 8]);
  });

  it("channel 의 around — 채널에도 보낸 답글 seq 면 그 글이 가운데, 보통 답글 seq 면 루트", async () => {
    const t = await seeded();
    const also = await t.human("a4", { threadRootId: t.r1.id, alsoInChannel: true });
    for (let i = 0; i < 3; i++) await t.human(`n${i}`);
    const at = await listMessages(t.db, t.channel.id, { limit: 2, aroundSeq: also.seq, scope: "channel" });
    expect(seqs(at)).toEqual([8, 9]);
    expect(at.messages.find((m) => m.seq === also.seq)?.alsoInChannel).toBe(true);
    // 보통 답글(seq 2 → 루트 1)
    expect(
      seqs(await listMessages(t.db, t.channel.id, { limit: 2, aroundSeq: 2, scope: "channel" })),
    ).toEqual([1, 3]);
    // roots 범위에서는 채널에도 보낸 답글도 그 루트 자리
    expect(seqs(await listMessages(t.db, t.channel.id, { limit: 2, aroundSeq: also.seq }))).toEqual([1, 3]);
  });

  it("스레드 답글은 채널에도 보냈든 아니든 그 글이 부른 런(rootRuns)을 싣는다 — 패널 안 묶음(부른 글 기준 설계 덧붙임)", async () => {
    const t = await seeded();
    const dev = await t.agent("dev");
    const also = await t.human("a4", { threadRootId: t.r1.id, alsoInChannel: true });
    const plain = await t.human("a5", { threadRootId: t.r1.id });
    const run = async (rootMessageId: string) =>
      insertRun(t.db, {
        channelId: t.channel.id,
        conversationId: also.conversationId,
        agentId: dev.id,
        triggerKind: "mention",
        triggerMessageId: rootMessageId,
        rootMessageId,
        relayDepth: 0,
        sessionKey: dodokSessionKey("dev", also.conversationId, t.r1.id),
        createdAt: new Date(),
      });
    const r = await run(also.id);
    const p = await run(plain.id);
    const page = await listMessages(t.db, t.channel.id, { limit: 50, scope: "all" });
    expect(page.messages.find((m) => m.id === also.id)?.rootRuns).toEqual([
      { runId: r.id, agentId: dev.id, status: "queued", triggerMessageId: also.id },
    ]);
    expect(page.messages.find((m) => m.id === plain.id)?.rootRuns).toEqual([
      { runId: p.id, agentId: dev.id, status: "queued", triggerMessageId: plain.id },
    ]);
  });

  it("around 는 그 seq 앞뒤 절반 — hasMore 는 더 옛것, hasMoreAfter 는 더 새것", async () => {
    const t = await setup();
    for (let i = 1; i <= 9; i++) await t.human(`m${i}`);
    const mid = await listMessages(t.db, t.channel.id, { limit: 4, aroundSeq: 5 });
    expect(seqs(mid)).toEqual([4, 5, 6, 7]);
    expect(mid).toMatchObject({ hasMore: true, hasMoreAfter: true });
    const head = await listMessages(t.db, t.channel.id, { limit: 4, aroundSeq: 1 });
    expect(seqs(head)).toEqual([1, 2, 3]);
    expect(head).toMatchObject({ hasMore: false, hasMoreAfter: true });
    const tail = await listMessages(t.db, t.channel.id, { limit: 4, aroundSeq: 9 });
    expect(seqs(tail)).toEqual([8, 9]);
    expect(tail).toMatchObject({ hasMore: true, hasMoreAfter: false });
    const one = await listMessages(t.db, t.channel.id, { limit: 1, aroundSeq: 5 });
    expect(seqs(one)).toEqual([5]);
    expect(one).toMatchObject({ hasMore: true, hasMoreAfter: true });
  });

  it("roots 스코프 around 가 답글 seq 면 그 루트를 가운데로", async () => {
    const t = await seeded();
    // seq 6 은 r1(seq 1) 의 답글
    const page = await listMessages(t.db, t.channel.id, { limit: 3, aroundSeq: 6 });
    expect(seqs(page)).toEqual([1, 3]);
    expect(page).toMatchObject({ hasMore: false, hasMoreAfter: true });
    // 4 는 r3 의 답글 → r3 가운데
    expect(seqs(await listMessages(t.db, t.channel.id, { limit: 3, aroundSeq: 4 }))).toEqual([1, 3, 5]);
    // thread 스코프에서는 답글 자리 그대로 — 6 이하 2개, 초과 1개(없음)
    const thread = await listMessages(t.db, t.channel.id, {
      limit: 3,
      aroundSeq: 6,
      scope: { threadRootId: t.r1.id },
    });
    expect(seqs(thread)).toEqual([2, 6]);
    expect(thread).toMatchObject({ hasMore: true, hasMoreAfter: false });
  });

  it("루트 요약은 페이지 루트 수와 상관없이 같은 질의 수(N+1 없음)", async () => {
    const small = await setup();
    const r = await small.human("r");
    await small.human("a", { threadRootId: r.id });
    const big = await setup();
    for (let i = 0; i < 6; i++) {
      const root = await big.human(`r${i}`);
      await big.human("a", { threadRootId: root.id });
      await big.human("b", { threadRootId: root.id });
    }
    const count = async (db: Db, channelId: string) => {
      const spy = countMessageReads();
      try {
        const page = await listMessages(db, channelId, { limit: 50 });
        return { reads: spy.count(), roots: page.messages.filter((m) => m.threadSummary).length };
      } finally {
        spy.restore();
      }
    };
    const a = await count(small.db, small.channel.id);
    const b = await count(big.db, big.channel.id);
    expect(a.roots).toBe(1);
    expect(b.roots).toBe(6);
    expect(b.reads).toBe(a.reads);
    expect(b.reads).toBeLessThanOrEqual(2);
  });

  it("threadRootsOf — 페이지 답글의 페이지 밖 루트를 seq 순으로, 루트 수와 상관없이 같은 질의 수(N+1 없음)", async () => {
    const run = async (roots: number) => {
      const t = await setup();
      const ids: string[] = [];
      for (let i = 0; i < roots; i++) ids.push((await t.human(`r${i}`)).id);
      const cut = (await t.human("경계")).seq;
      for (const id of [...ids].reverse()) await t.human("답", { threadRootId: id });
      const page = await listMessages(t.db, t.channel.id, { afterSeq: cut, limit: 50, scope: "all" });
      const spy = countMessageReads();
      try {
        const got = await threadRootsOf(t.db, t.channel.id, page.messages);
        expect(got.map((m) => m.id)).toEqual(ids);
        expect(got.every((m) => m.threadSummary?.count === 1)).toBe(true);
        return spy.count();
      } finally {
        spy.restore();
      }
    };
    const one = await run(1);
    expect(await run(6)).toBe(one);
    expect(one).toBeLessThanOrEqual(2);
  });
});

describe("DB — 스레드 열·세션 유일성", () => {
  it("agent_sessions 는 (채널, 에이전트) 채널 세션 한 행 — thread_root_id 가 NULL 이어도 두 번째 행이 막힌다", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const root = await t.human("루트");
    const row = async (id: string, threadRootId: string | null) => ({
      id,
      channelId: t.channel.id,
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: dev.id,
      sessionKey: `k-${id}`,
      promptRevisionAtStart: 1,
      threadRootId,
    });
    await t.db.insert(agentSessions).values(await row(tid("s1"), null));
    await expect(async () =>
      t.db.insert(agentSessions).values(await row(tid("s2"), null)),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
    await t.db.insert(agentSessions).values(await row(tid("s3"), root.id));
    await expect(async () =>
      t.db.insert(agentSessions).values(await row(tid("s4"), root.id)),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
    expect(await t.db.select().from(agentSessions)).toHaveLength(2);
  });

  it("ensureSession 은 스레드 행이 있어도 채널 세션 행을 따로 만든다", async () => {
    const t = await setup();
    const dev = await t.agent("dev");
    const root = await t.human("루트");
    await t.db.insert(agentSessions).values({
      id: tid("thread-row"),
      channelId: t.channel.id,
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: dev.id,
      sessionKey: "thread-key",
      promptRevisionAtStart: 1,
      threadRootId: root.id,
    });
    const adapter = { sessionKeyFor: dodokSessionKey };
    const { session } = await ensureSession(t.db, adapter, {
      conversationId: await channelConversation(t.db, t.channel.id),
      agentId: dev.id,
    });
    expect(session).toMatchObject({
      threadRootId: null,
      sessionKey: `agent:dev:dodok:channel:${await channelConversation(t.db, t.channel.id)}`,
    });
    expect(session.id).not.toBe(tid("thread-row"));
    expect(
      (
        await ensureSession(t.db, adapter, {
          conversationId: await channelConversation(t.db, t.channel.id),
          agentId: dev.id,
        })
      ).session.id,
    ).toBe(session.id);
    expect(await t.db.select().from(agentSessions)).toHaveLength(2);
  });

  it("runs 에 thread_root_id 열이 있다", async () => {
    const t = await setup();
    const cols = (
      await rawSql<{ name: string }>(
        t.db,
        "SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'runs'",
      )
    ).map((c) => c.name);
    expect(cols).toContain("thread_root_id");
  });
});

describe("wire·REST — 스레드", () => {
  let app: App;
  let token: string;
  let headers: { cookie: string };
  const sockets: WireClient[] = [];

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()] });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    // 앱당 login 1회 — /auth/local 은 5회/분 레이트리밋
    ({ cookie: token, headers } = await login(app));
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });
  afterAll(async () => {
    await app.close();
  });

  const connect = async () => {
    const socket = await connectWire(app, token);
    sockets.push(socket);
    return socket;
  };
  const newChannel = async (name: string) =>
    createChannel(app.db, { workspaceId: app.workspaceId, createdBy: app.ownerUserId, name });
  let n = 0;
  const post = async (channelId: string, bodyMd: string, threadRootId?: string) =>
    createUserMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channelId),
      authorId: app.ownerUserId,
      bodyMd,
      clientMsgId: `seed-${++n}`,
      ...(threadRootId ? { threadRootId } : {}),
    });
  const get = (url: string) => app.fastify.inject({ method: "GET", url: `/api/v1${url}`, headers });

  it("message.send threadRootId — 답글 저장, 구독자에게 message.created(답글)·message.updated(루트 요약)", async () => {
    const a = await connect();
    const b = await connect();
    const channel = await newChannel("wire-thread");
    const root = await post(channel.id, "루트");
    for (const s of [a, b]) {
      const res = await s.emitWithAck("channel.subscribe", { channelId: channel.id });
      expect(res.ok).toBe(true);
    }
    const updated = waitFor(b, "message.updated", (p) => p.message.id === root.id);
    const res = await a.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id, root.id)),
      clientMsgId: "t-1",
      bodyMd: "답글",
      threadRootId: root.id,
    });
    if (!res.ok) throw new Error(res.error.code);
    expect(res.data.message).toMatchObject({ threadRootId: root.id, seq: 2 });
    expect((await updated).message.threadSummary).toMatchObject({ count: 1, agentIds: [] });
  });

  it("message.send alsoInChannel — true 는 싣고 false 는 싣지 않는다", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-also");
    const root = await post(channel.id, "루트");
    const send = async (clientMsgId: string, alsoInChannel: boolean) => {
      const res = await socket.emitWithAck("message.send", {
        channelId: channel.id,
        ...(await sendTarget(app.db, channel.id, root.id)),
        clientMsgId,
        bodyMd: "답글",
        threadRootId: root.id,
        alsoInChannel,
      });
      if (!res.ok) throw new Error(res.error.code);
      return res.data.message;
    };
    expect((await send("also-1", true)).alsoInChannel).toBe(true);
    expect((await send("also-2", false)).alsoInChannel).toBeUndefined();
  });

  it("오케스트레이터 — 스레드 에이전트 글이 둘째 에이전트를 부르면 구독자에게 message.updated(alsoInChannel), 세션 REST 에도 든다", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-multi-call");
    const agentOf = async (handle: string) => {
      const a = await createAgent(app.db, {
        workspaceId: app.workspaceId,
        providerAgentId: `${handle}-mc`,
        handle: `${handle}-mc`,
        name: handle,
      });
      await addMember(app.db, channel.id, { memberType: "agent", memberId: a.id }, app.logger);
      return a;
    };
    const ops = await agentOf("ops");
    const dev = await agentOf("dev");
    const fin = await agentOf("fin");
    const root = await post(channel.id, "루트");
    const conversationId = await channelConversation(app.db, channel.id);
    const reply = await createAgentMessage(app.db, app.bus, {
      conversationId,
      agentId: ops.id,
      externalId: "mc-1",
      bodyMd: "둘에게",
      threadRootId: root.id,
    });
    const sub = await socket.emitWithAck("channel.subscribe", { channelId: channel.id });
    expect(sub.ok).toBe(true);
    const enqueue = (agentId: string) =>
      app.orchestrator.enqueueRun(
        {
          agentId,
          channelId: channel.id,
          conversationId,
          triggerKind: "relay",
          rootMessageId: root.id,
          relayDepth: 1,
          threadRootId: root.id,
        },
        { message: reply },
      );
    const events = recordEvents(socket, ["message.updated"]);
    await enqueue(dev.id);
    expect((await getMessage(app.db, reply.id))?.alsoInChannel).toBeUndefined();
    const flipped = waitFor(socket, "message.updated", (p) => p.message.id === reply.id);
    await enqueue(fin.id);
    const got = (await flipped).message;
    expect(got).toMatchObject({ alsoInChannel: true, threadRootId: root.id });
    expect(got.rootRuns?.map((r) => r.agentId).sort()).toEqual([dev.id, fin.id].sort());
    expect(events.filter((e) => (e.payload as { message: Message }).message.id === reply.id)).toHaveLength(1);
    const res = await get(`/conversations/${conversationId}/messages`);
    const body = res.json() as { messages: Message[] };
    expect(body.messages.map((m) => m.id)).toEqual([root.id, reply.id]);
  });

  it("message.send threadRootId 가 답글·다른 채널·없는 id 면 VALIDATION(Review Focus 1)", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-thread-bad");
    const other = await newChannel("wire-thread-other");
    const root = await post(channel.id, "루트");
    const reply = await post(channel.id, "답", root.id);
    const foreign = await post(other.id, "남의 채널");
    for (const threadRootId of [reply.id, foreign.id, uuid()]) {
      const res = await socket.emitWithAck("message.send", {
        channelId: channel.id,
        ...(await sendTarget(app.db, channel.id, threadRootId)),
        clientMsgId: `bad-${threadRootId}`,
        bodyMd: "x",
        threadRootId,
      });
      expect(res).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    }
    const all = await listMessages(app.db, channel.id, { limit: 50, scope: "all" });
    expect(all.messages).toHaveLength(2);
  });

  it("channel.subscribe — lastSeq 없으면 메시지 없이(첫 페이지는 세션 REST, 판정 PS5), lastSeq 가 있으면 답글까지(Review Focus 3)", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-thread-sub");
    const root = await post(channel.id, "루트");
    await post(channel.id, "답", root.id);
    await post(channel.id, "루트2");
    const fresh = await socket.emitWithAck("channel.subscribe", { channelId: channel.id });
    if (!fresh.ok) throw new Error(fresh.error.code);
    expect(fresh.data).toMatchObject({ messages: [], hasMore: false, latestSeq: 3 });
    // 끊긴 사이 답글이 왔다
    await post(channel.id, "끊긴 사이 답", root.id);
    const resync = await socket.emitWithAck("channel.subscribe", { channelId: channel.id, lastSeq: 1 });
    if (!resync.ok) throw new Error(resync.error.code);
    expect(resync.data.messages.map((m) => m.seq)).toEqual([2, 3, 4]);
    expect(resync.data.messages.map((m) => m.threadRootId)).toEqual([root.id, undefined, root.id]);
  });

  it("channel.subscribe lastSeq — 끊긴 사이 옛 루트에 붙은 답글이면 threadRoots 에 그 루트와 새 요약(Review Focus 3)", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-thread-roots");
    const root = await post(channel.id, "루트");
    await post(channel.id, "답", root.id);
    const first = await socket.emitWithAck("channel.subscribe", { channelId: channel.id });
    if (!first.ok) throw new Error(first.error.code);
    expect(first.data).not.toHaveProperty("threadRoots");
    // 끊긴 사이 같은 옛 루트에 답글 — 그때 발행된 루트 message.updated 는 이 소켓이 못 받았다
    await post(channel.id, "끊긴 사이 답", root.id);
    const resync = await socket.emitWithAck("channel.subscribe", { channelId: channel.id, lastSeq: 2 });
    if (!resync.ok) throw new Error(resync.error.code);
    expect(resync.data.messages.map((m) => m.seq)).toEqual([3]);
    expect(resync.data.threadRoots?.map((m) => m.id)).toEqual([root.id]);
    expect(resync.data.threadRoots?.[0]?.threadSummary).toMatchObject({ count: 2, agentIds: [] });
  });

  it("channel.subscribe lastSeq — 루트가 이미 messages 에 있으면 threadRoots 에 겹치지 않는다, 답글이 없으면 빈 배열", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-thread-roots-dup");
    const old = await post(channel.id, "옛 루트");
    await post(channel.id, "옛 답", old.id);
    const fresh = await post(channel.id, "새 루트");
    await post(channel.id, "새 답", fresh.id);
    await post(channel.id, "옛 루트에 또 답", old.id);
    const resync = await socket.emitWithAck("channel.subscribe", { channelId: channel.id, lastSeq: 2 });
    if (!resync.ok) throw new Error(resync.error.code);
    expect(resync.data.messages.map((m) => m.seq)).toEqual([3, 4, 5]);
    expect(resync.data.messages[0]?.threadSummary?.count).toBe(1);
    expect(resync.data.threadRoots?.map((m) => m.id)).toEqual([old.id]);
    expect(resync.data.threadRoots?.[0]?.threadSummary?.count).toBe(2);
    const quiet = await socket.emitWithAck("channel.subscribe", { channelId: channel.id, lastSeq: 5 });
    if (!quiet.ok) throw new Error(quiet.error.code);
    expect(quiet.data.threadRoots).toEqual([]);
  });

  it("GET /conversations/:id/messages?around= — 루트만, 답글 seq 면 그 루트가 가운데", async () => {
    const channel = await newChannel("rest-around");
    const conversationId = await channelConversation(app.db, channel.id);
    const r1 = await post(channel.id, "r1");
    for (let i = 0; i < 3; i++) await post(channel.id, `r${i + 2}`);
    const reply = await post(channel.id, "답", r1.id);
    const res = await get(`/conversations/${conversationId}/messages?around=${reply.seq}&limit=3`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { messages: Message[]; hasMore: boolean; hasMoreAfter: boolean };
    expect(body.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(body).toMatchObject({ hasMore: false, hasMoreAfter: true });
    expect(body.messages[0]?.threadSummary?.count).toBe(1);
    const both = await get(`/conversations/${conversationId}/messages?around=2&beforeSeq=3`);
    expect(both.statusCode).toBe(400);
    expect(both.json()).toMatchObject({ code: "VALIDATION" });
  });

  it("GET /conversations/:id/messages — 채널에도 보낸 답글은 싣고 보통 답글은 싣지 않는다", async () => {
    const channel = await newChannel("rest-also");
    const conversationId = await channelConversation(app.db, channel.id);
    const root = await post(channel.id, "루트");
    await post(channel.id, "보통 답", root.id);
    const also = await createUserMessage(app.db, app.bus, {
      conversationId,
      authorId: app.ownerUserId,
      bodyMd: "채널에도",
      clientMsgId: `seed-${++n}`,
      threadRootId: root.id,
      alsoInChannel: true,
    });
    const res = await get(`/conversations/${conversationId}/messages`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { messages: Message[] };
    expect(body.messages.map((m) => m.id)).toEqual([root.id, also.id]);
    expect(body.messages[1]).toMatchObject({ alsoInChannel: true, threadRootId: root.id });
  });

  it("GET /conversations/:id/threads/:rootId/messages — 루트 + 답글 오래된 순, before/after/around", async () => {
    const channel = await newChannel("rest-thread");
    const base = `/conversations/${await channelConversation(app.db, channel.id)}/threads`;
    const root = await post(channel.id, "루트");
    await post(channel.id, "다른 루트");
    const a = await post(channel.id, "a", root.id);
    const b = await post(channel.id, "b", root.id);
    const res = await get(`${base}/${root.id}/messages`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { root: Message; messages: Message[]; hasMore: boolean };
    expect(body.messages.map((m) => m.id)).toEqual([root.id, a.id, b.id]);
    expect(body.root).toMatchObject({ id: root.id, threadSummary: { count: 2 } });
    expect(body.hasMore).toBe(false);
    const older = await get(`${base}/${root.id}/messages?beforeSeq=${b.seq}&limit=1`);
    expect(older.json()).toMatchObject({ messages: [{ id: a.id }], hasMore: true, root: { id: root.id } });
    const newer = await get(`${base}/${root.id}/messages?afterSeq=${root.seq}`);
    expect((newer.json() as { messages: Message[] }).messages.map((m) => m.id)).toEqual([a.id, b.id]);
    const around = await get(`${base}/${root.id}/messages?around=${a.seq}&limit=2`);
    // a 이하 1개, 초과 1개
    expect((around.json() as { messages: Message[] }).messages.map((m) => m.id)).toEqual([a.id, b.id]);
  });

  it("스레드 REST 권한 — 다른 워크스페이스 세션·루트가 아닌 id·다른 채널 루트·없는 id 는 404, 걷은 채널 경로 목록도 404(판정 PS5)", async () => {
    const channel = await newChannel("rest-thread-auth");
    const other = await newChannel("rest-thread-auth-2");
    const root = await post(channel.id, "루트");
    const reply = await post(channel.id, "답", root.id);
    const elsewhere = await post(other.id, "다른 채널 루트");
    const stranger = await seedWorkspace(app.db, { userHandle: "thread-stranger" });
    const foreignChannel = await createChannel(inOrg(app.db, stranger.workspaceId), {
      workspaceId: stranger.workspaceId,
      createdBy: stranger.userId,
      name: "foreign",
    });
    const foreignRoot = await createUserMessage(inOrg(app.db, stranger.workspaceId), app.bus, {
      conversationId: await channelConversation(inOrg(app.db, stranger.workspaceId), foreignChannel.id),
      authorId: stranger.userId,
      bodyMd: "남의 워크스페이스",
      clientMsgId: "foreign-1",
    });
    const mine = `/conversations/${await channelConversation(app.db, channel.id)}`;
    const foreign = `/conversations/${foreignRoot.conversationId}`;
    for (const url of [
      `${foreign}/threads/${foreignRoot.id}/messages`,
      `${foreign}/messages?around=1`,
      `${mine}/threads/${reply.id}/messages`,
      `${mine}/threads/${elsewhere.id}/messages`,
      `${mine}/threads/${uuid()}/messages`,
      `/conversations/${uuid()}/messages`,
    ]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json()).toMatchObject({ code: "NOT_FOUND" });
    }
    // 채널 경로 목록 — 걷었다(라우트가 없어 Fastify 기본 404)
    for (const url of [
      `/channels/${channel.id}/messages`,
      `/channels/${channel.id}/threads/${root.id}/messages`,
    ])
      expect((await get(url)).statusCode, url).toBe(404);
  });

  it("요약 없이 발행된 루트 message.updated(카드 상호작용 등)도 팬아웃이 요약을 붙인다 — 칩이 사라지지 않게", async () => {
    const socket = await connect();
    const channel = await newChannel("wire-thread-hydrate");
    const root = await post(channel.id, "루트");
    await post(channel.id, "답", root.id);
    await socket.emitWithAck("channel.subscribe", { channelId: channel.id });
    const updated = waitFor(socket, "message.updated", (p) => p.message.id === root.id);
    const bare = await getMessage(app.db, root.id);
    expect(bare?.threadSummary).toBeUndefined();
    await app.db.section(async () => app.bus.emit("message.updated", { message: bare as Message }));
    expect((await updated).message.threadSummary).toMatchObject({ count: 1 });
  });

  it("구독하지 않은 소켓은 스레드 이벤트를 받지 않는다", async () => {
    const a = await connect();
    const b = await connect();
    const channel = await newChannel("wire-thread-silent");
    const root = await post(channel.id, "루트");
    await a.emitWithAck("channel.subscribe", { channelId: channel.id });
    const seen = recordEvents(b, ["message.created", "message.updated"]);
    await a.emitWithAck("message.send", {
      channelId: channel.id,
      ...(await sendTarget(app.db, channel.id, root.id)),
      clientMsgId: "silent-1",
      bodyMd: "답",
      threadRootId: root.id,
    });
    await b.emitWithAck("channel.unsubscribe", { channelId: uuid() });
    expect(seen).toHaveLength(0);
  });
});

// direct(사람 간 DM) 의 글 — 스레드는 채널처럼 열리고(사람 간 DM 스펙 결정 10), 멘션은 일반 채널에서만 토큰이 된다(기본이 닫힘)
describe("direct 의 글", () => {
  async function directSetup() {
    const db = await newTestDb();
    const bus = new ServerBus();
    const { workspaceId, userId: mia } = await seedWorkspace(db, { userHandle: "mia" });
    const person = async (handle: string) => {
      const id = uuid();
      await db.insert(users).values({
        id,
        workspaceId,
        handle,
        displayName: handle,
        authProvider: "local",
        createdAt: new Date(),
      });
      await db.insert(memberships).values({ id: uuid(), workspaceId, userId: id, role: "member" });
      return id;
    };
    const jun = await person("jun");
    const outsider = await person("kai");
    const direct = await createDirectChannelForTest(db, { workspaceId, createdBy: mia, userIds: [jun] });
    return { db, bus, mia, jun, outsider, direct, conversationId: await channelConversation(db, direct.id) };
  }

  it("스레드 답글을 받는다", async () => {
    const { db, bus, mia, jun, conversationId } = await directSetup();
    const root = await createUserMessage(db, bus, {
      conversationId,
      authorId: mia,
      bodyMd: "루트",
      clientMsgId: "r",
    });
    const reply = await createUserMessage(db, bus, {
      conversationId,
      authorId: jun,
      bodyMd: "답글",
      clientMsgId: "a",
      threadRootId: root.id,
    });
    expect(reply.threadRootId).toBe(root.id);
  });

  it("참여자가 아닌 사람의 멘션 토큰은 멘션이 되지 않고 그 사람을 멤버로 들이지 않는다", async () => {
    const { db, bus, mia, outsider, direct, conversationId } = await directSetup();
    const members = async () =>
      (
        await db
          .select({ id: channelMembers.memberId })
          .from(channelMembers)
          .where(eq(channelMembers.channelId, direct.id))
      )
        .map((r) => r.id)
        .sort();
    const before = await members();
    const message = await createUserMessage(db, bus, {
      conversationId,
      authorId: mia,
      bodyMd: `<@u:${outsider}> @kai 보세요`,
      clientMsgId: "m",
    });
    expect(message.mentions.users).toEqual([]);
    expect(message.bodyMd).not.toContain(`<@u:${outsider}>`);
    expect(await members()).toEqual(before);
  });
});
