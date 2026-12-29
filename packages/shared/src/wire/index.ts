import { z } from "zod";
import type { Ack } from "../common";
import { Id } from "../common";
import {
  AgentSettingsEntry,
  type ConversationAgentSettings,
  type InvitedAgent,
  MAX_INVITED_AGENTS,
} from "../conversations";
import {
  ATTACHMENT_LIMITS,
  Approval,
  ApprovalDecision,
  BACKGROUND_TASKS_MAX,
  BackgroundTask,
  type Channel,
  type ChannelMember,
  type Conversation,
  Message,
  NewConversation,
  ReactionEmoji,
  RunState,
} from "../domain";
import { RunEvent } from "../events";
import type { Person } from "../members";
import type { OpsEvent, OpsUnacked } from "../ops";
import type { MyStatus, PresenceEntry } from "../profile";
import type { PushPayload } from "../push";
import type { ChannelActivity, ConversationRead, ConversationReadUpdate } from "../reads";
import type { SetupStatus } from "../setup";
import type { SessionLayout } from "../session-layout";
import type { SidebarLayout } from "../sidebar";
import type { SurfaceAction } from "../surfaces";
import type { ChannelWork } from "../work";

/** 한 대화의 그 러너 세션 몫 백그라운드 작업 전체(백그라운드 작업 스펙 5.5) — 받은 쪽은 대화마다 바꿔 끼운다 */
export const ConversationBackgroundTasks = z.object({
  conversationId: Id,
  // 러너가 끊겨 있으면 false — 웹은 줄을 흐리게 하고 「종료」를 뺀다
  runnerConnected: z.boolean(),
  // agentId 는 서버가 붙인다 — 프로그램을 바꾸기 전에 그 에이전트의 작업만 센다. 옛 서버는 싣지 않는다
  tasks: z.array(BackgroundTask.extend({ agentId: Id.optional() })).max(BACKGROUND_TASKS_MAX),
});
export type ConversationBackgroundTasks = z.infer<typeof ConversationBackgroundTasks>;

// ── 클라이언트 → 서버 (ack 있음) ──
export const ChannelSubscribe = z.object({ channelId: Id, lastSeq: z.int().min(0).optional() });
export type ChannelSubscribe = z.infer<typeof ChannelSubscribe>;
export const ChannelSubscribeResult = z.object({
  // 처음 구독(lastSeq 없음)은 빈 목록 — 세션의 첫 페이지는 대화 REST 로 받는다(채널 세션 계획 판정 PS5).
  // lastSeq 재동기화는 그 뒤의 채널 전체(모든 세션·스레드 답글), 최대 200개 — 웹이 conversationId 로 나눈다
  messages: z.array(Message),
  hasMore: z.boolean(),
  // 읽은 순간 그 채널의 마지막 seq — 웹의 빈틈 커서가 여기서 시작하고, hasMore 로 버린 뒤에도 여기로 맞춘다
  latestSeq: z.int().min(0),
  activeRuns: z.array(RunState), // 종료되지 않은 런
  pendingApprovals: z.array(Approval),
  // lastSeq 재동기화만 — messages 의 답글이 가리키는 루트 중 messages 에 없는 것(최신 threadSummary 를 실었다).
  // 끊긴 사이 발행된 루트 message.updated 를 소켓이 못 받았으므로 웹은 이것으로 칩을 고친다
  threadRoots: z.array(Message).optional(),
  // 그 채널 대화들의 백그라운드 작업 지금 값 — 옛 서버는 싣지 않는다
  tasks: z.array(ConversationBackgroundTasks).default([]),
});
export type ChannelSubscribeResult = z.infer<typeof ChannelSubscribeResult>;

export const MessageSend = z
  .object({
    channelId: Id,
    clientMsgId: z.string().min(1).max(64),
    bodyMd: z.string().max(100_000), // 토큰 본문. 첨부가 있으면 비어도 된다
    attachments: z.array(Id).max(ATTACHMENT_LIMITS.perMessage).optional(), // 업로드 API로 먼저 올린 첨부 id
    replyTo: Id.optional(),
    threadRootId: Id.optional(), // 답글을 가리키면 서버가 VALIDATION 으로 거절한다 — 웹이 루트를 보낸다
    // 스레드 답글을 채널 타임라인에도 — true 1·false 0, 없으면(옛 웹) 서버가 정한다(서로 다른 에이전트 멘션 ≥ 2). 스레드 답글이 아니면 무시
    alsoInChannel: z.boolean().optional(),
    // 둘 중 정확히 하나 — 그 채널의 세션(스레드 답글이면 루트의 세션과 같아야 한다), 또는 서버가 만들 새 세션
    conversationId: Id.optional(),
    newConversation: NewConversation.optional(),
    // 새 세션 창에서 바꾼 러너 에이전트 설정(세션 설정 스펙 S11) — newConversation 과 함께일 때만, 에이전트마다 한 번
    agentSettings: z.array(AgentSettingsEntry).max(8).optional(),
    // 새 세션 창에서 고른 세션 초대(세션 에이전트 초대 스펙 I20) — newConversation 과 함께일 때만, 겹침 없이 한 세션의 상한까지. 옛 서버는
    // 버리고 받는다(초대 없이 세션만 생긴다)
    invitedAgentIds: z.array(Id).max(MAX_INVITED_AGENTS).optional(),
  })
  .refine((v) => v.bodyMd.trim() !== "" || (v.attachments?.length ?? 0) > 0, {
    message: "본문이나 첨부 중 하나는 있어야 합니다",
    path: ["bodyMd"],
  })
  .refine((v) => (v.conversationId === undefined) !== (v.newConversation === undefined), {
    message: "conversationId와 newConversation 중 하나만 있어야 합니다",
    path: ["conversationId"],
  })
  .refine((v) => v.agentSettings === undefined || v.newConversation !== undefined, {
    message: "agentSettings 는 newConversation 과 함께일 때만",
    path: ["agentSettings"],
  })
  .refine(
    (v) =>
      v.agentSettings === undefined ||
      new Set(v.agentSettings.map((s) => s.agentId)).size === v.agentSettings.length,
    { message: "agentSettings의 agentId가 중복되었습니다", path: ["agentSettings"] },
  )
  .refine((v) => v.invitedAgentIds === undefined || v.newConversation !== undefined, {
    message: "invitedAgentIds 는 newConversation 과 함께일 때만",
    path: ["invitedAgentIds"],
  })
  .refine(
    (v) => v.invitedAgentIds === undefined || new Set(v.invitedAgentIds).size === v.invitedAgentIds.length,
    { message: "invitedAgentIds가 중복되었습니다", path: ["invitedAgentIds"] },
  );
export type MessageSend = z.infer<typeof MessageSend>;

export const RunAbort = z.object({ runId: Id });
export type RunAbort = z.infer<typeof RunAbort>;

/** 런 카드의 「종료」 — 권한은 그 런의 run.abort 와 같다(백그라운드 작업 스펙 9장) */
export const TaskStop = z.object({ runId: Id, taskId: z.string().min(1).max(128) });
export type TaskStop = z.infer<typeof TaskStop>;

export const RunEventsReplay = z.object({ runId: Id, afterSeq: z.int().min(0).default(0) });
export type RunEventsReplay = z.infer<typeof RunEventsReplay>;
export const RunEventsReplayResult = z.object({ events: z.array(RunEvent), run: RunState });
export type RunEventsReplayResult = z.infer<typeof RunEventsReplayResult>;

export const ComponentInteract = z.object({
  messageId: Id,
  componentId: z.string(),
  blockId: z.string().optional(),
  itemId: z.string(),
  values: z.record(z.string(), z.unknown()),
});
export type ComponentInteract = z.infer<typeof ComponentInteract>;

// 서버가 그 승인의 allowedDecisions 안인지 먼저 검증한 뒤에만 Gateway 로 보낸다(스파이크 4.4).
// note 는 Gateway 가 받지 않는다 — 두지 않는다.
export const ApprovalResolve = z.object({ approvalId: Id, decision: ApprovalDecision });
export type ApprovalResolve = z.infer<typeof ApprovalResolve>;

// 입력 중 표시는 그 세션에서만 보인다(채널 세션 계획 판정 PS7) — 새 세션 창(아직 대화가 없다)은 보내지 않는다
export const Typing = z.object({ channelId: Id, conversationId: Id });
export type Typing = z.infer<typeof Typing>;

// 이 소켓의 탭이 보이는가·어느 채널의 어느 세션을 보고 있는가 — 서버가 「보고 있으면 푸시 안 보냄」에 쓴다(스펙 5.3)
export const PresenceUpdate = z.object({
  visible: z.boolean(),
  channelId: Id.optional(),
  conversationId: Id.optional(),
});
export type PresenceUpdate = z.infer<typeof PresenceUpdate>;

/** 켜기/끄기 — 토글이 아니다. 두 번 보내도 결과가 같다 */
export const ReactionSet = z.object({ messageId: Id, emoji: ReactionEmoji, on: z.boolean() });
export type ReactionSet = z.infer<typeof ReactionSet>;

export interface ClientToServerEvents {
  "channel.subscribe": (p: ChannelSubscribe, ack: Ack<ChannelSubscribeResult>) => void;
  "channel.unsubscribe": (p: { channelId: Id }, ack: Ack<null>) => void;
  // conversation 은 newConversation 으로 보냈을 때만 — 서버가 만든 그 메시지의 세션(재전송이면 처음 만든 세션)
  "message.send": (p: MessageSend, ack: Ack<{ message: Message; conversation?: Conversation }>) => void;
  "run.abort": (p: RunAbort, ack: Ack<null>) => void;
  "task.stop": (p: TaskStop, ack: Ack<null>) => void;
  "run.events.replay": (p: RunEventsReplay, ack: Ack<RunEventsReplayResult>) => void;
  "component.interact": (p: ComponentInteract, ack: Ack<{ interactionId: Id }>) => void;
  "surface.action": (p: SurfaceAction, ack: Ack<{ interactionId: Id }>) => void;
  "approval.resolve": (p: ApprovalResolve, ack: Ack<null>) => void;
  "reaction.set": (p: ReactionSet, ack: Ack<null>) => void;
  typing: (p: Typing) => void; // ack 없음, 클라이언트가 3초 스로틀
  "presence.update": (p: PresenceUpdate) => void; // ack 없음
  "conversation.read": (p: ConversationRead, ack: Ack<{ lastReadSeq: number }>) => void; // ack 은 저장된(커지기만 하는) 읽음 위치
}

// ── 서버 → 클라이언트 (룸 channel:<id> 또는 user:<id>) ──
/** Gateway WS 하나의 상태 — 꺼진 Gateway 는 disabled(멀티 Gateway 스펙 「웹」 절의 「꺼짐」) */
export const GatewayLinkState = z.enum(["connected", "reconnecting", "down", "disabled"]);
export type GatewayLinkState = z.infer<typeof GatewayLinkState>;

/** OpenClaw Gateway 하나의 연결 상태 — 꺼진 Gateway 는 enabled false·gateway disabled */
export const OpenClawGatewayStatus = z.object({
  id: Id,
  name: z.string(),
  enabled: z.boolean(),
  gateway: GatewayLinkState,
  bridge: z.enum(["connected", "down"]),
});
export type OpenClawGatewayStatus = z.infer<typeof OpenClawGatewayStatus>;

/**
 * 어댑터마다 따로 나간다(러너 계획 판정 P7) — 소비자는 provider 로 좁혀 읽고 모르는 provider 는 무시한다.
 * OpenClaw 는 Gateway 마다 한 줄(더한 차례, 멀티 Gateway 스펙 「어댑터 계약」 절) — Gateway 가 없으면 빈 목록이다
 */
export const AdapterStatus = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("openclaw"),
    gateways: z.array(OpenClawGatewayStatus),
  }),
  // runners — 지금 붙은 러너 수 / 폐기되지 않은 러너 토큰 수
  z.object({
    provider: z.literal("runner"),
    runners: z.object({ connected: z.int().min(0), tokens: z.int().min(0) }),
  }),
]);
export type AdapterStatus = z.infer<typeof AdapterStatus>;

export interface ServerToClientEvents {
  "message.created": (p: { message: Message }) => void;
  "message.updated": (p: { message: Message }) => void; // 수정, 컴포넌트 소비/만료
  "run.state": (p: { run: RunState; resync?: boolean }) => void;
  "run.event": (p: { event: RunEvent }) => void;
  // 채널 룸 — 그 대화의 그 러너 세션 몫 작업 전체(바꿔 끼우는 값)
  "tasks.updated": (p: ConversationBackgroundTasks & { channelId: Id }) => void;
  // 승인 둘은 workspace 룸 — 구독하지 않은 채널의 승인도 받는다(다른 채널을 보고 있어도 알려야 한다)
  "approval.requested": (p: { approval: Approval }) => void;
  "approval.resolved": (p: { approval: Approval }) => void;
  "channel.created": (p: { channel: Channel }) => void; // workspace 룸 — 채널 룸에는 아직 아무도 없다
  "channel.updated": (p: { channel: Channel }) => void; // workspace 룸 — 보관·보관 해제가 다른 탭의 사이드바에도 닿게
  "channel.member.changed": (p: { channelId: Id; members: ChannelMember[] }) => void;
  // workspace 룸 — 목록에서 지운 채널(비활성 항목 숨김 스펙 4.3). 누구에게나 없는 채널이 됐다: 받은 쪽은 캐시·목록에서 뺀다.
  // 그 채널 룸의 소켓은 서버가 먼저 내보낸다(채널 구독이 끝난다)
  "channel.hidden": (p: { channelIds: Id[] }) => void;
  "conversation.created": (p: { conversation: Conversation }) => void; // 채널 룸
  "conversation.updated": (p: { conversation: Conversation }) => void; // 채널 룸 — 제목·닫기·다시 열기
  // 채널 룸 — 문서가 생겼거나 새 버전이 올라왔거나 공개, 삭제가 바뀌었다. 받은 쪽이 다시 묻는다
  "document.changed": (p: { documentId: Id; channelId: Id }) => void;
  // 채널 룸 — 현황판이나 항목이 바뀌었다. 제목도 상태도 싣지 않는다: 받은 쪽이 다시 묻는다
  "board.changed": (p: { channelId: Id; itemId?: Id }) => void;
  // 채널 룸 — 러너 에이전트의 세션 설정을 누가 바꿨다(세션 설정 스펙 5.2). 받은 쪽은 그 줄을 갈아 끼운다
  "conversation.agent_settings": (p: {
    channelId: Id;
    conversationId: Id;
    settings: ConversationAgentSettings;
  }) => void;
  // 채널 룸 — 누가 그 세션에 에이전트를 초대했거나 내보냈다(세션 에이전트 초대 스펙 5.3). invited 는 그 대화의 초대 전체 — 받은 쪽은 갈아 끼운다
  "conversation.agents": (p: { channelId: Id; conversationId: Id; invited: InvitedAgent[] }) => void;
  "conversation.read": (p: ConversationReadUpdate) => void; // user 룸 — 같은 사용자의 다른 기기·탭이 읽음을 맞춘다(보낸 소켓도 받는다)
  "channel.activity": (p: ChannelActivity) => void; // workspace 룸 — 본문 없음, 구독하지 않은 채널·보지 않는 세션의 새 글을 사이드바·세션 목록이 안다
  // 그 채널에서 도는 일이 바뀌었다 — 읽을 수 있는 사람에게만(DM 은 주인, 그룹 DM 은 참여자). snapshot 은 연결 직후 그 소켓에만(재접속
  // 포함, 통째로 바꾼다)이고 도는 일이 있는 채널만 싣는다
  "channel.work": (p: ChannelWork) => void;
  "channel.work.snapshot": (p: { channels: ChannelWork[] }) => void;
  "people.changed": (p: { people: Person[] }) => void; // workspace 룸 — 가입·역할·표시 이름·비활성화·다시 활성화 뒤 전체 목록
  // workspace 룸 — 에이전트 등록·수정·옮기기·보관·되살리기 뒤. 본문이 없다: 받은 쪽이 에이전트·채널 멤버 목록을 다시 받는다
  "agents.changed": (p: Record<string, never>) => void;
  typing: (p: { channelId: Id; conversationId: Id; actorType: "user" | "agent"; actorId: Id }) => void;
  "adapter.status": (p: AdapterStatus) => void; // user 룸
  // 사람마다 걸러서 — admin 이상은 전체, member 는 자기 연결(Gateway·러너)만(연결 탭 통합 스펙 5.3)
  "setup.status": (p: { status: SetupStatus }) => void;
  // workspace 룸 — 연결(Gateway·러너·프로젝트)의 추가·수정·승인·삭제·붙음 뒤. 본문이 없다: 받은 쪽이 GET /connections 를 다시 받는다
  "connections.changed": (p: Record<string, never>) => void;
  "ops.event": (p: { event: OpsEvent; unacked: OpsUnacked }) => void; // owner·admin 사용자 룸에만
  "system.notice": (p: { level: "info" | "warn" | "error"; message: string }) => void;
  // 접속 점(프로필 스펙 3.3) — snapshot 은 연결 직후 그 소켓에만(재접속 포함, 통째로 바꾼다), changed 는 workspace 룸에 바뀐 줄만
  "presence.snapshot": (p: { entries: PresenceEntry[] }) => void;
  "presence.changed": (p: { entries: PresenceEntry[] }) => void;
  "me.status": (p: { status: MyStatus }) => void; // user 룸 — 본인의 다른 탭·기기가 「내 계정」·내 패널을 맞춘다
  "me.sidebar": (p: { layout: SidebarLayout }) => void; // user 룸 — PUT /me/sidebar 뒤 본인의 다른 탭·기기가 개인 섹션을 맞춘다
  // user 룸 — PUT /channels/:id/session-layout 뒤 본인의 다른 탭·기기가 그 채널의 세션 고정·그룹을 맞춘다
  "me.sessionLayout": (p: { channelId: Id; layout: SessionLayout }) => void;
  // user 룸 — 웹 푸시와 같은 거르기(보고 있으면·방해 금지)를 지난 알림. 데스크톱 앱 안의 웹이 받아 네이티브 알림으로 넘긴다(데스크톱 스펙 6.5)
  "me.notify": (p: { notification: PushPayload }) => void;
}
