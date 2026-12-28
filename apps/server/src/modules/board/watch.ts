import { BOARD_LIMITS, type BoardAttentionReason, type Conversation, type RunState } from "@dodok/shared";
import { and, desc, eq, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { one } from "../../db/client";
import {
  boardItemLinks,
  boardItems,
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
import { descendantsOf } from "../subsessions/store";
import { workingConversations } from "../subsessions/working";
import { canMove } from "./rules";
import { apply, type BoardDeps, boardChanged, nowOf, SETTLED } from "./service";
import { type BoardItem, getItem, itemOfConversation, itemsInProgress, linksOf } from "./store";

/** 도는 일이 없어지고 이만큼 지나도 이어지지 않으면 멈춘 것으로 본다 — 실행과 다음 실행 사이의 틈을 넘긴다 */
export const BOARD_STALL_MS = 2 * 60_000;
/** 진행 중인 항목을 훑는 간격 — 사건을 놓쳐도 이만큼 늦을 뿐이다 */
export const BOARD_TICK_MS = 30_000;

/** 멈춘 까닭 — 실행의 오류 코드에서. 원문은 서브세션에 있다 */
const STALLED_TEXT: Record<string, string> = {
  SERVER_RESTART: "서버가 다시 시작되어 실행이 중단됐습니다.",
  TIMEOUT: "실행 시간 제한을 넘었습니다.",
  ADAPTER_UNAVAILABLE: "에이전트의 연결이 끊겨 실행하지 못했습니다.",
  PROVIDER_AUTH: "러너의 Claude 로그인이 풀려 실행하지 못했습니다.",
};
const STALLED_OTHER = "실행이 오류로 끝났습니다.";
export const STALLED_ABORTED = "실행을 중지했습니다.";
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
  if (last.status === "aborted") return { asked: false, text: STALLED_ABORTED };
  if (last.status !== "done")
    return { asked: false, text: STALLED_TEXT[last.error?.code ?? ""] ?? STALLED_OTHER };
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

export type BoardWatch = {
  onRunState(run: RunState): Promise<void>;
  /** 서브세션이 「확인 필요」에 들어섰다 */
  onAttention(conversationId: string): Promise<void>;
  /** 서브세션이 닫혔으면 그 결과로, 아니면 상태만 다시 그리게 */
  onConversation(conversation: Conversation): Promise<void>;
  /** 진행 중인 항목을 모두 잰다 — 놓친 사건과 2분을 여기서 잡는다 */
  tick(): Promise<void>;
};

export function createBoardWatch(deps: BoardDeps & { logger: Pick<Logger, "error"> }): BoardWatch {
  const { db, bus, logger } = deps;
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

  async function needsYou(
    item: BoardItem,
    conversationId: string,
    reason: BoardAttentionReason,
    text: string | null,
    /** 이미 다른 알림을 받았거나 스스로 한 사람 */
    skip: readonly string[] = [],
  ): Promise<void> {
    if (!canMove("attention", item.status)) return;
    const next = await apply(
      deps,
      item,
      { ...SETTLED, status: "needs_you", attentionReason: reason, attentionText: text },
      { kind: reason, ...(reason === "stalled" && text !== null ? { text } : {}) },
    );
    if (next.sponsorUserId === null || skip.includes(next.sponsorUserId)) return;
    await bus.emit("board.attention", {
      channelId: next.channelId,
      itemId: next.id,
      number: next.number,
      conversationId,
      userId: next.sponsorUserId,
    });
  }

  /** 서브세션이 닫혔다 — 결과가 있으면 결과 확인으로. 그 안에서 만든 문서는 항목에 잇는다 */
  async function settleClosed(item: BoardItem, conversationId: string): Promise<void> {
    if (item.status !== "in_progress" && item.status !== "needs_you") return;
    if (item.assigneeType !== "agent") return;
    const row = await one(
      db
        .select({ result: conversations.resultText, closedBy: conversations.closedBy })
        .from(conversations)
        .where(eq(conversations.id, conversationId)),
    );
    const linked = (await linksOf(db, item.id)).flatMap((l) =>
      l.conversationId === null ? [] : [l.conversationId],
    );
    // 다시 맡긴 뒤에 앞의 서브세션을 닫았다 — 지금 맡긴 일의 결과가 아니다
    if (linked.at(-1) !== conversationId) return boardChanged(deps, item);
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
        : needsYou(item, conversationId, "stalled", STALLED_PARENT, skip);
    if (item.attentionReason === "review") return;
    await needsYou(
      item,
      conversationId,
      "review",
      row?.result == null || row.result === NO_RESULT_TEXT ? null : row.result,
      skip,
    );
  }

  /** 마지막 실행의 글이 부른 사람 — 그 사람에게는 멘션 알림이 이미 갔다 */
  async function mentionedAtEnd(conversationId: string): Promise<string[]> {
    const end = await endOf(deps, conversationId);
    return end.asked ? end.notified : [];
  }

  async function judge(itemId: string): Promise<void> {
    const item = await getItem(db, itemId);
    if (!item || item.assigneeType !== "agent") return;
    if (item.status !== "in_progress" && item.status !== "needs_you") return;
    const linked = (await linksOf(db, item.id)).flatMap((l) =>
      l.conversationId === null ? [] : [l.conversationId],
    );
    if ((await workingConversations(db, linked)).size > 0) {
      if (item.status === "needs_you")
        await apply(deps, item, { ...SETTLED, status: "in_progress" }, { kind: "resumed" });
      else if (item.evidenceLostAt !== null) await markLost(item, null);
      return;
    }
    if (item.status !== "in_progress") return;
    const current = linked.at(-1);
    if (current === undefined) return;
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
    if (end.asked) return needsYou(item, current, "question", end.text, end.notified);
    if (waited) return needsYou(item, current, "stalled", end.text);
    if (item.evidenceLostAt === null) await markLost(item, now);
  }

  /** 세기 시작하거나 그만둔다 — 화면에 보이지 않는 값이라 기록도 알림도 없다 */
  async function markLost(item: BoardItem, at: Date | null): Promise<void> {
    await db.update(boardItems).set({ evidenceLostAt: at }).where(eq(boardItems.id, item.id));
  }

  return {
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
        const working = await workingConversations(db, [...items.values()].flat());
        const marked = new Set(await countingItems());
        for (const [id, linked] of items) {
          // 일하는 항목은 여기서 끝난다 — 항목이 많아도 질의가 늘지 않는다
          if (linked.some((c) => working.has(c)) && !marked.has(id)) continue;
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
