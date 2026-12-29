/** 에이전트가 스스로 추가하기, 현황판이 없는 채널, 앞서 온 결과(현황판 스펙 14절) */
import { boardSelfAddFact, controlToolsFor } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { approvals, boardItems, boards, memberships, runs } from "../src/db/schema";
import { answerQuestions } from "../src/modules/board/questions";
import { acceptItem, closeItem, createBoard, patchBoard } from "../src/modules/board/service";
import { boardOfChannel } from "../src/modules/board/store";
import { addMember, createChannel } from "../src/modules/channels/service";
import {
  createUserMessage,
  getMessage,
  hydrateForClient,
  listMessages,
} from "../src/modules/messages/service";
import { bootBoard } from "./helpers/board";
import { quiet } from "./helpers/db";
import { addTestUser, seedConversation } from "./helpers/seed";

type Stage = Awaited<ReturnType<typeof bootBoard>>;
const own = (...titles: string[]) => ({ onOwnInitiative: true, items: titles.map((title) => ({ title })) });

/** 사람이 채널에서 dev 를 불러 실행이 도는 자리 */
async function asked(t: Stage, channelId = t.channel.id, userId = t.userId) {
  const conversationId = await seedConversation(t.db, channelId);
  const message = await createUserMessage(t.db, t.deps.bus, {
    conversationId,
    authorId: userId,
    bodyMd: `<@a:${t.dev.id}> 검색을 고쳐 줘`,
    clientMsgId: crypto.randomUUID(),
  });
  await t.services.router.routeMessage(message);
  await quiet(t.db);
  return t.runOf(conversationId);
}
const titlesOf = async (t: Stage) =>
  (await t.db.select().from(boardItems).orderBy(boardItems.id)).map((i) => [
    i.title,
    i.status,
    i.origin,
    i.number,
  ]);
const dataOf = (r: Awaited<ReturnType<Stage["tool"]>>) => {
  if (!r.ok) throw new Error(r.error.message);
  return r.data as { items: { id: string; number: number | null; status: string }[]; skipped?: unknown[] };
};

describe("스스로 추가", () => {
  it("처음 값은 제안이다. 설정대로 제안, 항목, 거절이 된다", async () => {
    const t = await bootBoard();
    const run = await asked(t);
    expect(dataOf(await t.tool(run, "create_board_items", own("빈 결과 화면"))).items[0]).toMatchObject({
      status: "suggested",
      number: null,
    });
    await patchBoard(t.deps, t.caller, t.board.id, { selfAdd: "add" });
    expect(dataOf(await t.tool(run, "create_board_items", own("기록 보관 기간"))).items[0]).toMatchObject({
      status: "planned",
      number: 1,
    });
    await patchBoard(t.deps, t.caller, t.board.id, { selfAdd: "off" });
    expect(await t.tool(run, "create_board_items", own("또 하나"))).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    // 시킨 것은 설정과 상관없이 바로 항목이다. 옛 러너와 플러그인도 이 길이다
    expect(
      dataOf(await t.tool(run, "create_board_items", { items: [{ title: "시킨 일" }] })).items[0],
    ).toMatchObject({ status: "planned", number: 2 });
    expect(await titlesOf(t)).toEqual([
      ["빈 결과 화면", "suggested", "self", null],
      ["기록 보관 기간", "planned", "self", 1],
      ["시킨 일", "planned", null, 2],
    ]);
  });

  it("실행 하나에 셋까지. 나눠 불러도 같고, 넘은 것은 까닭과 함께 돌아온다", async () => {
    const t = await bootBoard();
    const run = await asked(t);
    expect(dataOf(await t.tool(run, "create_board_items", own("하나", "둘"))).items).toHaveLength(2);
    const more = dataOf(await t.tool(run, "create_board_items", own("셋", "넷")));
    expect(more.items).toHaveLength(1);
    expect(more.skipped).toEqual([{ title: "넷", reason: "run_limit" }]);
    // 하나를 받아들이거나 지워도 이 실행이 더 올리지는 못한다
    const [first] = await t.db.select().from(boardItems).where(eq(boardItems.title, "하나"));
    await acceptItem(t.deps, t.caller, first!.id, first!.version);
    expect(dataOf(await t.tool(run, "create_board_items", own("다섯"))).items).toEqual([]);
  });

  it("받지 않은 제안이 열이면 더 올리지 않는다", async () => {
    const t = await bootBoard();
    for (let i = 0; i < 4; i++) {
      const run = await asked(t);
      await t.tool(run, "create_board_items", own(`일 ${i}-1`, `일 ${i}-2`, `일 ${i}-3`));
      await t.say(run, "했습니다");
    }
    const rows = await t.db.select().from(boardItems);
    expect(rows).toHaveLength(10);
  });

  it("이미 있는 항목과 제목이 같거나 30일 안에 지운 것이면 건너뛴다. 닫은 일은 다시 올릴 수 있다", async () => {
    const t = await bootBoard();
    await t.add("검색 결과가 비면, 비슷한 책 보이기");
    const done = await t.add("표지 줄이기");
    await closeItem(t.deps, t.caller, done.id, {
      version: done.version,
      status: "done",
      text: "줄였습니다",
      force: false,
    });
    const run = await asked(t);
    const first = dataOf(
      await t.tool(
        run,
        "create_board_items",
        own("검색 결과가 비면 비슷한책 보이기", "표지 줄이기", "보관 기간 정하기"),
      ),
    );
    expect(first.skipped).toEqual([
      { title: "검색 결과가 비면 비슷한책 보이기", reason: "already_on_board" },
    ]);
    const gone = (await t.db.select().from(boardItems).where(eq(boardItems.title, "보관 기간 정하기")))[0]!;
    await closeItem(t.deps, t.caller, gone.id, {
      version: gone.version,
      status: "canceled",
      text: "제안을 제거했습니다",
      force: false,
    });
    await t.say(run, "했습니다");
    const next = await asked(t);
    expect(dataOf(await t.tool(next, "create_board_items", own("보관 기간 정하기"))).skipped).toEqual([
      { title: "보관 기간 정하기", reason: "removed_before" },
    ]);
    await t.later(31 * 24 * 60 * 60_000);
    expect(dataOf(await t.tool(next, "create_board_items", own("보관 기간 정하기"))).items).toHaveLength(1);
  });

  it("현황판이 없는 채널에서는 스스로 만들지도 묻지도 않는다", async () => {
    const t = await bootBoard();
    const other = await createChannel(t.db, {
      workspaceId: t.workspaceId,
      createdBy: t.userId,
      name: "other",
    });
    await addMember(t.db, other.id, { memberType: "agent", memberId: t.dev.id }, t.logger as never);
    const run = await asked(t, other.id);
    expect(await t.tool(run, "create_board_items", own("하나"))).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await t.db.select().from(approvals)).toEqual([]);
  });
});

describe("스스로 추가하라는 줄", () => {
  const lineOf = (t: Stage, run: Parameters<Stage["sent"]>[0]) => t.sent(run).context.boardSelfAdd;
  it("현황판이 있고, 켜져 있고, 사람이 시킨 실행에만, 아는 연결에만 간다", async () => {
    const t = await bootBoard();
    expect(lineOf(t, await asked(t))).toBe("suggest");
    await patchBoard(t.deps, t.caller, t.board.id, { selfAdd: "add" });
    expect(lineOf(t, await asked(t))).toBe("add");
    await patchBoard(t.deps, t.caller, t.board.id, { selfAdd: "off" });
    expect(lineOf(t, await asked(t))).toBeUndefined();
    await patchBoard(t.deps, t.caller, t.board.id, { selfAdd: "suggest" });
    t.adapter.setPluginCapabilities(["control", "threads"]);
    expect(lineOf(t, await asked(t))).toBeUndefined();
  });
  it("담당 봇을 깨운 실행에는 가지 않는다", async () => {
    const t = await bootBoard();
    await patchBoard(t.deps, t.caller, t.board.id, { managerAgentId: t.fin.id });
    const item = await t.add();
    await t.start(item.id);
    await t.finish(await t.runOf(await t.subOf(item.id)), "고쳤습니다");
    const woken = await t.lastRun();
    expect(woken.agentId).toBe(t.fin.id);
    expect(lineOf(t, woken)).toBeUndefined();
    // 끄면 담당 봇도 스스로 올리지 않는다. 켜져 있으면 「바로 항목으로」여도 제안이다
    await patchBoard(t.deps, t.caller, t.board.id, { selfAdd: "off" });
    expect(await t.tool(woken, "create_board_items", { items: [{ title: "새 일" }] })).toMatchObject({
      ok: false,
    });
    await patchBoard(t.deps, t.caller, t.board.id, { selfAdd: "add" });
    expect(
      dataOf(await t.tool(woken, "create_board_items", { items: [{ title: "새 일" }] })).items[0],
    ).toMatchObject({ status: "suggested" });
  });
  it("모르는 서버에 붙은 러너와 플러그인은 칸을 보이지 않는다", () => {
    const tool = (selfAdd: boolean) =>
      controlToolsFor({ board: true, selfAdd }).find((x) => x.name === "create_board_items")!;
    expect(Object.keys(tool(true).input.shape)).toContain("onOwnInitiative");
    expect(Object.keys(tool(false).input.shape)).toEqual(["items"]);
    expect(tool(false).description).not.toContain("onOwnInitiative");
    expect(boardSelfAddFact("suggest")).toContain("제안");
  });
});

describe("답 아래의 카드", () => {
  it("실행이 끝난 뒤 마지막 글에 붙고, 실시간 글에는 제목이 없다", async () => {
    const t = await bootBoard();
    const updated: unknown[] = [];
    t.deps.bus.on("message.updated", async ({ message }) => {
      updated.push(...(await hydrateForClient(t.db, [message])));
    });
    const run = await asked(t);
    await t.say(run, "고치는 중입니다", false);
    const made = dataOf(await t.tool(run, "create_board_items", own("빈 결과 화면")));
    expect(updated).toEqual([]);
    await t.say(run, "고쳤습니다");
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ bodyMd: "고쳤습니다", boardItemIds: [made.items[0]!.id] });
    expect(JSON.stringify(updated)).not.toContain("빈 결과 화면");
    const { messages: page } = await listMessages(t.db, t.channel.id, {
      conversationId: run.conversationId,
      limit: 20,
    });
    expect(page.filter((m) => m.boardItemIds)).toHaveLength(1);
    expect(await getMessage(t.db, page.at(-1)!.id)).toBeDefined();
    // 시킨 것은 카드로 다시 보이지 않는다
    const other = await asked(t);
    await t.tool(other, "create_board_items", { items: [{ title: "시킨 일" }] });
    await t.say(other, "추가했습니다");
    expect(updated).toHaveLength(1);
  });
  it("실행이 끝난 뒤 늦게 온 글에도 붙는다", async () => {
    const t = await bootBoard();
    const run = await asked(t);
    const made = dataOf(await t.tool(run, "create_board_items", own("빈 결과 화면")));
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await t.services.orchestrator.signal(run.id, { kind: "gateway_final" });
    await quiet(t.db);
    await t.say(run, "늦은 답");
    const [row] = await t.db.select().from(boardItems).where(eq(boardItems.id, made.items[0]!.id));
    expect((await getMessage(t.db, row!.originMessageId!))?.bodyMd).toBe("늦은 답");
  });
});

describe("현황판이 없는 채널에서 시켰을 때", () => {
  async function without(
    role?: "member",
    items = [{ title: "강연자에게 시간 확인받기" }, { title: "안내문 쓰기" }],
  ) {
    const t = await bootBoard();
    const channel = await createChannel(t.db, {
      workspaceId: t.workspaceId,
      createdBy: t.userId,
      name: "행사",
    });
    await addMember(t.db, channel.id, { memberType: "agent", memberId: t.dev.id }, t.logger as never);
    let userId = t.userId;
    if (role) {
      userId = await addTestUser(t.db, "mia");
      await t.db
        .insert(memberships)
        .values({ id: crypto.randomUUID(), workspaceId: t.workspaceId, userId, role });
    }
    const run = await asked(t, channel.id, userId);
    const call = t.tool(run, "create_board_items", {
      items,
    });
    const card = async () => {
      for (let i = 0; i < 100; i++) {
        const [row] = await t.db.select().from(approvals).where(eq(approvals.runId, run.id));
        if (row) return row;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("카드가 없다");
    };
    return { ...t, channel, run, call, card, asker: userId };
  }

  it("관리자가 허용하면 현황판과 항목이 함께 생긴다", async () => {
    const t = await without();
    const card = await t.card();
    expect(card.title).toContain("이 채널에 현황판을 만들고 항목 2개를 추가하려 합니다");
    expect(card.description).toContain("1. 강연자에게 시간 확인받기\n2. 안내문 쓰기");
    expect(card.description).toContain("모두에게 보입니다");
    expect(await boardOfChannel(t.db, t.channel.id)).toBeUndefined();
    await t.services.approvals.resolve({ approvalId: card.id, decision: "allow-once", userId: t.userId });
    expect(dataOf(await t.call).items.map((i) => i.number)).toEqual([1, 2]);
    expect(await boardOfChannel(t.db, t.channel.id)).toMatchObject({ createdBy: t.userId });
  });
  it("항목을 추가하지 못하면 현황판도 생기지 않는다", async () => {
    const t = await without(undefined, [{ title: "안내문 쓰기" }, { title: "\u200b" }]);
    const card = await t.card();
    await t.services.approvals.resolve({ approvalId: card.id, decision: "allow-once", userId: t.userId });
    expect(await t.call).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(await boardOfChannel(t.db, t.channel.id)).toBeUndefined();
  });
  it("거절하면 아무것도 남지 않는다", async () => {
    const t = await without();
    const card = await t.card();
    await t.services.approvals.resolve({ approvalId: card.id, decision: "deny", userId: t.userId });
    expect(await t.call).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(await boardOfChannel(t.db, t.channel.id)).toBeUndefined();
  });
  it("기다리는 사이 다른 관리자가 만들었으면 그 현황판에 추가한다", async () => {
    const t = await without();
    const card = await t.card();
    const made = await createBoard(t.deps, t.channel.id, t.userId);
    await t.services.approvals.resolve({ approvalId: card.id, decision: "allow-once", userId: t.userId });
    expect(dataOf(await t.call).items).toHaveLength(2);
    expect(await t.db.select().from(boards).where(eq(boards.channelId, t.channel.id))).toMatchObject([
      { id: made.id },
    ]);
  });
  it("기다리는 사이 관리자가 아니게 됐으면 만들지 않는다", async () => {
    const t = await without();
    const card = await t.card();
    await t.db.update(memberships).set({ role: "member" }).where(eq(memberships.userId, t.userId));
    await t.services.approvals.resolve({ approvalId: card.id, decision: "allow-once", userId: t.userId });
    expect(await t.call).toMatchObject({ ok: false });
    expect(await boardOfChannel(t.db, t.channel.id)).toBeUndefined();
  });
  it("관리자가 아니면 카드 없이 누가 만들 수 있는지 알린다", async () => {
    const t = await without("member");
    const result = await t.call;
    expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(result.ok ? "" : result.error.message).toContain("관리자");
    expect(await t.db.select().from(approvals)).toEqual([]);
    // 에이전트가 되풀이해 불러도 사람에게는 한 줄만
    await t.tool(t.run, "create_board_items", { items: [{ title: "또" }] });
    const { messages: page } = await listMessages(t.db, t.channel.id, {
      conversationId: t.run.conversationId,
      limit: 20,
    });
    expect(page.filter((m) => m.bodyMd.includes("현황판이 없습니다"))).toHaveLength(1);
  });
});

describe("질문이 온 뒤의 앞선 결과", () => {
  const q = (prompt: string) => ({ prompt, options: [{ label: "네" }, { label: "아니요" }] });
  it("결과를 본 봇이 물으면 결과와 질문이 함께 보이고, 답한 뒤 되물어도 남는다", async () => {
    const t = await bootBoard();
    await patchBoard(t.deps, t.caller, t.board.id, { managerAgentId: t.fin.id });
    const item = await t.add();
    await t.start(item.id);
    await t.finish(await t.runOf(await t.subOf(item.id)), "화면은 만들었습니다");
    const woken = await t.lastRun();
    const ask = async (run: typeof woken, prompt: string) =>
      t.tool(run, "ask_board_questions", {
        itemId: item.id,
        version: (await t.at(item.id)).version,
        intro: "정할 것이 있습니다",
        questions: [q(prompt)],
      });
    expect(await ask(woken, "포장비를 받을까요?")).toMatchObject({ ok: true });
    await t.say(woken, "물었습니다");
    const open = await t.at(item.id);
    expect(open).toMatchObject({ attentionText: "정할 것이 있습니다", priorResult: "화면은 만들었습니다" });
    await answerQuestions(t.deps, t.caller, open.question!.id, [{ questionId: "q1", optionId: "o1" }]);
    await quiet(t.db);
    expect((await t.at(item.id)).priorResult).toBeUndefined();
    const again = await t.lastRun();
    expect(await ask(again, "얼마를 받을까요?")).toMatchObject({ ok: true });
    expect((await t.at(item.id)).priorResult).toBe("화면은 만들었습니다");
  });
  it("결과 없이 온 질문에는 없다", async () => {
    const t = await bootBoard();
    const item = await t.add();
    await t.start(item.id);
    const run = await t.runOf(await t.subOf(item.id));
    await t.tool(run, "ask_board_questions", {
      itemId: item.id,
      version: (await t.at(item.id)).version,
      questions: [q("진행할까요?")],
    });
    expect((await t.at(item.id)).priorResult).toBeUndefined();
    expect(
      await t.db
        .select()
        .from(runs)
        .where(and(eq(runs.id, run.id))),
    ).toHaveLength(1);
  });
});
