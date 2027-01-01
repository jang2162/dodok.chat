/**
 * 에이전트 → 서버 방향 변환. 응답 전달(`deliver`)과 `message` 툴 send 인자를 브리지 계약의 `OutboundMessage` 로 만든다.
 * `openclaw` 를 import 하지 않는다 — 단위 테스트 대상.
 */
import {
  type ChannelPost,
  ComponentsV1,
  CONVERSATION_ONLY_REASON,
  dodokSessionKey,
  Id,
  parseDodokSessionKey,
  type PastedIdKind,
  prefixedId,
  SESSION_EVERY_MAX,
  type SessionPeriod,
  type SessionUnit,
  threadMatchesSessionKey,
  type OutboundMessage,
} from "@dodok/shared";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 스레드 세션의 에이전트가 같은 대화의 최상위나 다른 스레드로 보내려 할 때 모델에게 돌려주는 고정 사유(스레드 스펙 결정 6).
 * 대상을 되읊지 않는다 — 모델이 고칠 것은 「이 스레드로만」 하나다
 */
export const THREAD_ONLY_REASON = "dodok: 이 대화는 스레드라 이 스레드에만 보낼 수 있습니다";

/** 받는 곳. `daily` 는 채널에 날마다 세션 하나(`/daily`, `/1d`), `period` 는 그 밖의 기간마다 하나(`/2w`) */
export type DodokTarget = { kind: PastedIdKind; id: string; daily: boolean; period?: SessionPeriod };

/** 대화의 문맥으로 코어에 주는 대상 — `channel:` 이면 그 대화에서 만든 자동화의 글이 새 세션으로 간다 */
export function formatDodokTarget(conversationId: string): string {
  return prefixedId("session", conversationId);
}

const UNIT_SUFFIX: Record<SessionUnit, string> = { day: "d", week: "w", month: "mo" };
const SUFFIX_UNIT: Record<string, SessionUnit | undefined> = { d: "day", w: "week", mo: "month" };

const targetSuffix = ({ daily, period }: DodokTarget): string =>
  daily ? "/daily" : period ? `/${period.every}${UNIT_SUFFIX[period.unit]}` : "";

/** 코어가 저장하고 견주는 꼴. 접두어를 지켜야 보낼 때 세션인지 채널인지 안다 */
export function normalizeDodokTarget(raw: string): string | undefined {
  const target = parseDodokTarget(raw);
  return target ? prefixedId(target.kind, target.id) + targetSuffix(target) : undefined;
}

/** `channel:` 뒤의 `/daily`, `/10d`, `/2w`, `/3mo`. 쓸 수 없으면 까닭 */
function readSuffix(suffix: string): { daily: boolean; period?: SessionPeriod } | { error: string } {
  const text = suffix.toLowerCase();
  if (text === "daily") return { daily: true };
  const [, digits, letters] = /^(\d+)([a-z]+)$/.exec(text) ?? [];
  if (letters === "m")
    return { error: `/${suffix} 의 m은 분과 헷갈려 쓰지 않습니다. 달은 mo로 적으세요(/${digits}mo)` };
  const unit = letters === undefined ? undefined : SUFFIX_UNIT[letters];
  if (!unit) return { error: `/${suffix} 를 읽을 수 없습니다. 기간은 /10d, /2w, /3mo 처럼 적으세요` };
  const every = Number(digits);
  const max = SESSION_EVERY_MAX[unit];
  if (every < 1 || every > max)
    return { error: `/${suffix} 는 쓸 수 없습니다. ${letters}는 1에서 ${max}까지입니다` };
  return unit === "day" && every === 1 ? { daily: true } : { daily: false, period: { every, unit } };
}

/**
 * `session:<세션 ID>`, `channel:<채널 ID>`, `channel:<채널 ID>/daily`, `channel:<채널 ID>/2w`, 맨 ID(세션으로 읽는다). 앞에 `dodok:` 가
 * 붙어도 된다. ID 는 맞는데 뒤에 붙인 것이 틀리면 까닭을 준다
 */
function readTarget(raw: string): DodokTarget | { error: string } | null {
  const [, prefix, id, suffix] =
    /^(?:dodok:)?(?:(session|channel):)?([^/]*)(?:\/(.*))?$/i.exec(raw.trim()) ?? [];
  if (id === undefined || !UUID_RE.test(id)) return null;
  const kind = prefix?.toLowerCase() === "channel" ? "channel" : "session";
  if (suffix === undefined) return { kind, id: id.toLowerCase(), daily: false };
  if (kind !== "channel") return { error: `/${suffix} 는 channel:<채널 ID> 뒤에만 붙일 수 있습니다` };
  const read = readSuffix(suffix);
  return "error" in read ? read : { kind, id: id.toLowerCase(), ...read };
}

export function parseDodokTarget(raw: string): DodokTarget | null {
  const target = readTarget(raw);
  return target && "error" in target ? null : target;
}

/**
 * 코어가 채널로 보낸 글을 적어 두는 자리. 채널 id 를 그대로 쓰면 옛 채널에서는 「이전 대화」의 기록에 다른 세션의 글이 섞인다(그 대화는 id 가
 * 채널 id 와 같다)
 */
export const channelPostPeer = (channelId: string): string => `new-${channelId}`;

/** 에이전트가 글의 맨 첫 줄에 적은 세션 — 그 줄을 뗀 글과 함께 돌려준다 */
export function takeSessionLine(text: string): { text: string; session?: string } {
  const line = /^\[\[dodok session:(.*)\]\][^\S\n]*(?:\n(?:[^\S\n]*\n)*|$)/i.exec(text);
  return line ? { text: text.slice(line[0].length), session: line[1]!.trim().slice(0, 500) } : { text };
}

export function conversationIdFromSessionKey(sessionKey: string | null | undefined): string | null {
  return parseDodokSessionKey(sessionKey ?? undefined)?.conversationId ?? null;
}

/** 인바운드에서 받은 상관관계 — 응답을 우리 런·원 메시지에 묶는다 */
export type OutboundCorrelation = {
  runId?: string;
  replyToInboundId?: string;
  providerRunId?: string;
};

/**
 * `resolveOutboundSessionRoute` 에 넘길 스레드 id. 채널 세션이면 없다 — message 툴이 채널 세션의 `threadId` 인자를
 * 쓰지 않으므로(`messageToolSendToOutbound`) 경로만 스레드로 가면 채널 발언이 스레드 전사에 mirror 된다.
 * 세션 문맥이 없는 코어 전송(sendText 의 런 오류 알림 등)은 코어가 준 threadId 를 그대로 쓴다.
 */
export function outboundRouteThreadId(params: {
  currentSessionKey?: string | null | undefined;
  threadId?: string | number | null | undefined;
}): string | number | undefined {
  const current = parseDodokSessionKey(params.currentSessionKey ?? undefined);
  if (current && !current.threadRootId) return undefined;
  return params.threadId ?? undefined;
}

export type OutboundResult = { ok: true; message: OutboundMessage } | { ok: false; error: string };

/**
 * 툴 인자 오류. 코어 `tools.invoke` 는 `err.name === "ToolInputError"` 면 400 + 원문을 돌려주고, 아니면
 * `tool execution failed` 로 뭉갠다(ADR 0002 6·11.1). 클래스는 plugin-sdk 에서 export 되지 않아 이름으로 맞춘다.
 */
export function toolInputError(message: string): Error {
  const error = new Error(message);
  error.name = "ToolInputError";
  return error;
}

/**
 * 모델은 `artifact://<파일 이름>` 에 이름을 그대로 쓴다. 이름 안의 공백류는 계약 `SafeUrl`(`\S+`)에 막히므로
 * 검증 전에 `url` 속성의 artifact:// 값에서만 공백류를 퍼센트 인코딩한다(웹 해석기가 디코드해 찾는다).
 * https:// 값은 그대로 둔다 — 그쪽 공백은 계약 위반이 맞다. 입력은 바꾸지 않고 사본을 돌려준다
 */
function encodeArtifactWhitespace(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(encodeArtifactWhitespace);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] =
      key === "url" && typeof value === "string" && value.startsWith("artifact://")
        ? value.replace(/\s/g, (ch) => encodeURIComponent(ch))
        : encodeArtifactWhitespace(value);
  }
  return out;
}

function coerceComponents(
  raw: unknown,
): { ok: true; value: OutboundMessage["components"] } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: undefined };
  let candidate = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return { ok: false, error: "components: JSON 문자열을 해석할 수 없습니다" };
    }
  }
  const parsed = ComponentsV1.safeParse(encodeArtifactWhitespace(candidate));
  if (parsed.success) return { ok: true, value: parsed.data };
  const detail = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "<root>"} ${issue.message}`)
    .join("; ");
  return { ok: false, error: `components: v1 스키마에 맞지 않습니다: ${detail}` };
}

export type BuildOutboundInput = {
  outboundId: string;
  /** OpenClaw 피어 id 와 같은 대화 id */
  conversationId: string;
  agentId: string;
  sessionKey: string;
  /** 스레드 세션이면 그 루트 id — 세션 키의 스레드 접미사와 같아야 한다 */
  threadId?: string;
  text: string;
  components?: unknown;
  /** 브리지 HTTP 로 먼저 올린 첨부 id(순서대로). 메타데이터는 서버 기록에서 채운다 */
  attachmentIds?: string[];
  correlation?: OutboundCorrelation;
  unprompted?: OutboundMessage["unprompted"];
  channelPost?: ChannelPost | undefined;
  now: Date;
};

export function buildOutboundMessage(input: BuildOutboundInput): OutboundResult {
  // 서버도 대조하지만(스펙 3.2) 여기서 먼저 막는다 — 어긋난 채로 가면 스레드 발언이 채널에 저장되거나 ack 오류로만 보인다
  const ours = parseDodokSessionKey(input.sessionKey) !== undefined;
  if (ours ? !threadMatchesSessionKey(input.sessionKey, input.threadId) : input.threadId !== undefined) {
    return {
      ok: false,
      error: `threadId 불일치: 세션 키 ${input.sessionKey}, threadId ${input.threadId ?? "(없음)"}`,
    };
  }
  const components = coerceComponents(input.components);
  if (!components.ok) return components;
  const message: OutboundMessage = {
    outboundId: input.outboundId,
    conversationId: input.conversationId,
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    ...(input.threadId ? { threadId: input.threadId.toLowerCase() } : {}),
    text: input.text,
    attachmentIds: input.attachmentIds ?? [],
    ts: input.now.toISOString(),
  };
  const { runId, providerRunId, replyToInboundId } = input.correlation ?? {};
  if (runId && Id.safeParse(runId).success) message.runId = runId;
  if (providerRunId) message.providerRunId = providerRunId;
  if (replyToInboundId && Id.safeParse(replyToInboundId).success) message.replyToInboundId = replyToInboundId;
  if (components.value) message.components = components.value;
  // 키 순서를 계약 스키마와 맞춰 두면 관찰 JSON 이 읽기 쉽다
  return {
    ok: true,
    message: {
      outboundId: message.outboundId,
      conversationId: message.conversationId,
      agentId: message.agentId,
      sessionKey: message.sessionKey,
      ...(message.threadId ? { threadId: message.threadId } : {}),
      ...(message.runId ? { runId: message.runId } : {}),
      ...(message.providerRunId ? { providerRunId: message.providerRunId } : {}),
      ...(message.replyToInboundId ? { replyToInboundId: message.replyToInboundId } : {}),
      text: message.text,
      ...(message.components ? { components: message.components } : {}),
      attachmentIds: message.attachmentIds,
      ...(input.unprompted ? { unprompted: input.unprompted } : {}),
      ...(input.channelPost ? { channelPost: input.channelPost } : {}),
      ts: message.ts,
    },
  };
}

/** 코어가 먼저 보내는 글의 보낸 에이전트를 모를 때 — 코어는 cron 의 명령 작업과 실패 알림에 세션을 주지 않고, 2026.9.4 는 아예 주지 않는다 */
export const SENDER_UNKNOWN_REASON =
  "dodok: OpenClaw가 어느 에이전트의 글인지 알려 주지 않아 보내지 않았습니다. cron의 명령 작업과 실패 알림, 옛 OpenClaw의 자동화 결과는 dodok으로 보낼 수 없습니다";

/** 다른 메신저의 대화 등에서 온 글 — 받으면 그쪽 사람이 dodok 에 글을 넣는 길이 된다 */
export const SENDER_SESSION_REASON =
  "dodok: cron의 실행이나 dodok 대화에서 시작한 일의 글만 dodok으로 보낼 수 있습니다";

export const TARGET_FORMS =
  "session:<세션 ID>(그 세션), channel:<채널 ID>(실행할 때마다 새 세션), channel:<채널 ID>/daily(날마다 세션 하나), channel:<채널 ID>/2w(2주마다 세션 하나. /10d, /3mo도 됩니다)";

/** 이 기간을 모르는 서버는 그 칸을 버려서, 보내면 실행마다 새 세션이 된다 */
export const PERIOD_UNKNOWN_REASON =
  "dodok: 이 서버는 기간마다 모으기(/2w)를 모릅니다. dodok 서버를 0.19.0 이상으로 업데이트하세요. 그때까지는 /daily나 channel:<채널 ID>를 쓸 수 있습니다";

/**
 * 코어가 먼저 보내는 글(자동화의 announce, 서브에이전트나 뒤에서 돈 명령이 끝난 뒤의 답장, 런 오류 알림)의 보낸 이와 자리.
 * 보낸 에이전트는 코어가 주는 세션 키에만 있다(`agent:<id>:…`, 자동화는 `agent:<id>:cron:…`) — 없으면 지어내지 않고 거절한다.
 * dodok 대화의 세션이면 message 툴과 같이 그 대화와 그 스레드로만 보낸다(`messageToolSendToOutbound`).
 */
export function coreSendRoute(ctx: {
  to: string;
  sessionKey?: string | null | undefined;
  threadId?: string | number | null | undefined;
}):
  | {
      ok: true;
      conversationId: string;
      agentId: string;
      sessionKey: string;
      threadId?: string;
      unprompted: "late" | "proactive";
      channelPost?: Pick<ChannelPost, "daily" | "period" | "jobId" | "runId">;
    }
  | { ok: false; error: string } {
  const read = readTarget(ctx.to);
  if (read && "error" in read)
    return { ok: false, error: `dodok: ${read.error}. 쓸 수 있는 꼴: ${TARGET_FORMS}` };
  const target = read;
  const conversationId = target?.id ?? conversationIdFromSessionKey(ctx.to);
  if (!conversationId)
    return {
      ok: false,
      error: `dodok: 받는 곳을 읽을 수 없습니다: ${ctx.to}. 쓸 수 있는 꼴: ${TARGET_FORMS}`,
    };
  const requested =
    ctx.threadId === undefined || ctx.threadId === null || ctx.threadId === ""
      ? undefined
      : String(ctx.threadId).toLowerCase();
  if (requested !== undefined && !Id.safeParse(requested).success)
    return { ok: false, error: `dodok: invalid threadId ${requested}` };
  const agentId = /^agent:([^:]+):/i.exec(ctx.sessionKey ?? "")?.[1];
  if (agentId === undefined) return { ok: false, error: SENDER_UNKNOWN_REASON };
  const session = parseDodokSessionKey(ctx.sessionKey ?? undefined);
  const [, jobId, runId] = /^agent:[^:]+:cron:([^:]+)(?::run:([^:]+))?/i.exec(ctx.sessionKey ?? "") ?? [];
  if (!session && jobId === undefined) return { ok: false, error: SENDER_SESSION_REASON };
  if (session && session.conversationId !== conversationId)
    return { ok: false, error: CONVERSATION_ONLY_REASON };
  if (session?.threadRootId && requested !== undefined && requested !== session.threadRootId)
    return { ok: false, error: THREAD_ONLY_REASON };
  const threadId = requested ?? session?.threadRootId;
  if (target && targetSuffix(target) && threadId)
    return { ok: false, error: `dodok: ${targetSuffix(target)} 와 스레드는 함께 쓸 수 없습니다` };
  // dodok 대화에서 시작한 일의 글은 옛 문맥이 `channel:<세션 ID>` 를 준다. 스레드를 정한 것도 세션을 적은 것이다
  const toChannel = !session && !threadId && target?.kind === "channel" && jobId !== undefined;
  return {
    ok: true,
    conversationId,
    agentId,
    sessionKey: dodokSessionKey(agentId, conversationId, threadId),
    ...(threadId ? { threadId } : {}),
    unprompted: session ? "late" : "proactive",
    ...(toChannel
      ? {
          channelPost: {
            daily: target.daily,
            ...(target.period ? { period: target.period } : {}),
            jobId,
            ...(runId ? { runId } : {}),
          },
        }
      : {}),
  };
}

const RESEND_WINDOW_MS = 10 * 60_000;

/**
 * 코어가 다시 보내는 글에 같은 outboundId 를 준다. 서버가 저장했는데 답만 못 받았으면, 새 id 로 다시 보낸 글은 두 번 저장된다(서버는
 * outboundId 로 가린다). 보낸 것이 확인되면 잊는다 — 그 뒤의 같은 글은 새 글이다
 */
export function createResendIds(newId: () => string, now: () => number = Date.now) {
  const failed = new Map<string, { id: string; at: number }>();
  return {
    idFor(key: string): string {
      for (const [k, v] of failed) if (now() - v.at > RESEND_WINDOW_MS) failed.delete(k);
      const id = failed.get(key)?.id ?? newId();
      failed.set(key, { id, at: now() });
      return id;
    },
    sent: (key: string) => void failed.delete(key),
  };
}

function firstString(params: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

export type MessageToolSendInput = {
  /** `ChannelMessageActionContext.params` — 모델이 채운 message 툴 인자 */
  params: Record<string, unknown>;
  agentId: string | null | undefined;
  sessionKey: string | null | undefined;
  correlation?: OutboundCorrelation;
  outboundId: string;
  now: Date;
  /** 툴 인자에 `media`/`mediaUrls` 가 있다 — 본문 없이 첨부만 보내도 된다 */
  hasMedia?: boolean;
};

/**
 * 세션 키가 정본이다 — 에이전트의 세션이 있으면(툴 컨텍스트의 세션 키) `to` 가 없거나 그 세션의 대화일 때만 보내고, 같은 채널의 다른
 * 세션·채널 id·다른 채널은 고정 사유로 거절한다. dodok 모양이 아닌 세션(다른 채널 플러그인의 세션 등)에서 dodok 으로 보내는 것도
 * 거절한다 — 서버는 세션 키의 대화가 아닌 정본을 저장하지 않는다. 세션 키가 없을 때만(에이전트 세션 문맥 없음) `to` 의 대화로 키를 만든다.
 * 스레드 세션(ADR 0006 「아웃바운드와 delivery-mirror 누수」 절)은 그 스레드로 보내고, 다른 `threadId` 인자(최상위를 뜻하려는 값
 * 포함)는 스레드 사유로 거절한다. 채널 세션은 `threadId` 인자를 쓰지 않는다 — 서버는 런의 스레드와 다른 전송을 받지 않는다(스펙 3.5).
 */
export function messageToolSendToOutbound(input: MessageToolSendInput): OutboundResult {
  const session = parseDodokSessionKey(input.sessionKey ?? undefined);
  const rawTarget = firstString(input.params, ["to", "target", "channelId"]);
  const conversationId = rawTarget
    ? (parseDodokTarget(rawTarget)?.id ?? null)
    : (session?.conversationId ?? null);
  if (!conversationId) return { ok: false, error: "to: dodok 세션 id(session:<uuid>)를 해석할 수 없습니다" };
  if (input.sessionKey && conversationId !== session?.conversationId) {
    return { ok: false, error: CONVERSATION_ONLY_REASON };
  }
  const threadId = session?.threadRootId;
  if (threadId) {
    // 코어의 명시적 「최상위」 표지 — 빈 threadId 와 달리 「이 스레드 말고」라는 뜻이라 이 스레드로 보내지 않고 거절한다
    if (input.params["topLevel"] === true || input.params["threadId"] === null) {
      return { ok: false, error: THREAD_ONLY_REASON };
    }
    const requested = input.params["threadId"];
    const requestedThread = requested === undefined || requested === "" ? undefined : String(requested);
    if (requestedThread !== undefined && requestedThread.toLowerCase() !== threadId) {
      return { ok: false, error: THREAD_ONLY_REASON };
    }
  }
  const text = firstString(input.params, ["message", "text", "content"]) ?? "";
  const components = input.params["components"];
  if (!text && (components === undefined || components === null) && !input.hasMedia) {
    return { ok: false, error: "message: 본문, components, media 중 하나는 있어야 합니다" };
  }
  const agentId = input.agentId || session?.providerAgentId;
  if (!agentId) return { ok: false, error: "agentId: 도구 컨텍스트와 세션 키에 없습니다" };
  let sessionKey = input.sessionKey;
  if (!sessionKey) {
    try {
      sessionKey = dodokSessionKey(agentId, conversationId);
    } catch (error) {
      return { ok: false, error: `agentId: ${String(error)}` };
    }
  }
  return buildOutboundMessage({
    outboundId: input.outboundId,
    conversationId,
    agentId,
    sessionKey,
    ...(threadId ? { threadId } : {}),
    text,
    components,
    correlation: input.correlation,
    now: input.now,
  });
}
