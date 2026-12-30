import {
  BOARD_LIMITS,
  type BoardAnswer,
  type BoardQuestion,
  type BoardQuestionInput,
  roleAtLeast,
} from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { canReadChannel } from "../../auth/channel-access";
import { roleOf } from "../../auth/roles";
import { one } from "../../db/client";
import { boardQuestions, users } from "../../db/schema";
import { apiError } from "../../http/errors";
import { mapAsync } from "../../async";
import { oneLine, visibleText } from "../../util/one-line";
import { isChannelAdmin } from "../channels/seats";
import { getChannel } from "../channels/service";
import { qaText } from "./prompts";
import { canMove } from "./rules";
import {
  apply,
  type BoardCaller,
  type BoardDeps,
  callPerson,
  conflict,
  insertWake,
  nowOf,
  ownerOf,
  SETTLED,
  writableItem,
} from "./service";
import { type BoardItem, type QuestionRow, unsentAnswer } from "./store";

/** 질문 묶음(현황판 스펙 2단계) — 봇이 올리고, 지목된 사람이나 관리자가 한 번에 답하면, 물은 에이전트가 답한 사람의 권한으로 이어 한다 */

/** 답할 사람 — 핸들이나 id 로 받는다. 멤버가 아니면 거절해 모델이 고치게 한다 */
async function peopleOf(deps: BoardDeps, workspaceId: string, names: readonly string[]): Promise<string[]> {
  const ids = await mapAsync(names, async (raw) => {
    const name = raw.replace(/^@/, "");
    const row = await one(
      deps.db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.workspaceId, workspaceId), eq(users.handle, name))),
    );
    const id = row?.id ?? name;
    if ((await roleOf(deps.db, workspaceId, id)) === undefined)
      throw apiError("VALIDATION", `askTo: ‘${name}’은 이 조직의 멤버가 아닙니다. list_people 로 확인하세요`);
    return id;
  });
  return [...new Set(ids)];
}

const toQuestions = (inputs: readonly BoardQuestionInput[]): BoardQuestion[] =>
  inputs.map((input, i) => {
    const options = input.options.map((o, j) => {
      const label = oneLine(o.label, BOARD_LIMITS.optionLabelMax);
      const detail = visibleText(o.detail ?? "").trim();
      return { id: `o${j + 1}`, label, ...(detail === "" ? {} : { detail }) };
    });
    const prompt = oneLine(input.prompt, BOARD_LIMITS.promptMax);
    if (prompt === "" || options.some((o) => o.label === ""))
      throw apiError("VALIDATION", "질문과 선택지에 보이는 글자가 없습니다");
    const picks = input.options.flatMap((o, j) => (o.recommended ? [`o${j + 1}`] : []));
    if (picks.length > 1) throw apiError("VALIDATION", "recommended 는 질문마다 하나만 됩니다");
    return { id: `q${i + 1}`, prompt, options, ...(picks[0] ? { recommended: picks[0] } : {}) };
  });

export async function askQuestions(
  deps: BoardDeps,
  caller: BoardCaller & { run: NonNullable<BoardCaller["run"]> },
  itemId: string,
  input: { version: number; intro?: string; questions: readonly BoardQuestionInput[]; askTo?: string[] },
): Promise<BoardItem> {
  const { db } = deps;
  return db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    if (input.version !== item.version) throw await conflict(deps, caller, item);
    if (!canMove("ask", item.status))
      throw apiError("CONFLICT", "닫힌 항목이나 받아들이지 않은 제안에는 질문할 수 없습니다");
    const questions = toQuestions(input.questions);
    const owner = await ownerOf(deps, item);
    const askedTo = input.askTo
      ? await peopleOf(deps, item.workspaceId, input.askTo)
      : owner === null
        ? []
        : [owner];
    if (askedTo.length === 0) throw apiError("VALIDATION", "답할 사람이 없습니다. askTo 로 정하세요");
    const intro = visibleText(input.intro ?? "").trim();
    // 답하지 않은 앞의 묶음은 새 묶음이 대신한다
    await db
      .update(boardQuestions)
      .set({ status: "superseded" })
      .where(and(eq(boardQuestions.itemId, item.id), eq(boardQuestions.status, "open")));
    // 항목을 알리기 전에 넣는다 — 그 알림을 받고 누가 답할지 읽는 곳(modules/work/hub.ts)이 있다
    await db.insert(boardQuestions).values({
      id: uuidv7(),
      itemId: item.id,
      questions,
      askedTo,
      agentId: caller.by.id,
      runId: caller.run.id,
      status: "open",
      createdAt: nowOf(deps),
    });
    const next = await apply(
      deps,
      item,
      {
        ...SETTLED,
        status: "needs_you",
        attentionReason: "question",
        attentionText: intro === "" ? null : intro,
        // 묻는 글이 결과를 덮는다 — 답할 때 볼 수 있게 남긴다. 되물으면 앞에 남긴 것을 잇는다
        priorResult:
          (item.status === "in_progress" || item.attentionReason === "review" ? item.attentionText : null) ??
          item.priorResult,
        sponsorUserId: owner,
        ...(item.assigneeType === null ? { assigneeType: "agent" as const, assigneeId: caller.by.id } : {}),
      },
      { kind: "asked", by: caller.by, text: questions.map((q, i) => `${i + 1}. ${q.prompt}`).join("\n") },
    );
    for (const userId of askedTo) await callPerson(deps, next, userId, caller.run.conversationId);
    return next;
  });
}

async function questionOf(deps: BoardDeps, id: string): Promise<QuestionRow> {
  const q = await one(deps.db.select().from(boardQuestions).where(eq(boardQuestions.id, id)));
  if (!q) throw apiError("NOT_FOUND", "질문을 찾을 수 없습니다");
  return q;
}

/** 지목된 사람이거나 관리자, 비공개 채널이면 채널 관리자도 — 도구 실행이 아니라 에이전트의 DM 허용은 보지 않는다. 못 읽는 채널의 질문은 없는 질문과 같다 — writableItem 이 먼저 던진다 */
async function answerable(
  deps: BoardDeps,
  caller: BoardCaller,
  id: string,
): Promise<{ q: QuestionRow; item: BoardItem; userId: string }> {
  const q = await questionOf(deps, id);
  let item: BoardItem;
  try {
    item = await writableItem(deps, caller, q.itemId);
  } catch (err) {
    // 항목의 404 와 문구가 다르면 질문이 있다는 것이 드러난다
    if ((err as { body?: { code?: string } }).body?.code === "NOT_FOUND")
      throw apiError("NOT_FOUND", "질문을 찾을 수 없습니다");
    throw err;
  }
  const { userId } = caller;
  const channel = await getChannel(deps.db, item.channelId);
  if (
    userId === null ||
    (!q.askedTo.includes(userId) &&
      !roleAtLeast(await roleOf(deps.db, item.workspaceId, userId), "admin") &&
      !(channel && (await isChannelAdmin(deps.db, channel, userId))))
  )
    throw apiError("FORBIDDEN", "질문을 받은 사람이나 관리자만 답할 수 있습니다");
  return { q, item, userId };
}

function checkAnswers(q: QuestionRow, answers: readonly BoardAnswer[]): BoardAnswer[] {
  return q.questions.map((question) => {
    const given = answers.filter((a) => a.questionId === question.id);
    const [a] = given;
    if (given.length !== 1 || !a || answers.length !== q.questions.length)
      throw apiError("VALIDATION", "모든 질문에 하나씩 답하세요");
    if (a.optionId !== undefined) {
      if (!question.options.some((o) => o.id === a.optionId))
        throw apiError("VALIDATION", "없는 선택지입니다");
      return { questionId: a.questionId, optionId: a.optionId };
    }
    const text = visibleText(a.text ?? "").trim();
    if (text === "") throw apiError("VALIDATION", "답을 입력하세요");
    return { questionId: a.questionId, text };
  });
}

/** 답하기 — 먼저 온 답 하나만 저장된다. 저장과 상태와 깨우기가 한 구역이라, 두 번 누르거나 둘이 함께 답해도 한 번만 실행한다 */
export async function answerQuestions(
  deps: BoardDeps,
  caller: BoardCaller,
  questionId: string,
  answers: readonly BoardAnswer[],
): Promise<BoardItem> {
  const { db } = deps;
  return db.section(async () => {
    const { q, item, userId } = await answerable(deps, caller, questionId);
    if (q.status !== "open" || !canMove("answer", item.status))
      throw await conflict(
        deps,
        caller,
        item,
        q.status === "answered" ? "이미 답한 질문입니다" : "바뀐 질문입니다. 지금 질문을 확인하세요",
      );
    const checked = checkAnswers(q, answers);
    await db
      .update(boardQuestions)
      .set({ status: "answered", answers: checked, answeredBy: userId, answeredAt: nowOf(deps) })
      .where(eq(boardQuestions.id, q.id));
    const next = await apply(
      deps,
      item,
      { ...SETTLED, status: "in_progress", priorResult: item.priorResult },
      { kind: "answered", by: caller.by, text: qaText({ questions: q.questions, answers: checked }) },
    );
    await insertWake(deps, next, { kind: "answer", questionId: q.id });
    return next;
  });
}

export const ANSWERER_GONE =
  "답한 사람이 비활성 상태이거나 이 채널을 볼 수 없어 그 답을 보낼 수 없습니다. 다시 맡기세요.";
/** 답한 사람이 지금도 이 조직의 멤버이고 이 채널을 읽는가 */
export async function mayStillAct(deps: BoardDeps, item: BoardItem, userId: string): Promise<boolean> {
  if ((await roleOf(deps.db, item.workspaceId, userId)) === undefined) return false;
  const channel = await getChannel(deps.db, item.channelId);
  return channel !== undefined && canReadChannel(deps.db, { userId }, channel);
}

/** 저장한 답을 다시 보낸다 — 누가 누르든 답한 사람의 글이라 답한 사람의 권한으로 돈다 */
export async function resendAnswer(
  deps: BoardDeps,
  caller: BoardCaller,
  questionId: string,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const { q, item } = await answerable(deps, caller, questionId);
    // 그 사람의 권한으로 도는 일이라, 그 사람이 지금도 할 수 있어야 한다
    if (q.answeredBy !== null && !(await mayStillAct(deps, item, q.answeredBy)))
      throw apiError("CONFLICT", ANSWERER_GONE);
    if (
      item.status !== "needs_you" ||
      item.attentionReason !== "stalled" ||
      (await unsentAnswer(deps.db, item.id))?.id !== q.id
    )
      throw await conflict(deps, caller, item, "이미 보냈거나 다른 일이 시작된 항목입니다");
    const next = await apply(
      deps,
      item,
      { ...SETTLED, status: "in_progress" },
      { kind: "resent", by: caller.by },
    );
    await insertWake(deps, next, { kind: "answer", questionId: q.id });
    return next;
  });
}
