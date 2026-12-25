import {
  INBOUND_MESSAGE_CHANGE_TEXT_MAX,
  INBOUND_MESSAGE_CHANGES_MAX,
  type InboundMessageChange,
  renderForAgent,
} from "@dodok/shared";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { agentSessions, messages, users } from "../../db/schema.sqlite";
import { sessionParticipants } from "../conversations/invited-agents";
import { clip, resolveAuthors } from "../runs/context";

export type PendingMessageChangesQuery = {
  /** 세션의 대화 */
  conversationId: string;
  /** 세션의 에이전트 — 그 에이전트가 쓴 글은 전달 커서와 무관하게 자기 전사에 있다 */
  agentId: string;
  /** 스레드 세션이면 그 루트 — 루트와 그 답글이 범위. 없으면 대화 최상위 */
  threadRootId: string | null;
  /** 세션의 edits_seen_at. null 이면 실을 것이 없다(부르는 쪽이 지금으로 채운다) */
  since: Date | null;
  /** 세션의 delivered_up_to(이번 런 전의 값). null 이면 이번 런이 최근 대화를 처음부터 새 본문으로 싣는다 — 알릴 것이 없다 */
  deliveredUpTo: Date | null;
  /** 이번 런의 트리거 글 — 이미 새 본문을 받는다 */
  excludeMessageId?: string;
};

export type PendingMessageChanges = { changes: InboundMessageChange[]; omitted?: number; latestAt?: Date };

/** 고친 글은 고친 시각, 지운 글은 지운 시각 — 지우기는 마지막이라(지운 글은 고칠 수 없다) 둘 중 지운 시각이 먼저다 */
const changedAt = sql<number>`coalesce(${messages.deletedAt}, ${messages.editedAt})`;

/**
 * 그 세션이 이미 받았을 수 있는 글 가운데 since 뒤로 고쳐지거나 지워진 것(메시지 수정·삭제 스펙 5.4) — 최근 INBOUND_MESSAGE_CHANGES_MAX
 * 개를 ts 오름차순으로, 밖은 omitted 로 센다. 「받았을 수 있는 글」은 그 세션 범위(대화 최상위 또는 그 스레드)의 normal 글 가운데 전달 커서
 * 이하에 만들어진 것과 그 에이전트 자신의 글이다 — 전달 커서 뒤의 남의 글은 이번 런의 최근 대화에 새 본문으로 실린다. 최근 글 20개 창
 * 밖이라 실제로 못 본 글이 섞이는 것은 받아들인다(스펙 5.4). 고친 글만 새 본문(renderForAgent, 1000자에서 자름)을 싣고 지운 글의 옛 본문은
 * 싣지 않는다(이미 비어 있다). by 는 지운 사람이 작성자가 아닐 때만. latestAt 은 고려한 것 전체(밀린 것까지)의 가장 늦은 시각 — send 가
 * 받아들여지면 커서를 이 시각으로 올린다
 */
export async function pendingMessageChangesFor(
  db: DbOrTx,
  q: PendingMessageChangesQuery,
): Promise<PendingMessageChanges> {
  if (q.since === null || q.deliveredUpTo === null) return { changes: [] };
  const scope = q.threadRootId
    ? or(eq(messages.id, q.threadRootId), eq(messages.threadRootId, q.threadRootId))
    : isNull(messages.threadRootId);
  const where = and(
    eq(messages.conversationId, q.conversationId),
    eq(messages.kind, "normal"),
    scope,
    q.excludeMessageId === undefined ? undefined : ne(messages.id, q.excludeMessageId),
    or(
      sql`${messages.createdAt} <= ${q.deliveredUpTo.getTime()}`,
      and(eq(messages.authorType, "agent"), eq(messages.authorId, q.agentId)),
    ),
    sql`${changedAt} > ${q.since.getTime()}`,
  );
  const rows = await db
    .select({
      id: messages.id,
      channelId: messages.channelId,
      authorType: messages.authorType,
      authorId: messages.authorId,
      bodyMd: messages.bodyMd,
      editedAt: messages.editedAt,
      deletedAt: messages.deletedAt,
      deletedBy: messages.deletedBy,
    })
    .from(messages)
    .where(where)
    .orderBy(desc(changedAt), desc(messages.seq))
    .limit(INBOUND_MESSAGE_CHANGES_MAX)
    .all();
  if (rows.length === 0) return { changes: [] };
  const total =
    (
      await db
        .select({ n: sql<number>`count(*)` })
        .from(messages)
        .where(where)
        .get()
    )?.n ?? rows.length;

  const authorOf = await resolveAuthors(db, rows);
  const deleters = [
    ...new Set(rows.flatMap((r) => (r.deletedBy && r.deletedBy !== r.authorId ? [r.deletedBy] : []))),
  ];
  const deleterHandle = new Map(
    deleters.length === 0
      ? []
      : (
          await db
            .select({ id: users.id, handle: users.handle })
            .from(users)
            .where(inArray(users.id, deleters))
            .all()
        ).map((u) => [u.id, u.handle]),
  );
  const channelId = rows[0]?.channelId;
  const renderable =
    channelId === undefined || rows.every((r) => r.deletedAt !== null)
      ? []
      : await sessionParticipants(
          db,
          { channelId, conversationId: q.conversationId },
          { includeInactive: true },
        );

  const changes = rows
    .map((r): InboundMessageChange => {
      const author = { handle: authorOf(r).handle };
      if (r.deletedAt !== null) {
        const by = r.deletedBy && r.deletedBy !== r.authorId ? deleterHandle.get(r.deletedBy) : undefined;
        return {
          messageId: r.id,
          kind: "deleted",
          author,
          ...(by === undefined ? {} : { by: { handle: by } }),
          ts: r.deletedAt.toISOString(),
        };
      }
      return {
        messageId: r.id,
        kind: "edited",
        author,
        ts: (r.editedAt as Date).toISOString(),
        text: clip(renderForAgent(r.bodyMd, renderable), INBOUND_MESSAGE_CHANGE_TEXT_MAX),
      };
    })
    .reverse();
  const omitted = total - rows.length;
  const first = rows[0];
  const latestAt = first ? (first.deletedAt ?? first.editedAt ?? undefined) : undefined;
  return {
    changes,
    ...(omitted > 0 ? { omitted } : {}),
    ...(latestAt === undefined ? {} : { latestAt }),
  };
}

/** 세션의 고침·지움 커서를 올린다 — 뒤로 가지 않는다. null 이던 행은 to 로 채운다 */
export async function advanceMessageChangesCursor(db: DbOrTx, sessionRowId: string, to: Date): Promise<void> {
  await db
    .update(agentSessions)
    .set({ editsSeenAt: to })
    .where(
      and(
        eq(agentSessions.id, sessionRowId),
        or(isNull(agentSessions.editsSeenAt), sql`${agentSessions.editsSeenAt} < ${to.getTime()}`),
      ),
    )
    .run();
}
