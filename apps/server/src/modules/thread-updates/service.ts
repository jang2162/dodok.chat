import { mapAsync } from "../../async";
import {
  INBOUND_THREAD_UPDATES_MAX,
  type InboundThreadUpdate,
  renderForAgent,
  THREAD_UPDATE_REPLIES_MAX,
  THREAD_UPDATE_REPLY_TEXT_MAX,
} from "@dodok/shared";
import { and, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { agentSessions, messages } from "../../db/schema.sqlite";
import { sessionParticipants } from "../conversations/invited-agents";
import { excerptOf, mentionHandles } from "../reactions/service";
import { clip, DELETED_MESSAGE_TEXT, resolveAuthors, withPlaceholder } from "../runs/context";

export type PendingThreadUpdatesQuery = {
  /** 대화 세션의 대화 — 같은 채널의 다른 세션(대화)에 달린 스레드 답글은 그 세션 몫이다 */
  conversationId: string;
  /** 세션의 thread_replies_seen_at. null 이면 실을 것이 없다 */
  since: Date | null;
};

export type PendingThreadUpdates = { updates: InboundThreadUpdate[]; omitted?: number; latestAt?: Date };

/**
 * 그 대화의 스레드들에 since 뒤로 새로 달린 normal 답글(스레드 소식 스펙 4장) — 작성자는 가리지 않는다(이 에이전트 자신 포함, T6),
 * 수정은 보지 않는다(created_at 만, T7). 새 답글이 가장 늦게 달린 스레드부터 INBOUND_THREAD_UPDATES_MAX 개를 고르고, 배열은
 * 마지막 답글 오름차순(오래된 것부터 읽히게). 밖으로 밀린 스레드는 omitted 로 센다. latestAt 은 고려한 답글 전체(밀린 스레드의
 * 것까지)의 가장 늦은 시각 — 밀린 것도 「외 N개」로 알렸으니 send 가 받아들여지면 커서를 이 시각으로 올린다
 */
export async function pendingThreadUpdatesFor(
  db: DbOrTx,
  q: PendingThreadUpdatesQuery,
): Promise<PendingThreadUpdates> {
  if (q.since === null) return { updates: [] };
  const scope = and(
    eq(messages.conversationId, q.conversationId),
    eq(messages.kind, "normal"),
    isNotNull(messages.threadRootId),
    gt(messages.createdAt, q.since),
  );
  const lastAt = sql<number>`max(${messages.createdAt})`;
  // 지운 답글은 새 답글 수에 세지 않는다(메시지 수정·삭제 스펙 5.5) — recent 에는 「(삭제된 메시지)」 한 줄로 남는다
  const all = await db
    .select({
      rootId: messages.threadRootId,
      count: sql<number>`count(*) filter (where ${messages.deletedAt} is null)`,
      lastAt,
    })
    .from(messages)
    .where(scope)
    .groupBy(messages.threadRootId)
    .orderBy(desc(lastAt), desc(sql`max(${messages.seq})`))
    .all();
  if (all.length === 0) return { updates: [] };
  // 커서는 지운 답글까지 고려한 시각으로 올린다 — 새 답글이 모두 지워진 스레드는 싣지 않지만 다시 고르지도 않게
  const latestAt = new Date(all[0]?.lastAt ?? q.since.getTime());
  const threads = all.filter((t) => t.count > 0);
  if (threads.length === 0) return { updates: [], latestAt };

  const picked = threads
    .slice(0, INBOUND_THREAD_UPDATES_MAX)
    .flatMap((t) => (t.rootId ? [{ ...t, rootId: t.rootId }] : []));
  const recentOf = new Map(
    await mapAsync(
      picked,
      async (t) =>
        [
          t.rootId,
          (
            await db
              .select({
                authorType: messages.authorType,
                authorId: messages.authorId,
                bodyMd: messages.bodyMd,
                attachments: messages.attachments,
                createdAt: messages.createdAt,
                deletedAt: messages.deletedAt,
              })
              .from(messages)
              .where(and(scope, eq(messages.threadRootId, t.rootId)))
              .orderBy(desc(messages.seq))
              .limit(THREAD_UPDATE_REPLIES_MAX)
              .all()
          ).reverse(),
        ] as const,
    ),
  );
  const roots = new Map(
    (
      await db
        .select({
          id: messages.id,
          channelId: messages.channelId,
          bodyMd: messages.bodyMd,
          mentions: messages.mentions,
          deletedAt: messages.deletedAt,
        })
        .from(messages)
        .where(
          inArray(
            messages.id,
            picked.map((t) => t.rootId),
          ),
        )
        .all()
    ).map((r) => [r.id, r]),
  );
  const channelId = [...roots.values()][0]?.channelId;
  const renderable =
    channelId === undefined
      ? []
      : await sessionParticipants(
          db,
          { channelId, conversationId: q.conversationId },
          { includeInactive: true },
        );
  const authorOf = await resolveAuthors(db, [...recentOf.values()].flat());
  const handleOf = await mentionHandles(
    db,
    [...roots.values()].flatMap((r) => [
      ...r.mentions.agents.map((id) => `a:${id}`),
      ...r.mentions.users.map((id) => `u:${id}`),
    ]),
  );

  const updates = picked
    .map((t): InboundThreadUpdate => {
      const root = roots.get(t.rootId);
      return {
        rootId: t.rootId,
        rootExcerpt: !root
          ? ""
          : root.deletedAt !== null
            ? DELETED_MESSAGE_TEXT
            : excerptOf(root.bodyMd, handleOf),
        newReplies: t.count,
        recent: (recentOf.get(t.rootId) ?? []).map((r) => ({
          author: authorOf(r),
          text:
            r.deletedAt !== null
              ? DELETED_MESSAGE_TEXT
              : clip(
                  withPlaceholder(renderForAgent(r.bodyMd, renderable), r.attachments),
                  THREAD_UPDATE_REPLY_TEXT_MAX,
                ),
          ts: r.createdAt.toISOString(),
        })),
      };
    })
    .reverse();
  const omitted = threads.length - picked.length;
  return { updates, ...(omitted > 0 ? { omitted } : {}), latestAt };
}

/** 세션의 스레드 답글 커서를 올린다 — 뒤로 가지 않는다. null 이던 행은 to 로 채운다 */
export async function advanceThreadRepliesCursor(db: DbOrTx, sessionRowId: string, to: Date): Promise<void> {
  await db
    .update(agentSessions)
    .set({ threadRepliesSeenAt: to })
    .where(
      and(
        eq(agentSessions.id, sessionRowId),
        or(
          isNull(agentSessions.threadRepliesSeenAt),
          sql`${agentSessions.threadRepliesSeenAt} < ${to.getTime()}`,
        ),
      ),
    )
    .run();
}
