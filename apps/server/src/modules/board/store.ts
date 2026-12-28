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
  type BoardView,
} from "@dodok/shared";
import { and, asc, count, desc, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { type ChannelReader, readerSql } from "../../auth/channel-access";
import { type DbOrTx, one, sole } from "../../db/client";
import {
  asUuid,
  boardItemActivities,
  boardItemLinks,
  boardItems,
  boards,
  channels,
  conversations,
  documents,
  messages,
  runs,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import { rowToConversation } from "../conversations/store";
import { hydrateSubsessions } from "../subsessions/store";

/**
 * 현황판 저장소(현황판 스펙 5.1). 읽는 길은 모두 `readerSql` 로 채널을 거른다 — 못 읽는 채널의 항목은 없는 항목과 같은 404 이고, 제목도
 * 수도 드러나지 않는다
 */
export type BoardRow = typeof boards.$inferSelect;
export type ItemRow = typeof boardItems.$inferSelect;
export type LinkRow = typeof boardItemLinks.$inferSelect;
/** 항목과 그 채널 */
export type BoardItem = ItemRow & { channelId: string };

export const itemNotFound = () => apiError("NOT_FOUND", "항목을 찾을 수 없습니다");

export const toBoard = (row: BoardRow): Board => ({
  id: row.id,
  channelId: row.channelId,
  conversationId: row.conversationId,
  createdAt: row.createdAt.toISOString(),
});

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
export async function getItem(db: DbOrTx, itemId: string): Promise<BoardItem | undefined> {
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

async function toSummaries(db: DbOrTx, rows: BoardItem[]): Promise<BoardItemSummary[]> {
  const agentItems = rows.filter((r) => r.status === "in_progress" && r.assigneeType === "agent");
  const pending = new Set(
    agentItems.length === 0
      ? []
      : (
          await db
            .selectDistinct({ itemId: boardItemLinks.itemId })
            .from(boardItemLinks)
            .innerJoin(runs, eq(runs.conversationId, boardItemLinks.conversationId))
            .where(
              and(
                inArray(
                  boardItemLinks.itemId,
                  agentItems.map((r) => r.id),
                ),
                eq(runs.status, "awaiting_approval"),
              ),
            )
        ).map((r) => r.itemId),
  );
  return rows.map((r) => {
    const assignee = actor(r.assigneeType, r.assigneeId);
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
      version: r.version,
      lastActivityAt: r.lastActivityAt.toISOString(),
    };
  });
}

/** 내 차례 — 에이전트에게 맡긴 사람이 나이고 확인이 필요하다 */
const mine = (userId: string): SQL<number> =>
  sql<number>`CASE WHEN ${boardItems.status} = 'needs_you' AND ${boardItems.sponsorUserId} = ${asUuid(userId)}::uuid THEN 1 ELSE 0 END`;

const Cursor = z.object({ mine: z.int(), at: z.int(), id: z.uuid() });
function readCursor(raw: string): z.infer<typeof Cursor> {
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
  userId: string,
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
    ),
    ...(rows.length > q.limit && last
      ? {
          nextCursor: Buffer.from(
            JSON.stringify({
              mine: Number(last.mine),
              at: last.item.lastActivityAt.getTime(),
              id: last.item.id,
            }),
          ).toString("base64url"),
        }
      : {}),
  };
}

export async function boardView(db: DbOrTx, board: BoardRow | undefined, userId: string): Promise<BoardView> {
  if (!board) return { board: null, groups: [], myTurn: 0 };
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
  return { board: toBoard(board), groups, myTurn: counts.reduce((sum, c) => sum + c.mine, 0) };
}

async function toLinks(db: DbOrTx, rows: LinkRow[]): Promise<BoardLink[]> {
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
    return [{ kind: "url", id: r.id, url: r.url!, title: r.title ?? r.url! }];
  });
}

export async function itemDetail(db: DbOrTx, item: BoardItem): Promise<BoardItemDetail> {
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
  const [summary] = await toSummaries(db, [item]);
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
    links: await toLinks(db, await linksOf(db, item.id)),
    activities,
    earlierActivities: (activities[0]?.seq ?? 1) - 1,
  };
}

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

/** 에이전트가 맡아 진행 중인 항목과 연결된 대화 — 주기 판정이 한 번에 읽는다 */
export async function itemsInProgress(db: DbOrTx): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const r of await db
    .select({ id: boardItems.id, conversationId: boardItemLinks.conversationId })
    .from(boardItems)
    .leftJoin(
      boardItemLinks,
      and(eq(boardItemLinks.itemId, boardItems.id), isNotNull(boardItemLinks.conversationId)),
    )
    .where(and(eq(boardItems.status, "in_progress"), eq(boardItems.assigneeType, "agent"))))
    out.set(r.id, [...(out.get(r.id) ?? []), ...(r.conversationId === null ? [] : [r.conversationId])]);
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
