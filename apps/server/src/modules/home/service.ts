import {
  HOME_APPROVAL_LIMIT,
  type HomeApprovals,
  RECENT_CONVERSATION_LIMIT,
  type RecentConversations,
} from "@dodok/shared";
import { and, asc, desc, eq, getTableColumns, gt, isNotNull, isNull } from "drizzle-orm";
import { readableChannelSql } from "../../auth/channel-access";
import { roleOf } from "../../auth/roles";
import type { DbOrTx } from "../../db/client";
import { approvals, channels, conversations } from "../../db/schema";
import { approvalJudge } from "../approvals/deciders";
import { rowToApproval } from "../approvals/store";

// 홈 — 읽는 사람의 범위는 readableChannelSql, 결정할 수 있는가는 approvalJudge 가 정한다. 여기에 판정을 더하지 않는다

/**
 * 이 사람이 지금 결정할 수 있는 승인. 결정은 wire `approval.resolve` 하나로 하고, 누를 때 같은 판정을 다시 한다 — 이 목록은 무엇을 보일지만
 * 정한다. 결정할 수 없는 것은 개수에도 넣지 않는다
 */
export async function decidableApprovals(
  db: DbOrTx,
  workspaceId: string,
  userId: string,
  now: Date,
): Promise<HomeApprovals> {
  const who = { id: userId, role: await roleOf(db, workspaceId, userId) };
  const rows = await db
    .select({
      approval: getTableColumns(approvals),
      channel: { id: channels.id, kind: channels.kind, dmOwnerId: channels.dmOwnerId },
      title: conversations.title,
    })
    .from(approvals)
    .innerJoin(channels, eq(channels.id, approvals.channelId))
    .innerJoin(conversations, eq(conversations.id, approvals.conversationId))
    .where(
      and(
        readableChannelSql(userId),
        isNull(channels.archivedAt),
        eq(approvals.status, "pending"),
        gt(approvals.expiresAt, now),
      ),
    )
    .orderBy(asc(approvals.expiresAt), asc(approvals.id));
  const mine: typeof rows = [];
  for (const row of rows)
    if ((await approvalJudge(db, row.approval, row.channel))(who) === null) mine.push(row);
  return {
    data: mine
      .slice(0, HOME_APPROVAL_LIMIT)
      .map((row) => ({ approval: rowToApproval(row.approval), conversationTitle: row.title })),
    total: mine.length,
  };
}

export async function recentConversations(db: DbOrTx, userId: string): Promise<RecentConversations> {
  const rows = await db
    .select({
      id: conversations.id,
      channelId: conversations.channelId,
      title: conversations.title,
      lastMessageAt: conversations.lastMessageAt,
    })
    .from(conversations)
    .innerJoin(channels, eq(channels.id, conversations.channelId))
    .where(
      and(
        readableChannelSql(userId),
        isNull(channels.archivedAt),
        isNull(conversations.hiddenAt),
        isNull(conversations.closedAt),
        isNull(conversations.parentConversationId),
        isNotNull(conversations.lastMessageAt),
      ),
    )
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(RECENT_CONVERSATION_LIMIT);
  return { data: rows.map((r) => ({ ...r, lastMessageAt: r.lastMessageAt!.toISOString() })) };
}
