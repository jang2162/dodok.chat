/**
 * 서버 → 에이전트 방향 변환. 브리지 `inbound.deliver` 를 OpenClaw 인바운드 디스패치에 넣을 사실(facts)로 만든다.
 * `openclaw` 를 import 하지 않는다 — 단위 테스트 대상. SDK 호출은 `channel.ts` 가 한다.
 */
import {
  dodokSessionKey,
  foldHeaderText,
  threadMatchesSessionKey,
  type InboundDeliver,
  type InboundDeliverResult,
} from "@dodok/shared";
import { buildInboundText } from "./context";
import { formatDodokTarget } from "./outbound";

/** 우리가 OpenClaw 에 넘기는 ChatType — `group` 은 쓰지 않는다(그룹 DM 은 channel 그대로) */
export type DodokChatKind = "channel" | "direct";

export type DodokInboundFacts = {
  accountId: string;
  /** OpenClaw 피어 id(`channel:<id>`) — 대화 id(채널 세션 계획 판정 PS2) */
  conversationId: string;
  agentId: string;
  sessionKey: string;
  /** message 툴 `to` 와 같은 문법 */
  target: string;
  messageId: string;
  timestamp: number;
  /** `user:<handle>` / `agent:<handle>` — 사람·에이전트 핸들이 겹쳐도 봇 쌍 키가 섞이지 않게 */
  sender: { id: string; name: string; isBot: boolean };
  /** 컨텍스트 헤더 + 본문 (에이전트가 보는 텍스트) */
  body: string;
  rawBody: string;
  correlation: { deliveryId: string; runId: string; replyToInboundId: string };
  /** 스레드 런만. 소문자 루트 id — 세션 키의 스레드 접미사와 같다 */
  threadId?: string;
  /**
   * 코어 `ConversationFacts`·`RouteFacts`·`ReplyPlanFacts` 중 우리가 채우는 것. kind 는 서버가 `dm.direct` 를 준 1:1 DM(Gateway 주인의
   * DM)만 `direct` — 그 런에는 에이전트 워크스페이스의 MEMORY.md 가 실린다. 나머지(다른 사람의 DM·그룹 DM·채널)는 `channel`.
   * 세션 키는 kind 와 무관하다(코어는 명시 키를 그대로 쓴다). label 은 사람이 읽는 값(conversationLabel)
   */
  conversation: { kind: DodokChatKind; id: string; label: string; threadId?: string };
  /**
   * `parentSessionKey` 는 두지 않는다 — 주면 스레드 세션이 채널 전사를 복사해 오고(포크) 통제 못 하는 재주입이
   * 따라온다(ADR 0006 「포크(`route.parentSessionKey`) — 곁가지」 절). 문맥은 우리가 헤더로 싣는다
   */
  route: { agentId: string; accountId: string; routeSessionKey: string; dispatchSessionKey: string };
  reply: { to: string; originatingTo: string; messageThreadId?: string };
  /** 에이전트 작성 인바운드일 때만. OpenClaw `ChannelBotLoopProtectionFacts` 의 입력 */
  botLoopProtection?: {
    scopeId: string;
    conversationId: string;
    senderId: string;
    receiverId: string;
    eventId: string;
  };
};

/** conversation.label 의 길이 상한(코드 포인트) — 넘으면 자르고 「…」 */
export const CONVERSATION_LABEL_MAX = 100;

/**
 * OpenClaw 대화 라벨 — 코어가 모델 입력의 `group_subject`·`conversation_label`(direct 는 둘 다 빼고)과 세션 항목의 origin 라벨로
 * 쓴다(핀 SDK buildChannelInboundEventContextValue·deriveSessionOrigin). 세션 키·conversationRef 에는 쓰이지 않아 제목이 바뀌어도
 * 세션이 끊기지 않는다. 채널 이름·세션 제목·핸들은 사람이 쓴 글이라 헤더처럼 한 줄로 접는다. 옛 서버(channelName 없음)는 세션 제목만
 */
export function conversationLabel(d: InboundDeliver): string {
  const title = foldHeaderText(d.conversationTitle) || "새 세션";
  const where = d.dm
    ? `DM @${foldHeaderText(d.dm.ownerHandle)}`
    : d.groupDm
      ? "그룹 DM"
      : d.channelName !== undefined && foldHeaderText(d.channelName) !== ""
        ? `#${foldHeaderText(d.channelName)}`
        : undefined;
  const label = where ? `${where} · ${title}` : title;
  const chars = Array.from(label);
  return chars.length <= CONVERSATION_LABEL_MAX
    ? label
    : `${chars.slice(0, CONVERSATION_LABEL_MAX - 1).join("")}…`;
}

export type InboundFactsResult = { ok: true; facts: DodokInboundFacts } | { ok: false; error: string };

export function toInboundFacts(
  d: InboundDeliver,
  opts: { accountId: string; continuing?: boolean },
): InboundFactsResult {
  let expected: string;
  try {
    expected = dodokSessionKey(d.agentId, d.conversationId, d.threadId);
  } catch (error) {
    return { ok: false, error: `sessionKey 를 만들 수 없다: ${String(error)}` };
  }
  if (d.sessionKey !== expected) {
    return { ok: false, error: `sessionKey 불일치: 기대 ${expected}, 받음 ${d.sessionKey}` };
  }
  // 위 비교로 이미 맞지만, 키·threadId 대조의 정본(스펙 3.2)을 거쳐 두 판정이 갈라지지 않게 한다
  if (!threadMatchesSessionKey(d.sessionKey, d.threadId)) {
    return {
      ok: false,
      error: `threadId 불일치: 세션 키 ${d.sessionKey}, threadId ${d.threadId ?? "(없음)"}`,
    };
  }
  const threadId = d.threadId?.toLowerCase();
  const author = d.message.author;
  const isBot = author.type === "agent";
  const senderId = `${author.type}:${author.handle}`;
  const self = d.context.participants.find((p) => p.isSelf);
  const target = formatDodokTarget(d.conversationId);
  const facts: DodokInboundFacts = {
    accountId: opts.accountId,
    conversationId: d.conversationId,
    agentId: d.agentId,
    sessionKey: d.sessionKey,
    target,
    messageId: d.message.id,
    timestamp: Date.parse(d.message.ts),
    sender: { id: senderId, name: author.displayName, isBot },
    body: buildInboundText(d, { continuing: opts.continuing === true }),
    rawBody: d.message.text,
    correlation: { deliveryId: d.deliveryId, runId: d.runId, replyToInboundId: d.message.id },
    conversation: {
      kind: d.dm?.direct ? "direct" : "channel",
      id: d.conversationId,
      label: conversationLabel(d),
      ...(threadId ? { threadId } : {}),
    },
    route: {
      agentId: d.agentId,
      accountId: opts.accountId,
      routeSessionKey: d.sessionKey,
      dispatchSessionKey: d.sessionKey,
    },
    reply: { to: target, originatingTo: target, ...(threadId ? { messageThreadId: threadId } : {}) },
  };
  if (threadId) facts.threadId = threadId;
  if (isBot) {
    facts.botLoopProtection = {
      scopeId: opts.accountId,
      // 스레드도 대화와 한 예산이다 — 쪼개면 코어 안전망이 스레드 수만큼 넓어진다(ADR 0006 「봇 루프 예산」 절)
      conversationId: d.conversationId,
      senderId,
      receiverId: `agent:${self?.handle ?? d.agentId}`,
      eventId: d.deliveryId,
    };
  }
  return { ok: true, facts };
}

/**
 * OpenClaw `ChannelTurnAdmission`(`channelRuntime.inbound.dispatch` 결과의 `admission`) 중 ack 에 쓰는 만큼.
 * `openclaw` 를 import 하지 않으려고 모양만 옮겨 둔다 — 코어가 kind 를 늘리면 `channel.ts` 타입 검사가 깨진다.
 */
export type CoreTurnAdmission = {
  kind: "dispatch" | "observeOnly" | "handled" | "drop";
  reason?: string;
};

/**
 * 런이 시작됐다고 코어가 부르는 콜백. `onAgentRunStart` 는 2027년 1월 첫 정식판에서 없어지고, 새 이름 `onPreparedAgentRunStart` 는
 * 플러그인이 지원하는 가장 낮은 판(2026.9.4)에 없다 — 판을 가리지 않고 둘 다 넘긴다. 둘 다 아는 판은 새 이름만 부른다(설치본
 * `dist/agent-run-start-*.mjs`). 둘 다 불리면 먼저 온 이름만 듣는다. 코어는 돌려주는 값을 읽으므로 아무것도 돌려주지 않는다.
 */
export function runStartCallbacks(started: (runId: string) => void) {
  let heard: "legacy" | "prepared" | undefined;
  const hear = (name: "legacy" | "prepared", runId: string): void => {
    heard ??= name;
    if (heard === name) started(runId);
  };
  return {
    onPreparedAgentRunStart: (start: { runId: string }) => hear("prepared", start.runId),
    onAgentRunStart: (runId: string) => hear("legacy", runId),
  };
}

/**
 * 계획서 10장 #14 — 브리지 `inbound.deliver` ack. 런이 시작되면 `runStartCallbacks` 가 받은 runId 를 실어 `dispatch`,
 * 런 없이 디스패치가 끝나면 코어 admission 을 옮긴다. 코어의 `dispatch` 밖 kind 는 에이전트 런이 없으므로
 * 우리 계약에서는 전부 `drop` 이다. 봇 루프 보호 drop 은 코어가 `reason: "bot-loop-protection"` 을 준다(ADR 0002 7.2).
 */
export function toDeliverResult(admission: CoreTurnAdmission, runId?: string): InboundDeliverResult {
  if (admission.kind === "dispatch")
    return runId ? { admission: "dispatch", providerRunId: runId } : { admission: "dispatch" };
  const reason = admission.reason?.trim();
  if (admission.kind === "drop") return { admission: "drop", reason: reason || "unknown" };
  return { admission: "drop", reason: reason ? `${admission.kind}:${reason}` : admission.kind };
}
