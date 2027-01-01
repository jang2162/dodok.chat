import { SessionPeriod } from "../automations/session";
import { z } from "zod";
import type { Ack } from "../common";
import { BRIDGE_PROTOCOL, Id, IsoDateTime, TimeZoneName } from "../common";
import { ComponentsV1 } from "../components";
import type { BridgeControlCall, ControlResult } from "../control";
import { DeliverCommand } from "../commands";
import { ATTACHMENT_LIMITS, Attachment, ConversationTitle, ReactionEmoji, RunnerProgram } from "../domain";
import { INBOUND_MESSAGE_CHANGES_MAX, InboundMessageChange } from "../messages/changes";
import { parseDodokSessionKey } from "../session-key";
import { NpmIntegrity } from "../plugin-npm";
import { OutboundMessageSurface, type OutboundSurface, type OutboundSurfaceResult } from "../surfaces";
import {
  GatewayInstall,
  RemoteUpdateAck,
  RemoteUpdateOutcome,
  RemoteUpdateVersion,
  Sha256Hex,
} from "../setup";

export const BridgeCapability = z.enum([
  "agents.list",
  "config.set",
  "typing",
  "run_id_in_outbound",
  "threads",
  "control", // 제어 도구를 등록하고 control.call 을 보낸다 — 없는 플러그인에는 서버가 아무것도 바꾸지 않는다
  "commands", // InboundDeliver.command 를 Gateway 명령으로 넘긴다 — 없는 플러그인에는 서버가 명령을 보내지 않는다(에이전트 명령 C7)
  "remoteUpdate", // plugin.update 에 답한다 — 없는 플러그인에는 단추 대신 설치 한 줄(원격 업데이트 스펙 U8)
  "threadUpdates", // InboundContext.threadUpdates 를 헤더에 그린다 — 없는 플러그인에는 싣지도 커서를 올리지도 않는다(스레드 소식 T5)
  "npmUpdate", // plugin.update 의 npm 갈래({ npm: { version, integrity } })를 안다 — 없는 플러그인에는 서버 tgz 갈래({ sha256 })만(플러그인 npm 배포 D5)
  "outOfScope", // 제어 도구 오류 코드 OUT_OF_SCOPE 를 안다 — 없는 플러그인(옛 ErrorCode 라 ControlResult 파싱이 깨진다)에는 서버가 NOT_FOUND 로 낸다
  "documents", // 문서 도구를 낸다 — 서버가 hello 결과 features 로 documents 를 알린 뒤에만(문서 스펙 6.2)
  "messageChanges", // InboundContext.messageChanges 를 헤더에 그린다 — 없는 플러그인에는 싣지도 커서를 올리지도 않는다(메시지 수정·삭제 5.4)
  "launchdUpdate", // macOS 에서도 업데이트된다(launchd 서비스 밖에서 스크립트를 돌린다) — 지금은 updateGuard 가 가른다
  "updateGuard", // 업데이트가 멈추거나 죽어도 Gateway 를 다시 켠다 — 없는 플러그인의 macOS Gateway 에는 버튼 대신 명령
  "boardSelfAdd", // create_board_items 의 onOwnInitiative 와 InboundContext.boardSelfAdd 를 안다
  "a2ui", // 카드 도구를 낸다 — 서버가 hello 결과 features 로 a2ui 를 알린 뒤에만(A2UI 스펙 5.7)
]);
export type BridgeCapability = z.infer<typeof BridgeCapability>;

export const BridgeHello = z.object({
  pluginId: z.literal("dodok"),
  version: z.string(), // 플러그인 패키지 버전
  sdkVersion: z.string(), // openclaw 패키지 버전
  gatewayVersion: z.string().optional(),
  /** 플러그인이 빌드된 브리지 프로토콜(플러그인 npm 배포 D6) — 서버와 다르면 서버가 거절하고 그 Gateway 에 남긴다. 옛 플러그인은 없다 */
  protocol: z.int().optional(),
  bundleSha256: Sha256Hex.optional(), // 플러그인 번들 파일 sha256 — 읽기 실패·옛 플러그인이면 없다(설정 마법사 결정 5)
  // 모르는 capability 는 버리고 받는다 — 거절하면 새 플러그인이 옛 서버에 못 붙어 서버만 되돌리는 롤백이 막힌다(판정 R1)
  capabilities: z
    .array(z.unknown())
    .transform((caps) =>
      caps.filter((cap): cap is BridgeCapability => BridgeCapability.safeParse(cap).success),
    ),
  /** Gateway 의 dodok 채널 설정 remoteUpdate(기본 true, U1) — 옛 플러그인은 싣지 않는다 */
  remoteUpdate: z.boolean().optional(),
  /** 지난 원격 업데이트의 결과(U5). 꼴이 틀리면 hello 를 거절하지 않고 버린다 */
  lastUpdate: RemoteUpdateOutcome.optional().catch(undefined),
  /** 이 Gateway 의 OpenClaw 를 누가 깔았나 — 모르는 owner 면 버린다(모르는 것으로 본다) */
  install: GatewayInstall.optional().catch(undefined),
});
export type BridgeHello = z.infer<typeof BridgeHello>;
export const BridgeHelloResult = z.object({
  serverVersion: z.string(),
  protocol: z.literal(BRIDGE_PROTOCOL),
  /** 서버가 아는 플러그인 기능(BRIDGE_SERVER_FEATURES) — 옛 플러그인은 지나치고, 옛 서버는 싣지 않는다 */
  features: z.array(z.string()).max(32).optional(),
});
export const BRIDGE_SERVER_FEATURES = [
  "documents",
  "board",
  "boardSelfAdd",
  "a2ui",
  "a2uiForms",
  "a2uiMedia",
  "a2uiCharts",
  "attachmentRead",
  "channelPost",
  "channelPostPeriod",
] as const;
export type BridgeHelloResult = z.infer<typeof BridgeHelloResult>;

export const InboundAuthor = z.object({
  type: z.enum(["user", "agent", "system"]),
  handle: z.string(),
  displayName: z.string(),
});
export type InboundAuthor = z.infer<typeof InboundAuthor>;

const InboundContextMessage = z.object({ author: InboundAuthor, text: z.string(), ts: IsoDateTime });

/** 한 런에 싣는 리액션 수의 상한(InboundContext.reactions) — 서버 reactions/service 가 이 값으로 자른다 */
export const INBOUND_REACTIONS_MAX = 20;
/** InboundReaction.excerpt 의 길이 상한 — 서버가 발췌를 이 안으로 채운다 */
export const REACTION_EXCERPT_MAX = 60;

/** 에이전트가 쓴 메시지에 사람이 단 리액션 하나 — 문구는 formatReactionFacts 가 만든다 */
export const InboundReaction = z.object({
  messageId: Id,
  excerpt: z.string().max(REACTION_EXCERPT_MAX), // 그 메시지의 읽는 글 앞쪽
  emoji: ReactionEmoji,
  by: z.string(), // 단 사람의 핸들(비활성 멤버도 그 핸들)
  at: IsoDateTime,
});
export type InboundReaction = z.infer<typeof InboundReaction>;

/** 한 런에 싣는 스레드 소식의 스레드 수 상한(InboundContext.threadUpdates) — 서버 thread-updates/service 가 이 값으로 자른다 */
export const INBOUND_THREAD_UPDATES_MAX = 5;
/** 스레드 소식 하나에 싣는 최근 답글 수의 상한 */
export const THREAD_UPDATE_REPLIES_MAX = 3;
/** 스레드 소식 답글 본문의 길이 상한 — 서버가 이 안으로 자른다 */
export const THREAD_UPDATE_REPLY_TEXT_MAX = 300;

/**
 * 지난 턴 뒤 그 대화의 스레드 하나에 새로 달린 답글 — 문구는 formatThreadUpdates 가 만든다. 루트 본문은 발췌만 싣고(rootId 로
 * 제어 도구가 그 스레드를 읽는다), 답글은 마지막 THREAD_UPDATE_REPLIES_MAX 개와 새 답글 총수
 */
export const InboundThreadUpdate = z.object({
  rootId: Id,
  rootExcerpt: z.string().max(REACTION_EXCERPT_MAX),
  newReplies: z.int().min(1),
  recent: z
    .array(InboundContextMessage.extend({ text: z.string().max(THREAD_UPDATE_REPLY_TEXT_MAX) }))
    .min(1)
    .max(THREAD_UPDATE_REPLIES_MAX),
});
export type InboundThreadUpdate = z.infer<typeof InboundThreadUpdate>;

/** 한 런에 펼치는 링크한 메시지 수의 상한(InboundContext.linkedMessages) — 링크 찾기(`findMessageLinks`)가 이 수에서 멈춘다 */
export const LINKED_MESSAGES_MAX = 3;
/** LinkedMessage.text 의 길이 상한 — 서버가 이 안으로 자른다 */
export const LINKED_MESSAGE_TEXT_MAX = 4000;
/** LinkedMessage.root.text 의 길이 상한 */
export const LINKED_MESSAGE_ROOT_TEXT_MAX = 1000;
/** LinkedMessage.attachments(이름)의 수 상한 */
export const LINKED_MESSAGE_ATTACHMENTS_MAX = 10;

const LinkedMessageAuthor = z.object({
  type: z.enum(["user", "agent", "system", "automation"]),
  handle: z.string(),
});

/**
 * 트리거 글이 링크한 메시지 하나(메시지 링크 스펙 「에이전트 문맥」) — 서버가 런 주체의 읽기 범위로 펼친다. 문구는 formatLinkedMessages
 * 가 만든다. 스레드 답글이면 threadRootId 와 루트(root)를 싣는다
 */
export const LinkedMessage = z.object({
  messageId: Id,
  channelName: z.string(),
  conversationTitle: z.string(),
  threadRootId: Id.optional(),
  author: LinkedMessageAuthor,
  text: z.string().max(LINKED_MESSAGE_TEXT_MAX), // renderForAgent 결과
  ts: IsoDateTime,
  attachments: z.array(z.string()).max(LINKED_MESSAGE_ATTACHMENTS_MAX), // 이름만
  root: z
    .object({ author: LinkedMessageAuthor, text: z.string().max(LINKED_MESSAGE_ROOT_TEXT_MAX) })
    .optional(),
});
export type LinkedMessage = z.infer<typeof LinkedMessage>;

export const InboundContext = z.object({
  recentMessages: z.array(InboundContextMessage).max(20), // 스레드 런이면 비어 있다 — 채널 대화는 스레드에 싣지 않는다
  /** 스레드 런만. 루트 본문은 서버가 4,000자에서 자른다 */
  thread: z
    .object({
      root: InboundContextMessage.extend({ text: z.string().max(4000) }),
      recentMessages: z.array(InboundContextMessage).max(20),
    })
    .optional(),
  participants: z.array(
    z.object({
      type: z.enum(["user", "agent"]),
      handle: z.string(),
      displayName: z.string(),
      isSelf: z.boolean(),
      /**
       * 그 세션(대화)에만 초대한 에이전트(세션 에이전트 초대 스펙 5.2) — 채널 멤버가 아니다. 헤더 「참여자:」에 `(에이전트, 초대됨)`,
       * 자기 자신이면 세션 초대 줄(formatSessionInviteLine). 선택 필드라 옛 플러그인은 버리고 받는다(표시가 없을 뿐)
       */
      invited: z.boolean().optional(),
    }),
  ),
  relayRules: z.string(), // 사람이 읽는 한 문단
  channelPrompt: z.string().optional(),
  promptOverride: z.string().optional(),
  /** 지난 턴 뒤 이 에이전트의 메시지에 달린 리액션 — 최근 INBOUND_REACTIONS_MAX 개. 없으면 키가 없다 */
  reactions: z.array(InboundReaction).max(INBOUND_REACTIONS_MAX).optional(),
  reactionsOmitted: z.int().min(1).optional(), // 상한 밖으로 밀린 수
  /**
   * 대화 세션 런만 — 지난 턴 뒤 이 대화의 스레드들에 새로 달린 답글(스레드 소식 스펙). 새 답글이 가장 늦게 달린 스레드부터
   * INBOUND_THREAD_UPDATES_MAX 개, 배열 순서는 마지막 답글 오름차순. 없으면 키가 없다. 선택 필드라 옛 플러그인은 버리고 받는다
   */
  threadUpdates: z.array(InboundThreadUpdate).max(INBOUND_THREAD_UPDATES_MAX).optional(),
  threadUpdatesOmitted: z.int().min(1).optional(), // 상한 밖으로 밀린 스레드 수
  /**
   * 그 세션이 이미 받았을 수 있는 글 가운데 지난 턴 뒤 고쳐지거나 지워진 것(메시지 수정·삭제 스펙 5.4) — 최근 INBOUND_MESSAGE_CHANGES_MAX 개.
   * 없으면 키가 없다. 플러그인에는 능력 messageChanges 가 있을 때만 싣는다. 선택 필드라 옛 받는 쪽은 버리고 받는다
   */
  messageChanges: z.array(InboundMessageChange).max(INBOUND_MESSAGE_CHANGES_MAX).optional(),
  messageChangesOmitted: z.int().min(1).optional(), // 상한 밖으로 밀린 수
  /**
   * 트리거 글이 링크한 같은 앱의 메시지(메시지 링크 스펙) — 런 종류 mention·auto_respond·relay 만, 런 주체가 읽을 수 있는 것만. 없으면 키가
   * 없다. 선택 필드라 옛 플러그인은 버리고 받는다(링크 글만 본다)
   */
  linkedMessages: z.array(LinkedMessage).max(LINKED_MESSAGES_MAX).optional(),
  /**
   * 이 채널의 현황판에 시키지 않은 것도 올려도 된다 — 사람이 시킨 실행에만, 받는 쪽이 능력 boardSelfAdd 를 알릴 때만 싣는다. 문구는
   * boardSelfAddFact 가 만든다
   */
  boardSelfAdd: z.enum(["suggest", "add"]).optional(),
  /**
   * 헤더 시각의 시간대 — 워크스페이스 시간대(운영 설정, IANA 정규형). 플러그인 헤더·러너 프롬프트가 formatHeaderTime·formatTimeZoneLine
   * 으로 쓴다. 없으면 UTC. 선택 필드라 옛 플러그인·러너는 버리고 받는다(지금처럼 UTC 로 찍는다)
   */
  timeZone: TimeZoneName.optional(),
  /**
   * 이 세션에 지난번 받아들여진 런이 실은 마지막 글의 시각(서버 agent_sessions.delivered_up_to). 받는 쪽은 세션을 이어 간다고 확신할 때만
   * 이 시각까지의 글과 자기 글을 빼고 「최근 대화(지난 턴 뒤)」로 싣고 스레드 루트를 뺀다(formatConversationBlock) — 앞 턴의 헤더와 자기
   * 답은 이미 그 세션 전사에 있다. 없으면 처음(새 세션·리셋 뒤). 선택 필드라 옛 받는 쪽은 버리고 받는다(지금처럼 전부)
   */
  deliveredUpTo: IsoDateTime.optional(),
  /**
   * 러너만 — 실은 대화에 이 에이전트가 다른 프로그램으로 한 답이 있다(실행 프로그램 스펙 5.4). from 은 그 프로그램, truncated 는 넘기는
   * 개수를 넘어 앞의 글이 빠졌다는 뜻이다. 문구는 턴 사실(buildTurnFacts)이 만든다
   */
  handoff: z
    .object({ from: z.array(RunnerProgram).min(1), truncated: z.literal(true).optional() })
    .optional(),
});
export type InboundContext = z.infer<typeof InboundContext>;

export const InboundSubsession = z.object({
  parentTitle: z.string(),
  delegatorHandle: z.string().optional(),
  depth: z.int().min(1),
});
export type InboundSubsession = z.infer<typeof InboundSubsession>;

export const InboundDeliver = z.object({
  deliveryId: Id,
  // background — 러너 추가 응답 런(백그라운드 작업 스펙 5.5). 러너 run.followup ack 로만 가고 플러그인에는 보내지 않는다
  kind: z.enum(["message", "interaction", "continue", "background"]),
  channelId: Id, // 채널 설정(ConfigSet)·프롬프트 조회 — 채널 단위
  conversationId: Id, // OpenClaw 피어 id(`channel:<id>`)·세션 키의 대화
  conversationTitle: ConversationTitle, // 헤더 `세션:` 줄 — formatSessionLine 으로만 싣는다(사람이 쓴 글이다)
  /** DM 런만 — 헤더 `다이렉트 메시지:` 줄(formatDmLine). 선택 필드라 옛 플러그인도 받는다(DM 줄이 없을 뿐) */
  dm: z
    .object({
      ownerHandle: z.string(),
      /**
       * DM 주인이 그 에이전트가 붙은 Gateway 의 주인일 때만 — 플러그인이 OpenClaw 에 `direct` 로 넘긴다(그러면 에이전트 워크스페이스의
       * MEMORY.md 가 실린다). 없으면 `channel`. 러너는 쓰지 않는다. 선택 필드라 옛 플러그인은 버리고 받는다(지금처럼 `channel`)
       */
      direct: z.literal(true).optional(),
    })
    .optional(),
  /** 그룹 DM(direct) 런만 — 헤더 `그룹 DM:` 줄(formatGroupDmLine). 선택 필드라 옛 플러그인은 버리고 받는다(그 줄이 없을 뿐) */
  groupDm: z.literal(true).optional(),
  /** 비공개 채널 런만 — 헤더 `비공개 채널:` 줄(formatPrivateChannelLine). 선택 필드라 옛 플러그인은 버리고 받는다(그 줄이 없을 뿐) */
  privateChannel: z.literal(true).optional(),
  /**
   * 일반 채널 런만 — 채널 이름. 플러그인이 OpenClaw 대화 라벨(`#<이름> · <세션 제목>`, 모델이 보는 group_subject·conversation_label)에
   * 쓴다. 사람이 쓴 글이라 받는 쪽이 foldHeaderText 로 접는다. 선택 필드라 옛 플러그인은 버리고 받는다(라벨이 세션 제목만일 뿐)
   */
  channelName: z.string().optional(),
  /**
   * 서브세션 대화의 런만 — 헤더 `서브세션:` 줄(formatSubsessionLine). parentTitle 은 본 세션 제목, delegatorHandle 은 맡긴 에이전트
   * (사람이 연 서브세션이면 없다). 선택 필드라 옛 플러그인·러너는 버리고 받는다(그 줄이 없을 뿐)
   */
  subsession: InboundSubsession.optional(),
  agentId: z.string(), // providerAgentId (OpenClaw agentId)
  sessionKey: z.string(), // dodokSessionKey(agentId, conversationId, threadId)
  threadId: Id.optional(), // 스레드 루트 id — threadMatchesSessionKey 로 키와 대조한다
  runId: Id, // 우리 런 id
  message: z.object({
    id: Id,
    author: InboundAuthor,
    text: z.string(), // renderForAgent 결과 (@handle 평문)
    attachments: z.array(Attachment).max(ATTACHMENT_LIMITS.perMessage),
    ts: IsoDateTime,
  }),
  context: InboundContext,
  /**
   * 명령 런만(에이전트 명령 스펙 5.2) — 받는 쪽은 머리말·대화 동봉 없이 `/<name>[ <args>]` 만 넘긴다. 선택 필드라 옛 플러그인·러너는
   * 버리고 받으므로 서버는 능력 commands 가 있을 때만 싣는다
   */
  command: DeliverCommand.optional(),
  options: z
    .object({ queueMode: z.enum(["steer", "followup", "collect", "interrupt"]).optional() })
    .default({}),
});
export type InboundDeliver = z.infer<typeof InboundDeliver>;
export const InboundDeliverResult = z.object({
  admission: z.enum(["dispatch", "drop"]), // 계획서 10장 #14 — drop 은 런 없이 끝났다는 뜻(봇 루프 보호 등)
  reason: z.string().optional(), // drop 사유 (예: "bot-loop-protection")
  providerRunId: z.string().optional(), // ADR 0002 4.3: 값은 우리 runId 와 같다(replyOptions.runId)
});
export type InboundDeliverResult = z.infer<typeof InboundDeliverResult>;

export const ConfigSet = z.object({
  channelId: Id,
  config: z.object({ requireMention: z.boolean().optional(), systemPrompt: z.string().optional() }),
});
export type ConfigSet = z.infer<typeof ConfigSet>;
export const ConfigSetResult = z.object({ applied: z.enum(["live", "restart_required"]) });
export type ConfigSetResult = z.infer<typeof ConfigSetResult>;

/**
 * 먼저 보내는 글을 채널로 보냈다(`--to channel:<채널 ID>`) — 어느 세션에 올릴지는 서버가 정한다. 이때 `conversationId` 는 채널 id 다. 작업의
 * id 와 이름은 플러그인이 적는 값이라 글을 모으고 제목을 짓는 데만 쓴다
 */
export const ChannelPost = z.object({
  /** 하루의 글을 세션 하나에(`/daily`) — 아니면 실행마다 새 세션 */
  daily: z.boolean(),
  /** 이 기간의 글을 세션 하나에(`/2w`). `channelPostPeriod` 를 모르는 서버는 버려서 실행마다 새 세션이 되므로 보내지 않는다 */
  period: SessionPeriod.optional(),
  jobId: z.string().min(1).max(128),
  /** 실행 하나의 글이 여러 번에 나눠 와도(첨부 둘 등) 한 세션에 모은다 */
  runId: z.string().min(1).max(128).optional(),
  jobName: z.string().max(200).optional(),
  /** 에이전트가 글의 첫 줄에 적은 세션(`[[dodok session: …]]`) — 제목이나 `session:<세션 ID>`. 그 줄은 text 에서 이미 뗐다 */
  session: z.string().max(500).optional(),
});
export type ChannelPost = z.infer<typeof ChannelPost>;

const OutboundMessageBase = z.object({
  outboundId: z.string().min(1).max(128), // 중복 제거 키 (messages.external_id)
  conversationId: Id, // 채널은 서버가 대화에서 찾는다
  agentId: z.string(), // providerAgentId
  sessionKey: z.string(),
  threadId: Id.optional(), // 스레드 세션에서 보낸 것이면 그 루트 id
  runId: Id.optional(), // 인바운드에서 받은 우리 런 id
  providerRunId: z.string().optional(),
  replyToInboundId: Id.optional(), // InboundDeliver.message.id
  text: z.string().max(100_000), // 평문 (@handle) — 서버가 tokenize
  components: ComponentsV1.optional(),
  surface: OutboundMessageSurface.optional(),
  /** 브리지 HTTP 로 먼저 올린 첨부 id(스펙 3장 2). 이름·크기·MIME 은 서버 기록이 정본이다 */
  attachmentIds: z.array(Id).max(ATTACHMENT_LIMITS.perMessage).default([]),
  /**
   * 실행의 답이 아닌 글. `late` 는 그 대화에서 시작한 일이 뒤늦게 낸 글, `proactive` 는 사람이 부르지 않은 글(OpenClaw 자동화의 announce)이다.
   * 서버는 그때 돌고 있는 실행에 붙이지 않는다. 플러그인이 적는 값이라 권한으로 쓰지 않는다 — 받는 곳은 서버가 정한다
   */
  unprompted: z.enum(["late", "proactive"]).optional(),
  /** `unprompted: "proactive"` 일 때만 본다. 옛 서버는 버리고 conversationId 를 세션으로 읽어 거절한다 */
  channelPost: ChannelPost.optional(),
  ts: IsoDateTime,
});
/** 카드 하나에 형식 하나, 카드에는 본문 글이 있어야 한다 — 옛 웹·푸시·검색은 글만 본다(A2UI 스펙 A8) */
export const OutboundMessage = OutboundMessageBase.refine((m) => !(m.components && m.surface), {
  message: "components와 surface는 함께 보낼 수 없습니다",
  path: ["surface"],
}).refine((m) => !m.surface || m.text.trim() !== "", {
  message: "카드에는 본문 글이 필요합니다",
  path: ["text"],
});
export type OutboundMessage = z.infer<typeof OutboundMessage>;

/** 세션 키의 스레드 접미사와 threadId 가 같은가(둘 다 없으면 참). 서버·플러그인이 같이 쓴다 */
export function threadMatchesSessionKey(sessionKey: string, threadId: string | undefined): boolean {
  const parsed = parseDodokSessionKey(sessionKey);
  // 우리 모양이 아닌 키는 스레드인지 알 수 없으므로 맞다고 하지 않는다
  if (!parsed) return false;
  return parsed.threadRootId === threadId?.toLowerCase();
}

/**
 * 에이전트 헤더의 `세션: <제목>` 줄 — 플러그인 헤더(`packages/openclaw-plugin/src/context.ts`)와 러너 턴 사실(`runner/prompt.ts`)이 같이 쓴다.
 * 제목은 사람이 쓴 글이라 헤더 안에서 줄을 바꾸지 못하게 한 줄로 접는다 — 줄바꿈이 남으면 제목에 쓴 `---`·`참여자:` 가 헤더의 끝이나
 * 서버가 붙인 사실처럼 읽힌다. 줄 경계(제어 문자·U+2028/2029 포함)는 공백 하나로, 보이지 않는 서식 글자는 지운다
 */
export function formatSessionLine(title: string): string {
  const line = foldHeaderText(title);
  return `세션: ${line === "" ? "새 세션" : line}`;
}

/**
 * 에이전트 헤더의 `서브세션:` 줄 — 플러그인 헤더와 러너 턴 사실이 세션 줄 다음에 싣는다. 본 세션 제목과 핸들은 세션 줄과 같은 규칙으로
 * 한 줄로 접는다. 위임자가 없으면(사람이 연 서브세션) 맡긴 에이전트 부분을 뺀다
 */
export function formatSubsessionLine(s: InboundSubsession): string {
  const parent = foldHeaderText(s.parentTitle);
  const delegator =
    s.delegatorHandle === undefined ? "" : ` · 맡긴 에이전트 @${foldHeaderText(s.delegatorHandle)}`;
  return `서브세션: 본 세션 「${parent === "" ? "새 세션" : parent}」${delegator} · 끝나면 close_subsession 으로 결과를 보고한다`;
}

/** 헤더 시각을 찍을 시간대 — 이름이 없거나 Intl 이 모르면 UTC. 바깥에서 온 이름이라 헤더 전체를 던지게 두지 않는다 */
function headerTimeZone(timeZone: string | undefined): string {
  if (timeZone === undefined) return "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

/**
 * 헤더 시각 `HH:MM`(24시간) — 플러그인 헤더와 러너 프롬프트·턴 사실의 최근 대화·스레드·스레드 소식·링크한 메시지가 같이 쓴다.
 * 시간대는 `InboundContext.timeZone`. 어느 시간대인지는 formatTimeZoneLine 줄이 밝힌다
 */
export function formatHeaderTime(iso: string, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: headerTimeZone(timeZone),
  }).format(new Date(iso));
}

/**
 * 헤더의 `시각 기준:` 줄 — 헤더 시각(formatHeaderTime)이 어느 시간대인지 밝힌다. 오프셋은 `atIso`(트리거 메시지 시각)에서 잰다 —
 * 서머타임이 있는 시간대는 날짜에 따라 다르다. UTC 면 오프셋을 붙이지 않는다
 */
export function formatTimeZoneLine(timeZone: string | undefined, atIso: string): string {
  const tz = headerTimeZone(timeZone);
  if (tz === "UTC") return "시각 기준: UTC";
  const name =
    new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
      .formatToParts(new Date(atIso))
      .find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  // longOffset 은 `GMT+09:00`·`GMT-04:00`, 오프셋 0 이면 `GMT` 다. 빼기는 U+2212 로 올 수도 있어 ASCII 로 맞춘다
  // (이 Node(24) 의 longOffset 은 ASCII 를 낸다 — 다른 엔진 대비라 시험이 덮지 않는다)
  const offset = name.replace(/^GMT/, "").replace("\u2212", "-");
  return `시각 기준: ${tz} (UTC${offset === "" ? "+00:00" : offset})`;
}

type ContextLineMessage = InboundContext["recentMessages"][number];

/** 이어 간 세션에서 앞 턴 뒤 새 글이 없을 때의 문구 — 블록을 빼지 않는다(모델이 「빠졌다」와 「없다」를 가르게) */
export const NO_NEW_MESSAGES_NOTE = "(지난 턴 뒤 새 글 없음)";

/**
 * 헤더의 대화 블록 — 대화 세션은 「최근 대화」, 스레드 세션은 「스레드 루트」·「스레드 최근」(채널 최근 대화는 싣지 않는다 — 스레드 스펙
 * 2.3). 플러그인 헤더와 러너 프롬프트가 같이 쓴다. `continuing` 은 받는 쪽이 「그 세션 전사를 이어 간다」고 확신할 때만 true —
 * 그때 서버가 `deliveredUpTo` 를 실었으면 그 시각까지의 글과 자기(isSelf 에이전트) 글을 빼고 스레드 루트도 뺀다(앞 턴의 헤더·자기 답이
 * 이미 전사에 있다). 둘 중 하나라도 없으면 전부 싣는다(첫 턴·리셋 뒤·옛 서버)
 */
export function formatConversationBlock(
  context: Pick<InboundContext, "recentMessages" | "thread" | "participants" | "deliveredUpTo">,
  opts: { continuing: boolean; line: (m: ContextLineMessage) => string },
): string[] {
  const since =
    opts.continuing && context.deliveredUpTo !== undefined ? Date.parse(context.deliveredUpTo) : undefined;
  const self = context.participants.find((p) => p.isSelf);
  const fresh = (msgs: readonly ContextLineMessage[]) =>
    since === undefined
      ? msgs
      : msgs.filter(
          (m) =>
            Date.parse(m.ts) > since &&
            !(self !== undefined && m.author.type === "agent" && m.author.handle === self.handle),
        );
  const block = (title: string, msgs: readonly ContextLineMessage[]): string[] => {
    const kept = fresh(msgs);
    if (since === undefined) return kept.length > 0 ? [`${title}:`, ...kept.map(opts.line)] : [];
    return kept.length > 0
      ? [`${title}(지난 턴 뒤):`, ...kept.map(opts.line)]
      : [`${title}: ${NO_NEW_MESSAGES_NOTE}`];
  };
  const thread = context.thread;
  if (thread) {
    return [
      ...(since === undefined ? [`스레드 루트: ${opts.line(thread.root)}`] : []),
      ...block("스레드 최근", thread.recentMessages),
    ];
  }
  return block("최근 대화", context.recentMessages);
}

/**
 * 에이전트 헤더의 DM 줄(에이전트 DM 계획 PD8) — 플러그인 헤더와 러너 턴 사실이 `[dodok context]` 줄 바로 다음, 세션 줄 앞에 싣는다.
 * 조사를 「님과」로 고정해 핸들의 받침을 가리지 않는다. 핸들은 세션 제목과 같은 규칙으로 한 줄로 접는다(`formatSessionLine` 주석)
 */
export function formatDmLine(
  ownerHandle: string,
  /**
   * 그 런의 참여자 — 그 세션에 초대한 에이전트(`invited`)가 있으면 1:1 이 아니라고 밝힌다(세션 에이전트 초대 I17). wire 필드를 더하지 않고
   * 참여자 줄과 같은 값으로 가른다. 넘기지 않으면 1:1
   */
  participants: InboundContext["participants"] = [],
): string {
  const owner = `@${foldHeaderText(ownerHandle)}`;
  return participants.some((p) => p.invited)
    ? `다이렉트 메시지: ${owner} 님의 DM — 이 세션에는 초대한 에이전트도 있습니다`
    : `다이렉트 메시지: ${owner} 님과 1:1`;
}

/**
 * 에이전트 헤더의 그룹 DM 줄(사람 간 DM 계획 PH12) — DM 줄과 같은 자리(`[dodok context]` 줄 바로 다음, 세션 줄 앞)에 싣는다. 채널처럼 보이는
 * 자리가 참여자만 보는 대화임을 밝힌다 — 참여자는 그 아래 `참여자:` 줄이 말한다
 */
export function formatGroupDmLine(): string {
  return "그룹 DM: 참여자만 보는 대화";
}

/** 에이전트 헤더의 비공개 채널 줄 — 그룹 DM 줄과 같은 자리. 도구는 다른 자리에서 이 채널을 읽지 못하게 막지만 에이전트의 기억과 파일은 막지 못한다 */
export function formatPrivateChannelLine(): string {
  return "비공개 채널: 초대한 사람만 보는 대화입니다. 이 채널의 이름과 내용을 다른 대화에 옮기지 마세요.";
}

/**
 * 에이전트 헤더 「참여자:」 줄의 한 사람 — 플러그인 헤더와 러너 턴 사실이 같이 쓴다. 그 세션에만 초대한 에이전트는 `초대됨` 을 붙인다
 * (세션 에이전트 초대 스펙 5.2)
 */
export function formatParticipantLabel(p: InboundContext["participants"][number]): string {
  const marks = [
    p.type === "user" ? "사람" : "에이전트",
    ...(p.isSelf ? ["나"] : []),
    ...(p.invited ? ["초대됨"] : []),
  ];
  return `@${p.handle}(${marks.join(", ")})`;
}

/**
 * 초대받은 에이전트 자신의 헤더에 세션 줄 바로 다음 싣는 줄(세션 에이전트 초대 스펙 5.2) — 그 에이전트는 채널 멤버가 아니라 그 세션에만
 * 불렸다. 참여자 가운데 자기 자신(isSelf)이 invited 일 때만 — 아니면 null
 */
export function formatSessionInviteLine(
  participants: InboundContext["participants"],
  /** 그 세션이 있는 자리 — DM·그룹 DM 에도 초대한다(I14). 기본은 채널 */
  place: "channel" | "dm" | "groupDm" = "channel",
): string | null {
  const where = place === "dm" ? "DM" : place === "groupDm" ? "그룹 DM" : "채널";
  return participants.some((p) => p.isSelf && p.invited)
    ? `세션 초대: 이 세션에만 초대됐습니다 — 이 ${where}${josaUi(where)} 다른 세션에서는 불리지 않습니다.`
    : null;
}

/** 「이 채널의」·「이 DM 의」 — 라틴 글자로 끝나는 자리는 띄어 쓴다(문서 관례) */
function josaUi(where: string): string {
  return /[A-Za-z]$/.test(where) ? " 의" : "의";
}

/** 사람이 쓴 글을 헤더 한 줄로 접는다 — `formatSessionLine` 주석의 까닭. 링크한 메시지의 머리 줄도 쓴다 */
export function foldHeaderText(text: string): string {
  return text
    .replace(/\p{Cf}/gu, "")
    .replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim();
}

/** 서버 → 플러그인 원격 업데이트(U5) — sha256 은 서버가 품은 플러그인 tgz 파일의 해시. 받은 파일이 이것과 같을 때만 설치한다 */
/**
 * 서버 → 플러그인 업데이트(원격 업데이트 U2, 플러그인 npm 배포 D3·D7) — sha256 갈래는 서버가 품은 tgz, npm 갈래는 registry.npmjs.org 의 그
 * 판을 서버가 준 무결성으로 대조해 깐다. npm 갈래는 능력 npmUpdate 가 있는 플러그인에만 보낸다
 */
export const PluginUpdate = z.union([
  z.object({ sha256: Sha256Hex }),
  z.object({ npm: z.object({ version: RemoteUpdateVersion, integrity: NpmIntegrity }) }),
]);
export type PluginUpdate = z.infer<typeof PluginUpdate>;
export const PluginUpdateResult = RemoteUpdateAck;
export type PluginUpdateResult = RemoteUpdateAck;

export const BridgeStatus = z.object({
  gateway: z.enum(["connected", "reconnecting", "down"]),
  queueDepth: z.int().min(0),
});
export type BridgeStatus = z.infer<typeof BridgeStatus>;

export interface BridgeClientToServerEvents {
  // 플러그인 → 서버
  hello: (p: BridgeHello, ack: Ack<BridgeHelloResult>) => void;
  // surfaceId 는 카드를 보냈을 때만
  "outbound.message": (p: OutboundMessage, ack: Ack<{ messageId: Id; surfaceId?: string }>) => void;
  "outbound.surface": (p: OutboundSurface, ack: Ack<OutboundSurfaceResult>) => void;
  "outbound.typing": (p: { channelId: Id; agentId: string }) => void;
  status: (p: BridgeStatus) => void;
  "control.call": (p: BridgeControlCall, ack: (r: ControlResult) => void) => void;
  /** Gateway 가 내려가지 않은 채 실패한 plugin.update 의 결과 — 내려갔다 올라오면 hello 의 lastUpdate 로 온다. 옛 서버는 지나친다 */
  "plugin.update.result": (p: RemoteUpdateOutcome) => void;
}
export interface BridgeServerToClientEvents {
  // 서버 → 플러그인
  "inbound.deliver": (p: InboundDeliver, ack: Ack<InboundDeliverResult>) => void;
  "config.set": (p: ConfigSet, ack: Ack<ConfigSetResult>) => void;
  "agents.list": (
    p: Record<string, never>,
    ack: Ack<{ agents: Array<{ agentId: string; name?: string }> }>,
  ) => void;
  "system.notice": (p: { reason: "replaced" | "shutdown"; message: string }) => void;
  "plugin.update": (p: PluginUpdate, ack: Ack<PluginUpdateResult>) => void;
}

/** 브리지 HTTP 첨부 경로와 헤더(스펙 3장 5). 인증은 `Authorization: Bearer <브리지 토큰>` */
export const BRIDGE_ATTACHMENTS_PATH = "/bridge/attachments";
export const BRIDGE_ATTACHMENT_HEADERS = {
  fileName: "x-dodok-file-name",
  conversationId: "x-dodok-conversation-id", // 서버가 그 대화의 채널로 묶는다
} as const;
