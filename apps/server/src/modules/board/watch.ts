import {
  BOARD_LIMITS,
  type Conversation,
  parseCeilingMessage,
  readRunnerFailure,
  RUNNER_PROGRAM_NAME,
  type RunnerPathReason,
  type RunnerProgram,
  type RunState,
  type RunTriggerKind,
} from "@dodok/shared";
import { and, desc, eq, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { one } from "../../db/client";
import {
  boardItemLinks,
  boardItems,
  boardWakes,
  conversations,
  delegations,
  documents,
  messages,
  runs,
} from "../../db/schema";
import type { Logger } from "../../logger";
import { NO_RESULT_TEXT, PARENT_CLOSED_RESULT } from "../conversations/service";
import { getConversation } from "../conversations/store";
import { TERMINAL_STATUSES } from "../runs/machine";
import { getRun, getRunRequestedBy } from "../runs/store";
import { descendantsOf } from "../subsessions/store";
import { workingConversations } from "../subsessions/working";
import { canMove } from "./rules";
import { treeBranchOf } from "./trees";
import { apply, type BoardDeps, boardChanged, insertWake, needsYou, nowOf, SETTLED } from "./service";
import {
  type BoardItem,
  boardById,
  currentConversation,
  getItem,
  hasLiveWake,
  itemOfConversation,
  itemsInProgress,
  linksOf,
  markClosedSeen,
  openQuestion,
} from "./store";

/** 도는 일이 없어지고 이만큼 지나도 이어지지 않으면 멈춘 것으로 본다 — 실행과 다음 실행 사이의 틈을 넘긴다 */
export const BOARD_STALL_MS = 2 * 60_000;
/** 진행 중인 항목을 훑는 간격 — 사건을 놓쳐도 이만큼 늦을 뿐이다 */
export const BOARD_TICK_MS = 30_000;

/** 멈춘 까닭 — 실행의 오류 코드에서. 원문은 서브세션에 있다 */
const STALLED_TEXT: Record<string, string> = {
  SERVER_RESTART: "서버가 다시 시작되어 실행이 중단됐습니다.",
  TIMEOUT: "실행 시간 제한을 넘었습니다.",
  ADAPTER_UNAVAILABLE: "에이전트의 연결이 끊겨 실행하지 못했습니다.",
};
const STALLED_OTHER = "실행이 오류로 끝났습니다.";
/** 러너가 거절한 실행 — 프로젝트 폴더를 못 쓰는 까닭 */
const STALLED_PATH: Record<RunnerPathReason, string> = {
  not_found: "프로젝트 폴더가 러너에 없어 실행하지 못했습니다.",
  not_directory: "프로젝트의 위치에 폴더가 아니라 파일이 있어 실행하지 못했습니다.",
  tree_elsewhere: "다른 워크트리에서 하던 대화라 실행하지 못했습니다.",
  outside_root: "프로젝트 폴더가 러너에서 허용한 루트 밖에 있어 실행하지 못했습니다.",
};
const ceilingText = (message: string, inTree: boolean): string => {
  const at = parseCeilingMessage(message);
  if (at?.item === "path" && inTree)
    return "이 일의 워크트리를 사용할 수 없어 실행하지 못했습니다. 다시 맡기면 새로 만듭니다.";
  if (at?.item !== "path") return "러너 설정이 이 에이전트를 허용하지 않아 실행하지 못했습니다.";
  return at.reason ? STALLED_PATH[at.reason] : "프로젝트 폴더를 사용할 수 없어 실행하지 못했습니다.";
};
export const STALLED_ABORTED = "실행을 중지했습니다.";
/** 끝난 실행이 정상이 아닐 때의 까닭 */
export const runFailureText = (
  run: {
    status: string;
    program?: RunnerProgram | null;
    error?: { code: string; message?: string } | null | undefined;
  },
  inTree = false,
): string => {
  if (run.status === "aborted") return STALLED_ABORTED;
  const program = run.program ?? "claude";
  if (run.error?.code === "PROVIDER_AUTH")
    return `러너의 ${RUNNER_PROGRAM_NAME[program]} 로그인이 풀려 실행하지 못했습니다.`;
  const known = readRunnerFailure(run.error?.message ?? "", program);
  if (known !== undefined) return `${known}.`;
  if (run.error?.code === "RUNNER_CEILING") return ceilingText(run.error.message ?? "", inTree);
  return STALLED_TEXT[run.error?.code ?? ""] ?? STALLED_OTHER;
};
export const STALLED_NO_RUN = "실행이 시작되지 않았습니다.";
export const STALLED_GATHER =
  "맡긴 결과를 정리할 실행을 시작하지 못했습니다. 실행 한도와 에이전트를 확인하세요.";
export const STALLED_PARENT = "본 세션이 닫혀 맡긴 일도 닫혔습니다.";

type Ended = { asked: true; text: string | null; notified: string[] } | { asked: false; text: string };

/**
 * 도는 일이 없어진 서브세션이 어떻게 끝났나 — 그 대화와 열린 자손의 마지막 실행으로 본다. 정상으로 끝났으면 묻고 기다리는 것이고, 실패,
 * 중지, 한도, 서버 다시 시작이면 멈춘 것이다. `notified` 는 그 실행의 글이 이미 부른 사람
 */
async function endOf(deps: BoardDeps, conversationId: string): Promise<Ended> {
  const { db } = deps;
  const ids = [
    conversationId,
    ...(await descendantsOf(db, conversationId)).filter((c) => c.closedAt === undefined).map((c) => c.id),
  ];
  const last = await one(
    db
      .select()
      .from(runs)
      .where(inArray(runs.conversationId, ids))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1),
  );
  if (!last) return { asked: false, text: STALLED_NO_RUN };
  if (last.status !== "done")
    return {
      asked: false,
      text: runFailureText(last, (await treeBranchOf(db, conversationId)) !== undefined),
    };
  const lostGather = await one(
    db
      .select({ id: delegations.id })
      .from(delegations)
      .where(
        and(
          inArray(delegations.conversationId, ids),
          inArray(delegations.status, ["wake_blocked", "no_delegator"]),
          gte(delegations.closedAt, last.createdAt),
        ),
      )
      .limit(1),
  );
  if (lostGather) return { asked: false, text: STALLED_GATHER };
  const said = await db
    .select({ body: messages.bodyMd, mentions: messages.mentions })
    .from(messages)
    .where(and(eq(messages.runId, last.id), eq(messages.kind, "normal"), isNull(messages.deletedAt)))
    .orderBy(desc(messages.seq));
  return {
    asked: true,
    text: said[0]?.body.slice(0, BOARD_LIMITS.resultMax) ?? null,
    notified: said.flatMap((m) => m.mentions.users),
  };
}

/** 사람이 그 대화에서 새로 시킨 실행 — 추가 응답, 정리, 릴레이는 앞의 일이 이어진 것이다 */
const PERSON_RUNS: ReadonlySet<RunTriggerKind> = new Set([
  "mention",
  "auto_respond",
  "command",
  "interaction",
]);

export type BoardWatch = {
  /** 맡긴 서브세션이 닫혔다 — 그 결과로 항목을 옮긴다 */
  settleClosed(item: BoardItem, conversationId: string): Promise<void>;
  onRunState(run: RunState): Promise<void>;
  /** 서브세션이 「확인 필요」에 들어섰다 */
  onAttention(conversationId: string): Promise<void>;
  /** 서브세션이 닫혔으면 그 결과로, 아니면 상태만 다시 그리게 */
  onConversation(conversation: Conversation): Promise<void>;
  /** 진행 중인 항목을 모두 잰다 — 놓친 사건과 2분을 여기서 잡는다 */
  tick(): Promise<void>;
};

export function createBoardWatch(deps: BoardDeps & { logger: Pick<Logger, "error"> }): BoardWatch {
  const { db, logger } = deps;
  /** 맡긴 일의 실행 가운데 승인을 기다리는 것 — 목록의 「승인 대기」가 바뀔 때만 알린다 */
  const awaiting = new Set<string>();
  /** 선 것을 이미 본 실행 — streaming 과 tool 을 오갈 때마다 묻지 않게 */
  const seen = new Set<string>();

  const guarded = async (what: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (err) {
      logger.error({ err }, what);
    }
  };

  /** 이 대화나 위의 대화에 연결된 항목 — 맡은 에이전트가 다시 연 서브세션의 일도 그 항목의 일이다 */
  async function itemAbove(conversationId: string): Promise<BoardItem | undefined> {
    for (let id: string | undefined = conversationId; id !== undefined;) {
      const item = await itemOfConversation(db, id);
      if (item) return item;
      id = (await getConversation(db, id))?.subsession?.parentConversationId;
    }
    return undefined;
  }

  /** 서브세션이 닫혔다 — 결과가 있으면 결과 확인으로. 그 안에서 만든 문서는 항목에 잇는다 */
  async function settleClosed(item: BoardItem, conversationId: string): Promise<void> {
    // 기다리는 동안 닫았다 — 다음에 볼 것은 이 결과가 아니라 기다리던 것이다
    if (item.status === "waiting") {
      await markClosedSeen(db, item.id);
      return boardChanged(deps, item);
    }
    if (item.status !== "in_progress" && item.status !== "needs_you") return;
    if (item.assigneeType !== "agent") return;
    const row = await one(
      db
        .select({
          result: conversations.resultText,
          closedBy: conversations.closedBy,
          closedAt: conversations.closedAt,
          openedBy: conversations.createdByType,
        })
        .from(conversations)
        .where(eq(conversations.id, conversationId)),
    );
    const links = await linksOf(db, item.id);
    // 다시 맡긴 뒤에 앞의 서브세션을 닫았다 — 지금 맡긴 일의 결과가 아니다
    if (currentConversation(links) !== conversationId) return boardChanged(deps, item);
    const link = links.find((l) => l.conversationId === conversationId)!;
    const closedAt = row?.closedAt ?? null;
    // 이미 본 닫힘이 다시 알려졌다(제목 바꾸기 등) — 그 뒤에 온 「확인 필요」를 옛 결과로 덮지 않는다
    if (
      item.status === "needs_you" &&
      closedAt !== null &&
      link.seenClosedAt?.getTime() === closedAt.getTime()
    )
      return;
    const asking = (await openQuestion(db, item.id)) !== undefined;
    // 깨어난 실행이 도는 사이 닫혔다 — 보지 않은 것으로 두어, 그 실행이 끝날 때 이 결과를 본다(wakes.ts 의 settle)
    if (!asking && (await hasLiveWake(db, item.id))) return boardChanged(deps, item);
    await db.update(boardItemLinks).set({ seenClosedAt: closedAt }).where(eq(boardItemLinks.id, link.id));
    // 묻고 나서 닫았다 — 답이 먼저고, 답한 뒤의 실행이 하는 말이 결과다
    if (asking) return boardChanged(deps, item);
    const own = await db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          inArray(documents.conversationId, [
            conversationId,
            ...(await descendantsOf(db, conversationId)).map((c) => c.id),
          ]),
          eq(documents.channelId, item.channelId),
        ),
      )
      .orderBy(documents.createdAt);
    for (const { id } of own.slice(0, BOARD_LIMITS.linksMax))
      await db
        .insert(boardItemLinks)
        .values({ id: uuidv7(), itemId: item.id, kind: "document", documentId: id, createdAt: nowOf(deps) })
        .onConflictDoNothing();
    const skip = row?.closedBy ? [row.closedBy] : await mentionedAtEnd(conversationId);
    if (row?.result === PARENT_CLOSED_RESULT)
      // 닫힌 대화가 다시 알려져도(제목 바꾸기 등) 한 번만
      return item.attentionText === STALLED_PARENT
        ? undefined
        : needsYou(deps, item, { reason: "stalled", text: STALLED_PARENT, conversationId, skip });
    const result = row?.result == null || row.result === NO_RESULT_TEXT ? null : row.result;
    // 닫힌 대화가 다시 알려진 것이면 그대로다. 다시 열었다 닫아 결과가 바뀌었으면 새 결과로
    if (item.attentionReason === "review" && item.attentionText === result) return;
    if (row?.closedAt && result !== null && (await handToManager(item, conversationId, row, result))) return;
    await needsYou(deps, item, {
      reason: "review",
      text: result,
      conversationId,
      skip,
      // 봇에게 넘길 때 이미 적은 결과면 다시 적지 않는다
      ...(item.attentionText === result && result !== null ? { activity: null } : {}),
    });
  }

  /**
   * 담당 봇이 있으면 결과를 먼저 보게 한다. 에이전트가 연 서브세션이면 연 에이전트가 정리 실행으로 이미 깨어나고, 담당 봇이 스스로 한 일이면
   * 다시 볼 것이 없어 사람에게 바로 간다. 한 결과에 한 번만 — 봇이 묻고 답을 받은 뒤 같은 결과로 또 깨우지 않는다
   */
  async function handToManager(
    item: BoardItem,
    conversationId: string,
    closed: { closedAt: Date | null; openedBy: string },
    result: string,
  ): Promise<boolean> {
    const { managerAgentId } = await boardById(db, item.boardId);
    if (managerAgentId === null || managerAgentId === item.assigneeId) return false;
    if (item.status !== "in_progress" || closed.openedBy !== "user" || closed.closedAt === null) return false;
    const woken = await one(
      db
        .select({ id: boardWakes.id })
        .from(boardWakes)
        .where(
          and(
            eq(boardWakes.conversationId, conversationId),
            eq(boardWakes.kind, "result"),
            gte(boardWakes.createdAt, closed.closedAt),
          ),
        )
        .limit(1),
    );
    if (woken) return false;
    const next = await apply(deps, item, { attentionText: result, evidenceLostAt: null }, { kind: "review" });
    await insertWake(deps, next, { kind: "result", conversationId });
    return true;
  }

  /** 마지막 실행의 글이 부른 사람 — 그 사람에게는 멘션 알림이 이미 갔다 */
  async function mentionedAtEnd(conversationId: string): Promise<string[]> {
    const end = await endOf(deps, conversationId);
    return end.asked ? end.notified : [];
  }

  async function judge(itemId: string): Promise<void> {
    const item = await getItem(db, itemId);
    if (!item || item.assigneeType === "user") return;
    if (item.status !== "in_progress" && item.status !== "needs_you") return;
    // 질문이 열려 있으면 다른 일이 돌아도 「질문」이다
    if (await openQuestion(db, item.id)) return;
    const current = currentConversation(await linksOf(db, item.id));
    if (current === undefined) return judgeAlone(item);
    if (
      (await workingConversations(db, [current])).size > 0 ||
      (item.status === "in_progress" && (await hasLiveWake(db, item.id)))
    ) {
      if (item.status === "needs_you")
        await apply(deps, item, { ...SETTLED, status: "in_progress" }, { kind: "resumed" });
      else if (item.evidenceLostAt !== null) await markLost(item, null);
      return;
    }
    if (item.status !== "in_progress") return;
    const c = await one(
      db
        .select({ closedAt: conversations.closedAt, notifiedAt: conversations.attentionNotifiedAt })
        .from(conversations)
        .where(eq(conversations.id, current)),
    );
    if (!c || c.closedAt !== null) return settleClosed(item, current);
    const now = nowOf(deps);
    const waited =
      item.evidenceLostAt !== null && now.getTime() - item.evidenceLostAt.getTime() >= BOARD_STALL_MS;
    // 서브세션이 정식으로 「확인 필요」가 됐을 때만 바로 옮긴다 — 백그라운드 작업이 끝난 틈과 서버를 막 띄운 때를 그쪽이 가려 준다
    if (!waited && c.notifiedAt === null)
      return item.evidenceLostAt === null ? markLost(item, now) : undefined;
    const end = await endOf(deps, current);
    if (end.asked)
      return needsYou(deps, item, {
        reason: "question",
        text: end.text,
        conversationId: current,
        skip: end.notified,
      });
    if (waited) return needsYou(deps, item, { reason: "stalled", text: end.text, conversationId: current });
    if (item.evidenceLostAt === null) await markLost(item, now);
  }

  /** 맡긴 서브세션이 없는 항목 — 깨어난 봇의 실행만이 증거다. 그것이 없으면 여기 있을 까닭이 없다 */
  async function judgeAlone(item: BoardItem): Promise<void> {
    if (item.status !== "in_progress" || (await hasLiveWake(db, item.id))) return;
    const now = nowOf(deps);
    if (item.evidenceLostAt === null) return markLost(item, now);
    if (now.getTime() - item.evidenceLostAt.getTime() >= BOARD_STALL_MS)
      await needsYou(deps, item, { reason: "stalled", text: STALLED_NO_RUN });
  }

  /**
   * 사람이 서브세션에서 새로 시켰다 — 답이나 기다리던 것을 그 자리에서 말한 것이다. 남은 질문과 깨우기를 거두고 진행 중으로 돌린다. 그
   * 실행이 묻거나 멈추면 다시 판정한다
   */
  async function resumeByPerson(item: BoardItem, run: RunState): Promise<void> {
    if (!canMove("resume", item.status)) return;
    if (item.status !== "waiting" && !(await openQuestion(db, item.id))) return;
    if (currentConversation(await linksOf(db, item.id)) !== run.conversationId) return;
    const kind = (await getRun(db, run.id))?.triggerKind;
    if (kind === undefined || !PERSON_RUNS.has(kind) || (await getRunRequestedBy(db, run.id)) === null)
      return;
    await apply(deps, item, { ...SETTLED, status: "in_progress" }, { kind: "resumed" });
  }

  /** 세기 시작하거나 그만둔다 — 화면에 보이지 않는 값이라 기록도 알림도 없다 */
  async function markLost(item: BoardItem, at: Date | null): Promise<void> {
    await db.update(boardItems).set({ evidenceLostAt: at }).where(eq(boardItems.id, item.id));
  }

  return {
    settleClosed,
    async onRunState(run) {
      await guarded("board run state failed", async () => {
        const waiting = run.status === "awaiting_approval";
        const ended = TERMINAL_STATUSES.has(run.status);
        const approvalChanged = waiting !== awaiting.has(run.id);
        if (!approvalChanged && !ended && seen.has(run.id)) return;
        if (ended) seen.delete(run.id);
        else seen.add(run.id);
        const item = await itemAbove(run.conversationId);
        if (!item) return;
        if (waiting) awaiting.add(run.id);
        else awaiting.delete(run.id);
        if (run.status === "queued") await resumeByPerson(item, run);
        await judge(item.id);
        if (approvalChanged) await boardChanged(deps, item);
      });
    },
    async onAttention(conversationId) {
      await guarded("board attention failed", async () => {
        const item = await itemAbove(conversationId);
        if (item) await judge(item.id);
      });
    },
    async onConversation(conversation) {
      if (conversation.subsession === undefined) return;
      await guarded("board conversation failed", async () => {
        const item = await itemOfConversation(db, conversation.id);
        if (item && conversation.closedAt !== undefined) await settleClosed(item, conversation.id);
        else if (item) await judge(item.id);
      });
    },
    async tick() {
      await db.section(async () => {
        const items = await itemsInProgress(db);
        const working = await workingConversations(
          db,
          [...items.values()].filter((c) => c !== undefined),
        );
        const marked = new Set(await countingItems());
        for (const [id, current] of items) {
          // 일하는 항목은 여기서 끝난다 — 항목이 많아도 질의가 늘지 않는다
          if (current !== undefined && working.has(current) && !marked.has(id)) continue;
          await guarded("board item check failed", () => judge(id));
        }
      });
    },
  };

  async function countingItems(): Promise<string[]> {
    return (
      await db
        .select({ id: boardItems.id })
        .from(boardItems)
        .where(and(eq(boardItems.status, "in_progress"), isNotNull(boardItems.evidenceLostAt)))
    ).map((r) => r.id);
  }
}
