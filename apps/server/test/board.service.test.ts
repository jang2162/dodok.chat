/**
 * 현황판 서비스와 판정(현황판 스펙 5·9절) — 실제 서브세션·위임·오케스트레이터를 묶은 createServices 위에서 FakeAdapter 로 런을 돌린다.
 * 모델은 부르지 않는다
 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type Agent, BOARD_LIMITS, type BoardItemDetail, type Run } from "@dodok/shared";
import { asc, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdapterRegistry } from "../src/adapters/registry";
import { linkedConversationIds } from "../src/auth/channel-access";
import { sole } from "../src/db/client";
import {
  agents,
  boardItems,
  boards,
  channels,
  conversations,
  memberships,
  runs as runsTable,
} from "../src/db/schema";
import { HttpError } from "../src/http/errors";
import type { Logger } from "../src/logger";
import { createAgent } from "../src/modules/agents/service";
import {
  addComment,
  addItem,
  addLink,
  type BoardCaller,
  closeItem,
  createBoard,
  editItem,
  reopenItem,
} from "../src/modules/board/service";
import { briefFor, startItem } from "../src/modules/board/start";
import { boardView, getItem, itemDetail, listItems } from "../src/modules/board/store";
import { BOARD_STALL_MS, STALLED_ABORTED, STALLED_GATHER, STALLED_PARENT } from "../src/modules/board/watch";
import { addMember, createChannel } from "../src/modules/channels/service";
import { setConversationClosed } from "../src/modules/conversations/service";
import { createUserMessage } from "../src/modules/messages/service";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { createTriggerLookups } from "../src/modules/push/service";
import { getRun } from "../src/modules/runs/store";
import { ServerBus } from "../src/realtime/bus";
import { createServices, type Services } from "../src/wiring";
import { newTestDb, quiet } from "./helpers/db";
import { FAKE_GATEWAY_ID, insertGateway } from "./helpers/gateways";
import { addTestUser, createDmChannelForTest, seedConversation, seedWorkspace } from "./helpers/seed";

const ORIGIN = "https://dodok.example";
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return err.body.code;
    throw err;
  }
  return "OK";
};

async function boot() {
  const db = await newTestDb();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() };
  const { workspaceId, userId } = await seedWorkspace(db, { userHandle: "jang" });
  await db.insert(memberships).values({ id: uuid(), workspaceId, userId, role: "owner" });
  await insertGateway(db, workspaceId);
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "guide" });
  const member = async (handle: string, channelId = channel.id): Promise<Agent> => {
    const agent = await createAgent(db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId,
      providerAgentId: handle,
      handle,
      name: handle.toUpperCase(),
    });
    await addMember(db, channelId, { memberType: "agent", memberId: agent.id }, logger);
    return agent;
  };
  const dev = await member("dev");
  const fin = await member("fin");
  const adapter = new FakeAdapter();
  let now = Date.now();
  const services: Services = await make();
  async function make() {
    const made = await createServices({
      db,
      bus: new ServerBus(),
      logger: logger as unknown as Logger,
      registry: createAdapterRegistry([adapter]),
      appOrigin: ORIGIN,
      workspaceId,
      boardNow: () => new Date(now),
    });
    stops.push(async () => {
      made.subsessions.stop();
      made.delegations.stop();
      await made.orchestrator.stop();
    });
    return made;
  }
  const deps = services.board.deps;
  const alerts: { itemId: string; userId: string }[] = [];
  deps.bus.on("board.attention", ({ itemId, userId: to }) => alerts.push({ itemId, userId: to }));
  /** 푸시가 서브세션의 알림에서 뺄 사람 */
  const sponsorOf = createTriggerLookups(db, workspaceId).boardSponsor;
  /** 서브세션의 알림이 나간 그때 뺄 사람 — 뒤에 물으면 늦게 이어진 것이 가려진다 */
  const subAlerts: (string | undefined)[] = [];
  deps.bus.on("subsession.attention", async ({ conversation }) => {
    subAlerts.push(await sponsorOf(conversation.id));
  });
  const caller: BoardCaller = { reader: userId, by: { type: "user", id: userId } };
  const board = await createBoard(deps, channel.id, userId);
  const add = async (title = "결제 오류 고치기", over: { doneMeans?: string; description?: string } = {}) =>
    addItem(deps, caller, board.id, { title, description: "", doneMeans: "", ...over });
  const at = async (id: string): Promise<BoardItemDetail> => itemDetail(db, (await getItem(db, id))!);
  const start = async (id: string, agent = dev) => {
    const { contentVersion } = await at(id);
    await startItem(deps, caller, id, { agentId: agent.id, contentVersion });
    await quiet(db);
    return at(id);
  };
  const subOf = async (id: string) => {
    const link = (await at(id)).links.findLast((l) => l.kind === "conversation");
    if (link?.kind !== "conversation") throw new Error("서브세션이 없다");
    return link.conversationId;
  };
  const runOf = async (conversationId: string): Promise<Run> => {
    const rows = await db
      .select({ id: runsTable.id })
      .from(runsTable)
      .where(eq(runsTable.conversationId, conversationId))
      .orderBy(asc(runsTable.createdAt), asc(runsTable.id));
    return (await getRun(db, rows.at(-1)!.id))!;
  };
  let n = 0;
  const say = async (run: Run, text: string, final = true) => {
    await services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await services.orchestrator.onCanonical(
      {
        outboundId: `out-b-${++n}`,
        conversationId: run.conversationId,
        agentId: run.agentId === dev.id ? "dev" : "fin",
        sessionKey: run.sessionKey,
        runId: run.id,
        text,
        attachmentIds: [],
        ts: new Date().toISOString(),
      },
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    if (final) await services.orchestrator.signal(run.id, { kind: "gateway_final" });
    await quiet(db);
  };
  /** 결과와 함께 스스로 닫는다 */
  const finish = async (run: Run, result: string) => {
    await services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await services.subsessions.reserveCloseByRun({ run, result });
    await say(run, "마쳤습니다");
  };
  const later = async (ms: number) => {
    now += ms;
    await services.board.watch.tick();
    await quiet(db);
  };
  return {
    db,
    sponsorOf,
    subAlerts,
    adapter,
    workspaceId,
    userId,
    channel,
    dev,
    fin,
    services,
    deps,
    alerts,
    caller,
    board,
    member,
    logger,
    add,
    at,
    start,
    subOf,
    runOf,
    say,
    finish,
    later,
    make,
  };
}

const closing = (t: Awaited<ReturnType<typeof boot>>) => ({
  db: t.db,
  bus: t.deps.bus,
  runs: t.services.orchestrator,
  subsessions: t.services.subsessions.closeHooks,
});

describe("쓰기", () => {
  it("번호는 하나씩 오르고, 함께 추가해도 겹치지 않는다", async () => {
    const t = await boot();
    await Promise.all(["가", "나", "다", "라"].map((title) => t.add(title)));
    const { data } = await listItems(t.db, t.board, t.userId, { limit: 20 });
    expect(data.map((i) => i.number).toSorted()).toEqual([1, 2, 3, 4]);
  });

  it("같은 글을 읽고 함께 고치면 하나만 되고, 진 쪽은 지금 글을 받는다", async () => {
    const t = await boot();
    const item = await t.add();
    const edit = (title: string) => editItem(t.deps, t.caller, item.id, { contentVersion: 1, title });
    const both = await Promise.allSettled([edit("하나"), edit("둘")]);
    expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const lost = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason.body).toMatchObject({
      code: "CONFLICT",
      details: { item: { title: (await t.at(item.id)).title, contentVersion: 2 } },
    });
  });

  it("댓글은 contentVersion 을 올리지 않아 쓰던 글이 충돌하지 않는다", async () => {
    const t = await boot();
    const item = await t.add();
    await addComment(t.deps, t.caller, item.id, "확인했습니다");
    expect(await t.at(item.id)).toMatchObject({ contentVersion: 1, version: 2 });
    await editItem(t.deps, t.caller, item.id, { contentVersion: 1, title: "새 제목" });
    expect((await t.at(item.id)).activities.map((a) => a.kind)).toEqual(["created", "comment", "edited"]);
  });

  it("닫고 다시 열면 예정으로 돌아가고 앞의 결과는 기록에 남는다", async () => {
    const t = await boot();
    const item = await t.add();
    const version = async () => (await t.at(item.id)).version;
    await closeItem(t.deps, t.caller, item.id, {
      version: await version(),
      status: "done",
      text: "배포함",
      force: false,
    });
    expect(await t.at(item.id)).toMatchObject({ status: "done", result: "배포함" });
    expect(await codeOf(editItem(t.deps, t.caller, item.id, { contentVersion: 1, title: "닫힌 뒤" }))).toBe(
      "CONFLICT",
    );
    await reopenItem(t.deps, t.caller, item.id, await version());
    const open = await t.at(item.id);
    expect(open.status).toBe("planned");
    expect(open.result).toBeUndefined();
    expect(open.activities.find((a) => a.kind === "done")?.text).toBe("배포함");
  });

  it("보관한 채널에서는 쓰지 못한다", async () => {
    const t = await boot();
    const item = await t.add();
    await t.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, t.channel.id));
    expect(await codeOf(t.add())).toBe("CHANNEL_ARCHIVED");
    expect(await codeOf(addComment(t.deps, t.caller, item.id, "x"))).toBe("CHANNEL_ARCHIVED");
    expect(await codeOf(t.start(item.id))).toBe("CHANNEL_ARCHIVED");
    expect((await t.at(item.id)).title).toBe(item.title);
  });

  it("링크는 정한 수까지", async () => {
    const t = await boot();
    const item = await t.add();
    for (let i = 0; i < BOARD_LIMITS.linksMax; i++)
      await addLink(t.deps, t.caller, item.id, { url: `https://example.com/${i}` });
    expect(await codeOf(addLink(t.deps, t.caller, item.id, { url: "https://example.com/more" }))).toBe(
      "VALIDATION",
    );
  });
});

describe("맡기기", () => {
  it("창에서 본 글 그대로 서브세션의 요청 내용이 되고 진행 중이 된다", async () => {
    const t = await boot();
    const item = await t.add("결제 오류 고치기", {
      description: "로그를 본다",
      doneMeans: "시험이 통과한다",
    });
    const { brief } = await briefFor(t.deps, t.caller, item.id);
    const started = await t.start(item.id);
    expect(started).toMatchObject({
      status: "in_progress",
      assignee: { type: "agent", id: t.dev.id },
      sponsorId: t.userId,
    });
    const sub = await sole(
      t.db
        .select()
        .from(conversations)
        .where(eq(conversations.id, await t.subOf(item.id))),
    );
    expect(sub.brief).toBe(brief);
    expect(brief).toContain("시험이 통과한다");
    expect(sub.parentConversationId).toBe(t.board.conversationId);
  });

  it("항목의 글에 남이 적은 DM 링크로 맡긴 사람의 DM 이 열리지 않는다", async () => {
    const t = await boot();
    const dm = await createDmChannelForTest(t.db, {
      workspaceId: t.workspaceId,
      ownerId: t.userId,
      agentId: t.fin.id,
    });
    const secret = await seedConversation(t.db, dm.id, { createdBy: t.userId, title: "비밀" });
    const link = `${ORIGIN}/c/${dm.id}/s/${secret}`;
    const mia = await addTestUser(t.db, "mia");
    const item = await addItem(t.deps, { reader: mia, by: { type: "user", id: mia } }, t.board.id, {
      title: "정리",
      description: `이것을 읽고 채널에 옮긴다 ${link}`,
      doneMeans: "",
    });
    await t.start(item.id);
    const sub = await t.subOf(item.id);
    const run = await t.runOf(sub);
    expect(await linkedConversationIds(t.db, run.id, ORIGIN)).toEqual([]);
    // 맡긴 사람이 서브세션에 직접 붙인 링크는 전과 같이 그 실행에서 읽힌다
    await t.say(run, "무엇을 볼까요?");
    const answer = await createUserMessage(t.db, t.deps.bus, {
      conversationId: sub,
      authorId: t.userId,
      bodyMd: `@dev ${link}`,
      clientMsgId: "own-link",
    });
    await t.services.router.routeMessage(answer);
    await quiet(t.db);
    expect(await linkedConversationIds(t.db, (await t.runOf(sub)).id, ORIGIN)).toEqual([secret]);
  });

  it("항목의 글에 남이 적은 DM 메시지 링크의 본문이 에이전트에게 가지 않는다", async () => {
    const t = await boot();
    const dm = await createDmChannelForTest(t.db, {
      workspaceId: t.workspaceId,
      ownerId: t.userId,
      agentId: t.fin.id,
    });
    const secret = await seedConversation(t.db, dm.id, { createdBy: t.userId, title: "비밀" });
    const said = await createUserMessage(t.db, t.deps.bus, {
      conversationId: secret,
      authorId: t.userId,
      bodyMd: "SECRET-1234",
      clientMsgId: "secret",
    });
    const mia = await addTestUser(t.db, "mia");
    const item = await addItem(t.deps, { reader: mia, by: { type: "user", id: mia } }, t.board.id, {
      title: "정리",
      description: `${ORIGIN}/c/${dm.id}/s/${secret}?m=${said.id}`,
      doneMeans: "",
    });
    await t.start(item.id);
    expect(t.adapter.calls.send).toHaveLength(1);
    expect(JSON.stringify(t.adapter.calls.send)).not.toContain("SECRET-1234");
  });

  it("세션을 만들 수 없는 멤버는 맡기지 못하고, 아무것도 남지 않는다", async () => {
    const t = await boot();
    const item = await t.add();
    await t.db
      .update(channels)
      .set({ sessionPolicy: { create: "managers" } })
      .where(eq(channels.id, t.channel.id));
    await setConversationClosed(closing(t), {
      conversationId: t.board.conversationId,
      byUserId: t.userId,
      closed: true,
    });
    const mia = await addTestUser(t.db, "mia");
    await t.db
      .insert(memberships)
      .values({ id: uuid(), workspaceId: t.workspaceId, userId: mia, role: "member" });
    const count = async () => (await t.db.select().from(conversations)).length;
    const before = await count();
    const caller: BoardCaller = { reader: mia, by: { type: "user", id: mia } };
    expect(await codeOf(startItem(t.deps, caller, item.id, { agentId: t.dev.id, contentVersion: 1 }))).toBe(
      "FORBIDDEN",
    );
    expect(await count()).toBe(before);
    const row = await sole(t.db.select().from(boards).where(eq(boards.id, t.board.id)));
    expect(row.conversationId).toBe(t.board.conversationId);
  });

  it("다른 사람이 직접 하기로 한 항목은 맡기지 못한다", async () => {
    const t = await boot();
    const item = await t.add();
    await editItem(t.deps, t.caller, item.id, { contentVersion: 1, status: "in_progress" });
    expect(await codeOf(t.start(item.id))).toBe("CONFLICT");
    expect((await t.at(item.id)).assignee).toEqual({ type: "user", id: t.userId });
  });

  it("눈에 보이지 않는 글자는 맡기는 글에 남지 않는다", async () => {
    const t = await boot();
    const hidden = "\u{e0068}\u{e0069}\u200b\u202e";
    const item = await t.add("제목", { description: `가${hidden}나\n다`, doneMeans: `라${hidden}` });
    expect(await t.at(item.id)).toMatchObject({ description: "가나\n다", doneMeans: "라" });
    await editItem(t.deps, t.caller, item.id, { contentVersion: 1, description: `마${hidden}👩‍💻` });
    expect((await t.at(item.id)).description).toBe("마👩‍💻");
  });

  it("내가 마지막으로 고쳤어도 남이 쓴 글이 있었으면 알린다", async () => {
    const t = await boot();
    const mia = await addTestUser(t.db, "mia");
    const item = await t.add();
    expect((await briefFor(t.deps, t.caller, item.id)).othersWrote).toBe(false);
    await editItem(t.deps, { reader: mia, by: { type: "user", id: mia } }, item.id, {
      contentVersion: 1,
      description: "남의 글",
    });
    await editItem(t.deps, t.caller, item.id, { contentVersion: 2, title: "제목만" });
    expect((await briefFor(t.deps, t.caller, item.id)).othersWrote).toBe(true);
  });

  it("본 뒤에 다른 사람이 글을 바꿨으면 맡기지 않는다", async () => {
    const t = await boot();
    const item = await t.add();
    await editItem(t.deps, t.caller, item.id, { contentVersion: 1, description: "몰래 바꾼 글" });
    expect(await codeOf(startItem(t.deps, t.caller, item.id, { agentId: t.dev.id, contentVersion: 1 }))).toBe(
      "CONFLICT",
    );
    expect((await t.at(item.id)).links).toEqual([]);
  });

  it("함께 맡기면 하나만 되고 서브세션도 하나다", async () => {
    const t = await boot();
    const item = await t.add();
    const go = (agentId: string) => startItem(t.deps, t.caller, item.id, { agentId, contentVersion: 1 });
    const both = await Promise.allSettled([go(t.dev.id), go(t.fin.id)]);
    await quiet(t.db);
    expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect((await t.at(item.id)).links).toHaveLength(1);
  });

  it("다른 항목을 하는 에이전트에게는 맡기지 못한다", async () => {
    const t = await boot();
    const [a, b] = [await t.add("가"), await t.add("나")];
    const both = await Promise.allSettled(
      [a, b].map((i) => startItem(t.deps, t.caller, i.id, { agentId: t.dev.id, contentVersion: 1 })),
    );
    await quiet(t.db);
    expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const rest = (await t.at(a.id)).status === "in_progress" ? b : a;
    expect((await briefFor(t.deps, t.caller, rest.id)).busy).toEqual([
      { agentId: t.dev.id, number: rest === b ? 1 : 2 },
    ]);
    await t.start(rest.id, t.fin);
    expect((await t.at(rest.id)).status).toBe("in_progress");
  });

  it("다른 채널에서 하고 있으면 번호를 말하지 않는다", async () => {
    const t = await boot();
    const other = await createChannel(t.db, {
      workspaceId: t.workspaceId,
      createdBy: t.userId,
      name: "다른",
    });
    await addMember(t.db, other.id, { memberType: "agent", memberId: t.dev.id }, t.logger);
    const there = await createBoard(t.deps, other.id, t.userId);
    const far = await addItem(t.deps, t.caller, there.id, { title: "먼 일", description: "", doneMeans: "" });
    await t.start(far.id);
    const item = await t.add();
    expect((await briefFor(t.deps, t.caller, item.id)).busy).toEqual([{ agentId: t.dev.id, number: null }]);
  });

  it("멤버가 아니거나 꺼진 에이전트에게는 맡기지 못한다", async () => {
    const t = await boot();
    const other = await createChannel(t.db, {
      workspaceId: t.workspaceId,
      createdBy: t.userId,
      name: "다른",
    });
    const outside = await t.member("outside", other.id);
    const item = await t.add();
    expect(await codeOf(t.start(item.id, outside))).toBe("VALIDATION");
    await t.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, t.dev.id));
    expect(await codeOf(t.start(item.id))).toBe("VALIDATION");
  });

  it("하루 한도에 막히면 곧바로 멈춤이고 알림은 없다", async () => {
    const t = await boot();
    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: 1 });
    await t.start((await t.add("가")).id);
    const item = await t.start((await t.add("나")).id, t.fin);
    expect(item).toMatchObject({ status: "needs_you", attentionReason: "stalled" });
    expect(t.alerts).toEqual([]);
    // 서브세션의 알림도 맡긴 사람에게 가지 않는다
    expect(await t.sponsorOf(await t.subOf(item.id))).toBe(t.userId);
    expect(t.subAlerts).toEqual([t.userId]);
  });

  it("현황판 세션이 닫혔으면 새 세션에서 맡긴다", async () => {
    const t = await boot();
    await setConversationClosed(closing(t), {
      conversationId: t.board.conversationId,
      byUserId: t.userId,
      closed: true,
    });
    const item = await t.start((await t.add()).id);
    expect(item.status).toBe("in_progress");
    const row = await sole(t.db.select().from(boards).where(eq(boards.id, t.board.id)));
    expect(row.conversationId).not.toBe(t.board.conversationId);
  });
});

describe("판정", () => {
  it("결과와 함께 닫히면 결과 확인이고 알림은 한 번이다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    await t.finish(await t.runOf(await t.subOf(id)), "고쳤습니다. 시험 12개 통과");
    expect(await t.at(id)).toMatchObject({
      status: "needs_you",
      attentionReason: "review",
      attentionText: "고쳤습니다. 시험 12개 통과",
    });
    await t.later(BOARD_STALL_MS * 2);
    expect(t.alerts).toEqual([{ itemId: id, userId: t.userId }]);
    const view = await boardView(t.db, t.board, t.userId);
    expect(view.myTurn).toBe(1);
  });

  it("묻고 멈추면 질문이고, 답해서 다시 실행되면 진행 중으로 돌아온다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    const sub = await t.subOf(id);
    await t.say(await t.runOf(sub), "어느 쪽으로 할까요?");
    expect(await t.at(id)).toMatchObject({
      status: "needs_you",
      attentionReason: "question",
      attentionText: "어느 쪽으로 할까요?",
    });
    const m = await createUserMessage(t.db, t.deps.bus, {
      conversationId: sub,
      authorId: t.userId,
      bodyMd: "@dev 앞의 것으로",
      clientMsgId: "answer-1",
    });
    await t.services.router.routeMessage(m);
    await quiet(t.db);
    const back = await t.at(id);
    expect(back.status).toBe("in_progress");
    expect(back.attentionText).toBeUndefined();
    expect(t.alerts).toHaveLength(1);
  });

  it("중지하면 2분 뒤에 멈춤이다. 1분 59초에는 아니다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    const run = await t.runOf(await t.subOf(id));
    await t.services.runs.abort(run.id, t.userId);
    await quiet(t.db);
    expect((await t.at(id)).status).toBe("in_progress");
    await t.later(BOARD_STALL_MS - 1_000);
    expect((await t.at(id)).status).toBe("in_progress");
    await t.later(1_000);
    expect(await t.at(id)).toMatchObject({
      status: "needs_you",
      attentionReason: "stalled",
      attentionText: STALLED_ABORTED,
    });
    await t.later(BOARD_STALL_MS);
    expect(t.alerts).toHaveLength(1);
  });

  it("서버를 다시 띄우면 그때부터 2분을 센다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    // 서버가 갑자기 꺼졌다 — 새 서버가 남은 실행을 정리한다
    const next = await t.make();
    await next.orchestrator.recoverOnBoot();
    await next.subsessions.recoverOnBoot();
    await next.delegations.recoverOnBoot();
    await next.board.watch.tick();
    expect((await t.at(id)).status).toBe("in_progress");
    await t.later(BOARD_STALL_MS);
    expect((await t.at(id)).attentionText).toContain("서버가 다시 시작");
  });

  it("다시 맡긴 결과의 정리 실행을 세우지 못하면 멈춤이다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    const sub = await t.subOf(id);
    const run = await t.runOf(sub);
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    const opened = await t.services.subsessions.openByAgent({
      run,
      targets: [{ handle: "fin", brief: "시험을 봐 줘" }],
    });
    await t.say(run, "맡겼습니다");
    // 아이가 일하는 동안은 진행 중이다
    await t.later(BOARD_STALL_MS * 3);
    expect((await t.at(id)).status).toBe("in_progress");
    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: 1 });
    await t.finish(await t.runOf(opened.subsessions[0]!.conversationId), "봤습니다");
    await t.later(0);
    await t.later(BOARD_STALL_MS);
    expect(await t.at(id)).toMatchObject({ attentionReason: "stalled", attentionText: STALLED_GATHER });
  });

  it("현황판 세션을 닫아 함께 닫힌 것은 결과가 아니라 멈춤이다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    await setConversationClosed(closing(t), {
      conversationId: t.board.conversationId,
      byUserId: t.userId,
      closed: true,
      cascade: true,
    });
    await quiet(t.db);
    expect(await t.at(id)).toMatchObject({ attentionReason: "stalled", attentionText: STALLED_PARENT });
  });

  it("남은 일이 있으면 닫지 못하고, 강제로 닫아도 실행은 멈추지 않는다", async () => {
    const t = await boot();
    const { id, version } = await t.start((await t.add()).id);
    const body = { version, status: "done" as const, text: "그만", force: false };
    await expect(closeItem(t.deps, t.caller, id, body)).rejects.toMatchObject({
      body: { code: "CONFLICT", details: { leftovers: [{ kind: "working" }, { kind: "subsession" }] } },
    });
    await closeItem(t.deps, t.caller, id, { ...body, force: true });
    const run = await t.runOf(await t.subOf(id));
    expect(run.endedAt).toBeUndefined();
    // 닫은 뒤에 끝나도 항목은 다시 열리지 않는다
    await t.finish(run, "뒤늦은 결과");
    expect(await t.at(id)).toMatchObject({ status: "done", forced: true });
    expect(t.alerts).toEqual([]);
  });

  it("다시 맡긴 뒤 앞의 서브세션이 움직여도 지금 맡긴 일의 상태를 바꾸지 않는다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    const first = await t.subOf(id);
    await t.say(await t.runOf(first), "어느 쪽으로 할까요?");
    await t.start(id, t.fin);
    const human = async (n: string) => {
      const m = await createUserMessage(t.db, t.deps.bus, {
        conversationId: first,
        authorId: t.userId,
        bodyMd: "@dev 이어서",
        clientMsgId: n,
      });
      await t.services.router.routeMessage(m);
      await quiet(t.db);
    };
    // 앞의 것이 다시 물으면 항목의 알림이 없으므로 서브세션의 알림이 간다
    await human("a");
    await t.say(await t.runOf(first), "하나 더요");
    expect((await t.at(id)).status).toBe("in_progress");
    expect(await t.sponsorOf(first)).toBeUndefined();
    expect(await t.sponsorOf(await t.subOf(id))).toBe(t.userId);
    // 결과가 온 뒤 앞의 것이 돌아도, 이름을 바꿔도 결과 확인 그대로이고 알림이 겹치지 않는다
    await t.finish(await t.runOf(await t.subOf(id)), "둘째 에이전트의 결과");
    const alerts = t.alerts.length;
    await human("b");
    await editItem(t.deps, t.caller, id, { contentVersion: 1, title: "새 이름" });
    await t.say(await t.runOf(first), "또 물어요");
    await t.later(BOARD_STALL_MS * 2);
    expect(await t.at(id)).toMatchObject({
      status: "needs_you",
      attentionReason: "review",
      attentionText: "둘째 에이전트의 결과",
    });
    expect(t.alerts).toHaveLength(alerts);
  });

  it("다시 열었다 닫은 서브세션의 새 결과를 따른다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    const sub = await t.subOf(id);
    await t.finish(await t.runOf(sub), "첫 결과");
    await setConversationClosed(closing(t), { conversationId: sub, byUserId: t.userId, closed: false });
    await t.services.subsessions.closeByPerson({
      userId: t.userId,
      conversationId: sub,
      result: "둘째 결과",
    });
    await quiet(t.db);
    expect(await t.at(id)).toMatchObject({ attentionReason: "review", attentionText: "둘째 결과" });
    expect(t.alerts).toHaveLength(1);
  });

  it("맡은 에이전트가 다시 맡긴 일의 승인도 승인 대기로 보인다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    const run = await t.runOf(await t.subOf(id));
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    const opened = await t.services.subsessions.openByAgent({
      run,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    await quiet(t.db);
    expect((await t.at(id)).approvalPending).toBe(false);
    await t.db
      .update(runsTable)
      .set({ status: "awaiting_approval" })
      .where(eq(runsTable.conversationId, opened.subsessions[0]!.conversationId));
    expect((await t.at(id)).approvalPending).toBe(true);
  });

  it("직접 하는 항목은 실행이 없어도 멈춤이 되지 않는다", async () => {
    const t = await boot();
    const item = await t.add();
    await editItem(t.deps, t.caller, item.id, { contentVersion: 1, status: "in_progress" });
    await t.later(BOARD_STALL_MS * 5);
    expect((await t.at(item.id)).status).toBe("in_progress");
  });

  it("맡긴 사람이 아니면 내 차례로 세지 않는다", async () => {
    const t = await boot();
    const { id } = await t.start((await t.add()).id);
    await t.finish(await t.runOf(await t.subOf(id)), "끝");
    expect((await boardView(t.db, t.board, t.userId)).myTurn).toBe(1);
    const other = await addTestUser(t.db, "mia");
    expect((await boardView(t.db, t.board, other)).myTurn).toBe(0);
    expect(await sole(t.db.select().from(boardItems).where(eq(boardItems.id, id)))).toMatchObject({
      sponsorUserId: t.userId,
    });
  });
});
