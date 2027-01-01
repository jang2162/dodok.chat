import { isChannelLike, isPrivateChannel } from "../../auth/channel-access";
import { filterAsync, mapAsync } from "../../async";
import { released } from "../../db/section";
import {
  type Agent,
  commandDoneText,
  CONVERSATION_ONLY_REASON,
  type DeliverCommand,
  type InboundDeliver,
  isOpenClawAgentId,
  isSubagentLifecycle,
  type Message,
  type OutboundMessage,
  type OutboundSurface,
  type OutboundSurfaceResult,
  parseDodokSessionKey,
  type Run,
  type RunEvent,
  RUNNER_PROGRAM_NAME,
  parseCeilingMessage,
  ProjectPathIssue,
  type RunnerPathReason,
  RUNNER_BOT_MCP_UPDATE_MESSAGE,
  readRunnerFailure,
  RUNNER_BOTS_UPDATE_MESSAGE,
  type RunnerProgram,
  type RunSignal,
  type RunState,
  type RunStatus,
  RunUsage,
  SUBAGENT_EVENTS_MAX,
  subagentRunIdOf,
  runnerFailureText,
} from "@dodok/shared";
import { and, eq, sql } from "drizzle-orm";
import { agentConnectionId, agentOnConnection } from "../../adapters/connection";
import { treeBranchOf } from "../board/trees";
import { ceilingText } from "../runners/live";
import { notePathIssue } from "../runners/project-paths";
import type { AdapterRegistry } from "../../adapters/registry";
import {
  type AdapterEvent,
  type AdapterProvider,
  AdapterError,
  type AgentAdapter,
  hasGateways,
  type RunEventBody,
} from "../../adapters/types";
import { type Db, type DbOrTx, one } from "../../db/client";
import { agentSessions, agents, channels, conversations, messages } from "../../db/schema";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { josa } from "../../util/josa";
import { selfAddFor } from "../board/own-items";
import { agentProjectLabel, getAgent, providerAgentIdIs } from "../agents/service";
import { getChannel, isChannelArchived } from "../channels/service";
import { sessionAgentIds } from "../conversations/invited-agents";
import { getEffectiveSettings, keptModelOf } from "../conversations/agent-settings";
import { isConversationClosed } from "../conversations/store";
import { directRunBlock } from "../directs/service";
import { dmReadOnlyReason } from "../dms/service";
import {
  type PickConversation,
  consumeCard,
  createAgentMessage,
  createSystemMessage,
  getMessage,
  markMultiCallInChannel,
  runErrorMessages,
} from "../messages/service";
import { compileUpdate } from "../surfaces/express";
import { asValidation, newSurface, surfaceNotFound, updateSurface } from "../surfaces/service";
import { surfaceIdOf, type NewSurface } from "../surfaces/store";
import type { ApprovalsService } from "../approvals/service";
import {
  advanceMessageChangesCursor,
  type PendingMessageChanges,
  pendingMessageChangesFor,
} from "../messages/changes";
import { advanceReactionCursor, type PendingReactions, pendingReactionsFor } from "../reactions/service";
import {
  advanceThreadRepliesCursor,
  type PendingThreadUpdates,
  pendingThreadUpdatesFor,
} from "../thread-updates/service";
import type { UploadedBy } from "../attachments/service";
import { blockedCommandReason, commandOfMessage, type RunPlan } from "../router/decide";
import { RETRY_RUN_ITEM } from "../router/service";
import {
  advanceDeliveredCursor,
  ensureProviderSessionId,
  ensureSession,
  findSessionRow,
  getSessionRow,
  INVALID_AGENT_ID_REASON,
  renewSessionOnPromptChange,
  useProgramSession,
  storeProgramSessionId,
} from "../sessions/service";
import {
  buildInboundDeliver,
  deliveredCursorOf,
  requesterOf,
  withDeliveredUpTo,
  withHandoff,
} from "./context";
import {
  createMediaLineFilter,
  endMediaLineFilter,
  feedMediaLineFilter,
  type MediaLineFilter,
  stripMediaLines,
} from "./media-lines";
import { proactiveTarget } from "./proactive";
import { type RunPatch, TERMINAL_STATUSES, transition } from "./machine";
import * as store from "./store";
import { createRunTimers } from "./timers";

export type RunTimeouts = {
  queuedMs: number;
  /**
   * 런 상한의 기본값 — null 이면 상한이 없다(몇 시간 도는 런이 있다). 에이전트의 runTimeoutMinutes 가 있으면 그것이 앞선다.
   * 시험은 짧은 값으로 낮춘다
   */
  runMs: number | null;
  finalizingMs: number;
  /** 스냅샷의 단독 줄 `MEDIA:` 하나마다 finalizing 상한에 더한다 — 플러그인이 미디어를 올린 뒤에 정본을 보낸다(Ruling 2) */
  finalizingMediaLineMs: number;
  /** 연장된 finalizing 상한의 최대값 */
  finalizingMaxMs: number;
  coalesceMs: number;
  maxInflight: number;
};

/** 계획 Global Constraints 의 기본값 — runMs 만 에이전트별 상한으로 바뀌어 기본이 없음이다(plan.md 10장 #30) */
export const DEFAULT_RUN_TIMEOUTS: RunTimeouts = {
  queuedMs: 120_000,
  runMs: null,
  finalizingMs: 10_000,
  finalizingMediaLineMs: 30_000,
  finalizingMaxMs: 120_000,
  coalesceMs: 50,
  maxInflight: 32,
};

/** final_timeout 으로 done(plugin) 이 된 런은 어댑터가 gateway_final 을 못 봤다 — 늦은 usage 를 받을 만큼 기다렸다 잊는다 */
const FORGET_AFTER_FINAL_TIMEOUT_MS = 60_000;

/** 승인 만료 감시의 여유(설계 4.3) — Gateway 가 먼저 resolved(timeout) 를 주므로 보통 이 타이머는 쓰이지 않는다 */
const APPROVAL_WATCHDOG_GRACE_MS = 5_000;

export type EnqueueTrigger = {
  message?: Message;
  /** interaction·continue 런: component_interactions.id — runs.triggerInteractionId 로 저장 */
  interactionId?: string;
  interactionText?: string;
  interactionMessageId?: string;
  /** 그 런을 시킨 사람을 부르는 쪽이 안다면(다시 실행 — 원래 런의 값) 여기에. 빠지면 requesterOf 가 트리거로 정한다 */
  requestedBy?: string | null;
  /**
   * 정리 런(triggerKind gather)의 결과 — 본문은 대화 글이 아니라 위임 기록에 있고 인바운드로만 실린다(위임 모아 받기 스펙 「깨우기」).
   * messageId 는 위임 글 M(런의 triggerMessageId), delegationId 도 M 의 id
   */
  gather?: { delegationId: string; messageId: string; text: string };
  /** 서버가 에이전트에게만 하는 말(현황판의 깨우기) — 대화에는 `messageId` 의 시스템 글만 보인다. 다시 실행할 트리거 글이 아니다 */
  notice?: { messageId: string; text: string };
};

/**
 * 에이전트의 글은 그 세션 키의 대화에만 저장한다(채널 세션 스펙 「에이전트가 받는 것」 절, Review Focus 4) — 런이 있든 없든 정본의
 * conversationId 가 세션 키에서 푼 대화와 다르면(같은 채널의 다른 세션·채널 id·다른 채널) FORBIDDEN 으로 거절하고 저장하지 않는다.
 * 세션 키를 풀 수 없으면 어느 세션의 글인지 모르니 같이 거절한다. 이 검사가 없으면 런과 짝지어지지 않는 정본(런 없는 정본)이
 * message 툴의 `to` 로 아무 대화에나 저장된다. 맞으면 그 대화 id(소문자)를 돌려준다
 */
export function assertCanonicalConversation(
  msg: Pick<OutboundMessage, "sessionKey" | "conversationId">,
): string {
  const keyConversation = parseDodokSessionKey(msg.sessionKey)?.conversationId;
  if (keyConversation === undefined || keyConversation !== msg.conversationId.toLowerCase()) {
    throw new AdapterError("FORBIDDEN", CONVERSATION_ONLY_REASON);
  }
  return keyConversation;
}

/** 정본과 카드 고치기가 함께 지니는 몫 — 어느 런의 어느 세션에서 왔는지를 이것으로 가른다 */
type Sender = Pick<
  OutboundMessage,
  "outboundId" | "conversationId" | "agentId" | "sessionKey" | "threadId" | "runId" | "replyToInboundId"
>;

/** 추가 응답 런의 트리거(백그라운드 작업 스펙 5.5) — 원래 런과 그 런의 응답 스레드 루트 */
export type AdoptTrigger = EnqueueTrigger & {
  backgroundOriginRunId: string;
  /** 이 런이 글을 쓸 스레드 — 세션 키는 원래 런의 것(채널 세션이면 스레드 접미사가 없다) */
  threadRootId: string;
  /** 원래 런의 세션 키 — 러너 안의 그 세션 프로세스가 이미 턴을 열었다 */
  sessionKey: string;
  /** 원래 런을 맡은 연결(러너 토큰 id) */
  connectionId: string;
};

export interface Orchestrator {
  enqueueRun(
    plan: RunPlan & { channelId: string; conversationId: string },
    trigger: EnqueueTrigger,
  ): Promise<Run>;
  /**
   * 러너가 이미 연 턴을 서버 런으로 받는다(추가 응답 런 — 백그라운드 작업 스펙 5.5). 세션 큐에 줄 세우지 않고 곧바로 「도는 중」
   * (RUN_STARTED·startedAt·run 타이머)이고, 같은 세션 큐에서 아직 보내지 않은 런은 이 런 뒤로 선다. 보관한 에이전트·보관한 채널·
   * 닫힌 세션·세션 밖·읽기 전용 DM 이면 런을 만들지 않고 FORBIDDEN 을 던진다(관문의 검사는 부르는 쪽이 먼저 했다)
   */
  adoptRun(
    plan: RunPlan & { channelId: string; conversationId: string },
    trigger: AdoptTrigger,
  ): Promise<Run>;
  /** 어댑터·타이머·사용자가 부른다. ctx.message 는 gateway_final 의 WS 스냅샷 본문 */
  signal(runId: string, s: RunSignal, ctx?: { message?: string }): Promise<void>;
  /** 델타 코얼레싱·run_events 저장·팬아웃. seq·ts 는 여기서 붙인다 */
  applyRunEvent(runId: string, event: RunEventBody): Promise<void>;
  /**
   * 끝난(또는 러너가 이미 놓은) 런의 기록에 서브에이전트 활동을 이어 붙인다(서브에이전트 보기 스펙 5.3) — 런 상태는 건드리지 않는다.
   * 열린 서브에이전트의 것과 그것이 띄운 새 서브에이전트의 시작만 받고, SUBAGENT_EVENTS_MAX 를 넘은 안 활동은 버린다(끝은 받는다).
   * 그 런이 보낸 쪽의 것인지는 부르는 쪽이 먼저 본다
   */
  appendLateSubagentEvents(run: Run, bodies: RunEventBody[]): Promise<void>;
  abort(runId: string): Promise<void>;
  /** 그 대화의 열린 런을 모두 abort 와 같은 길로 멈춘다(세션 닫기 — 채널 세션 스펙 「세션 만들기·닫기」 절). 걸린 승인은 cancelled 로 닫힌다 */
  abortConversation(conversationId: string): Promise<void>;
  /**
   * 그 대화(스레드 포함)에서 그 에이전트의 열린 런만 abort 와 같은 길로 멈춘다 — 세션에서 내보내기(세션 에이전트 초대 스펙 5.3). 걸린
   * 승인은 cancelled 로 닫힌다
   */
  abortConversationAgent(conversationId: string, agentId: string): Promise<void>;
  /**
   * 에이전트 최종 메시지 도착(OpenClaw 는 브리지 정본). 돌려준 messageId 를 어댑터가 ack 로 쓴다.
   * provider·connectionId 는 보낸 어댑터와 그 연결 — msg.agentId(제공자 쪽 id)를 그 연결의 에이전트로 푼다. 틀리면 replyTo 상관·런
   * 없는 정본이 「unknown agent」로 버려진다
   */
  onCanonical(
    msg: OutboundMessage,
    provider: AdapterProvider,
    connectionId: string,
  ): Promise<{ messageId?: string; surfaceId?: string }>;
  /**
   * 에이전트가 보낸 카드를 고친다(A2UI 스펙 5.3) — 누가 어느 대화에서 보냈는지는 정본과 같은 길로 확인한다. 남의 카드·남의 대화는 모두
   * NOT_FOUND 다
   */
  onSurface(
    msg: OutboundSurface,
    provider: AdapterProvider,
    connectionId: string,
  ): Promise<OutboundSurfaceResult>;
  activeRuns(channelId: string): Promise<RunState[]>;
  /**
   * 그 에이전트를 맡은 쪽이 명령(능력 commands)을 받나(에이전트 명령 C7) — 라우터가 명령 런을 만들기 전에 본다. 맡은 쪽이 지금 붙어
   * 있지 않으면(러너·플러그인 없음) true — 보낼 때 ADAPTER_UNAVAILABLE 로 닫힌다(lacksThreads 와 같은 까닭)
   */
  supportsCommands(agent: Pick<Agent, "id" | "provider" | "providerAgentId">): Promise<boolean>;
  /** 그 연결에 보낸, 아직 끝나지 않은 런의 수 — 줄에만 서 있고 보내지 않은 것은 세지 않는다 */
  sentRunsOn(connectionId: string): Promise<number>;
  /** 붙들던 연결이 풀렸다(OrchestratorDeps.held) — 줄에 선 런을 보낸다 */
  resume(): Promise<void>;
  recoverOnBoot(): Promise<number>;
  /** 타이머 전부 해제·어댑터 구독 해제 */
  stop(): Promise<void>;
}

export type OrchestratorLogger = Pick<Logger, "debug" | "info" | "warn" | "error">;

export type OrchestratorDeps = {
  db: Db;
  workspaceId: string;
  bus: ServerBus;
  /** 런은 에이전트 행의 provider 어댑터로 보낸다. 이벤트는 모든 어댑터에서 받는다 */
  registry: AdapterRegistry;
  logger: OrchestratorLogger;
  /** 라우터(태스크 9) — 정본 저장 직후, canonical_received 신호 전에 부른다 */
  onAgentMessage: (message: Message, run: Run) => Promise<void>;
  /** 어댑터 승인 이벤트를 넘길 곳(wiring.ts 가 잇는다). 없으면 승인 이벤트는 로그만 남기고 버린다 */
  approvals?: Pick<ApprovalsService, "ingest" | "cancelForRun" | "expireForRun" | "earliestPendingExpiry">;
  /**
   * 런이 끝난다(완료·중지·실패·타임아웃·부팅 정리 — terminal 전이마다 한 번, 전이 전에). 제어 서비스가 그 런의 확인 카드를 cancelled 로
   * 닫고 기다리던 도구 호출을 EXPIRED 로 끝낸다(wiring.ts 가 잇는다)
   */
  onRunEnded?: (runId: string) => Promise<void>;
  /**
   * 지금 그 연결에 새 런을 보내지 않는가(업데이트 중이거나 곧 업데이트한다 — connections/update-queue.ts). 줄에 선 채 기다리고, 상한은
   * 보낸 뒤에 재므로 기다렸다고 실패하지 않는다
   */
  held?: (connectionId: string) => boolean;
  now?: () => Date;
  timeouts?: Partial<RunTimeouts>;
  /** 웹 오리진(PUBLIC_URL) — buildInboundDeliver 가 트리거 글의 메시지 링크를 펼친다(메시지 링크 스펙). 없으면 펼치지 않는다 */
  appOrigin?: string;
};

/** usage CUSTOM 이벤트 — OpenClaw 어댑터와 러너 어댑터(판정 P8)가 같은 모양으로 낸다 */
const USAGE_EVENTS: ReadonlySet<string> = new Set(["openclaw.usage", "dodok.usage"]);
/** queued 에서 이 상태로 나가면 Gateway 가 런을 시작한 것 — RUN_STARTED·startedAt·run 타이머 */
const STARTED: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "streaming",
  "tool",
  "awaiting_approval",
  "finalizing",
]);
/**
 * run_error 카드의 1회용 「다시 실행」 — 트리거 메시지가 있는 런에만 붙인다(상호작용·이어가기는 다시 만들 트리거가 없다).
 * 수명은 계약 상한(24시간)이다 — 기본 30분이면 한도에 막혀 버튼을 남겨 둔 사람이 한도가 풀린 뒤 누를 수 없다
 */
const RETRY_COMPONENTS = {
  ttlMs: 86_400_000,
  blocks: [
    {
      type: "actions" as const,
      items: [{ type: "button" as const, id: RETRY_RUN_ITEM, label: "다시 실행", style: "primary" as const }],
    },
  ],
};
/** 스레드 런인데 붙은 플러그인이 스레드를 모른다(hello capabilities 에 threads 없음) — 재설치하면 다시 실행으로 푼다 */
const PLUGIN_OUTDATED = "PLUGIN_OUTDATED";
/** 저장된 providerAgentId 가 세션 키 규칙 밖 — 키를 못 만들어 런을 보낼 수 없다. 다시 실행해도 같다 */
const INVALID_AGENT_ID = "INVALID_AGENT_ID";
/** 러너의 프로그램 로그인이 없거나 풀렸다(러너 스펙 8장) — 사람이 러너 머신에서 다시 로그인한 뒤 다시 실행으로 푼다 */
const PROVIDER_AUTH = "PROVIDER_AUTH";
/**
 * 러너 천장(로컬 설정)이 이 에이전트 정의를 허용하지 않는다(러너 일반화 스펙 3·8장) — 머신 주인이 설정을 고치거나 에이전트를 고친 뒤
 * 다시 실행으로 푼다. 그래서 NO_RETRY_CODES 에 넣지 않는다. 런 오류 message 가 걸린 항목 이름이다
 */
const RUNNER_CEILING = "RUNNER_CEILING";
/**
 * Gateway 가 `errorKind` 없이 실패를 알릴 때 어댑터가 붙이는 코드(openclaw-adapter gateway/events). 실제 CLI 가 인증 만료·한도 초과로
 * 죽어도 이 코드로 올 수 있어 「다시 실행」을 둔다
 */
const GATEWAY_UNKNOWN = "unknown";
/**
 * 사람에게 run_error 시스템 메시지로 알리는 코드(디스패치 실패·타임아웃·러너 로그인·사유 모를 Gateway 실패). SERVER_RESTART·INTERNAL·
 * 사유 있는 Gateway 오류(provider_error 등 — 런 버블로 보인다)는 알리지 않는다
 */
const NOTIFY_CODES: ReadonlySet<string> = new Set([
  "TIMEOUT",
  GATEWAY_UNKNOWN,
  "ADAPTER_UNAVAILABLE",
  "ADAPTER_PROTOCOL",
  PLUGIN_OUTDATED,
  INVALID_AGENT_ID,
  PROVIDER_AUTH,
  RUNNER_CEILING,
]);
/** 다시 실행해도 같은 사유로 떨어지는 코드 — 누를 때마다 카드만 는다 */
const NO_RETRY_CODES: ReadonlySet<string> = new Set(["DROPPED:bot-loop-protection", INVALID_AGENT_ID]);

type Coalescable = Extract<
  RunEventBody,
  { type: "TEXT_MESSAGE_CONTENT" | "TOOL_CALL_ARGS" | "REASONING_MESSAGE_CONTENT" }
>;
/**
 * 코얼레싱 줄 — 추론은 답 글·도구 인자와 따로 모은다. 섞여 와도 서로의 버퍼를 끊지 않는다(줄마다 순서는 그대로, 줄 사이는
 * 먼저 모이기 시작한 버퍼가 먼저 저장된다)
 */
type Lane = "main" | "reasoning";
type DeltaBuffer = { channelId: string; lane: Lane; type: Coalescable["type"]; key: string; delta: string };
/** 런 하나의 추론 저장 상한(스펙 「데이터」) — 넘으면 자르고 `CUSTOM reasoning_truncated` 하나, 뒤 추론 델타는 버린다 */
export const REASONING_MAX_CHARS = 20_000;
export const REASONING_TRUNCATED_EVENT = "reasoning_truncated";
type TextFilter = { channelId: string; messageId: string; state: MediaLineFilter };
/** command 는 명령 런만(RunPlan.command) — 보낼 때 InboundDeliver.command 로 싣는다 */
type Pending = {
  queueKey: string;
  connectionId: string | null;
  order: number;
  trigger: EnqueueTrigger;
  command?: DeliverCommand;
};

/**
 * 세션 큐 키 — 연결 id + 세션 키(멀티 Gateway 계획 판정 PG3). 두 Gateway 의 같은 id 에이전트는 세션 키가 같지만 서로 다른 Gateway
 * 세션이라 서로를 기다리지 않는다. 연결이 아직 없는 런(묶임 없는 러너 에이전트)은 빈 연결로 모인다
 */
function queueKeyOf(connectionId: string | null, sessionKey: string): string {
  return `${connectionId ?? ""}\u0000${sessionKey}`;
}

/** 아직 안 알린 리액션을 인바운드 맥락에 싣는다 — 없으면 그대로(키를 만들지 않는다) */
function withReactionFacts(inbound: InboundDeliver, pending: PendingReactions): InboundDeliver {
  if (pending.reactions.length === 0) return inbound;
  return {
    ...inbound,
    context: {
      ...inbound.context,
      reactions: pending.reactions,
      ...(pending.omitted === undefined ? {} : { reactionsOmitted: pending.omitted }),
    },
  };
}

/** 아직 안 알린 스레드 소식을 인바운드 맥락에 싣는다 — 없으면 그대로(키를 만들지 않는다) */
function withThreadUpdates(inbound: InboundDeliver, pending: PendingThreadUpdates): InboundDeliver {
  if (pending.updates.length === 0) return inbound;
  return {
    ...inbound,
    context: {
      ...inbound.context,
      threadUpdates: pending.updates,
      ...(pending.omitted === undefined ? {} : { threadUpdatesOmitted: pending.omitted }),
    },
  };
}

/** 아직 안 알린 고쳐지거나 지워진 글을 인바운드 맥락에 싣는다 — 없으면 그대로(키를 만들지 않는다) */
function withMessageChanges(inbound: InboundDeliver, pending: PendingMessageChanges): InboundDeliver {
  if (pending.changes.length === 0) return inbound;
  return {
    ...inbound,
    context: {
      ...inbound.context,
      messageChanges: pending.changes,
      ...(pending.omitted === undefined ? {} : { messageChangesOmitted: pending.omitted }),
    },
  };
}

/**
 * 스펙 3.8 — 프로세스에 하나. 런의 진실은 runs 행이고, 메모리에는 세션 큐·타이머·스트리밍 버퍼·WS 스냅샷만 둔다.
 * 밖에서 들어오는 일(어댑터 이벤트·타이머·부르는 쪽)마다 구역 하나다(db/section.ts) — 온 순서대로 하나씩 끝까지 돌아, 이벤트 순서가 저장
 * 순서로 남고 큐·버퍼(메모리)와 런 행이 서로 다른 때의 것이 되지 않는다. 어댑터를 부르는 것은 구역에 들지 않는다(outside) — 답을
 * 구역 안에서 기다리면 그 답을 처리할 구역이 서지 못한다
 */
export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  type SendResult = Awaited<ReturnType<AgentAdapter["send"]>>;
  type SentRun = NonNullable<Awaited<ReturnType<typeof sendRun>>>;
  const { db, bus, registry, logger, workspaceId } = deps;
  const now = deps.now ?? (() => new Date());
  const overrides = Object.entries(deps.timeouts ?? {}).filter(([, v]) => v !== undefined);
  const timeouts: RunTimeouts = { ...DEFAULT_RUN_TIMEOUTS, ...Object.fromEntries(overrides) };
  const timers = createRunTimers();
  /** 어댑터를 부른다 — 어댑터가 그 자리에서 내는 이벤트가 지금 구역에 끼지 않고 뒤에 줄을 서게 */
  const outside = <T>(call: () => T): T => db.detached(call);
  /** 타이머·이벤트가 여는 구역 — 부른 쪽이 기다리지 않으므로 지금 열린 구역에 이어지지 않고 늘 뒤에 선다 */
  const inSection = (work: () => Promise<void>): Promise<void> => outside(() => db.section(work));

  const sessionQueues = new Map<string, string[]>(); // queueKeyOf(연결, 세션 키) → FIFO runId (맨 앞이 디스패치 대상)
  const pending = new Map<string, Pending>(); // 이 프로세스가 enqueue 한 미종료 런
  const inflight = new Set<string>();
  const awaitingAck = new Set<string>(); // adapter.send 를 기다리는 런(플러그인 대기·ack 재시도 중)
  // 전달 커서 후보 — 보내기 전에 적어 두고 런이 시작될 때(queued → STARTED, applySignal) 올린다. ack 는 「받았다」일 뿐이다 — 러너는
  // 천장·형식 거절·대기열 중지도 ack 하고 그 프롬프트는 Claude 세션에 들어가지 않는다. 시작 없이 끝나면 버린다(다음 런은 그 글을 다시 싣는다)
  const deliveredCandidates = new Map<string, { sessionRowId: string; at: Date }>();
  /** 프로그램을 바꾼 뒤 첫 실행 — 시작하면 채널에 한 줄 남긴다 */
  const switched = new Map<string, { to: RunnerProgram; from: RunnerProgram[]; messages: number }>();
  const buffers = new Map<string, DeltaBuffer[]>(); // 런별, 줄(Lane)마다 하나까지 — 먼저 모이기 시작한 것이 앞
  const reasoningChars = new Map<string, number>(); // 런별 저장한 추론 글자 수
  const reasoningTruncated = new Set<string>(); // reasoning_truncated 를 남긴 런
  const textFilters = new Map<string, TextFilter>(); // 런별 MEDIA: 줄 필터(결함 A) — 텍스트 델타가 코얼레싱에 들어가기 전
  const snapshots = new Map<string, string>();
  const forgetTimers = new Set<ReturnType<typeof setTimeout>>();
  let order = 0;
  let stopped = false;

  // ── 어댑터 고르기 ───────────────────────────────────────────

  /**
   * 그 런의 세션(agent_sessions 행)의 스레드 — 대개 런의 스레드지만 추가 응답 런은 원래 런의 세션 키로 돌면서 응답 스레드에 쓴다
   * (threadRootId 가 세션의 스레드가 아니다). 세션 키의 스레드 접미사가 정본이다
   */
  function sessionThreadOf(
    run: Pick<Run, "triggerKind" | "sessionKey" | "threadRootId">,
  ): string | undefined {
    if (run.triggerKind !== "background") return run.threadRootId;
    return parseDodokSessionKey(run.sessionKey)?.threadRootId;
  }

  /** 그 에이전트의 provider 어댑터. 행이 없으면 NOT_FOUND, 어댑터가 없으면 AdapterError(ADAPTER_UNAVAILABLE) */
  async function adapterForAgent(agentId: string): Promise<AgentAdapter> {
    const agent = await getAgent(db, agentId);
    if (!agent) throw apiError("NOT_FOUND", "agent not found");
    return registry.forAgent(agent);
  }

  /** 런을 만들자마자 닫아야 하는 사유 — 세션 키 규칙 밖 id, 어댑터가 없는 provider. 보낼 수 있으면 undefined */
  function refusalFor(agent: { provider: string; providerAgentId: string }) {
    if (!isOpenClawAgentId(agent.providerAgentId)) {
      return {
        code: INVALID_AGENT_ID,
        message: "providerAgentId is not a valid OpenClaw agentId",
        log: "providerAgentId outside session key rule",
      };
    }
    try {
      registry.forAgent(agent);
      return undefined;
    } catch (err) {
      return { ...dispatchError(err), log: "no adapter for the agent provider" };
    }
  }

  /** 그 런을 맡은 연결 — send 가 돌려준 값, 그 전이면 에이전트 행의 연결 */
  async function connectionOfRun(run: Pick<Run, "id" | "agentId">): Promise<string | null> {
    return (await store.getRunConnectionId(db, run.id)) ?? (await agentConnectionId(db, run.agentId));
  }

  /**
   * 어댑터 이벤트가 그 런을 맡은 연결에서 왔는가 — 런 id 는 서버가 만든 것이라 연결을 가로질러 겹치지 않지만, 다른 Gateway·러너가
   * 남의 런 id 를 실어 그 런을 움직이지 못하게 한다. 연결이 아직 없는 런(send 결과 전 — 러너는 ack 전에도 이벤트를 보낸다)은 받는다
   */
  async function fromRunConnection(runId: string, connectionId: string, kind: string): Promise<boolean> {
    const owner = await store.getRunConnectionId(db, runId);
    if (owner === null || owner === connectionId) return true;
    logger.warn(
      { runId, connectionId, runConnectionId: owner, kind },
      "adapter event from another connection dropped",
    );
    return false;
  }

  /** 멈춤·잊기처럼 best-effort 인 자리 — 보낼 어댑터가 없으면 할 일도 없다 */
  async function adapterOfRun(run: Pick<Run, "agentId">): Promise<AgentAdapter | undefined> {
    try {
      return await adapterForAgent(run.agentId);
    } catch {
      return undefined;
    }
  }

  // ── 이벤트 쓰기 ─────────────────────────────────────────────

  async function emitEvents(channelId: string, events: RunEvent[]): Promise<void> {
    for (const event of events) await bus.emit("run.event", { event, channelId });
  }

  async function storeEvents(runId: string, bodies: RunEventBody[]): Promise<RunEvent[]> {
    const ts = now();
    return db.tx(async (tx) => mapAsync(bodies, async (b) => store.appendRunEvent(tx, runId, b, ts)));
  }

  async function writeEvents(channelId: string, runId: string, bodies: RunEventBody[]): Promise<void> {
    await emitEvents(channelId, await storeEvents(runId, bodies));
  }

  /** appendLateSubagentEvents 의 받는 규칙 — 앞 이벤트가 연 것·닫은 것을 뒤 이벤트가 본다 */
  async function acceptLateSubagentEvents(runId: string, bodies: RunEventBody[]): Promise<RunEventBody[]> {
    const open = await store.openSubagents(db, runId);
    const started = new Set<string>(); // 이 묶음에서 받은 시작 — 아직 저장 전이라 기록에 없다
    const counts = new Map<string, number>();
    const countOf = async (id: string) => counts.get(id) ?? (await store.countSubagentEvents(db, runId, id));
    return filterAsync(bodies, async (body) => {
      if (body.type === "SUBAGENT_STARTED") {
        if (body.parentSubagentRunId === undefined || !open.has(body.parentSubagentRunId)) return false;
        // 이미 있는 id 의 시작을 받으면 끝난 서브에이전트가 다시 열린다
        if (started.has(body.subagentRunId) || (await store.hasSubagent(db, runId, body.subagentRunId)))
          return false;
        started.add(body.subagentRunId);
        open.add(body.subagentRunId);
        counts.set(body.subagentRunId, (await countOf(body.subagentRunId)) + 1);
        return true;
      }
      if (body.type === "SUBAGENT_FINISHED" || body.type === "SUBAGENT_ERROR")
        return open.delete(body.subagentRunId);
      const id = subagentRunIdOf(body);
      if (id === undefined || !open.has(id)) return false;
      const n = await countOf(id);
      counts.set(id, n + 1);
      return n < SUBAGENT_EVENTS_MAX;
    });
  }

  function bufferBody(runId: string, buf: DeltaBuffer): RunEventBody {
    return buf.type === "TOOL_CALL_ARGS"
      ? { type: buf.type, runId, toolCallId: buf.key, delta: buf.delta }
      : { type: buf.type, runId, messageId: buf.key, delta: buf.delta };
  }

  /** 모은 조각을 모두(먼저 모이기 시작한 줄부터) 저장한다 — lane 을 주면 그 줄만 */
  async function flushBuffer(runId: string, lane?: Lane): Promise<void> {
    const list = buffers.get(runId);
    if (!list) return;
    const out = lane === undefined ? list : list.filter((b) => b.lane === lane);
    const first = out[0];
    if (!first) return;
    const rest = lane === undefined ? [] : list.filter((b) => b.lane !== lane);
    if (rest.length === 0) {
      buffers.delete(runId);
      timers.clear(runId, "coalesce");
    } else buffers.set(runId, rest);
    await writeEvents(
      first.channelId,
      runId,
      out.map((b) => bufferBody(runId, b)),
    );
  }

  /**
   * 같은 key 의 조각은 첫 조각 기준 coalesceMs 뒤 한 번에 저장한다(타이머를 다시 걸지 않아 무한 지연이 없다). 타이머는 런마다
   * 하나 — 버퍼가 비어 있다가 처음 생길 때 걸고, 울리면 두 줄을 함께 저장한다
   */
  async function coalesce(run: Pick<Run, "id" | "channelId">, event: Coalescable): Promise<void> {
    const lane: Lane = event.type === "REASONING_MESSAGE_CONTENT" ? "reasoning" : "main";
    const key = event.type === "TOOL_CALL_ARGS" ? event.toolCallId : event.messageId;
    const buf = buffers.get(run.id)?.find((b) => b.lane === lane);
    if (buf && buf.type === event.type && buf.key === key) {
      buf.delta += event.delta;
      return;
    }
    if (buf) await flushBuffer(run.id, lane);
    const list = buffers.get(run.id) ?? [];
    list.push({ channelId: run.channelId, lane, type: event.type, key, delta: event.delta });
    buffers.set(run.id, list);
    if (timers.has(run.id, "coalesce")) return;
    timers.set(run.id, "coalesce", timeouts.coalesceMs, () => {
      void inSection(async () => {
        try {
          await flushBuffer(run.id);
        } catch (err) {
          logger.error({ err, runId: run.id }, "run event flush failed");
        }
      });
    });
  }

  /**
   * 추론 델타 — 런마다 REASONING_MAX_CHARS 까지만 모은다. 상한에 닿는 조각은 남은 만큼 잘라 넣고, 그 자리에
   * `CUSTOM reasoning_truncated` 를 한 번 남긴다. 그 뒤 추론 델타는 저장·팬아웃하지 않는다(답 글은 상관없다)
   */
  async function coalesceReasoning(
    run: Pick<Run, "id" | "channelId">,
    event: Extract<Coalescable, { type: "REASONING_MESSAGE_CONTENT" }>,
  ): Promise<void> {
    if (reasoningTruncated.has(run.id)) return;
    const used = reasoningChars.get(run.id) ?? 0;
    const room = REASONING_MAX_CHARS - used;
    if (event.delta.length <= room) {
      reasoningChars.set(run.id, used + event.delta.length);
      await coalesce(run, event);
      return;
    }
    reasoningChars.set(run.id, REASONING_MAX_CHARS);
    reasoningTruncated.add(run.id);
    const head = event.delta.slice(0, room);
    if (head !== "") await coalesce(run, { ...event, delta: head });
    await flushBuffer(run.id); // 순서 보존 — 잘린 글 다음에 표시
    await writeEvents(run.channelId, run.id, [
      {
        type: "CUSTOM",
        runId: run.id,
        name: REASONING_TRUNCATED_EVENT,
        value: { maxChars: REASONING_MAX_CHARS },
      },
    ]);
  }

  /**
   * 텍스트 델타를 코얼레싱(= 저장·팬아웃)에 넣기 전에 MEDIA: 줄을 걷는다(결함 A·Ruling 6). 경로가 델타 여럿으로 쪼개져 오므로
   * 줄 처음의 MEDIA: 후보만 붙잡고 나머지는 곧바로 흘린다. 붙잡은 것은 END·종료에서 drainTextFilter 가 판정한다.
   */
  async function filterText(
    run: Pick<Run, "id" | "channelId">,
    event: Extract<Coalescable, { type: "TEXT_MESSAGE_CONTENT" }>,
  ) {
    const f = await textFilterFor(run, event.messageId);
    const delta = feedMediaLineFilter(f.state, event.delta);
    if (delta !== "") await coalesce(run, { ...event, delta });
  }

  async function textFilterFor(run: Pick<Run, "id" | "channelId">, messageId: string): Promise<TextFilter> {
    const f = textFilters.get(run.id);
    if (f?.messageId === messageId) return f;
    if (f) await drainTextFilter(run.id);
    const created = { channelId: run.channelId, messageId, state: createMediaLineFilter() };
    textFilters.set(run.id, created);
    return created;
  }

  /**
   * 붙잡은 조각을 판정해 버퍼에 넣고 필터를 치운다 — MEDIA: 줄이면 버리고, 접두였을 뿐이면 내보낸다.
   * keepHeld=false 는 REPLACE — 본문이 통째 바뀌므로 붙잡은 조각도 버린다(걷은 줄 수는 그래도 남긴다).
   */
  async function drainTextFilter(runId: string, keepHeld = true): Promise<void> {
    const f = textFilters.get(runId);
    if (!f) return;
    textFilters.delete(runId);
    const rest = endMediaLineFilter(f.state);
    if (f.state.dropped > 0)
      logger.info({ runId, mediaLinesDropped: f.state.dropped }, "stream media lines dropped");
    if (rest === "" || !keepHeld) return;
    await coalesce(
      { id: runId, channelId: f.channelId },
      { type: "TEXT_MESSAGE_CONTENT", runId, messageId: f.messageId, delta: rest },
    );
  }

  async function recordUsage(run: Run, value: unknown): Promise<void> {
    const parsed = RunUsage.safeParse(value);
    if (!parsed.success) {
      logger.warn({ runId: run.id, issues: parsed.error.issues }, "usage event violates contract");
      return;
    }
    const fields = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));
    await store.updateRun(db, run.id, { usage: { ...run.usage, ...fields } });
  }

  // ── 진단 로그(본문·토큰 없이) ────────────────────────────────

  /** createdAt → at. 세션 큐 대기도 들어간다 */
  function sinceCreated(run: Pick<Run, "createdAt">, at: Date): number {
    return at.getTime() - Date.parse(run.createdAt);
  }

  /** 상한이 런을 닫을 때 — 전이를 적용하기 전에 찍어 「run ended」 보다 먼저 남긴다. final_timeout 은 정상 경로일 수 있어 info */
  function logClosedByTimeout(
    run: Run,
    reason: "queue_timeout" | "run_timeout" | "undelivered" | "final_timeout",
  ) {
    const line = { runId: run.id, reason, statusBefore: run.status, elapsedMs: sinceCreated(run, now()) };
    if (reason === "final_timeout") logger.info(line, "run closed by timeout");
    else logger.warn(line, "run closed by timeout");
  }

  function logRunEnded(run: Run, endedAt: Date) {
    logger.info(
      {
        runId: run.id,
        channelId: run.channelId,
        agentId: run.agentId,
        status: run.status,
        ...(run.finalSource === undefined ? {} : { finalSource: run.finalSource }),
        ...(run.error === undefined ? {} : { errorCode: run.error.code }),
        durationMs: sinceCreated(run, endedAt),
      },
      "run ended",
    );
  }

  // ── 상태 전이 ───────────────────────────────────────────────

  async function terminalEvents(tx: DbOrTx, run: Run, s: RunSignal): Promise<RunEventBody[]> {
    switch (run.status) {
      case "done":
        return [
          {
            type: "RUN_FINISHED",
            runId: run.id,
            messageIds: await store.listRunMessageIds(tx, run.id),
            ...(run.usage ? { usage: run.usage } : {}),
          },
        ];
      case "error":
        // Gateway chat error 는 어댑터가 RUN_ERROR 를 이미 보냈다
        if (await store.hasRunEvent(tx, run.id, "RUN_ERROR")) return [];
        return [
          {
            type: "RUN_ERROR",
            runId: run.id,
            message: run.error?.message ?? "run error",
            ...(run.error ? { code: run.error.code } : {}),
          },
        ];
      case "aborted":
        if (await store.hasRunEvent(tx, run.id, "RUN_ABORTED")) return [];
        return [
          { type: "RUN_ABORTED", runId: run.id, by: s.kind === "gateway_aborted" ? "gateway" : "user" },
        ];
      default:
        return [];
    }
  }

  function patchChanges(run: Run, patch: RunPatch): boolean {
    return (Object.keys(patch) as (keyof RunPatch)[]).some(
      (k) => JSON.stringify(run[k]) !== JSON.stringify(patch[k]),
    );
  }

  /** 그 런의 상한 — 에이전트의 분이 있으면 그것, 없으면 기본값(null 이면 상한 없음) */
  async function runLimitMs(runId: string): Promise<number | null> {
    const run = await store.getRun(db, runId);
    const minutes = run ? (await getAgent(db, run.agentId))?.runTimeoutMinutes : undefined;
    return minutes == null ? timeouts.runMs : minutes * 60_000;
  }

  async function armRunTimer(runId: string): Promise<void> {
    const ms = await runLimitMs(runId);
    if (ms === null) {
      timers.clear(runId, "run");
      return;
    }
    timers.set(runId, "run", ms, (due) => {
      void outside(() => timeOut(runId, { kind: "run_timeout" }, due));
    });
  }

  /**
   * 승인 대기의 유일한 상한 — 그 런의 미해결 승인 중 가장 이른 만료 시각 + 5초(설계 4.3).
   * 승인 행을 못 찾으면 런 시계(`armRunTimer`)로 물러난다 — 에이전트에 상한이 없으면 그 시계도 걸리지 않아
   * 사람 「중지」까지 열려 있다(plan.md 8장 「이월」 런 상한 ①).
   */
  async function armApprovalWatchdog(runId: string): Promise<void> {
    const expiresAt = await deps.approvals?.earliestPendingExpiry(runId);
    if (!expiresAt) {
      logger.warn({ runId }, "awaiting approval without a pending approval row");
      await armRunTimer(runId);
      return;
    }
    watchApprovalExpiry(runId, expiresAt);
  }

  function watchApprovalExpiry(runId: string, expiresAt: Date): void {
    const ms = Math.max(0, expiresAt.getTime() + APPROVAL_WATCHDOG_GRACE_MS - now().getTime());
    timers.set(runId, "approval", ms, () => {
      void inSection(async () => expireApprovals(runId));
    });
  }

  /**
   * 감시 타이머가 울렸다 — **실제로 만료된** 승인만 닫히고, 그 신호가 런 시계를 다시 켠다.
   * 아직 살아 있는 승인이 남았으면(한 런에 승인이 둘) 그 만료 시각으로 다시 감시한다 —
   * 대기에서 나오며 approval 슬롯이 지워지므로 여기서 다시 걸지 않으면 남은 승인이 감시 밖에 남는다.
   * 만료 시각이 이미 지난 행이 남았다면 닫기가 실패한 것이다(markApproval 오류) — 다시 걸면 0ms 로 도니 런 시계에 맡긴다.
   */
  async function expireApprovals(runId: string): Promise<void> {
    try {
      await deps.approvals?.expireForRun(runId);
    } catch (err) {
      logger.error({ err, runId }, "approval expiry failed");
    }
    if (stopped) return;
    const run = await store.getRun(db, runId);
    if (!run || TERMINAL_STATUSES.has(run.status)) return;
    const remaining = await deps.approvals?.earliestPendingExpiry(runId);
    if (remaining && remaining.getTime() > now().getTime()) {
      watchApprovalExpiry(runId, remaining);
      return;
    }
    if (run.status === "awaiting_approval" && !timers.has(runId, "run")) await armRunTimer(runId);
  }

  async function rearmTimers(runId: string, prev: RunStatus, next: RunStatus): Promise<void> {
    if (stopped) return;
    if (prev === "awaiting_approval") timers.clear(runId, "approval");
    if (next === "finalizing") {
      timers.clear(runId, "queued");
      timers.clear(runId, "run");
      timers.set(runId, "finalizing", timeouts.finalizingMs, () => {
        void outside(() => api.signal(runId, { kind: "final_timeout" }));
      });
      return;
    }
    if (next === "awaiting_approval") {
      // 대기 중에는 Gateway 가 아무 신호도 보내지 않는다(스파이크 6.3) — 무응답 시계를 멈추고 승인 만료만 감시한다
      timers.clear(runId, "queued");
      timers.clear(runId, "run");
      await armApprovalWatchdog(runId);
      return;
    }
    if ((prev === "queued" || prev === "awaiting_approval") && next !== "queued") {
      timers.clear(runId, "queued");
      await armRunTimer(runId);
    }
  }

  /**
   * 런이 끝난다 — 남은 승인을 닫는다. **terminal 전이 전에** 불러야 APPROVAL_RESOLVED 가 타임라인에 남는다
   * (applyRunEvent 가 종료된 런의 이벤트를 드롭한다 — p2-t4 리뷰 이월 5).
   */
  async function cancelApprovals(runId: string): Promise<void> {
    try {
      await deps.onRunEnded?.(runId);
    } catch (err) {
      logger.error({ err, runId }, "control cancel on run end failed");
    }
    try {
      await deps.approvals?.cancelForRun(runId, "run-aborted");
    } catch (err) {
      logger.error({ err, runId }, "approval cancel on run end failed");
    }
  }

  /**
   * 타임아웃으로 닫힌 런에는 Gateway 종료 신호가 오지 않았다 — Gateway 런을 멈추고(best-effort) 어댑터가 쥔 추적 상태를 버린다
   * (sc-t8 걱정 1·sc-t11 걱정 3). recoverOnBoot 의 SERVER_RESTART 는 어댑터 연결 전이라 여기로 오지 않는다.
   * 줄을 서는 사이 시계가 풀렸으면(끝났다·승인을 기다린다·새로 잰다) 닫지 않는다 — 상태만 보면 finalizing 인 런이 TIMEOUT 이 된다.
   */
  async function timeOut(
    runId: string,
    s: Extract<RunSignal, { kind: "queue_timeout" | "run_timeout" }>,
    due: () => boolean,
  ) {
    try {
      const { before, aborting } = await db.section(async () => {
        if (stopped || !due()) return {};
        const before = await store.getRun(db, runId);
        // 종료 신호는 release → pump 로 같은 세션의 다음 런을 곧바로 보낸다. 그 전에 Gateway 에 abort 를 먼저 보내고(sc-t12 리뷰 R2),
        // 결과는 신호를 적용한 뒤에 기다린다 — 타임아웃 코드가 Gateway 의 aborted 이벤트에 덮이지 않게.
        let aborting: Promise<unknown> | undefined;
        if (before && !TERMINAL_STATUSES.has(before.status) && transition(before, s).next !== null) {
          logClosedByTimeout(before, s.kind);
          const adapter = await adapterOfRun(before);
          const connectionId = await connectionOfRun(before);
          aborting = outside(
            () => adapter?.abort(runId, before.sessionKey, connectionId) ?? Promise.resolve(),
          ).then(
            () => undefined,
            (err: unknown) => err ?? new Error("adapter abort failed"),
          );
        }
        await api.signal(runId, s);
        return { before, aborting };
      });
      if (!aborting || !before) return;
      const failure = await aborting;
      if (failure !== undefined) logger.warn({ err: failure, runId }, "adapter abort after timeout failed");
      await db.section(async () => {
        const after = await store.getRun(db, runId);
        if (!after || !TERMINAL_STATUSES.has(after.status)) return;
        (await adapterOfRun(before))?.forgetRun?.(runId);
      });
    } catch (err) {
      logger.error({ err, runId, signal: s.kind }, "run timeout handling failed");
    }
  }

  /**
   * ack 전 상한 — 대개 플러그인에 전달되지 않은 런이다. 그래도 전달 도중(플러그인엔 도착했고 ack 만 오는 중)에 울렸을 수 있으니
   * Gateway 에 best-effort abort 를 먼저 보내고(sc-t14 리뷰 R1; 모르는 runId 면 무해), 어댑터가 쥔 전송을 버린 뒤(플러그인이 늦게 붙어도
   * 닫힌 런을 보내지 않게) ADAPTER_UNAVAILABLE 로 닫는다. 닫히면 release → pump 가 같은 세션의 다음 런을 보낸다.
   */
  async function undelivered(runId: string): Promise<void> {
    try {
      const run = await store.getRun(db, runId);
      if (!awaitingAck.has(runId) || run?.status !== "queued") return;
      logClosedByTimeout(run, "undelivered");
      const adapter = await adapterOfRun(run);
      const connectionId = await connectionOfRun(run);
      void outside(() => adapter?.abort(runId, run.sessionKey, connectionId))?.catch((err: unknown) =>
        logger.debug({ err, runId }, "adapter abort after undelivered failed"),
      );
      adapter?.forgetRun?.(runId);
      await applySignal(runId, {
        kind: "gateway_error",
        code: "ADAPTER_UNAVAILABLE",
        message: `inbound not delivered within ${timeouts.queuedMs}ms`,
      });
    } catch (err) {
      await failRun(runId, err);
    }
  }

  /** 종료된 런의 메모리 상태를 치운다. 세션 큐에서 빼고 슬롯을 비운다(pump 는 호출자가). */
  function release(runId: string): void {
    const info = pending.get(runId);
    pending.delete(runId);
    inflight.delete(runId);
    deliveredCandidates.delete(runId);
    switched.delete(runId);
    timers.clear(runId);
    buffers.delete(runId);
    reasoningChars.delete(runId);
    reasoningTruncated.delete(runId);
    textFilters.delete(runId);
    snapshots.delete(runId);
    if (!info) return;
    const queue = sessionQueues.get(info.queueKey);
    if (!queue) return;
    const i = queue.indexOf(runId);
    if (i >= 0) queue.splice(i, 1);
    if (queue.length === 0) sessionQueues.delete(info.queueKey);
  }

  /** 채널 규칙이나 에이전트 지시가 바뀌어 러너 세션을 새로 열었다 — info 시스템 메시지로 그 자리(스레드면 스레드)에 */
  async function notifyRenewed(run: Run): Promise<void> {
    try {
      const handle = (await getAgent(db, run.agentId))?.handle ?? "unknown";
      await createSystemMessage(db, bus, {
        conversationId: run.conversationId,
        ...(run.threadRootId === undefined ? {} : { threadRootId: run.threadRootId }),
        kind: "info",
        bodyMd: `채널 규칙이나 에이전트 지시가 변경되어 @${handle} ${josa(handle, "이", "가")} 이전 작업의 맥락(도구 결과, 긴 작업)을 이어 가지 않습니다. 채널의 최근 메시지는 그대로 봅니다`,
        systemMeta: { kind: "info" },
      });
    } catch (err) {
      logger.error({ err, runId: run.id }, "session renewed notice failed");
    }
  }

  /** 프로그램을 바꾼 뒤 처음 답하기 시작했다 — 무엇이 넘어갔고 무엇이 아닌지 */
  async function notifySwitched(run: Run): Promise<void> {
    const at = switched.get(run.id);
    if (at === undefined) return;
    switched.delete(run.id);
    try {
      const handle = (await getAgent(db, run.agentId))?.handle ?? "unknown";
      await createSystemMessage(db, bus, {
        conversationId: run.conversationId,
        ...(run.threadRootId === undefined ? {} : { threadRootId: run.threadRootId }),
        kind: "info",
        bodyMd: `@${handle}: ${RUNNER_PROGRAM_NAME[at.to]}가 이어받았습니다. 최근 대화 ${at.messages}개를 넘겼고, 읽은 파일과 도구 결과는 넘기지 않았습니다.`,
        systemMeta: { kind: "info" },
      });
    } catch (err) {
      logger.error({ err, runId: run.id }, "program switched notice failed");
    }
  }

  async function notifyRunError(run: Run): Promise<void> {
    const code = run.error?.code;
    if (run.status !== "error" || code === undefined) return;
    try {
      const agent = await getAgent(db, run.agentId);
      const program = (await store.getRunProgram(db, run.id)) ?? agent?.program ?? null;
      const message = run.error?.message ?? "";
      if (
        !NOTIFY_CODES.has(code) &&
        !code.startsWith("DROPPED:") &&
        !code.startsWith("ADAPTER_ERROR:") &&
        // 러너가 실행을 거절한 까닭과 할 일은 코드와 상관없이 알린다
        readRunnerFailure(message, program ?? "claude") === undefined
      )
        return;
      // 답(정본·스냅샷)이 이미 채널에 있으면 다시 실행하지 않는다 — 누르면 같은 일이 두 번 돈다(정본 뒤 런 상한으로 닫힌 런 등)
      const answered = (await store.listRunMessageIds(db, run.id)).length > 0;
      const tree = code === RUNNER_CEILING ? await treeBranchOf(db, run.conversationId) : undefined;
      if (code === RUNNER_CEILING && tree === undefined) {
        const issue = ProjectPathIssue.safeParse(parseCeilingMessage(message)?.reason);
        if (issue.success) await notePathIssue(db, run.agentId, issue.data);
      }
      await createSystemMessage(db, bus, {
        conversationId: run.conversationId,
        ...(run.threadRootId === undefined ? {} : { threadRootId: run.threadRootId }),
        kind: "run_error",
        bodyMd: runErrorBody(code, {
          handle: agent?.handle ?? "unknown",
          program,
          message,
          project: code === RUNNER_CEILING ? await agentProjectLabel(db, run.agentId) : undefined,
          tree,
        }),
        systemMeta: { kind: "run_error", runId: run.id },
        ...(run.triggerMessageId === undefined || NO_RETRY_CODES.has(code) || answered
          ? {}
          : { components: RETRY_COMPONENTS }),
      });
    } catch (err) {
      logger.error({ err, runId: run.id }, "run_error system message failed");
    }
  }

  /**
   * transition → runs UPDATE + (RUN_STARTED) + STATE_SNAPSHOT + (종료 이벤트) 한 트랜잭션 → 팬아웃 → 타이머 재배치.
   * 상태·필드가 그대로인 전이(streaming 중 text_delta 등)는 아무것도 쓰지 않는다.
   */
  async function applySignal(runId: string, s: RunSignal): Promise<Run | undefined> {
    const run = await store.getRun(db, runId);
    if (!run) {
      logger.warn({ runId, signal: s.kind }, "signal for unknown run");
      return undefined;
    }
    const t = transition(run, s);
    if (t.next === null) {
      logger.debug(
        { runId, channelId: run.channelId, agentId: run.agentId, status: run.status, signal: s.kind },
        `run signal ${t.reason}`,
      );
      return run;
    }
    const next = t.next;
    if (next === run.status && !patchChanges(run, t.patch)) return run;

    const terminal = TERMINAL_STATUSES.has(next);
    if (terminal) await drainTextFilter(runId); // END 없이 끝나는 런(오류·중지) — 붙잡은 접두를 종료 이벤트 전에
    await flushBuffer(runId); // 앞서 받은 조각이 상태 이벤트보다 먼저 seq 를 받게
    const prev = run.status;
    const ts = now();
    const started = prev === "queued" && STARTED.has(next);
    if (terminal) await cancelApprovals(runId); // 전이 전에 — 종료된 런의 이벤트는 드롭된다
    const { updated, events } = await db.tx(async (tx) => {
      const updated = await store.updateRun(tx, runId, {
        status: next,
        ...t.patch,
        ...(started ? { startedAt: ts } : {}),
        ...(terminal ? { endedAt: ts } : {}),
      });
      const delivered = started ? deliveredCandidates.get(runId) : undefined;
      if (delivered !== undefined) {
        deliveredCandidates.delete(runId);
        await advanceDeliveredCursor(tx, delivered.sessionRowId, delivered.at);
      }
      const bodies: RunEventBody[] = [];
      if (started) {
        bodies.push({
          type: "RUN_STARTED",
          runId,
          threadId: updated.channelId,
          agentId: updated.agentId,
          sessionKey: updated.sessionKey,
          ...(updated.providerRunId === undefined ? {} : { providerRunId: updated.providerRunId }),
        });
      }
      bodies.push({ type: "STATE_SNAPSHOT", runId, snapshot: store.toRunState(updated) });
      if (terminal) bodies.push(...(await terminalEvents(tx, updated, s)));
      return { updated, events: await mapAsync(bodies, async (b) => store.appendRunEvent(tx, runId, b, ts)) };
    });

    if (terminal) {
      release(runId);
      logRunEnded(updated, ts);
    } else await rearmTimers(runId, prev, next);
    if (started) await notifySwitched(updated);
    try {
      await emitEvents(updated.channelId, events);
      await bus.emit("run.state", { run: store.toRunState(updated) });
      if (terminal) await notifyRunError(updated);
    } finally {
      if (terminal) await pump();
    }
    return updated;
  }

  async function failRun(runId: string, err: unknown): Promise<void> {
    logger.error({ err, runId }, "run signal handling failed");
    try {
      await applySignal(runId, { kind: "gateway_error", code: "INTERNAL", message: errorMessage(err) });
    } catch (inner) {
      logger.error({ err: inner, runId }, "closing failed run failed");
    }
  }

  /**
   * 보관한 에이전트의 런이거나 보관한 채널의 런이거나 닫힌 세션의 런 — 보내지 않고, 늦은 정본은 저장만 한다(채널 보관 계획 판정 PC2,
   * 채널 세션 스펙 「오류 처리」 장)
   */
  async function archivedTarget(
    run: Pick<Run, "agentId" | "channelId" | "conversationId">,
  ): Promise<boolean> {
    return (
      (await getAgent(db, run.agentId))?.archivedAt != null ||
      (await isChannelArchived(db, run.channelId)) ||
      (await isConversationClosed(db, run.conversationId)) ||
      (await outsideSession(run))
    );
  }

  /**
   * 일반 채널에서 그 세션에 있지 않은 에이전트 — 채널 멤버도 그 대화에 초대한 에이전트도 아니다(세션에서 내보냈거나 채널에서 뺐다,
   * 세션 에이전트 초대 스펙 5.3). 그 뒤에 온 정본이 다른 에이전트를 깨우거나 사람을 부르지 않게 보관과 같이 다룬다. DM·그룹 DM 의
   * 참여는 따로 정해져 있어 보지 않는다
   */
  async function outsideSession(
    run: Pick<Run, "agentId" | "channelId" | "conversationId">,
  ): Promise<boolean> {
    if (!isChannelLike(await getChannel(db, run.channelId))) return false;
    return !(
      await sessionAgentIds(db, { channelId: run.channelId, conversationId: run.conversationId })
    ).includes(run.agentId);
  }

  /**
   * 읽기 전용이 된 DM 의 런 — 주인의 지금 역할로 본 사유(dmAccess 철회·꺼짐)가 있으면 보내지 않는다. 철회 전에 줄 선 런도 그 머신에
   * 일을 시키지 않게(에이전트 DM 스펙 결정 4). 어댑터로 이미 간 런은 보지 않는다 — 일반 채널의 끄기와 같다
   */
  async function dmClosedTarget(run: Pick<Run, "id" | "channelId" | "agentId">): Promise<boolean> {
    const channel = await getChannel(db, run.channelId);
    if (channel === undefined) return false;
    // 그룹 DM 은 줄 선 사이 시킨 사람이 강등·비활성화되거나 dmAccess 가 좁아졌으면 같은 꼴로 닫는다(사람 간 DM 스펙 6.3 — 라우터와 같은 관문)
    // 비공개 채널은 시킨 사람이 그사이 참여자가 아니게 됐으면
    if (channel.kind === "direct" || isPrivateChannel(channel))
      return (
        (await directRunBlock(db, {
          channelId: run.channelId,
          agentId: run.agentId,
          requestedBy: await store.getRunRequestedBy(db, run.id),
        })) !== null
      );
    // 에이전트 DM 의 초대 에이전트는 주인의 지금 허용도 본다(세션 에이전트 초대 I15 — directRunBlock)
    return (
      (await dmReadOnlyReason(db, channel)) !== null ||
      (await directRunBlock(db, { channelId: run.channelId, agentId: run.agentId, requestedBy: null })) !==
        null
    );
  }

  // ── 직렬화·디스패치 ─────────────────────────────────────────

  /** 세션 큐 맨 앞(디스패치 안 된 것) 중 먼저 enqueue 한 것부터, 진행 중 런이 maxInflight 미만인 동안 보낸다. */
  async function pump(): Promise<void> {
    if (stopped) return;
    while (inflight.size < timeouts.maxInflight) {
      let pick: { runId: string; order: number } | undefined;
      for (const queue of sessionQueues.values()) {
        const head = queue[0];
        if (head === undefined || inflight.has(head)) continue;
        const info = pending.get(head);
        if (info && info.connectionId !== null && deps.held?.(info.connectionId)) continue;
        const headOrder = info?.order ?? Number.MAX_SAFE_INTEGER;
        if (!pick || headOrder < pick.order) pick = { runId: head, order: headOrder };
      }
      if (!pick) return;
      inflight.add(pick.runId);
      // 보내기 시작까지는 지금 구역에서 이어 돈다 — 런을 세운 쪽이 다음 일을 하기 전에 이 런이 나가 있다
      await dispatch(pick.runId);
    }
  }

  async function dispatch(runId: string): Promise<void> {
    const sent = await db.section(async () => {
      try {
        return await sendRun(runId);
      } catch (err) {
        await closeUnsent(runId, err);
        return undefined;
      }
    });
    if (sent !== undefined) void outside(() => awaitSent(runId, sent));
  }

  /** 어댑터의 답을 구역 밖에서 기다렸다가 받은 뒤의 일을 한다 */
  async function awaitSent(runId: string, sent: SentRun): Promise<void> {
    try {
      let result: SendResult;
      try {
        result = await sent.sending;
      } finally {
        awaitingAck.delete(runId);
      }
      await db.section(() => settleSent(runId, sent, result));
    } catch (err) {
      await db.section(() => closeUnsent(runId, err));
    }
  }

  /**
   * 보낼 것을 만들어 보내기 시작한다 — 보내지 않고 닫았으면 undefined. 만들기부터 보내기 시작까지가 한 구역이라, 그사이 런이 멈추거나
   * 채널이 보관되는 일이 끼어 이미 닫힌 런을 보내지 않는다. 답(sending)은 구역 밖에서 기다린다
   */
  async function sendRun(runId: string) {
    const run = await store.getRun(db, runId);
    if (!run || TERMINAL_STATUSES.has(run.status)) {
      release(runId);
      await pump();
      return undefined;
    }
    // 대기하는 사이 에이전트나 채널을 보관했다 — 보관의 훑기(agents/service.ts archiveAgent·channels/service.ts archiveChannel)와
    // 같은 「중지」로 닫고 보내지 않는다. DM 이 읽기 전용이 됐어도 같다(dmClosedTarget)
    if ((await archivedTarget(run)) || (await dmClosedTarget(run))) {
      await applySignal(runId, { kind: "abort_requested" });
      return undefined;
    }
    const trigger = pending.get(runId)?.trigger ?? {};
    const adapter = await adapterForAgent(run.agentId);
    const connectionId = await connectionOfRun(run);
    // OpenClaw 런은 맡을 때 남긴 연결이 에이전트의 지금 Gateway 와 같을 때만 보낸다 — 다르면 maxInflight 를 기다리는 사이 owner 가
    // 에이전트를 옮겼다. 옛 Gateway 로 보내면 옮긴 뜻과 어긋나고, 빈 연결에서 묶인 런은 대기열 키(빈 연결)가 새 Gateway 의 같은 세션
    // 런과 갈려 함께 나간다. 「다시 실행」은 새 Gateway 로 간다
    if (
      adapter.provider === "openclaw" &&
      (await store.getRunConnectionId(db, runId)) !== (await agentConnectionId(db, run.agentId))
    ) {
      await applySignal(runId, {
        kind: "gateway_error",
        code: "ADAPTER_UNAVAILABLE",
        message: "agent moved to another gateway before the run was sent",
      });
      return undefined;
    }
    if (run.threadRootId !== undefined && (await lacksThreads(adapter, run.agentId, connectionId))) {
      await applySignal(runId, {
        kind: "gateway_error",
        code: PLUGIN_OUTDATED,
        message: "connected plugin does not support threads",
      });
      return undefined;
    }
    const { session, needsPromptContext } = await ensureSession(db, adapter, {
      conversationId: run.conversationId,
      agentId: run.agentId,
      threadRootId: run.threadRootId,
    });
    // 이 실행의 프로그램은 여기서 정한다 — 실행하는 동안이나 보내는 사이 바꾼 것은 다음 실행부터다
    const { program } = await getEffectiveSettings(db, {
      conversationId: run.conversationId,
      agentId: run.agentId,
    });
    // 러너는 프로그램마다 능력이 다르다(러너 일반화 계획 판정 PR3) — 그 에이전트 몫으로 가른다
    const capabilities =
      (await adapter.capabilitiesFor?.(
        (await getAgent(db, run.agentId))?.providerAgentId ?? "",
        connectionId,
        program ?? undefined,
      )) ?? adapter.capabilities();
    // 대기하는 사이 프로그램이 바뀌었을 수 있다 — run.session 과 오류 카드가 이 값으로 그 프로그램의 것을 가르므로 보내기 전에 적는다
    if (program !== null && program !== (await store.getRunProgram(db, runId)))
      await store.updateRun(db, runId, { program });
    // 명령 목록을 주는 드라이버는 Claude Code 뿐이다 — 다른 프로그램은 `/이름` 을 글로 읽는다
    if (run.triggerKind === "command" && program !== null && program !== "claude") {
      await applySignal(runId, {
        kind: "gateway_error",
        code: "VALIDATION",
        message: runnerFailureText("command", program),
      });
      return undefined;
    }
    // 러너 세션은 프로그램마다 따로다 — 아래에서 다시 읽는 커서가 모두 이 프로그램의 것이 되게 먼저 맞춘다
    const moved =
      capabilities.promptEveryRun && program !== null && (await useProgramSession(db, session.id, program));
    // 채널 프롬프트를 매 런 싣는 어댑터(판정 P3)는 리비전과 무관하게 늘 — 바뀐 뒤에는 채널 행의 새 값만 실린다
    // 이번 런을 만든 시각 — 고침·지움 커서가 받아들여진 뒤 여기로 오른다(이 시각 전의 변경은 실렸거나 최근 대화에 새 본문으로 갔다)
    const builtAt = now();
    const built = await buildInboundDeliver(db, {
      run,
      trigger,
      session,
      needsPromptContext: needsPromptContext || capabilities.promptEveryRun,
      now: builtAt,
      ...((await supportsCapability(adapter, run.agentId, connectionId, "boardSelfAdd"))
        ? { boardSelfAdd: await selfAddFor(db, run, await store.getRunRequestedBy(db, run.id)) }
        : {}),
      ...(deps.appOrigin === undefined ? {} : { origin: deps.appOrigin }),
    });
    // 매 런 규칙을 싣는 어댑터(러너)는 채널 규칙이나 에이전트 지시가 바뀐 뒤면 새 세션으로 연다 — 세션 큐가 같은 세션의 런을
    // 하나씩 보내므로 같은 리비전 변화에 한 번만 걸린다. OpenClaw 는 세션 키로 이어 가고 리셋은 Gateway 가 한다
    const renewed = capabilities.promptEveryRun && (await renewSessionOnPromptChange(db, session.id));
    if (renewed) await notifyRenewed(run);
    // 리액션은 그 판정 뒤에 세션 행을 다시 읽어 고른다(리액션 계획 판정 PR1) — 새 세션으로 열었으면 커서가 지금으로 올라 그 전에
    // 달린 것을 싣지 않는다. ensureSession 이 돌려준 행의 커서는 판정 전 값이다
    const reactionsSince = (await getSessionRow(db, session.id))?.reactionsSeenAt ?? null;
    const reactions = await pendingReactionsFor(db, {
      conversationId: run.conversationId,
      agentId: run.agentId,
      threadRootId: run.threadRootId ?? null,
      since: reactionsSince,
    });
    // 스레드 소식(스레드 소식 스펙 6장) — 대화 세션 런이고 그 연결이 threadUpdates 를 알렸을 때만 고른다. 고르지 않은 런(스레드 런·
    // 옛 플러그인)은 커서도 건드리지 않는다 — 플러그인을 올린 뒤 첫 턴에 그동안 쌓인 것이 상한 안에서 실린다. 커서는 반응처럼 갱신
    // 판정 뒤에 다시 읽는다
    const threadUpdatesSince =
      run.threadRootId === undefined && (await supportsThreadUpdates(adapter, run.agentId, connectionId))
        ? { since: (await getSessionRow(db, session.id))?.threadRepliesSeenAt ?? null }
        : undefined;
    const threadUpdates =
      threadUpdatesSince === undefined
        ? undefined
        : await pendingThreadUpdatesFor(db, {
            conversationId: run.conversationId,
            since: threadUpdatesSince.since,
          });
    // 전달 커서도 갱신 판정 뒤에 다시 읽는다 — 새 세션으로 열었으면 비어 있어 받는 쪽이 최근 대화를 전부 싣는다
    const deliveredUpTo = (await getSessionRow(db, session.id))?.deliveredUpTo ?? null;
    const delivered =
      program === null
        ? withDeliveredUpTo(built, deliveredUpTo)
        : await withHandoff(db, run, program, withDeliveredUpTo(built, deliveredUpTo));
    const { handoff } = delivered.context;
    if (program !== null && handoff !== undefined && !renewed)
      switched.set(runId, {
        to: program,
        from: handoff.from,
        messages: (delivered.context.thread?.recentMessages ?? delivered.context.recentMessages).length,
      });
    // 앞 프로그램이 백그라운드 작업을 쥔 채 붙들려 있으면 놓는다 — 같은 폴더에서 둘이 함께 일하지 않게
    if ((moved || handoff !== undefined) && connectionId !== null)
      adapter.releaseSession?.(connectionId, session.sessionKey);
    // 고쳐지거나 지워진 글(메시지 수정·삭제 스펙 5.4) — 스레드 소식과 같은 판정: 그 연결이 messageChanges 를 알렸을 때만 고르고 커서를
    // 올린다. 옛 플러그인은 커서를 건드리지 않아 올린 뒤 첫 턴에 그동안 쌓인 것이 실린다. 다만 빈 커서(세션 행이 이 열보다 먼저 생겼거나
    // 막 만들어짐)는 능력과 무관하게 받아들여지면 이번 런을 만든 시각으로 채운다 — 반응 커서처럼 옛 것을 한꺼번에 싣지 않게
    const editsSince = (await getSessionRow(db, session.id))?.editsSeenAt ?? null;
    const messageChanges = (await supportsCapability(adapter, run.agentId, connectionId, "messageChanges"))
      ? await pendingMessageChangesFor(db, {
          conversationId: run.conversationId,
          agentId: run.agentId,
          threadRootId: run.threadRootId ?? null,
          since: editsSince,
          deliveredUpTo,
          ...(run.triggerMessageId === undefined ? {} : { excludeMessageId: run.triggerMessageId }),
        })
      : undefined;
    const withThreadFacts =
      threadUpdates === undefined ? delivered : withThreadUpdates(delivered, threadUpdates);
    const withReactions = withReactionFacts(
      messageChanges === undefined ? withThreadFacts : withMessageChanges(withThreadFacts, messageChanges),
      reactions,
    );
    // 명령 런은 명령을 싣는다 — 받는 쪽이 머리말 없이 `/<name>[ <args>]` 만 넘긴다(에이전트 명령 스펙 5.3·5.4)
    const command = run.triggerKind === "command" ? await commandOf(run) : undefined;
    if (run.triggerKind === "command" && command === undefined) {
      await applySignal(runId, {
        kind: "gateway_error",
        code: "VALIDATION",
        message: "command run without a command",
      });
      return undefined;
    }
    // 라우터를 거치지 않은 길(다시 띄운 서버가 이어 받은 런)도 있으므로 한 번 더 막는다(재리뷰 N7)
    const commandAgent = command === undefined ? undefined : await getAgent(db, run.agentId);
    const blocked =
      command === undefined || commandAgent === undefined
        ? undefined
        : blockedCommandReason(commandAgent, command);
    if (blocked !== undefined) {
      await applySignal(runId, { kind: "gateway_error", code: "VALIDATION", message: blocked });
      return undefined;
    }
    const inbound = command === undefined ? withReactions : { ...withReactions, command };
    // 서버가 세션 id 를 정하는 프로그램(판정 P4)은 늘 서버 값, 스스로 짓는 프로그램은 run_session 으로 저장한 값이 있을 때만
    const providerSessionId = capabilities.serverSessionIds
      ? await ensureProviderSessionId(db, session.id)
      : capabilities.promptEveryRun
        ? ((await getSessionRow(db, session.id))?.providerSessionId ?? undefined)
        : undefined;
    const kept = await keptModelOf(db, run, program);
    // ack 전 상한 — 어댑터는 플러그인이 없으면 120s, ack 가 없으면 재시도로 더 기다린다. 그동안에도 런은 queued 이므로
    // queuedMs 안에 전달되지 않으면 닫는다(스펙 8장 「브리지 단절·ack 없음 → ADAPTER_UNAVAILABLE」). ack 뒤에는 아래에서 다시 건다.
    // 전달 커서는 ack 가 아니라 런 시작에서 올린다(deliveredCandidates) — 시작 신호가 ack 보다 먼저 올 수 있어 보내기 전에 적는다
    // 넘기는 글을 고르기 전의 것으로 본다 — 카드가 달린 글이 빠졌어도 그 시각까지는 전한 것이다
    const deliveredCursor = deliveredCursorOf(run, built);
    if (deliveredCursor !== undefined)
      deliveredCandidates.set(runId, { sessionRowId: session.id, at: deliveredCursor });
    awaitingAck.add(runId);
    timers.set(runId, "queued", timeouts.queuedMs, () => {
      void inSection(async () => undelivered(runId));
    });
    const sending = outside(() =>
      adapter.send(inbound, {
        connectionId,
        ...(providerSessionId === undefined ? {} : { providerSessionId }),
        ...(program === null ? {} : { program }),
        ...(kept === null ? {} : { keepModel: kept.model }),
      }),
    );
    // 기다리기 시작하기 전에 거절돼도 「처리 안 된 거절」 로 세지 않게 — 거절은 dispatch 가 받는다
    sending.catch(() => {});
    return {
      sending,
      session,
      builtAt,
      reactions,
      reactionsSince,
      threadUpdates,
      threadUpdatesSince,
      messageChanges,
      editsSince,
    };
  }

  /** 어댑터가 받은(또는 버린) 뒤 — 커서를 올리고, 맡은 연결을 적고, 시작을 기다리는 상한을 건다 */
  async function settleSent(runId: string, sent: SentRun, result: SendResult): Promise<void> {
    const {
      session,
      builtAt,
      reactions,
      reactionsSince,
      threadUpdates,
      threadUpdatesSince,
      messageChanges,
      editsSince,
    } = sent;
    // 종료 중(stop 뒤 어댑터 close 가 대기를 끊었거나 ack 가 늦게 왔다) — 닫히는 DB 에 쓰지 않는다.
    // 이 런은 다음 부팅의 recoverOnBoot 가 SERVER_RESTART 로 닫는다(스펙 2장).
    if (stopped) return;

    const current = await store.getRun(db, runId);
    // 이미 끝난 실행에도 남긴다 — 러너가 곧바로 거절한 실행도 무엇으로 돌리려 했는지 안다
    if (current && result.execution !== undefined) await store.updateRun(db, runId, result.execution);
    if (!current || TERMINAL_STATUSES.has(current.status)) return; // 기다리는 사이 abort·Gateway 오류로 끝났다
    if (result.admission === "drop") {
      const reason = result.reason ?? "unknown";
      // 명령 런은 Gateway 가 런 없이 처리했거나(handled) 조용히 무시한 것(C12·C13)이라 실패가 아니다 — 끝(finalizing)으로 두고, 그
      // 사이 답 글이 오지 않으면 finalizeFromSnapshot 이 「`/이름` 완료」 한 줄로 닫는다
      if (current.triggerKind === "command") {
        logger.info({ runId, reason }, "command run dropped by provider — closing as done");
        await applySignal(runId, { kind: "gateway_final" });
        return;
      }
      await applySignal(runId, { kind: "gateway_error", code: `DROPPED:${reason}`, message: reason });
      return;
    }
    // 받아들여진 경로에서만 리액션 커서를 올린다 — send 실패·drop·ack 전 중지면 그대로 두어 다음 런에 다시 실린다. 올리는 곳은 실은
    // 것 가운데 가장 늦은 시각이라 ack 를 기다리는 사이 달린 것도 다음 런에 남는다. null 이던 커서(싣지 않았다)는 지금으로 채운다 —
    // 옛 리액션을 한꺼번에 싣지 않게(리액션 스펙 「`agent_sessions.reactions_seen_at`」 절)
    const reactionCursor = reactions.latestAt ?? (reactionsSince === null ? now() : undefined);
    if (reactionCursor !== undefined) await advanceReactionCursor(db, session.id, reactionCursor);
    // 스레드 답글 커서도 같은 자리·같은 규칙 — 고려한 답글(밀린 스레드 것까지)의 가장 늦은 시각, null 이던 커서는 지금으로
    if (threadUpdates !== undefined && threadUpdatesSince !== undefined) {
      const threadCursor = threadUpdates.latestAt ?? (threadUpdatesSince.since === null ? now() : undefined);
      if (threadCursor !== undefined) await advanceThreadRepliesCursor(db, session.id, threadCursor);
    }
    // 고침·지움 커서도 같은 자리. 고른 런은 이번 런을 만든 시각(builtAt)으로 — 그 전의 변경은 전부 실렸거나(밀린 것은 omitted 로 셌다)
    // 최근 대화에 새 본문으로 갔다. 실은 것의 가장 늦은 시각으로만 올리면 전달 커서 뒤에 쓰고 고친 글(이번 런이 새 본문으로 받았다)이
    // 다음 런에 다시 실린다. build 뒤 ack 전의 변경은 커서 뒤라 다음 런에 남는다. 고르지 않은 런(옛 플러그인)은 빈 커서만 채운다
    const editsCursor =
      messageChanges !== undefined
        ? new Date(Math.max(builtAt.getTime(), messageChanges.latestAt?.getTime() ?? 0))
        : editsSince === null
          ? builtAt
          : undefined;
    if (editsCursor !== undefined) await advanceMessageChangesCursor(db, session.id, editsCursor);
    // 실제로 맡은 연결(판정 PG4) — 묶임 없는 러너 에이전트는 여기서 처음 정해진다. 제공자 런 id 는 연결 안에서만 유일하므로 한 번에 쓴다.
    // 보낸 연결(저장값 ?? 에이전트의 지금 연결)이 아니라 저장값과 견준다 — 기다리는 사이 에이전트가 묶이면 둘이 같아도 저장값은 비어 있다
    const patch: store.RunRowPatch = {};
    if (
      result.connectionId !== undefined &&
      result.connectionId !== (await store.getRunConnectionId(db, runId))
    )
      patch.connectionId = result.connectionId;
    if (result.providerRunId !== undefined && current.providerRunId === undefined)
      patch.providerRunId = result.providerRunId;
    if (Object.keys(patch).length > 0) await store.updateRun(db, runId, patch);
    if (current.status === "queued") {
      if (result.queued === true) {
        // 제공자 쪽 대기열(러너 동시 상한)에 섰다 — 앞 런이 몇 분 도는 것이 흔하니 queuedMs 로 닫지 않고 런 상한으로 잰다.
        // 러너가 끊기거나 토큰이 폐기되면 어댑터가 ADAPTER_UNAVAILABLE 로 닫는다(최종 리뷰 I1)
        timers.clear(runId, "queued");
        await armRunTimer(runId);
      } else {
        timers.set(runId, "queued", timeouts.queuedMs, (due) => {
          void outside(() => timeOut(runId, { kind: "queue_timeout" }, due));
        });
      }
    }
  }

  /** 보내지 못했거나 보낸 뒤 처리가 던졌다 — 아직 열려 있으면 사유를 적어 닫는다 */
  async function closeUnsent(runId: string, err: unknown): Promise<void> {
    if (stopped) {
      logger.debug({ err, runId }, "run dispatch settled after stop");
      return;
    }
    const ended = await store.getRun(db, runId);
    if (ended && TERMINAL_STATUSES.has(ended.status)) {
      // 기다리는 사이 상한·abort 로 이미 닫혔다 — 상태는 건드리지 않는다. 어댑터 거부(forgetRun 된 전송 등)는 예상한 것이라 debug,
      // 그 밖의 예외는 버그일 수 있어 error 로 남긴다(sc-t14 리뷰 이월 B)
      if (isAdapterError(err)) {
        logger.debug({ err, runId, status: ended.status }, "run dispatch settled after run ended");
      } else {
        logger.error({ err, runId, status: ended.status }, "run dispatch failed after run ended");
      }
      return;
    }
    // 어댑터는 runId 를 전송 전에 등록하므로 gateway_started 뒤에 거부될 수 있다 — 상태와 무관하게 닫는다
    const error = dispatchError(err);
    if (error.code === "INTERNAL") logger.error({ err, runId }, "run dispatch failed");
    else logger.warn({ err, runId, code: error.code }, "run dispatch failed");
    try {
      await applySignal(runId, { kind: "gateway_error", ...error });
    } catch (inner) {
      logger.error({ err: inner, runId }, "closing undispatched run failed");
    }
  }

  /**
   * 그 에이전트를 맡은 쪽이 스레드를 모른다. OpenClaw 는 붙은 플러그인이 없으면 모른다고 단정하지 않는다 — 어댑터가 플러그인을 기다렸다
   * 보내고, 못 붙으면 ADAPTER_UNAVAILABLE 로 닫힌다(브리지가 잠깐 끊긴 사이의 스레드 멘션에 재설치 안내를 남기지 않게). Gateway 가
   * 빈 에이전트(연결 null)도 같다 — send 가 ADAPTER_UNAVAILABLE 로 닫는다(재설치 안내가 아니라 「옮기세요」가 맞다). 플러그인은 그 런의
   * Gateway 것을 본다 — 계약의 단수 setupDetail 은 첫 Gateway 것이라 Gateway 가 둘이면 다른 Gateway 의 플러그인을 보게 된다
   */
  async function lacksThreads(
    adapter: AgentAdapter,
    agentId: string,
    connectionId: string | null,
  ): Promise<boolean> {
    if (pluginUnknown(adapter, connectionId)) return false;
    // 에이전트 행이 없으면 여기서 막지 않는다 — ensureSession 이 그 런을 닫는다
    const providerAgentId = (await getAgent(db, agentId))?.providerAgentId;
    return providerAgentId !== undefined && !adapter.supports(providerAgentId, connectionId, "threads");
  }

  /** 그 에이전트를 맡은 쪽이 스레드 소식을 그리는가 — 모르면(플러그인이 안 붙음·에이전트 행 없음) 싣지 않는다 */
  async function supportsThreadUpdates(
    adapter: AgentAdapter,
    agentId: string,
    connectionId: string | null,
  ): Promise<boolean> {
    return supportsCapability(adapter, agentId, connectionId, "threadUpdates");
  }

  /** 그 에이전트를 맡은 쪽이 그 능력을 아는가 — 모르면(플러그인이 안 붙음·에이전트 행 없음) false */
  async function supportsCapability(
    adapter: AgentAdapter,
    agentId: string,
    connectionId: string | null,
    capability: "threadUpdates" | "messageChanges" | "boardSelfAdd",
  ): Promise<boolean> {
    const providerAgentId = (await getAgent(db, agentId))?.providerAgentId;
    return providerAgentId !== undefined && adapter.supports(providerAgentId, connectionId, capability);
  }

  /** OpenClaw 연결에 지금 붙은 플러그인이 없어(또는 연결이 없어) 그 능력을 단정할 수 없다 — 러너는 어댑터 supports 가 가른다 */
  function pluginUnknown(adapter: AgentAdapter, connectionId: string | null): boolean {
    const detail = adapter.setupDetail();
    if (detail.provider !== "openclaw") return false;
    if (connectionId === null) return true;
    const plugin = hasGateways(adapter)
      ? (adapter.gatewaySetupDetails().find((g) => g.id === connectionId)?.bridge.plugin ?? null)
      : detail.bridge.plugin;
    return plugin === null;
  }

  /**
   * 명령 런의 명령 — 맡을 때 받은 것(pending), 없으면(다시 띄운 서버가 이어 받은 런) 트리거 글을 다시 푼다. 풀리지 않으면 undefined —
   * 평범한 글로 보내지 않게 부르는 쪽이 본다
   */
  async function commandOf(run: Run): Promise<DeliverCommand | undefined> {
    const held = pending.get(run.id)?.command;
    if (held !== undefined) return held;
    const channel = await getChannel(db, run.channelId);
    const trigger =
      run.triggerMessageId === undefined ? undefined : await getMessage(db, run.triggerMessageId);
    const parsed = channel && trigger ? commandOfMessage(channel, trigger) : null;
    return parsed?.agentId === run.agentId ? parsed.command : undefined;
  }

  // ── 정본 ────────────────────────────────────────────────────

  /**
   * 스펙 3.5 — threadId 는 세션 키의 스레드 접미사와, 런이 있으면 런의 스레드와도 같아야 한다. 스레드 발언이 채널에(또는 반대로)
   * 저장되지 않게 다르면 거절한다. 맞으면 저장할 스레드(없으면 undefined)를 돌려준다.
   */
  function canonicalThread(msg: Sender, run: Run | undefined): string | undefined {
    const thread = msg.threadId?.toLowerCase();
    // 추가 응답 런은 원래 런의 세션 키로 돌면서 그 응답 스레드에 쓴다(스펙 5.5) — 그 런의 스레드로 온 글만 키의 스레드 대조를 건너뛴다
    if (run?.triggerKind === "background" && thread !== undefined && thread === run.threadRootId)
      return thread;
    const keyThread = parseDodokSessionKey(msg.sessionKey)?.threadRootId;
    if (thread !== keyThread || (run !== undefined && run.threadRootId !== thread)) {
      logger.warn(
        {
          outboundId: msg.outboundId,
          conversationId: msg.conversationId,
          sessionKey: msg.sessionKey,
          threadId: msg.threadId,
          ...(run ? { runId: run.id, runThreadRootId: run.threadRootId } : {}),
        },
        "canonical thread mismatch — rejected",
      );
      throw apiError("VALIDATION", "threadId does not match the session key or the run thread");
    }
    return thread;
  }

  /** 그 연결의 에이전트 가운데 msg.agentId — 두 Gateway 의 main 은 연결로 가른다 */
  async function agentIdFor(
    msg: Sender,
    provider: AdapterProvider,
    connectionId: string,
  ): Promise<string | undefined> {
    return (
      await one(
        db
          .select({ id: agents.id })
          .from(agents)
          .innerJoin(channels, eq(channels.workspaceId, agents.workspaceId))
          .innerJoin(conversations, eq(conversations.channelId, channels.id))
          .where(
            and(
              eq(conversations.id, msg.conversationId),
              eq(agents.provider, provider),
              agentOnConnection(provider, connectionId),
              providerAgentIdIs(msg.agentId),
            ),
          ),
      )
    )?.id;
  }

  /**
   * 런 없는 정본이 서버가 그 에이전트에게 만든 세션의 키로 왔나 — 세션 행은 인바운드를 보낼 때 생기므로 자기 세션의 늦은 글·스레드
   * 하위 세션의 글은 행이 있다. 세션 키를 정본 쪽이 고르는 한 대상 대화에 맞춘 키는 assertCanonicalConversation 을 지나므로, 이 검사가
   * 없으면 세션 키 없는 툴 호출(플러그인이 `to` 로 키를 만든다)로 그 Gateway 의 에이전트가 멤버가 아닌 채널·보관 채널·닫힌 세션에
   * 글을 남긴다. 다른 에이전트의 세션 키도 받지 않는다. 키는 대소문자를 접어 견준다(코어가 키를 소문자로 접는다 — 옛 대문자 행)
   */
  async function isOwnSession(msg: Sender, agentId: string): Promise<boolean> {
    return (
      (await one(
        db
          .select({ id: agentSessions.id })
          .from(agentSessions)
          .where(
            and(
              sql`lower(${agentSessions.sessionKey}) = ${msg.sessionKey.toLowerCase()}`,
              eq(agentSessions.agentId, agentId),
            ),
          ),
      )) !== undefined
    );
  }

  /**
   * 계약 스펙 5.1: runId → 연결·sessionKey 의 미종료 런 → replyToInboundId 가 트리거한 런. 다른 대화의 런은 쓰지 않는다.
   * runId 가 다른 연결의 런을 가리키면 쓰지 않는다(fromRunConnection 과 같은 까닭). 정본의 에이전트가 그 런의 에이전트가 아니어도
   * 쓰지 않는다 — 같은 Gateway 의 다른 에이전트가 열린 런의 세션 키(남의 DM 키 등)를 대면 그 런 에이전트의 글로 저장됐다. 그런 정본은
   * 런 없는 정본 갈래로 내려가 세션 행 규칙(isOwnSession)에 막힌다. runId·세션 키 갈래는 그 런의 에이전트 행으로 본다 — 지금의 묶임
   * (agentIdFor)으로 보면 다른 러너로 옮긴 러너 에이전트의 런이 옛 러너에서 끝까지 가지 못한다(runners/projects.ts moveProject). 연결은 ours·
   * findOpenRunBySession 이 가른다
   */
  async function correlate(
    msg: Sender,
    provider: AdapterProvider,
    connectionId: string,
  ): Promise<Run | undefined> {
    const runAgentIsSender = async (run: Run) => {
      const agent = await getAgent(db, run.agentId);
      return (
        agent?.provider === provider && agent.providerAgentId.toLowerCase() === msg.agentId.toLowerCase()
      );
    };
    const usable = async (run: Run | undefined) =>
      run?.conversationId === msg.conversationId && (await runAgentIsSender(run)) ? run : undefined;
    const ours = async (run: Run | undefined) => {
      const owner = run === undefined ? null : await store.getRunConnectionId(db, run.id);
      return owner === null || owner === connectionId ? run : undefined;
    };
    const byRunId =
      msg.runId === undefined ? undefined : await ours(await usable(await store.getRun(db, msg.runId)));
    if (byRunId) return byRunId;
    const bySession = await usable(await store.findOpenRunBySession(db, connectionId, msg.sessionKey));
    if (bySession) return bySession;
    if (msg.replyToInboundId === undefined) return undefined;
    const agentId = await agentIdFor(msg, provider, connectionId);
    if (agentId === undefined) return undefined;
    return usable(await store.findRunByTriggerMessage(db, msg.replyToInboundId, agentId));
  }

  /** uploadedBy 는 정본을 낸 연결 — 그 Gateway·러너 토큰이 올린 첨부만 묶인다 */
  async function storeAgentMessage(
    msg: OutboundMessage,
    uploadedBy: UploadedBy,
    agentId: string,
    runId: string | undefined,
    threadRootId: string | undefined,
    surface: NewSurface | undefined,
    silent = false,
    conversationId: string | PickConversation = msg.conversationId,
  ): Promise<Message> {
    return createAgentMessage(
      db,
      bus,
      {
        conversationId,
        threadRootId,
        agentId,
        runId,
        externalId: msg.outboundId,
        bodyMd: msg.text, // 평문 @handle — createAgentMessage 가 토큰화한다
        components: msg.components,
        surface,
        attachmentIds: msg.attachmentIds,
        uploadedBy,
        replyTo: msg.replyToInboundId,
        proactive: "gatewayId" in uploadedBy && msg.unprompted === "proactive",
      },
      {
        onDroppedAttachments: (ids) =>
          logger.warn({ outboundId: msg.outboundId, dropped: ids }, "outbound attachments dropped"),
        silent,
      },
    );
  }

  /**
   * 어댑터가 연결을 닫으며 끝낸 런(Gateway 끄기·삭제·주소/토큰 변경 — RunSignal connectionClosed)에 늦게 온 정본인가. 어댑터의 멈춤
   * 요청은 최선 노력이라(링크가 끊겼거나 abort 가 실패·무응답이거나 abort 뒤에 디스패치됐으면) Gateway 안 런은 끝까지 돌 수 있다.
   * 표지는 런 행(error JSON)에 있어 서버를 다시 띄운 뒤에도 가른다
   */
  function lateAfterConnectionClosed(run: Run): boolean {
    return run.status === "error" && run.error?.connectionClosed === true;
  }

  /**
   * 답이 이미 왔으니 그 런의 「다시 실행」 카드를 쓴 것으로 닫는다 — 눌러서 같은 일을 두 번 돌리지 않게. 사람이 누른 것과 같은
   * 1회용 소비 길(consumeCard)이고, 카드는 채널에서 「이미 사용됨」으로 바뀐다
   */
  async function closeRetryCards(run: Run): Promise<void> {
    try {
      const updated = await db.tx(async (tx) =>
        mapAsync(
          (await runErrorMessages(tx, run.channelId, run.id)).filter(
            (card) => card.componentState?.consumed.includes(RETRY_RUN_ITEM) === false,
          ),
          async (card) => consumeCard(tx, card),
        ),
      );
      for (const message of updated) await bus.emit("message.updated", { message });
    } catch (err) {
      logger.error({ err, runId: run.id }, "closing retry card after late canonical failed");
    }
  }

  async function routeAgentMessage(message: Message, run: Run): Promise<void> {
    try {
      await deps.onAgentMessage(message, run);
    } catch (err) {
      logger.error({ err, runId: run.id, messageId: message.id }, "agent message routing failed");
    }
  }

  /**
   * Gateway 경로(gateway_final 을 본 런)는 어댑터가 스스로 지연 해제한다 — 여기는 정본만 온 퇴화 경로 전용이다.
   * 타이머는 unref, stop() 이 지운다.
   */
  function forgetLater(runId: string): void {
    if (stopped) return;
    const timer = setTimeout(() => {
      forgetTimers.delete(timer);
      void inSection(async () => {
        const run = await store.getRun(db, runId);
        if (run) (await adapterOfRun(run))?.forgetRun?.(runId);
      });
    }, FORGET_AFTER_FINAL_TIMEOUT_MS);
    timer.unref?.();
    forgetTimers.add(timer);
  }

  /**
   * Ruling 2 — 스냅샷에 단독 줄 MEDIA: 가 있으면 플러그인이 그 미디어를 올린 **뒤에** 정본을 보낸다. 10초 상한이 먼저 끝나면
   * 스냅샷이 저장되고 늦은 정본이 두 번째 메시지가 된다 — 그때만 줄당 finalizingMediaLineMs 만큼(finalizingMaxMs 까지) 늘린다.
   * 스냅샷은 gateway_final 에서만 들어온다(델타는 쌓지 않는다) — 그래서 다시 거는 자리는 여기 하나다.
   */
  function extendFinalizingForMedia(runId: string, snapshot: string): void {
    if (stopped) return;
    const { dropped } = stripMediaLines(snapshot);
    if (dropped === 0) return;
    const ms = Math.min(
      timeouts.finalizingMs + dropped * timeouts.finalizingMediaLineMs,
      Math.max(timeouts.finalizingMaxMs, timeouts.finalizingMs),
    );
    timers.set(runId, "finalizing", ms, () => {
      void outside(() => api.signal(runId, { kind: "final_timeout" }));
    });
  }

  /** finalizing 상한 — 정본이 없으면 WS 스냅샷(비어 있지 않을 때)을 에이전트 메시지로 저장하고 done(gateway). */
  async function finalizeFromSnapshot(runId: string): Promise<void> {
    const run = await store.getRun(db, runId);
    if (run?.status === "finalizing") logClosedByTimeout(run, "final_timeout");
    let message: Message | undefined;
    // 단독 줄 MEDIA: 는 호스트 경로다 — 채널에 저장하지 않는다(스펙 4.6). 바이트가 호스트에만 있어 이 경로의 미디어는 붙지 않는다
    const { text, dropped } = stripMediaLines(snapshots.get(runId) ?? "");
    if (dropped > 0)
      logger.warn({ runId, mediaLinesDropped: dropped }, "gateway snapshot media lines dropped");
    // 답 글 없이 끝난 명령 런(C13) — Claude `/compact` 처럼 결과 글이 비거나 Gateway 가 런 없이 처리했다. 그 에이전트 이름으로 한 줄
    const commandName =
      run?.status === "finalizing" && run.triggerKind === "command"
        ? (await commandOf(run))?.name
        : undefined;
    const body = text.trim() === "" && commandName !== undefined ? commandDoneText(commandName) : text;
    // 라우팅을 기다리는 사이 정본이 이미 저장됐으면 스냅샷으로 겹쳐 쓰지 않는다
    if (
      run?.status === "finalizing" &&
      body.trim() !== "" &&
      (await store.listRunMessageIds(db, runId)).length === 0
    ) {
      try {
        message = await createAgentMessage(db, bus, {
          conversationId: run.conversationId,
          threadRootId: run.threadRootId,
          agentId: run.agentId,
          runId,
          externalId: `gateway-final:${runId}`,
          bodyMd: body,
          replyTo: run.triggerMessageId,
        });
      } catch (err) {
        logger.error({ err, runId }, "gateway snapshot message failed");
      }
    }
    const updated = await applySignal(runId, { kind: "final_timeout" });
    // 무시된 신호도 applySignal 은 그 런을 돌려준다 — 이 신호로 finalizing 을 닫았을 때만 건다
    if (run?.status === "finalizing" && updated?.status === "done" && updated.finalSource === "plugin") {
      forgetLater(runId);
    }
    if (message && updated) await routeAgentMessage(message, updated);
  }

  // ── 공개 API ───────────────────────────────────────────────

  const api: Orchestrator = {
    async enqueueRun(plan, trigger) {
      return db.section(async () => {
        const ts = now();
        const agent = await getAgent(db, plan.agentId);
        // 규칙 밖 id 는 세션 키를 못 만들고, 어댑터가 없는 provider 는 보낼 곳이 없다 — 조용히 던지지 않고 런을 남겨 사유 있는 run_error 로 닫는다.
        // 행이 없으면 아래 adapterForAgent 가 NOT_FOUND 를 던진다(런을 남기지 않는다)
        const refusal = agent === undefined ? undefined : refusalFor(agent);
        const sessionKey =
          refusal === undefined
            ? (
                await ensureSession(db, await adapterForAgent(plan.agentId), {
                  conversationId: plan.conversationId,
                  agentId: plan.agentId,
                  threadRootId: plan.threadRootId,
                })
              ).session.sessionKey
            : "";
        const connectionId = await agentConnectionId(db, plan.agentId);
        const queueKey = queueKeyOf(connectionId, sessionKey);
        const queue = refusal === undefined ? (sessionQueues.get(queueKey) ?? []) : [];
        const { run, event } = await db.tx(async (tx) => {
          const run = await store.insertRun(tx, {
            channelId: plan.channelId,
            conversationId: plan.conversationId,
            agentId: plan.agentId,
            triggerKind: plan.triggerKind,
            triggerMessageId: trigger.message?.id ?? trigger.gather?.messageId,
            triggerInteractionId: trigger.interactionId,
            rootMessageId: plan.rootMessageId,
            relayDepth: plan.relayDepth,
            relayHash: plan.relayHash,
            parentRunId: plan.parentRunId,
            sessionKey,
            threadRootId: plan.threadRootId,
            connectionId,
            requestedBy: await requesterOf(tx, trigger),
            createdAt: ts,
          });
          const event = await store.appendRunEvent(
            tx,
            run.id,
            { type: "RUN_QUEUED", runId: run.id, position: queue.length },
            ts,
          );
          return { run, event };
        });
        // 스레드 글이 이 런으로 서로 다른 에이전트 둘째를 불렀으면 그 글을 채널 타임라인에도 올린다(부른 글 기준 설계 덧붙임). 실패해도 런은 간다
        if (run.threadRootId !== undefined && run.triggerMessageId !== undefined) {
          try {
            await markMultiCallInChannel(db, bus, run.triggerMessageId);
          } catch (err) {
            logger.error({ err, runId: run.id }, "multi-call also_in_channel failed");
          }
        }
        if (refusal !== undefined) {
          await emitEvents(run.channelId, [event]);
          await bus.emit("run.state", { run: store.toRunState(run) });
          logger.warn({ runId: run.id, agentId: plan.agentId, code: refusal.code }, refusal.log);
          return (
            (await applySignal(run.id, {
              kind: "gateway_error",
              code: refusal.code,
              message: refusal.message,
            })) ?? run
          );
        }
        pending.set(run.id, {
          queueKey,
          connectionId,
          order: ++order,
          trigger,
          ...(plan.command === undefined ? {} : { command: plan.command }),
        });
        queue.push(run.id);
        sessionQueues.set(queueKey, queue);
        try {
          await emitEvents(run.channelId, [event]);
          await bus.emit("run.state", { run: store.toRunState(run) });
        } finally {
          await pump();
        }
        return run;
      });
    },

    async adoptRun(plan, trigger) {
      return db.section(async () => {
        const ts = now();
        const target = {
          id: trigger.backgroundOriginRunId,
          agentId: plan.agentId,
          channelId: plan.channelId,
          conversationId: plan.conversationId,
        };
        // 원래 런의 시킨 사람으로 dmClosedTarget 이 그룹 DM 관문을 본다 — 새 런은 아직 없다
        if ((await archivedTarget(target)) || (await dmClosedTarget(target)))
          throw apiError("FORBIDDEN", "the follow-up target is archived, closed or read-only");
        const queueKey = queueKeyOf(trigger.connectionId, trigger.sessionKey);
        const run = await db.tx(async (tx) => {
          const inserted = await store.insertRun(tx, {
            channelId: plan.channelId,
            conversationId: plan.conversationId,
            agentId: plan.agentId,
            triggerKind: "background",
            triggerMessageId: trigger.message?.id,
            rootMessageId: plan.rootMessageId,
            relayDepth: plan.relayDepth,
            sessionKey: trigger.sessionKey,
            threadRootId: trigger.threadRootId,
            connectionId: trigger.connectionId,
            backgroundOriginRunId: trigger.backgroundOriginRunId,
            requestedBy: await requesterOf(tx, trigger),
            createdAt: ts,
          });
          // 러너 어댑터의 제공자 런 id 는 우리 런 id 다 — abort 가 어댑터로 간다(inflight 이기도 하다)
          return store.updateRun(tx, inserted.id, { providerRunId: inserted.id });
        });
        pending.set(run.id, { queueKey, connectionId: trigger.connectionId, order: ++order, trigger });
        // 이미 보낸(어댑터에 간) 런 뒤, 아직 보내지 않은 런 앞 — 러너도 한 번에 한 턴이라 그 순서로 돈다
        const queue = sessionQueues.get(queueKey) ?? [];
        const at = queue.findIndex((id) => !inflight.has(id));
        queue.splice(at === -1 ? queue.length : at, 0, run.id);
        sessionQueues.set(queueKey, queue);
        inflight.add(run.id);
        // queued → streaming 한 번에 — RUN_STARTED·startedAt·run 타이머(runMs 는 이 턴에만 — 스펙 5.5)
        return (await applySignal(run.id, { kind: "gateway_started" })) ?? run;
      });
    },

    async signal(runId, s, ctx) {
      return db.section(async () => {
        try {
          if (s.kind === "final_timeout") {
            await finalizeFromSnapshot(runId);
            return;
          }
          const before = s.kind === "gateway_final" ? (await store.getRun(db, runId))?.status : undefined;
          const updated = await applySignal(runId, s);
          // 스냅샷은 실제로 finalizing 에 있을 때만 보관한다 — 종료된 런에 늦게 온 final 이 맵에 남지 않게(sc-t8 리뷰 R1).
          // finalizing 타이머는 다음 틱 이후에 울리므로 전이 뒤에 넣어도 늦지 않다.
          if (s.kind === "gateway_final" && ctx?.message !== undefined && updated?.status === "finalizing") {
            snapshots.set(runId, ctx.message);
            // 이 final 로 finalizing 에 들어왔을 때만(중복 final 이 상한을 밀지 않게) 방금 rearmTimers 가 건 상한을 늘린다
            if (before !== "finalizing") extendFinalizingForMedia(runId, ctx.message);
          }
        } catch (err) {
          await failRun(runId, err);
        }
      });
    },

    async applyRunEvent(runId, event) {
      return db.section(async () => {
        try {
          const run = await store.getRun(db, runId);
          if (!run) {
            logger.warn({ runId, type: event.type }, "run event for unknown run");
            return;
          }
          if (event.type === "CUSTOM" && USAGE_EVENTS.has(event.name)) {
            await recordUsage(run, event.value); // 종료 뒤에 와도 반영한다(usage 는 final 과 순서가 없다)
            return;
          }
          const attributed = subagentRunIdOf(event) !== undefined;
          if (TERMINAL_STATUSES.has(run.status)) {
            // 서버가 먼저 닫은 런(중지·상한)은 러너가 final 을 보낼 때까지 run.event 로 온다 — 서브에이전트의 끝을 여기서 버리면
            // 화면에 도는 중으로 남는다
            if (attributed || isSubagentLifecycle(event)) {
              await api.appendLateSubagentEvents(run, [{ ...event, runId }]);
              return;
            }
            logger.debug({ runId, type: event.type, status: run.status }, "run event after end dropped");
            return;
          }
          const body = { ...event, runId };
          // MEDIA: 줄 필터·버퍼·추론 상한은 본 답의 것이다. 서브에이전트의 글·생각은 블록으로 와 모을 것도 없다
          if (attributed) {
            await writeEvents(run.channelId, runId, [body]);
            return;
          }
          if (body.type === "TEXT_MESSAGE_CONTENT") {
            await filterText(run, body);
            return;
          }
          if (body.type === "TOOL_CALL_ARGS") {
            await coalesce(run, body);
            return;
          }
          if (body.type === "REASONING_MESSAGE_CONTENT") {
            await coalesceReasoning(run, body);
            return;
          }
          if (body.type === "TEXT_MESSAGE_END") await drainTextFilter(runId);
          if (body.type === "TEXT_MESSAGE_REPLACE") {
            // 본문 통째 교체 — 새 필터로 걷고, 끝의 붙잡은 조각은 이어지는 델타와 함께 판정한다
            await drainTextFilter(runId, false);
            const text = feedMediaLineFilter((await textFilterFor(run, body.messageId)).state, body.text);
            await flushBuffer(runId);
            await writeEvents(run.channelId, runId, [{ ...body, text }]);
            return;
          }
          await flushBuffer(runId); // 순서 보존
          await writeEvents(run.channelId, runId, [body]);
        } catch (err) {
          logger.error({ err, runId, type: event.type }, "run event failed");
        }
      });
    },

    async appendLateSubagentEvents(run, bodies) {
      const accepted = await acceptLateSubagentEvents(run.id, bodies);
      if (accepted.length < bodies.length)
        logger.warn(
          { runId: run.id, dropped: bodies.length - accepted.length },
          "late subagent events dropped",
        );
      if (accepted.length === 0) return;
      const events = await storeEvents(run.id, accepted);
      await emitEvents(run.channelId, await store.withoutDeletedBody(db, run.id, events));
    },

    async abort(runId) {
      const target = await db.section(async () => {
        const run = await store.getRun(db, runId);
        if (!run) throw apiError("NOT_FOUND", "run not found");
        if (TERMINAL_STATUSES.has(run.status)) return undefined;
        const adapter = await adapterOfRun(run);
        const connectionId = await connectionOfRun(run);
        const aborting =
          inflight.has(runId) || run.providerRunId !== undefined
            ? outside(() => adapter?.abort(runId, run.sessionKey, connectionId))
            : undefined;
        aborting?.catch(() => {}); // 거절은 아래에서 받는다
        return { adapter, aborting };
      });
      if (target === undefined) return;
      try {
        await released(() => target.aborting);
      } catch (err) {
        logger.warn({ err, runId }, "adapter abort failed");
      }
      await db.section(async () => {
        // ack 전(플러그인 대기·재시도 중)이면 어댑터가 쥔 전송을 버린다 — 플러그인이 늦게 붙어도 중단한 런을 보내지 않게(sc-t14 리뷰 이월 A)
        if (awaitingAck.has(runId)) target.adapter?.forgetRun?.(runId);
        await api.signal(runId, { kind: "abort_requested" });
      });
    },

    async onCanonical(msg, provider, connectionId) {
      // 변환은 구역 밖에서 — 그동안 조직의 다른 일이 멈추지 않게
      const surface = msg.surface && newSurface(msg.surface);
      const shown = surface ? { surfaceId: surface.card.surfaceId } : {};
      return db.section(async () => {
        const existing = await one(
          db.select({ id: messages.id }).from(messages).where(eq(messages.externalId, msg.outboundId)),
        );
        if (existing) {
          const surfaceId = msg.surface && (await surfaceIdOf(db, existing.id));
          return { messageId: existing.id, ...(surfaceId ? { surfaceId } : {}) };
        }
        try {
          assertCanonicalConversation(msg);
        } catch (err) {
          logger.warn(
            {
              outboundId: msg.outboundId,
              conversationId: msg.conversationId,
              sessionKey: msg.sessionKey,
              runId: msg.runId,
            },
            "canonical message outside its session conversation — refused",
          );
          throw err;
        }

        // 실행의 답이 아닌 글을 세션 키로 짝지으면 그때 도는 실행이 그 글로 끝난다
        const unprompted = provider === "openclaw" ? msg.unprompted : undefined;
        const run = unprompted ? undefined : await correlate(msg, provider, connectionId);
        const threadRootId = canonicalThread(msg, run);
        const uploadedBy: UploadedBy =
          provider === "openclaw" ? { gatewayId: connectionId } : { runnerTokenId: connectionId };
        if (unprompted === "proactive") {
          const sender = { providerAgentId: msg.agentId, connectionId };
          const { outboundId, conversationId } = msg;
          try {
            const target = await proactiveTarget(db, {
              ...sender,
              conversationId,
              channelPost: msg.channelPost,
              text: msg.text,
              now: now(),
              onPickIgnored: () =>
                logger.warn({ ...sender, outboundId }, "proactive session choice unusable — default used"),
            });
            const message = await storeAgentMessage(
              msg,
              uploadedBy,
              target.agentId,
              undefined,
              threadRootId,
              surface,
              false,
              target.conversationId,
            );
            logger.info(
              { ...sender, outboundId, conversationId: message.conversationId, messageId: message.id },
              "proactive message",
            );
            return { messageId: message.id, ...shown };
          } catch (err) {
            logger.warn({ ...sender, outboundId, conversationId, err }, "proactive message refused");
            throw err;
          }
        }
        if (!run) {
          const agentId = await agentIdFor(msg, provider, connectionId);
          const where = {
            outboundId: msg.outboundId,
            conversationId: msg.conversationId,
            sessionKey: msg.sessionKey,
          };
          // agentIdFor 가 그 대화의 채널로 찾았다 — 대화가 없으면 여기서 undefined 다
          const channelId = (
            await one(
              db
                .select({ channelId: conversations.channelId })
                .from(conversations)
                .where(eq(conversations.id, msg.conversationId)),
            )
          )?.channelId;
          if (agentId === undefined || channelId === undefined) {
            logger.warn({ ...where, providerAgentId: msg.agentId }, "canonical message from unknown agent");
            throw apiError("NOT_FOUND", "agent not found");
          }
          if (!(await isOwnSession(msg, agentId))) {
            logger.warn(
              { ...where, providerAgentId: msg.agentId, agentId },
              "canonical message without run outside the agent's sessions — refused",
            );
            throw new AdapterError("FORBIDDEN", CONVERSATION_ONLY_REASON);
          }
          // 런 없는 정본은 라우팅하지 않지만 푸시는 간다 — 보관한 에이전트·보관한 채널·닫힌 세션이면 그것도 하지 않는다(런 있는
          // 정본의 archivedTarget 과 같은 셋). 여기 오는 것은 그 에이전트 세션 대화의 글뿐이다(assertCanonicalConversation·isOwnSession)
          // — 다른 세션·다른 대화로 쓰는 새 글은 위에서 이미 거절했다
          const silent = await archivedTarget({ agentId, channelId, conversationId: msg.conversationId });
          const message = await storeAgentMessage(
            msg,
            uploadedBy,
            agentId,
            undefined,
            threadRootId,
            surface,
            silent,
          );
          logger.warn({ ...where, runId: msg.runId, messageId: message.id }, "canonical message without run");
          return { messageId: message.id, ...shown };
        }

        if (lateAfterConnectionClosed(run)) {
          // 그 런의 답으로 채널에 남긴다. 릴레이·푸시는 하지 않는다 — 사람이 닫힌 런으로 보고 이미 다음 일을 했을 수 있다
          const message = await storeAgentMessage(
            msg,
            uploadedBy,
            run.agentId,
            run.id,
            threadRootId,
            surface,
            true,
          );
          await closeRetryCards(run);
          logger.info(
            { runId: run.id, messageId: message.id, outboundId: msg.outboundId, connectionId },
            "late canonical after connection closed — stored without relay",
          );
          return { messageId: message.id, ...shown };
        }
        if (await archivedTarget(run)) {
          // 보관한 에이전트·보관한 채널·닫힌 세션의 답 — 채널에는 남기되(웹은 「삭제됨」·「보관됨」으로 그린다) 릴레이·푸시는 하지 않는다.
          // 보관·닫기 뒤 그 에이전트가 다른 에이전트를 깨우거나 사람을 부르지 않게
          const message = await storeAgentMessage(
            msg,
            uploadedBy,
            run.agentId,
            run.id,
            threadRootId,
            surface,
            true,
          );
          logger.info(
            { runId: run.id, messageId: message.id, outboundId: msg.outboundId, agentId: run.agentId },
            "late canonical from archived agent or channel or closed session or outside the session — stored without relay",
          );
          if (run.status === "error") await closeRetryCards(run);
          await api.signal(run.id, { kind: "canonical_received" });
          return { messageId: message.id, ...shown };
        }
        const message = await storeAgentMessage(msg, uploadedBy, run.agentId, run.id, threadRootId, surface);
        // 실패로 닫힌 뒤(TIMEOUT·unknown·ADAPTER_UNAVAILABLE 등) 답이 늦게 왔다 — 저장·릴레이는 그대로 하되 「다시 실행」은 닫는다
        if (run.status === "error") await closeRetryCards(run);
        // 저장·라우팅·신호가 한 구역이다 — 뒤따라온 런의 끝이 사이에 끼면 위임·서브세션이 이 답을 보기 전에 그 런을 닫힌 것으로 센다
        await routeAgentMessage(message, run);
        await api.signal(run.id, { kind: "canonical_received" }); // 종료된 런이면 ignored — 저장·라우팅만
        return { messageId: message.id, ...shown };
      });
    },

    async onSurface(msg, provider, connectionId) {
      const messages = asValidation(() => compileUpdate(msg.code, msg.surfaceId));
      return db.section(async () => {
        if (parseDodokSessionKey(msg.sessionKey)?.conversationId !== msg.conversationId.toLowerCase())
          throw surfaceNotFound();
        const run = await correlate(msg, provider, connectionId);
        canonicalThread(msg, run);
        let agentId = run?.agentId;
        if (agentId === undefined) {
          agentId = await agentIdFor(msg, provider, connectionId);
          if (agentId === undefined || !(await isOwnSession(msg, agentId))) throw surfaceNotFound();
        }
        const { conversationId } = msg;
        return updateSurface(
          { db, bus, now },
          { surfaceId: msg.surfaceId, outboundId: msg.outboundId, agentId, conversationId, messages },
        );
      });
    },

    async abortConversation(conversationId) {
      // 대기 런(뒤)부터 거꾸로 — 앞 런을 멈추는 사이 pump 가 뒤 런을 꺼내지 않게(channels/service.ts archiveChannel 과 같다)
      const open = await db.section(async () => store.listOpenRuns(db, { conversationId }));
      for (const run of open.reverse()) await api.abort(run.id);
    },

    async abortConversationAgent(conversationId, agentId) {
      // abortConversation 과 같이 대기 런(뒤)부터 거꾸로
      const open = await db.section(async () => store.listOpenRuns(db, { conversationId, agentId }));
      for (const run of open.reverse()) await api.abort(run.id);
    },

    async supportsCommands(agent) {
      let adapter: AgentAdapter;
      try {
        adapter = registry.forAgent(agent);
      } catch {
        return true; // 어댑터가 없으면 enqueueRun 의 refusalFor 가 사유 있는 run_error 로 닫는다
      }
      const connectionId = await agentConnectionId(db, agent.id);
      if (pluginUnknown(adapter, connectionId)) return true;
      return adapter.supports(agent.providerAgentId, connectionId, "commands");
    },

    async activeRuns(channelId) {
      return db.section(async () => (await store.listOpenRuns(db, { channelId })).map(store.toRunState));
    },

    async sentRunsOn(connectionId) {
      return (await store.openRunIdsOn(db, connectionId)).filter((id) => !pending.has(id) || inflight.has(id))
        .length;
    },

    async resume() {
      await db.section(pump);
    },

    async recoverOnBoot() {
      return db.section(async () => {
        // 부팅 시 메모리 큐는 비어 있다 — 대기 중이던 런도 다시 보내지 않고 닫는다
        const open = (await store.listOpenRuns(db, { workspaceId })).filter((run) => !pending.has(run.id));
        for (const run of open) {
          try {
            await applySignal(run.id, {
              kind: "gateway_error",
              code: "SERVER_RESTART",
              message: "server restarted before the run finished",
            });
          } catch (err) {
            logger.error({ err, runId: run.id }, "closing run on boot failed");
          }
        }
        if (open.length > 0) logger.info({ count: open.length }, "closed unfinished runs on boot");
        return open.length;
      });
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      await db.section(async () => {
        for (const runId of textFilters.keys()) await drainTextFilter(runId); // 순회 중 현재 항목 삭제는 안전하다
        for (const runId of buffers.keys()) {
          try {
            await flushBuffer(runId);
          } catch (err) {
            logger.error({ err, runId }, "run event flush on stop failed");
          }
        }
      });
      timers.clearAll();
      for (const timer of forgetTimers) clearTimeout(timer);
      forgetTimers.clear();
    },
  };

  /** 프로그램이 지은 세션 id(계획 판정 PR3) — 그 런의 세션 행에 둔다. 다음 런이 그 값으로 이어 간다 */
  async function storeRunSession(
    runId: string,
    providerSessionId: string,
    replaces: string | undefined,
  ): Promise<void> {
    try {
      const run = await store.getRun(db, runId);
      const session =
        run &&
        (await findSessionRow(db, {
          conversationId: run.conversationId,
          agentId: run.agentId,
          threadRootId: sessionThreadOf(run),
        }));
      if (!session) {
        logger.warn({ runId }, "run session id for a run without a session — dropped");
        return;
      }
      if (
        !(await storeProgramSessionId(
          db,
          session.id,
          providerSessionId,
          await store.getRunProgram(db, runId),
          replaces,
        ))
      )
        logger.warn({ runId, sessionId: session.id }, "run session id ignored — the session already has one");
    } catch (err) {
      logger.error({ err, runId }, "run session id store failed");
    }
  }

  async function onAdapterEvent(e: AdapterEvent, from: AgentAdapter): Promise<void> {
    switch (e.kind) {
      case "run_event":
        if (await fromRunConnection(e.runId, e.connectionId, e.kind))
          await api.applyRunEvent(e.runId, e.event);
        return;
      case "run_signal":
        if (!(await fromRunConnection(e.runId, e.connectionId, e.kind))) return;
        await api.signal(
          e.runId,
          e.signal,
          e.snapshotText === undefined ? undefined : { message: e.snapshotText },
        );
        return;
      case "approval":
        // 상관·저장·중계는 승인 서비스가 한다(설계 4.2). ingest 는 던지지 않는다 — 한 건이 이벤트 루프를 끊지 않게
        if (deps.approvals) await deps.approvals.ingest(e.approval, from.provider, e.connectionId);
        else logger.warn({ providerApprovalId: e.approval.providerApprovalId }, "approval without service");
        return;
      case "canonical":
        return; // 저장은 어댑터가 onCanonical 훅으로 직접 부른다 — 이벤트는 알림용
      case "run_session":
        if (await fromRunConnection(e.runId, e.connectionId, e.kind))
          await storeRunSession(e.runId, e.providerSessionId, e.replaces);
        return;
      case "run_model":
        if (await fromRunConnection(e.runId, e.connectionId, e.kind)) {
          const run = await store.getRun(db, e.runId);
          if (run)
            await store.updateRun(db, run.id, {
              modelLabel: e.label,
              usage: { ...run.usage, model: e.model },
            });
        }
        return;
      case "status":
        await bus.emit("adapter.status", e.status); // 어댑터마다 자기 상태로(판정 P7)
        return;
    }
  }

  const unsubscribe = registry.onEvent((e, from) => {
    void inSection(() => onAdapterEvent(e, from)).catch((err: unknown) =>
      logger.error({ err, kind: e.kind }, "adapter event failed"),
    );
  });

  return api;
}

const REMAKE = "같은 위치에 폴더를 다시 만들거나, 다른 프로젝트에서 에이전트를 새로 만드세요";
/** 프로젝트 폴더를 못 쓰는 까닭과 할 일. 에이전트의 프로젝트는 바꿀 수 없고, 루트를 더해도 이미 있는 프로젝트는 처음 루트에 묶여 있다 */
const PATH_TEXT: Record<RunnerPathReason, (project: string) => string> = {
  not_found: (p) => `${p}의 폴더가 러너에 없습니다. ${REMAKE}`,
  not_directory: (p) => `${p}의 위치에 폴더가 아니라 파일이 있습니다. ${REMAKE}`,
  tree_elsewhere: (p) =>
    `이 대화는 ${p}의 다른 워크트리에서 하던 일이라 여기서 이어 할 수 없습니다. 현황의 항목에서 다시 맡기세요`,
  outside_root: (p) =>
    `${p}의 폴더가 러너에서 허용한 루트 밖에 있습니다. 폴더를 루트 안으로 옮기거나, 러너 상세에서 루트를 추가한 뒤 그 루트에 프로젝트를 새로 만드세요`,
};

/** run_error 카드 본문 — 사람이 할 일이 있는 코드는 사유를 쓴다. message 는 런 오류의 message(RUNNER_CEILING 이면 항목 이름) */
function runErrorBody(
  code: string,
  {
    handle,
    program,
    message,
    project,
    tree,
  }: {
    handle: string;
    program: RunnerProgram | null;
    message: string;
    project: string | undefined;
    /** 새 워크트리에서 하는 서브세션이면 그 브랜치 */
    tree: string | undefined;
  },
): string {
  switch (code) {
    case "DROPPED:bot-loop-protection":
      return `@${handle} ${josa(handle, "이", "가")} 봇 루프 보호로 메시지를 받지 않았습니다`;
    case PLUGIN_OUTDATED:
      return `@${handle} ${josa(handle, "이", "가")} 스레드에서 답하지 못했습니다. 플러그인을 새로 설치해야 합니다(설정 → 에이전트와 연결)`;
    case INVALID_AGENT_ID:
      return `@${handle} 실행이 실패했습니다: ${INVALID_AGENT_ID_REASON}`;
    case PROVIDER_AUTH:
      return `@${handle} 실행이 실패했습니다: 러너의 ${RUNNER_PROGRAM_NAME[program ?? "claude"]} 로그인을 확인하세요`;
    case RUNNER_CEILING: {
      // 러너가 보낸 글이다 — 아는 항목과 까닭만 읽는다(카드에 아무 글이나 오르지 않게)
      const at = parseCeilingMessage(message);
      if (at?.item === "path" && tree !== undefined)
        return `@${handle} 실행이 실패했습니다: 이 서브세션의 워크트리(브랜치 \`${tree}\`)를 사용할 수 없습니다. 현황의 항목에서 다시 맡기세요`;
      if (at?.item === "path") {
        // 이름은 사람이 지은 글이라 링크나 멘션으로 풀리지 않게 코드로 싼다
        const name = project === undefined ? "프로젝트" : `프로젝트 \`${project.replace(/[`\s]+/g, " ")}\``;
        const text = at.reason
          ? PATH_TEXT[at.reason](name)
          : `${name}의 폴더를 사용할 수 없습니다. 폴더가 없거나 러너에서 허용한 루트 밖에 있습니다. 러너 상세에서 프로젝트의 ‘확인’을 눌러 이유를 확인하세요`;
        return `@${handle} 실행이 실패했습니다: ${text}`;
      }
      const text = at
        ? ceilingText(at.item, program ?? "claude")
        : "러너 설정이 이 에이전트를 허용하지 않습니다. 러너 상세의 실행 설정이나 러너의 보안 제한을 확인하세요";
      return `@${handle} 실행이 실패했습니다: ${text}`;
    }
    case "ADAPTER_ERROR:VALIDATION":
      // 능력 bots 가 없는 러너에 봇 런을, botMcp 가 없는 러너에 MCP 봇 런을 보내지 않았다(러너 봇 스펙 B7·2부 T5) — 정해진 글일 때만 싣는다
      if (message === RUNNER_BOTS_UPDATE_MESSAGE || message === RUNNER_BOT_MCP_UPDATE_MESSAGE)
        return `@${handle} 실행이 실패했습니다: ${message}`;
      return `@${handle} 실행이 실패했습니다: ${code}`;
    default:
      return `@${handle} 실행이 실패했습니다: ${readRunnerFailure(message, program ?? "claude") ?? code}`;
  }
}

/** 패키지 경계를 넘어 클래스가 둘일 수 있어 이름도 본다 */
function isAdapterError(err: unknown): err is AdapterError {
  return err instanceof AdapterError || (err instanceof Error && err.name === "AdapterError");
}

/** 스펙 8장 — send 거부 코드를 런 오류 코드로 */
function dispatchError(err: unknown): { code: string; message: string } {
  const message = errorMessage(err);
  if (isAdapterError(err)) {
    const code = err.code;
    if (code === "TIMEOUT" || code === "ADAPTER_UNAVAILABLE") return { code, message };
    if (code === "INTERNAL" && message.startsWith("ADAPTER_PROTOCOL:"))
      return { code: "ADAPTER_PROTOCOL", message };
    return { code: `ADAPTER_ERROR:${code}`, message };
  }
  return { code: "INTERNAL", message };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
