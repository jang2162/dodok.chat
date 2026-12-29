import {
  BOARD_ACTIVITIES_MAX,
  BOARD_GROUP_PREVIEW,
  BOARD_GROUP_STATUSES,
  type Board,
  type BoardActivity,
  type BoardActivityKind,
  type BoardActor,
  BoardGroup,
  type BoardItemDetail,
  type BoardItemList,
  type BoardItemsQuery,
  type BoardItemSummary,
  type BoardLink,
  type BoardQuestionSet,
  type BoardView,
} from "@dodok/shared";
import {
  and,
  asc,
  notInArray,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { type ChannelReader, readerSql } from "../../auth/channel-access";
import { type DbOrTx, one, sole } from "../../db/client";
import {
  asUuid,
  boardItemActivities,
  boardItemLinks,
  boardItemReads,
  boardItems,
  boardQuestions,
  boards,
  boardWakes,
  channelMembers,
  channels,
  conversations,
  documents,
  messages,
  runs,
  users,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import { TERMINAL_STATUSES } from "../runs/machine";
import { treeOf } from "./trees";
import { trustedPrs } from "./pr-links";
import { ownsProjects, projectsOf } from "./project-store";
import { rowToConversation } from "../conversations/store";
import { hydrateSubsessions } from "../subsessions/store";

/**
 * 현황판 저장소(현황판 스펙 5.1). 읽는 길은 모두 `readerSql` 로 채널을 거른다 — 못 읽는 채널의 항목은 없는 항목과 같은 404 이고, 제목도
 * 수도 드러나지 않는다
 */
export type BoardRow = typeof boards.$inferSelect;
export type ItemRow = typeof boardItems.$inferSelect;
export type LinkRow = typeof boardItemLinks.$inferSelect;
export type QuestionRow = typeof boardQuestions.$inferSelect;
export type WakeRow = typeof boardWakes.$inferSelect;
/** 항목과 그 채널 */
export type BoardItem = ItemRow & { channelId: string };

export const itemNotFound = () => apiError("NOT_FOUND", "항목을 찾을 수 없습니다");

export const toBoard = (row: BoardRow): Board => ({
  id: row.id,
  channelId: row.channelId,
  conversationId: row.conversationId,
  ...(row.managerAgentId === null ? {} : { managerAgentId: row.managerAgentId }),
  selfAdd: row.selfAdd,
  scan: row.scan,
  createdAt: row.createdAt.toISOString(),
});
export const boardById = async (db: DbOrTx, id: string): Promise<BoardRow> =>
  sole(db.select().from(boards).where(eq(boards.id, id)));

export async function boardOfChannel(db: DbOrTx, channelId: string): Promise<BoardRow | undefined> {
  return one(db.select().from(boards).where(eq(boards.channelId, channelId)));
}

export async function readableBoard(db: DbOrTx, reader: ChannelReader, boardId: string): Promise<BoardRow> {
  const row = await one(
    db
      .select({ board: boards })
      .from(boards)
      .innerJoin(channels, eq(channels.id, boards.channelId))
      .where(and(eq(boards.id, boardId), readerSql(reader))),
  );
  if (!row) throw apiError("NOT_FOUND", "현황판을 찾을 수 없습니다");
  return row.board;
}

export async function readableItem(db: DbOrTx, reader: ChannelReader, itemId: string): Promise<BoardItem> {
  const row = await one(
    db
      .select({ item: boardItems, channelId: boards.channelId })
      .from(boardItems)
      .innerJoin(boards, eq(boards.id, boardItems.boardId))
      .innerJoin(channels, eq(channels.id, boards.channelId))
      .where(and(eq(boardItems.id, itemId), readerSql(reader))),
  );
  if (!row) throw itemNotFound();
  return { ...row.item, channelId: row.channelId };
}

/** 서버의 판정이 읽는 항목 — 권한을 보지 않는다. 사람이나 에이전트의 요청에 쓰지 않는다 */
export async function getItem(db: DbOrTx, itemId: string | null): Promise<BoardItem | undefined> {
  if (itemId === null) return undefined;
  const row = await one(
    db
      .select({ item: boardItems, channelId: boards.channelId })
      .from(boardItems)
      .innerJoin(boards, eq(boards.id, boardItems.boardId))
      .where(eq(boardItems.id, itemId)),
  );
  return row && { ...row.item, channelId: row.channelId };
}

export const linksOf = (db: DbOrTx, itemId: string): Promise<LinkRow[]> =>
  db
    .select()
    .from(boardItemLinks)
    .where(eq(boardItemLinks.itemId, itemId))
    .orderBy(asc(boardItemLinks.createdAt), asc(boardItemLinks.id));

const actor = (type: "user" | "agent" | null, id: string | null): BoardActor | undefined =>
  type === null || id === null ? undefined : { type, id };

/** 승인을 기다리는 항목 — 맡은 에이전트가 다시 연 서브세션의 것까지. 기다리는 실행은 적으므로 그쪽에서 위로 올라간다 */
async function awaitingApproval(
  db: DbOrTx,
  itemIds: readonly string[],
  channelIds: string[],
): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  let level = (
    await db
      .selectDistinct({ id: runs.conversationId })
      .from(runs)
      .where(and(inArray(runs.channelId, channelIds), eq(runs.status, "awaiting_approval")))
  ).map((r) => r.id);
  const all = new Set(level);
  while (level.length > 0) {
    level = (
      await db
        .select({ parent: conversations.parentConversationId })
        .from(conversations)
        .where(inArray(conversations.id, level))
    ).flatMap((r) => (r.parent === null || all.has(r.parent) ? [] : [r.parent]));
    for (const id of level) all.add(id);
  }
  if (all.size === 0) return new Set();
  return new Set(
    (
      await db
        .selectDistinct({ itemId: boardItemLinks.itemId })
        .from(boardItemLinks)
        .where(
          and(inArray(boardItemLinks.itemId, [...itemIds]), inArray(boardItemLinks.conversationId, [...all])),
        )
    ).map((r) => r.itemId),
  );
}

export const openQuestion = (db: DbOrTx, itemId: string): Promise<QuestionRow | undefined> =>
  one(
    db
      .select()
      .from(boardQuestions)
      .where(and(eq(boardQuestions.itemId, itemId), eq(boardQuestions.status, "open"))),
  );
const toQuestionSet = (q: QuestionRow): BoardQuestionSet => ({
  id: q.id,
  agentId: q.agentId,
  askedTo: q.askedTo,
  questions: q.questions,
  createdAt: q.createdAt.toISOString(),
});

/** 실행하고 있거나 곧 실행할 깨우기 — 때를 기다리는 것(due)은 아니다 */
export const liveWakeSql: SQL = or(
  eq(boardWakes.status, "started"),
  and(eq(boardWakes.status, "scheduled"), ne(boardWakes.kind, "due")),
)!;
/** `exceptMessageId` 가 부른 실행 자신의 것은 뺀다 */
export async function hasLiveWake(db: DbOrTx, itemId: string, exceptMessageId?: string): Promise<boolean> {
  const rows = await db
    .select({ messageId: boardWakes.messageId })
    .from(boardWakes)
    .where(and(eq(boardWakes.itemId, itemId), liveWakeSql));
  return rows.some((r) => exceptMessageId === undefined || r.messageId !== exceptMessageId);
}

/** 이 글로 깨어난 실행이 이 항목 때문에 돌고 있는가 */
export const isWokenBy = async (db: DbOrTx, itemId: string, messageId: string): Promise<boolean> =>
  (await one(
    db
      .select({ id: boardWakes.id })
      .from(boardWakes)
      .where(
        and(
          eq(boardWakes.itemId, itemId),
          eq(boardWakes.messageId, messageId),
          eq(boardWakes.status, "started"),
        ),
      )
      .limit(1),
  )) !== undefined;

/** 맡긴 서브세션의 닫힘을 모두 본 것으로 — 그 결과로 다시 옮기지 않는다 */
export async function markClosedSeen(db: DbOrTx, itemId: string): Promise<void> {
  await db
    .update(boardItemLinks)
    .set({
      seenClosedAt: sql`(SELECT c.closed_at FROM ${conversations} c WHERE c.org_id = ${boardItemLinks.workspaceId} AND c.id = ${boardItemLinks.conversationId})`,
    })
    .where(and(eq(boardItemLinks.itemId, itemId), isNotNull(boardItemLinks.conversationId)));
}

/** 항목을 옮긴 기록 — 댓글, 수정, 링크는 아니다 */
const MOVES = [
  "started",
  "taken",
  "asked",
  "question",
  "review",
  "stalled",
  "resumed",
  "answered",
  "resent",
  "waiting",
  "due",
  "wake_failed",
  "done",
  "canceled",
  "reopened",
] satisfies BoardActivityKind[];
/** 이 항목이 멈춘 것이 마지막 깨우기가 실패해서인가 — 그 뒤에 다시 맡기거나 이어졌으면 아니다 */
export async function failedWake(db: DbOrTx, itemId: string): Promise<WakeRow | undefined> {
  const last = await one(
    db
      .select({ kind: boardItemActivities.kind })
      .from(boardItemActivities)
      .where(and(eq(boardItemActivities.itemId, itemId), inArray(boardItemActivities.kind, MOVES)))
      .orderBy(desc(boardItemActivities.seq))
      .limit(1),
  );
  if (last?.kind !== "wake_failed") return undefined;
  const wake = await one(
    db
      .select()
      .from(boardWakes)
      .where(eq(boardWakes.itemId, itemId))
      .orderBy(desc(boardWakes.createdAt), desc(boardWakes.id))
      .limit(1),
  );
  return wake?.status === "blocked" ? wake : undefined;
}

/** 저장한 답 가운데 에이전트에게 가지 못한 것 — 마지막 깨우기가 그 답이고 막혔으며, 그 답으로 실행된 적이 없다 */
export async function unsentAnswer(db: DbOrTx, itemId: string): Promise<QuestionRow | undefined> {
  const questionId = (await failedWake(db, itemId))?.questionId;
  if (questionId == null) return undefined;
  const ran = await one(
    db
      .select({ id: runs.id })
      .from(boardWakes)
      // runId 가 아니라 보낸 글로 찾는다 — 실행을 만든 뒤 그 번호를 적기 전에 끊겼어도 실행된 것이다
      .innerJoin(runs, eq(runs.rootMessageId, boardWakes.messageId))
      .where(eq(boardWakes.questionId, questionId))
      .limit(1),
  );
  return ran ? undefined : one(db.select().from(boardQuestions).where(eq(boardQuestions.id, questionId)));
}

/** 이 사람이 아직 보지 않은 움직임이 있는 항목 — 자기가 한 일, 안 읽음이 생기기 전의 기록, 들어오기 전의 기록은 세지 않는다 */
async function unreadItems(db: DbOrTx, itemIds: string[], userId: string): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const a = boardItemActivities;
  return new Set(
    (
      await db
        .selectDistinct({ id: a.itemId })
        .from(a)
        .innerJoin(boardItems, eq(boardItems.id, a.itemId))
        .innerJoin(boards, eq(boards.id, boardItems.boardId))
        .innerJoin(users, eq(users.id, userId))
        .leftJoin(boardItemReads, and(eq(boardItemReads.itemId, a.itemId), eq(boardItemReads.userId, userId)))
        .where(
          and(
            inArray(a.itemId, itemIds),
            gte(a.createdAt, boards.readsSince),
            gte(a.createdAt, users.createdAt),
            or(isNull(a.actorId), ne(a.actorId, userId)),
            sql`${a.seq} > coalesce(${boardItemReads.seq}, 0)`,
          ),
        )
    ).map((r) => r.id),
  );
}

/** 하던 일에서 올린 것이 나온 대화의 제목. 둘러보기의 것은 현황판 세션이라 적지 않는다 */
async function originPlaces(
  db: DbOrTx,
  rows: readonly ItemRow[],
): Promise<Map<string, { conversationTitle: string }>> {
  const ids = rows.flatMap((r) => (r.origin === "self" && r.originRunId !== null ? [r.originRunId] : []));
  if (ids.length === 0) return new Map();
  return new Map(
    (
      await db
        .select({ id: runs.id, conversationTitle: conversations.title })
        .from(runs)
        .innerJoin(conversations, eq(conversations.id, runs.conversationId))
        .where(inArray(runs.id, ids))
    ).map(({ id, conversationTitle }) => [id, { conversationTitle }]),
  );
}

/** `userId` 가 없으면(사람 없이 깨어난 봇) 안 읽음을 묻지 않는다 */
export async function toSummaries(
  db: DbOrTx,
  rows: BoardItem[],
  userId: string | null,
): Promise<BoardItemSummary[]> {
  const ids = rows.map((r) => r.id);
  const asking = new Map(
    (ids.length === 0
      ? []
      : await db
          .select()
          .from(boardQuestions)
          .where(and(inArray(boardQuestions.itemId, ids), eq(boardQuestions.status, "open")))
    ).map((q) => [q.itemId, q]),
  );
  const unread = userId === null ? new Set<string>() : await unreadItems(db, ids, userId);
  const places = await originPlaces(db, rows);
  const agentItems = rows.filter((r) => r.status === "in_progress" && r.assigneeType === "agent");
  const pending = await awaitingApproval(
    db,
    agentItems.map((r) => r.id),
    [...new Set(agentItems.map((r) => r.channelId))],
  );
  return rows.map((r) => {
    const assignee = actor(r.assigneeType, r.assigneeId);
    const q = asking.get(r.id);
    return {
      id: r.id,
      boardId: r.boardId,
      channelId: r.channelId,
      number: r.number,
      title: r.title,
      status: r.status,
      ...(r.attentionReason === null ? {} : { attentionReason: r.attentionReason }),
      approvalPending: pending.has(r.id),
      ...(assignee ? { assignee } : {}),
      ...(r.sponsorUserId === null ? {} : { sponsorId: r.sponsorUserId }),
      ...(r.origin === null || r.originAgentId === null
        ? {}
        : { origin: { kind: r.origin, agentId: r.originAgentId, ...places.get(r.originRunId ?? "") } }),
      ...(r.waitingOn !== null && (r.status === "waiting" || r.status === "needs_you")
        ? { waitingOn: r.waitingOn }
        : {}),
      ...(r.status === "waiting" && r.wakeAt !== null ? { wakeAt: r.wakeAt.toISOString() } : {}),
      ...(q ? { asking: { agentId: q.agentId, count: q.questions.length, askedTo: q.askedTo } } : {}),
      unread: unread.has(r.id),
      version: r.version,
      lastActivityAt: r.lastActivityAt.toISOString(),
    };
  });
}

/** 내 차례 — 확인이 필요한데, 질문 묶음이 있으면 답할 사람이 나이고 없으면 맡긴 사람이 나다 */
export const mine = (userId: string | null): SQL<number> => {
  const me = asUuid(userId ?? "");
  const asked = sql`SELECT 1 FROM ${boardQuestions} WHERE ${boardQuestions.itemId} = ${boardItems.id} AND ${boardQuestions.status} = 'open'`;
  return sql<number>`CASE WHEN ${boardItems.status} <> 'needs_you' THEN 0 WHEN EXISTS (${asked}) THEN CASE WHEN EXISTS (${asked} AND ${boardQuestions.askedTo} @> to_jsonb(${me}::text)) THEN 1 ELSE 0 END WHEN ${boardItems.sponsorUserId} = ${me}::uuid THEN 1 ELSE 0 END`;
};

const Cursor = z.object({ mine: z.int(), at: z.int().min(0).max(8.64e15), id: z.uuid() });
export const cursorOf = (last: ItemRow, mineOf: number): string =>
  Buffer.from(JSON.stringify({ mine: mineOf, at: last.lastActivityAt.getTime(), id: last.id })).toString(
    "base64url",
  );
export function readCursor(raw: string): z.infer<typeof Cursor> {
  try {
    return Cursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  } catch {
    throw apiError("VALIDATION", "cursor가 올바르지 않습니다");
  }
}

/** 내 차례가 먼저, 그다음 최근에 움직인 순. `board` 는 읽을 수 있는 것으로 확인된 것 */
export async function listItems(
  db: DbOrTx,
  board: BoardRow,
  userId: string | null,
  q: Pick<BoardItemsQuery, "group" | "q" | "cursor" | "limit">,
): Promise<BoardItemList> {
  const needle = q.q?.normalize("NFC");
  if (needle?.includes("\0")) throw apiError("VALIDATION", "q에 NUL 문자를 사용할 수 없습니다");
  const after = q.cursor === undefined ? undefined : readCursor(q.cursor);
  const first = mine(userId);
  const rows = await db
    .select({ item: boardItems, mine: first })
    .from(boardItems)
    .where(
      and(
        eq(boardItems.boardId, board.id),
        q.group === undefined ? undefined : inArray(boardItems.status, [...BOARD_GROUP_STATUSES[q.group]]),
        needle === undefined
          ? undefined
          : sql`${boardItems.title} ILIKE ${`%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`} ESCAPE '\\'`,
        after === undefined
          ? undefined
          : sql`(${first}, ${boardItems.lastActivityAt}, ${boardItems.id}) < (${after.mine}::int, ${new Date(after.at).toISOString()}::timestamptz, ${asUuid(after.id)}::uuid)`,
      ),
    )
    .orderBy(desc(first), desc(boardItems.lastActivityAt), desc(boardItems.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    data: await toSummaries(
      db,
      page.map((r) => ({ ...r.item, channelId: board.channelId })),
      userId,
    ),
    ...(rows.length > q.limit && last ? { nextCursor: cursorOf(last.item, Number(last.mine)) } : {}),
  };
}

export async function boardView(db: DbOrTx, board: BoardRow | undefined, userId: string): Promise<BoardView> {
  const mayConnect = await ownsProjects(db, userId);
  if (!board) return { board: null, groups: [], myTurn: 0, projects: [], mayConnect };
  const counts = await db
    .select({ status: boardItems.status, n: count(), mine: sql<number>`sum(${mine(userId)})::int` })
    .from(boardItems)
    .where(eq(boardItems.boardId, board.id))
    .groupBy(boardItems.status);
  const groups: BoardView["groups"] = [];
  for (const group of BoardGroup.options) {
    const total = counts
      .filter((c) => BOARD_GROUP_STATUSES[group].includes(c.status))
      .reduce((sum, c) => sum + c.n, 0);
    if (total === 0) continue;
    const { data } = await listItems(db, board, userId, { group, limit: BOARD_GROUP_PREVIEW });
    groups.push({ group, total, items: data });
  }
  return {
    board: toBoard(board),
    groups,
    myTurn: counts.reduce((sum, c) => sum + c.mine, 0),
    projects: await projectsOf(db, board.id),
    mayConnect,
  };
}

async function toLinks(db: DbOrTx, boardId: string, rows: LinkRow[]): Promise<BoardLink[]> {
  const prs = await trustedPrs(db, boardId, rows);
  const idsOf = (key: "conversationId" | "documentId" | "messageId") =>
    rows.flatMap((r) => (r[key] === null ? [] : [r[key]]));
  const convIds = idsOf("conversationId");
  const docIds = idsOf("documentId");
  const messageIds = idsOf("messageId");
  const convs = new Map(
    (convIds.length === 0
      ? []
      : await hydrateSubsessions(
          db,
          (await db.select().from(conversations).where(inArray(conversations.id, convIds))).map(
            rowToConversation,
          ),
        )
    ).map((c) => [c.id, c]),
  );
  const docs = new Map(
    (docIds.length === 0
      ? []
      : await db
          .select({ id: documents.id, title: documents.title })
          .from(documents)
          .where(inArray(documents.id, docIds))
    ).map((d) => [d.id, d.title]),
  );
  const sources = new Map(
    (messageIds.length === 0
      ? []
      : await db
          .select({ id: messages.id, conversationId: messages.conversationId, root: messages.threadRootId })
          .from(messages)
          .where(inArray(messages.id, messageIds))
    ).map((m) => [m.id, m]),
  );
  return rows.flatMap((r): BoardLink[] => {
    if (r.conversationId !== null) {
      const c = convs.get(r.conversationId);
      return c?.subsession
        ? [
            {
              kind: "conversation",
              id: r.id,
              conversationId: c.id,
              title: c.title,
              state: c.subsession.state,
            },
          ]
        : [];
    }
    if (r.documentId !== null)
      return [{ kind: "document", id: r.id, documentId: r.documentId, title: docs.get(r.documentId) ?? "" }];
    if (r.messageId !== null) {
      const m = sources.get(r.messageId);
      return m
        ? [
            {
              kind: "message",
              id: r.id,
              messageId: m.id,
              conversationId: m.conversationId,
              ...(m.root === null ? {} : { threadRootId: m.root }),
            },
          ]
        : [];
    }
    const pr = prs.get(r);
    return [
      {
        kind: "url",
        id: r.id,
        url: r.url!,
        title: r.title ?? r.url!,
        ...(pr ? { pr } : {}),
      },
    ];
  });
}

export async function itemDetail(
  db: DbOrTx,
  item: BoardItem,
  userId: string | null,
): Promise<BoardItemDetail> {
  const recent = await db
    .select()
    .from(boardItemActivities)
    .where(eq(boardItemActivities.itemId, item.id))
    .orderBy(desc(boardItemActivities.seq))
    .limit(BOARD_ACTIVITIES_MAX);
  const activities = recent.reverse().map((a): BoardActivity => {
    const by = actor(a.actorType, a.actorId);
    return {
      seq: a.seq,
      kind: a.kind,
      ...(by ? { by } : {}),
      ...(a.body === null ? {} : { text: a.body }),
      ...(a.agentId === null ? {} : { agentId: a.agentId }),
      ...(a.forced ? { forced: true } : {}),
      createdAt: a.createdAt.toISOString(),
    };
  });
  const [summary] = await toSummaries(db, [item], userId);
  const question = await openQuestion(db, item.id);
  const tree = await treeOf(db, item, userId);
  const unsent =
    item.status === "needs_you" && item.attentionReason === "stalled"
      ? await unsentAnswer(db, item.id)
      : undefined;
  const links = await linksOf(db, item.id);
  const queued = await queuedSince(db, item, links);
  return {
    ...summary!,
    description: item.description,
    doneMeans: item.doneMeans,
    contentVersion: item.contentVersion,
    contentUpdatedBy: { type: item.contentUpdatedByType, id: item.contentUpdatedById },
    contentUpdatedAt: item.contentUpdatedAt.toISOString(),
    ...(item.attentionText === null ? {} : { attentionText: item.attentionText }),
    ...(item.result === null ? {} : { result: item.result }),
    ...(item.closeReason === null ? {} : { closeReason: item.closeReason }),
    forced: item.forced,
    ...(question ? { question: toQuestionSet(question) } : {}),
    ...(question && item.priorResult !== null ? { priorResult: item.priorResult } : {}),
    ...(unsent ? { unsentAnswer: { questionSetId: unsent.id, askedTo: unsent.askedTo } } : {}),
    links: await toLinks(db, item.boardId, links),
    ...(tree ? { tree } : {}),
    ...(queued ? { queuedSince: queued.toISOString() } : {}),
    activities,
    earlierActivities: (activities[0]?.seq ?? 1) - 1,
  };
}

/** 맡은 서브세션의 실행이 모두 아직 시작하지 않았으면, 가장 먼저 넣은 때 */
async function queuedSince(
  db: DbOrTx,
  item: BoardItem,
  links: readonly LinkRow[],
): Promise<Date | undefined> {
  const conversationId = currentConversation(links);
  if (item.status !== "in_progress" || conversationId === undefined) return undefined;
  const live = await db
    .select({ status: runs.status, at: runs.createdAt })
    .from(runs)
    .where(and(eq(runs.conversationId, conversationId), notInArray(runs.status, [...TERMINAL_STATUSES])))
    .orderBy(asc(runs.createdAt));
  return live.every((r) => r.status === "queued") ? live[0]?.at : undefined;
}

/** 이 사람이 아닌 사람이 항목의 글을 쓰거나 고친 적이 있는가 */
export async function othersWrote(db: DbOrTx, itemId: string, userId: string): Promise<boolean> {
  const row = await one(
    db
      .select({ seq: boardItemActivities.seq })
      .from(boardItemActivities)
      .where(
        and(
          eq(boardItemActivities.itemId, itemId),
          inArray(boardItemActivities.kind, ["created", "suggested", "edited"]),
          ne(boardItemActivities.actorId, userId),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

/** 지금 맡긴 서브세션 — 다시 맡기면 마지막 것이다. 앞의 것이 움직여도 항목의 상태는 바뀌지 않는다 */
export const currentConversation = (links: readonly LinkRow[]): string | undefined =>
  links.findLast((l) => l.conversationId !== null)?.conversationId ?? undefined;

const notByPerson = sql`${boardItems.assigneeType} IS DISTINCT FROM 'user'`;

/** 이 서브세션에 맡긴 항목 */
export async function itemOfConversation(db: DbOrTx, conversationId: string): Promise<BoardItem | undefined> {
  const row = await one(
    db
      .select({ itemId: boardItemLinks.itemId })
      .from(boardItemLinks)
      .where(eq(boardItemLinks.conversationId, conversationId)),
  );
  return row && getItem(db, row.itemId);
}

/** 진행 중인 항목과 지금 맡긴 서브세션 — 주기 판정이 한 번에 읽는다. 사람이 직접 하는 것은 재지 않는다 */
export async function itemsInProgress(db: DbOrTx): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  for (const r of await db
    .select({ id: boardItems.id, conversationId: boardItemLinks.conversationId })
    .from(boardItems)
    .leftJoin(
      boardItemLinks,
      and(eq(boardItemLinks.itemId, boardItems.id), isNotNull(boardItemLinks.conversationId)),
    )
    .where(and(eq(boardItems.status, "in_progress"), notByPerson))
    .orderBy(asc(boardItemLinks.createdAt), asc(boardItemLinks.id)))
    out.set(r.id, r.conversationId ?? out.get(r.id));
  return out;
}

export type NewActivity = {
  kind: BoardActivityKind;
  by?: BoardActor;
  text?: string;
  agentId?: string;
  forced?: boolean;
};

/** 기록 하나 — 상태를 바꾼 것과 같은 구역에서 */
export async function insertActivity(db: DbOrTx, itemId: string, a: NewActivity, at: Date): Promise<void> {
  const last = await one(
    db
      .select({ seq: boardItemActivities.seq })
      .from(boardItemActivities)
      .where(eq(boardItemActivities.itemId, itemId))
      .orderBy(desc(boardItemActivities.seq))
      .limit(1),
  );
  await db.insert(boardItemActivities).values({
    itemId,
    seq: (last?.seq ?? 0) + 1,
    kind: a.kind,
    actorType: a.by?.type ?? null,
    actorId: a.by?.id ?? null,
    body: a.text ?? null,
    agentId: a.agentId ?? null,
    forced: a.forced ?? false,
    createdAt: at,
  });
}

export async function updateItem(
  db: DbOrTx,
  item: BoardItem,
  patch: Partial<Omit<ItemRow, "id" | "boardId" | "workspaceId" | "version">>,
): Promise<BoardItem> {
  const row = await sole(
    db
      .update(boardItems)
      .set({ ...patch, version: item.version + 1 })
      .where(eq(boardItems.id, item.id))
      .returning(),
  );
  return { ...row, channelId: item.channelId };
}

/**
 * 사람 없이 깨어난 담당 봇의 실행인가 — 그렇다면 그 현황판. 깨울 때 남긴 글이 뿌리이고 요청한 사람이 없으면 그 실행이다: 뿌리는 추가 응답,
 * 다시 실행, 이어지는 실행이 모두 물려받으므로 이어진 실행이 권한을 더 얻지 못한다. 도는 사이 담당이나 채널에서 빠졌어도 그 실행으로 본다
 * (`manager` 가 거짓)
 */
export async function boardWakeOf(
  db: DbOrTx,
  runId: string,
): Promise<{ boardId: string; manager: boolean; kind: WakeRow["kind"] } | undefined> {
  const row = await one(
    db
      .select({
        boardId: boards.id,
        kind: boardWakes.kind,
        manager: boards.managerAgentId,
        agentId: runs.agentId,
        inChannel: channelMembers.memberId,
      })
      .from(runs)
      .innerJoin(boardWakes, eq(boardWakes.messageId, runs.rootMessageId))
      .innerJoin(boards, eq(boards.id, boardWakes.boardId))
      .leftJoin(
        channelMembers,
        and(
          eq(channelMembers.channelId, boards.channelId),
          eq(channelMembers.memberType, "agent"),
          eq(channelMembers.memberId, runs.agentId),
        ),
      )
      .where(and(eq(runs.id, runId), isNull(runs.requestedBy), ne(boardWakes.kind, "answer")))
      .limit(1),
  );
  return (
    row && {
      boardId: row.boardId,
      kind: row.kind,
      manager: row.manager === row.agentId && row.inChannel !== null,
    }
  );
}
