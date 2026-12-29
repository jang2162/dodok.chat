import {
  BOARD_PAGE_SIZE,
  type BoardItemList,
  type BoardOverview,
  type BoardOverviewGroup,
  BoardOverviewGroup as Groups,
} from "@dodok/shared";
import { and, count, desc, eq, getTableColumns, isNull, type SQL, sql } from "drizzle-orm";
import { readableChannelSql } from "../../auth/channel-access";
import { type DbOrTx, sole } from "../../db/client";
import { asUuid, boardItems, boards, channels } from "../../db/schema";
import { cursorOf, mine, readCursor, toSummaries } from "./store";

// 여러 채널의 현황(현황판 스펙 15절) — 읽을 수 있고 보관하지 않은 채널의 것만. 거르는 것은 모두 질의 안에서 한다: 뽑은 뒤에 거르면 개수와
// 쪽이 못 읽는 채널의 것을 센다

const inGroup = (group: BoardOverviewGroup, userId: string): SQL => {
  switch (group) {
    case "mine":
      return sql`${mine(userId)} = 1`;
    case "others":
      return sql`${boardItems.status} = 'needs_you' AND ${mine(userId)} = 0`;
    case "in_progress":
    case "waiting":
      return eq(boardItems.status, group);
  }
};
const scope = (group: BoardOverviewGroup, userId: string): SQL =>
  and(readableChannelSql(userId), isNull(channels.archivedAt), inGroup(group, userId))!;

async function total(db: DbOrTx, group: BoardOverviewGroup, userId: string): Promise<number> {
  return (
    await sole(
      db
        .select({ n: count() })
        .from(boardItems)
        .innerJoin(boards, eq(boards.id, boardItems.boardId))
        .innerJoin(channels, eq(channels.id, boards.channelId))
        .where(scope(group, userId)),
    )
  ).n;
}

export const myTurnTotal = (db: DbOrTx, userId: string): Promise<number> => total(db, "mine", userId);

/** 최근에 움직인 순 */
export async function overviewItems(
  db: DbOrTx,
  userId: string,
  group: BoardOverviewGroup,
  cursor?: string,
): Promise<BoardItemList> {
  const after = cursor === undefined ? undefined : readCursor(cursor);
  const rows = await db
    .select({ item: getTableColumns(boardItems), channelId: boards.channelId })
    .from(boardItems)
    .innerJoin(boards, eq(boards.id, boardItems.boardId))
    .innerJoin(channels, eq(channels.id, boards.channelId))
    .where(
      and(
        scope(group, userId),
        after === undefined
          ? undefined
          : sql`(${boardItems.lastActivityAt}, ${boardItems.id}) < (${new Date(after.at).toISOString()}::timestamptz, ${asUuid(after.id)}::uuid)`,
      ),
    )
    .orderBy(desc(boardItems.lastActivityAt), desc(boardItems.id))
    .limit(BOARD_PAGE_SIZE + 1);
  const page = rows.slice(0, BOARD_PAGE_SIZE);
  const last = page.at(-1);
  return {
    data: await toSummaries(
      db,
      page.map((r) => ({ ...r.item, channelId: r.channelId })),
      userId,
    ),
    ...(rows.length > BOARD_PAGE_SIZE && last ? { nextCursor: cursorOf(last.item, 0) } : {}),
  };
}

export async function overview(db: DbOrTx, userId: string): Promise<BoardOverview> {
  const groups: BoardOverview["groups"] = [];
  for (const group of Groups.options) {
    const { data, nextCursor } = await overviewItems(db, userId, group);
    if (data.length === 0) continue;
    groups.push({
      group,
      total: nextCursor === undefined ? data.length : await total(db, group, userId),
      items: data,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    });
  }
  return { groups };
}
