import { assertMayRemove } from "../channels/seats";
import {
  type AgentDocumentToolName,
  type AnyAgentBoardTool,
  type OpenBoardSubsessionsInput,
  type AnyControlTool,
  type AnyExternalControlTool,
  type AnyRunnerControlTool,
  type ControlToolName,
  CreateRunnerBotAgentBody,
  CreateRunnerProjectAgentBody,
  type Message,
  type OpsStatus,
  documentPath,
  type PublishDocumentCall,
  type ReadAttachmentGrant,
  type ReadAttachmentInput,
  type ReadDocumentInput,
  READ_MESSAGES_LINKED_NOTICE,
  type ReadMessagesScopeFields,
  RUNNER_UPDATE_SCHEDULED_MESSAGE,
  type Run,
  type RunnerControlToolName,
  type TeamRole,
} from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { z } from "zod";
import {
  linkedConversationIds,
  readableChannelSqlFor,
  isChannelHidden,
  readableConversationSqlFor,
  unreadableError,
  isChannelLike,
} from "../../auth/channel-access";
import {
  authorizeAgentArchive,
  authorizeAgentDiscover,
  authorizeAgentPatch,
  authorizeAgentRegister,
  authorizeChannelAgentPatch,
  authorizeChannelArchive,
  authorizeChannelCreate,
  authorizeChannelMemberAdd,
  authorizeChannelMemberRemove,
  authorizeChannelPatch,
  authorizeChannelUnarchive,
  authorizeOpsRead,
  authorizeRead,
  authorizeRunnerManage,
} from "../../auth/policies";
import { roleOf } from "../../auth/roles";
import { type Db, one } from "../../db/client";
import { released } from "../../db/section";
import { agents, runnerTokens } from "../../db/schema";
import { apiError, HttpError } from "../../http/errors";
import { josa } from "../../util/josa";
import {
  type AgentActionContext,
  archiveAgentAndNotify,
  createRunnerAgentAndNotify,
  discoverAgents,
  patchAgentAndNotify,
  registerAgentAndNotify,
} from "../agents/actions";
import { agentForRole, getAgent, listAgents } from "../agents/service";
import {
  agentConnectionOwner,
  connectionOwners,
  gatewayOwner,
  isOwner,
  ownerOfAgent,
  runnerOwner,
} from "../connections/owner";
import { activeProjectCounts, getProject, type RunnerProjectRow } from "../runners/projects";
import {
  addRunnerProject,
  addRunnerWorktree,
  archiveRunnerProjectAndNotify,
  renameRunnerProject,
  runnerProjectsOf,
  runnerSummaryOf,
  type RunnerOpsContext,
  updateTarget,
} from "../runners/projects.routes";
import { runnerSupport } from "../connections/remote-updates";
import {
  addChannelMemberAndNotify,
  archiveChannelAndNotify,
  type ChannelActionContext,
  assertMayCreate,
  createChannelAndNotify,
  patchChannelAndNotify,
  removeChannelMemberAndNotify,
  unarchiveChannelAndNotify,
  updateChannelAgentAndNotify,
} from "../channels/actions";
import {
  assertChannelWritable,
  type ChannelRecord,
  getChannel,
  listChannels,
  listMembers,
  loadReadableChannel,
  toWireChannel,
} from "../channels/service";
import { AGENT_BOARD, type AgentBoardCaller, boardCard, needsBoard } from "../board/agent-tools";
import { boardWakeOf } from "../board/store";
import type { BoardCaller } from "../board/service";
import { type BoardStartDeps, openForItems, plainTarget } from "../board/start";
import { createBoardItems, getBoardItem, listBoardItems, updateBoardItem } from "../board/tools";
import { listConversations } from "../conversations/service";
import { getConversation, getReadableConversation } from "../conversations/store";
import { listPeople } from "../members/people";
import { getMessage, getThreadRoot, listMessages, withThreadSummaries } from "../messages/service";
import { assertNotDm } from "../dms/service";
import { DELETED_MESSAGE_TEXT } from "../runs/context";
import { getRun, getRunConnectionId, getRunInWorkspace } from "../runs/store";
import { conversationTarget, type DocumentViewer, publishDocument, userMayWrite } from "../documents/service";
import {
  assertDiskRoom,
  type DocumentRun,
  type DocumentToolDeps,
  publishByRun,
  readDocumentSource,
} from "../documents/tools";
import type { SubsessionService } from "../subsessions/service";
import { attachmentOfMessage } from "../attachments/service";
import type { AttachmentGrants } from "./attachment-grants";
import { type HandleOf, readableMentions } from "../search/readable";
import { mentionHandleOf, searchMessages } from "../search/service";
import type { Principal } from "./principal";

// 도구마다 처리기 하나(제어 MCP 스펙 「도구」 장) — 역할은 같은 REST 경로의 정책 함수(auth/policies.ts, 계획 판정 PC1)로, 실행은 REST 가
// 부르는 같은 서비스·액션 함수로 한다(결정 6). 도구마다 권한 표를 따로 두지 않는다

export type HandlerContext = {
  db: Db;
  workspaceId: string;
  channels: ChannelActionContext;
  agents: AgentActionContext;
  opsStatus(): Promise<OpsStatus>;
  now(): Date;
  /** 「이 러너 설정 제어」(러너 봇 2부 스펙 T8) — 러너 REST 와 같은 문맥. 없으면(러너 어댑터 없는 시험 앱) ADAPTER_UNAVAILABLE */
  runner?: RunnerOpsContext;
  /** 웹 오리진(PUBLIC_URL) — 런의 트리거 글이 링크한 대화를 찾는다(read_messages, conversationReaderOf). 없으면 넓히지 않는다 */
  appOrigin?: string;
  /** 서브세션 도구(open_subsessions·close_subsession). 없으면(서브세션 서비스 없는 시험) ADAPTER_UNAVAILABLE */
  subsessions?: Pick<SubsessionService, "openByAgent" | "reserveCloseByRun">;
  documents?: DocumentToolDeps;
  /** 현황판 도구. 없으면 ADAPTER_UNAVAILABLE */
  board?: BoardStartDeps;
  /** 앞서 온 첨부를 받는 허락 */
  grants: AttachmentGrants;
};

type InputOf<N extends ControlToolName> = z.output<Extract<AnyControlTool, { name: N }>["input"]>;

/**
 * 시킨 사람이 그 연결의 주인인가(연결 탭 통합 스펙 5.3 — 제어 도구도 REST 와 같은 주인 규칙). 원래 인자(raw)의 id 로 묻는다 —
 * 모르는 id·문자열 아님·사람 없는 주체는 거짓(정책이 admin 이상을 요구한다). 최소 역할을 찾는 판정(service.ts passes)은 NO_OWNERSHIP
 */
export type Ownership = {
  gateway(gatewayId: unknown): Promise<boolean>;
  agent(agentId: unknown): Promise<boolean>;
  /** 러너 제어 도구 — 시킨 사람이 그 런의 러너(인자로 받지 않는다)의 주인인가 */
  runner(): Promise<boolean>;
};

export const NO_OWNERSHIP: Ownership = {
  gateway: async () => false,
  agent: async () => false,
  runner: async () => false,
};

export function ownershipOf(
  db: Db,
  workspaceId: string,
  userId: string | null,
  runnerTokenId?: string,
): Ownership {
  if (userId === null) return NO_OWNERSHIP;
  return {
    gateway: async (gatewayId) =>
      typeof gatewayId === "string" && isOwner(await gatewayOwner(db, workspaceId, gatewayId), userId),
    agent: async (agentId) =>
      typeof agentId === "string" && isOwner(await agentConnectionOwner(db, workspaceId, agentId), userId),
    runner: async () =>
      runnerTokenId !== undefined && isOwner(await runnerOwner(db, workspaceId, runnerTokenId), userId),
  };
}

/** 확인 카드 제목·시스템 메시지의 술어 — want 는 「…하려 합니다」(카드 제목, 채널 이름 포함), done 은 「…했습니다」(그 채널의 시스템 메시지) */
export type Wording = { want: string; done: string };

export type ControlHandler<N extends ControlToolName> = {
  /**
   * 접근 판정 — 이 도구가 닿는 채널·대화·런을 주체가 읽을 수 있는가(auth/channel-access.ts). 없거나 못 읽으면 NOT_FOUND(시킨 사람은
   * 읽는데 채널 안 에이전트 런의 범위 밖이면 OUT_OF_SCOPE — unreadableError). 서비스가
   * 역할 판정(authorize)보다 먼저 부른다 — 남의 DM 에 역할 정책이 403 을 내면 있다는 것이 드러난다. 채널·대화·런을 받는 도구는 모두 둔다
   */
  access?(ctx: HandlerContext, input: InputOf<N>, principal: Principal): Promise<void>;
  /**
   * 역할 검사 — 같은 REST 경로의 정책 함수. 본문을 보는 정책에는 REST 본문 꼴로 바꾼 **원래 인자**(raw)를 넘긴다 — 파싱이 채운 기본값
   * (autoRespond:false 등)을 세면 member 가 별칭만 바꿔도 admin 이 필요해진다(REST 도 원래 본문을 넘긴다)
   */
  authorize(role: TeamRole | undefined, raw: Record<string, unknown>, owns: Ownership): Promise<void>;
  /** 실행 전 상태 검사 — 없으면 NOT_FOUND, 보관한 채널의 쓰기는 CHANNEL_ARCHIVED. 확인 카드를 띄우기 전에, 허용 뒤에 한 번 더 */
  check?(ctx: HandlerContext, input: InputOf<N>): Promise<void>;
  /** 바꾼 채널 — 쓰기 뒤 그 채널에 시스템 메시지를 남기고 사건 detail 에 싣는다 */
  channelId?(input: InputOf<N>): string;
  /** 바꾼 에이전트 — 사건 detail 의 targetAgentId */
  targetAgentId?(input: InputOf<N>): string;
  /** 쓰기 도구의 문구 */
  wording?(ctx: HandlerContext, input: InputOf<N>): Promise<Wording>;
  /** 확인 카드 설명 — 바뀔 내용 요약(값은 앞부분만). 없으면 설명 없이 */
  summary?(ctx: HandlerContext, input: InputOf<N>): Promise<string | undefined>;
  run(ctx: HandlerContext, input: InputOf<N>, principal: Principal): unknown;
};

/** 확인 카드 설명에 싣는 값의 길이 — 프롬프트는 앞 300자(스펙 「확인 카드」 장) */
const SUMMARY_VALUE_MAX = 300;

function clip(text: string, max = SUMMARY_VALUE_MAX): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}

function without(raw: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !keys.includes(key)));
}

async function channelOf(ctx: HandlerContext, channelId: string): Promise<ChannelRecord> {
  const channel = await getChannel(ctx.db, channelId, ctx.workspaceId);
  // 목록에서 지운 채널은 없는 채널과 같다(비활성 항목 숨김 스펙 4.3)
  if (!channel || (await isChannelHidden(ctx.db, channelId)))
    throw apiError("NOT_FOUND", "channel not found");
  return channel;
}

/**
 * 주체가 읽을 수 있는 채널 — 바깥 MCP 는 주인의 DM 전부, 채널 안 에이전트는 그 런의 DM 하나만(auth/channel-access.ts). 시킨 사람이
 * 없는 자동화 사슬은 DM 을 읽지 못한다
 */
const readerOf = (p: Principal): SQL => readableChannelSqlFor(p);

/**
 * 대화 한 행을 읽는 범위 — readerOf 에 더해, 채널 안 에이전트 런이면 시킨 사람이 그 런의 트리거 글에 링크한 대화 하나(그 런 동안만,
 * auth/channel-access.ts readableConversationSqlFor). read_messages 만 쓴다 — 채널 단위 도구는 그 DM 을 넓히지 않는다
 */
async function conversationReaderOf(ctx: HandlerContext, p: Principal): Promise<SQL> {
  const linked =
    p.via === "agent" && p.runId !== undefined
      ? await linkedConversationIds(ctx.db, p.runId, ctx.appOrigin)
      : [];
  return readableConversationSqlFor(p, linked);
}

/** 메시지를 읽는 도구들의 접근 판정 — 그 대화를 못 읽으면 던진다 */
async function assertMessagesReadable(
  ctx: HandlerContext,
  conversationId: string,
  p: Principal,
  what: "conversation" | "message",
): Promise<void> {
  if (
    await getReadableConversation(ctx.db, conversationId, ctx.workspaceId, await conversationReaderOf(ctx, p))
  )
    return;
  throw await unreadableError(
    ctx.db,
    p,
    ctx.workspaceId,
    (await getConversation(ctx.db, conversationId, ctx.workspaceId))?.channelId,
    apiError("NOT_FOUND", `${what} not found`),
  );
}

/** 접근 판정은 링크로 넓힌 범위로 통과했다 — 넓히지 않은 범위로 못 읽으면 그 링크 덕이라 결과에 DM 이라고 적는다 */
async function linkedScope(
  ctx: HandlerContext,
  conversationId: string,
  p: Principal,
): Promise<ReadMessagesScopeFields> {
  return p.via === "agent" &&
    !(await getReadableConversation(
      ctx.db,
      conversationId,
      ctx.workspaceId,
      readableConversationSqlFor(p, []),
    ))
    ? { scope: "linked", notice: READ_MESSAGES_LINKED_NOTICE }
    : {};
}

/**
 * 주체가 읽는 채널 한 행 — 못 읽으면 NOT_FOUND, 시킨 사람은 읽는데 이 런의 범위 밖이면 OUT_OF_SCOPE(auth/channel-access.ts
 * unreadableError). 목록·검색은 SQL 로 걸러 빠진 행에 코드를 줄 자리가 없다 — 한 행 조회만 이 길을 지난다
 */
async function loadForPrincipal(ctx: HandlerContext, channelId: string, p: Principal) {
  try {
    return await loadReadableChannel(ctx.db, channelId, ctx.workspaceId, readerOf(p));
  } catch (err) {
    if (err instanceof HttpError && err.body.code === "NOT_FOUND")
      throw await unreadableError(ctx.db, p, ctx.workspaceId, channelId, err);
    throw err;
  }
}

/** 채널을 받는 도구의 접근 판정 */
async function readableChannel(
  ctx: HandlerContext,
  input: { channelId: string },
  p: Principal,
): Promise<void> {
  await loadForPrincipal(ctx, input.channelId, p);
}

/**
 * 채널을 바꾸는 도구의 접근 판정 — 읽을 수 있어야 하고(남은 NOT_FOUND), DM 이면 VALIDATION(에이전트 DM 계획 판정 PD9 — 제어 쓰기 도구는
 * DM 을 바꾸지 않는다). 역할 판정보다 먼저라 member 주인도 FORBIDDEN 이 아니라 VALIDATION 을 받는다
 */
async function manageableChannel(
  ctx: HandlerContext,
  input: { channelId: string },
  p: Principal,
): Promise<void> {
  assertNotDm(await loadForPrincipal(ctx, input.channelId, p));
}

async function agentHandle(ctx: HandlerContext, agentId: string): Promise<string> {
  const agent = await getAgent(ctx.db, agentId, ctx.workspaceId);
  if (!agent) throw apiError("NOT_FOUND", "agent not found");
  return agent.handle;
}

/** basePrompt 의 화면 이름 — 웹 「에이전트」 화면과 같다: OpenClaw 는 「메모」(에이전트에게 전달되지 않음), 러너는 「지시」 */
async function basePromptLabel(ctx: HandlerContext, agentId: string): Promise<string> {
  return (await getAgent(ctx.db, agentId, ctx.workspaceId))?.provider === "runner" ? "지시" : "메모";
}

/**
 * 러너 에이전트는 이름·아바타만 — 핸들·지시는 받지 않는다(러너 일반화 스펙 6장 「제어 도구는 러너 구성을 바꾸지 못한다」: 채널 안
 * 에이전트가 확인 카드 하나로 자기 지시를 바꾸는 길을 닫는다). 정의 필드(model 등)는 도구 입력 스키마에 없어 strict 파싱이 막는다.
 * 러너 구성은 웹의 「연결」 탭(에이전트 상세)·REST PATCH 에서만 바꾼다
 */
const RUNNER_AGENT_CONTROL_KEYS: ReadonlySet<string> = new Set([
  "agentId",
  "name",
  "avatarUrl",
  "runTimeoutMinutes",
]);
async function assertControlPatchable(
  ctx: HandlerContext,
  input: Record<string, unknown>,
  agentId: string,
): Promise<void> {
  const agent = await getAgent(ctx.db, agentId, ctx.workspaceId);
  if (!agent) throw apiError("NOT_FOUND", "agent not found");
  // 보관한 에이전트는 제어 도구로 바꾸지 않는다(REST PATCH 는 그대로) — 확인 카드 전에 거절한다
  if (agent.archivedAt !== null) throw apiError("AGENT_ARCHIVED", "삭제된 에이전트입니다", { agentId });
  if (agent.provider !== "runner") return;
  const field = Object.keys(input).find((key) => !RUNNER_AGENT_CONTROL_KEYS.has(key));
  if (field !== undefined)
    throw apiError(
      "VALIDATION",
      "runner agents can only change name, avatarUrl and runTimeoutMinutes here — use the dodok web app",
      {
        field,
      },
    );
}

/** 채널 쓰기 — 없으면 NOT_FOUND, 보관했으면 CHANNEL_ARCHIVED(REST 쓰기 경로와 같은 함수) */
async function writable(ctx: HandlerContext, channelId: string): Promise<void> {
  await assertChannelWritable(ctx.db, channelId, ctx.workspaceId);
}

/** 확인 카드·변경 기록의 채널 이름 — 일반 채널만 #이름, DM·direct 는 내부용 이름 대신 「DM」(에이전트 DM 계획 판정 PD4) */
const name = async (ctx: HandlerContext, channelId: string) => {
  const channel = await channelOf(ctx, channelId);
  return isChannelLike(channel) ? `#${channel.name}` : "DM";
};

/** 목적격 조사 — 「을(를)」처럼 병기하지 않는다(util/josa.ts) */
const eul = (word: string) => josa(word, "을", "를");

/** 에이전트가 읽는 메시지 한 줄 — 멘션은 @핸들, 작성자도 핸들로 */
function readable(handleOf: HandleOf, message: Message) {
  const author =
    message.authorType === "user" || message.authorType === "agent"
      ? `@${(message.authorId && handleOf(message.authorType === "user" ? "u" : "a", message.authorId)) ?? "알 수 없음"}`
      : message.authorType;
  return {
    id: message.id,
    seq: message.seq,
    author,
    authorType: message.authorType,
    // 지운 글은 흔적 한 줄(메시지 수정·삭제 스펙 3 반목표 — 본문은 이미 비어 있다)
    text: message.deletedAt === undefined ? readableMentions(message.bodyMd, handleOf) : DELETED_MESSAGE_TEXT,
    ...(message.attachments.length === 0
      ? {}
      : { attachments: message.attachments.map(({ id, name, kind, size }) => ({ id, name, kind, size })) }),
    ...(message.threadRootId === undefined ? {} : { threadRootId: message.threadRootId }),
    ...(message.threadSummary === undefined ? {} : { replyCount: message.threadSummary.count }),
    createdAt: message.createdAt,
  };
}

function relayPolicyText(policy: {
  maxRelayTurns: number;
  allowPairs: "all" | Array<{ from: string; to: string }>;
}) {
  const pairs =
    policy.allowPairs === "all"
      ? "모든 쌍"
      : policy.allowPairs.map((p) => `${p.from}→${p.to}`).join(", ") || "없음";
  return `릴레이 최대 ${policy.maxRelayTurns}번 · 허용 쌍: ${clip(pairs)}`;
}

type Handlers = { [N in ControlToolName]: ControlHandler<N> };

export const HANDLERS: Handlers = {
  // ── 읽기 ────────────────────────────────────────────────────
  list_channels: {
    authorize: async (role) => authorizeRead(role),
    // 읽을 수 있는 채널 — 일반 채널 + 주체가 읽을 수 있는 DM(행마다 kind, 에이전트 DM 계획 판정 PD3)
    run: async (ctx, input, principal) => ({
      channels: (
        await listChannels(ctx.db, ctx.workspaceId, {
          archived: input.archived === true,
          reader: readerOf(principal),
          dms: true,
        })
      ).map(toWireChannel),
    }),
  },
  get_channel: {
    access: readableChannel,
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, input) => {
      const channel = await channelOf(ctx, input.channelId);
      const handleOf = await mentionHandleOf(ctx.db, ctx.workspaceId);
      const members = (await listMembers(ctx.db, channel.id)).map((m) => ({
        ...m,
        handle: handleOf(m.memberType === "agent" ? "a" : "u", m.memberId),
      }));
      return { channel: toWireChannel(channel), members };
    },
  },
  list_agents: {
    authorize: async (role) => authorizeRead(role),
    // 러너 에이전트의 정의는 주체(채널 안 에이전트면 시킨 사람)의 지금 역할이 admin 이상이거나 그 에이전트 연결의 주인일 때만 — 시킨
    // 사람이 없는 런은 member 와 같다
    run: async (ctx, _input, principal) => {
      const role =
        principal.userId === null ? undefined : await roleOf(ctx.db, ctx.workspaceId, principal.userId);
      const owners = await connectionOwners(ctx.db, ctx.workspaceId);
      return {
        agents: (await listAgents(ctx.db, ctx.workspaceId)).map((agent) =>
          agentForRole(agent, role, isOwner(ownerOfAgent(agent, owners), principal.userId)),
        ),
      };
    },
  },
  list_people: {
    authorize: async (role) => authorizeRead(role),
    run: async (ctx) => ({ people: await listPeople(ctx.db, ctx.workspaceId) }),
  },
  search_messages: {
    authorize: async (role) => authorizeRead(role),
    // 검색 범위는 주체가 읽을 수 있는 채널(readerOf) — 시킨 사람이 없는 런은 일반 채널만
    run: async (ctx, input, principal) =>
      searchMessages(ctx.db, ctx.workspaceId, readerOf(principal), input, ctx.now()),
  },
  list_conversations: {
    access: readableChannel,
    authorize: async (role) => authorizeRead(role),
    // REST GET /channels/:id/conversations 와 같은 함수·같은 쪽 — read_messages 의 conversationId 를 얻는 길이다
    run: async (ctx, input) =>
      listConversations(ctx.db, (await channelOf(ctx, input.channelId)).id, {
        status: input.status,
        ...(input.q === undefined ? {} : { q: input.q }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
      }),
  },
  read_messages: {
    access: (ctx, input, principal) =>
      assertMessagesReadable(ctx, input.conversationId, principal, "conversation"),
    authorize: async (role) => authorizeRead(role),
    // 한 세션 안만 읽는다 — 채널 경로로 읽으면 세션이 섞인다(웹 REST /conversations/:id/messages 와 같은 규칙).
    // 읽기 범위는 채널 단위 그대로다: 채널 안 에이전트도 같은 채널의 다른 세션을 읽을 수 있다(채널 세션 스펙 「wire·REST」 장 —
    // 막는 것은 세션 밖으로 보내기뿐이다)
    run: async (ctx, input, principal) => {
      const conversation = await getConversation(ctx.db, input.conversationId, ctx.workspaceId);
      if (!conversation) throw apiError("NOT_FOUND", "conversation not found");
      const scopeFields = await linkedScope(ctx, conversation.id, principal);
      if (input.threadRootId !== undefined) {
        const root = await getThreadRoot(ctx.db, conversation.channelId, input.threadRootId);
        if (!root || root.conversationId !== conversation.id) throw apiError("NOT_FOUND", "thread not found");
      }
      const page = await listMessages(ctx.db, conversation.channelId, {
        conversationId: conversation.id,
        limit: input.limit,
        ...(input.beforeSeq === undefined ? {} : { beforeSeq: input.beforeSeq }),
        ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
        ...(input.around === undefined ? {} : { aroundSeq: input.around }),
        ...(input.threadRootId === undefined ? {} : { scope: { threadRootId: input.threadRootId } }),
      });
      const handleOf = await mentionHandleOf(ctx.db, ctx.workspaceId);
      const messages =
        input.threadRootId === undefined ? await withThreadSummaries(ctx.db, page.messages) : page.messages;
      return {
        messages: messages.map((m) => readable(handleOf, m)),
        hasMore: page.hasMore,
        ...(page.hasMoreAfter === undefined ? {} : { hasMoreAfter: page.hasMoreAfter }),
        ...scopeFields,
      };
    },
  },
  get_run: {
    authorize: async (role) => authorizeRead(role),
    // 접근 판정은 조회가 한다 — 남의 DM 의 런은 없는 런과 같다
    run: async (ctx, input, principal) => {
      const run = await getRunInWorkspace(ctx.db, input.runId, ctx.workspaceId, readerOf(principal));
      if (!run)
        throw await unreadableError(
          ctx.db,
          principal,
          ctx.workspaceId,
          (await getRun(ctx.db, input.runId))?.channelId,
          apiError("NOT_FOUND", "run not found"),
        );
      return { run };
    },
  },
  ops_status: {
    authorize: async (role) => authorizeOpsRead(role),
    run: async (ctx) => ctx.opsStatus(),
  },
  discover_agents: {
    authorize: async (role, raw, owns) =>
      authorizeAgentDiscover({ role, ownsConnection: await owns.gateway(raw.gatewayId) }),
    run: (ctx, input) => discoverAgents(ctx.agents, input, ctx.workspaceId),
  },

  // ── 채널 ────────────────────────────────────────────────────
  create_channel: {
    authorize: async (role, raw) => authorizeChannelCreate(role, raw),
    check: async (ctx, input) => assertMayCreate(ctx.channels, input),
    wording: async (_ctx, input) => {
      const what = `${input.visibility === "private" ? "비공개 " : ""}채널 #${input.name} ${eul(input.name)}`;
      return { want: `${what} 만들려 합니다`, done: `${what} 만들었습니다` };
    },
    summary: async (_ctx, input) =>
      [
        input.visibility === "private"
          ? "공개 범위: 비공개. 초대한 사람만 볼 수 있습니다.\n처음 참여자: 요청한 사람만. 에이전트는 넣지 않습니다. 만든 뒤 초대하세요.\n이 카드와 채널 이름은 이 대화를 보는 모두에게 보입니다."
          : undefined,
        input.topic === undefined ? undefined : `주제: ${clip(input.topic)}`,
        input.prompt === undefined ? undefined : `채널 프롬프트: ${clip(input.prompt)}`,
      ]
        .filter((line) => line !== undefined)
        .join("\n") || undefined,
    run: async (ctx, input, principal) => {
      if (principal.userId === null)
        throw apiError("FORBIDDEN", "사람이 요청한 실행에서만 변경할 수 있습니다");
      return {
        channel: toWireChannel(
          await createChannelAndNotify(ctx.channels, input, ctx.workspaceId, principal.userId),
        ),
      };
    },
  },
  update_channel: {
    access: manageableChannel,
    authorize: async (role, raw) => authorizeChannelPatch(role, without(raw, "channelId")),
    check: async (ctx, input) => writable(ctx, input.channelId),
    channelId: (input) => input.channelId,
    wording: async (ctx, input) => ({
      want: `${await name(ctx, input.channelId)}의 이름과 주제를 변경하려 합니다`,
      done: "채널 이름과 주제를 변경했습니다",
    }),
    summary: async (_ctx, input) =>
      [
        input.name === undefined ? undefined : `이름: ${input.name}`,
        input.topic === undefined
          ? undefined
          : `주제: ${input.topic === null ? "(삭제)" : clip(input.topic)}`,
      ]
        .filter((line) => line !== undefined)
        .join("\n") || undefined,
    run: async (ctx, input) => {
      const { channelId, ...patch } = input;
      return { channel: toWireChannel(await patchChannelAndNotify(ctx.channels, channelId, patch)) };
    },
  },
  set_channel_prompt: {
    access: manageableChannel,
    authorize: async (role, raw) => authorizeChannelPatch(role, without(raw, "channelId")),
    check: async (ctx, input) => writable(ctx, input.channelId),
    channelId: (input) => input.channelId,
    wording: async (ctx, input) =>
      input.prompt === null
        ? {
            want: `${await name(ctx, input.channelId)}의 채널 프롬프트를 삭제하려 합니다`,
            done: "채널 프롬프트를 삭제했습니다",
          }
        : {
            want: `${await name(ctx, input.channelId)}의 채널 프롬프트를 변경하려 합니다`,
            done: "채널 프롬프트를 변경했습니다",
          },
    summary: async (_ctx, input) =>
      input.prompt === null ? undefined : `새 채널 프롬프트: ${clip(input.prompt)}`,
    run: async (ctx, input) => ({
      channel: await patchChannelAndNotify(ctx.channels, input.channelId, { prompt: input.prompt }),
    }),
  },
  add_channel_agent: {
    access: manageableChannel,
    authorize: async (role, raw) =>
      authorizeChannelMemberAdd(role, {
        memberType: "agent",
        memberId: raw.agentId,
        ...without(raw, "channelId", "agentId"),
      }),
    check: async (ctx, input) => {
      await writable(ctx, input.channelId);
      await agentHandle(ctx, input.agentId);
    },
    channelId: (input) => input.channelId,
    targetAgentId: (input) => input.agentId,
    wording: async (ctx, input) => {
      const handle = await agentHandle(ctx, input.agentId);
      return {
        want: `${await name(ctx, input.channelId)}에 @${handle} ${eul(handle)} 추가하려 합니다`,
        done: `@${handle} ${eul(handle)} 채널에 추가했습니다`,
      };
    },
    summary: async (_ctx, input) =>
      [
        input.autoRespond === true ? "자동 응답: 켜짐" : undefined,
        input.promptOverride === undefined ? undefined : `채널별 프롬프트: ${clip(input.promptOverride)}`,
        input.aliases.length === 0 ? undefined : `별칭: ${input.aliases.join(", ")}`,
      ]
        .filter((line) => line !== undefined)
        .join("\n") || undefined,
    run: async (ctx, input) => {
      const { channelId, agentId, ...rest } = input;
      return {
        member: await addChannelMemberAndNotify(ctx.channels, channelId, {
          memberType: "agent",
          memberId: agentId,
          ...rest,
        }),
      };
    },
  },
  remove_channel_agent: {
    access: async (ctx, input, p) => {
      await manageableChannel(ctx, input, p);
      await assertMayRemove(ctx.db, await channelOf(ctx, input.channelId), p.userId ?? "", input.agentId);
    },
    authorize: async (role) => authorizeChannelMemberRemove(role),
    // 사람 id 를 주면 사람 멤버가 빠진다(removeMember 는 종류를 보지 않는다) — 에이전트인지 먼저 본다
    check: async (ctx, input) => {
      await writable(ctx, input.channelId);
      await agentHandle(ctx, input.agentId);
    },
    channelId: (input) => input.channelId,
    targetAgentId: (input) => input.agentId,
    wording: async (ctx, input) => {
      const handle = await agentHandle(ctx, input.agentId);
      return {
        want: `${await name(ctx, input.channelId)}에서 @${handle} ${eul(handle)} 내보내려 합니다`,
        done: `@${handle} ${eul(handle)} 채널에서 내보냈습니다`,
      };
    },
    run: async (ctx, input) => ({
      members: await removeChannelMemberAndNotify(ctx.channels, input.channelId, input.agentId),
    }),
  },
  update_channel_agent: {
    access: manageableChannel,
    authorize: async (role, raw) => authorizeChannelAgentPatch(role, without(raw, "channelId", "agentId")),
    check: async (ctx, input) => {
      await writable(ctx, input.channelId);
      await agentHandle(ctx, input.agentId);
    },
    channelId: (input) => input.channelId,
    targetAgentId: (input) => input.agentId,
    wording: async (ctx, input) => {
      const handle = await agentHandle(ctx, input.agentId);
      return {
        want: `${await name(ctx, input.channelId)}에서 @${handle}의 채널 설정을 변경하려 합니다`,
        done: `@${handle}의 채널 설정을 변경했습니다`,
      };
    },
    summary: async (_ctx, input) =>
      [
        input.autoRespond === undefined ? undefined : `자동 응답: ${input.autoRespond ? "켜짐" : "꺼짐"}`,
        input.promptOverride === undefined
          ? undefined
          : `채널별 프롬프트: ${input.promptOverride === null ? "(삭제)" : clip(input.promptOverride)}`,
        input.aliases === undefined ? undefined : `별칭: ${input.aliases.join(", ") || "(없음)"}`,
      ]
        .filter((line) => line !== undefined)
        .join("\n") || undefined,
    run: async (ctx, input) => {
      const { channelId, agentId, ...patch } = input;
      return { member: await updateChannelAgentAndNotify(ctx.channels, channelId, agentId, patch) };
    },
  },
  set_relay_policy: {
    access: manageableChannel,
    authorize: async (role, raw) => authorizeChannelPatch(role, without(raw, "channelId")),
    check: async (ctx, input) => writable(ctx, input.channelId),
    channelId: (input) => input.channelId,
    wording: async (ctx, input) => ({
      want: `${await name(ctx, input.channelId)}의 릴레이 정책을 변경하려 합니다`,
      done: "릴레이 정책을 변경했습니다",
    }),
    summary: async (_ctx, input) => relayPolicyText(input.relayPolicy),
    // 일일 한도는 그대로 둔다 — REST PATCH 의 relayPolicy 는 통째로 바꾸므로 지금 값과 합쳐 넘긴다
    run: async (ctx, input) => {
      const current = (await channelOf(ctx, input.channelId)).relayPolicy;
      return {
        channel: await patchChannelAndNotify(ctx.channels, input.channelId, {
          relayPolicy: { ...current, ...input.relayPolicy },
        }),
      };
    },
  },
  set_channel_run_limit: {
    access: manageableChannel,
    authorize: async (role, raw) =>
      authorizeChannelPatch(role, { relayPolicy: { dailyRunLimit: raw.dailyRunLimit } }),
    check: async (ctx, input) => writable(ctx, input.channelId),
    channelId: (input) => input.channelId,
    wording: async (ctx, input) => ({
      want: `${await name(ctx, input.channelId)}의 일일 실행 한도를 변경하려 합니다`,
      done: "채널 일일 실행 한도를 변경했습니다",
    }),
    summary: async (_ctx, input) =>
      input.dailyRunLimit === null
        ? "일일 실행 한도: 없음(워크스페이스 한도만)"
        : `일일 실행 한도: ${input.dailyRunLimit}`,
    run: async (ctx, input) => {
      const { dailyRunLimit: _old, ...rest } = (await channelOf(ctx, input.channelId)).relayPolicy;
      return {
        channel: await patchChannelAndNotify(ctx.channels, input.channelId, {
          relayPolicy: input.dailyRunLimit === null ? rest : { ...rest, dailyRunLimit: input.dailyRunLimit },
        }),
      };
    },
  },
  archive_channel: {
    access: manageableChannel,
    authorize: async (role) => authorizeChannelArchive(role),
    // 보관 해제 말고는 보관한 채널의 쓰기를 모두 미리 거절한다 — 이미 보관한 채널을 다시 보관하는 카드도 띄우지 않는다
    check: async (ctx, input) => writable(ctx, input.channelId),
    channelId: (input) => input.channelId,
    wording: async (ctx, input) => {
      const channel = await name(ctx, input.channelId);
      return { want: `${channel} ${eul(channel)} 보관하려 합니다`, done: "채널을 보관했습니다" };
    },
    run: async (ctx, input) => ({
      channel: await archiveChannelAndNotify(ctx.channels, input.channelId, ctx.workspaceId),
    }),
  },
  unarchive_channel: {
    access: manageableChannel,
    authorize: async (role) => authorizeChannelUnarchive(role),
    check: async (ctx, input) => {
      await channelOf(ctx, input.channelId);
    },
    channelId: (input) => input.channelId,
    wording: async (ctx, input) => ({
      want: `${await name(ctx, input.channelId)}의 보관을 해제하려 합니다`,
      done: "채널 보관을 해제했습니다",
    }),
    run: async (ctx, input) => ({
      channel: await unarchiveChannelAndNotify(ctx.channels, input.channelId, ctx.workspaceId),
    }),
  },

  // ── 에이전트 ─────────────────────────────────────────────────
  register_agent: {
    authorize: async (role, raw, owns) =>
      authorizeAgentRegister({ role, ownsConnection: await owns.gateway(raw.gatewayId) }),
    wording: async (_ctx, input) => ({
      want: `에이전트 @${input.handle} ${eul(input.handle)} 등록하려 합니다`,
      done: `에이전트 @${input.handle} ${eul(input.handle)} 등록했습니다`,
    }),
    summary: async (_ctx, input) => `${input.provider} · ${input.providerAgentId} · 이름 ${input.name}`,
    // 소유자는 주체의 사람 — 바깥 MCP 면 토큰 주인, 채널 안 에이전트면 시킨 사람(쓰기는 사람 없는 주체에 닫혀 있다)
    run: async (ctx, input, principal) => ({
      agent: await registerAgentAndNotify(ctx.agents, input, ctx.workspaceId, principal.userId),
    }),
  },
  update_agent: {
    authorize: async (role, raw, owns) =>
      authorizeAgentPatch({ role, ownsConnection: await owns.agent(raw.agentId) }),
    check: async (ctx, input) => assertControlPatchable(ctx, input, input.agentId),
    targetAgentId: (input) => input.agentId,
    wording: async (ctx, input) => {
      const handle = await agentHandle(ctx, input.agentId);
      return {
        want: `에이전트 @${handle}의 설정을 변경하려 합니다`,
        done: `에이전트 @${handle}의 설정을 변경했습니다`,
      };
    },
    summary: async (ctx, input) =>
      [
        input.handle === undefined ? undefined : `핸들: @${input.handle}`,
        input.name === undefined ? undefined : `이름: ${input.name}`,
        input.avatarUrl === undefined ? undefined : `아바타: ${input.avatarUrl ?? "(삭제)"}`,
        input.basePrompt === undefined
          ? undefined
          : `${await basePromptLabel(ctx, input.agentId)}: ${input.basePrompt === null ? "(삭제)" : clip(input.basePrompt)}`,
        input.runTimeoutMinutes === undefined
          ? undefined
          : `실행 시간 제한: ${input.runTimeoutMinutes === null ? "없음" : `${input.runTimeoutMinutes}분`}`,
      ]
        .filter((line) => line !== undefined)
        .join("\n") || undefined,
    run: async (ctx, input) => {
      const { agentId, ...patch } = input;
      return { agent: await patchAgentAndNotify(ctx.agents, agentId, patch, ctx.workspaceId) };
    },
  },
  set_agent_enabled: {
    authorize: async (role, raw, owns) =>
      authorizeAgentPatch({ role, ownsConnection: await owns.agent(raw.agentId) }),
    check: async (ctx, input) => {
      await agentHandle(ctx, input.agentId);
    },
    targetAgentId: (input) => input.agentId,
    wording: async (ctx, input) => {
      const handle = await agentHandle(ctx, input.agentId);
      return input.enabled
        ? {
            want: `에이전트 @${handle} ${eul(handle)} 켜려 합니다`,
            done: `에이전트 @${handle} ${eul(handle)} 켰습니다`,
          }
        : {
            want: `에이전트 @${handle} ${eul(handle)} 끄려 합니다`,
            done: `에이전트 @${handle} ${eul(handle)} 껐습니다`,
          };
    },
    run: async (ctx, input) => ({
      agent: await patchAgentAndNotify(
        ctx.agents,
        input.agentId,
        { enabled: input.enabled },
        ctx.workspaceId,
      ),
    }),
  },
  archive_agent: {
    authorize: async (role, raw, owns) =>
      authorizeAgentArchive({ role, ownsConnection: await owns.agent(raw.agentId) }),
    check: async (ctx, input) => {
      await agentHandle(ctx, input.agentId);
    },
    targetAgentId: (input) => input.agentId,
    wording: async (ctx, input) => {
      const handle = await agentHandle(ctx, input.agentId);
      return {
        want: `에이전트 @${handle} ${eul(handle)} 삭제하려 합니다`,
        done: `에이전트 @${handle} ${eul(handle)} 삭제했습니다`,
      };
    },
    run: async (ctx, input) => ({
      agent: await archiveAgentAndNotify(ctx.agents, input.agentId, ctx.workspaceId),
    }),
  },

  // ── 서브세션 ────────────────────────────────────────────────
  // access agent — 서비스가 채널 안 에이전트 런만 들인다(service.ts run). 역할은 읽기로 두고 세션 정책(세션을 만들 수 있는가)은
  // 서브세션 서비스가 시킨 사람으로 본다. 접근은 그 런의 대화를 읽을 수 있는가
  open_subsessions: {
    access: runConversationReadable,
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, input, principal) => {
      const { targets } = input as z.output<typeof OpenBoardSubsessionsInput>;
      const run = await runOf(ctx, principal);
      const subsessions = subsessionsOf(ctx);
      const caller = await agentBoardCallerOf(ctx, principal);
      const { userId } = caller;
      const result =
        userId !== null && targets.some((t) => t.boardItemId !== undefined)
          ? await openForItems({ ...boardOf(ctx), subsessions }, { ...caller, userId }, run, targets)
          : await subsessions.openByAgent({ run, targets: targets.map(plainTarget) });
      return {
        anchorMessageId: result.anchorMessageId,
        subsessions: result.subsessions.map((s) => ({
          handle: s.handle,
          conversationId: s.conversationId,
          title: s.title,
        })),
        blocked: result.blocked.map((b) => ({ handle: b.handle, reason: b.reason })),
      };
    },
  },
  close_subsession: {
    access: runConversationReadable,
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, input, principal) =>
      subsessionsOf(ctx).reserveCloseByRun({ run: await runOf(ctx, principal), result: input.result }),
  },
};

/** 바깥 `/mcp` 전용 도구(shared EXTERNAL_CONTROL_TOOLS) — 주체는 늘 개인 토큰의 주인이다 */
const EXTERNAL: { [N in AnyExternalControlTool["name"]]: AnyHandler } = {
  publish_document: {
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, raw, principal) => {
      const input = raw as z.output<Extract<AnyExternalControlTool, { name: "publish_document" }>["input"]>;
      const deps = documentsOf(ctx);
      const viewer = await viewerOf(ctx, principal);
      const { userId } = viewer;
      assertDiskRoom(deps);
      const { documentId, conversationId, baseVersion } = input;
      if ((documentId === undefined) === (conversationId === undefined))
        throw apiError("VALIDATION", "pass conversationId for a new document, or documentId to revise one");
      const target =
        documentId === undefined
          ? await conversationTarget(ctx.db, conversationId!, ctx.workspaceId, userId)
          : { documentId, ...(baseVersion === undefined ? {} : { baseVersion }) };
      // 정리와 파일 쓰기를 기다린다 — 그동안 구역을 비우고, 저장하기 직전에 권한과 버전을 다시 본다
      const made = await released(() =>
        publishDocument(
          deps,
          {
            title: input.title,
            format: input.format,
            source: input.content,
            ...(input.note === undefined ? {} : { note: input.note }),
            author: { type: "user", id: userId },
            requestedBy: userId,
            target,
          },
          userMayWrite(ctx.db, viewer),
        ),
      );
      return { ...made, url: `${ctx.appOrigin ?? ""}${documentPath(made.documentId)}` };
    },
  },
  read_document: {
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, raw, principal) =>
      readDocumentSource(documentsOf(ctx), await viewerOf(ctx, principal), raw as ReadDocumentInput),
  },
  list_board_items: {
    access: boardChannelReadable,
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, raw, p) =>
      listBoardItems(boardOf(ctx), boardCallerOf(p), raw as ExternalInput<"list_board_items">),
  },
  get_board_item: {
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, raw, p) =>
      getBoardItem(boardOf(ctx), boardCallerOf(p), (raw as ExternalInput<"get_board_item">).itemId),
  },
  create_board_items: {
    access: boardChannelReadable,
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, raw, p) =>
      createBoardItems(boardOf(ctx), boardCallerOf(p), raw as ExternalInput<"create_board_items">),
  },
  update_board_item: {
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, raw, p) =>
      updateBoardItem(boardOf(ctx), boardCallerOf(p), raw as ExternalInput<"update_board_item">),
  },
};
type ExternalInput<N extends AnyExternalControlTool["name"]> = z.output<
  Extract<AnyExternalControlTool, { name: N }>["input"]
>;
function boardOf(ctx: HandlerContext): BoardStartDeps {
  if (!ctx.board) throw apiError("ADAPTER_UNAVAILABLE", "boards are not available");
  return ctx.board;
}
const boardCallerOf = (p: Principal): BoardCaller => ({
  reader: readableChannelSqlFor(p),
  by: { type: "user", id: p.userId! },
  userId: p.userId!,
});
async function agentBoardCallerOf(ctx: HandlerContext, p: Principal): Promise<AgentBoardCaller> {
  const { id, channelId, conversationId, rootMessageId, agentId } = await runOf(ctx, p);
  return {
    reader: readableChannelSqlFor(p),
    by: { type: "agent", id: agentId },
    userId: p.userId,
    run: { id, conversationId, rootMessageId },
    channelId,
    unattended: p.userId === null,
    scan: p.userId === null && (await boardWakeOf(ctx.db, id))?.kind === "scan",
  };
}
type CreateItems = Parameters<typeof boardCard>[0];
const NEW_BOARD_CARD: Pick<AnyHandler, "confirms" | "wording" | "summary"> = {
  confirms: async (ctx, input, p) =>
    needsBoard(boardOf(ctx), await agentBoardCallerOf(ctx, p), input as CreateItems),
  wording: async (_ctx, input) => ({ want: boardCard(input as CreateItems).want, done: "" }),
  summary: async (_ctx, input) => boardCard(input as CreateItems).summary(),
};
/**
 * 채널 안 에이전트의 현황판 도구(shared AGENT_BOARD_TOOLS). 확인 카드가 없다 — 자기 채널의 목록을 고치는 일이고 모두 기록에 남는다. 요청한
 * 사람이 없는 실행은 담당 봇을 깨운 것만 쓴다(control/service.ts 가 가른다)
 */
export function agentBoardHandlerFor(tool: AnyAgentBoardTool): AnyHandler {
  return {
    unattended: "board",
    access: runConversationReadable,
    authorize: async (role) => authorizeRead(role),
    ...(tool.name === "create_board_items" ? NEW_BOARD_CARD : {}),
    run: async (ctx, input, p) =>
      AGENT_BOARD[tool.name](boardOf(ctx), await agentBoardCallerOf(ctx, p), input as never),
  };
}
async function boardChannelReadable(ctx: HandlerContext, input: unknown, p: Principal): Promise<void> {
  await loadReadableChannel(ctx.db, (input as { channelId: string }).channelId, ctx.workspaceId, p.userId!);
}
function documentsOf(ctx: HandlerContext): DocumentToolDeps {
  if (!ctx.documents) throw apiError("ADAPTER_UNAVAILABLE", "documents are not available");
  return ctx.documents;
}

async function viewerOf(ctx: HandlerContext, p: Principal): Promise<DocumentViewer> {
  const role = await roleOf(ctx.db, ctx.workspaceId, p.userId!);
  if (role === undefined) throw apiError("FORBIDDEN", "not a member");
  return { userId: p.userId!, workspaceId: ctx.workspaceId, role };
}

async function documentRunOf(ctx: HandlerContext, p: Principal): Promise<DocumentRun> {
  const run = await runOf(ctx, p);
  const connectionId = await getRunConnectionId(ctx.db, run.id);
  return {
    id: run.id,
    channelId: run.channelId,
    conversationId: run.conversationId,
    agentId: run.agentId,
    requestedBy: p.userId,
    by:
      p.runnerTokenId !== undefined
        ? { runnerTokenId: p.runnerTokenId }
        : connectionId
          ? { gatewayId: connectionId }
          : undefined,
  };
}

/** 채널 안 에이전트의 문서 도구(shared AGENT_DOCUMENT_TOOLS). 확인 카드가 없다 — 자기 대화에 글을 남기는 일과 같고 옛 버전이 남는다 */
const AGENT_DOCUMENTS: Record<AgentDocumentToolName, AnyHandler> = {
  publish_document: {
    unattended: true,
    access: runConversationReadable,
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, raw, principal, callId) =>
      publishByRun(
        documentsOf(ctx),
        await documentRunOf(ctx, principal),
        raw as PublishDocumentCall,
        callId,
        ctx.appOrigin ?? "",
      ),
  },
  read_document: {
    reads: true,
    unattended: true,
    access: runConversationReadable,
    authorize: async (role) => authorizeRead(role),
    run: async (ctx, raw, principal) =>
      readDocumentSource(documentsOf(ctx), await documentRunOf(ctx, principal), raw as ReadDocumentInput),
  },
};
export const agentDocumentHandlerFor = (name: string): AnyHandler | undefined =>
  Object.hasOwn(AGENT_DOCUMENTS, name) ? AGENT_DOCUMENTS[name as AgentDocumentToolName] : undefined;

/** 메시지의 첨부 하나. 못 읽는 메시지와 그 메시지의 것이 아닌 첨부는 없는 것과 같다 — 첨부 id 만으로 닿는 길이 없다 */
export async function readableAttachment(ctx: HandlerContext, input: ReadAttachmentInput, p: Principal) {
  const message = await getMessage(ctx.db, input.messageId);
  if (!message) throw apiError("NOT_FOUND", "message not found");
  await assertMessagesReadable(ctx, message.conversationId, p, "message");
  const found = await attachmentOfMessage(ctx.db, message.id, input.attachmentId);
  if (!found) throw apiError("NOT_FOUND", "attachment not found");
  const inOrder = [
    ...message.attachments.filter((a) => a.kind === "file"),
    ...message.attachments.filter((a) => a.kind !== "file"),
  ];
  return {
    ...found,
    conversationId: message.conversationId,
    order: inOrder.findIndex((a) => a.id === found.attachment.id) + 1,
  };
}

/** 채널 안 에이전트가 앞서 온 첨부를 읽는 도구(shared AGENT_ATTACHMENT_TOOLS) */
export const READ_ATTACHMENT: AnyHandler = {
  access: async (ctx, raw, principal) => {
    await readableAttachment(ctx, raw as ReadAttachmentInput, principal);
  },
  authorize: async (role) => authorizeRead(role),
  run: async (ctx, raw, principal): Promise<ReadAttachmentGrant> => {
    const input = raw as ReadAttachmentInput;
    const { attachment, conversationId, order } = await readableAttachment(ctx, input, principal);
    const run = await runOf(ctx, principal);
    const connectionId = await getRunConnectionId(ctx.db, run.id);
    if (!connectionId) throw apiError("NOT_FOUND", "run not found");
    const { id, name, mime, kind, size } = attachment;
    return {
      id,
      messageId: input.messageId,
      name,
      mime,
      kind,
      size,
      order,
      grant: ctx.grants.issue({ runId: run.id, connectionId, ...input }, size),
      ...(await linkedScope(ctx, conversationId, principal)),
    };
  },
};
export const externalHandlerFor = (tool: AnyExternalControlTool): AnyHandler => EXTERNAL[tool.name];

function subsessionsOf(ctx: HandlerContext): NonNullable<HandlerContext["subsessions"]> {
  if (!ctx.subsessions) throw apiError("ADAPTER_UNAVAILABLE", "subsessions are not available");
  return ctx.subsessions;
}

/** 부른 런 — 서비스가 runId 있는 에이전트 주체만 들였고, 그 런은 주체를 만들 때 그 연결의 열린 런으로 확인했다(principal.ts) */
async function runOf(ctx: HandlerContext, p: Principal): Promise<Run> {
  const run = p.runId === undefined ? undefined : await getRun(ctx.db, p.runId);
  if (!run) throw apiError("NOT_FOUND", "run not found");
  return run;
}

/**
 * 서브세션 도구의 접근 판정 — 부른 런의 대화를 주체가 읽을 수 있어야 한다. 대화 한 행 범위(readableConversationSqlFor)라 그 세션에만
 * 초대된 에이전트(I21)도 자기 세션에서 열고 닫는다. 링크로 넓히지 않는다
 */
async function runConversationReadable(ctx: HandlerContext, _input: unknown, p: Principal): Promise<void> {
  const run = await runOf(ctx, p);
  if (
    !(await getReadableConversation(
      ctx.db,
      run.conversationId,
      ctx.workspaceId,
      readableConversationSqlFor(p, []),
    ))
  )
    throw await unreadableError(
      ctx.db,
      p,
      ctx.workspaceId,
      run.channelId,
      apiError("NOT_FOUND", "conversation not found"),
    );
}

/** 입력 타입을 지운 처리기 — 서비스는 그 도구의 Zod 스키마로 파싱한 값만 넘긴다 */
export type AnyHandler = {
  access?(ctx: HandlerContext, input: unknown, principal: Principal): Promise<void>;
  authorize(role: TeamRole | undefined, raw: Record<string, unknown>, owns: Ownership): Promise<void>;
  check?(ctx: HandlerContext, input: unknown): Promise<void>;
  channelId?(input: unknown): string;
  targetAgentId?(input: unknown): string;
  wording?(ctx: HandlerContext, input: unknown): Promise<Wording>;
  summary?(ctx: HandlerContext, input: unknown): Promise<string | undefined>;
  /** 늘 묻지는 않는 도구가 이번에는 확인 카드를 띄워야 하는가. 할 수 없는 일이면 던진다 */
  confirms?(ctx: HandlerContext, input: unknown, principal: Principal): Promise<boolean>;
  /** 읽기만 한다 — 쓰기의 횟수로 세지 않는다 */
  reads?: true;
  /** 요청한 사람이 없는 실행(자동화)도 부른다 — 글과 첨부를 남기는 것과 같은 일. "board" 는 담당 봇을 깨운 실행만 */
  unattended?: true | "board";
  /** `callId` 는 채널 안 에이전트의 호출 하나 — 같은 호출이 다시 올 수 있다 */
  run(ctx: HandlerContext, input: unknown, principal: Principal, callId?: string): unknown;
};

/** 이름으로 처리기를 고른다 — 이름은 CONTROL_TOOLS 에서 찾은 것이라 늘 있다 */
export function handlerFor(tool: AnyControlTool): AnyHandler {
  return HANDLERS[tool.name] as unknown as AnyHandler;
}

// ── 「이 러너 설정 제어」(러너 봇 2부 스펙 T7~T10·T14·T16) ─────────────────────────────
// 대상 러너는 인자로 받지 않고 주체의 runnerTokenId(그 런의 연결)다. 프로젝트·에이전트 id 가 그 러너의 것이 아니면 없는 것과 같다
// (NOT_FOUND). 역할은 러너 REST 와 같은 정책(그 러너의 주인·admin 이상), 실행은 러너 REST 와 같은 함수(runners/projects.routes.ts)

type RunnerInputOf<N extends RunnerControlToolName> = z.output<
  Extract<AnyRunnerControlTool, { name: N }>["input"]
>;

export type RunnerControlHandler<N extends RunnerControlToolName> = Omit<
  ControlHandler<ControlToolName>,
  "access" | "check" | "channelId" | "targetAgentId" | "wording" | "summary" | "run"
> & {
  access?(ctx: HandlerContext, input: RunnerInputOf<N>, principal: Principal): Promise<void>;
  targetAgentId?(input: RunnerInputOf<N>): string;
  wording?(ctx: HandlerContext, input: RunnerInputOf<N>): Promise<Wording>;
  summary?(ctx: HandlerContext, input: RunnerInputOf<N>): Promise<string | undefined>;
  run(ctx: HandlerContext, input: RunnerInputOf<N>, principal: Principal): unknown;
};

/** 그 런의 러너 — 러너 경로가 아니면(여기 오지 않는다) NOT_FOUND, 러너 문맥이 없으면 ADAPTER_UNAVAILABLE */
function runnerOf(ctx: HandlerContext, p: Principal): { ops: RunnerOpsContext; tokenId: string } {
  if (p.runnerTokenId === undefined) throw apiError("NOT_FOUND", "runner not found");
  if (!ctx.runner) throw apiError("ADAPTER_UNAVAILABLE", "runner adapter not configured");
  return { ops: ctx.runner, tokenId: p.runnerTokenId };
}

/** 그 러너의 프로젝트 — 다른 러너·다른 워크스페이스·없는 것은 NOT_FOUND(있다는 것을 드러내지 않는다) */
async function projectOfRunner(
  ctx: HandlerContext,
  projectId: string,
  p: Principal,
): Promise<RunnerProjectRow> {
  const project = await getProject(ctx.db, ctx.workspaceId, projectId);
  if (!project || project.runnerTokenId !== p.runnerTokenId)
    throw apiError("NOT_FOUND", "runner project not found");
  return project;
}

/** 그 러너의 러너 에이전트·봇 — 다른 러너의 것·OpenClaw 에이전트는 NOT_FOUND, 부른 봇 자신은 FORBIDDEN(T14) */
async function otherAgentOfRunner(ctx: HandlerContext, agentId: string, p: Principal): Promise<void> {
  const row = await one(
    ctx.db
      .select({ runnerTokenId: agents.runnerTokenId })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, ctx.workspaceId))),
  );
  if (!row || row.runnerTokenId === null || row.runnerTokenId !== p.runnerTokenId)
    throw apiError("NOT_FOUND", "agent not found");
  if (agentId === p.agentId)
    throw apiError("FORBIDDEN", "자기 자신의 설정은 이 도구로 바꿀 수 없습니다 — dodok 웹에서 바꾸세요");
}

const manageRunner = async (role: TeamRole | undefined, owns: Ownership) =>
  authorizeRunnerManage({ role, ownsConnection: await owns.runner() });

type RunnerHandlers = { [N in RunnerControlToolName]: RunnerControlHandler<N> };

export const RUNNER_HANDLERS: RunnerHandlers = {
  runner_status: {
    authorize: async (role, _raw, owns) => manageRunner(role, owns),
    run: async (ctx, _input, p) => {
      const { ops, tokenId } = runnerOf(ctx, p);
      const token = await one(
        ctx.db
          .select({ id: runnerTokens.id, label: runnerTokens.label, revokedAt: runnerTokens.revokedAt })
          .from(runnerTokens)
          .where(and(eq(runnerTokens.id, tokenId), eq(runnerTokens.workspaceId, ctx.workspaceId))),
      );
      if (!token) throw apiError("NOT_FOUND", "runner not found");
      const counts = await activeProjectCounts(ctx.db, ctx.workspaceId);
      return { runner: await runnerSummaryOf(ops, token, counts.get(tokenId) ?? 0, ops.latest.peek().value) };
    },
  },
  list_runner_projects: {
    authorize: async (role, _raw, owns) => manageRunner(role, owns),
    run: async (ctx, input, p) => {
      const { ops, tokenId } = runnerOf(ctx, p);
      const projects = await runnerProjectsOf(ops, tokenId);
      return { projects: input.archived === true ? projects : projects.filter((x) => x.archivedAt === null) };
    },
  },
  create_runner_project: {
    authorize: async (role, _raw, owns) => manageRunner(role, owns),
    wording: async (_ctx, input) => ({
      want: `러너 프로젝트(${input.rootId}/${input.relPath || "."})를 추가하려 합니다`,
      done: `러너 프로젝트(${input.rootId}/${input.relPath || "."})를 추가했습니다`,
    }),
    summary: async (_ctx, input) => (input.label === undefined ? undefined : `이름: ${clip(input.label)}`),
    run: async (ctx, input, p) => {
      const { ops, tokenId } = runnerOf(ctx, p);
      if (p.userId === null) throw apiError("FORBIDDEN", "사람이 요청한 실행에서만 변경할 수 있습니다");
      return { project: await addRunnerProject(ops, tokenId, input, p.userId) };
    },
  },
  update_runner_project: {
    access: async (ctx, input, p) => {
      await projectOfRunner(ctx, input.projectId, p);
    },
    authorize: async (role, _raw, owns) => manageRunner(role, owns),
    wording: async (ctx, input) => {
      const label = (await getProject(ctx.db, ctx.workspaceId, input.projectId))?.label ?? "?";
      return {
        want: `러너 프로젝트 ${label}의 이름을 변경하려 합니다`,
        done: `러너 프로젝트 ${label}의 이름을 변경했습니다`,
      };
    },
    summary: async (_ctx, input) => `새 이름: ${clip(input.label)}`,
    run: async (ctx, input, p) => {
      await projectOfRunner(ctx, input.projectId, p);
      return { project: await renameRunnerProject(runnerOf(ctx, p).ops, input.projectId, input.label) };
    },
  },
  archive_runner_project: {
    access: async (ctx, input, p) => {
      await projectOfRunner(ctx, input.projectId, p);
    },
    authorize: async (role, _raw, owns) => manageRunner(role, owns),
    wording: async (ctx, input) => {
      const label = (await getProject(ctx.db, ctx.workspaceId, input.projectId))?.label ?? "?";
      return {
        want: `러너 프로젝트 ${label} 를 보관하려 합니다`,
        done: `러너 프로젝트 ${label} 를 보관했습니다`,
      };
    },
    summary: async (_ctx, input) => (input.keepFolder ? "폴더는 그대로 둡니다" : undefined),
    run: async (ctx, input, p) => {
      await projectOfRunner(ctx, input.projectId, p);
      return {
        project: await archiveRunnerProjectAndNotify(
          runnerOf(ctx, p).ops,
          input.projectId,
          input.keepFolder === true,
        ),
      };
    },
  },
  add_runner_worktree: {
    access: async (ctx, input, p) => {
      await projectOfRunner(ctx, input.projectId, p);
    },
    authorize: async (role, _raw, owns) => manageRunner(role, owns),
    wording: async (ctx, input) => {
      const label = (await getProject(ctx.db, ctx.workspaceId, input.projectId))?.label ?? "?";
      return {
        want: `러너 프로젝트 ${label} 에 워크트리 ${input.label} 를 만들려 합니다`,
        done: `러너 프로젝트 ${label} 에 워크트리 ${input.label} 를 만들었습니다`,
      };
    },
    summary: async (_ctx, input) =>
      input.branch === undefined ? undefined : `브랜치: ${clip(input.branch)}`,
    run: async (ctx, input, p) => {
      const parent = await projectOfRunner(ctx, input.projectId, p);
      if (p.userId === null) throw apiError("FORBIDDEN", "사람이 요청한 실행에서만 변경할 수 있습니다");
      const { projectId: _, ...body } = input;
      return { project: await addRunnerWorktree(runnerOf(ctx, p).ops, parent, body, p.userId) };
    },
  },
  list_runner_agents: {
    authorize: async (role, _raw, owns) => manageRunner(role, owns),
    // MCP 헤더·env 값은 toApiAgent 가 이미 가렸다(T4). 정의는 list_agents 와 같은 규칙(시킨 사람이 admin 이상·연결 주인일 때만)
    run: async (ctx, _input, p) => {
      const { tokenId } = runnerOf(ctx, p);
      const role = p.userId === null ? undefined : await roleOf(ctx.db, ctx.workspaceId, p.userId);
      const owners = await connectionOwners(ctx.db, ctx.workspaceId);
      return {
        agents: (await listAgents(ctx.db, ctx.workspaceId))
          .filter((agent) => agent.runner?.tokenId === tokenId)
          .map((agent) => agentForRole(agent, role, isOwner(ownerOfAgent(agent, owners), p.userId))),
      };
    },
  },
  create_runner_agent: {
    access: async (ctx, input, p) => {
      if (input.runnerProjectId !== undefined) await projectOfRunner(ctx, input.runnerProjectId, p);
    },
    authorize: async (role, _raw, owns) =>
      authorizeAgentRegister({ role, ownsConnection: await owns.runner() }),
    wording: async (_ctx, input) => ({
      want: `러너 ${input.bot === undefined ? "에이전트" : "봇"} @${input.handle} ${eul(input.handle)} 만들려 합니다`,
      done: `러너 ${input.bot === undefined ? "에이전트" : "봇"} @${input.handle} ${eul(input.handle)} 만들었습니다`,
    }),
    summary: async (_ctx, input) =>
      input.bot === undefined
        ? input.basePrompt === undefined
          ? undefined
          : `지시: ${clip(input.basePrompt)}`
        : input.bot.purpose.trim() === ""
          ? undefined
          : `목적: ${clip(input.bot.purpose)}`,
    run: async (ctx, input, p) => {
      const { ops, tokenId } = runnerOf(ctx, p);
      const { runnerProjectId, bot, basePrompt, ...common } = input;
      // 봇은 그 런의 러너에 — 도구·내장 도구·권한 모드는 입력에 없다(T14)
      const body =
        bot !== undefined
          ? CreateRunnerBotAgentBody.parse({ ...common, provider: "runner", runnerTokenId: tokenId, bot })
          : CreateRunnerProjectAgentBody.parse({
              ...common,
              provider: "runner",
              runnerProjectId: (await projectOfRunner(ctx, runnerProjectId ?? "", p)).id,
              ...(basePrompt === undefined ? {} : { basePrompt }),
            });
      return {
        agent: await createRunnerAgentAndNotify(
          { ...ctx.agents, runners: ops.runners },
          body,
          ctx.workspaceId,
          p.userId,
        ),
      };
    },
  },
  set_agent_session_defaults: {
    access: async (ctx, input, p) => otherAgentOfRunner(ctx, input.agentId, p),
    authorize: async (role, raw, owns) =>
      authorizeAgentPatch({ role, ownsConnection: await owns.agent(raw.agentId) }),
    targetAgentId: (input) => input.agentId,
    wording: async (ctx, input) => {
      const handle = await agentHandle(ctx, input.agentId);
      return {
        want: `@${handle}의 새 세션 시작값을 변경하려 합니다`,
        done: `@${handle}의 새 세션 시작값을 변경했습니다`,
      };
    },
    summary: async (_ctx, input) =>
      [
        input.sessionDefaults.model === undefined
          ? undefined
          : `모델: ${input.sessionDefaults.model ?? "기본"}`,
        input.sessionDefaults.effort === undefined
          ? undefined
          : `추론 강도: ${input.sessionDefaults.effort ?? "기본"}`,
      ]
        .filter((line) => line !== undefined)
        .join("\n") || undefined,
    run: async (ctx, input, p) => {
      await otherAgentOfRunner(ctx, input.agentId, p);
      return {
        agent: await patchAgentAndNotify(
          ctx.agents,
          input.agentId,
          { sessionDefaults: input.sessionDefaults },
          ctx.workspaceId,
        ),
      };
    },
  },
  request_runner_update: {
    // 카드 전에 곧바로 알 수 있는 거절(붙지 않음·옛 판·꺼짐) — 최신 판 비교는 실행 때(레지스트리를 묻는다)
    access: async (ctx, _input, p) => {
      const { ops, tokenId } = runnerOf(ctx, p);
      if (!ops.runners?.runnerInfo(tokenId)) throw apiError("ADAPTER_UNAVAILABLE", "runner is not connected");
      const support = runnerSupport((c) => ops.runners?.hasCapability(tokenId, c) ?? false);
      if (support === "unsupported")
        throw apiError("CONFLICT", "이 러너 버전은 원격 업데이트를 지원하지 않습니다", {
          reason: "unsupported",
        });
      if (support === "off")
        throw apiError("CONFLICT", "이 머신에서 원격 업데이트를 껐습니다", { reason: "disabled" });
    },
    authorize: async (role, _raw, owns) => manageRunner(role, owns),
    wording: async () => ({
      want: "이 러너를 최신 버전으로 업데이트하려 합니다(실행이 모두 끝나면)",
      done: "러너 업데이트를 예약했습니다",
    }),
    run: async (ctx, _input, p) => {
      const { ops, tokenId } = runnerOf(ctx, p);
      const target = await updateTarget(ops, tokenId);
      if (p.userId === null) throw apiError("FORBIDDEN", "업데이트를 요청한 사람이 없습니다");
      await ops.updateQueue.enqueue({ kind: "runner", id: tokenId }, p.userId);
      ctx.runner?.logger.info(
        { runnerId: tokenId, userId: p.userId, to: target.latest },
        "runner update queued",
      );
      return { message: RUNNER_UPDATE_SCHEDULED_MESSAGE, targetVersion: target.latest };
    },
  },
};

/** 러너 제어 도구의 처리기 — 이름은 RUNNER_CONTROL_TOOLS 에서 찾은 것이라 늘 있다 */
export function runnerHandlerFor(tool: AnyRunnerControlTool): AnyHandler {
  return RUNNER_HANDLERS[tool.name] as unknown as AnyHandler;
}

/** 부른 에이전트가 「이 러너 설정 제어」를 켠 그 러너의 봇인가(T7) — 아니면 러너 제어 도구는 없는 도구다 */
export async function hasRunnerControl(
  ctx: Pick<HandlerContext, "db" | "workspaceId">,
  p: Principal,
): Promise<boolean> {
  if (p.agentId === undefined || p.runnerTokenId === undefined) return false;
  const row = await one(
    ctx.db
      .select({ bot: agents.runnerBot, runnerTokenId: agents.runnerTokenId })
      .from(agents)
      .where(and(eq(agents.id, p.agentId), eq(agents.workspaceId, ctx.workspaceId))),
  );
  return row?.runnerTokenId === p.runnerTokenId && row.bot?.builtinTools?.includes("runnerControl") === true;
}
