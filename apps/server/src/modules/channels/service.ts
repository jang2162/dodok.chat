import { mapAsync } from "../../async";
import {
  Channel,
  ChannelMember,
  type Participant,
  RelayPolicy,
  type SessionPolicy,
  TeamRole,
  ChannelKind,
} from "@dodok/shared";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import {
  assertChannelReadable,
  type ChannelReader,
  isChannelHidden,
  readerSql,
  channelLikeSql,
  isPlainChannel,
  plainChannelSql,
  readableChannelSql,
} from "../../auth/channel-access";
import { hideAllInactive, hideInactiveRow } from "../../db/hide";
import { roleOf } from "../../auth/roles";
import { type Db, type DbOrTx, one, sole } from "../../db/client";
import {
  agents,
  channelMembers,
  channels,
  conversationAgents,
  conversations,
  gateways,
  memberships,
  users,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import { parseStored } from "../../http/validate";
import type { Logger } from "../../logger";
import { agentNotArchived } from "../agents/service";
import type { Orchestrator } from "../runs/orchestrator";

type ChannelRow = typeof channels.$inferSelect;
type MemberRow = typeof channelMembers.$inferSelect;

/** 비활성이 아닌 membership — memberships 를 (left) join 한 조회에서. join 할 행이 없으면(NULL) 통과한다 */
const memberNotDeactivated = isNull(memberships.deactivatedAt);

/** 서버 안의 채널 — 종류는 DB 의 값 그대로다(StoredChannelKind). 밖으로는 toWireChannel 로만 낸다 */
const StoredChannel = Channel.extend({
  kind: z.enum([...ChannelKind.options, "private"]),
  promptRevision: z.int().min(1),
});
export type ChannelRecord = z.infer<typeof StoredChannel>;
/** 도메인 Channel + 프롬프트 리비전(스펙 3.2 [신규]) — REST 응답이 쓴다 */
export type WireChannel = Channel & { promptRevision: number };

/**
 * 밖으로 나가는 채널 — REST·실시간·제어 도구가 모두 이것을 지난다. 비공개 채널은 옛 화면도 아는 종류(`channel`)에 `private` 를 달아 낸다.
 * 일반 채널은 늘 `public` 이다: 앞 버전에서 표시만 남은 채널은 공개 채널로 다룬다
 */
export function toWireChannel(channel: ChannelRecord): WireChannel {
  const { kind } = channel;
  if (kind === "private") return { ...channel, kind: "channel", visibility: "private" };
  return { ...channel, kind, ...(isPlainChannel(channel) ? { visibility: "public" as const } : {}) };
}

export type WarnLogger = Pick<Logger, "warn">;

export type CreateChannelInput = {
  workspaceId: string;
  createdBy: string;
  name: string;
  topic?: string;
  prompt?: string;
  relayPolicy?: z.input<typeof RelayPolicy>;
  visibility?: Channel["visibility"];
};

/** null 은 값을 지운다 */
export type ChannelPatch = {
  name?: string;
  topic?: string | null;
  prompt?: string | null;
  relayPolicy?: z.input<typeof RelayPolicy>;
  visibility?: Channel["visibility"];
  sessionPolicy?: SessionPolicy;
};

export type AddMemberInput = {
  memberType: ChannelMember["memberType"];
  memberId: string;
  promptOverride?: string;
  autoRespond?: boolean;
  aliases?: string[];
};

/** null 은 promptOverride 를 지운다 */
export type AgentMemberPatch = { promptOverride?: string | null; autoRespond?: boolean; aliases?: string[] };

export function rowToChannel(row: ChannelRow): ChannelRecord {
  return parseStored(
    StoredChannel,
    {
      id: row.id,
      workspaceId: row.workspaceId,
      name: row.name,
      topic: row.topic ?? undefined,
      prompt: row.prompt ?? undefined,
      relayPolicy: row.relayPolicy,
      visibility: row.visibility,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      archivedAt: row.archivedAt?.toISOString() ?? null,
      sessionPolicy: row.sessionPolicy,
      kind: row.kind,
      dmOwnerId: row.dmOwnerId,
      dmAgentId: row.dmAgentId,
      promptRevision: row.promptRevision,
    },
    "channel",
  );
}

export function rowToMember(row: MemberRow): ChannelMember {
  return parseStored(
    ChannelMember,
    {
      id: row.id,
      channelId: row.channelId,
      memberType: row.memberType,
      memberId: row.memberId,
      promptOverride: row.promptOverride ?? undefined,
      autoRespond: row.autoRespond,
      aliases: row.aliases,
      // 사람 행만 — 0026 이전에 들어온 행이나 역할을 쓰지 않은 행(null)은 member 다
      role: row.memberType === "user" ? (row.role === "manager" ? "manager" : "member") : undefined,
      channelAdmin: row.memberType === "user" && row.channelAdmin ? true : undefined,
      joinedAt: row.joinedAt.toISOString(),
    },
    "channel member",
  );
}

/** 비공개 채널은 아직 없는 기능이라 새로 표시하지 못하게 한다. 이미 표시된 채널은 그대로 두고, 같은 값을 다시 보내는 것도 받는다 */
const privateNotYet = () =>
  apiError(
    "VALIDATION",
    "비공개 채널은 아직 만들 수 없습니다. 정해진 사람만 볼 대화는 DM이나 그룹 DM을 사용하세요",
    { field: "visibility" },
  );

/**
 * 채널을 만들고 만든 사람을 첫 멤버로 넣는다. relayPolicy 는 계약 기본값 { maxRelayTurns: 4, allowPairs: "all" }. 세션은 만들지 않는다 —
 * 첫 메시지가 만든다(채널 세션 스펙 결정 7)
 */
export async function createChannel(db: Db, input: CreateChannelInput): Promise<ChannelRecord> {
  if (input.visibility === "private") throw privateNotYet();
  const now = new Date();
  return db.tx(async (tx) => {
    const row = await sole(
      tx
        .insert(channels)
        .values({
          id: uuidv7(),
          workspaceId: input.workspaceId,
          name: input.name,
          topic: input.topic ?? null,
          prompt: input.prompt ?? null,
          relayPolicy: RelayPolicy.parse(input.relayPolicy ?? {}),
          visibility: input.visibility ?? "public",
          createdBy: input.createdBy,
          createdAt: now,
        })
        .returning(),
    );
    await tx.insert(channelMembers).values({
      id: uuidv7(),
      channelId: row.id,
      memberType: "user",
      memberId: input.createdBy,
      role: "member",
      joinedAt: now,
    });
    return rowToChannel(row);
  });
}

/** prompt·relayPolicy 가 값으로 달라지면 같은 트랜잭션에서 promptRevision += 1 */
export async function updateChannel(
  db: Db,
  id: string,
  patch: ChannelPatch,
): Promise<{ channel: ChannelRecord; promptChanged: boolean }> {
  return db.tx(async (tx) => {
    const current = await one(tx.select().from(channels).where(eq(channels.id, id)));
    if (!current) throw apiError("NOT_FOUND", "channel not found");
    // 공개 범위는 여기서 바꾸지 않는다. 지금과 같은 값(밖에 보이는 것)은 다시 보낸 것으로 보고 넘긴다
    if (patch.visibility === "private" && isPlainChannel(current) && current.visibility !== "private")
      throw privateNotYet();
    if (patch.visibility === "public" && !isPlainChannel(current))
      throw apiError("VALIDATION", "비공개 채널을 공개로 바꿀 수 없습니다", { field: "visibility" });
    const set: PgUpdateSetSource<typeof channels> = {};
    let promptChanged = false;
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.topic !== undefined) set.topic = patch.topic;
    if (patch.sessionPolicy !== undefined) set.sessionPolicy = patch.sessionPolicy;
    if (patch.prompt !== undefined) {
      set.prompt = patch.prompt;
      if (patch.prompt !== current.prompt) promptChanged = true;
    }
    if (patch.relayPolicy !== undefined) {
      const next = RelayPolicy.parse(patch.relayPolicy);
      set.relayPolicy = next;
      const before = RelayPolicy.parse(current.relayPolicy);
      if (JSON.stringify(next) !== JSON.stringify(before)) promptChanged = true;
    }
    if (promptChanged) set.promptRevision = sql`${channels.promptRevision} + 1`;
    if (Object.keys(set).length === 0) return { channel: rowToChannel(current), promptChanged };
    const row = await one(tx.update(channels).set(set).where(eq(channels.id, id)).returning());
    if (!row) throw apiError("NOT_FOUND", "channel not found");
    return { channel: rowToChannel(row), promptChanged };
  });
}

/**
 * 기본은 살아 있는 채널만, archived 면 보관한 채널만(채널 보관 스펙 「채널 보관」 절의 API). reader 가 읽을 수 있는
 * 채널만 준다. DM 과 그룹 DM 은 dms 를 켤 때만(제어 도구 list_channels — REST 는 따로 받는다)
 */
export async function listChannels(
  db: DbOrTx,
  workspaceId: string,
  opts: { archived?: boolean; reader: ChannelReader; dms?: boolean },
): Promise<ChannelRecord[]> {
  return (
    await db
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.workspaceId, workspaceId),
          opts.archived ? isNotNull(channels.archivedAt) : isNull(channels.archivedAt),
          // 목록에서 지운 채널은 어느 목록에도 없다(비활성 항목 숨김 스펙 4.3)
          isNull(channels.hiddenAt),
          readerSql(opts.reader),
          opts.dms ? undefined : channelLikeSql(),
        ),
      )
      .orderBy(asc(channels.createdAt), asc(channels.id))
  ).map(rowToChannel);
}

/** workspaceId 를 주면 그 워크스페이스 것만 찾는다(REST·wire 는 항상 준다). */
export async function getChannel(
  db: DbOrTx,
  id: string,
  workspaceId?: string,
): Promise<ChannelRecord | undefined> {
  const row = await one(
    db
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.id, id),
          workspaceId === undefined ? undefined : eq(channels.workspaceId, workspaceId),
        ),
      ),
  );
  return row ? rowToChannel(row) : undefined;
}

/**
 * 사람(또는 사람이 시킨 일)이 채널 하나를 읽거나 바꾸기 전에 — 없거나 그 사람이 읽을 수 없으면(남의 DM) 같은 404. 역할 정책·
 * assertChannelWritable 보다 먼저 부른다(auth/channel-access.ts). 제어 도구 주체는 좁힌 범위(SQL)를 넘긴다 — 조회가 판정한다
 */
export async function loadReadableChannel(
  db: DbOrTx,
  id: string,
  workspaceId: string,
  reader: ChannelReader,
): Promise<ChannelRecord> {
  // 조회가 먼저 거른다 — 못 읽는 행(모르는 kind 포함)은 계약 파싱(rowToChannel)에 닿기 전에 없는 채널이 된다
  const row = await one(
    db
      .select()
      .from(channels)
      .where(and(eq(channels.id, id), eq(channels.workspaceId, workspaceId), readerSql(reader))),
  );
  if (!row) throw apiError("NOT_FOUND", "channel not found");
  const channel = rowToChannel(row);
  if (typeof reader === "string") await assertChannelReadable(db, channel, reader);
  return channel;
}

/**
 * 쓰기 전에 부르는 채널 검사(계획 판정 PC1) — 없으면 404, 보관했으면 409 CHANNEL_ARCHIVED. 보관한 채널에서 막는 쓰기(보내기·카드
 * 상호작용·채널 수정·멤버·첨부 올리기)가 모두 이 한 함수를 지난다. workspaceId 를 주면 그 워크스페이스 것만 찾는다
 */
export async function assertChannelWritable(
  db: DbOrTx,
  channelId: string,
  workspaceId?: string,
): Promise<ChannelRecord> {
  const channel = await getChannel(db, channelId, workspaceId);
  // 목록에서 지운 채널은 없는 채널과 같다(비활성 항목 숨김 스펙 4.3) — 보관 409 보다 먼저
  if (!channel || (await isChannelHidden(db, channelId))) throw apiError("NOT_FOUND", "channel not found");
  if (channel.archivedAt !== null) throw apiError("CHANNEL_ARCHIVED", "보관된 채널입니다");
  return channel;
}

/** 보관한 채널인가 — 런 관문·늦은 정본·푸시처럼 던지지 않고 가르는 자리가 쓴다. 없는 채널은 false */
export async function isChannelArchived(db: DbOrTx, channelId: string): Promise<boolean> {
  const row = await one(
    db.select({ archivedAt: channels.archivedAt }).from(channels).where(eq(channels.id, channelId)),
  );
  return row?.archivedAt != null;
}

export type ArchiveChannelDeps = {
  db: Db;
  /** 사람 「중지」와 같은 길(run.abort) — 진행 런은 어댑터에 중단을 보내고, 대기 런은 보내지 않고 닫는다. 걸린 승인은 cancelled 로 닫힌다 */
  orchestrator: Pick<Orchestrator, "activeRuns" | "abort">;
};

/**
 * 보관(채널 보관 스펙 「보관할 때 서버가 하는 일」 절) — archived_at 을 쓰고 그 채널의 열린 런을 멈춘다. 이미 보관했으면 그대로(멱등),
 * 메시지·스레드·멤버·세션·첨부는 남는다. 새 런은 런 관문이 막는다(ops/budget.ts) — 쓰기가 끝난 뒤 들어온 멘션은 런을 만들지 않고, 쓰기
 * 전에 만든 런은 아래 훑기가 닫는다. 대기 런을 보내지 않는 것은 에이전트 보관(agents/service.ts archiveAgent)과 같이 두 겹이다 — 훑기는
 * 대기 런(뒤)부터 거꾸로 닫아 pump 가 꺼낼 런을 남기지 않고, 그래도 꺼낸 런은 디스패치 가드(runs/orchestrator.ts dispatch)가 보관을 보고
 * 보내지 않은 채 닫는다
 */
export async function archiveChannel(
  deps: ArchiveChannelDeps,
  id: string,
  workspaceId: string,
): Promise<ChannelRecord> {
  const { db } = deps;
  const row = await one(
    db
      .update(channels)
      .set({ archivedAt: new Date() })
      .where(and(eq(channels.id, id), eq(channels.workspaceId, workspaceId), isNull(channels.archivedAt)))
      .returning(),
  );
  const current = row ? rowToChannel(row) : await getChannel(db, id, workspaceId);
  if (!current) throw apiError("NOT_FOUND", "channel not found");
  for (const run of (await deps.orchestrator.activeRuns(id)).reverse()) await deps.orchestrator.abort(run.id);
  return current;
}

/**
 * 보관 해제 — archived_at 을 비운다. 살아 있으면 그대로. 멤버·세션이 그대로라 다음 멘션은 같은 세션으로 이어 답한다. 목록에서 지운
 * 채널은 없는 채널과 같다 — 되살릴 길이 없다(비활성 항목 숨김 스펙 4.2)
 */
export async function unarchiveChannel(db: DbOrTx, id: string, workspaceId: string): Promise<ChannelRecord> {
  const row = await one(
    db
      .update(channels)
      .set({ archivedAt: null })
      .where(and(eq(channels.id, id), eq(channels.workspaceId, workspaceId), isNull(channels.hiddenAt)))
      .returning(),
  );
  if (!row) throw apiError("NOT_FOUND", "channel not found");
  return rowToChannel(row);
}

/** 보관한 채널 하나를 목록에서 지운다(비활성 항목 숨김 스펙 4.2) — 살아 있으면 409, 없거나 DM·direct 면 404 */
export async function hideChannel(db: DbOrTx, id: string, workspaceId: string): Promise<void> {
  await hideInactiveRow(
    db,
    channels,
    channels.archivedAt,
    and(eq(channels.id, id), eq(channels.workspaceId, workspaceId), channelLikeSql())!,
    "channel not found",
  );
}

/**
 * 보관한 채널 가운데 그 사람이 읽을 수 있는 것을 모두 목록에서 지운다 — 지운 채널(알림·룸 비우기가 쓴다). 고르기와 지우기는 같은 구역이라
 * 그 사이에 보관이 바뀌지 않는다
 */
export async function hideArchivedChannels(
  db: DbOrTx,
  workspaceId: string,
  userId: string,
): Promise<{ id: string; kind: string }[]> {
  const found = await db
    .select({ id: channels.id, kind: channels.kind })
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        channelLikeSql(),
        readableChannelSql(userId),
        isNotNull(channels.archivedAt),
      ),
    );
  if (found.length > 0)
    await hideAllInactive(
      db,
      channels,
      channels.archivedAt,
      inArray(
        channels.id,
        found.map((c) => c.id),
      ),
    );
  return found;
}

/** 멤버는 채널과 같은 워크스페이스의 사용자(membership 이 있는)·에이전트여야 한다. autoRespond=true 가 둘 이상이 되면 저장하고 경고한다. */
export async function addMember(
  db: Db,
  channelId: string,
  input: AddMemberInput,
  logger: WarnLogger,
): Promise<ChannelMember> {
  const member = await db.tx(async (tx) => {
    const channel = await one(
      tx.select({ workspaceId: channels.workspaceId }).from(channels).where(eq(channels.id, channelId)),
    );
    if (!channel) throw apiError("NOT_FOUND", "channel not found");
    if (input.memberType === "user") {
      if (input.promptOverride !== undefined || input.autoRespond || (input.aliases?.length ?? 0) > 0) {
        throw apiError(
          "VALIDATION",
          "promptOverride, autoRespond, aliases는 에이전트 멤버에만 지정할 수 있습니다",
        );
      }
      const user = await one(
        tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, input.memberId), eq(users.workspaceId, channel.workspaceId))),
      );
      // membership 이 없거나 비활성인 사람은 넣지 않는다(roleOf)
      if (!user || !(await roleOf(tx, channel.workspaceId, input.memberId)))
        throw apiError("NOT_FOUND", "user not found");
    } else {
      const agent = await one(
        tx
          .select({ id: agents.id, archivedAt: agents.archivedAt })
          .from(agents)
          .where(and(eq(agents.id, input.memberId), eq(agents.workspaceId, channel.workspaceId))),
      );
      if (!agent) throw apiError("NOT_FOUND", "agent not found");
      if (agent.archivedAt !== null)
        throw apiError("AGENT_ARCHIVED", "삭제된 에이전트입니다", { agentId: agent.id });
    }
    const existing = await one(
      tx
        .select({ id: channelMembers.id })
        .from(channelMembers)
        .where(
          and(
            eq(channelMembers.channelId, channelId),
            eq(channelMembers.memberType, input.memberType),
            eq(channelMembers.memberId, input.memberId),
          ),
        ),
    );
    if (existing) throw apiError("CONFLICT", "이미 채널 멤버입니다");
    const row = await sole(
      tx
        .insert(channelMembers)
        .values({
          id: uuidv7(),
          channelId,
          memberType: input.memberType,
          memberId: input.memberId,
          promptOverride: input.promptOverride ?? null,
          autoRespond: input.autoRespond ?? false,
          aliases: input.aliases ?? [],
          role: input.memberType === "user" ? "member" : null,
          joinedAt: new Date(),
        })
        .returning(),
    );
    return rowToMember(row);
  });
  if (member.autoRespond) await warnIfManyAutoRespond(db, channelId, logger);
  return member;
}

/** promptOverride 가 값으로 달라지면 같은 트랜잭션에서 채널 promptRevision += 1 */
export async function updateAgentMember(
  db: Db,
  channelId: string,
  memberId: string,
  patch: AgentMemberPatch,
  logger: WarnLogger,
): Promise<{ member: ChannelMember; promptChanged: boolean }> {
  const result = await db.tx(async (tx) => {
    const where = and(
      eq(channelMembers.channelId, channelId),
      eq(channelMembers.memberType, "agent"),
      eq(channelMembers.memberId, memberId),
    );
    const current = await one(tx.select().from(channelMembers).where(where));
    if (!current) throw apiError("NOT_FOUND", "agent member not found");
    const set: PgUpdateSetSource<typeof channelMembers> = {};
    let promptChanged = false;
    if (patch.promptOverride !== undefined) {
      set.promptOverride = patch.promptOverride;
      if (patch.promptOverride !== current.promptOverride) promptChanged = true;
    }
    if (patch.autoRespond !== undefined) set.autoRespond = patch.autoRespond;
    if (patch.aliases !== undefined) set.aliases = patch.aliases;
    if (promptChanged) {
      await tx
        .update(channels)
        .set({ promptRevision: sql`${channels.promptRevision} + 1` })
        .where(eq(channels.id, channelId));
    }
    if (Object.keys(set).length === 0) return { member: rowToMember(current), promptChanged };
    const row = await one(tx.update(channelMembers).set(set).where(where).returning());
    if (!row) throw apiError("NOT_FOUND", "agent member not found");
    return { member: rowToMember(row), promptChanged };
  });
  if (patch.autoRespond === true) await warnIfManyAutoRespond(db, channelId, logger);
  return result;
}

/** memberId 는 사용자 또는 에이전트 id */
export async function removeMember(
  db: DbOrTx,
  channelId: string,
  memberId: string,
): Promise<{ memberType: string; memberId: string }> {
  const removed = await one(
    db
      .delete(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberId, memberId)))
      .returning({ memberType: channelMembers.memberType, memberId: channelMembers.memberId }),
  );
  if (!removed) throw apiError("NOT_FOUND", "member not found");
  return removed;
}

/** 사람이 채널에 없으면 넣고 true(호출자가 channel.member.changed 를 낸다). 이미 있으면 false(팀 스펙 「채널 참여」 절) */
export async function joinChannelIfAbsent(
  tx: DbOrTx,
  channelId: string,
  userId: string,
  now: Date,
): Promise<boolean> {
  const inserted = await tx
    .insert(channelMembers)
    .values({ id: uuidv7(), channelId, memberType: "user", memberId: userId, role: "member", joinedAt: now })
    .onConflictDoNothing({
      target: [
        channelMembers.workspaceId,
        channelMembers.channelId,
        channelMembers.memberType,
        channelMembers.memberId,
      ],
    })
    .returning({ id: channelMembers.id });
  return inserted.length > 0;
}

/**
 * 그 사람이 그 채널의 세션 관리자인가(channel_members.role = manager — 채널 세션 계획 판정 PS8). 비활성 멤버는 부르는 쪽의 역할 판정
 * (roleOf)이 먼저 막는다
 */
export async function isSessionManager(db: DbOrTx, channelId: string, userId: string): Promise<boolean> {
  return !!(await one(
    db
      .select({ id: channelMembers.id })
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.channelId, channelId),
          eq(channelMembers.memberType, "user"),
          eq(channelMembers.memberId, userId),
          eq(channelMembers.role, "manager"),
        ),
      ),
  ));
}

/**
 * 세션 관리자 지정(on)·해제(off). 지정은 채널에 없는 사람이면 참여시키고 역할을 올린다(채널 세션 스펙 「권한」 장 — 세션 관리자는 채널
 * 멤버다), 해제는 역할을 member 로 내린다(채널에는 남는다). 사람은 이 워크스페이스의 활성 멤버여야 한다(roleOf) — 아니면 NOT_FOUND.
 * 해제할 사람이 채널에 없으면 NOT_FOUND
 */
export async function setSessionManager(
  db: Db,
  channelId: string,
  userId: string,
  on: boolean,
): Promise<ChannelMember> {
  return db.tx(async (tx) => {
    const channel = await one(
      tx
        .select({ workspaceId: channels.workspaceId, kind: channels.kind })
        .from(channels)
        .where(eq(channels.id, channelId)),
    );
    if (!channel) throw apiError("NOT_FOUND", "channel not found");
    const user = await one(
      tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.workspaceId, channel.workspaceId))),
    );
    if (!user || !(await roleOf(tx, channel.workspaceId, userId)))
      throw apiError("NOT_FOUND", "user not found");
    // 비공개 채널은 초대로만 들어온다 — 참여자가 아니면 아래에서 NOT_FOUND
    if (on && isPlainChannel(channel)) await joinChannelIfAbsent(tx, channelId, userId, new Date());
    const row = await one(
      tx
        .update(channelMembers)
        .set({ role: on ? "manager" : "member" })
        .where(
          and(
            eq(channelMembers.channelId, channelId),
            eq(channelMembers.memberType, "user"),
            eq(channelMembers.memberId, userId),
          ),
        )
        .returning(),
    );
    if (!row) throw apiError("NOT_FOUND", "member not found");
    return rowToMember(row);
  });
}

/**
 * joinedAt 순. 보관한 에이전트와 비활성 멤버는 빠진다(설정·에이전트 보관 계획 판정 PS3, 채널 보관·멤버 비활성화 계획 판정 PC4) —
 * 행은 남아 되살리거나 다시 활성화하면 그대로 돌아온다. 멤버 응답·channel.member.changed·런 판정이 모두 이 조회라 한곳에서 거른다.
 * 멘션 해석·푸시 수신자·에이전트 헤더 「참여자:」는 같은 거름을 channelParticipants 가 한다
 */
export async function listMembers(db: DbOrTx, channelId: string): Promise<ChannelMember[]> {
  return (
    await db
      .select({ member: channelMembers })
      .from(channelMembers)
      .leftJoin(agents, and(eq(channelMembers.memberType, "agent"), eq(agents.id, channelMembers.memberId)))
      .leftJoin(
        memberships,
        and(eq(channelMembers.memberType, "user"), eq(memberships.userId, channelMembers.memberId)),
      )
      .where(
        and(
          eq(channelMembers.channelId, channelId),
          or(
            and(eq(channelMembers.memberType, "user"), memberNotDeactivated),
            and(eq(channelMembers.memberType, "agent"), or(isNull(agents.id), agentNotArchived)),
          ),
        ),
      )
      .orderBy(asc(channelMembers.joinedAt), asc(channelMembers.id))
  ).map(({ member }) => rowToMember(member));
}

/**
 * 그 채널의 OpenClaw 에이전트 멤버가 속한 켜진 Gateway 들(멀티 Gateway 계획 판정 PG10) — Gateway 가 빈 에이전트와 꺼진 Gateway 는
 * 빠진다. 꺼진 Gateway 에는 보내도 실패해 경고 알림만 남는다 — 다시 켜면 그 Gateway 의 플러그인 hello 때 다시 보낸다
 * (channels/prompt-sync.ts watchPluginHellos). 그 채널의 세션에 초대한 OpenClaw 에이전트의 Gateway 도 든다 — 초대한 에이전트도 채널
 * 프롬프트를 따른다(세션 에이전트 초대 스펙 I5). 멤버 쪽 Gateway 가 앞이다
 */
export async function channelGatewayIds(db: DbOrTx, channelId: string): Promise<string[]> {
  const live = and(eq(agents.provider, "openclaw"), isNotNull(agents.gatewayId), eq(gateways.enabled, true));
  const viaMembers = await db
    .selectDistinct({ gatewayId: agents.gatewayId })
    .from(channelMembers)
    .innerJoin(agents, eq(agents.id, channelMembers.memberId))
    .innerJoin(gateways, eq(gateways.id, agents.gatewayId))
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberType, "agent"), live));
  const viaInvites = await db
    .selectDistinct({ gatewayId: agents.gatewayId })
    .from(conversationAgents)
    .innerJoin(conversations, eq(conversations.id, conversationAgents.conversationId))
    .innerJoin(agents, eq(agents.id, conversationAgents.agentId))
    .innerJoin(gateways, eq(gateways.id, agents.gatewayId))
    .where(and(eq(conversations.channelId, channelId), live));
  const ids = [...viaMembers, ...viaInvites].flatMap((row) =>
    row.gatewayId === null ? [] : [row.gatewayId],
  );
  return [...new Set(ids)];
}

/**
 * 그 Gateway 에 OpenClaw 에이전트 멤버를 두거나 그 채널의 세션에 그 Gateway 의 OpenClaw 에이전트를 초대한 채널들 — 그 Gateway 의
 * 플러그인이 hello 하면 이 채널들의 프롬프트를 다시 보낸다
 */
export async function channelsOnGateway(db: DbOrTx, gatewayId: string): Promise<string[]> {
  const onGateway = and(eq(agents.provider, "openclaw"), eq(agents.gatewayId, gatewayId));
  const viaMembers = await db
    .selectDistinct({ channelId: channelMembers.channelId })
    .from(channelMembers)
    .innerJoin(agents, eq(agents.id, channelMembers.memberId))
    .where(and(eq(channelMembers.memberType, "agent"), onGateway));
  const viaInvites = await db
    .selectDistinct({ channelId: conversations.channelId })
    .from(conversationAgents)
    .innerJoin(conversations, eq(conversations.id, conversationAgents.conversationId))
    .innerJoin(agents, eq(agents.id, conversationAgents.agentId))
    .where(onGateway);
  return [...new Set([...viaMembers, ...viaInvites].map((row) => row.channelId))];
}

/**
 * 그 에이전트가 멤버이거나 그 채널의 세션에 초대된 채널마다 지금 동기화 대상 Gateway 들(channelGatewayIds) — 옮기기 전에 읽어 새로
 * 들어오는 Gateway 를 가른다
 */
export async function agentChannelGateways(
  db: DbOrTx,
  agentId: string,
): Promise<Array<{ channelId: string; gatewayIds: string[] }>> {
  const viaMembers = await db
    .select({ channelId: channelMembers.channelId })
    .from(channelMembers)
    .where(and(eq(channelMembers.memberType, "agent"), eq(channelMembers.memberId, agentId)));
  const viaInvites = await db
    .selectDistinct({ channelId: conversations.channelId })
    .from(conversationAgents)
    .innerJoin(conversations, eq(conversations.id, conversationAgents.conversationId))
    .where(eq(conversationAgents.agentId, agentId));
  return mapAsync(
    [...new Set([...viaMembers, ...viaInvites].map((row) => row.channelId))],
    async (channelId) => ({
      channelId,
      gatewayIds: await channelGatewayIds(db, channelId),
    }),
  );
}

/**
 * tokenize·renderForAgent 용 참가자. 사람 먼저, 에이전트 나중 — tokenize 는 뒤에 온 참가자가 같은 핸들을 덮으므로
 * 사람과 에이전트(또는 별칭)가 같은 핸들이면 에이전트로 풀린다. 보관한 에이전트와 비활성 멤버는 빠진다 — 손으로 친 @핸들 은 글자로
 * 남고(멘션 푸시도 없다) 에이전트 헤더 「참여자:」에도 실리지 않는다. includeInactive 는 이미 토큰이 된 옛 메시지를 에이전트에게 풀
 * 때만 쓴다 — 그들을 가리키던 <@agent:…>·<@user:…> 가 @unknown 이 아니라 그 핸들로 읽히게
 */
export async function channelParticipants(
  db: DbOrTx,
  channelId: string,
  opts: { includeInactive?: boolean } = {},
): Promise<Participant[]> {
  const people = await db
    .select({ id: users.id, handle: users.handle, displayName: users.displayName })
    .from(channelMembers)
    .innerJoin(users, eq(users.id, channelMembers.memberId))
    .leftJoin(
      memberships,
      and(eq(memberships.userId, users.id), eq(memberships.workspaceId, users.workspaceId)),
    )
    .where(
      and(
        eq(channelMembers.channelId, channelId),
        eq(channelMembers.memberType, "user"),
        opts.includeInactive ? undefined : memberNotDeactivated,
      ),
    )
    .orderBy(asc(channelMembers.joinedAt), asc(channelMembers.id));
  const bots = await db
    .select({
      id: agents.id,
      handle: agents.handle,
      displayName: agents.name,
      aliases: channelMembers.aliases,
    })
    .from(channelMembers)
    .innerJoin(agents, eq(agents.id, channelMembers.memberId))
    .where(
      and(
        eq(channelMembers.channelId, channelId),
        eq(channelMembers.memberType, "agent"),
        opts.includeInactive ? undefined : agentNotArchived,
      ),
    )
    .orderBy(asc(channelMembers.joinedAt), asc(channelMembers.id));
  return [
    ...people.map((p): Participant => ({ type: "user", ...p })),
    ...bots.map((b): Participant => ({ type: "agent", ...b })),
  ];
}

/**
 * 사람 메시지의 멘션을 풀 참가자 — 채널에 아직 없는 워크스페이스 사람(비활성 멤버 제외)을 앞에, channelParticipants 를 뒤에.
 * 사람은 멘션으로 채널에 들어오므로(자동 참여) 채널 밖 사람도 풀려야 한다. 뒤가 같은 핸들을 덮으므로 겹치면 채널 쪽(에이전트)이 이긴다
 */
export async function userMessageParticipants(db: DbOrTx, channelId: string): Promise<Participant[]> {
  const inChannel = await channelParticipants(db, channelId);
  const channel = await one(
    db.select({ workspaceId: channels.workspaceId }).from(channels).where(eq(channels.id, channelId)),
  );
  if (!channel) return inChannel;
  const joined = new Set(inChannel.filter((p) => p.type === "user").map((p) => p.id));
  const others = (
    await db
      .select({ id: users.id, handle: users.handle, displayName: users.displayName })
      .from(users)
      .innerJoin(
        memberships,
        // 모르는 역할(guest 등)은 roleOf·listMembers 처럼 멤버로 치지 않는다
        and(
          eq(memberships.userId, users.id),
          eq(memberships.workspaceId, channel.workspaceId),
          inArray(memberships.role, TeamRole.options),
          memberNotDeactivated,
        ),
      )
      .where(eq(users.workspaceId, channel.workspaceId))
      .orderBy(asc(users.createdAt), asc(users.id))
  )
    .filter((p) => !joined.has(p.id))
    .map((p): Participant => ({ type: "user", ...p }));
  return [...others, ...inChannel];
}

/**
 * 워크스페이스가 아는 핸들(소문자·NFC) — 사람·에이전트 핸들(비활성 멤버·보관한 에이전트 포함)과 모든 채널의 별칭. tokenize·
 * plainMentionHandles·검색이 평문 `@…` 에서 가장 긴 핸들을 고르는 집합이다(shared `resolveMentionRun`) — 참가자만으로 고르면 채널 밖
 * 「개발봇」 대신 채널의 「개발」이 「@개발봇에게」를 가로챈다. 그 글에 `@` 가 있을 때만 읽는다
 */
export async function workspaceHandles(
  db: DbOrTx,
  scope: { workspaceId: string } | { channelId: string },
  text: string,
): Promise<(handle: string) => boolean> {
  if (!text.includes("@")) return () => false;
  const load = async (): Promise<Set<string>> => {
    const workspaceId =
      "workspaceId" in scope
        ? scope.workspaceId
        : (
            await one(
              db
                .select({ workspaceId: channels.workspaceId })
                .from(channels)
                .where(eq(channels.id, scope.channelId)),
            )
          )?.workspaceId;
    const out = new Set<string>();
    if (workspaceId === undefined) return out;
    const add = (handle: string) => out.add(handle.normalize("NFC").toLowerCase());
    for (const u of await db
      .select({ handle: users.handle })
      .from(users)
      .where(eq(users.workspaceId, workspaceId)))
      add(u.handle);
    for (const a of await db
      .select({ handle: agents.handle })
      .from(agents)
      .where(eq(agents.workspaceId, workspaceId)))
      add(a.handle);
    for (const m of await db
      .select({ aliases: channelMembers.aliases })
      .from(channelMembers)
      .innerJoin(channels, eq(channels.id, channelMembers.channelId))
      .where(
        and(
          eq(channels.workspaceId, workspaceId),
          eq(channelMembers.memberType, "agent"),
          // 남의 비공개 채널에서 붙인 별칭은 모르는 이름이다 — 아는 이름으로 다루면 있다는 것이 드러난다
          or(plainChannelSql(), "channelId" in scope ? eq(channels.id, scope.channelId) : undefined),
        ),
      ))
      for (const alias of m.aliases) add(alias);
    return out;
  };
  const known = await load();
  return (handle) => known.has(handle);
}

async function warnIfManyAutoRespond(db: DbOrTx, channelId: string, logger: WarnLogger): Promise<void> {
  const agentIds = (
    await db
      .select({ id: channelMembers.memberId })
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.channelId, channelId),
          eq(channelMembers.memberType, "agent"),
          eq(channelMembers.autoRespond, true),
        ),
      )
  ).map((r) => r.id);
  if (agentIds.length > 1) {
    logger.warn(
      { channelId, agentIds },
      "autoRespond=true 에이전트가 채널에 둘 이상이다 — 라우터는 joinedAt 이 가장 이른 하나만 쓴다",
    );
  }
}
