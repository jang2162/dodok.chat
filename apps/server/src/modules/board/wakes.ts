import { BOARD_LIMITS, prOfUrl, type RunState } from "@dodok/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  sql,
} from "drizzle-orm";
import { one } from "../../db/client";
import {
  boardItemActivities,
  boardItems,
  boardQuestions,
  boards,
  boardWakes,
  conversations,
  messages,
  runs,
} from "../../db/schema";
import type { Logger } from "../../logger";
import { getAgent, isAgentActive } from "../agents/service";
import { isChannelArchived } from "../channels/service";
import { sessionAgentIds } from "../conversations/invited-agents";
import { createSystemMessage, createUserMessage } from "../messages/service";
import type { RunGate } from "../ops/budget";
import { TERMINAL_STATUSES } from "../runs/machine";
import { getRun } from "../runs/store";
import { closePendingRunOf } from "../subsessions/store";
import { workingConversations } from "../subsessions/working";
import { ANSWERER_GONE, mayStillAct } from "./questions";
import { answerText, scanNotice, scanText, wakeNotice, wakeText } from "./prompts";
import {
  announceSession,
  apply,
  type BoardDeps,
  boardChanged,
  insertWake,
  needsYou,
  nowOf,
  openBoardSession,
  SETTLED,
} from "./service";
import {
  type BoardItem,
  type BoardRow,
  boardById,
  currentConversation,
  failedWake,
  getItem,
  hasLiveWake,
  insertActivity,
  linksOf,
  openQuestion,
  type QuestionRow,
  type WakeRow,
} from "./store";
import { type BoardWatch, runFailureText } from "./watch";
import { BOARD_ANSWER_MSG } from "../../auth/channel-access";

/**
 * 깨우기(현황판 2단계 계획) — 항목 때문에 에이전트를 한 번 실행하는 일. 상태를 바꾸는 구역이 한 줄을 넣고(insertWake), 실행은 그 구역이 저장된 뒤
 * 따로 세운다: 그사이 서버가 꺼져도 줄이 남는다. 한 줄은 한 번만 잡히고, 실행이 끊겨도 다시 돌리지 않는다. 끝났는데 봇이 상태를 옮기지
 * 않았으면 서버가 「확인 필요」로 옮긴다 — 어떤 끝이든 사람이 알게 된다
 */
export type BoardWakes = {
  /** 때가 된 것을 지금 실행한다. 부른 구역이 저장된 뒤에 돈다 */
  kick(): void;
  /** 때가 된 것을 모두 실행한다 — 주기와 시험이 부른다 */
  pump(): Promise<void>;
  /** 서버를 막 띄웠다 — 어댑터가 붙을 때까지(`resume`) 밀린 것을 미룬다. 그사이 사람이 새로 답한 것은 바로 실행한다 */
  hold(): void;
  resume(): void;
  onRunState(run: RunState): Promise<void>;
  /** 어긋난 줄을 맞춘다 — 옛 버전으로 되돌린 사이 항목이 옮겨 갔거나 사건을 놓친 것 */
  reconcile(): Promise<void>;
};

const FAILED = {
  disabled: "꺼져 있거나 보관된 에이전트라 실행하지 못했습니다.",
  not_member: "이 채널에 없는 에이전트라 실행하지 못했습니다.",
  archived: "보관한 채널이라 실행하지 못했습니다.",
  wake_limit: "담당 봇이 오늘 실행할 수 있는 횟수를 모두 써서 실행하지 못했습니다.",
  run_limit: "오늘 실행 한도에 도달해 실행하지 못했습니다.",
  error: "서버 오류로 실행하지 못했습니다.",
} as const;
type Failure = keyof typeof FAILED;

export function createBoardWakes(
  deps: BoardDeps & {
    enqueue: RunGate["enqueue"];
    logger: Pick<Logger, "error">;
    settleClosed: BoardWatch["settleClosed"];
  },
): BoardWakes {
  const { db, logger } = deps;
  let heldSince: Date | undefined;

  const mark = async (wake: WakeRow, patch: Partial<typeof boardWakes.$inferInsert>) => {
    await db.update(boardWakes).set(patch).where(eq(boardWakes.id, wake.id));
  };

  /** 이 현황판에서 오늘 담당 봇을 실제로 실행한 수 — 「오늘」 은 실행 한도와 같은 자리에서 끊는다 */
  async function wakesToday(boardId: string): Promise<number> {
    const now = nowOf(deps);
    const row = await one(
      db
        .select({ n: count() })
        .from(boardWakes)
        .where(
          and(
            eq(boardWakes.boardId, boardId),
            ne(boardWakes.kind, "answer"),
            isNotNull(boardWakes.runId),
            gte(boardWakes.startedAt, new Date(now.getFullYear(), now.getMonth(), now.getDate())),
          ),
        ),
    );
    return row?.n ?? 0;
  }

  async function refusal(
    agentId: string,
    channelId: string,
    conversationId: string,
  ): Promise<Failure | undefined> {
    if (await isChannelArchived(db, channelId)) return "archived";
    const agent = await getAgent(db, agentId);
    if (!agent || !isAgentActive(agent)) return "disabled";
    if (!(await sessionAgentIds(db, { channelId, conversationId })).includes(agentId)) return "not_member";
    return undefined;
  }

  /** 글을 받을 수 있는 대화 — 닫혔거나 닫는 중이면 아니다 */
  async function isOpen(conversationId: string): Promise<boolean> {
    const row = await one(
      db
        .select({ closedAt: conversations.closedAt })
        .from(conversations)
        .where(eq(conversations.id, conversationId)),
    );
    return row?.closedAt === null && (await closePendingRunOf(db, conversationId)) === undefined;
  }

  /** 현황판 세션 — 누가 닫았으면 새로 만들어 옮긴다 */
  async function boardSession(board: BoardRow): Promise<string> {
    if (await isOpen(board.conversationId)) return board.conversationId;
    const id = await openBoardSession(deps, board.channelId, board.createdBy);
    await db.update(boards).set({ conversationId: id }).where(eq(boards.id, board.id));
    await announceSession(deps, id);
    return id;
  }

  /** 다음 것 하나를 잡아 실행한다. 할 것이 없으면 false. 지나가면 그 줄은 scheduled 가 아니다 */
  async function next(): Promise<boolean> {
    let claimed: WakeRow | undefined;
    try {
      return await db.section(async () => {
        const wake = await one(
          db
            .select()
            .from(boardWakes)
            .where(
              and(
                eq(boardWakes.status, "scheduled"),
                lte(boardWakes.dueAt, nowOf(deps)),
                heldSince && and(eq(boardWakes.kind, "answer"), gte(boardWakes.createdAt, heldSince)),
              ),
            )
            .orderBy(asc(boardWakes.dueAt), asc(boardWakes.id))
            .limit(1),
        );
        if (!wake) return false;
        claimed = wake;
        await run(wake);
        return true;
      });
    } catch (err) {
      logger.error({ err, wakeId: claimed?.id }, "board wake failed");
      if (!claimed) return false;
      const { id } = claimed;
      // 구역이 되돌려졌을 수 있다 — 지금의 줄로 다시 읽어 막힌 것으로 끝낸다. 그대로 두면 끝없이 다시 잡는다
      await db.section(async () => {
        const wake = await one(db.select().from(boardWakes).where(eq(boardWakes.id, id)));
        const item = wake && (await getItem(db, wake.itemId));
        if (wake?.kind === "scan") await missScan(wake);
        else if (wake && item) await fail(wake, item, FAILED.error);
      });
      return true;
    }
  }

  async function run(wake: WakeRow): Promise<void> {
    const { kind } = wake;
    if (kind === "scan") return runScan(wake);
    let item = await getItem(db, wake.itemId);
    if (!item || item.status !== (wake.kind === "due" ? "waiting" : "in_progress"))
      return mark(wake, { status: "canceled" });
    const board = await boardById(db, item.boardId);
    // 하나만 잡는다 — 여기서부터 이 줄은 다시 잡히지 않는다
    await mark(wake, { status: "started", startedAt: nowOf(deps) });
    if (kind === "answer") {
      const q = await one(
        db
          .select()
          .from(boardQuestions)
          .where(eq(boardQuestions.id, wake.questionId ?? "")),
      );
      if (!q) return mark(wake, { status: "canceled" });
      return runAnswer(wake, item, board, q);
    }
    if (kind === "due")
      item = await apply(
        deps,
        item,
        {
          status: "in_progress",
          wakeAt: null,
          ...(item.assigneeType === null && board.managerAgentId !== null
            ? { assigneeType: "agent" as const, assigneeId: board.managerAgentId }
            : {}),
        },
        { kind: "due", ...(item.waitingOn === null ? {} : { text: item.waitingOn }) },
      );
    // 이어받을 봇이 없다 — 사람이 확인한다. 못 한 일이 아니라 기록에 남기지 않는다
    if (board.managerAgentId === null) {
      await mark(wake, { status: "done" });
      return settle(wake, item);
    }
    const agentId = board.managerAgentId;
    const conversationId = await boardSession(board);
    const no =
      (await refusal(agentId, board.channelId, conversationId)) ??
      ((await wakesToday(board.id)) >= board.maxWakesPerDay ? "wake_limit" : undefined);
    if (no) return fail(wake, item, FAILED[no]);
    const notice = await createSystemMessage(db, deps.bus, {
      conversationId,
      kind: "info",
      bodyMd: wakeNotice(kind, item, (await getAgent(db, agentId))?.handle ?? ""),
      systemMeta: { kind: "info" },
    });
    // 보내기 전에 적는다 — 실행은 enqueue 안에서 곧바로 나가고, 그 첫 도구 호출부터 담당 봇의 권한이어야 한다
    await mark(wake, { messageId: notice.id });
    const about = kind === "result" ? item.attentionText : await waitedText(item);
    await start(wake, item, () =>
      deps.enqueue(
        {
          agentId,
          triggerKind: "interaction",
          rootMessageId: notice.id,
          relayDepth: 0,
          channelId: board.channelId,
          conversationId,
        },
        {
          notice: {
            messageId: notice.id,
            text: wakeText(kind, item, about, board.selfAdd !== "off"),
          },
          requestedBy: null,
        },
      ),
    );
  }

  /** 기다리던 것과, 그사이 끝난 PR. 제목은 남이 쓴 글이라 번호만 적는다 */
  async function waitedText(item: BoardItem): Promise<string | null> {
    const ended = (await linksOf(db, item.id)).flatMap((l) => {
      const pr = l.prState === "merged" || l.prState === "closed" ? prOfUrl(l.url ?? "") : undefined;
      return pr
        ? [`연결한 PR ${pr.number}: ${l.prState === "merged" ? "병합됨" : "병합하지 않고 닫힘"}`]
        : [];
    });
    return [item.waitingOn, ...ended].filter((x) => x !== null).join("\n") || null;
  }

  /** 둘러보기 — 항목이 없다. 실행하지 못했으면 그 볼 것은 다음 둘러보기에서 다시 새것이다 */
  async function runScan(wake: WakeRow): Promise<void> {
    const board = await boardById(db, wake.boardId);
    const signals = wake.signals ?? [];
    if (board.managerAgentId === null || board.scan === "off" || signals.length === 0)
      return mark(wake, { status: "canceled" });
    await mark(wake, { status: "started", startedAt: nowOf(deps) });
    const agentId = board.managerAgentId;
    const conversationId = await boardSession(board);
    const no =
      (await refusal(agentId, board.channelId, conversationId)) ??
      ((await wakesToday(board.id)) >= board.maxWakesPerDay ? "wake_limit" : undefined);
    if (no) return missScan(wake);
    const notice = await createSystemMessage(db, deps.bus, {
      conversationId,
      kind: "info",
      bodyMd: scanNotice(signals.length),
      systemMeta: { kind: "info" },
    });
    await mark(wake, { messageId: notice.id });
    const made = await deps.enqueue(
      {
        agentId,
        triggerKind: "interaction",
        rootMessageId: notice.id,
        relayDepth: 0,
        channelId: board.channelId,
        conversationId,
      },
      { notice: { messageId: notice.id, text: scanText(signals, nowOf(deps)) }, requestedBy: null },
    );
    if (!made) return missScan(wake);
    await mark(wake, { runId: made.id });
    const now = await getRun(db, made.id);
    if (now && TERMINAL_STATUSES.has(now.status)) await ended(wake.id, now.id);
  }
  /** 실행하지 못한 볼 것을 다시 새것으로 둔다. 실행했는데 오류로 끝난 것은 하루에 한 번만 — 늘 실패하는 실행을 되풀이하지 않는다 */
  async function missScan(wake: WakeRow): Promise<void> {
    await mark(wake, { status: "blocked" });
    const missed = new Set((wake.signals ?? []).map((s) => s.key));
    if (wake.runId !== null)
      for (const { signals } of await db
        .select({ signals: boardWakes.signals })
        .from(boardWakes)
        .where(
          and(
            eq(boardWakes.boardId, wake.boardId),
            eq(boardWakes.kind, "scan"),
            eq(boardWakes.status, "blocked"),
            isNotNull(boardWakes.runId),
            ne(boardWakes.id, wake.id),
            gte(boardWakes.createdAt, new Date(nowOf(deps).getTime() - 24 * 60 * 60_000)),
          ),
        ))
        for (const s of signals ?? []) missed.delete(s.key);
    const { scanSeen } = await boardById(db, wake.boardId);
    await db
      .update(boards)
      .set({ scanSeen: scanSeen.filter((k) => !missed.has(k)) })
      .where(eq(boards.id, wake.boardId));
  }

  /** 답은 물은 자리에서 잇는다 — 그 대화가 닫혔으면 현황판 세션에서. 답한 사람의 권한으로 돈다 */
  async function runAnswer(wake: WakeRow, item: BoardItem, board: BoardRow, q: QuestionRow): Promise<void> {
    const asked = await getRun(db, q.runId);
    const inPlace = asked !== undefined && (await isOpen(asked.conversationId));
    const conversationId = inPlace ? asked.conversationId : await boardSession(board);
    const no = await refusal(q.agentId, board.channelId, conversationId);
    if (no || q.answeredBy === null) return fail(wake, item, FAILED[no ?? "error"]);
    if (!(await mayStillAct(deps, item, q.answeredBy))) return fail(wake, item, ANSWERER_GONE);
    const threadRootId = inPlace ? asked.threadRootId : undefined;
    const handle = (await getAgent(db, q.agentId))?.handle ?? "";
    const message = await createUserMessage(db, deps.bus, {
      conversationId,
      authorId: q.answeredBy,
      bodyMd: answerText(handle, item, q, deps.appOrigin),
      mentionOnly: q.agentId,
      // 다시 보내도 글은 하나다. 앞머리는 「이 글의 링크는 답한 사람이 붙인 것이 아니다」 는 표시다(auth/channel-access.ts)
      clientMsgId: `${BOARD_ANSWER_MSG}${q.id}:${conversationId.slice(-12)}`,
      ...(threadRootId === undefined ? {} : { threadRootId }),
    });
    await mark(wake, { messageId: message.id });
    await start(wake, item, () =>
      deps.enqueue(
        {
          agentId: q.agentId,
          triggerKind: "mention",
          rootMessageId: message.id,
          relayDepth: 0,
          channelId: board.channelId,
          conversationId,
          ...(threadRootId === undefined ? {} : { threadRootId }),
        },
        { message, requestedBy: q.answeredBy },
      ),
    );
  }

  async function start(wake: WakeRow, item: BoardItem, enqueue: () => ReturnType<RunGate["enqueue"]>) {
    const made = await enqueue();
    if (!made) return fail(wake, item, FAILED.run_limit);
    await mark(wake, { runId: made.id });
    await boardChanged(deps, item);
    // 어댑터가 없으면 enqueue 안에서 이미 끝났고, 그 run.state 는 runId 를 적기 전에 지나갔다
    const now = await getRun(db, made.id);
    if (now && TERMINAL_STATUSES.has(now.status)) await ended(wake.id, now.id);
  }

  /** 실행하지 못했거나 실행이 정상으로 끝나지 않았다 — 까닭을 기록에 남기고 사람을 부른다 */
  async function fail(wake: WakeRow, item: BoardItem, text: string): Promise<void> {
    await mark(wake, { status: "blocked" });
    await insertActivity(db, item.id, { kind: "wake_failed", text }, nowOf(deps));
    await settle(wake, (await getItem(db, item.id)) ?? item, text);
  }

  async function ended(wakeId: string, runId: string): Promise<void> {
    const wake = await one(
      db
        .select()
        .from(boardWakes)
        .where(and(eq(boardWakes.id, wakeId), eq(boardWakes.status, "started"))),
    );
    const item = wake && (await getItem(db, wake.itemId));
    const done = await getRun(db, runId);
    if (wake?.kind === "scan" && done)
      // 사람이 중지했으면 그 볼 것은 그만 보겠다는 뜻이다
      return done.status === "error" ? missScan(wake) : mark(wake, { status: "done" });
    if (!wake || !item || !done) return;
    // 맡은 서브세션에서 돌던 답의 실행을 사람이 중지했다. 닫으면서 중지한 것이면 곧 그 결과가 오고, 아니면 여느 서브세션처럼 판정한다(watch.ts)
    if (
      done.status === "aborted" &&
      wake.kind === "answer" &&
      done.conversationId === currentConversation(await linksOf(db, item.id))
    ) {
      await mark(wake, { status: "done" });
      return boardChanged(deps, item);
    }
    if (done.status !== "done") return fail(wake, item, runFailureText(done));
    await mark(wake, { status: "done" });
    await settle(wake, item, undefined, runId);
  }

  /** 깨우기가 끝났다 — 봇이 상태를 옮겼으면 그대로, 아니면 사람을 부른다 */
  async function settle(wake: WakeRow, item: BoardItem, failed?: string, runId?: string): Promise<void> {
    if (item.status !== "in_progress" || (await openQuestion(db, item.id))) return boardChanged(deps, item);
    // 이 실행이 끝나기 전에 사람이 답했다 — 그 답의 실행이 이어받는다
    if (await hasLiveWake(db, item.id)) return boardChanged(deps, item);
    const links = await linksOf(db, item.id);
    const conversationId = currentConversation(links);
    // 도는 사이 맡긴 서브세션이 닫혔다 — 봇의 마지막 말이 아니라 그 결과가 항목의 결과다
    if (conversationId !== undefined) {
      const row = await one(
        db
          .select({ closedAt: conversations.closedAt })
          .from(conversations)
          .where(eq(conversations.id, conversationId)),
      );
      const seen = links.find((l) => l.conversationId === conversationId)?.seenClosedAt;
      if (row?.closedAt && row.closedAt.getTime() !== seen?.getTime())
        return deps.settleClosed(item, conversationId);
    }
    // 이 실행이 다른 에이전트에게 맡겼다 — 이제 그 서브세션이 일이다
    if (conversationId !== undefined && (await workingConversations(db, [conversationId])).size > 0)
      return boardChanged(deps, item);
    if (wake.kind === "result")
      return needsYou(deps, item, {
        reason: "review",
        // 결과가 온 것은 봇에게 넘길 때 이미 적었다(watch.ts)
        text: item.attentionText,
        activity: null,
        ...(wake.conversationId === null ? {} : { conversationId: wake.conversationId }),
      });
    if (wake.kind === "due")
      return needsYou(deps, item, {
        reason: "review",
        text: null,
        keepWaitingOn: true,
        activity: null,
        ...(conversationId === undefined ? {} : { conversationId }),
      });
    // 까닭은 fail 이 이미 적었다
    if (failed !== undefined)
      return needsYou(deps, item, { reason: "stalled", text: failed, activity: null });
    // 사람이 직접 하는 항목은 그 사람의 일로 돌아간다
    if (item.assigneeType === "user") return boardChanged(deps, item);
    const ran = runId === undefined ? undefined : await getRun(db, runId);
    // 맡은 서브세션 안에서 이어 한 것이면 그 서브세션의 판정(watch.ts)이 정한다
    if (ran && ran.conversationId === conversationId) return boardChanged(deps, item);
    return needsYou(deps, item, {
      reason: "review",
      text: runId === undefined ? null : await saidIn(runId),
      ...(ran ? { conversationId: ran.conversationId } : {}),
    });
  }

  /**
   * 실패한 답의 실행을 사람이 대화의 「다시 실행」으로 돌렸다 — 그 실행을 그 깨우기의 것으로 이어, 항목이 멈춘 채 남거나 결과가 빠지지 않게 한다
   */
  async function adopt(state: RunState): Promise<void> {
    const root = (await getRun(db, state.id))?.rootMessageId;
    if (root === undefined) return;
    const wake = await one(
      db
        .select()
        .from(boardWakes)
        .where(
          and(
            eq(boardWakes.messageId, root),
            eq(boardWakes.kind, "answer"),
            eq(boardWakes.status, "blocked"),
          ),
        )
        .orderBy(desc(boardWakes.createdAt), desc(boardWakes.id))
        .limit(1),
    );
    const item = wake && (await getItem(db, wake.itemId));
    if (!wake || item?.status !== "needs_you" || (await failedWake(db, item.id))?.id !== wake.id) return;
    await mark(wake, { status: "started", startedAt: nowOf(deps), runId: state.id });
    await apply(deps, item, { ...SETTLED, status: "in_progress" }, { kind: "resumed" });
  }

  async function saidIn(runId: string): Promise<string | null> {
    const row = await one(
      db
        .select({ body: messages.bodyMd })
        .from(messages)
        .where(and(eq(messages.runId, runId), eq(messages.kind, "normal"), isNull(messages.deletedAt)))
        .orderBy(desc(messages.seq))
        .limit(1),
    );
    return row?.body.slice(0, BOARD_LIMITS.resultMax) ?? null;
  }

  async function pump(): Promise<void> {
    while (await next());
  }

  return {
    kick: () => {
      db.follow(pump).catch((err: unknown) => logger.error({ err }, "board wakes failed"));
    },
    pump,
    hold: () => {
      heldSince = nowOf(deps);
    },
    resume: () => {
      heldSince = undefined;
    },
    async onRunState(state) {
      try {
        if (state.status === "queued") return await adopt(state);
        if (!TERMINAL_STATUSES.has(state.status)) return;
        const wake = await one(
          db
            .select({ id: boardWakes.id })
            .from(boardWakes)
            .where(and(eq(boardWakes.runId, state.id), eq(boardWakes.status, "started"))),
        );
        if (wake) await ended(wake.id, state.id);
      } catch (err) {
        logger.error({ err, runId: state.id }, "board wake end failed");
      }
    },
    async reconcile() {
      await db.section(async () => {
        // 잡았는데 실행이 없거나 이미 끝났다
        for (const { wake, run: status } of await db
          .select({ wake: boardWakes, run: runs.status })
          .from(boardWakes)
          .leftJoin(runs, eq(runs.id, boardWakes.runId))
          .where(eq(boardWakes.status, "started"))) {
          if (status !== null && !TERMINAL_STATUSES.has(status as RunState["status"])) continue;
          const item = await getItem(db, wake.itemId);
          if (wake.kind === "scan") await (wake.runId === null ? missScan(wake) : ended(wake.id, wake.runId));
          if (!item) continue;
          if (wake.runId === null) await fail(wake, item, FAILED.error);
          else await ended(wake.id, wake.runId);
        }
        // 항목이 옮겨 갔는데 남은 것
        await db
          .update(boardWakes)
          .set({ status: "canceled" })
          .where(
            and(
              eq(boardWakes.status, "scheduled"),
              inArray(
                boardWakes.itemId,
                db
                  .select({ id: boardItems.id })
                  .from(boardItems)
                  .where(
                    sql`${boardItems.status} <> CASE WHEN ${boardWakes.kind} = 'due' THEN 'waiting' ELSE 'in_progress' END`,
                  ),
              ),
            ),
          );
        await db
          .update(boardQuestions)
          .set({ status: "superseded" })
          .where(
            and(
              eq(boardQuestions.status, "open"),
              inArray(
                boardQuestions.itemId,
                db
                  .select({ id: boardItems.id })
                  .from(boardItems)
                  .where(
                    // 옛 버전에서 다시 맡긴 뒤 또 「질문」이 됐으면 그것은 이 묶음이 아니다
                    sql`NOT (${boardItems.status} = 'needs_you' AND ${boardItems.attentionReason} IS NOT DISTINCT FROM 'question') OR EXISTS (SELECT 1 FROM ${boardItemActivities} a WHERE a.org_id = ${boardItems.workspaceId} AND a.item_id = ${boardItems.id} AND a.kind IN ('started', 'question') AND a.created_at > ${boardQuestions.createdAt})`,
                  ),
              ),
            ),
          );
        // 대기 중인데 깨울 줄이 없다
        for (const { id } of await db
          .select({ id: boardItems.id })
          .from(boardItems)
          .where(
            and(
              eq(boardItems.status, "waiting"),
              notExists(
                db
                  .select({ id: boardWakes.id })
                  .from(boardWakes)
                  .where(
                    and(
                      eq(boardWakes.itemId, boardItems.id),
                      eq(boardWakes.kind, "due"),
                      inArray(boardWakes.status, ["scheduled", "started"]),
                    ),
                  ),
              ),
            ),
          )) {
          const item = await getItem(db, id);
          if (item) await insertWake(deps, item, { kind: "due", dueAt: item.wakeAt ?? nowOf(deps) });
        }
      });
    },
  };
}
