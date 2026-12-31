import { mapAsync } from "../../async";
import {
  ComponentsV1,
  type Conversation,
  INTERACTIONS_MAX,
  Message,
  type MessageInteraction,
  type MessageRootRun,
  neutralizeMentionTokens,
  parseMentions,
  type Participant,
  ROOT_RUNS_MAX,
  type RunStatus,
  type SystemKind,
  type SystemMeta,
  type ThreadSummary,
  tokenize,
  sendableIds,
} from "@dodok/shared";
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, type SQL, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { z } from "zod";
import {
  assertChannelReadable,
  type ChannelReader,
  readerSql,
  isChannelLike,
  isPlainChannel,
  membersOnly,
} from "../../auth/channel-access";
import { canDeleteMessage, canEditMessage } from "../../auth/message-access";
import { type Db, type DbOrTx, one, sole } from "../../db/client";
import {
  agents,
  attachments,
  automations,
  channels,
  componentInteractions,
  conversations,
  delegations,
  messageReactions,
  messages,
  runs,
} from "../../db/schema";
import {
  assertAttachments,
  hasSurface,
  insertSurface,
  type NewSurface,
  withSurfaces,
} from "../surfaces/store";
import { apiError } from "../../http/errors";
import { parseStored } from "../../http/validate";
import type { ServerBus } from "../../realtime/bus";
import {
  claimBridgeAttachments,
  claimUserAttachments,
  markBound,
  type UploadedBy,
} from "../attachments/service";
import {
  assertChannelWritable,
  getChannel,
  joinChannelIfAbsent,
  listMembers,
  userMessageParticipants,
  workspaceHandles,
} from "../channels/service";
import {
  invitedAgentIds,
  sessionParticipants,
  userSessionParticipants,
} from "../conversations/invited-agents";
import { assertConversationWritable, getConversation, touchConversation } from "../conversations/store";
import { ownItemsOf } from "../board/own-items";
import { delegationSummaries } from "../delegations/summary";
import { directMentions } from "../directs/service";
import { assertDmWritable } from "../dms/service";
import { withReactions } from "../reactions/service";
import { allocateSeq } from "./seq";

/**
 * 에이전트 글의 멘션 — tokenize 뒤 본문의 리터럴 사람 토큰(`<@u:…>`)은 모델이 그대로 쓴 것일 수 있다. 채널 참여자가 아닌 사람은
 * 멘션에서 뺀다(본문은 그대로) — 푸시 대상(push/triggers.ts)이 채널 밖 사람에게 닿지 않게. 에이전트 멘션은 걸러내지 않는다 —
 * 라우터가 멤버가 아닌 에이전트를 막힘(disabled)으로 따로 다룬다
 */
function agentMentions(
  text: string,
  participants: Participant[],
  knownHandles: (handle: string) => boolean,
): { bodyMd: string; mentions: { users: string[]; agents: string[] } } {
  const { bodyMd, mentions } = tokenize(text, participants, knownHandles);
  const people = new Set(participants.filter((p) => p.type === "user").map((p) => p.id));
  return { bodyMd, mentions: { ...mentions, users: mentions.users.filter((id) => people.has(id)) } };
}

/** 채널 행의 kind — 채널 id 만 가진 자리(메시지 저장). 없는 채널은 undefined(어느 갈래에도 열리지 않는다) */
async function channelKind(tx: DbOrTx, channelId: string): Promise<string | undefined> {
  return (await getChannel(tx, channelId))?.kind;
}

/**
 * DM 의 본문 — 멘션을 토큰으로 바꾸지 않는다(에이전트 DM 스펙 2장). 토큰이 되면 멘션된 사람이 자동 참여(joinChannelIfAbsent)로 DM 멤버가
 * 되고 멘션 푸시·배지를 받는다. 본문에 토큰 꼴을 그대로 적어 와도 멘션으로 읽히지 않게 막는다(neutralizeMentionTokens) — 그래서 DM 메시지의
 * mentions 는 늘 비고, 라우터는 DM 의 autoRespond 에이전트 하나만 고른다(계획 판정 PD6). 일반 채널·direct 가 아닌 kind 는 모두 이 꼴이다
 * — 멘션이 토큰이 되는 것은 일반 채널과 direct 의 참여자뿐(기본이 닫힘, direct 는 directs/service.ts directMentions)
 */
function plainInDm(text: string): { bodyMd: string; mentions: { users: string[]; agents: string[] } } {
  return { bodyMd: neutralizeMentionTokens(text), mentions: { users: [], agents: [] } };
}

/**
 * 에이전트 DM 의 본문 — 초대가 없는 세션은 plainInDm 그대로(1:1). 그 세션에 초대한 에이전트가 있으면(세션 에이전트 초대 I16) 그 세션의
 * 에이전트(DM 에이전트 + 초대)만 토큰이 되고 나머지 토큰 꼴은 중화한다 — 사람은 토큰이 되지 않아(주인 포함) 자동 참여·멘션 푸시가 없다.
 * 모르는 kind 도 이 길이라 초대가 없으면 닫힌 채다
 */
async function dmMentions(
  tx: DbOrTx,
  key: { channelId: string; conversationId: string },
  text: string,
): Promise<{ bodyMd: string; mentions: { users: string[]; agents: string[] } }> {
  if ((await invitedAgentIds(tx, key.conversationId)).length === 0) return plainInDm(text);
  const agentsOnly = (await sessionParticipants(tx, key)).filter((p) => p.type === "agent");
  return directMentions(text, agentsOnly, await workspaceHandles(tx, { channelId: key.channelId }, text));
}

/**
 * 사람 글의 본문·멘션 — 대화 종류마다 토큰화한다(일반 채널은 세션 참여자 + 채널 밖 워크스페이스 사람, direct 는 그 대화 참여자, 에이전트 DM
 * 은 dmMentions). 보내기와 고치기가 같이 쓴다 — 고친 글의 멘션도 보낸 글과 같은 규칙으로 센다
 */
async function userMentions(
  tx: DbOrTx,
  key: { channelId: string; conversationId: string },
  text: string,
): Promise<{ bodyMd: string; mentions: { users: string[]; agents: string[] } }> {
  const kind = await channelKind(tx, key.channelId);
  if (kind !== undefined && isPlainChannel({ kind }))
    return tokenize(
      text,
      await userSessionParticipants(tx, key),
      await workspaceHandles(tx, { channelId: key.channelId }, text),
    );
  // 참여자만 토큰이 된다 — 비공개 채널은 멘션으로 들어오지 않는다
  if (kind !== undefined && membersOnly({ kind }))
    return directMentions(
      text,
      await sessionParticipants(tx, key),
      await workspaceHandles(tx, { channelId: key.channelId }, text),
    );
  return dmMentions(tx, key, text);
}

/** listMessages 한 페이지 상한 */
export const MESSAGE_PAGE_MAX = 200;

type MessageRow = typeof messages.$inferSelect;
type MessageFields = Omit<typeof messages.$inferInsert, "id" | "channelId" | "conversationId" | "seq">;

/**
 * 사람 보내기의 대화 고르기 — 저장과 같은 트랜잭션에서 부른다. created 는 이번에 새로 만든 대화(새 세션의 첫 메시지 — 채널 세션 스펙 「세션 만들기·닫기」 절)
 */
export type PickConversation = (tx: DbOrTx) => Promise<{
  conversationId: string;
  created?: Conversation;
  /** 같은 트랜잭션에서 첫 글보다 먼저 저장한 시스템 메시지(storeSystemMessage) — 커밋 뒤 conversation.created 다음, 첫 글 앞에 알린다 */
  systemMessages?: Message[];
}>;

export type CreateUserMessageInput = {
  /** 채널은 대화에서 찾는다. 함수면 같은 트랜잭션에서 대화를 고르거나 만든다(재전송이면 부르지 않는다) */
  conversationId: string | PickConversation;
  authorId: string;
  /** 평문 @handle 이 섞인 본문 — 저장 전에 채널 참가자와 채널 밖 워크스페이스 사람으로 토큰화한다(userMessageParticipants) */
  bodyMd: string;
  clientMsgId: string;
  /** 올린 사람 = 보내는 사람·같은 채널·미묶음이어야 한다 — 하나라도 틀리면 메시지 전체가 VALIDATION(스펙 4.4) */
  attachments?: string[];
  replyTo?: string;
  /** 같은 대화의 루트만 — 답글·다른 대화·없는 id 면 VALIDATION(스레드 안의 스레드 없음) */
  threadRootId?: string;
  /** 스레드 답글을 채널 타임라인에도(resolveAlsoInChannel). 없으면 서버가 정한다 */
  alsoInChannel?: boolean;
  /** 이 에이전트만 부른다 — 본문에 남이 쓴 글(현황판의 질문)이 섞여, 거기 적힌 @이름 이 보낸 사람의 멘션이 되면 안 될 때 */
  mentionOnly?: string;
};

/** 채널에도 보낸 답글로 자동 판정하는 서로 다른 에이전트 멘션 수 */
const ALSO_IN_CHANNEL_AUTO_AGENTS = 2;

/**
 * 사람 글을 채널 타임라인에도 보일지 — 스레드 답글만 대상이고(아니면 늘 false, 오류 아님), 명시한 값이 이기며, 없으면(옛 웹) 토큰화한
 * 멘션의 서로 다른 에이전트가 둘 이상일 때 true(스레드 글 채널에도 보이기 설계 「데이터·계약」)
 */
export function resolveAlsoInChannel(input: {
  requested: boolean | undefined;
  threadRootId: string | undefined;
  agentMentionCount: number;
}): boolean {
  if (input.threadRootId === undefined) return false;
  if (input.requested !== undefined) return input.requested;
  return input.agentMentionCount >= ALSO_IN_CHANNEL_AUTO_AGENTS;
}

/**
 * 스레드 안에서 서로 다른 에이전트 2명 이상을 실제로 부른 글을 채널 타임라인에도 올린다(부른 글 기준 설계 「덧붙임 — 스레드 안의
 * 다중 호출도 메인에」). 판정은 실제 런 — 그 글을 트리거로 한 런의 서로 다른 에이전트가 ALSO_IN_CHANNEL_AUTO_AGENTS 명 이상(진행 중·막혀
 * 닫힌 런 포함 — 묶음 줄이 서는 런과 같다). 작성자는 사람·에이전트 모두. 사람이 작성기에서 「채널에도 보내기」를 끈 글은 그대로 둔다 —
 * 끈 값은 따로 저장하지 않지만 서로 다른 에이전트 둘 이상을 멘션한 사람 답글이 0 이면 명시한 false 다(없으면 resolveAlsoInChannel 이 켰다).
 * 켰으면 message.updated 로 알린다(웹이 세션 타임라인에 새로 넣는다). 대상이 아니거나 이미 켜졌으면 아무것도 하지 않고 undefined
 */
export async function markMultiCallInChannel(
  db: DbOrTx,
  bus: ServerBus,
  messageId: string,
): Promise<Message | undefined> {
  const row = await one(db.select().from(messages).where(eq(messages.id, messageId)));
  if (!row || row.threadRootId === null || row.alsoInChannel === 1 || row.kind !== "normal") return undefined;
  if (row.authorType !== "user" && row.authorType !== "agent") return undefined;
  const message = rowToMessage(row);
  if (message.authorType === "user" && new Set(message.mentions.agents).size >= ALSO_IN_CHANNEL_AUTO_AGENTS)
    return undefined;
  const called = await db
    .selectDistinct({ agentId: runs.agentId })
    .from(runs)
    .where(eq(runs.triggerMessageId, messageId));
  if (called.length < ALSO_IN_CHANNEL_AUTO_AGENTS) return undefined;
  const updated = await one(
    db
      .update(messages)
      .set({ alsoInChannel: 1 })
      .where(and(eq(messages.id, messageId), eq(messages.alsoInChannel, 0)))
      .returning(),
  );
  if (!updated) return undefined;
  const result = rowToMessage(updated);
  await bus.emit("message.updated", { message: result });
  return result;
}

export type CreateAgentMessageInput = {
  /** 함수면 같은 트랜잭션에서 세션을 고르거나 만든다 — 자동화의 글을 채널로 보낸 것(runs/proactive-sessions.ts) */
  conversationId: string | PickConversation;
  agentId: string;
  runId?: string;
  /** 브리지 outboundId — 중복 제거 키 */
  externalId: string;
  /** 플러그인이 보낸 평문 @handle 본문 — 토큰화해 저장한다 */
  bodyMd: string;
  components?: z.input<typeof ComponentsV1>;
  /** 변환을 마친 A2UI 카드(surfaces/express.ts) — components 와 함께 오지 않는다 */
  surface?: NewSurface | undefined;
  /** 브리지가 올린 같은 채널·미묶음 첨부만 묶고 나머지는 뺀다(스펙 4.4) */
  attachmentIds?: string[];
  /** 정본을 낸 쪽(claimBridgeAttachments) — 그쪽이 올린 첨부만 묶는다. 없으면(스냅숏 답) 아무것도 묶지 않는다 */
  uploadedBy?: UploadedBy;
  replyTo?: string;
  threadRootId?: string;
  /** 에이전트가 먼저 보낸 글 — 하루 한도에 센다(runs/proactive.ts) */
  proactive?: boolean;
};

export type CreateAutomationMessageInput = {
  /** 함수면 같은 트랜잭션에서 대화를 고르거나 만든다 — 자동화 자기 세션(automations/post.ts) */
  conversationId: string | PickConversation;
  automationId: string;
  /** 자동화에 저장된 평문 @handle 문구 — 사람 메시지와 같은 참가자 집합으로 토큰화한다(계획 판정 PA1) */
  bodyMd: string;
  /**
   * 문구 아래 빈 줄 하나 뒤에 붙이는 웹훅 원문 블록. 토큰화하지 않고 그 안의 멘션 토큰 꼴은 무력화한다(neutralizeMentionTokens) —
   * 바깥 서비스가 보낸 글(이슈 본문·커밋 메시지)의 @핸들이 런·푸시·채널 참여를 만들면 안 된다. 멘션은 문구에서만 나온다
   */
  extraMd?: string;
};

export type CreateSystemMessageInput = {
  conversationId: string;
  kind: SystemKind;
  bodyMd: string;
  /** kind 는 인자 kind 로 채운다 */
  systemMeta?: Omit<SystemMeta, "kind"> & { kind?: SystemKind };
  components?: z.input<typeof ComponentsV1>;
  /** 없으면 지금. 「오늘 이미 남겼나」를 created_at 으로 가리는 쪽(런 관문)이 자기 시계를 넘긴다 */
  createdAt?: Date;
  /** 그 일이 스레드에서 일어났으면 그 루트 — 시스템 메시지도 스레드에 남는다 */
  threadRootId?: string;
};

/**
 * roots = 루트만(답글 제외 — 제어 도구 read_messages, 에이전트가 읽는 채널), channel = 웹 세션 타임라인(루트 + 채널에도 보낸 답글),
 * all = 재동기화(답글 포함), threadRootId = 그 루트와 답글
 */
export type MessageScope = "roots" | "channel" | "all" | { threadRootId: string };

export type ListMessagesOptions = {
  limit: number;
  beforeSeq?: number;
  afterSeq?: number;
  /** 있으면 before·after 는 보지 않는다 — 그 seq 를 가운데 둔 한 페이지 */
  aroundSeq?: number;
  /** 기본 "roots" */
  scope?: MessageScope;
  /** 있으면 그 대화의 메시지만(대화 경로 REST — 채널 세션 스펙 「wire·REST」 장). seq 는 채널 번호 그대로라 커서는 채널 경로와 같다 */
  conversationId?: string;
};

/** hasMore = 더 옛것이 있다(afterSeq 로 읽었으면 더 새것). hasMoreAfter 는 around 페이지에만 — 더 새것이 있다 */
export type MessagePage = { messages: Message[]; hasMore: boolean; hasMoreAfter?: boolean };

/** 스레드 요약에 싣는 에이전트 수 상한(ThreadSummary.agentIds) */
const THREAD_SUMMARY_AGENTS = 10;
/** 스레드 요약에 싣는 참여자 수 상한(ThreadSummary.participants) */
const THREAD_SUMMARY_PARTICIPANTS = 10;

/** threadSummary 는 싣지 않는다 — 집계 질의가 필요해 클라이언트 경로(hydrateForClient)가 붙인다 */
export function rowToMessage(row: MessageRow): Message {
  return parseStored(
    Message,
    {
      id: row.id,
      channelId: row.channelId,
      conversationId: row.conversationId,
      seq: row.seq,
      kind: row.kind,
      authorType: row.authorType,
      authorId: row.authorId ?? undefined,
      bodyMd: row.bodyMd,
      mentions: row.mentions,
      attachments: row.attachments,
      components: row.components ?? undefined,
      componentState: row.componentState ?? undefined,
      systemMeta: row.systemMeta ?? undefined,
      replyTo: row.replyTo ?? undefined,
      threadRootId: row.threadRootId ?? undefined,
      ...(row.alsoInChannel === 1 ? { alsoInChannel: true } : {}),
      runId: row.runId ?? undefined,
      clientMsgId: row.clientMsgId ?? undefined,
      externalId: row.externalId ?? undefined,
      createdAt: row.createdAt.toISOString(),
      editedAt: row.editedAt?.toISOString(),
      deletedAt: row.deletedAt?.toISOString(),
    },
    "message",
  );
}

/**
 * 클라이언트가 볼 Message 에 상호작용 기록을 붙인다(설계 4.1·4.2).
 * 카드(components·surface)가 있는 메시지만 고른다 — 보통 한 페이지에 0~2건이고, 하나도 없으면 질의하지 않는다.
 * 서버 내부에서만 쓸 Message 에는 붙이지 않는다(트랜잭션마다 질의가 늘어난다).
 */
export async function withInteractions(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const ids = msgs.filter((m) => m.components !== undefined || m.surface !== undefined).map((m) => m.id);
  if (ids.length === 0) return msgs;
  const rows = await db
    .select()
    .from(componentInteractions)
    .where(inArray(componentInteractions.messageId, ids))
    .orderBy(asc(componentInteractions.createdAt), asc(componentInteractions.id));
  const byMessage = new Map<string, MessageInteraction[]>();
  for (const r of rows) {
    const list = byMessage.get(r.messageId) ?? [];
    list.push({
      id: r.id,
      componentId: r.componentId,
      userId: r.userId,
      itemId: r.itemId,
      values: r.values,
      createdAt: r.createdAt.toISOString(),
    });
    byMessage.set(r.messageId, list);
  }
  return msgs.map((m) => {
    const list = byMessage.get(m.id);
    if (!list) return m;
    // 넘치면 최신 쪽 20건을 남긴다 — 오래된 것이 잘린다(설계 3장)
    return { ...m, interactions: list.slice(-INTERACTIONS_MAX) };
  });
}

/**
 * 루트 메시지에 threadSummary 를 붙인다 — 채널마다 집계 질의 한 번(N+1 없음). 이미 요약을 실은 루트는 건너뛴다
 * (답글 저장이 방금 계산해 보낸 message.updated). 답글이 없는 루트는 그대로다.
 */
export async function withThreadSummaries(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const byChannel = new Map<string, Message[]>();
  for (const m of msgs) {
    if (m.threadRootId !== undefined || m.threadSummary !== undefined) continue;
    const roots = byChannel.get(m.channelId);
    if (roots) roots.push(m);
    else byChannel.set(m.channelId, [m]);
  }
  if (byChannel.size === 0) return msgs;
  const summaries = new Map<string, ThreadSummary>();
  for (const [channelId, roots] of byChannel) {
    for (const [rootId, summary] of await summarizeThreads(db, channelId, roots))
      summaries.set(rootId, summary);
  }
  return msgs.map((m) => {
    const summary = summaries.get(m.id);
    return summary ? { ...m, threadSummary: summary } : m;
  });
}

/**
 * 자동화 글에 그 자동화의 이름(automationName)을 붙인다 — 이름을 풀 목록 API 가 admin 전용이라 member 는 이것으로 본다(이름은
 * 비밀이 아니다 — 푸시에도 간다). 지운 자동화면 붙이지 않는다. 자동화 글이 없으면 질의하지 않고, 있으면 작성자 id 로 한 번
 */
export async function withAutomationNames(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const ids = [
    ...new Set(msgs.flatMap((m) => (m.authorType === "automation" && m.authorId ? [m.authorId] : []))),
  ];
  if (ids.length === 0) return msgs;
  const names = new Map(
    (
      await db
        .select({ id: automations.id, name: automations.name })
        .from(automations)
        .where(inArray(automations.id, ids))
    ).map((r) => [r.id, r.name]),
  );
  return msgs.map((m) => {
    const name = m.authorType === "automation" && m.authorId ? names.get(m.authorId) : undefined;
    return name === undefined ? m : { ...m, automationName: name };
  });
}

/** runRoot 를 붙일 런 id — 에이전트 메시지의 runId, run_error 시스템 메시지의 systemMeta.runId */
function runIdForRoot(m: Message): string | undefined {
  if (m.authorType === "agent") return m.runId;
  if (m.kind === "system" && m.systemMeta?.kind === "run_error") return m.systemMeta.runId;
  return undefined;
}

/**
 * 에이전트 메시지와 run_error 시스템 메시지에 그 런의 루트(runRoot)를 붙인다 — 웹이 여러 에이전트 답을 루트 글 아래 묶는다(답 묶음
 * 설계). 대상이 없으면 질의하지 않고, 있으면 런 id 로 한 번(N+1 없음). 런 행이 없으면(지운 채널 등) 붙이지 않는다
 */
export async function withRunRoots(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const ids = [...new Set(msgs.flatMap((m) => runIdForRoot(m) ?? []))];
  if (ids.length === 0) return msgs;
  const byRun = new Map(
    (
      await db
        .select({
          id: runs.id,
          agentId: runs.agentId,
          rootMessageId: runs.rootMessageId,
          triggerMessageId: runs.triggerMessageId,
          triggerKind: runs.triggerKind,
        })
        .from(runs)
        .where(inArray(runs.id, ids))
    ).map((r) => [r.id, r]),
  );
  return msgs.map((m) => {
    const id = runIdForRoot(m);
    const run = id === undefined ? undefined : byRun.get(id);
    if (!run) return m;
    return {
      ...m,
      runRoot: {
        runId: run.id,
        agentId: run.agentId,
        rootMessageId: run.rootMessageId,
        ...(run.triggerMessageId ? { triggerMessageId: run.triggerMessageId } : {}),
        ...(run.triggerKind === "gather" ? { gather: true as const } : {}),
      },
    };
  });
}

/**
 * rootRuns 를 붙일 글 — 묶음 루트가 될 수 있는 보통 글(사람 또는 에이전트): 최상위 글과 스레드 답글 모두(스레드 패널 안에서도 묶는다 —
 * 부른 글 기준 설계 덧붙임). 웹 bundles.ts canRoot 의 패널 모드와 같은 조건
 */
const canRootRuns = (m: Message): boolean =>
  (m.authorType === "user" || m.authorType === "agent") && m.kind === "normal";

/**
 * 글에 그 글이 부른 런 목록(rootRuns)을 붙인다 — 메시지 없이 중지·실패한 런도 새로 불러온 뒤 묶음 줄이 서게(답 묶음 설계 「줄의 원천은
 * 런」). 「그 글이 부른 런」은 triggerMessageId 가 그 글인 런, trigger 가 없으면 rootMessageId 가 그 글인 런이다(부른 글 기준
 * 설계). 대상이 없으면 질의하지 않고, 있으면 runs_trigger·runs_root 인덱스로 한 번. 글마다 최근 ROOT_RUNS_MAX 개를 런 id 순으로
 * 싣고, 런이 없는 글에는 붙이지 않는다
 */
export async function withRootRuns(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const ids = [...new Set(msgs.flatMap((m) => (canRootRuns(m) ? [m.id] : [])))];
  if (ids.length === 0) return msgs;
  const byAnchor = new Map<string, MessageRootRun[]>();
  const rows = await db
    .select({
      id: runs.id,
      agentId: runs.agentId,
      status: runs.status,
      rootMessageId: runs.rootMessageId,
      triggerMessageId: runs.triggerMessageId,
      triggerKind: runs.triggerKind,
    })
    .from(runs)
    .where(
      or(
        inArray(runs.triggerMessageId, ids),
        and(isNull(runs.triggerMessageId), inArray(runs.rootMessageId, ids)),
      ),
    )
    .orderBy(desc(runs.id));
  for (const r of rows) {
    const anchor = r.triggerMessageId ?? r.rootMessageId;
    const list = byAnchor.get(anchor) ?? [];
    if (list.length >= ROOT_RUNS_MAX) continue;
    list.push({
      runId: r.id,
      agentId: r.agentId,
      status: r.status as RunStatus,
      ...(r.triggerMessageId ? { triggerMessageId: r.triggerMessageId } : {}),
      ...(r.triggerKind === "gather" ? { gather: true as const } : {}),
    });
    byAnchor.set(anchor, list);
  }
  return msgs.map((m) => {
    const list = canRootRuns(m) ? byAnchor.get(m.id) : undefined;
    return list ? { ...m, rootRuns: [...list].reverse() } : m;
  });
}

/**
 * 러너 에이전트의 글에 그것을 쓴 실행의 프로그램과 모델 이름을 붙인다(실행 프로그램 스펙 7장). 앞 버전의 서버가 남긴 행(program 이 null)은
 * 에이전트의 것으로 본다. 지운 글은 작성자와 시각만 나가므로 붙이지 않는다
 */
export async function withAnsweredBy(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const of = (m: Message) =>
    m.authorType === "agent" && m.kind === "normal" && m.deletedAt === undefined ? m.runId : undefined;
  const ids = [...new Set(msgs.flatMap((m) => of(m) ?? []))];
  if (ids.length === 0) return msgs;
  const rows = await db
    .select({ id: runs.id, ran: runs.program, agent: agents.program, model: runs.modelLabel })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(inArray(runs.id, ids));
  const byRun = new Map(rows.map((r) => [r.id, r]));
  return msgs.map((m) => {
    const run = byRun.get(of(m) ?? "");
    const program = run?.ran ?? run?.agent;
    if (!run || !program) return m;
    return { ...m, answeredBy: { program, ...(run.model === null ? {} : { model: run.model }) } };
  });
}

/**
 * 위임 글에 위임 요약(delegation)을 붙인다(위임 모아 받기 스펙 「진행 상태」) — 위임 글은 런이 낸 에이전트 글뿐이라 그런 글이 없으면
 * 질의하지 않고, 있으면 위임이 있는 글을 질의 한 번으로 고른 뒤 그 글마다 위임·구성원·런을 읽는다(한 페이지에 위임은 몇 개다)
 */
export async function withDelegations(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const ids = msgs.flatMap((m) =>
    m.authorType === "agent" && m.kind === "normal" && m.runId !== undefined ? [m.id] : [],
  );
  if (ids.length === 0) return msgs;
  const summaries = await delegationSummaries(db, ids);
  if (summaries.size === 0) return msgs;
  return msgs.map((m) => {
    const delegation = summaries.get(m.id);
    return delegation ? { ...m, delegation } : m;
  });
}

/** 시키지 않았는데 그 실행이 현황에 올린 항목(현황판 스펙 14절) — 에이전트 글에만 */
async function withOwnItems(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const items = await ownItemsOf(
    db,
    msgs.flatMap((m) =>
      m.authorType === "agent" && m.kind === "normal" && m.runId !== undefined && m.deletedAt === undefined
        ? [m.id]
        : [],
    ),
  );
  if (items.size === 0) return msgs;
  return msgs.map((m) => {
    const boardItemIds = items.get(m.id);
    return boardItemIds ? { ...m, boardItemIds } : m;
  });
}

/** 클라이언트가 볼 Message — A2UI 카드·상호작용 기록·리액션·스레드 요약·자동화 이름·런 루트·위임 요약. REST·구독 ack·wire 팬아웃이 쓴다 */
export async function hydrateForClient(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  return withAnsweredBy(
    db,
    await withOwnItems(
      db,
      await withDelegations(
        db,
        await withRootRuns(
          db,
          await withRunRoots(
            db,
            await withAutomationNames(
              db,
              await withThreadSummaries(
                db,
                await withReactions(db, await withInteractions(db, await withSurfaces(db, msgs))),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

/**
 * 페이지 답글이 가리키는 루트 중 페이지에 없는 것 — 요약을 실어 seq 순. lastSeq 재동기화가 쓴다: 루트는 seq ≤ lastSeq 라
 * 페이지에 없고, 끊긴 사이 발행된 루트 message.updated 는 소켓이 못 받았다. 루트 읽기는 질의 한 번(N+1 없음)
 */
export async function threadRootsOf(db: DbOrTx, channelId: string, page: Message[]): Promise<Message[]> {
  const inPage = new Set(page.map((m) => m.id));
  const rootIds = [
    ...new Set(page.flatMap((m) => (m.threadRootId && !inPage.has(m.threadRootId) ? [m.threadRootId] : []))),
  ];
  if (rootIds.length === 0) return [];
  const rows = await db
    .select()
    .from(messages)
    .where(
      and(eq(messages.channelId, channelId), inArray(messages.id, rootIds), isNull(messages.threadRootId)),
    )
    .orderBy(asc(messages.seq));
  return hydrateForClient(db, rows.map(rowToMessage));
}

/** 루트의 스레드 요약. 답글이 없거나 루트가 없으면 undefined */
export async function threadSummaryOf(db: DbOrTx, rootId: string): Promise<ThreadSummary | undefined> {
  const root = await one(
    db
      .select({ channelId: messages.channelId, authorType: messages.authorType, authorId: messages.authorId })
      .from(messages)
      .where(eq(messages.id, rootId)),
  );
  if (!root) return undefined;
  return (
    await summarizeThreads(db, root.channelId, [
      { id: rootId, authorType: root.authorType, authorId: root.authorId ?? undefined },
    ])
  ).get(rootId);
}

type ThreadRootAuthor = { id: string; authorType: string; authorId?: string | undefined };

/**
 * (루트, 작성자)별로 묶은 한 번의 질의를 루트별로 합친다. count 는 시스템 메시지를 포함한 모든 답글(지운 답글은 뺀다),
 * agentIds 는 가장 최근에 답한 에이전트부터 최대 10. channel_id 조건은 (channel_id, thread_root_id, seq) 인덱스를 타려고 둔다.
 * participants 는 사람·에이전트 답글 작성자를 최근 순으로, 답글을 안 쓴 루트 작성자는 맨 뒤 — 루트 작성자는 호출자가 이미 가진
 * 루트에서 받는다(질의를 늘리지 않게).
 */
async function summarizeThreads(
  db: DbOrTx,
  channelId: string,
  roots: ThreadRootAuthor[],
): Promise<Map<string, ThreadSummary>> {
  const rootIds = roots.map((r) => r.id);
  const rows = await db
    .select({
      rootId: messages.threadRootId,
      authorType: messages.authorType,
      authorId: messages.authorId,
      count: sql<number>`count(*)::int`,
      lastAt: sql<Date>`max(${messages.createdAt})`.mapWith(messages.createdAt),
      lastSeq: sql<number>`max(${messages.seq})`,
    })
    .from(messages)
    .where(
      and(
        eq(messages.channelId, channelId),
        inArray(messages.threadRootId, rootIds),
        // 지운 답글은 세지 않는다(메시지 수정·삭제 스펙 5.5) — 참여자·마지막 시각에서도 빠진다
        isNull(messages.deletedAt),
      ),
    )
    .groupBy(messages.threadRootId, messages.authorType, messages.authorId);
  const byRoot = new Map<string, typeof rows>();
  for (const r of rows) {
    if (r.rootId === null) continue;
    const group = byRoot.get(r.rootId);
    if (group) group.push(r);
    else byRoot.set(r.rootId, [r]);
  }
  const rootAuthors = new Map(roots.map((r) => [r.id, r]));
  const out = new Map<string, ThreadSummary>();
  for (const [rootId, group] of byRoot) {
    const recent = group
      .filter((r) => (r.authorType === "agent" || r.authorType === "user") && r.authorId !== null)
      .sort((a, b) => b.lastSeq - a.lastSeq);
    const agentIds = recent
      .filter((r) => r.authorType === "agent")
      .slice(0, THREAD_SUMMARY_AGENTS)
      .map((r) => r.authorId as string);
    const participants = recent.map((r) => ({
      kind: r.authorType as "user" | "agent",
      id: r.authorId as string,
    }));
    const root = rootAuthors.get(rootId);
    if (
      root &&
      (root.authorType === "user" || root.authorType === "agent") &&
      root.authorId !== undefined &&
      !participants.some((p) => p.kind === root.authorType && p.id === root.authorId)
    ) {
      participants.push({ kind: root.authorType, id: root.authorId });
    }
    out.set(rootId, {
      count: group.reduce((sum, r) => sum + r.count, 0),
      lastAt: new Date(Math.max(...group.map((r) => r.lastAt.getTime()))).toISOString(),
      agentIds,
      participants: participants.slice(0, THREAD_SUMMARY_PARTICIPANTS),
    });
  }
  return out;
}

/** createUserMessage 의 메시지만 */
export async function createUserMessage(
  db: Db,
  bus: ServerBus,
  input: CreateUserMessageInput,
): Promise<Message> {
  return (await sendUserMessage(db, bus, input)).message;
}

/**
 * (authorId, clientMsgId) 가 이미 있으면 그 메시지를 돌려준다(이벤트 없음 — 대화도 고르지 않는다: 새 세션 첫 메시지의 재전송이 세션을
 * 또 만들지 않게, 채널 세션 계획 판정 PS9). 새로 저장했을 때만 커밋 뒤 message.created. 고른 대화는 쓰기 검사를 지난다(보관 채널
 * CHANNEL_ARCHIVED → 닫힌 대화 CONVERSATION_CLOSED). 대화를 새로 만들었으면 message.created 앞에 conversation.created.
 * 쓴 사람과 멘션된 사람은 같은 트랜잭션에서 채널에 들어온다(자동 참여, 팀 스펙 「채널 참여」 절) — 누가 새로 들어왔으면
 * message.created 뒤에 channel.member.changed 한 번
 */
export async function sendUserMessage(
  db: Db,
  bus: ServerBus,
  input: CreateUserMessageInput,
): Promise<{ message: Message; created: boolean; conversation?: Conversation }> {
  const result = await db.tx(async (tx) => {
    const existing = await one(
      tx
        .select()
        .from(messages)
        .where(and(eq(messages.authorId, input.authorId), eq(messages.clientMsgId, input.clientMsgId))),
    );
    // 재전송(ack 유실)은 잡기 전에 돌아간다 — 처음 메시지가 이미 묶은 첨부를 「쓸 수 없는 첨부」로 거절하지 않게
    if (existing)
      return {
        message: rowToMessage(existing),
        created: false,
        root: undefined,
        joined: false,
        systemMessages: [],
      };
    const picked =
      typeof input.conversationId === "string"
        ? { conversationId: input.conversationId }
        : await input.conversationId(tx);
    const conversation = await assertConversationWritable(tx, picked.conversationId);
    const { channelId } = conversation;
    const claimed = await claimUserAttachments(tx, {
      ids: input.attachments ?? [],
      channelId,
      userId: input.authorId,
    });
    const kind = await channelKind(tx, channelId);
    const message = await storeMessage(tx, conversation, input.threadRootId, async () => {
      const { bodyMd, mentions: named } = await userMentions(
        tx,
        { channelId, conversationId: conversation.id },
        input.bodyMd,
      );
      const mentions = input.mentionOnly === undefined ? named : { users: [], agents: [input.mentionOnly] };
      const alsoInChannel = resolveAlsoInChannel({
        requested: input.alsoInChannel,
        threadRootId: input.threadRootId,
        agentMentionCount: new Set(mentions.agents).size,
      });
      return {
        kind: "normal",
        authorType: "user",
        authorId: input.authorId,
        bodyMd,
        mentions,
        alsoInChannel: alsoInChannel ? 1 : 0,
        attachments: claimed,
        replyTo: input.replyTo ?? null,
        clientMsgId: input.clientMsgId,
        createdAt: new Date(),
      };
    });
    await markBound(
      tx,
      claimed.map((a) => a.id),
      message.id,
    );
    const now = new Date();
    // 모두 부른다 — some 이면 앞에서 true 가 나올 때 뒤 사람을 건너뛴다. 자동 참여는 누구나 읽는 채널만 — 비공개 채널은 초대로만 들어오고, direct 의 참여자는 고정이고
    // (보낸 사람도 이미 참여자) DM 은 주인 하나다
    const joined =
      kind !== undefined &&
      isPlainChannel({ kind }) &&
      (
        await mapAsync([input.authorId, ...message.mentions.users], async (userId) =>
          joinChannelIfAbsent(tx, channelId, userId, now),
        )
      ).includes(true);
    // 새 대화는 첫 메시지를 담은 뒤의 행(last_seq·last_message_at)으로 알린다
    const newConversation = picked.created && (await getConversation(tx, picked.created.id));
    return {
      message,
      created: true,
      root: await updatedRoot(tx, message),
      joined,
      newConversation,
      systemMessages: picked.systemMessages ?? [],
    };
  });
  if (result.newConversation)
    await bus.emit("conversation.created", { conversation: result.newConversation });
  for (const system of result.systemMessages) await emitCreated(bus, system, undefined);
  if (result.created) await emitCreated(bus, result.message, result.root);
  if (result.joined) {
    await bus.emit("channel.member.changed", {
      channelId: result.message.channelId,
      members: await listMembers(db, result.message.channelId),
    });
  }
  return {
    message: result.message,
    created: result.created,
    ...(result.newConversation ? { conversation: result.newConversation } : {}),
  };
}

export type EditMessageInput = { messageId: string; userId: string; bodyMd: string };

/**
 * 고치고 지울 수 있는 글인가 — 카드(components 나 A2UI 카드가 있는 글)·시스템 글은 고치기·지우기 모두 VALIDATION(스펙 결정 6). 승인·확인
 * 카드, 위임·서브세션 상태 글, run_error 카드처럼 상태가 걸린 글이 짝을 잃지 않게
 */
async function assertChangeable(tx: DbOrTx, message: Message): Promise<void> {
  // A2UI 카드는 메시지 행에 없다(surfaces/store.ts). 에이전트가 없앤 카드는 막지 않는다
  if (
    message.kind !== "normal" ||
    message.components !== undefined ||
    (message.authorType === "agent" && (await hasSurface(tx, message.id)))
  )
    throw apiError("VALIDATION", "카드와 시스템 메시지는 수정하거나 삭제할 수 없습니다");
}

/**
 * 고치기·지우기의 쓰기 판정 — 보내기(wire message.send)와 같은 거절: 보관한 채널 CHANNEL_ARCHIVED → 읽기 전용 DM DM_READ_ONLY → 닫힌 세션
 * CONVERSATION_CLOSED. 관리자도 같다(보관은 「그대로 얼린다」 — 스펙 5.2)
 */
async function assertMessageWritable(tx: DbOrTx, message: Message): Promise<void> {
  const channel = await assertChannelWritable(tx, message.channelId);
  await assertDmWritable(tx, channel);
  await assertConversationWritable(tx, message.conversationId);
}

/**
 * 읽을 수 있는 메시지 한 행과 그 채널 — 없거나 못 읽으면 NOT_FOUND(남의 DM 의 글도 없는 글과 같다). 고치기·지우기가 권한보다 먼저 부른다
 */
async function readableForChange(
  tx: DbOrTx,
  messageId: string,
  userId: string,
): Promise<{ message: Message; channel: { id: string; kind: string; dmOwnerId: string | null } }> {
  const row = await one(tx.select().from(messages).where(eq(messages.id, messageId)));
  const channel =
    row &&
    (await one(
      tx
        .select({ id: channels.id, kind: channels.kind, dmOwnerId: channels.dmOwnerId })
        .from(channels)
        .where(eq(channels.id, row.channelId)),
    ));
  if (!row || !channel) throw apiError("NOT_FOUND", "message not found");
  await assertChannelReadable(tx, channel, userId);
  return { message: rowToMessage(row), channel };
}

/**
 * 사람이 자기 글을 고친다(메시지 수정·삭제 스펙 5.1~5.3). 거절 순서: NOT_FOUND(못 읽음) → VALIDATION(카드·시스템, 사람 글이 아님) →
 * CONFLICT(지운 글) → FORBIDDEN(작성자 아님) → 보내기의 쓰기 판정 → VALIDATION(첨부가 없는 글의 빈 본문 — 보내기와 같은 규칙). 본문·멘션
 * (보내기와 같은 규칙으로 다시 센다)·edited_at 을 바꾸고 커밋 뒤 message.updated. 고치기는 런·알림·채널 참여를 만들지 않는다(스펙 2.1 —
 * 라우터를 부르지 않고 message.created 도 내지 않는다). 검색 색인은 FTS 트리거(messages_fts_au)가 따라간다. 클라이언트 모양으로 돌려준다
 */
export async function editMessage(db: Db, bus: ServerBus, input: EditMessageInput): Promise<Message> {
  const updated = await db.tx(async (tx) => {
    const { message } = await readableForChange(tx, input.messageId, input.userId);
    await assertChangeable(tx, message);
    if (message.authorType !== "user") throw apiError("VALIDATION", "사람이 쓴 메시지만 수정할 수 있습니다");
    if (message.deletedAt !== undefined) throw apiError("CONFLICT", "삭제한 메시지는 수정할 수 없습니다");
    if (!canEditMessage(message, input.userId)) throw apiError("FORBIDDEN", "내 메시지만 수정할 수 있습니다");
    await assertMessageWritable(tx, message);
    if (input.bodyMd.trim() === "" && message.attachments.length === 0)
      throw apiError("VALIDATION", "본문이나 첨부 중 하나는 있어야 합니다", { field: "bodyMd" });
    const { bodyMd, mentions } = await userMentions(
      tx,
      { channelId: message.channelId, conversationId: message.conversationId },
      input.bodyMd,
    );
    const row = await one(
      tx
        .update(messages)
        .set({ bodyMd, mentions, editedAt: new Date() })
        .where(eq(messages.id, message.id))
        .returning(),
    );
    if (!row) throw apiError("NOT_FOUND", "message not found");
    return rowToMessage(row);
  });
  await bus.emit("message.updated", { message: updated });
  return (await hydrateForClient(db, [updated]))[0] ?? updated;
}

export type DeleteMessageInput = { messageId: string; userId: string };
export type DeleteMessageDeps = {
  /** 사람 「중지」와 같은 길(orchestrator.abort) — 트리거 글이 지워진 줄 선 런을 닫는다 */
  abortRun(runId: string): Promise<void>;
  /** 줄 선 런 하나를 닫다 실패하면 남긴다 — 지우기는 이미 커밋됐으니 나머지 런을 계속 닫는다 */
  logger: { error(obj: object, msg: string): void };
  /**
   * 지운 글이 그 세션 자동 제목의 출처면 제목을 기본값으로 되돌리고 바뀐 대화를 돌려준다(conversations/service.ts resetAutoTitleOf).
   * 지우기 트랜잭션 안에서 부른다. conversations/service 가 이 모듈을 가져오므로 끼워 넣는다(보내기의 PickConversation 과 같은 까닭)
   */
  resetAutoTitle(tx: DbOrTx, message: Message): Promise<Conversation | undefined>;
};

/**
 * 글을 지운다(메시지 수정·삭제 스펙 결정 2·3·6, 5.1). 거절 순서: NOT_FOUND(못 읽음) → VALIDATION(카드·시스템·위임 글·서브세션을 연 글,
 * 사람·에이전트 글이 아님) → CONFLICT(이미 지움) → FORBIDDEN(canDeleteMessage) → 보내기의 쓰기 판정. 행은 흔적으로 남기고(스레드 답글·흔적 줄이 기댄다) 한
 * 트랜잭션에서 deleted_at·deleted_by·빈 본문·빈 멘션·빈 첨부 칸을 쓰고 첨부 행과 반응 행을 지운다 — 블롭은 기존 정리 작업이 「어느 첨부 행도
 * 안 가리키는 블롭」으로 치운다. 검색 색인은 FTS 트리거가 빈 본문으로 갈아 끼운다. 커밋 뒤 message.updated(답글이면 새 요약을 실은 루트도),
 * 그다음 그 글이 부른 줄 선 런을 닫는다 — 지운 지시를 실행하지 않게(하나가 실패해도 남기고 나머지를 닫는다). 이미 도는 런은 그대로 둔다.
 * 지운 글이 세션 자동 제목의 출처면 같은 트랜잭션에서 제목을 기본값으로 되돌리고 conversation.updated(스펙 5.5). 흔적 모양(클라이언트
 * 모양)으로 돌려준다
 */
export async function deleteMessage(
  db: Db,
  bus: ServerBus,
  deps: DeleteMessageDeps,
  input: DeleteMessageInput,
): Promise<Message> {
  return db.section(async () => {
    const result = await db.tx(async (tx) => {
      const { message, channel } = await readableForChange(tx, input.messageId, input.userId);
      await assertChangeable(tx, message);
      if (message.authorType !== "user" && message.authorType !== "agent")
        throw apiError("VALIDATION", "사람과 에이전트가 쓴 메시지만 삭제할 수 있습니다");
      // 위임 글(서브세션 앵커 포함)은 위임 상태가 걸린 글이다 — 위임 id 가 그 글의 id 다(delegations/summary.ts)
      if (
        await one(tx.select({ id: delegations.id }).from(delegations).where(eq(delegations.id, message.id)))
      )
        throw apiError("VALIDATION", "위임 메시지는 삭제할 수 없습니다");
      // 서브세션을 연 글(앵커)도 상태 글이다 — 위임 행이 없어도(위임 기록은 실패를 삼킨다) 서브세션이 그 글을 가리키면 막는다
      if (
        await one(
          tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(eq(conversations.originMessageId, message.id)),
        )
      )
        throw apiError("VALIDATION", "서브세션을 연 메시지는 삭제할 수 없습니다");
      if (message.deletedAt !== undefined) throw apiError("CONFLICT", "이미 삭제한 메시지입니다");
      if (!(await canDeleteMessage(tx, message, channel, input.userId)))
        throw apiError("FORBIDDEN", "이 메시지를 삭제할 수 없습니다");
      await assertMessageWritable(tx, message);
      const now = new Date();
      await tx.delete(attachments).where(eq(attachments.messageId, message.id));
      await tx.delete(messageReactions).where(eq(messageReactions.messageId, message.id));
      const row = await one(
        tx
          .update(messages)
          .set({
            bodyMd: "",
            mentions: { users: [], agents: [] },
            attachments: [],
            deletedAt: now,
            deletedBy: input.userId,
          })
          .where(and(eq(messages.id, message.id), isNull(messages.deletedAt)))
          .returning(),
      );
      if (!row) throw apiError("CONFLICT", "이미 삭제한 메시지입니다");
      const deleted = rowToMessage(row);
      const queued = (
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.status, "queued"),
              or(
                eq(runs.triggerMessageId, message.id),
                and(isNull(runs.triggerMessageId), eq(runs.rootMessageId, message.id)),
              ),
            ),
          )
          .orderBy(asc(runs.createdAt), asc(runs.id))
      ).map((r) => r.id);
      return {
        deleted,
        root: await updatedRoot(tx, deleted),
        queued,
        conversation: await deps.resetAutoTitle(tx, message),
      };
    });
    await bus.emit("message.updated", { message: result.deleted });
    if (result.root) await bus.emit("message.updated", { message: result.root });
    if (result.conversation) await bus.emit("conversation.updated", { conversation: result.conversation });
    for (const runId of result.queued) {
      try {
        await deps.abortRun(runId);
      } catch (err) {
        deps.logger.error(
          { err, runId, messageId: input.messageId },
          "aborting run of deleted message failed",
        );
      }
    }
    return (await hydrateForClient(db, [result.deleted]))[0] ?? result.deleted;
  });
}

/**
 * externalId 가 이미 있으면 그 메시지를 돌려준다(이벤트 없음). components 에는 서버 id 와 componentState 를 붙인다.
 * opts.silent 면 message.created 에 표지를 달아 푸시가 건너뛴다(채널에는 그대로 보인다)
 */
export async function createAgentMessage(
  db: Db,
  bus: ServerBus,
  input: CreateAgentMessageInput,
  opts: { onDroppedAttachments?: (ids: string[]) => void; silent?: boolean } = {},
): Promise<Message> {
  const result = await db.tx(async (tx) => {
    const existing = await one(tx.select().from(messages).where(eq(messages.externalId, input.externalId)));
    if (existing) return { message: rowToMessage(existing), created: false, dropped: [], root: undefined };
    const picked =
      typeof input.conversationId === "string"
        ? { conversationId: input.conversationId }
        : await input.conversationId(tx);
    const conversation = await requireConversation(tx, picked.conversationId);
    const { channelId } = conversation;
    const { accepted, dropped } = await claimBridgeAttachments(tx, {
      ids: input.attachmentIds ?? [],
      channelId,
      by: input.uploadedBy,
    });
    const message = await storeMessage(tx, conversation, input.threadRootId, async () => {
      const now = new Date();
      const kind = await channelKind(tx, channelId);
      const { bodyMd, mentions } =
        kind !== undefined && isChannelLike({ kind })
          ? agentMentions(
              input.bodyMd,
              await sessionParticipants(tx, { channelId, conversationId: conversation.id }),
              await workspaceHandles(tx, { channelId }, input.bodyMd),
            )
          : kind === "direct"
            ? directMentions(
                input.bodyMd,
                await sessionParticipants(tx, { channelId, conversationId: conversation.id }),
                await workspaceHandles(tx, { channelId }, input.bodyMd),
              )
            : await dmMentions(tx, { channelId, conversationId: conversation.id }, input.bodyMd);
      return {
        kind: "normal",
        authorType: "agent",
        authorId: input.agentId,
        bodyMd,
        mentions,
        attachments: accepted,
        ...componentFields(input.components, now),
        replyTo: input.replyTo ?? null,
        runId: input.runId ?? null,
        externalId: input.externalId,
        proactive: input.proactive === true,
        createdAt: now,
      };
    });
    await markBound(
      tx,
      accepted.map((a) => a.id),
      message.id,
    );
    if (input.surface) {
      // 던지면 메시지와 첨부의 묶음도 함께 물린다
      assertAttachments(input.surface.card, accepted);
      await insertSurface(
        tx,
        { messageId: message.id, agentId: input.agentId, now: new Date(message.createdAt) },
        input.surface,
      );
    }
    // 새 대화는 첫 메시지를 담은 뒤의 행으로 알린다(sendUserMessage 와 같다)
    const opened =
      "created" in picked && picked.created ? await getConversation(tx, picked.created.id) : undefined;
    return { message, created: true, dropped, root: await updatedRoot(tx, message), opened };
  });
  if (result.opened) await bus.emit("conversation.created", { conversation: result.opened });
  // 트랜잭션 밖에서 — 호출자의 로그가 커밋을 붙잡지 않게
  if (result.dropped.length > 0) opts.onDroppedAttachments?.(result.dropped);
  if (result.created) await emitCreated(bus, result.message, result.root, opts.silent === true);
  return result.message;
}

/**
 * 자동화가 채널 최상위에 게시하는 보통 메시지(자동화 스펙 「게시」 절) — 작성자 automation·authorId 는 자동화 id. 보관한 채널이면
 * CHANNEL_ARCHIVED, 닫힌 대화면 CONVERSATION_CLOSED(같은 트랜잭션에서 본다 — 보관·닫기와 엇갈려도 쓰지 않게). 대화를 고르는 함수가 새로
 * 만들었으면 같은 트랜잭션이라 실패하면 함께 걷히고, 커밋 뒤 message.created 앞에 conversation.created. 멘션된 사람은 사람 멘션처럼 채널에
 * 들어온다(팀 스펙 「채널 참여·멘션·알림」 절). 런은 부르는 쪽이 라우터에 넘겨 만든다
 */
export async function createAutomationMessage(
  db: Db,
  bus: ServerBus,
  input: CreateAutomationMessageInput,
): Promise<Message> {
  const result = await db.tx(async (tx) => {
    const picked =
      typeof input.conversationId === "string"
        ? { conversationId: input.conversationId }
        : await input.conversationId(tx);
    const conversation = await assertConversationWritable(tx, picked.conversationId);
    const { channelId } = conversation;
    const message = await storeMessage(tx, conversation, undefined, async () => {
      const text = tokenize(
        input.bodyMd,
        await userMessageParticipants(tx, channelId),
        await workspaceHandles(tx, { channelId }, input.bodyMd),
      ).bodyMd;
      const bodyMd =
        input.extraMd === undefined ? text : `${text}\n\n${neutralizeMentionTokens(input.extraMd)}`;
      return {
        kind: "normal",
        authorType: "automation",
        authorId: input.automationId,
        bodyMd,
        mentions: parseMentions(bodyMd),
        attachments: [],
        createdAt: new Date(),
      };
    });
    const now = new Date();
    const joined = (
      await mapAsync(message.mentions.users, async (userId) =>
        joinChannelIfAbsent(tx, channelId, userId, now),
      )
    ).includes(true);
    // 새 대화는 첫 메시지를 담은 뒤의 행으로 알린다(sendUserMessage 와 같다)
    const newConversation = picked.created && (await getConversation(tx, picked.created.id));
    return { message, joined, newConversation };
  });
  if (result.newConversation)
    await bus.emit("conversation.created", { conversation: result.newConversation });
  await emitCreated(bus, result.message, undefined);
  if (result.joined) {
    await bus.emit("channel.member.changed", {
      channelId: result.message.channelId,
      members: await listMembers(db, result.message.channelId),
    });
  }
  return result.message;
}

/** 본문은 토큰화하지 않고 mentions 는 비운다 — 시스템 메시지는 라우팅 대상이 아니다. */
export async function createSystemMessage(
  db: Db,
  bus: ServerBus,
  input: CreateSystemMessageInput,
): Promise<Message> {
  const result = await db.tx(async (tx) => {
    const message = await storeSystemMessage(tx, input);
    return { message, root: await updatedRoot(tx, message) };
  });
  await emitCreated(bus, result.message, result.root);
  return result.message;
}

/**
 * 시스템 메시지를 그 트랜잭션에 저장만 한다 — 이벤트는 커밋 뒤 부르는 쪽이 낸다. 새 세션 첫 글과 함께 넣는 초대 알림(세션 에이전트 초대
 * I20)이 첫 글보다 먼저 같은 트랜잭션에 남는다(PickConversation 의 systemMessages)
 */
export async function storeSystemMessage(tx: DbOrTx, input: CreateSystemMessageInput): Promise<Message> {
  return storeMessage(
    tx,
    await requireConversation(tx, input.conversationId),
    input.threadRootId,
    async () => {
      const now = input.createdAt ?? new Date();
      return {
        kind: "system",
        authorType: "system",
        authorId: null,
        bodyMd: input.bodyMd,
        mentions: { agents: [], users: [] },
        ...componentFields(input.components, now),
        systemMeta: { ...input.systemMeta, kind: input.kind },
        createdAt: now,
      };
    },
  );
}

/**
 * seq 오름차순 한 페이지(limit ≤ 200). afterSeq 가 있으면 그 초과에서 가장 오래된 것부터(hasMore = 더 새것이 있다),
 * 없으면 (beforeSeq 미만에서) 가장 최근 것들(hasMore = 더 옛것이 있다). aroundSeq 는 그 seq 이하에서 절반(올림),
 * 초과에서 나머지 — roots·channel 스코프에서 그 seq 가 답글이면 그 루트가 가운데다(검색 결과로 가기 — channel 에서 채널에도
 * 보낸 답글은 그 글 자리).
 * REST 히스토리와 구독 ack 가 쓰는 클라이언트 경로라 상호작용 기록·스레드 요약을 붙여 돌려준다.
 */
export async function listMessages(
  db: DbOrTx,
  channelId: string,
  opts: ListMessagesOptions,
): Promise<MessagePage> {
  const limit = Number.isFinite(opts.limit)
    ? Math.min(Math.max(Math.trunc(opts.limit), 1), MESSAGE_PAGE_MAX)
    : MESSAGE_PAGE_MAX;
  const scope = opts.scope ?? "roots";
  const page = async (cond: SQL | undefined, oldestFirst: boolean, n: number) =>
    db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          opts.conversationId === undefined ? undefined : eq(messages.conversationId, opts.conversationId),
          scopeFilter(scope),
          cond,
        ),
      )
      .orderBy(oldestFirst ? asc(messages.seq) : desc(messages.seq))
      .limit(n + 1);

  if (opts.aroundSeq !== undefined) {
    const center =
      scope === "roots" || scope === "channel"
        ? await rootSeqAt(db, channelId, opts.aroundSeq, scope)
        : opts.aroundSeq;
    const olderN = Math.ceil(limit / 2);
    const newerN = limit - olderN;
    const older = await page(lte(messages.seq, center), false, olderN);
    const newer = await page(gt(messages.seq, center), true, newerN);
    const rows = [...older.slice(0, olderN).reverse(), ...newer.slice(0, newerN)];
    return {
      messages: await hydrateForClient(db, rows.map(rowToMessage)),
      hasMore: older.length > olderN,
      hasMoreAfter: newer.length > newerN,
    };
  }

  const oldestFirst = opts.afterSeq !== undefined;
  const rows = await page(
    and(
      opts.beforeSeq === undefined ? undefined : lt(messages.seq, opts.beforeSeq),
      opts.afterSeq === undefined ? undefined : gt(messages.seq, opts.afterSeq),
    ),
    oldestFirst,
    limit,
  );
  const hasMore = rows.length > limit;
  const slice = rows.slice(0, limit);
  if (!oldestFirst) slice.reverse();
  return { messages: await hydrateForClient(db, slice.map(rowToMessage)), hasMore };
}

function scopeFilter(scope: MessageScope): SQL | undefined {
  if (scope === "roots") return isNull(messages.threadRootId);
  if (scope === "channel") return or(isNull(messages.threadRootId), eq(messages.alsoInChannel, 1));
  if (scope === "all") return undefined;
  return or(eq(messages.id, scope.threadRootId), eq(messages.threadRootId, scope.threadRootId));
}

/**
 * 그 seq 가 답글이면 루트의 seq, 아니면(루트거나 없는 seq) 그대로. channel 범위에서는 채널에도 보낸 답글이 타임라인에 있으니 그 자리 그대로
 */
async function rootSeqAt(
  db: DbOrTx,
  channelId: string,
  seq: number,
  scope: "roots" | "channel",
): Promise<number> {
  const row = await one(
    db
      .select({ threadRootId: messages.threadRootId, alsoInChannel: messages.alsoInChannel })
      .from(messages)
      .where(and(eq(messages.channelId, channelId), eq(messages.seq, seq))),
  );
  if (!row?.threadRootId) return seq;
  if (scope === "channel" && row.alsoInChannel === 1) return seq;
  const root = await one(
    db.select({ seq: messages.seq }).from(messages).where(eq(messages.id, row.threadRootId)),
  );
  return root?.seq ?? seq;
}

/**
 * 1회용 카드를 쓴 것으로 남긴다 — 아이템 하나를 보내면 그 카드의 버튼·셀렉트·모달이 모두 잠긴다. 사람의 상호작용
 * (components/service.ts interact)과 서버가 닫는 카드가 같은 길을 쓴다. 상태가 없거나 이미 다 잠겼으면 그대로 돌려준다.
 * 아이템마다 잠그던 때(0.10.0 까지)에 눌린 카드는 남은 아이템이 만료 전까지 눌리고, 그때 모두 잠긴다
 */
export async function consumeCard(tx: DbOrTx, message: Message): Promise<Message> {
  const { componentState: state, components } = message;
  if (!state || !components) return message;
  const consumed = [...new Set([...state.consumed, ...sendableIds(components)])];
  if (consumed.length === state.consumed.length) return message;
  const row = await one(
    tx
      .update(messages)
      .set({ componentState: { ...state, consumed } })
      .where(eq(messages.id, message.id))
      .returning(),
  );
  return row ? rowToMessage(row) : message;
}

/** 그 런의 run_error 시스템 메시지(「다시 실행」 카드) — 런마다 하나지만 목록으로 돌려준다 */
export async function runErrorMessages(db: DbOrTx, channelId: string, runId: string): Promise<Message[]> {
  return (
    await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          eq(messages.kind, "system"),
          sql`${messages.systemMeta} ->> 'kind' = 'run_error'`,
          sql`${messages.systemMeta} ->> 'runId' = ${runId}`,
        ),
      )
      .orderBy(asc(messages.seq))
  ).map(rowToMessage);
}

export async function getMessage(db: DbOrTx, id: string): Promise<Message | undefined> {
  const row = await one(db.select().from(messages).where(eq(messages.id, id)));
  return row ? rowToMessage(row) : undefined;
}

/** 읽을 수 있는 메시지 한 개와 그 자리(메시지 링크 스펙) — 채널 이름은 DM·그룹 DM 이면 그 종류의 이름 */
export type ReadableMessage = {
  message: Message;
  channelKind: "channel" | "dm" | "direct";
  channelName: string;
  conversationTitle: string;
};

/**
 * id 로 메시지를 읽기 판정과 함께 — 그 워크스페이스이고 reader 가 그 채널을 읽을 수 있을 때만(getReadableConversation 과 같은 판정).
 * 못 읽거나 없으면 undefined. `GET /messages/:id` 와 런의 링크 펼치기(runs/context.ts linkedMessagesFor)가 같이 쓴다
 */
export async function getReadableMessage(
  db: DbOrTx,
  id: string,
  workspaceId: string,
  reader: ChannelReader,
): Promise<ReadableMessage | undefined> {
  const row = await one(
    db
      .select({
        message: messages,
        channelKind: channels.kind,
        channelName: channels.name,
        conversationTitle: conversations.title,
      })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(eq(messages.id, id), eq(channels.workspaceId, workspaceId), readerSql(reader))),
  );
  if (!row) return undefined;
  const kind: ReadableMessage["channelKind"] = row.channelKind === "private" ? "channel" : row.channelKind;
  return {
    message: rowToMessage(row.message),
    channelKind: kind,
    channelName: kind === "dm" ? "DM" : kind === "direct" ? "그룹 DM" : row.channelName,
    conversationTitle: row.conversationTitle,
  };
}

/** 이 채널의 루트(thread_root_id 가 null) 메시지 — 스레드 REST 가 루트를 확인할 때. 답글·다른 채널이면 undefined */
export async function getThreadRoot(
  db: DbOrTx,
  channelId: string,
  rootId: string,
): Promise<Message | undefined> {
  const row = await one(
    db
      .select()
      .from(messages)
      .where(and(eq(messages.id, rootId), eq(messages.channelId, channelId), isNull(messages.threadRootId))),
  );
  return row ? rowToMessage(row) : undefined;
}

/** (authorId, clientMsgId) 멱등 키로 이미 저장된 사람 메시지 — wire 가 재전송을 다시 라우팅하지 않으려고 본다 */
export async function findUserMessage(
  db: DbOrTx,
  authorId: string,
  clientMsgId: string,
): Promise<Message | undefined> {
  const row = await one(
    db
      .select()
      .from(messages)
      .where(and(eq(messages.authorId, authorId), eq(messages.clientMsgId, clientMsgId))),
  );
  return row ? rowToMessage(row) : undefined;
}

/** 그 대화와 채널. 대화나 채널이 없으면 NOT_FOUND */
async function requireConversation(
  tx: DbOrTx,
  conversationId: string,
): Promise<{ id: string; channelId: string }> {
  const row = await one(
    tx
      .select({ id: conversations.id, channelId: conversations.channelId })
      .from(conversations)
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .where(eq(conversations.id, conversationId)),
  );
  if (!row) throw apiError("NOT_FOUND", "conversation not found");
  return row;
}

/**
 * 스레드 루트 확인 → allocateSeq → 본문 조립(토큰화) → INSERT → 대화의 last_seq·last_message_at(시스템 메시지는 last_seq 만). 호출자의 트랜잭션 안에서.
 * 계약 위반이면 throw 해 롤백된다. 답글을 루트로 가리키면 그 루트로 바꾸지 않고 거절한다 — 웹이 루트를 보낸다(스펙 4.1).
 * 답글의 대화는 루트의 대화와 같아야 한다(채널 세션 스펙 2.2) — seq 는 채널을 같이 쓰므로 루트를 채널로만 찾으면 다른 대화의 루트에
 * 답글이 붙는다
 */
async function storeMessage(
  tx: DbOrTx,
  conversation: { id: string; channelId: string },
  threadRootId: string | undefined,
  build: () => Promise<MessageFields>,
): Promise<Message> {
  const { id: conversationId, channelId } = conversation;
  // 스레드는 일반 채널과 direct 에만 — 에이전트 DM 에는 없다(에이전트 DM 스펙 결정 7, 세션이 이미 주제를 가른다). 모르는 kind 도 막는다
  if (threadRootId !== undefined) {
    const kind = await channelKind(tx, channelId);
    if (kind === undefined || !(isChannelLike({ kind }) || kind === "direct"))
      throw apiError("VALIDATION", "DM에는 스레드가 없습니다");
  }
  if (
    threadRootId !== undefined &&
    (await getThreadRoot(tx, channelId, threadRootId))?.conversationId !== conversationId
  ) {
    throw apiError("VALIDATION", "threadRootId는 이 대화의 루트 메시지여야 합니다");
  }
  const seq = await allocateSeq(tx, channelId);
  const row = await sole(
    tx
      .insert(messages)
      .values({
        id: uuidv7(),
        channelId,
        conversationId,
        seq,
        ...(await build()),
        threadRootId: threadRootId ?? null,
      })
      .returning(),
  );
  await touchConversation(tx, conversationId, row);
  return rowToMessage(row);
}

/** 답글이면 새 요약을 실은 루트 — 커밋 뒤 message.updated 로 보낸다. 트랜잭션 안에서 불러 저장과 같은 시점의 수를 센다 */
async function updatedRoot(tx: DbOrTx, message: Message): Promise<Message | undefined> {
  if (message.threadRootId === undefined) return undefined;
  const row = await one(tx.select().from(messages).where(eq(messages.id, message.threadRootId)));
  if (!row) return undefined;
  const summary = (
    await summarizeThreads(tx, row.channelId, [
      { id: row.id, authorType: row.authorType, authorId: row.authorId ?? undefined },
    ])
  ).get(row.id);
  return summary ? { ...rowToMessage(row), threadSummary: summary } : rowToMessage(row);
}

async function emitCreated(
  bus: ServerBus,
  message: Message,
  root: Message | undefined,
  silent = false,
): Promise<void> {
  await bus.emit("message.created", silent ? { message, silent: true } : { message });
  if (root) await bus.emit("message.updated", { message: root });
}

function componentFields(
  input: z.input<typeof ComponentsV1> | undefined,
  now: Date,
): Pick<MessageFields, "components" | "componentState"> {
  if (input === undefined) return { components: null, componentState: null };
  const parsed = ComponentsV1.safeParse(input);
  if (!parsed.success) {
    throw apiError("VALIDATION", "components의 형식이 올바르지 않습니다", {
      issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
    });
  }
  return {
    // id 는 저장 시 서버가 부여한다(계약 스펙 3장) — 에이전트가 보낸 값은 쓰지 않는다
    components: { ...parsed.data, id: `cmp_${uuidv7()}` },
    componentState: { expiresAt: new Date(now.getTime() + parsed.data.ttlMs).toISOString(), consumed: [] },
  };
}
