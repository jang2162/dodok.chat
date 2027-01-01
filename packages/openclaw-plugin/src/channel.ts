/**
 * dodok 채널 정의 — Gateway 프로세스 안에서 돈다. SDK 에 닿는 코드는 여기와 index.ts·runtime.ts 에만 둔다
 * (나머지는 openclaw 를 import 하지 않는 순수 모듈이다. `channel.ts` 도 핀 SDK 를 그대로 불러 `test/channel.test.ts` 에서 시험한다).
 *
 * 경로:
 *   서버 --inbound.deliver--> bridge-client --> dispatchInbound --> runtime.channel.inbound.dispatch --> 에이전트 런
 *   에이전트 최종 응답 --delivery.deliver--> outbound.message
 *   에이전트 message 툴(send) --actions.handleAction--> outbound.message (components 포함)
 *   첨부 바이트는 브리지 오리진 HTTP 로 — 인바운드 첨부는 GET 해 Gateway 미디어 저장소에, 아웃바운드 미디어는 POST 해 attachmentIds 로
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_PROTOCOL,
  checkCommand,
  formatCommandText,
  type BridgeCapability,
  type BridgeHello,
  type InboundDeliver,
  type InboundDeliverResult,
} from "@dodok/shared";
import {
  buildChannelConfigSchema,
  buildChannelOutboundSessionRoute,
  buildThreadAwareOutboundSessionRoute,
  createChatChannelPlugin,
  type OpenClawConfig,
  type PluginRuntime,
} from "openclaw/plugin-sdk/channel-core";
import { toInboundMediaFacts } from "openclaw/plugin-sdk/channel-inbound";
import { resolveStableChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { waitUntilAbort } from "openclaw/plugin-sdk/channel-outbound";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { loadWebMediaRaw } from "openclaw/plugin-sdk/web-media";
import { createBridgeClient, type BridgeClient, type BridgeLogger } from "./bridge-client";
import {
  getBridge,
  getConversationChatType,
  getCorrelation,
  registerBridge,
  releaseBridge,
  setConversationChatType,
  setCorrelation,
} from "./bridge-registry";
import { componentsJsonSchema } from "./components-schema";
import {
  DEFAULT_ACCOUNT_ID,
  DodokChannelSection,
  listDodokAccountIds,
  resolveDodokAccount,
  resolveDodokChannelEntry,
  resolveRemoteUpdate,
  type ResolvedDodokAccount,
} from "./config";
import { writeChannelConfig } from "./config-writer";
import { channelPromptContext, groupSystemPromptFor } from "./context";
import {
  type DodokChatKind,
  type DodokInboundFacts,
  runStartCallbacks,
  toDeliverResult,
  toInboundFacts,
} from "./inbound";
import { appendNotes, inboundSaveArgs, prepareInboundMedia } from "./inbound-media";
import { createDeliveryOnce } from "./delivery-once";
import { bridgeHttpOrigin, downloadAttachment, uploadAttachment } from "./media-http";
import {
  buildOutboundMessage,
  coreSendRoute,
  createResendIds,
  channelPostPeer,
  conversationIdFromSessionKey,
  formatDodokTarget,
  normalizeDodokTarget,
  takeSessionLine,
  messageToolSendToOutbound,
  outboundRouteThreadId,
  parseDodokTarget,
  toolInputError,
  type OutboundCorrelation,
} from "./outbound";
import {
  collectDeliverMediaSources,
  collectToolMediaSources,
  deliverFailureLine,
  loaderOptions,
  type MediaAccess,
  type MediaSource,
  shouldDeliverFinal,
  toolFailureMessage,
  uploadOutboundMedia,
} from "./outbound-media";
import { computeBundleSha256 } from "./bundle-hash";
import { getDodokRuntime } from "./runtime";
import { generationOf, isContinuing, sessionGenerations } from "./session-continuity";
import { readLastUpdate, startPluginUpdate, watchUpdateFailure } from "./self-update";

export const DODOK_CHANNEL_ID = "dodok";
declare const __DODOK_PLUGIN_VERSION__: string;
declare const __OPENCLAW_SDK_VERSION__: string;
const PLUGIN_VERSION = typeof __DODOK_PLUGIN_VERSION__ === "string" ? __DODOK_PLUGIN_VERSION__ : "0.0.0";
const SDK_VERSION = typeof __OPENCLAW_SDK_VERSION__ === "string" ? __OPENCLAW_SDK_VERSION__ : "unknown";
// 번들(scripts/build.mjs, format esm)에서 import.meta.url 은 dist/index.js 자신이다. 빌드를 CJS 로 바꾸거나
// import.meta 를 define 으로 치환하면 해시가 조용히 사라져 서버는 늘 「빌드를 알 수 없습니다」로 본다
const BUNDLE_SHA256 = computeBundleSha256(import.meta.url);
/** 이 플러그인의 폴더 — 매니페스트가 없으면(소스로 돌림) 모른다 */
const PLUGIN_ROOT = (() => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  return existsSync(join(root, "openclaw.plugin.json")) ? root : undefined;
})();
/**
 * hello 로 서버에 알리는 능력. `threads` 가 없으면 서버는 스레드 런을 PLUGIN_OUTDATED 로 끝내고(스펙 3.2), `control` 이 없으면
 * control.call 을 FORBIDDEN 으로 거절한다(제어 도구 — control-tools.ts). `threadUpdates` 가 없으면 서버는 스레드 소식을,
 * `messageChanges` 가 없으면 고쳐지거나 지워진 글을 싣지 않는다
 */
export const DODOK_BRIDGE_CAPABILITIES: BridgeCapability[] = [
  "run_id_in_outbound",
  "config.set",
  "threads",
  "control",
  "commands",
  "remoteUpdate",
  "threadUpdates",
  "outOfScope",
  "npmUpdate",
  "messageChanges",
  "documents",
  "boardSelfAdd",
  "a2ui",
  "launchdUpdate",
  "updateGuard",
];

/**
 * 브리지 hello — protocol 은 이 번들이 빌드된 브리지 프로토콜(플러그인 npm 배포 D6). npm 판은 서버와 커밋이 다를 수 있어 서버가 이 값으로
 * 어긋남을 알고 그 Gateway 에 남긴다
 */
export function pluginHello(input: {
  gatewayVersion: string;
  remoteUpdate: boolean;
  lastUpdate?: BridgeHello["lastUpdate"];
}): BridgeHello {
  return {
    pluginId: "dodok",
    version: PLUGIN_VERSION,
    sdkVersion: SDK_VERSION,
    gatewayVersion: input.gatewayVersion,
    protocol: BRIDGE_PROTOCOL,
    ...(BUNDLE_SHA256 ? { bundleSha256: BUNDLE_SHA256 } : {}),
    capabilities: DODOK_BRIDGE_CAPABILITIES,
    remoteUpdate: input.remoteUpdate,
    ...(input.lastUpdate ? { lastUpdate: input.lastUpdate } : {}),
  };
}

/**
 * 명령 갈래의 Gateway 명령 게이트(에이전트 명령 C12) — dodok 서버가 이미 멘션 권한·허용 목록(C10)으로 판정했으므로 접근 그룹 없이
 * 허가한다. Gateway 의 commands.ownerAllowFrom 같은 주인 설정은 그대로 Gateway 가 본다(dodok 이 owner 를 사칭하지 않는다)
 */
export const DODOK_COMMAND_INGRESS = {
  useAccessGroups: false,
  allowTextCommands: true,
  hasControlCommand: true,
  modeWhenAccessGroupsOff: "allow",
} as const;

/**
 * ingress 의 conversation(과 direct 면 allowFrom). 핀 SDK 는 `direct` 에 dm 송신자 게이트를 걸어 dmPolicy open 이어도 허용 목록에
 * 와일드카드가 없으면 `dm_policy_not_allowlisted` 로 drop 한다 — 인가는 브리지 토큰이 경계라 와일드카드를 준다. 명령 갈래의 명령 게이트도
 * 이 허용 목록으로 판정해 channel 과 같은 authorized 가 된다(시험이 핀 SDK 로 고정)
 */
export function dodokIngressConversation(conversation: { kind: DodokChatKind; id: string }): {
  conversation: { kind: DodokChatKind; id: string };
  allowFrom?: string[];
} {
  return {
    conversation: { kind: conversation.kind, id: conversation.id },
    ...(conversation.kind === "direct" ? { allowFrom: ["*"] } : {}),
  };
}

/**
 * 인바운드 facts 의 대화를 OpenClaw 에 넘기는 두 자리를 한곳에 — ingress 인자(위)를 내고, 아웃바운드 경로가 같은 ChatType 을 내도록
 * 대화 id → kind 를 적는다(툴 전송마다 세션 항목의 경로 chatType 이 왔다 갔다 하지 않게). dispatchInbound 는 이것 하나로 둘을 받는다
 */
export function routeInboundConversation(
  facts: Pick<DodokInboundFacts, "conversation" | "conversationId">,
): ReturnType<typeof dodokIngressConversation> {
  setConversationChatType(facts.conversationId, facts.conversation.kind);
  return dodokIngressConversation({ kind: facts.conversation.kind, id: facts.conversationId });
}

export type InboundTurnParts = {
  message: { body: string; bodyForAgent: string; rawBody: string; commandBody: string };
  extra: Record<string, unknown>;
  /** 명령 갈래만 — ingress 의 command 게이트 입력 */
  ingressCommand?: typeof DODOK_COMMAND_INGRESS;
};

/**
 * 인바운드 한 턴의 본문·extra(에이전트 명령 스펙 5.4). 명령(delivery.command)이면 본문 넷을 모두 `/<name>[ <args>]` 로 — 채널
 * 머리말·대화 동봉(ChannelPromptContext) 없이 — 두고 Gateway 명령 해석을 켠다. 허용 목록(C10)을 한 번 더 보고 밖이면 던진다(ack 오류).
 * 명령이 아니면 지금처럼 해석을 끈다 — 평범한 글 속 `/model x` 가 지시어로 먹지 않게
 */
export function inboundTurnParts(
  delivery: InboundDeliver,
  opts: { body: string; rawBody: string; systemPrompt?: string; promptContext?: unknown },
): InboundTurnParts {
  const group = opts.systemPrompt ? { GroupSystemPrompt: opts.systemPrompt } : {};
  const command = delivery.command;
  if (command !== undefined) {
    const verdict = checkCommand("openclaw", command.name, command.args);
    if (!verdict.ok) throw new Error(`dodok: blocked command /${command.name} — ${verdict.message}`);
    const text = formatCommandText(command);
    return {
      message: { body: text, bodyForAgent: text, rawBody: text, commandBody: text },
      extra: { ...group },
      ingressCommand: DODOK_COMMAND_INGRESS,
    };
  }
  return {
    message: { body: opts.body, bodyForAgent: opts.body, rawBody: opts.rawBody, commandBody: opts.rawBody },
    extra: {
      CommandInterpretationSuppressed: true,
      ...group,
      ...(opts.promptContext ? { ChannelPromptContext: opts.promptContext } : {}),
    },
  };
}

type ChannelRuntime = PluginRuntime["channel"];

function sectionOf(cfg: OpenClawConfig): unknown {
  return (cfg.channels as Record<string, unknown> | undefined)?.[DODOK_CHANNEL_ID];
}

function logLine(event: string, detail: Record<string, unknown>): string {
  // 스파이크 러너가 Gateway 로그에서 grep 한다 — 한 줄 JSON, 값에 시크릿 없음
  return `dodok:${event} ${JSON.stringify(detail)}`;
}

function pluginLogger(
  log: { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void } | undefined,
): BridgeLogger {
  return {
    info: (m) => (log?.info ?? console.log)(m),
    warn: (m) => (log?.warn ?? console.warn)(m),
    error: (m) => (log?.error ?? console.error)(m),
  };
}

type ReadSessionEntry = (
  agentId: string,
  sessionKey: string,
) => Promise<Parameters<typeof isContinuing>[0]["entry"]>;

/** 세션 항목 읽기 — `runtime.agent.session.getSessionEntryAsync`(설치본 `dist/config-contracts-*.d.ts` PluginRuntime.agent.session) */
const readSessionEntry: ReadSessionEntry = (agentId, sessionKey) =>
  getDodokRuntime().agent.session.getSessionEntryAsync({ agentId, sessionKey });

/**
 * 이 전달이 앞 턴의 세션을 이어 가는지(session-continuity.ts) — 판정 전에 기억을 지운다(이번 턴의 런이 시작돼야 다시 적힌다). 서버가
 * 커서(deliveredUpTo)를 싣지 않았으면 판정할 것이 없다. 세션 항목을 못 읽으면 false(전부 싣는다)
 */
export async function continuingSession(
  delivery: InboundDeliver,
  cfg: OpenClawConfig,
  logger: Pick<BridgeLogger, "warn">,
  read: ReadSessionEntry = readSessionEntry,
): Promise<boolean> {
  const remembered = sessionGenerations.get(delivery.sessionKey);
  sessionGenerations.forget(delivery.sessionKey);
  if (delivery.context.deliveredUpTo === undefined || remembered === undefined) return false;
  try {
    const entry = await read(delivery.agentId, delivery.sessionKey);
    return isContinuing({
      remembered,
      entry,
      cfg,
      sessionKey: delivery.sessionKey,
      chatKind: delivery.dm?.direct ? "direct" : "channel",
      threadId: delivery.threadId,
      now: Date.now(),
    });
  } catch (error) {
    logger.warn(logLine("session-read-error", { deliveryId: delivery.deliveryId, error: String(error) }));
    return false;
  }
}

/** 런이 시작됐을 때 — 코어가 고른 세션의 세대를 적는다. 못 읽으면 적지 않는다(다음 턴은 전부 싣는다) */
export async function rememberSessionGeneration(
  agentId: string,
  sessionKey: string,
  logger: Pick<BridgeLogger, "warn">,
  read: ReadSessionEntry = readSessionEntry,
): Promise<void> {
  try {
    const entry = await read(agentId, sessionKey);
    if (entry?.sessionId) sessionGenerations.remember(sessionKey, generationOf(entry));
  } catch (error) {
    logger.warn(logLine("session-read-error", { sessionKey, error: String(error) }));
  }
}

export async function dispatchInbound(params: {
  delivery: InboundDeliver;
  account: ResolvedDodokAccount;
  channelRuntime: ChannelRuntime;
  bridge: BridgeClient;
  logger: BridgeLogger;
}): Promise<InboundDeliverResult> {
  const { delivery, account, channelRuntime, bridge, logger } = params;
  // 계정 재시작 없이 채널 항목(systemPrompt 등)을 갱신할 수 있게 디스패치마다 현재 설정을 읽는다
  const cfg = getDodokRuntime().config.current() as OpenClawConfig;
  const entry = resolveDodokChannelEntry(sectionOf(cfg), delivery.channelId);
  const systemPrompt = groupSystemPromptFor(delivery, entry.systemPrompt);
  const promptContext = channelPromptContext(delivery);
  const continuing = await continuingSession(delivery, cfg, logger);
  const factsResult = toInboundFacts(delivery, { accountId: account.accountId, continuing });
  if (!factsResult.ok) throw new Error(factsResult.error);
  const facts = factsResult.facts;
  // 막는 명령은 여기서 던진다 — ack 오류(런 없음). 본문은 첨부 알림 줄을 붙인 뒤 다시 만든다(아래)
  inboundTurnParts(delivery, { body: facts.body, rawBody: facts.rawBody });

  const ingress = await resolveStableChannelMessageIngress({
    channelId: DODOK_CHANNEL_ID,
    accountId: account.accountId,
    cfg,
    identity: { key: "sender", entryIdPrefix: "dodok-entry" },
    subject: { stableId: facts.sender.id },
    ...routeInboundConversation(facts),
    contextBinding: {
      agentId: facts.agentId,
      sessionKey: facts.sessionKey,
      messageId: facts.messageId,
      inboundEventKind: "user_request",
    },
    // 인가는 브리지 토큰이 경계다 — 서버가 멘션 라우팅을 끝낸 인바운드만 온다
    dmPolicy: "open",
    groupPolicy: "open",
    // 명령 갈래만 명령 게이트를 연다(C12) — 평범한 글은 게이트 없이(해석도 끈다)
    ...(delivery.command === undefined ? {} : { command: { ...DODOK_COMMAND_INGRESS } }),
  });
  logger.info(
    logLine("ingress", {
      deliveryId: facts.correlation.deliveryId,
      admission: ingress.ingress.admission,
      decision: ingress.ingress.decision,
      sessionKey: facts.sessionKey,
      chatType: facts.conversation.kind,
      // 앞 턴 세션을 이어 가 최근 대화를 지난 턴 뒤 새 글만 실었는지(session-continuity.ts)
      continuing,
      groupSystemPromptChars: systemPrompt?.length ?? 0,
      channelPromptContextItems: promptContext?.length ?? 0,
    }),
  );

  // 브리지 토큰·URL 은 startDodokAccount 가 확인했다
  const origin = bridgeHttpOrigin(account.bridgeUrl!);
  const token = account.token!;
  const save = channelRuntime.media?.saveMediaBuffer ?? getDodokRuntime().channel.media?.saveMediaBuffer;
  const inboundMedia = await prepareInboundMedia(delivery.message.attachments, {
    download: (id, signal) => downloadAttachment({ origin, token, id, ...(signal ? { signal } : {}) }),
    save: async (bytes, mime, name) => {
      if (!save) throw new Error("saveMediaBuffer unavailable");
      return await save(...inboundSaveArgs(bytes, mime, name));
    },
  });
  // fact 에 url 은 넣지 않는다(전사에 남는다). 옛 MediaPath* 필드는 쓰지 않는다
  const media = inboundMedia.facts.length > 0 ? toInboundMediaFacts(inboundMedia.facts) : undefined;
  const body = appendNotes(facts.body, inboundMedia.notes);
  const turn = inboundTurnParts(delivery, {
    body,
    rawBody: facts.rawBody,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(promptContext ? { promptContext } : {}),
  });
  if (delivery.message.attachments.length > 0) {
    // 경로는 싣지 않는다 — 개수와 실패 단계·종류(download:http-404 등)만
    logger.info(
      logLine("inbound-media", {
        deliveryId: facts.correlation.deliveryId,
        images: inboundMedia.facts.filter((f) => f.kind === "image").length,
        files: inboundMedia.facts.filter((f) => f.kind === "document").length,
        notes: inboundMedia.notes.length,
        reasons: inboundMedia.reasons,
      }),
    );
  }

  const ctxPayload = channelRuntime.inbound.buildContext({
    channel: DODOK_CHANNEL_ID,
    accountId: account.accountId,
    messageId: facts.messageId,
    messageIdFull: facts.messageId,
    timestamp: facts.timestamp,
    from: facts.sender.id,
    sender: { id: facts.sender.id, name: facts.sender.name, isBot: facts.sender.isBot },
    conversation: facts.conversation,
    route: facts.route,
    reply: facts.reply,
    message: turn.message,
    ...(media ? { media } : {}),
    channelIngress: ingress,
    // 명령 갈래는 ingress 명령 게이트의 판정을 그대로 넘긴다 — 평범한 글은 넘기지 않는다(해석을 끈다)
    ...(turn.ingressCommand
      ? { access: { commands: { authorized: ingress.commandAccess.authorized } } }
      : {}),
    extra: turn.extra,
  });

  const correlation: OutboundCorrelation = {
    runId: facts.correlation.runId,
    replyToInboundId: facts.correlation.replyToInboundId,
  };
  setCorrelation(facts.sessionKey, correlation);

  // ack 는 먼저 오는 쪽으로 한 번만 정해진다 — 런 시작(runStartCallbacks) 또는 런 없이 끝난 디스패치 결과
  let resolveAck: (result: InboundDeliverResult) => void = () => {};
  let rejectAck: (error: unknown) => void = () => {};
  const ack = new Promise<InboundDeliverResult>((resolve, reject) => {
    resolveAck = resolve;
    rejectAck = reject;
  });

  const dispatch = channelRuntime.inbound
    .dispatch({
      cfg,
      channel: DODOK_CHANNEL_ID,
      accountId: account.accountId,
      route: { agentId: facts.agentId, sessionKey: facts.sessionKey },
      ctxPayload,
      replyPipeline: {},
      replyOptions: {
        // Gateway 런 id 를 우리 런 id 로 맞춘다 — WS 경로(chat/agent 이벤트)와 runId 로 dedupe
        runId: facts.correlation.runId,
        ...runStartCallbacks((runId) => {
          correlation.providerRunId = runId;
          // 코어가 이 턴의 세션을 골랐다 — 그 세대를 적어 다음 턴의 「이어 감」 판정에 쓴다(session-continuity.ts)
          void rememberSessionGeneration(facts.agentId, facts.sessionKey, logger);
          logger.info(logLine("run-start", { deliveryId: facts.correlation.deliveryId, runId }));
          resolveAck(toDeliverResult({ kind: "dispatch" }, runId));
        }),
      },
      ...(facts.botLoopProtection
        ? {
            botLoopProtection: {
              ...facts.botLoopProtection,
              config: entry.botLoopProtection ?? entry.sectionBotLoopProtection,
              defaultsConfig: (cfg.channels as { defaults?: { botLoopProtection?: unknown } } | undefined)
                ?.defaults?.botLoopProtection as never,
              defaultEnabled: true,
            },
          }
        : {}),
      delivery: {
        deliver: async (payload, info) => {
          const text = payload.text ?? "";
          const sources = collectDeliverMediaSources(payload);
          logger.info(
            logLine("deliver", {
              deliveryId: facts.correlation.deliveryId,
              kind: info.kind,
              textLength: text.length,
              payloadKeys: Object.keys(payload),
              media: sources.length,
            }),
          );
          // 미디어만 있는 최종 응답도 보낸다(스펙 5.2 결함). 텍스트도 미디어도 없을 때만 돌아간다
          if (!shouldDeliverFinal(info.kind, text, sources.length)) return;
          const outcome =
            sources.length === 0
              ? { ids: [], failures: [] }
              : // deliver 에는 mediaAccess 가 없다 — 스테이징 경로는 기본 루트 안이다(스파이크 2-9)
                await uploadSources({ account, conversationId: facts.conversationId, sources });
          if (sources.length > 0) {
            logger.info(
              logLine("deliver-media", {
                deliveryId: facts.correlation.deliveryId,
                uploaded: outcome.ids.length,
                failed: outcome.failures.length,
                // 원문은 가린 뒤 로그에만 — 채널 본문에는 고정 사유만 간다
                details: outcome.failures.map((f) => f.detail),
              }),
            );
          }
          // 모델에게 돌려줄 길이 없다 — 성공한 첨부로 보내고 본문 끝에 실패 줄
          const finalText =
            outcome.failures.length > 0 ? appendNotes(text, [deliverFailureLine(outcome.failures)]) : text;
          const built = buildOutboundMessage({
            outboundId: `dodok-reply-${randomUUID()}`,
            conversationId: facts.conversationId,
            agentId: facts.agentId,
            sessionKey: facts.sessionKey,
            ...(facts.threadId ? { threadId: facts.threadId } : {}),
            text: finalText,
            attachmentIds: outcome.ids,
            correlation,
            now: new Date(),
          });
          if (!built.ok) throw new Error(built.error);
          const ack = await bridge.sendOutbound(built.message);
          return { messageIds: [ack.messageId], visibleReplySent: true };
        },
        onError: (error, info) => {
          logger.error(logLine("deliver-error", { kind: info.kind, error: String(error) }));
        },
      },
    })
    .then((result) => {
      logger.info(
        logLine("dispatch-result", {
          deliveryId: facts.correlation.deliveryId,
          admission: result.admission,
          dispatched: result.dispatched,
          routeSessionKey: result.routeSessionKey,
        }),
      );
      resolveAck(toDeliverResult(result.admission));
      return result;
    })
    .catch((error: unknown) => {
      logger.error(
        logLine("dispatch-error", { deliveryId: facts.correlation.deliveryId, error: String(error) }),
      );
      // 런 시작 전 실패면 ack 를 오류(Result ok:false)로 — drop 은 「런 없이 정상 종료」만 뜻한다
      rejectAck(error);
    });
  void dispatch;

  return await ack;
}

async function startDodokAccount(ctx: {
  cfg: OpenClawConfig;
  accountId: string;
  account: ResolvedDodokAccount;
  abortSignal: AbortSignal;
  log?: { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void };
  channelRuntime?: ChannelRuntime;
  setStatus: (next: never) => void;
}): Promise<void> {
  const { account } = ctx;
  if (!account.configured || !account.bridgeUrl || !account.token) {
    throw new Error(`dodok: account "${account.accountId}" is not configured (bridgeUrl, token)`);
  }
  const runtime = getDodokRuntime();
  const channelRuntime = ctx.channelRuntime ?? runtime.channel;
  const logger = pluginLogger(ctx.log);
  const setStatus = ctx.setStatus as (next: Record<string, unknown>) => void;
  setStatus({ accountId: account.accountId, running: true, configured: true, enabled: account.enabled });
  // 원격 업데이트(원격 업데이트 스펙 U1·U5) — 켜짐은 지금 설정에서, 지난 결과는 업데이트 스크립트가 상태 디렉터리에 남긴 파일에서
  const stateDir = resolveStateDir(process.env);
  const remoteUpdateEnabled = () =>
    resolveRemoteUpdate(sectionOf(runtime.config.current() as OpenClawConfig));

  const once = createDeliveryOnce<InboundDeliverResult>();
  const bridge: BridgeClient = createBridgeClient({
    url: account.bridgeUrl,
    token: account.token,
    hello: () => {
      const lastUpdate = readLastUpdate(stateDir);
      return pluginHello({
        gatewayVersion: runtime.version,
        remoteUpdate: remoteUpdateEnabled(),
        ...(lastUpdate ? { lastUpdate } : {}),
      });
    },
    logger,
    handlers: {
      onInbound: (delivery) =>
        once(delivery.deliveryId, () =>
          dispatchInbound({ delivery, account, channelRuntime, bridge, logger }),
        ),
      onConfigSet: (payload) => writeChannelConfig(runtime, payload, logger),
      onReady: () => setStatus({ accountId: account.accountId, running: true, connected: true }),
      onPluginUpdate: async (payload) => {
        const previousAt = readLastUpdate(stateDir)?.at;
        const result = await startPluginUpdate({
          ...payload,
          enabled: remoteUpdateEnabled(),
          bridgeOrigin: bridgeHttpOrigin(account.bridgeUrl!),
          token: account.token!,
          stateDir,
          env: process.env,
          openclawNode: process.execPath,
          gatewayVersion: runtime.version,
          ...(PLUGIN_ROOT ? { pluginRoot: PLUGIN_ROOT } : {}),
          ...(process.argv[1] ? { openclawEntry: process.argv[1] } : {}),
        });
        logger.info(
          result.ok
            ? "dodok: 원격 업데이트를 시작합니다. 곧 Gateway가 다시 시작됩니다"
            : `dodok: 원격 업데이트를 하지 않았습니다(${result.reason}): ${result.message ?? ""}`,
        );
        if (result.ok)
          void watchUpdateFailure({
            stateDir,
            previousAt,
            signal: ctx.abortSignal,
            report: (outcome) => bridge.sendUpdateResult(outcome),
          });
        return result;
      },
    },
  });
  registerBridge(account.accountId, bridge);
  bridge.start();
  try {
    await waitUntilAbort(ctx.abortSignal);
  } finally {
    releaseBridge(account.accountId, bridge);
    await bridge.stop();
    setStatus({ accountId: account.accountId, running: false, connected: false });
  }
}

const dodokConfigSchema = buildChannelConfigSchema(DodokChannelSection as never, {
  uiHints: {
    "accounts.*.bridgeUrl": { label: "dodok bridge URL", help: "wss://<dodok server>/bridge" },
    "accounts.*.token": { label: "dodok bridge token", sensitive: true },
    "channels.*.systemPrompt": { label: "Channel system prompt" },
  },
});

/** Gateway 호스트의 파일을 읽어 서버에 올린다 — 읽기는 호스트 정책(`access`)대로, fs.readFile 직접 금지 */
async function uploadSources(o: {
  account: ResolvedDodokAccount;
  conversationId: string;
  sources: readonly MediaSource[];
  access?: MediaAccess | undefined;
}) {
  const { account, conversationId } = o;
  if (!account.bridgeUrl || !account.token)
    throw new Error(`dodok: account "${account.accountId}" is not configured`);
  const at = { origin: bridgeHttpOrigin(account.bridgeUrl), token: account.token, conversationId };
  const maxBytes = account.mediaMaxBytes;
  return await uploadOutboundMedia(o.sources, {
    load: async (src) => {
      const r = await loadWebMediaRaw(src, loaderOptions(o.access, maxBytes));
      return {
        bytes: r.buffer,
        ...(r.contentType ? { contentType: r.contentType } : {}),
        ...(r.fileName ? { fileName: r.fileName } : {}),
      };
    },
    upload: (bytes, name, mime) => uploadAttachment({ ...at, bytes, name, ...(mime ? { mime } : {}) }),
    maxBytes,
  });
}

const resendIds = createResendIds(() => `dodok-out-${randomUUID()}`);

/** 자동화의 이름 — 코어의 공개된 약속이 아니라서 없으면 이름 없이 보낸다(서버가 글의 첫 줄로 제목을 짓는다) */
async function cronJobName(deps: unknown, jobId: string): Promise<string | undefined> {
  try {
    const cron = (deps as { cron?: { getJob?: (id: string) => unknown } } | undefined)?.cron;
    const job = (await cron?.getJob?.(jobId)) as { name?: unknown } | undefined;
    return typeof job?.name === "string" ? job.name.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

/** 코어가 먼저 보내는 글(`coreSendRoute`) — 그 글을 받을 수 있는지는 서버가 정한다 */
async function sendFromCore(ctx: {
  cfg: OpenClawConfig;
  to: string;
  text: string;
  accountId?: string | null;
  sessionKey?: string;
  threadId?: string | number | null;
  mediaUrl?: string;
  mediaAccess?: MediaAccess;
  deps?: unknown;
}): Promise<{ to: string; messageId: string }> {
  const route = coreSendRoute(ctx);
  if (!route.ok) {
    console.warn(logLine("outbound-refused", { to: ctx.to, error: route.error }));
    throw new Error(route.error);
  }
  const accountId = ctx.accountId ?? DEFAULT_ACCOUNT_ID;
  const bridge = getBridge(accountId);
  if (!bridge) throw new Error("dodok: bridge is not running");
  const { ok: _, channelPost, ...at } = route;
  // 첫 줄의 지시는 자동화의 글에만 있다. 세션으로 보내는 작업에서는 따르지 않고 줄만 뗀다 — 만든 사람이 그 세션으로 정했다
  const { text, session } = at.unprompted === "proactive" ? takeSessionLine(ctx.text) : { text: ctx.text };
  if (session !== undefined && text.trim() === "" && !ctx.mediaUrl)
    throw new Error("dodok: 세션을 고르는 줄만 있고 보낼 글이 없습니다");
  const jobName = channelPost && (await cronJobName(ctx.deps, channelPost.jobId));
  const media = ctx.mediaUrl
    ? await uploadSources({
        // 세대 2 에서 돌 수 있다(ADR 0004) — 계정은 문맥의 cfg 로 푼다
        account: resolveDodokAccount(sectionOf(ctx.cfg), accountId),
        conversationId: at.conversationId,
        sources: [{ src: ctx.mediaUrl }],
        access: ctx.mediaAccess,
      })
    : { ids: [], failures: [] };
  const key = JSON.stringify([accountId, ctx.sessionKey, ctx.to, at.threadId, ctx.text, ctx.mediaUrl]);
  const built = buildOutboundMessage({
    ...at,
    outboundId: resendIds.idFor(key),
    text: media.failures.length > 0 ? appendNotes(text, [deliverFailureLine(media.failures)]) : text,
    attachmentIds: media.ids,
    channelPost: channelPost && {
      ...channelPost,
      ...(jobName ? { jobName } : {}),
      ...(session === undefined ? {} : { session }),
    },
    now: new Date(),
  });
  if (!built.ok) throw new Error(built.error);
  console.info(
    logLine("outbound-send", {
      conversationId: at.conversationId,
      agentId: at.agentId,
      textLength: ctx.text.length,
      media: media.ids.length,
      details: media.failures.map((f) => f.detail),
    }),
  );
  const ack = await bridge.sendOutbound(built.message);
  resendIds.sent(key);
  return { to: ctx.to, messageId: ack.messageId };
}

export const dodokChannelPlugin = createChatChannelPlugin<ResolvedDodokAccount>({
  base: {
    id: DODOK_CHANNEL_ID,
    meta: {
      id: DODOK_CHANNEL_ID,
      label: "dodok",
      selectionLabel: "dodok.chat",
      docsPath: "/channels/dodok",
      blurb: "Agent-native team messenger (dodok.chat) bridge.",
    },
    capabilities: { chatTypes: ["channel"] },
    reload: {
      configPrefixes: ["channels.dodok"],
      // 채널 항목(systemPrompt·requireMention·봇 루프 조정)은 디스패치마다 읽으므로 계정 재시작이 필요 없다
      noopPrefixes: ["channels.dodok.channels"],
    },
    configSchema: dodokConfigSchema,
    config: {
      listAccountIds: (cfg: OpenClawConfig) => listDodokAccountIds(sectionOf(cfg)),
      resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) =>
        resolveDodokAccount(sectionOf(cfg), accountId),
      defaultAccountId: () => DEFAULT_ACCOUNT_ID,
      isConfigured: (account: ResolvedDodokAccount) => account.configured,
      isEnabled: (account: ResolvedDodokAccount) => account.enabled,
      inspectAccount: (cfg: OpenClawConfig, accountId?: string | null) => {
        const account = resolveDodokAccount(sectionOf(cfg), accountId);
        return {
          enabled: account.enabled,
          configured: account.configured,
          tokenStatus: account.token ? "available" : "missing",
        };
      },
    },
    messaging: {
      normalizeTarget: normalizeDodokTarget,
      inferTargetChatType: () => "channel",
      targetResolver: {
        looksLikeId: (raw: string) => parseDodokTarget(raw) !== null,
        hint: "session:<dodok session uuid>, channel:<dodok channel uuid>, channel:<dodok channel uuid>/daily (or /10d, /2w, /3mo)",
      },
      // 돌려준 경로의 키가 코어의 delivery-mirror 전사 자리다 — 채널 키만 돌려주면 스레드 세션의 툴 전송이 채널 세션
      // 전사에 샌다(ADR 0006 「아웃바운드와 delivery-mirror 누수」 절). SDK 기본 precedence 는 replyToId 를 먼저 보는데
      // 우리 replyToId 는 인바운드 메시지 id 라 `:thread:<메시지 id>` 라는 없는 세션으로 가므로 쓰지 않는다
      resolveOutboundSessionRoute: ({ cfg, agentId, accountId, target, currentSessionKey, threadId }) => {
        const parsed = parseDodokTarget(target);
        if (!parsed) return null;
        const routeThreadId = outboundRouteThreadId({ currentSessionKey, threadId });
        // 옛 문맥과 옛 작업은 `channel:<세션 ID>` 를 준다 — 그 세션 안이거나 스레드가 있으면 세션이다
        const toChannel =
          parsed.kind === "channel" &&
          routeThreadId === undefined &&
          conversationIdFromSessionKey(currentSessionKey) !== parsed.id;
        const conversationId = toChannel ? channelPostPeer(parsed.id) : parsed.id;
        const route = buildChannelOutboundSessionRoute({
          cfg,
          agentId,
          channel: DODOK_CHANNEL_ID,
          accountId,
          // peer 는 channel 고정 — `direct` 면 코어가 키를 `agent:<id>:main`(dmScope 기본)으로 만든다. ChatType 만 인바운드를 따른다
          peer: { kind: "channel", id: conversationId },
          chatType: getConversationChatType(conversationId) ?? "channel",
          from: `dodok:${accountId ?? DEFAULT_ACCOUNT_ID}`,
          to: toChannel ? normalizeDodokTarget(target)! : formatDodokTarget(conversationId),
        });
        return buildThreadAwareOutboundSessionRoute({
          route,
          ...(routeThreadId === undefined ? {} : { threadId: routeThreadId }),
          ...(currentSessionKey ? { currentSessionKey } : {}),
          precedence: ["threadId", "currentSession"],
        });
      },
    },
    actions: {
      // 코어가 채널별 스키마 조각을 message 툴에 합친다. TypeBox TSchema 자리에 JSON Schema 를 그대로 넣는다(실측: 모델이 채워 보냄)
      describeMessageTool: () => ({
        actions: ["send"],
        capabilities: [],
        schema: {
          properties: { components: componentsJsonSchema as never },
          actions: ["send"],
          visibility: "current-channel",
        },
      }),
      supportsAction: ({ action }) => action === "send",
      handleAction: async (actionCtx) => {
        const accountId = actionCtx.accountId ?? DEFAULT_ACCOUNT_ID;
        const bridge = getBridge(accountId);
        const sessionKey = actionCtx.sessionKey ?? null;
        const correlation = sessionKey ? getCorrelation(sessionKey) : undefined;
        const sources = collectToolMediaSources(actionCtx.params);
        const built = messageToolSendToOutbound({
          params: actionCtx.params,
          agentId: actionCtx.agentId ?? null,
          sessionKey,
          correlation,
          outboundId: `dodok-tool-${randomUUID()}`,
          now: new Date(),
          hasMedia: sources.length > 0,
        });
        console.info(
          logLine("tool-send", {
            action: actionCtx.action,
            accountId,
            sessionKey,
            agentId: actionCtx.agentId ?? null,
            paramKeys: Object.keys(actionCtx.params),
            hasComponents: actionCtx.params["components"] !== undefined,
            media: sources.length,
            ok: built.ok,
            error: built.ok ? undefined : built.error,
          }),
        );
        if (!built.ok) throw toolInputError(built.error);
        // 스레드의 정본은 세션 키다. 코어가 넘긴 현재 스레드는 대조만 한다 — 어긋나면 코어·우리 중 하나의 가정이 틀렸다
        const currentThreadTs = actionCtx.toolContext?.currentThreadTs;
        if (currentThreadTs && currentThreadTs.toLowerCase() !== (built.message.threadId ?? "")) {
          console.warn(
            logLine("tool-send-thread-mismatch", {
              sessionKey,
              threadId: built.message.threadId ?? null,
              currentThreadTs,
            }),
          );
        }
        if (!bridge) throw new Error(`dodok: account "${accountId}" bridge is not running`);
        if (sources.length > 0) {
          const outcome = await uploadSources({
            // handleAction 은 세대 2 에서 돌 수 있다(ADR 0004) — 계정은 액션 문맥의 cfg 로 푼다
            account: resolveDodokAccount(sectionOf(actionCtx.cfg), accountId),
            conversationId: built.message.conversationId,
            sources,
            access: actionCtx.mediaAccess,
          });
          console.info(
            logLine("tool-send-media", {
              uploaded: outcome.ids.length,
              failed: outcome.failures.length,
              details: outcome.failures.map((f) => f.detail),
            }),
          );
          // 하나라도 실패하면 툴 호출을 실패로 — 모델이 보고 고칠 수 있다. 이미 올린 것은 미묶음으로 남아 서버 정리가 지운다
          if (outcome.failures.length > 0) throw toolInputError(toolFailureMessage(outcome.failures));
          built.message.attachmentIds = outcome.ids;
        }
        const ack = await bridge.sendOutbound(built.message);
        return {
          content: [
            {
              type: "text",
              text: `sent to dodok channel ${built.message.conversationId} (${ack.messageId})`,
            },
          ],
          details: { ok: true, messageId: ack.messageId, channelId: built.message.conversationId },
        };
      },
    },
    gateway: {
      startAccount: async (ctx) => await startDodokAccount(ctx as never),
    },
  },
  threading: {
    // 코어는 글자로 견준다 — 같은 대화를 `channel:<ID>` 로 적어 둔 옛 문맥에서 `session:<ID>` 로 보내면 다른 대화로 본다
    matchesToolContextTarget: ({ target, toolContext }) => {
      const id = parseDodokTarget(target)?.id;
      return (
        id !== undefined &&
        [toolContext.currentMessagingTarget, toolContext.currentChannelId].some(
          (current) => current !== undefined && parseDodokTarget(current)?.id === id,
        )
      );
    },
  },
  outbound: {
    base: { deliveryMode: "direct" },
    attachedResults: {
      channel: DODOK_CHANNEL_ID,
      sendText: async (ctx) => await sendFromCore(ctx),
      sendMedia: async (ctx) => await sendFromCore(ctx),
    },
  },
});
