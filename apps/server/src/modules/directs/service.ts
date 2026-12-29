import { flatMapAsync, mapAsync, someAsync } from "../../async";
import {
  type Agent,
  DIRECT_MAX_PARTICIPANTS,
  type DirectSummary,
  type DmReadOnlyReason,
  MENTION_TOKEN_RE,
  neutralizeMentionTokens,
  parseMentions,
  type Participant,
  type TeamRole,
  tokenize,
} from "@dodok/shared";
import { and, desc, eq, max, sql, asc } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { isHumanParticipant, isPrivateChannel, readableChannelSql } from "../../auth/channel-access";
import { membershipOf, roleOf } from "../../auth/roles";
import { type Db, type DbOrTx, one } from "../../db/client";
import { agents, channelMembers, channels, conversations } from "../../db/schema";
import { apiError } from "../../http/errors";
import { agentForRole, apiAgent, getAgent } from "../agents/service";
import { type ChannelRecord, rowToChannel, toWireChannel } from "../channels/service";
import { createConversation } from "../conversations/store";
import { dmAccessAllows } from "../dms/service";
import { listPeople } from "../members/people";

// 사람 DM·그룹 DM(kind = 'direct' — 사람 간 DM 스펙) — 메시지·세션·런은 채널의 것을 그대로 쓰고, 여기는 direct 만의 것만 둔다:
// 참여자 묶음 열쇠, 찾거나 만들기·열기(5.1), 내 목록(5.2), 한 줄기인지(3.1), 멘션(6.2), 읽기 전용 사유(4.3)

type Participants = { userIds: string[]; agentIds: string[] };

/** 한 줄기 direct 의 그 대화 제목 — 화면은 세션 제목을 그리지 않는다(사람 간 DM 스펙 6.1) */
const LINE_TITLE = "DM";

/**
 * 참여자 묶음 열쇠 — 연 사람을 포함한 참여자를 `u:<userId>`·`a:<agentId>` 로 적어 사전순으로 정렬해 `,` 로 잇는다. 같은 묶음이면 고른
 * 순서와 무관하게 같은 열쇠라 channels_direct_key 유일 색인이 한 채널로 묶는다(결정 2). 열쇠를 만드는 자리는 이 함수 하나다
 */
export function directKey(participants: Participants): string {
  return [...participants.userIds.map((id) => `u:${id}`), ...participants.agentIds.map((id) => `a:${id}`)]
    .sort()
    .join(",");
}

async function findDirect(db: DbOrTx, workspaceId: string, key: string): Promise<ChannelRecord | undefined> {
  const row = await one(
    db
      .select()
      .from(channels)
      .where(
        and(eq(channels.workspaceId, workspaceId), eq(channels.kind, "direct"), eq(channels.directKey, key)),
      ),
  );
  return row ? rowToChannel(row) : undefined;
}

/**
 * 그 묶음의 direct 를 찾거나 만든다 — 검사 없이(검사는 openDirect). userIds 는 연 사람을 포함한다. 유일 색인에 걸리면 넣지 않고 다시
 * 읽는다: 동시에 두 번 열어도 행은 하나다(findOrCreateDm 과 같은 꼴). 이 갈래는 방어용이다 — 구역이 하나씩만
 * 돌아 앞의 findDirect 와 insert 사이에 다른 요청이 끼지 못한다. 에이전트 참여자가 없으면(한 줄기) 그 대화 하나를 같은 트랜잭션에 만든다 — 세션이 있는 묶음은
 * 첫 보내기(newConversation)가 만든다
 */
export async function findOrCreateDirect(
  db: Db,
  input: { workspaceId: string; createdBy: string } & Participants,
  now = new Date(),
): Promise<{ channel: ChannelRecord; created: boolean }> {
  const key = directKey(input);
  return db.tx(async (tx) => {
    const found = await findDirect(tx, input.workspaceId, key);
    if (found) return { channel: found, created: false };
    const row = await one(
      tx
        .insert(channels)
        .values({
          id: uuidv7(),
          workspaceId: input.workspaceId,
          name: "direct",
          relayPolicy: { maxRelayTurns: 4, allowPairs: "all" },
          visibility: "private",
          createdBy: input.createdBy,
          createdAt: now,
          sessionPolicy: { create: "members" },
          kind: "direct",
          directKey: key,
        })
        .onConflictDoNothing()
        .returning(),
    );
    if (!row) {
      const raced = await findDirect(tx, input.workspaceId, key);
      if (!raced) throw apiError("INTERNAL", "direct channel conflict without a row");
      return { channel: raced, created: false };
    }
    await tx.insert(channelMembers).values([
      ...input.userIds.map((memberId) => ({
        id: uuidv7(),
        channelId: row.id,
        memberType: "user",
        memberId,
        role: "member",
        joinedAt: now,
      })),
      ...input.agentIds.map((memberId) => ({
        id: uuidv7(),
        channelId: row.id,
        memberType: "agent",
        memberId,
        autoRespond: false,
        joinedAt: now,
      })),
    ]);
    if (input.agentIds.length === 0) {
      await createConversation(tx, {
        channelId: row.id,
        title: LINE_TITLE,
        titleSource: "user",
        createdBy: { type: "user", id: input.createdBy },
        createdAt: now,
      });
    }
    return { channel: rowToChannel(row), created: true };
  });
}

/** 403 의 막은 에이전트 — 누가 막혔는지는 싣지 않는다(남의 역할이 드러나지 않게, 사람 간 DM 스펙 5.1) */
const blocked = (agentId: string) => apiError("FORBIDDEN", "이 에이전트와 DM을 열 수 없습니다", { agentId });

/**
 * POST /directs — 꼴(VALIDATION) → 이미 있는 묶음이면 허용 검사 없이 그 채널(읽기 전용이어도 — 기록은 계속 읽는다) → 새로 만들 때만
 * 사람 상대가 활성 멤버인지·에이전트가 있는지(404), 에이전트가 켜졌고 사람 참여자 전원(연 사람 포함)의 지금 역할을 dmAccess 가
 * 들이는지(403) 본다. 그룹 DM 이 dmAccess 를 우회하는 길이 되지 않게 한 사람이라도 막히면 연다 해도 열리지 않는다(결정 5)
 */
export async function openDirect(
  db: Db,
  input: { workspaceId: string; userId: string } & Participants,
): Promise<{ channel: ChannelRecord; created: boolean }> {
  const { userIds, agentIds } = input;
  const others = userIds.length + agentIds.length;
  if (others === 0) throw apiError("VALIDATION", "상대를 한 명 이상 선택하세요");
  if (others + 1 > DIRECT_MAX_PARTICIPANTS)
    throw apiError("VALIDATION", `참여자는 나를 포함해 ${DIRECT_MAX_PARTICIPANTS}명까지입니다`);
  if (new Set(userIds).size !== userIds.length || new Set(agentIds).size !== agentIds.length)
    throw apiError("VALIDATION", "같은 상대를 두 번 선택했습니다");
  if (userIds.includes(input.userId)) throw apiError("VALIDATION", "나 자신은 상대로 선택할 수 없습니다");
  if (userIds.length === 0 && agentIds.length === 1)
    throw apiError("VALIDATION", "에이전트 하나와의 DM은 POST /dms로 여세요");

  const participants = { userIds: [input.userId, ...userIds], agentIds };
  const existing = await findDirect(db, input.workspaceId, directKey(participants));
  if (existing) return { channel: existing, created: false };

  for (const id of userIds) {
    if ((await roleOf(db, input.workspaceId, id)) === undefined)
      throw apiError("NOT_FOUND", "user not found");
  }
  const found: Agent[] = await mapAsync(agentIds, async (id) => {
    const agent = await getAgent(db, id, input.workspaceId);
    if (!agent || agent.archivedAt !== null) throw apiError("NOT_FOUND", "agent not found");
    return agent;
  });
  const roles = await mapAsync(participants.userIds, async (id) => roleOf(db, input.workspaceId, id));
  for (const agent of found) {
    if (!everyoneMayDm(agent, roles)) throw blocked(agent.id);
  }
  return findOrCreateDirect(db, { workspaceId: input.workspaceId, createdBy: input.userId, ...participants });
}

/**
 * 그 에이전트가 켜져 있고 사람 참여자 전원의 지금 역할을 dmAccess 가 들이는가 — 그룹 DM 을 열 때(openDirect)와 그룹 DM 세션에 초대할 때
 * (세션 에이전트 초대 I15, conversations/invite-policy.ts)가 같은 판정을 쓴다. 한 사람이라도 막히면 거짓이다(결정 5)
 */
export function everyoneMayDm(
  agent: Pick<Agent, "enabled" | "archivedAt" | "dmAccess">,
  roles: readonly (TeamRole | undefined)[],
): boolean {
  return (
    agent.enabled && agent.archivedAt === null && roles.every((role) => dmAccessAllows(agent.dmAccess, role))
  );
}

/** 그 그룹 DM 의 사람 참여자 전원의 지금 역할 — 비활성이면 undefined(어느 dmAccess 도 들이지 않는다) */
export async function directHumanRoles(
  db: DbOrTx,
  workspaceId: string,
  channelId: string,
): Promise<(TeamRole | undefined)[]> {
  return mapAsync(
    await db
      .select({ memberId: channelMembers.memberId })
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberType, "user"))),
    async (row) => roleOf(db, workspaceId, row.memberId),
  );
}

/** 그룹 DM 런을 막은 사유 — 시킨 사람이 없음(null), 또는 시킨 사람의 지금 역할을 그 에이전트의 dmAccess 가 들이지 않음 */
export type DirectRunBlock = "no_requester" | "dm_not_allowed" | "not_participant";

/**
 * 사유의 문구 — 라우터의 시스템 메시지(`… 는 이 요청에 답하지 않았습니다 — <문구>`)와 카드 누름·「다시 실행」의 FORBIDDEN 이 같은 사유를
 * 같은 말로 한다(사람 간 DM 계획 Global Constraints 의 문구)
 */
export const DIRECT_RUN_BLOCK_REASON: Record<DirectRunBlock, string> = {
  dm_not_allowed: "요청한 사람이 이 에이전트의 DM 허용 범위 밖입니다",
  no_requester: "요청한 사람이 없습니다",
  not_participant: "요청한 사람이 이 채널의 참여자가 아닙니다",
};

/**
 * 그룹 DM 의 런을 시킨 사람이 그 에이전트를 부를 수 있는가(사람 간 DM 스펙 6.3) — 열 때 본 dmAccess 를 런마다 다시 본다. 연 뒤 dmAccess 를
 * 좁히거나 시킨 사람이 강등·비활성화돼도 그룹 DM 이 dmAccess 를 우회하는 길이 되지 않게. 비활성이면 역할이 없어 dm_not_allowed 다.
 * 에이전트 DM 은 그 세션에 초대한 에이전트만 이 관문을 지난다(주인의 역할로 — 아래). 일반 채널은 늘 null. 라우터가 런을 만들기 전에,
 * 디스패치가 보내기 직전에 부른다
 */
export async function directRunBlock(
  db: DbOrTx,
  input: { channelId: string; agentId: string; requestedBy: string | null },
): Promise<DirectRunBlock | null> {
  const channel = await one(
    db
      .select({
        kind: channels.kind,
        workspaceId: channels.workspaceId,
        dmOwnerId: channels.dmOwnerId,
        dmAgentId: channels.dmAgentId,
      })
      .from(channels)
      .where(eq(channels.id, input.channelId)),
  );
  // 에이전트 DM 의 세션에 초대한 에이전트(세션 에이전트 초대 I15) — 주인의 지금 역할로 본다(DM 의 사람은 주인 하나라 시킨 사람과 같다. 늦은
  // 정본의 릴레이처럼 시킨 사람이 없는 런도 주인이 부른 것이다). DM 의 원래 에이전트는 dmReadOnlyReason 이 맡는다
  if (channel?.kind === "dm") {
    if (input.agentId === channel.dmAgentId || channel.dmOwnerId === null) return null;
    const agent = await getAgent(db, input.agentId, channel.workspaceId);
    const role = await roleOf(db, channel.workspaceId, channel.dmOwnerId);
    return agent !== undefined && dmAccessAllows(agent.dmAccess, role) ? null : "dm_not_allowed";
  }
  // 비공개 채널 — 내보냈거나 나간 사람이 시킨 일은 새로 시작하지 않는다. 사람 없이 도는 실행(자동화·담당 봇)은 채널의 일이라 막지 않는다
  if (isPrivateChannel(channel)) {
    if (input.requestedBy === null) return null;
    const inside =
      (await isHumanParticipant(db, input.channelId, input.requestedBy)) &&
      (await roleOf(db, channel!.workspaceId, input.requestedBy)) !== undefined;
    return inside ? null : "not_participant";
  }
  if (channel?.kind !== "direct") return null;
  if (input.requestedBy === null) return "no_requester";
  const agent = await getAgent(db, input.agentId, channel.workspaceId);
  const role = await roleOf(db, channel.workspaceId, input.requestedBy);
  return agent !== undefined && dmAccessAllows(agent.dmAccess, role) ? null : "dm_not_allowed";
}

/** 참여자 행 — user·agent 를 갈라 낸다(비활성·보관도 그대로. 거르는 것은 부르는 쪽) */
async function participantRows(db: DbOrTx, channelId: string): Promise<Participants> {
  const rows = await db
    .select({ type: channelMembers.memberType, id: channelMembers.memberId })
    .from(channelMembers)
    .where(eq(channelMembers.channelId, channelId))
    .orderBy(asc(channelMembers.joinedAt), asc(channelMembers.id));
  return {
    userIds: rows.filter((r) => r.type === "user").map((r) => r.id),
    agentIds: rows.filter((r) => r.type === "agent").map((r) => r.id),
  };
}

/**
 * 에이전트 참여자가 있는 direct 인가 — 있으면 세션으로 나누고, 없으면 세션 없는 한 줄기다(결정 4). 참여자 묶음은 고정이라 채널의 일생
 * 동안 바뀌지 않으므로 열로 두지 않고 읽는다. 보관한 에이전트도 센다 — 보관으로 한 줄기·세션이 갈리면 이미 있는 세션이 갈 곳을 잃는다
 */
export async function directHasAgents(db: DbOrTx, channelId: string): Promise<boolean> {
  const row = await one(
    db
      .select({ id: channelMembers.id })
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberType, "agent"))),
  );
  return row !== undefined;
}

/**
 * direct 의 멘션 — 참여자(channelParticipants)만 토큰이 된다. 토큰화한 뒤 참여자가 아닌 id 의 토큰 꼴(손으로 적어 온 `<@u:…>` 포함)은
 * 중화한다(neutralizeMentionTokens). 비참여자를 멘션해도 끌려 들어오지 않고 푸시·배지에 닿지 않는다(사람 간 DM 스펙 6.2) — 그래서
 * direct 에서는 joinChannelIfAbsent 를 부르지 않는다
 */
export function directMentions(
  text: string,
  participants: Participant[],
  /** 워크스페이스가 아는 핸들(channels/service workspaceHandles) — 참여자가 아닌 더 긴 핸들을 짧은 참여자 핸들로 읽지 않게 */
  knownHandles: (handle: string) => boolean,
): { bodyMd: string; mentions: { users: string[]; agents: string[] } } {
  const allowed = new Set(participants.map((p) => `${p.type === "agent" ? "a" : "u"}:${p.id}`));
  const tokenized = tokenize(text, participants, knownHandles).bodyMd;
  const bodyMd = tokenized.replace(MENTION_TOKEN_RE, (token: string, kind: string, id: string) =>
    allowed.has(`${kind}:${id}`) ? token : neutralizeMentionTokens(token),
  );
  return { bodyMd, mentions: parseMentions(bodyMd) };
}

/**
 * direct 가 지금 읽기만 되는 사유 — 1:1(사람 참여자 둘, 에이전트 없음)이고 상대가 비활성이면 peer_deactivated, 아니면 null. 그룹은 읽기
 * 전용이 되지 않는다(남은 사람끼리 계속 — 결정 5). viewerId 는 상대를 가를 때 쓴다 — 넘기지 않으면 두 사람 가운데 누구든 비활성이면
 * 그 값(쓰기 경로는 보내는 사람이 활성이라 같은 뜻이다)
 */
export async function directReadOnlyReason(
  db: DbOrTx,
  channel: Pick<ChannelRecord, "id" | "kind" | "workspaceId">,
  viewerId?: string,
): Promise<DmReadOnlyReason | null> {
  if (channel.kind !== "direct") return null;
  const { userIds, agentIds } = await participantRows(db, channel.id);
  if (userIds.length !== 2 || agentIds.length > 0) return null;
  const peers = viewerId === undefined ? userIds : userIds.filter((id) => id !== viewerId);
  const inactive = await someAsync(
    peers,
    async (id) => (await membershipOf(db, channel.workspaceId, id))?.deactivatedAt != null,
  );
  return inactive ? "peer_deactivated" : null;
}

/**
 * GET /directs — 내가 참여한 direct 전부(글이 없는 것도 — 웹이 lastMessageAt 으로 가른다), 최근 활동순(listDms 와 같은 식: 가장 최근
 * 글 시각, 없으면 연 시각). users 는 나를 뺀 사람 참여자(비활성 포함), agents 는 보관하지 않은 참여 에이전트(agentForRole 을 지난다),
 * sessions 는 directHasAgents 와 같은 값(보관한 에이전트도 센다)
 */
export async function listDirects(
  db: DbOrTx,
  workspaceId: string,
  userId: string,
  role: TeamRole | undefined,
): Promise<DirectSummary[]> {
  const lastAt = max(conversations.lastMessageAt);
  const rows = await db
    .select({ channel: channels, lastAt })
    .from(channels)
    .leftJoin(conversations, eq(conversations.channelId, channels.id))
    .where(
      and(eq(channels.workspaceId, workspaceId), eq(channels.kind, "direct"), readableChannelSql(userId)),
    )
    .groupBy(channels.id)
    .orderBy(desc(sql`coalesce(${lastAt}, ${channels.createdAt})`), desc(channels.id));
  if (rows.length === 0) return [];
  const people = new Map((await listPeople(db, workspaceId)).map((p) => [p.id, p]));
  return mapAsync(rows, async ({ channel: row, lastAt: at }) => {
    const channel = rowToChannel(row);
    const { userIds, agentIds } = await participantRows(db, channel.id);
    return {
      channel: toWireChannel(channel),
      users: userIds.filter((id) => id !== userId).flatMap((id) => people.get(id) ?? []),
      agents: await flatMapAsync(agentIds, async (id) => {
        const agentRow = await one(db.select().from(agents).where(eq(agents.id, id)));
        return agentRow && agentRow.archivedAt === null
          ? [agentForRole(await apiAgent(db, agentRow), role)]
          : [];
      }),
      sessions: await directHasAgents(db, channel.id),
      lastMessageAt: at === null ? null : new Date(at).toISOString(),
      readOnlyReason: await directReadOnlyReason(db, channel, userId),
    };
  });
}
