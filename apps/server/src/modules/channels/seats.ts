/**
 * 비공개 채널의 자리 — 채널 관리자, 나간 뒤의 이어받기, 공개 범위 바꾸기, 아무도 남지 않은 채널(비공개 채널 스펙 6~8장). 저장과 알림을
 * 한 구역에서 한다: 바꾼 순간과 못 읽게 된 사람의 연결을 방에서 빼는 순간 사이에 다른 일이 끼지 않는다
 */
import type {
  AbandonedChannels,
  ChangeVisibilityBody,
  ChannelVisibilityInfo,
  MarkedChannels,
  TeamRole,
} from "@dodok/shared";
import { roleAtLeast } from "@dodok/shared";
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  max,
  not,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  isPlainChannel,
  isPrivateChannel,
  plainChannelSql,
  privateChannelSql,
} from "../../auth/channel-access";
import { type DbOrTx, one, sole } from "../../db/client";
import {
  attachments,
  channelMembers,
  channels,
  conversationReads,
  conversations,
  documents,
  memberships,
  messages,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import { removeLinksOfChannel, sharedInChannel } from "../documents/links";
import { archiveChannelAndNotify, type ChannelActionContext, emitMembers } from "./actions";
import {
  type ChannelRecord,
  getChannel,
  hideChannel,
  joinChannelIfAbsent,
  listMembers,
  rowToChannel,
} from "./service";

type Person = { id: string; role: TeamRole | undefined };

const seat = (channelId: string, userId: string) =>
  and(
    eq(channelMembers.channelId, channelId),
    eq(channelMembers.memberType, "user"),
    eq(channelMembers.memberId, userId),
  );

/** 활성인 사람 참여자 — 들어온 차례 */
async function activeSeats(db: DbOrTx, channelId: string): Promise<{ id: string; channelAdmin: boolean }[]> {
  return db
    .select({ id: channelMembers.memberId, channelAdmin: channelMembers.channelAdmin })
    .from(channelMembers)
    .innerJoin(memberships, eq(memberships.userId, channelMembers.memberId))
    .where(
      and(
        eq(channelMembers.channelId, channelId),
        eq(channelMembers.memberType, "user"),
        isNull(memberships.deactivatedAt),
      ),
    )
    .orderBy(asc(channelMembers.joinedAt), asc(channelMembers.id));
}

/** 활성인 채널 관리자 — 비공개 채널에만 있다 */
export const channelAdminIds = async (db: DbOrTx, channelId: string): Promise<string[]> =>
  (await activeSeats(db, channelId)).filter((s) => s.channelAdmin).map((s) => s.id);

export async function isChannelAdmin(db: DbOrTx, channel: ChannelRecord, userId: string): Promise<boolean> {
  if (!isPrivateChannel(channel)) return false;
  return (await channelAdminIds(db, channel.id)).includes(userId);
}

/** channels 행이 그 사람이 채널 관리자인 비공개 채널인가 — 부르는 사람은 활성이다(세션이 본다) */
export const channelAdminSql = (db: DbOrTx, userId: string): SQL =>
  and(
    privateChannelSql(),
    exists(
      db
        .select({ id: channelMembers.id })
        .from(channelMembers)
        .where(
          and(
            eq(channelMembers.channelId, channels.id),
            eq(channelMembers.memberType, "user"),
            eq(channelMembers.memberId, userId),
            eq(channelMembers.channelAdmin, true),
          ),
        ),
    ),
  )!;

/** 어느 비공개 채널이든 채널 관리자인가 — 자동화 화면을 열 수 있는지 */
export const managesAnyChannel = async (db: DbOrTx, userId: string): Promise<boolean> =>
  (await one(db.select({ id: channels.id }).from(channels).where(channelAdminSql(db, userId)).limit(1))) !==
  undefined;

/**
 * 그 채널의 설정을 다룰 때의 역할 — 비공개 채널의 채널 관리자는 그 채널에서만 관리자와 같다. 비공개 채널에는 워크스페이스 관리자가 한 명도
 * 없을 수 있어, 그러지 않으면 지시·보관·자동화를 아무도 고치지 못한다. 도구 승인은 이것으로 보지 않는다 — 에이전트의 DM 허용을 함께
 * 봐야 한다(approvals/deciders.ts)
 */
export async function roleInChannel(
  db: DbOrTx,
  channel: ChannelRecord,
  user: Person,
): Promise<TeamRole | undefined> {
  if (user.role === undefined || roleAtLeast(user.role, "admin")) return user.role;
  return (await isChannelAdmin(db, channel, user.id)) ? "admin" : user.role;
}

/** 내보내기 — 비공개 채널은 채널 관리자만, 나가기는 누구나. 공개 채널은 지금처럼 역할 정책이 정한다 */
export async function assertMayRemove(
  db: DbOrTx,
  channel: ChannelRecord,
  userId: string,
  memberId: string,
): Promise<void> {
  if (isPlainChannel(channel) || memberId === userId) return;
  if (!(await isChannelAdmin(db, channel, userId)))
    throw apiError("FORBIDDEN", "채널 관리자만 내보낼 수 있습니다");
}

/**
 * 사람이 빠진 뒤 — 활성인 채널 관리자가 없으면 가장 먼저 들어온 사람이 이어받고, 활성 참여자가 없으면 보관한다(볼 사람 없이 예약 실행이
 * 이어지지 않게). 비활성이 된 관리자는 이어받은 사람이 있을 때만 관리자가 아니게 된다: 혼자였으면 다시 활성화했을 때 그대로 돌아온다.
 * 이어받은 사람이 생겼으면 true
 */
export async function settleSeats(ctx: ChannelActionContext, channelId: string): Promise<boolean> {
  const channel = await getChannel(ctx.db, channelId);
  if (channel === undefined || !isPrivateChannel(channel)) return false;
  const active = await activeSeats(ctx.db, channelId);
  const [first] = active;
  if (first === undefined) {
    if (channel.archivedAt === null) await archiveChannelAndNotify(ctx, channelId, channel.workspaceId);
    return false;
  }
  if (active.some((s) => s.channelAdmin)) return false;
  await ctx.db
    .update(channelMembers)
    .set({ channelAdmin: false })
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.channelAdmin, true)));
  await ctx.db.update(channelMembers).set({ channelAdmin: true }).where(seat(channelId, first.id));
  return true;
}

/** 비활성이 된 사람이 들어 있던 비공개 채널마다 */
export async function settleSeatsOf(ctx: ChannelActionContext, userId: string): Promise<void> {
  const rows = await ctx.db
    .select({ id: channels.id })
    .from(channelMembers)
    .innerJoin(channels, eq(channels.id, channelMembers.channelId))
    .where(
      and(eq(channelMembers.memberType, "user"), eq(channelMembers.memberId, userId), privateChannelSql()),
    );
  // 이어받은 사람의 화면이 새로 고치지 않아도 채널 관리자의 것이 되게
  for (const { id } of rows) if (await settleSeats(ctx, id)) await emitMembers(ctx, id);
}

/** 이제 막 읽게 된 사람에게 앞의 글을 새 글로 세지 않는다 — 지금까지를 읽은 것으로 적는다. 앞서 읽은 자리는 뒤로 가지 않는다 */
export async function markPastRead(db: DbOrTx, channelId: string, userIds: readonly string[]): Promise<void> {
  if (userIds.length === 0) return;
  await db.execute(sql`
    INSERT INTO ${conversationReads} (org_id, user_id, conversation_id, last_read_seq, updated_at)
    SELECT v.org_id, m.user_id, v.id, v.last_seq, now()
    FROM ${conversations} v
    JOIN ${memberships} m ON m.org_id = v.org_id AND ${inArray(sql`m.user_id`, [...userIds])}
    WHERE v.channel_id = ${channelId}
    ON CONFLICT (org_id, user_id, conversation_id)
    DO UPDATE SET last_read_seq = greatest(${conversationReads}.last_read_seq, excluded.last_read_seq), updated_at = excluded.updated_at`);
}

/** 활성 멤버 모두 */
async function activePeople(db: DbOrTx, workspaceId: string): Promise<string[]> {
  return (
    await db
      .select({ id: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, workspaceId), isNull(memberships.deactivatedAt)))
  ).map((r) => r.id);
}

/** 앞 버전에서 비공개 표시만 남은 공개 채널 */
const markedSql = () => and(eq(channels.visibility, "private"), plainChannelSql())!;

const isMarked = async (db: DbOrTx, channelId: string): Promise<boolean> =>
  (await one(
    db
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.id, channelId), markedSql())),
  )) !== undefined;

/** 공개 채널의 공개 범위를 정하는 사람 — 만든 사람과 관리자 */
const mayDecide = (channel: ChannelRecord, user: Person): boolean =>
  channel.createdBy === user.id || (user.role !== undefined && roleAtLeast(user.role, "admin"));

export async function visibilityInfo(
  db: DbOrTx,
  channel: ChannelRecord,
  user: Person,
  opts: { available: boolean },
): Promise<ChannelVisibilityInfo> {
  const plain = isPlainChannel(channel);
  const count = async (query: Promise<{ n: number }[]>) => (await query)[0]?.n ?? 0;
  const n = { n: sql<number>`count(*)::int` };
  return {
    visibility: plain ? "public" : "private",
    marked: plain && (await isMarked(db, channel.id)),
    mayChange: plain
      ? opts.available && mayDecide(channel, user)
      : await isChannelAdmin(db, channel, user.id),
    participants: (await activeSeats(db, channel.id)).map((s) => s.id),
    people: (await activePeople(db, channel.workspaceId)).length,
    sharedDocuments: await sharedInChannel(db, channel.id, new Date()),
    sessions: await count(db.select(n).from(conversations).where(eq(conversations.channelId, channel.id))),
    messages: await count(
      db
        .select(n)
        .from(messages)
        .where(
          and(eq(messages.channelId, channel.id), eq(messages.kind, "normal"), isNull(messages.deletedAt)),
        ),
    ),
    files: await count(
      db
        .select(n)
        .from(attachments)
        .where(and(eq(attachments.channelId, channel.id), isNotNull(attachments.messageId))),
    ),
    documents: await count(db.select(n).from(documents).where(eq(documents.channelId, channel.id))),
  };
}

/**
 * 공개 범위 바꾸기 — 도구에는 없다(되돌릴 수 없는 공개라 사람이 화면에서만 한다). 못 읽는 채널이면 부르는 쪽이 먼저 404 를 낸다.
 * 이미 그 상태면 그대로 돌려준다
 */
export async function changeVisibility(
  ctx: ChannelActionContext,
  channel: ChannelRecord,
  user: Person,
  body: ChangeVisibilityBody,
  opts: { available: boolean },
): Promise<ChannelRecord> {
  return ctx.db.section(async () => {
    if (body.visibility === "private") {
      if (!isPlainChannel(channel)) return channel;
      if (!mayDecide(channel, user))
        throw apiError("FORBIDDEN", "채널을 만든 사람과 관리자만 비공개로 변경할 수 있습니다");
      if (!opts.available) throw apiError("VALIDATION", "비공개 채널은 아직 만들 수 없습니다");
      return close(ctx, channel, user.id, body.participants);
    }
    if (isPlainChannel(channel)) {
      if (!(await isMarked(ctx.db, channel.id))) return channel;
      if (!mayDecide(channel, user))
        throw apiError("FORBIDDEN", "채널을 만든 사람과 관리자만 선택할 수 있습니다");
      await ctx.db.update(channels).set({ visibility: "public" }).where(eq(channels.id, channel.id));
      return channel;
    }
    if (!(await isChannelAdmin(ctx.db, channel, user.id)))
      throw apiError("FORBIDDEN", "채널 관리자만 공개로 변경할 수 있습니다");
    if (body.name !== channel.name)
      throw apiError("VALIDATION", "채널 이름이 일치하지 않습니다", { field: "name" });
    return open(ctx, channel);
  });
}

/**
 * 공개 → 비공개. 창에 보인 사람만 남긴다: 창을 연 사이 글을 써서 저절로 들어온 사람도, 비활성이라 창에 없던 사람도 뺀다. 링크로 공개한
 * 문서는 멈추고 되살아나지 않는다. 도는 실행은 채널의 일이라 멈추지 않는다 — 빠진 사람이 시킨 다음 실행은 나가지 않는다(directRunBlock)
 */
async function close(
  ctx: ChannelActionContext,
  channel: ChannelRecord,
  actorId: string,
  participants: readonly string[],
): Promise<ChannelRecord> {
  const { id, workspaceId } = channel;
  const row = await ctx.db.tx(async (tx) => {
    await joinChannelIfAbsent(tx, id, actorId, new Date());
    const now = new Set((await activeSeats(tx, id)).map((s) => s.id));
    const keep = [...new Set([actorId, ...participants])];
    // 창을 연 사이 나갔거나 비활성이 됐다 — 보인 것과 다르므로 다시 보게 한다
    if (keep.some((userId) => !now.has(userId)))
      throw apiError("CONFLICT", "채널 멤버가 바뀌었습니다. 다시 확인하세요");
    await tx
      .delete(channelMembers)
      .where(
        and(
          eq(channelMembers.channelId, id),
          eq(channelMembers.memberType, "user"),
          notInArray(channelMembers.memberId, keep),
        ),
      );
    await tx.update(channelMembers).set({ channelAdmin: true }).where(seat(id, actorId));
    await removeLinksOfChannel(tx, id);
    return sole(
      tx
        .update(channels)
        .set({ kind: "private", visibility: "private" })
        .where(eq(channels.id, id))
        .returning(),
    );
  });
  const after = rowToChannel(row);
  // 못 읽게 된 사람의 연결을 먼저 뺀다 — 뒤따르는 알림이 그 사람에게 가지 않게
  const inside = new Set((await activeSeats(ctx.db, id)).map((s) => s.id));
  await ctx.bus.emit("channel.hidden", {
    channelIds: [id],
    to: (await activePeople(ctx.db, workspaceId)).filter((userId) => !inside.has(userId)),
  });
  await ctx.bus.emit("channel.updated", { channel: after });
  await ctx.bus.emit("channel.member.changed", {
    channelId: id,
    members: await listMembers(ctx.db, id),
  });
  return after;
}

/** 비공개 → 공개. 앞의 글까지 모두에게 보인다 */
async function open(ctx: ChannelActionContext, channel: ChannelRecord): Promise<ChannelRecord> {
  const { id, workspaceId } = channel;
  const inside = new Set((await activeSeats(ctx.db, id)).map((s) => s.id));
  const row = await ctx.db.tx(async (tx) => {
    await tx.update(channelMembers).set({ channelAdmin: false }).where(eq(channelMembers.channelId, id));
    // 비활성 멤버의 것도 적는다 — 다시 활성화했을 때 쏟아지지 않게
    const everyone = await tx
      .select({ id: memberships.userId })
      .from(memberships)
      .where(eq(memberships.workspaceId, workspaceId));
    await markPastRead(
      tx,
      id,
      everyone.flatMap((p) => (inside.has(p.id) ? [] : [p.id])),
    );
    return sole(
      tx
        .update(channels)
        .set({ kind: "channel", visibility: "public" })
        .where(eq(channels.id, id))
        .returning(),
    );
  });
  const after = rowToChannel(row);
  // 처음 보는 사람의 목록에 넣는다. 이미 있는 사람의 화면은 updated 가 바꾼다
  if (after.archivedAt === null) await ctx.bus.emit("channel.created", { channel: after });
  await ctx.bus.emit("channel.updated", { channel: after });
  await ctx.bus.emit("channel.member.changed", {
    channelId: id,
    members: await listMembers(ctx.db, id),
  });
  return after;
}

export async function markedChannels(db: DbOrTx, workspaceId: string, user: Person): Promise<MarkedChannels> {
  const rows = await db
    .select()
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), markedSql(), isNull(channels.hiddenAt)))
    .orderBy(asc(channels.createdAt), asc(channels.id));
  const out: MarkedChannels["channels"] = [];
  for (const channel of rows.map(rowToChannel))
    if (mayDecide(channel, user))
      out.push({
        id: channel.id,
        name: channel.name,
        participants: (await activeSeats(db, channel.id)).map((s) => s.id),
      });
  return { channels: out };
}

/** 활성 참여자가 없는 비공개 채널 */
const abandonedSql = (db: DbOrTx) =>
  and(
    privateChannelSql(),
    isNull(channels.hiddenAt),
    not(
      exists(
        db
          .select({ id: channelMembers.id })
          .from(channelMembers)
          .innerJoin(memberships, eq(memberships.userId, channelMembers.memberId))
          .where(
            and(
              eq(channelMembers.channelId, channels.id),
              eq(channelMembers.memberType, "user"),
              isNull(memberships.deactivatedAt),
            ),
          ),
      ),
    ),
  )!;

/** 이름과 참여자는 싣지 않는다 — 관리자도 비공개 채널의 이름을 보지 않는다 */
export async function abandonedChannels(db: DbOrTx, workspaceId: string): Promise<AbandonedChannels> {
  const rows = await db
    .select({ id: channels.id, createdAt: channels.createdAt })
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), abandonedSql(db)))
    .orderBy(asc(channels.createdAt), asc(channels.id));
  const out: AbandonedChannels["channels"] = [];
  for (const { id, createdAt } of rows) {
    const [seen] = await db
      .select({ n: sql<number>`count(*)::int`, last: max(messages.createdAt) })
      .from(messages)
      .where(and(eq(messages.channelId, id), isNull(messages.deletedAt)));
    out.push({
      id,
      createdAt: createdAt.toISOString(),
      lastActivityAt: seen?.last?.toISOString() ?? null,
      messages: seen?.n ?? 0,
    });
  }
  return { channels: out };
}

/** 버려진 채널을 지운다 — 지금의 「삭제」 와 같이 모두에게서 감추고 행은 남는다. 그사이 누가 다시 활성화됐으면 없는 채널과 같다 */
export async function dropAbandoned(
  ctx: ChannelActionContext,
  workspaceId: string,
  id: string,
): Promise<void> {
  await ctx.db.section(async () => {
    const row = await one(
      ctx.db
        .select({ archivedAt: channels.archivedAt })
        .from(channels)
        .where(and(eq(channels.id, id), eq(channels.workspaceId, workspaceId), abandonedSql(ctx.db))),
    );
    if (!row) throw apiError("NOT_FOUND", "channel not found");
    if (row.archivedAt === null) await archiveChannelAndNotify(ctx, id, workspaceId);
    await ctx.db.tx(async (tx) => removeLinksOfChannel(tx, id));
    await hideChannel(ctx.db, id, workspaceId);
  });
}
