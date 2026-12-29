import { type ChannelKind, findConversationLinks, type RunTriggerKind } from "@dodok/shared";
import { and, eq, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { type DbOrTx, one } from "../db/client";
import { boardItemLinks, channelMembers, channels, conversations, messages, runs } from "../db/schema";
import { apiError, type HttpError } from "../http/errors";
import { roleOf } from "./roles";

// 채널 접근 판정 — 누가 이 채널을 읽고 쓰나(사람 간 DM 스펙 4장이 정본, 그 아래 에이전트 DM 스펙 4장). 채널·대화·메시지·런·승인·첨부를 내보내거나 바꾸는 모든 경로가
// 이 파일의 함수를 지난다. 역할 판정(403)보다 먼저 부른다 — 남의 DM 에 역할 정책이 403 을 내면 있다는 것이 드러난다.
// 워크스페이스·멤버십·비활성은 여기서 보지 않는다: roleOf(auth/roles.ts)와 워크스페이스로 거른 조회가 앞에서 막는다

type ChannelAccessFacts = { id: string; kind: string; dmOwnerId: string | null };

/**
 * DB 에 적는 종류 — 밖으로 나가는 계약(shared ChannelKind)보다 하나 많다. `private` 는 참여자만 읽는 채널이다. `visibility` 로 가르지 않는
 * 까닭: 앞 버전의 서버는 모르는 kind 를 아무에게도 보이지 않으므로, 되돌려도 비공개 채널이 열리지 않는다. 밖으로는 channels/service.ts
 * toWireChannel 이 `kind: "channel", visibility: "private"` 로 바꿔 낸다
 */
export type StoredChannelKind = ChannelKind | "private";

// 기본이 닫힘(사람 간 DM 스펙 4.2) — kind 를 직접 견주지 말고 아래 셋으로 묻는다(channel-kind.guard.test.ts 가 막는다). 「dm 이 아니면 일반
// 채널」로 읽으면 새 kind 가 생길 때 빠뜨린 자리마다 전원에게 샌다

/** 누구나 읽는 채널인가 — 조직 전체에 알리거나 이름을 남에게 보여도 되는지는 이것으로 묻는다 */
export const isPlainChannel = (channel: { kind: string } | undefined): boolean => channel?.kind === "channel";

/** 채널의 기능(현황판·스레드·자동화·세션 정책·한도·관리)이 있는가 — 읽는 사람은 가르지 않는다. DM 과 그룹 DM 은 아니다 */
export const isChannelLike = (channel: { kind: string } | undefined): boolean =>
  isPlainChannel(channel) || isPrivateChannel(channel);

/** 참여자(channel_members 의 사람)만 읽는가 */
export const membersOnly = (channel: { kind: string }): boolean =>
  channel.kind === "direct" || isPrivateChannel(channel);

/** 초대한 사람만 읽는 채널인가 — 그룹 DM 은 아니다. 채널 관리자·초대·공개로 바꾸기처럼 비공개 채널에만 있는 일에 쓴다 */
export const isPrivateChannel = (channel: { kind: string } | undefined): boolean =>
  channel?.kind === "private";

/** 채널 목록에 드는 것 — 읽는 사람은 가르지 않으므로 readableChannelSql 과 함께 쓴다 */
export const channelLikeSql = (): SQL => inArray(channels.kind, ["channel", "private"]);
export const plainChannelSql = (): SQL => eq(channels.kind, "channel");
export const privateChannelSql = (): SQL => eq(channels.kind, "private");

/** 그 채널의 사람 참여자(channel_members 의 user 행)인가 — 에이전트 id 를 넣어도 user 행이 아니라 false */
export async function isHumanParticipant(db: DbOrTx, channelId: string, userId: string): Promise<boolean> {
  const row = await one(
    db
      .select({ id: channelMembers.id })
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.channelId, channelId),
          eq(channelMembers.memberType, "user"),
          eq(channelMembers.memberId, userId),
        ),
      ),
  );
  return row !== undefined;
}

/**
 * 일반 채널은 누구나, DM 은 주인만, direct 와 비공개 채널은 사람 참여자만, 모르는 kind 는 아무도. userId 가 빈 문자열(주체 없는 자동화 사슬)이면
 * 일반 채널만 읽는다
 */
export async function canReadChannel(
  db: DbOrTx,
  viewer: { userId: string },
  channel: ChannelAccessFacts,
): Promise<boolean> {
  if (await isChannelHidden(db, channel.id)) return false;
  if (isPlainChannel(channel)) return true;
  if (viewer.userId === "") return false;
  if (channel.kind === "dm") return channel.dmOwnerId === viewer.userId;
  if (membersOnly(channel)) return isHumanParticipant(db, channel.id, viewer.userId);
  return false;
}

/**
 * 목록에서 지운 채널인가(비활성 항목 숨김 스펙 4.3) — 지운 채널은 누구에게나 못 읽는 채널이다: 링크·검색·파일함·wire·제어 도구 모두
 * 없는 채널과 같다. 행·메시지·첨부는 DB 에 남는다. 없는 채널은 false
 */
export async function isChannelHidden(db: DbOrTx, channelId: string): Promise<boolean> {
  const row = await one(
    db.select({ hiddenAt: channels.hiddenAt }).from(channels).where(eq(channels.id, channelId)),
  );
  return row?.hiddenAt != null;
}

/** 지운 채널을 빼는 조건 — 읽기 범위 SQL 이 모두 이것과 and 로 묶인다 */
const notHiddenSql: SQL = isNull(channels.hiddenAt);

/** channels 행이 userId 의 사람 참여자 행을 가진 참여자 전용 채널인가 — readableChannelSql·readableChannelSqlFor 가 같이 쓴다 */
function participantSql(userId: string): SQL {
  return and(
    inArray(channels.kind, ["direct", "private"]),
    sql`EXISTS (SELECT 1 FROM ${channelMembers} WHERE ${channelMembers.channelId} = ${channels.id} AND ${channelMembers.memberType} = 'user' AND ${eq(channelMembers.memberId, userId)})`,
  )!;
}

/** 목록 쿼리의 WHERE 에 and 로 붙인다 — 결과를 뽑은 뒤 거르면 페이지·커서·개수가 남의 DM 을 센다(스펙 4장) */
export function readableChannelSql(userId: string): SQL {
  return and(
    notHiddenSql,
    or(
      plainChannelSql(),
      and(eq(channels.kind, "dm"), eq(channels.dmOwnerId, userId)),
      participantSql(userId),
    ),
  )!;
}

/**
 * 제어 도구 주체(modules/control/principal.ts Principal)가 읽을 수 있는 채널 — 목록·검색·한 행 조회 모두 이것으로 거른다. 바깥 MCP
 * (개인 토큰)는 사람과 같은 범위(일반 채널 + 주인의 DM 전부). 채널 안 에이전트는 일반 채널 + 그 런의 채널이 시킨 사람의 DM 이면 그 DM
 * 하나 — 시킨 사람의 다른 DM 은 없는 채널과 같다. 프롬프트 주입·모델 오판으로 DM 이 채널 답에 옮겨지는 길을 dodok 이 막는다(에이전트
 * DM 계획 판정 PD3). 그 런의 채널이 direct 나 비공개 채널이면 시킨 사람이 그 사람 참여자일 때만 그 하나(사람 간 DM 스펙 4.4). DM·direct
 * 와 비공개 채널을 채널 단위로 읽는 것은 그 런의 에이전트가 그 DM 의 에이전트(dm_agent_id·direct 의 agent 참여자)일 때뿐 — 세션에 초대된 에이전트는
 * 그 런의 대화 하나만 읽는다(readableConversationSqlFor, 세션 에이전트 초대 I21). 런이 없는
 * 에이전트 주체는 일반 채널만. 사람이 트리거 글에 붙인 DM 대화 링크는 채널이 아니라 대화 하나라 여기서 넓히지 않는다 —
 * readableConversationSqlFor
 */
export function readableChannelSqlFor(principal: {
  userId: string | null;
  via: "pat" | "agent";
  runId?: string;
}): SQL {
  const userId = principal.userId ?? "";
  if (principal.via === "pat") return readableChannelSql(userId);
  if (principal.runId === undefined) return and(notHiddenSql, plainChannelSql())!;
  const runAgent = sql`(SELECT ${runs.agentId} FROM ${runs} WHERE ${runs.id} = ${principal.runId})`;
  return and(
    notHiddenSql,
    or(
      plainChannelSql(),
      and(
        eq(channels.id, sql`(SELECT ${runs.channelId} FROM ${runs} WHERE ${runs.id} = ${principal.runId})`),
        or(
          and(eq(channels.kind, "dm"), eq(channels.dmOwnerId, userId), eq(channels.dmAgentId, runAgent)),
          and(participantSql(userId), directAgentSql(runAgent)),
          // 사람 없이 도는 실행(자동화·담당 봇)은 볼 사람이 없다. 답이 그 채널에만 남으므로 자기 채널은 읽는다
          principal.userId === null ? and(privateChannelSql(), directAgentSql(runAgent)) : undefined,
        ),
      ),
    ),
  )!;
}

/**
 * 그 채널(direct·비공개 채널)의 에이전트 참여자(channel_members 의 agent 행)인가 — 세션에 초대된 에이전트는 채널 멤버가 아니라 그 DM 을 채널 단위로
 * 읽지 못한다(세션 에이전트 초대 I21)
 */
function directAgentSql(agentId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM ${channelMembers} WHERE ${channelMembers.channelId} = ${channels.id} AND ${channelMembers.memberType} = 'agent' AND ${channelMembers.memberId} = ${agentId})`;
}

/** 서브세션의 첫 글(요청 내용)의 clientMsgId 앞머리 */
export const SUBSESSION_BRIEF_MSG = "subsession-brief:";
/** 현황판의 질문에 답한 글의 clientMsgId 앞머리 — 답한 사람의 이름이지만 질문은 에이전트가 쓴 글이다 */
export const BOARD_ANSWER_MSG = "board-answer:";

/** 트리거 글이 사람의 새 글인 런 — 릴레이(에이전트 글)·명령·상호작용·이어가기·추가 응답은 사람이 그 글에 링크를 붙인 것이 아니다 */
const LINK_GRANT_RUNS: ReadonlySet<RunTriggerKind> = new Set<RunTriggerKind>(["mention", "auto_respond"]);

/**
 * 그 런에서 더 읽을 수 있는 대화 — 런의 트리거 글이 사람(authorType user)의 글이고 그 글쓴이가 시킨 사람 본인일 때만, 그 글 본문의
 * 같은 오리진 대화 주소(세션·스레드·메시지 링크, shared findConversationLinks)가 가리키는 대화 id. 다음 런은 트리거 글이 달라 다시
 * 막힌다. 런이 시작된 뒤 고친 트리거 글(editedAt > runs.createdAt)과 활성 멤버가 아닌 시킨 사람(roleOf)은 넓히지 않는다. 시킨 사람이 그 대화를 읽을 수 있는지는 여기서 보지 않는다 — readableConversationSqlFor 가 readableChannelSql 로 함께 건다.
 * 사람이 고른 「링크를 공유했을 때만 일시 허용」(에이전트 DM 스펙 「구현과 맞춘 것」 — PD3 을 좁힌 판정)
 */
export async function linkedConversationIds(
  db: DbOrTx,
  runId: string,
  origin: string | undefined,
): Promise<string[]> {
  if (origin === undefined) return [];
  const row = await one(
    db
      .select({
        triggerKind: runs.triggerKind,
        requestedBy: runs.requestedBy,
        authorType: messages.authorType,
        authorId: messages.authorId,
        bodyMd: messages.bodyMd,
        editedAt: messages.editedAt,
        runCreatedAt: runs.createdAt,
        workspaceId: channels.workspaceId,
        clientMsgId: messages.clientMsgId,
        boardLink: boardItemLinks.id,
      })
      .from(runs)
      .innerJoin(messages, eq(messages.id, runs.triggerMessageId))
      .innerJoin(channels, eq(channels.id, runs.channelId))
      .leftJoin(boardItemLinks, eq(boardItemLinks.conversationId, runs.conversationId))
      .where(eq(runs.id, runId)),
  );
  if (!row || row.requestedBy === null) return [];
  // 현황판에서 맡긴 글은 맡긴 사람의 이름으로 들어가지만 채널의 누구나 고친 글이다 — 링크를 붙인 사람이 맡긴 사람이라고 볼 수 없다
  if (row.boardLink !== null && row.clientMsgId?.startsWith(SUBSESSION_BRIEF_MSG)) return [];
  if (row.clientMsgId?.startsWith(BOARD_ANSWER_MSG)) return [];
  if (!LINK_GRANT_RUNS.has(row.triggerKind as RunTriggerKind)) return [];
  if (row.authorType !== "user" || row.authorId !== row.requestedBy) return [];
  // 런이 시작된 뒤 고친 트리거 글은 넓히지 않는다 — 런 도중 링크를 더해 범위를 늘리는 길을 닫는다
  if (row.editedAt !== null && row.editedAt > row.runCreatedAt) return [];
  // 비활성 시킨 사람 — DM 이 있다는 것도 알리지 않는다(unreadableError 와 같은 판정)
  if ((await roleOf(db, row.workspaceId, row.requestedBy)) === undefined) return [];
  return findConversationLinks(row.bodyMd, origin);
}

/**
 * 대화 한 행(또는 그 대화의 메시지)을 읽는 범위 — readableChannelSqlFor 에, 채널 안 에이전트 런이면 트리거 글이 링크한 대화(linked —
 * linkedConversationIds)를 시킨 사람이 읽을 수 있을 때만 더한다. 그 대화 하나만이다: 같은 DM 의 다른 세션·채널 단위 도구(get_channel·
 * list_conversations·list_channels·search_messages·get_run)는 넓히지 않는다. 링크는 그 런의 채널 밖 대화만 넓힌다. 그 런의 대화 자체도
 * 더한다 — 세션에 초대된 에이전트는 readableChannelSqlFor 가 그 DM 을 빼므로 이것으로만 자기 세션을 읽는다(I21). conversations 와
 * channels 를 조인한 조회에만 쓴다
 */
export function readableConversationSqlFor(
  principal: { userId: string | null; via: "pat" | "agent"; runId?: string },
  linked: readonly string[],
): SQL {
  const base = readableChannelSqlFor(principal);
  if (principal.via !== "agent" || principal.runId === undefined || principal.userId === null) return base;
  const runChannel = sql`(SELECT ${runs.channelId} FROM ${runs} WHERE ${runs.id} = ${principal.runId})`;
  // 그 런의 대화 — DM 의 에이전트·일반 채널이면 base 가 이미 덮고, 세션에 초대된 에이전트는 이 한 대화만(I21)
  const own = and(
    eq(
      conversations.id,
      sql`(SELECT ${runs.conversationId} FROM ${runs} WHERE ${runs.id} = ${principal.runId})`,
    ),
    readableChannelSql(principal.userId),
  )!;
  if (linked.length === 0) return or(base, own)!;
  // 링크로 넓히는 것은 다른 채널의 대화만 — 그 런의 채널은 base 가 정한다(초대 에이전트가 링크로 같은 DM 의 다른 세션을 읽지 않게)
  return or(
    base,
    own,
    and(
      inArray(conversations.id, [...linked]),
      ne(channels.id, runChannel),
      readableChannelSql(principal.userId),
    ),
  )!;
}

/** 범위 밖(OUT_OF_SCOPE)의 문구 — 에이전트가 「채널 멤버가 아니라서」로 오판하지 않게 원인과 읽는 범위를 같이 말한다 */
export const OUT_OF_SCOPE_MESSAGE =
  "이 대화는 시킨 사람의 다른 DM 이나 비공개 채널이라 이 런에서는 읽거나 바꿀 수 없습니다 — 채널 안 에이전트는 일반 채널과 지금 런의 DM 이나 비공개 채널 하나만 다룹니다. 사람이 이 글에 그 대화 링크를 붙이면 이 런에서 읽을 수 있습니다";

/** 세션에 초대된 에이전트가 그 DM 의 다른 세션·채널 단위 도구에 닿았을 때(I21) — 「다른 DM」 문구는 틀린 원인이다 */
export const INVITED_OUT_OF_SCOPE_MESSAGE =
  "이 DM 이나 비공개 채널에는 이 세션에만 초대되어 있어 이 런에서는 이 세션(read_messages 의 지금 대화)만 읽을 수 있습니다 — 같은 곳의 다른 세션과 전체(get_channel·list_conversations·검색)는 다루지 않습니다";

/**
 * 주체가 못 읽은 채널의 오류 — 채널 안 에이전트(런 있음)이고 시킨 사람 본인은 그 채널을 읽을 수 있을 때만 OUT_OF_SCOPE(범위를 좁힌 것은
 * readableChannelSqlFor — 시킨 사람이 원래 보는 DM 이라 존재가 새지 않는다). 그 밖(없음, 시킨 사람도 못 읽음, 바깥 MCP, 런 없는 주체,
 * 시킨 사람 없음, 시킨 사람이 그 워크스페이스의 활성 멤버가 아님(roleOf), 그 어댑터가 OUT_OF_SCOPE 를 모름 — Principal.outOfScope)은 notFound 그대로. channelId 는 없는 행이면 undefined 로 넘긴다
 */
export async function unreadableError(
  db: DbOrTx,
  principal: { userId: string | null; via: "pat" | "agent"; runId?: string; outOfScope?: true },
  workspaceId: string,
  channelId: string | undefined,
  notFound: HttpError,
): Promise<HttpError> {
  if (principal.via !== "agent" || principal.runId === undefined || principal.userId === null)
    return notFound;
  if (principal.outOfScope !== true) return notFound;
  if (channelId === undefined) return notFound;
  // 런 도중 비활성화된 시킨 사람 — 그 사람의 DM 이 있다는 것도 알리지 않는다
  if ((await roleOf(db, workspaceId, principal.userId)) === undefined) return notFound;
  const row = await one(
    db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.workspaceId, workspaceId),
          readableChannelSql(principal.userId),
        ),
      ),
  );
  if (!row) return notFound;
  const runChannel = await one(
    db.select({ channelId: runs.channelId }).from(runs).where(eq(runs.id, principal.runId)),
  );
  return apiError(
    "OUT_OF_SCOPE",
    runChannel?.channelId === channelId ? INVITED_OUT_OF_SCOPE_MESSAGE : OUT_OF_SCOPE_MESSAGE,
  );
}

/** 읽는 사람 — 사람 id(REST·wire, readableChannelSql 로 푼다) 또는 이미 좁힌 범위(제어 도구 주체, readableChannelSqlFor) */
export type ChannelReader = string | SQL;

export function readerSql(reader: ChannelReader): SQL {
  return typeof reader === "string" ? readableChannelSql(reader) : reader;
}

/** 못 읽으면 없는 채널과 같은 404 — 문구도 getChannel 이 없을 때와 같다 */
export async function assertChannelReadable(
  db: DbOrTx,
  channel: ChannelAccessFacts,
  userId: string,
): Promise<void> {
  if (!(await canReadChannel(db, { userId }, channel))) throw apiError("NOT_FOUND", "channel not found");
}
