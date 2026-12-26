import type { Conversation, Message, RelayPolicy } from "@dodok/shared";
import { eq } from "drizzle-orm";
import pino from "pino";
import { v7 as uuid } from "uuid";
import { beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import type { Db } from "../src/db/client";
import { channels, conversations, opsEvents, runs, users } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { createChannel } from "../src/modules/channels/service";
import { createUserMessage } from "../src/modules/messages/service";
import { CLOSING_NOTICE, createRunGate, type RunGate } from "../src/modules/ops/budget";
import { createOpsService } from "../src/modules/ops/service";
import { patchOpsSettings } from "../src/modules/ops/settings";
import type { Orchestrator } from "../src/modules/runs/orchestrator";
import { countRunsTodayInWorkspace, insertRun } from "../src/modules/runs/store";
import { getConversation } from "../src/modules/conversations/store";
import { finalizeClose, insertSubsession, reserveClose } from "../src/modules/subsessions/store";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb } from "./helpers/db";
import {
  channelConversation,
  createDirectChannelForTest,
  seedConversation,
  seedWorkspace,
} from "./helpers/seed";

// 「하루」는 서버 현지 자정이다 — 현지 시각 생성자로 TZ 와 무관하게 경계를 만든다
const ROOT = uuid();
const DAY = (h: number, m = 0, s = 0) => new Date(2026, 8, 25, h, m, s);
const NEXT_DAY = (h: number, m = 0, s = 0) => new Date(2026, 8, 26, h, m, s);

let db: Db;
let workspaceId: string;
let userId: string;
let agentId: string;
let clock: Date;
let created: Message[];
let gate: RunGate;
let bus: ServerBus;

beforeEach(async () => {
  db = await newTestDb();
  ({ workspaceId, userId } = await seedWorkspace(db));
  agentId = (await createAgent(db, { workspaceId, providerAgentId: "dev", handle: "dev", name: "Dev" })).id;
  clock = DAY(12);
  bus = new ServerBus();
  created = [];
  bus.on("message.created", (p) => void created.push(p.message));
  const logger = pino({ level: "silent" });
  const ops = await createOpsService({ db, bus, logger, workspaceId, now: () => clock });
  // 오케스트레이터 대역 — 관문의 now 로 런 행만 남긴다
  const enqueue: Orchestrator["enqueueRun"] = async (plan) =>
    insertRun(db, { ...plan, sessionKey: `k:${plan.agentId}`, createdAt: clock });
  gate = createRunGate({ db, bus, ops, workspaceId, enqueue, now: () => clock });
});

/** 같은 워크스페이스의 사람 하나 더 — direct 의 상대 */
async function seedWorkspaceUser(): Promise<string> {
  const id = uuid();
  await db.insert(users).values({
    id,
    workspaceId,
    handle: `p${Math.random()}`,
    displayName: "p",
    authProvider: "local",
    createdAt: clock,
  });
  return id;
}

async function channel(relayPolicy?: z.input<typeof RelayPolicy>) {
  return createChannel(db, { workspaceId, createdBy: userId, name: `c${Math.random()}`, relayPolicy });
}

/** 관문을 거치지 않고 오늘 런 n 개를 깐다 */
async function fill(channelId: string, n: number, at = clock) {
  const conversationId = await channelConversation(db, channelId);
  // 구역 하나로 — 하나씩 저장하면 천 개에 몇 초가 걸린다
  await db.section(async () => {
    for (let i = 0; i < n; i++)
      await insertRun(db, {
        channelId,
        conversationId,
        agentId,
        triggerKind: "mention",
        rootMessageId: ROOT,
        relayDepth: 0,
        sessionKey: "k",
        createdAt: at,
      });
  });
}

const plan = async (channelId: string) => ({
  agentId,
  channelId,
  conversationId: await channelConversation(db, channelId),
  triggerKind: "mention" as const,
  rootMessageId: ROOT,
  relayDepth: 0,
});
const limitMessages = () => created.filter((m) => m.systemMeta?.kind === "run_limit");
const events = async () => db.select().from(opsEvents).where(eq(opsEvents.kind, "run_limit"));

describe("countRunsTodayInWorkspace", () => {
  it("현지 자정 이후 모든 채널의 런을 센다", async () => {
    const a = await channel();
    const b = await channel();
    await fill(a.id, 2);
    await fill(b.id, 3);
    await fill(a.id, 4, DAY(0, 0, 0));
    await fill(b.id, 5, new Date(DAY(0).getTime() - 1));
    expect(await countRunsTodayInWorkspace(db, workspaceId, clock)).toBe(9);
  });
});

describe("RunGate", () => {
  it("키 없는 설정이면 300 — 오늘 299개면 통과, 300개면 막힌다", async () => {
    const c = await channel();
    await fill(c.id, 299);
    expect(await gate.check(await channelConversation(db, c.id))).toBeNull();
    const run = await gate.enqueue(await plan(c.id), {});
    expect(run).not.toBeNull();
    expect(await gate.check(await channelConversation(db, c.id))).toEqual({ scope: "workspace", limit: 300 });
    expect(await gate.enqueue(await plan(c.id), {})).toBeNull();
    expect(await db.select().from(runs)).toHaveLength(300);
  });

  it("워크스페이스 설정이 null 이면 1000개여도 통과", async () => {
    await patchOpsSettings(db, workspaceId, { dailyRunLimit: null });
    const c = await channel();
    await fill(c.id, 1000);
    expect(await gate.check(await channelConversation(db, c.id))).toBeNull();
    expect(limitMessages()).toEqual([]);
  });

  it("워크스페이스·채널 둘 다 넘으면 workspace 로 막는다", async () => {
    await patchOpsSettings(db, workspaceId, { dailyRunLimit: 3 });
    const c = await channel({ dailyRunLimit: 2 });
    await fill(c.id, 3);
    expect(await gate.check(await channelConversation(db, c.id))).toEqual({ scope: "workspace", limit: 3 });
  });

  it("같은 날 두 번 막히면 시스템 메시지는 scope 마다 1개, 사건은 1줄 count 2", async () => {
    await patchOpsSettings(db, workspaceId, { dailyRunLimit: 3 });
    const c = await channel({ dailyRunLimit: 2 });
    await fill(c.id, 2);
    expect(await gate.check(await channelConversation(db, c.id))).toEqual({ scope: "channel", limit: 2 });
    clock = DAY(13);
    expect(await gate.check(await channelConversation(db, c.id))).toEqual({ scope: "channel", limit: 2 });
    await fill(c.id, 1);
    expect(await gate.check(await channelConversation(db, c.id))).toEqual({ scope: "workspace", limit: 3 });
    expect(await gate.check(await channelConversation(db, c.id))).toEqual({ scope: "workspace", limit: 3 });

    expect(limitMessages().map((m) => [m.channelId, m.bodyMd, m.systemMeta?.limit])).toEqual([
      [
        c.id,
        "이 채널의 오늘 실행 한도(2)에 도달했습니다. 내일 0시부터 다시 실행할 수 있습니다",
        { scope: "channel", limit: 2 },
      ],
      [
        c.id,
        "오늘 실행 한도(3)에 도달했습니다. 내일 0시부터 다시 실행할 수 있습니다",
        { scope: "workspace", limit: 3 },
      ],
    ]);
    const rows = await events();
    expect(rows.map((r) => [r.key, r.count, r.severity, r.detail])).toEqual(
      expect.arrayContaining([
        [`channel:${c.id}`, 2, "warn", { limit: 2 }],
        ["workspace", 2, "warn", { limit: 3 }],
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it("23:59:59 에 막히면 다음 날 00:00:00 에 통과하고, 그날 첫 막힘에 메시지가 다시 생긴다", async () => {
    await patchOpsSettings(db, workspaceId, { dailyRunLimit: 1 });
    const c = await channel();
    clock = DAY(23, 59, 59);
    await fill(c.id, 1);
    expect(await gate.check(await channelConversation(db, c.id))).toEqual({ scope: "workspace", limit: 1 });
    expect(limitMessages()).toHaveLength(1);

    clock = NEXT_DAY(0, 0, 0);
    expect(await gate.check(await channelConversation(db, c.id))).toBeNull();
    expect(await gate.enqueue(await plan(c.id), {})).not.toBeNull();
    expect(await gate.check(await channelConversation(db, c.id))).toEqual({ scope: "workspace", limit: 1 });
    expect(limitMessages()).toHaveLength(2);
    expect(limitMessages()[1]?.createdAt).toBe(NEXT_DAY(0, 0, 0).toISOString());
  });

  it("채널 한도는 그 채널만 막는다 — 한도가 없는 채널 B 는 통과", async () => {
    const a = await channel({ dailyRunLimit: 1 });
    const b = await channel();
    await fill(a.id, 1);
    await fill(b.id, 5);
    expect(await gate.check(await channelConversation(db, a.id))).toEqual({ scope: "channel", limit: 1 });
    expect(await gate.check(await channelConversation(db, b.id))).toBeNull();
    expect(limitMessages().map((m) => m.channelId)).toEqual([a.id]);
  });

  it("채널 한도는 일반 채널에만 — relay_policy 에 한도가 남은 direct 라도 채널 한도로 막히지 않는다", async () => {
    const peer = await seedWorkspaceUser();
    const direct = await createDirectChannelForTest(db, { workspaceId, createdBy: userId, userIds: [peer] });
    // direct 는 한도를 바꿀 길이 없다(채널 관리 VALIDATION) — 행을 직접 고쳐 일반 채널 갈래로 새지 않는지 본다
    await db
      .update(channels)
      .set({ relayPolicy: { maxRelayTurns: 4, allowPairs: "all", dailyRunLimit: 1 } })
      .where(eq(channels.id, direct.id));
    await fill(direct.id, 3);
    expect(await gate.check(await channelConversation(db, direct.id))).toBeNull();
  });

  it("채널마다 오늘 메시지를 따로 남긴다(워크스페이스 한도)", async () => {
    await patchOpsSettings(db, workspaceId, { dailyRunLimit: 1 });
    const a = await channel();
    const b = await channel();
    await fill(a.id, 1);
    await gate.check(await channelConversation(db, a.id));
    await gate.check(await channelConversation(db, b.id));
    await gate.check(await channelConversation(db, a.id));
    expect(limitMessages().map((m) => m.channelId)).toEqual([a.id, b.id]);
  });

  it("같은 채널의 두 세션 — 세션 A 에서 막힌 뒤 세션 B 에서 막히면 알림이 A·B 에 하나씩, 같은 세션에서 다시 막히면 더 없다", async () => {
    const c = await channel({ dailyRunLimit: 1 });
    const a = await seedConversation(db, c.id, { title: "A" });
    const b = await seedConversation(db, c.id, { title: "B" });
    await fill(c.id, 1);
    expect(await gate.check(a)).toEqual({ scope: "channel", limit: 1 });
    clock = DAY(13);
    expect(await gate.check(b)).toEqual({ scope: "channel", limit: 1 });
    expect(await gate.check(a)).toEqual({ scope: "channel", limit: 1 });
    expect(await gate.check(b)).toEqual({ scope: "channel", limit: 1 });
    expect(limitMessages().map((m) => [m.channelId, m.conversationId])).toEqual([
      [c.id, a],
      [c.id, b],
    ]);
    // 사건은 채널 단위 한 줄 그대로
    expect((await events()).map((r) => [r.key, r.count])).toEqual([[`channel:${c.id}`, 4]]);
  });

  it("하루 한 번은 (세션, 스레드) 단위 — 스레드에 먼저 남아도 최상위에 한 번 더, 같은 스레드에는 두 번 남지 않는다", async () => {
    const c = await channel({ dailyRunLimit: 1 });
    const conversationId = await channelConversation(db, c.id);
    const root = await createUserMessage(db, new ServerBus(), {
      conversationId,
      authorId: userId,
      bodyMd: "루트",
      clientMsgId: uuid(),
    });
    await fill(c.id, 1);
    expect(await gate.check(conversationId, root.id)).toEqual({ scope: "channel", limit: 1 });
    expect(await gate.check(conversationId, root.id)).toEqual({ scope: "channel", limit: 1 });
    expect(await gate.check(conversationId)).toEqual({ scope: "channel", limit: 1 });
    expect(await gate.check(conversationId)).toEqual({ scope: "channel", limit: 1 });
    expect(limitMessages().map((m) => m.threadRootId ?? null)).toEqual([root.id, null]);
  });

  it("announce: false 면 판정·사건만 — 알림을 남기지 않고 하루 한 번도 쓰지 않아 다음 평소 판정이 알림을 남긴다", async () => {
    const c = await channel({ dailyRunLimit: 1 });
    const conversationId = await channelConversation(db, c.id);
    const root = await createUserMessage(db, new ServerBus(), {
      conversationId,
      authorId: userId,
      bodyMd: "루트",
      clientMsgId: uuid(),
    });
    await fill(c.id, 1);
    expect(await gate.check(conversationId, root.id, { announce: false })).toEqual({
      scope: "channel",
      limit: 1,
    });
    expect(limitMessages()).toEqual([]);
    expect((await events()).map((r) => [r.key, r.count])).toEqual([[`channel:${c.id}`, 1]]);
    expect(await gate.check(conversationId, root.id)).toEqual({ scope: "channel", limit: 1 });
    expect(limitMessages().map((m) => m.threadRootId ?? null)).toEqual([root.id]);
  });

  it("없는 대화 id 면 NOT_FOUND — 한도 안으로 통과시키지 않는다", async () => {
    await expect(async () => gate.check(uuid())).rejects.toThrow(
      expect.objectContaining({ body: expect.objectContaining({ code: "NOT_FOUND" }) }),
    );
  });
});

describe("RunGate — 닫기 예약 중인 서브세션(서브세션 스펙 「닫기와 결과」)", () => {
  it("새 런을 세우지 않고 트리거 글마다 한 번 알린다 — 다른 대화는 그대로", async () => {
    const c = await channel();
    const parent = await channelConversation(db, c.id);
    const sub = await insertSubsession(db, {
      id: uuid(),
      channelId: c.id,
      parentConversationId: parent,
      originMessageId: uuid(),
      depth: 1,
      brief: "봐 줘",
      title: "검토",
      createdBy: { type: "user", id: userId },
      agents: [{ agentId, role: "delegatee" }],
      createdAt: clock,
    });
    const inSub = { ...(await plan(c.id)), conversationId: sub.id };
    expect(await gate.enqueue(inSub, {})).not.toBeNull();
    await reserveClose(db, sub.id, { runId: uuid(), resultText: "끝" });
    const message = await createUserMessage(db, new ServerBus(), {
      conversationId: sub.id,
      authorId: userId,
      bodyMd: "하나 더",
      clientMsgId: "closing-1",
    });
    expect(await gate.enqueue(inSub, { message })).toBeNull();
    expect(await gate.enqueue({ ...inSub, agentId }, { message })).toBeNull();
    const notices = created.filter((m) => m.bodyMd === CLOSING_NOTICE);
    expect(notices.map((m) => m.conversationId)).toEqual([sub.id]);
    // 본 세션은 막지 않는다
    expect(await gate.enqueue({ ...(await plan(c.id)), conversationId: parent }, {})).not.toBeNull();
  });

  it("닫히면 그 서브세션의 「한 번 알림」 표를 비운다 — 다시 열어 다시 예약하면 같은 트리거에도 다시 알린다", async () => {
    const c = await channel();
    const parent = await channelConversation(db, c.id);
    const sub = await insertSubsession(db, {
      id: uuid(),
      channelId: c.id,
      parentConversationId: parent,
      originMessageId: uuid(),
      depth: 1,
      brief: "봐 줘",
      title: "검토",
      createdBy: { type: "user", id: userId },
      agents: [{ agentId, role: "delegatee" }],
      createdAt: clock,
    });
    const inSub = { ...(await plan(c.id)), conversationId: sub.id };
    const message = await createUserMessage(db, new ServerBus(), {
      conversationId: sub.id,
      authorId: userId,
      bodyMd: "하나 더",
      clientMsgId: "closing-2",
    });
    const notices = () => created.filter((m) => m.bodyMd === CLOSING_NOTICE).length;
    await reserveClose(db, sub.id, { runId: uuid(), resultText: "끝" });
    await gate.enqueue(inSub, { message });
    await gate.enqueue(inSub, { message });
    expect(notices()).toBe(1);
    // 닫혔다 — 닫는 쪽이 conversation.updated 를 낸다
    await finalizeClose(db, sub.id, {});
    await bus.emit("conversation.updated", {
      conversation: (await getConversation(db, sub.id)) as Conversation,
    });
    await db.update(conversations).set({ closedAt: null }).where(eq(conversations.id, sub.id));
    await reserveClose(db, sub.id, { runId: uuid(), resultText: "다시" });
    await gate.enqueue(inSub, { message });
    expect(notices()).toBe(2);
  });
});
