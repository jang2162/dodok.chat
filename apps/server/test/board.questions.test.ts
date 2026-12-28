/** 봇의 질문과 사람의 답(현황판 2단계) */
import type { Run } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  boardItemActivities,
  boardQuestions,
  boards,
  boardWakes,
  channelMembers,
  memberships,
  messages,
  runs,
} from "../src/db/schema";
import { updateAgent } from "../src/modules/agents/service";
import { ANSWERER_GONE, answerQuestions, resendAnswer } from "../src/modules/board/questions";
import { addComment, type BoardCaller, closeItem, setManager } from "../src/modules/board/service";
import { boardView } from "../src/modules/board/store";
import { createAgentMessage, createUserMessage } from "../src/modules/messages/service";
import { getRunRequestedBy } from "../src/modules/runs/store";
import { bootBoard, codeOf, ORIGIN } from "./helpers/board";
import { quiet } from "./helpers/db";
import { addTestUser, createDmChannelForTest, seedConversation } from "./helpers/seed";

const QUESTIONS = [
  {
    prompt: "포장비를 어떻게 받을까요?",
    options: [
      { label: "주문마다 2,000원", detail: "한 번만 받습니다.", recommended: true },
      { label: "무료" },
    ],
  },
  { prompt: "메시지 카드도 넣을까요?", options: [{ label: "넣기" }, { label: "포장만" }] },
];
const ANSWERS = [
  { questionId: "q1", optionId: "o1" },
  { questionId: "q2", text: "카드는 넣되 문구는 고정으로 해 주세요" },
];

/** dev 가 맡은 항목에서 두 가지를 묻고 멈췄다 */
async function asked(over: Record<string, unknown> = {}) {
  const t = await bootBoard();
  const person = async (handle: string, role: "admin" | "member"): Promise<BoardCaller> => {
    const id = await addTestUser(t.db, handle);
    await t.db
      .insert(memberships)
      .values({ id: crypto.randomUUID(), workspaceId: t.workspaceId, userId: id, role });
    return { reader: id, by: { type: "user", id }, userId: id };
  };
  const mia = await person("mia", "member");
  const boss = await person("boss", "admin");
  const item = await t.add("선물 포장 옵션 넣기");
  await t.start(item.id);
  const sub = await t.subOf(item.id);
  const run = await t.runOf(sub);
  await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
  const ask = async (r: Run = run, args: Record<string, unknown> = {}) =>
    t.tool(r, "ask_board_questions", {
      itemId: item.id,
      version: (await t.at(item.id)).version,
      intro: "두 가지를 정해야 합니다.",
      questions: QUESTIONS,
      ...args,
    });
  const first = await ask(run, over);
  const setOf = async () => (await t.at(item.id)).question!;
  const answer = (caller: BoardCaller, id: string, answers: unknown = ANSWERS) =>
    answerQuestions(t.deps, caller, id, answers as never);
  const answerRuns = () =>
    t.db
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(boardWakes, eq(boardWakes.runId, runs.id))
      .where(eq(boardWakes.kind, "answer"));
  return { ...t, mia, boss, item, sub, run, ask, first, setOf, answer, answerRuns };
}

describe("묻기", () => {
  it("항목이 「질문」이 되고 맡긴 사람에게 한 번 알린다. 실행이 끝나도 그대로다", async () => {
    const t = await asked();
    expect(t.first).toMatchObject({ ok: true });
    await t.say(t.run, "질문을 올렸습니다");
    await t.later(10 * 60_000);
    const now = await t.at(t.item.id);
    expect(now).toMatchObject({
      status: "needs_you",
      attentionReason: "question",
      attentionText: "두 가지를 정해야 합니다.",
      asking: { agentId: t.dev.id, count: 2, askedTo: [t.userId] },
      question: { questions: [{ id: "q1", recommended: "o1" }, { id: "q2" }] },
    });
    expect(now.question!.questions[1]).not.toHaveProperty("recommended");
    expect(t.alerts).toEqual([{ itemId: t.item.id, userId: t.userId }]);
  });

  it("지목하면 그 사람의 차례이고 그 사람에게만 알린다", async () => {
    const t = await asked({ askTo: ["@mia"] });
    expect(t.first).toMatchObject({ ok: true });
    expect(t.alerts).toEqual([{ itemId: t.item.id, userId: t.mia.userId }]);
    const turn = async (userId: string) => (await boardView(t.db, t.board, userId)).myTurn;
    expect([await turn(t.mia.userId!), await turn(t.userId), await turn(t.boss.userId!)]).toEqual([1, 0, 0]);
  });

  it("멤버가 아닌 사람, 낡은 version, 추천 둘, 닫힌 항목은 거절한다", async () => {
    const t = await asked();
    const before = await t.setOf();
    const two = [
      {
        prompt: "?",
        options: [
          { label: "가", recommended: true },
          { label: "나", recommended: true },
        ],
      },
    ];
    for (const [args, code] of [
      [{ askTo: ["nobody"] }, "VALIDATION"],
      [{ version: 1 }, "CONFLICT"],
      [{ questions: two }, "VALIDATION"],
      [{ questions: [{ prompt: "\u200b", options: [{ label: "가" }, { label: "나" }] }] }, "VALIDATION"],
      [{ questions: [{ prompt: "?", options: [{ label: "가" }] }] }, "VALIDATION"],
    ] as const)
      expect(await t.ask(t.run, args)).toMatchObject({ ok: false, error: { code } });
    expect((await t.setOf()).id).toBe(before.id);
    const { version } = await t.at(t.item.id);
    await closeItem(t.deps, t.caller, t.item.id, { version, status: "canceled", text: "안 함", force: true });
    expect(await t.ask()).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(await codeOf(t.answer(t.caller, before.id))).toBe("CONFLICT");
  });

  it("새 묶음이 앞의 묶음을 대신하고, 낡은 묶음의 답은 지금 질문을 돌려준다", async () => {
    const t = await asked();
    const old = await t.setOf();
    await t.ask(t.run, { questions: [QUESTIONS[1]] });
    const now = await t.setOf();
    expect(now.id).not.toBe(old.id);
    await expect(t.answer(t.caller, old.id)).rejects.toMatchObject({
      body: { code: "CONFLICT", details: { item: { question: { id: now.id } } } },
    });
  });
});

describe("답하기", () => {
  it("물은 자리에서, 답한 사람의 권한으로 이어 한다. 본 글 그대로 간다", async () => {
    const t = await asked({ askTo: ["mia"] });
    await t.say(t.run, "질문을 올렸습니다");
    await t.answer(t.mia, (await t.setOf()).id);
    await quiet(t.db);
    const run = await t.lastRun();
    expect(run).toMatchObject({ agentId: t.dev.id, conversationId: t.sub, triggerKind: "mention" });
    expect(await getRunRequestedBy(t.db, run.id)).toBe(t.mia.userId);
    const { text } = t.sent(run).message;
    expect(text).toContain("1. 포장비를 어떻게 받을까요?\n답: 주문마다 2,000원");
    expect(text).toContain("답: 카드는 넣되 문구는 고정으로 해 주세요");
    const now = await t.at(t.item.id);
    expect(now).toMatchObject({ status: "in_progress", sponsorId: t.userId });
    expect(now.question).toBeUndefined();
    expect(now.activities.at(-1)).toMatchObject({ kind: "answered", by: { id: t.mia.userId } });
    await t.finish(run, "넣었습니다");
    expect(await t.at(t.item.id)).toMatchObject({ attentionReason: "review", attentionText: "넣었습니다" });
  });

  it("두 번 누르거나 두 사람이 함께 답해도 하나만 저장되고 한 번만 실행한다", async () => {
    const t = await asked({ askTo: ["mia"] });
    await t.say(t.run, "질문을 올렸습니다");
    const { id } = await t.setOf();
    const got = await Promise.allSettled([
      t.answer(t.mia, id),
      t.answer(t.boss, id, [
        { questionId: "q1", optionId: "o2" },
        { questionId: "q2", optionId: "o1" },
      ]),
      t.answer(t.mia, id),
    ]);
    await quiet(t.db);
    expect(got.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of got) if (r.status === "rejected") expect(r.reason.body.code).toBe("CONFLICT");
    expect(await t.answerRuns()).toHaveLength(1);
    expect(await t.db.select().from(boardQuestions)).toMatchObject([
      { status: "answered", answeredBy: t.mia.userId, answers: ANSWERS },
    ]);
  });

  it("지목되지 않은 멤버는 거절하고 관리자는 된다", async () => {
    const t = await asked();
    const { id } = await t.setOf();
    expect(await codeOf(t.answer(t.mia, id))).toBe("FORBIDDEN");
    expect(await codeOf(t.answer(t.boss, id))).toBe("OK");
  });

  it("빠진 답, 겹친 답, 없는 선택지, 보이지 않는 글자는 거절하고 질문은 그대로 남는다", async () => {
    const t = await asked();
    const { id } = await t.setOf();
    for (const answers of [
      [ANSWERS[0]],
      [ANSWERS[0], ANSWERS[0]],
      [ANSWERS[0], { questionId: "q9", optionId: "o1" }],
      [ANSWERS[0], { questionId: "q2", optionId: "o9" }],
      [ANSWERS[0], { questionId: "q2", text: "\u200b" }],
    ])
      expect(await codeOf(t.answer(t.caller, id, answers))).toBe("VALIDATION");
    expect((await t.setOf()).id).toBe(id);
  });

  it("답한 사람의 권한까지만 — 멤버가 답하면 관리자의 일은 못 하고, 닫기는 된다", async () => {
    const t = await asked({ askTo: ["mia"] });
    await setManager(t.deps, t.caller, t.board.id, t.fin.id);
    await t.say(t.run, "질문");
    await t.answer(t.mia, (await t.setOf()).id);
    await quiet(t.db);
    const run = await t.lastRun();
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    expect(await t.tool(run, "set_channel_prompt", { channelId: t.channel.id, prompt: "x" })).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    // 자기 서브세션이 열려 있어 항목은 못 닫는다 — 닫기 규칙은 봇에게도 같다
    const { version } = await t.at(t.item.id);
    expect(
      await t.tool(run, "update_board_item", {
        itemId: t.item.id,
        action: "close",
        version,
        status: "done",
        text: "끝",
      }),
    ).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
  });

  it("서브세션에서 사람이 말로 답하면 묶음을 거두고 진행 중으로 돌아온다", async () => {
    const t = await asked();
    await t.say(t.run, "질문을 올렸습니다");
    const { id } = await t.setOf();
    const message = await createUserMessage(t.db, t.deps.bus, {
      conversationId: t.sub,
      authorId: t.userId,
      bodyMd: "@dev 둘 다 추천대로 하세요",
      clientMsgId: "chat",
    });
    await t.services.router.routeMessage(message);
    await quiet(t.db);
    expect(await t.at(t.item.id)).toMatchObject({ status: "in_progress" });
    expect(await codeOf(t.answer(t.caller, id))).toBe("CONFLICT");
  });
});

describe("답을 보내지 못했을 때", () => {
  it.each([
    [
      "꺼진 에이전트",
      async (t: Awaited<ReturnType<typeof asked>>, on: boolean) =>
        void (await updateAgent(t.db, t.dev.id, { enabled: on })),
    ],
    [
      "채널에서 빠진 에이전트",
      async (t: Awaited<ReturnType<typeof asked>>, on: boolean) => {
        const row = {
          id: crypto.randomUUID(),
          channelId: t.channel.id,
          memberType: "agent" as const,
          memberId: t.dev.id,
        };
        if (on) await t.db.insert(channelMembers).values({ ...saved!, ...row });
        else {
          [saved] = await t.db
            .delete(channelMembers)
            .where(and(eq(channelMembers.memberId, t.dev.id), eq(channelMembers.channelId, t.channel.id)))
            .returning();
        }
      },
    ],
  ])("%s — 답은 남고, 다시 보내면 글은 하나인 채로 한 번 실행한다", async (_, set) => {
    const t = await asked({ askTo: ["mia"] });
    await t.say(t.run, "질문을 올렸습니다");
    const { id } = await t.setOf();
    await set(t, false);
    await t.answer(t.mia, id);
    await quiet(t.db);
    const stuck = await t.at(t.item.id);
    expect(stuck).toMatchObject({
      status: "needs_you",
      attentionReason: "stalled",
      unsentAnswer: { questionSetId: id, askedTo: [t.mia.userId] },
    });
    expect(
      await codeOf(
        resendAnswer(t.deps, { ...t.mia, reader: "x", by: { type: "user", id: "x" }, userId: "x" }, id),
      ),
    ).not.toBe("OK");
    await set(t, true);
    const both = await Promise.allSettled([
      resendAnswer(t.deps, t.boss, id),
      resendAnswer(t.deps, t.mia, id),
    ]);
    await quiet(t.db);
    expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(await t.answerRuns()).toHaveLength(1);
    // 관리자가 눌렀어도 mia 의 답이라 mia 의 권한이다
    expect(await getRunRequestedBy(t.db, (await t.lastRun()).id)).toBe(t.mia.userId);
    const said = await t.db.select().from(messages).where(eq(messages.authorId, t.mia.userId!));
    expect(said).toHaveLength(1);
    expect(await t.at(t.item.id)).toMatchObject({ status: "in_progress" });
  });
  let saved: typeof channelMembers.$inferSelect | undefined;

  const deactivate = (t: Awaited<ReturnType<typeof asked>>, userId: string) =>
    t.db.update(memberships).set({ deactivatedAt: new Date() }).where(eq(memberships.userId, userId));

  it("답한 사람이 비활성이 되면 관리자가 눌러도 보내지 않고, 까닭을 돌려준다", async () => {
    const t = await asked({ askTo: ["mia"] });
    await t.say(t.run, "질문을 올렸습니다");
    const { id } = await t.setOf();
    await updateAgent(t.db, t.dev.id, { enabled: false });
    await t.answer(t.mia, id);
    await quiet(t.db);
    await updateAgent(t.db, t.dev.id, { enabled: true });
    await deactivate(t, t.mia.userId!);
    const before = await t.at(t.item.id);
    await expect(resendAnswer(t.deps, t.boss, id)).rejects.toMatchObject({
      body: { code: "CONFLICT", message: ANSWERER_GONE },
    });
    await quiet(t.db);
    expect(await t.answerRuns()).toHaveLength(0);
    expect((await t.at(t.item.id)).version).toBe(before.version);
  });

  it("한 번 실행된 답은 그 실행이 실패해도 다시 보내지 않는다. 다시 보낸 사람은 기록에 남는다", async () => {
    const t = await asked({ askTo: ["mia"] });
    await t.say(t.run, "질문을 올렸습니다");
    const { id } = await t.setOf();
    await updateAgent(t.db, t.dev.id, { enabled: false });
    await t.answer(t.mia, id);
    await quiet(t.db);
    await updateAgent(t.db, t.dev.id, { enabled: true });
    await resendAnswer(t.deps, t.boss, id);
    await quiet(t.db);
    const log = await t.db.select().from(boardItemActivities).where(eq(boardItemActivities.kind, "resent"));
    expect(log).toMatchObject([{ actorId: t.boss.userId }]);
    const run = await t.lastRun();
    await t.services.orchestrator.signal(run.id, { kind: "gateway_error", code: "x", message: "" });
    await quiet(t.db);
    expect(await t.answerRuns()).toHaveLength(1);
    // 실행 번호를 적지 못하고 끊긴 때도 같다
    await t.db.update(boardWakes).set({ runId: null, status: "blocked" });
    expect((await t.at(t.item.id)).unsentAnswer).toBeUndefined();
    expect(await codeOf(resendAnswer(t.deps, t.boss, id))).toBe("CONFLICT");
  });

  it("물은 서브세션이 닫혔으면 현황판 세션에서 잇고, 끝나면 사람에게 간다", async () => {
    const t = await asked();
    await t.finish(t.run, "반만 했습니다");
    // 닫혔어도 질문이 먼저다
    expect(await t.at(t.item.id)).toMatchObject({ attentionReason: "question" });
    await t.answer(t.caller, (await t.setOf()).id);
    await quiet(t.db);
    const run = await t.lastRun();
    expect(run).toMatchObject({ conversationId: t.board.conversationId, agentId: t.dev.id });
    await t.say(run, "그대로 두겠습니다");
    expect(await t.at(t.item.id)).toMatchObject({
      status: "needs_you",
      attentionReason: "review",
      attentionText: "그대로 두겠습니다",
    });
  });
});

describe("담당 봇이 묻는다", () => {
  /** 사람 없이 깨어난 fin 이 결과를 보고 물었다 */
  async function managerAsked() {
    const t = await asked();
    await setManager(t.deps, t.caller, t.board.id, t.fin.id);
    const item = await t.add("다른 일");
    const third = await t.member("third");
    await t.start(item.id, third);
    const work = await t.runOf(await t.subOf(item.id));
    await t.services.orchestrator.signal(work.id, { kind: "gateway_started" });
    await t.services.subsessions.reserveCloseByRun({ run: work, result: "절반 됐습니다" });
    await t.services.orchestrator.signal(work.id, { kind: "gateway_error", code: "x", message: "" });
    await quiet(t.db);
    const wake = await t.lastRun();
    expect(wake.agentId).toBe(t.fin.id);
    expect(
      await t.tool(wake, "ask_board_questions", {
        itemId: item.id,
        version: (await t.at(item.id)).version,
        questions: [QUESTIONS[1]],
      }),
    ).toMatchObject({ ok: true });
    await t.say(wake, "물었습니다");
    return { t, item, wake };
  }

  it("답하면 사람이 시킨 실행이 되어 닫을 수 있고, 같은 결과로 봇을 또 깨우지 않는다", async () => {
    const { t, item, wake } = await managerAsked();
    expect(await t.at(item.id)).toMatchObject({ status: "needs_you", attentionReason: "question" });
    await t.answer(t.caller, (await t.at(item.id)).question!.id, [{ questionId: "q1", optionId: "o1" }]);
    await quiet(t.db);
    const run = await t.lastRun();
    expect(run).toMatchObject({ agentId: t.fin.id, conversationId: wake.conversationId });
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    const { version } = await t.at(item.id);
    expect(
      await t.tool(run, "update_board_item", {
        itemId: item.id,
        action: "close",
        version,
        status: "done",
        text: "넣기로 정함",
      }),
    ).toMatchObject({ ok: true });
    await t.say(run, "닫았습니다");
    await t.later(10 * 60_000);
    expect(await t.at(item.id)).toMatchObject({ status: "done", result: "넣기로 정함" });
    const all = await t.db.select().from(boardWakes).where(eq(boardWakes.itemId, item.id));
    expect(all.map((w) => [w.kind, w.status])).toEqual([
      ["result", "done"],
      ["answer", "done"],
    ]);
  });

  it("답을 받은 봇이 그 자리에서 다른 에이전트에게 맡길 수 있다", async () => {
    const { t, item } = await managerAsked();
    await t.answer(t.caller, (await t.at(item.id)).question!.id, [{ questionId: "q1", optionId: "o1" }]);
    await quiet(t.db);
    const run = await t.lastRun();
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    expect(
      await t.tool(run, "open_subsessions", {
        targets: [{ handle: "third", brief: "넣어 주세요", boardItemId: item.id }],
      }),
    ).toMatchObject({ ok: true });
    await t.say(run, "맡겼습니다");
    expect(await t.at(item.id)).toMatchObject({ status: "in_progress" });
  });
});

describe("남이 쓴 글", () => {
  it("질문과 선택지와 답에 DM 주소가 있어도 답한 사람의 DM 이 에이전트에게 가지 않는다", async () => {
    const t = await asked();
    const dm = await createDmChannelForTest(t.db, {
      workspaceId: t.workspaceId,
      ownerId: t.userId,
      agentId: t.dev.id,
    });
    const conversationId = await seedConversation(t.db, dm.id);
    const m = await createAgentMessage(t.db, t.deps.bus, {
      conversationId,
      agentId: t.dev.id,
      externalId: "dm-1",
      bodyMd: "SECRET-1234",
    });
    const link = `${ORIGIN}/c/${dm.id}/s/${conversationId}?m=${m.id}`;
    await t.ask(t.run, {
      intro: link,
      questions: [
        { prompt: `${link} 대로 할까요?`, options: [{ label: "네", detail: link }, { label: "아니요" }] },
      ],
    });
    await t.say(t.run, "질문");
    await t.answer(t.caller, (await t.setOf()).id, [{ questionId: "q1", text: `네 ${link}` }]);
    await quiet(t.db);
    const run = await t.lastRun();
    expect(t.sent(run).message.text).toContain(link);
    expect(JSON.stringify(t.adapter.calls.send)).not.toContain("SECRET-1234");
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    expect(await t.tool(run, "read_messages", { conversationId })).toMatchObject({ ok: false });
  });
});

describe("안 읽음", () => {
  it("남이 움직이면 켜지고, 본 뒤와 내가 한 일은 꺼져 있다", async () => {
    const { readItem } = await import("../src/modules/board/service");
    const t = await asked();
    const unread = async (userId: string) =>
      (await boardView(t.db, t.board, userId)).groups.flatMap((g) => g.items).find((i) => i.id === t.item.id)
        ?.unread;
    // 시험의 시계는 멈춰 있다 — 현황판과 사람이 생긴 뒤로 옮긴다
    await t.later(60_000);
    await t.ask(t.run);
    expect(await unread(t.userId)).toBe(true);
    await readItem(t.deps, t.caller, t.item.id, Number.MAX_SAFE_INTEGER);
    expect(await unread(t.userId)).toBe(false);
    expect(await unread(t.boss.userId!)).toBe(true);
    await addComment(t.deps, t.caller, t.item.id, "내 댓글");
    expect(await unread(t.userId)).toBe(false);
    await addComment(t.deps, t.boss, t.item.id, "남의 댓글");
    expect(await unread(t.userId)).toBe(true);
    await t.db.update(boards).set({ readsSince: new Date(t.now() + 60_000) });
    expect(await unread(t.userId)).toBe(false);
  });
});
