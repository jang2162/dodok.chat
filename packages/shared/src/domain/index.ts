import { z } from "zod";
import { Id, IsoDateTime } from "../common";
import { StoredComponentState, StoredComponentsV1, StoredItemId } from "../components";
import { MessageSurface } from "../surfaces";
import { HANDLE_CHAR_CLASS, MentionSet } from "../mention"; // MentionSet은 mention.ts가 소유. 루트 index가 export하므로 여기서 재export하지 않는다(export * 충돌 방지).
import { AvatarUrl } from "../profile";
import { McpAutoAllowMap, McpServers, RunnerBotBuiltinTools } from "../runner/mcp";

/** @멘션 이름 — 영문 소문자·숫자·_·- 와 한글 완성형 음절로 2~32글자. NFC 로 맞춘 뒤 잰다(macOS 의 NFD 입력도 같은 핸들) */
export const Handle = z
  .string()
  .normalize("NFC")
  .regex(new RegExp(`^[${HANDLE_CHAR_CLASS}]{2,32}$`, "u"));
export type Handle = z.infer<typeof Handle>;

export const Workspace = z.object({ id: Id, name: z.string().min(1).max(80), createdAt: IsoDateTime });
export type Workspace = z.infer<typeof Workspace>;

export const User = z.object({
  id: Id,
  workspaceId: Id,
  handle: Handle,
  displayName: z.string().min(1).max(80),
  email: z.email().optional(),
  authProvider: z.enum(["local", "email", "oidc"]),
  avatarUrl: AvatarUrl.optional(),
  createdAt: IsoDateTime,
});
export type User = z.infer<typeof User>;

export const MembershipRole = z.enum(["owner", "admin", "member", "guest"]);
export type MembershipRole = z.infer<typeof MembershipRole>;
export const Membership = z.object({ id: Id, workspaceId: Id, userId: Id, role: MembershipRole });
export type Membership = z.infer<typeof Membership>;

/** 연결 방식 — Gateway(OpenClaw) 또는 사람 머신의 러너. 러너 안에서 무엇을 돌리는지는 `Agent.program`(러너 일반화 스펙 결정 6) */
export const AgentProvider = z.enum(["openclaw", "runner"]);
/** 누가 이 에이전트와 DM 을 여나(에이전트 DM 스펙 결정 4) — off 아무도, admins admin 이상, everyone 모든 활성 멤버 */
export const DmAccess = z.enum(["off", "admins", "everyone"]);
export type DmAccess = z.infer<typeof DmAccess>;

/** 에이전트별 런 상한의 범위(분) — 1분~24시간. 더 긴 런은 상한을 비운다(없음) */
export const AGENT_RUN_TIMEOUT_MINUTES_MIN = 1;
export const AGENT_RUN_TIMEOUT_MINUTES_MAX = 1440;
export const AgentRunTimeoutMinutes = z
  .int()
  .min(AGENT_RUN_TIMEOUT_MINUTES_MIN)
  .max(AGENT_RUN_TIMEOUT_MINUTES_MAX);
export type AgentProvider = z.infer<typeof AgentProvider>;
/** 러너가 돌리는 프로그램 — 드라이버가 있는 것은 claude 뿐이다 */
export const RunnerProgram = z.enum(["claude", "codex", "opencode"]);
export type RunnerProgram = z.infer<typeof RunnerProgram>;
/**
 * 권한 모드 — 배열 순서가 「묻지 않고 돌 수 있는 것이 많은 순」의 정본이다(러너 일반화 스펙 2장). 끝의 auto(모델 분류기가 승인)와
 * bypassPermissions(묻지 않음)는 승인 카드 없이 돈다 — 러너 로컬 설정의 상한이 열 때만 고를 수 있고 기본 상한(default)에는 들지
 * 않는다(채널 UI·권한 모드 스펙 1장, plan.md 10장). 「쓰기 도구는 승인 카드」 원칙은 상한이 이 둘을 열지 않은 러너에서만 보장된다.
 * 러너 계약(runner/index.ts)이 다시 내보낸다 — 여기 두는 까닭은 Agent 응답의 runnerAgent 가 쓰기 때문이다(runner 가 domain 을 값으로
 * import 한다)
 */
export const RUNNER_PERMISSION_MODES = [
  "plan",
  "dontAsk",
  "default",
  "acceptEdits",
  "auto",
  "bypassPermissions",
] as const;
export const RunnerPermissionMode = z.enum(RUNNER_PERMISSION_MODES);
export type RunnerPermissionMode = z.infer<typeof RunnerPermissionMode>;
export const permissionModeRank = (mode: RunnerPermissionMode): number =>
  RUNNER_PERMISSION_MODES.indexOf(mode);
/**
 * 권한 「기본」(null) — default 와 그 러너가 그 프로그램에 알린 상한 가운데 낮은 쪽(세션 설정 스펙 S5). 사람이 고른 값은 상한을 넘어도
 * 깎지 않는다 — 러너가 RUNNER_CEILING 으로 거절해 카드가 된다. 상한을 모르면 default(러너가 program 천장으로 닫는다). 런을 보내는
 * runner-adapter 와 「기본 · <모드>」를 보이는 웹이 같은 값을 쓰게 여기 둔다
 */
export function resolvePermissionMode(
  chosen: RunnerPermissionMode | null,
  ceiling: RunnerPermissionMode | undefined,
): RunnerPermissionMode {
  if (chosen !== null) return chosen;
  if (ceiling === undefined) return "default";
  return permissionModeRank(ceiling) < permissionModeRank("default") ? ceiling : "default";
}
/** 러너 실행의 노력치(effort) — SDK query() 의 effort 옵션. null 이면 프로그램 기본 */
export const RUNNER_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const RunnerEffort = z.enum(RUNNER_EFFORTS);
export type RunnerEffort = z.infer<typeof RunnerEffort>;
/** 추론 강도의 넓은 꼴 — 프로그램마다 단계가 달라(Codex 의 ultra 등) 이름을 정해 두지 않는다. 화면이 모르는 값은 그대로 보인다 */
export const EffortName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
/**
 * 러너 에이전트의 「새 세션 시작값」(세션 설정 스펙 S10) — 설정 행이 없는 대화가 이 값으로 돈다. null 은 「기본」: 모델·effort 는
 * 프로그램 기본, 권한은 실행 때 min(default, 그 러너의 상한). 대화마다의 설정(conversations ConversationAgentSettings)도 같은 값 규칙이다
 */
export const SessionDefaults = z.object({
  model: z.string().min(1).max(128).nullable(),
  effort: EffortName.nullable(),
  permissionMode: RunnerPermissionMode.nullable(),
});
export type SessionDefaults = z.infer<typeof SessionDefaults>;
/** 러너 에이전트의 허용·금지 도구 이름 목록 — run.start.agent 와 REST 본문이 같은 상한을 쓴다 */
export const RunnerToolNames = z.array(z.string().min(1).max(200)).max(100);
/**
 * 그 프로그램이 실제로 적용하는 권한 모드. Codex 와 OpenCode 에는 `auto` 와 같은지 확인한 것이 없어 한 단계 좁힌다
 */
export const appliedPermissionMode = (
  program: RunnerProgram,
  mode: RunnerPermissionMode,
): RunnerPermissionMode => (program !== "claude" && mode === "auto" ? "acceptEdits" : mode);

/** 프로그램 이름표 — 서버 카드 문구(PROVIDER_AUTH 등)·러너 오류 문구·웹이 같은 글을 쓴다 */
export const RUNNER_PROGRAM_NAME: Record<RunnerProgram, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
};
/**
 * 러너 봇의 정의(러너 봇 스펙 B3) — 목적 한 줄·지켜볼 것·할 일·보고할 것. 봇이면 기본 지시(basePrompt) 대신 이것이 지시 자리에
 * 렌더되고(B9) 러너가 봇 폴더의 `SOUL.md` 로 쓴다(B4). 빈 칸은 받는다(빈 봇 템플릿)
 */
export const RUNNER_BOT_PURPOSE_MAX = 200;
export const RUNNER_BOT_SECTION_MAX = 2000;
export const RunnerBotDefinition = z.object({
  purpose: z.string().max(RUNNER_BOT_PURPOSE_MAX),
  watches: z.string().max(RUNNER_BOT_SECTION_MAX),
  does: z.string().max(RUNNER_BOT_SECTION_MAX),
  reports: z.string().max(RUNNER_BOT_SECTION_MAX),
  /**
   * 봇의 MCP 서버(러너 봇 2부 스펙 T1) — `.mcp.json` 의 mcpServers 꼴. headers·env 값은 쓰기 전용(T4 — REST 읽기는 MCP_SECRET_MASK).
   * 빠지면(옛 클라이언트의 네 칸 저장) 저장된 값을 그대로 둔다 — 그래서 기본값이 아니라 선택이다. 없는 것은 빈 목록과 같다
   */
  mcpServers: McpServers.optional(),
  /** 서버마다 「묻지 않음」(T15) — 없는 서버는 「없음」 */
  mcpAutoAllow: McpAutoAllowMap.optional(),
  /** 내장 도구(T7) — 「이 러너 설정 제어」(runnerControl). 없는 것은 빈 목록과 같다 */
  builtinTools: RunnerBotBuiltinTools.optional(),
});
export type RunnerBotDefinition = z.infer<typeof RunnerBotDefinition>;
export const Agent = z.object({
  id: Id,
  workspaceId: Id,
  provider: AgentProvider,
  providerAgentId: z.string().min(1), // OpenClaw agentId
  handle: Handle,
  name: z.string().min(1).max(80),
  avatarUrl: AvatarUrl.optional(),
  basePrompt: z.string().max(20_000).optional(),
  enabled: z.boolean(),
  createdAt: IsoDateTime,
  /**
   * 보관(삭제)한 시각 — null 이면 살아 있다. 보관한 에이전트도 행·핸들·채널 참여·세션이 남고 목록에 실린다(채팅 기록의 작성자·멘션
   * 칩을 그리려면 웹이 알아야 한다). 고르는 자리는 이 값으로 거른다
   */
  archivedAt: IsoDateTime.nullable(),
  /**
   * 「목록에서 지우기」 한 시각(비활성 항목 숨김 스펙 4.3) — 보관한 에이전트에만 있다. REST 에이전트 응답에만 싣고 없으면 지우지 않은
   * 것이다. 지운 에이전트도 목록에 실린다 — 채팅 기록의 작성자를 그리려면 웹이 알아야 한다. 보관 목록만 이 값으로 거른다
   */
  hiddenAt: IsoDateTime.optional(),
  /**
   * 러너 에이전트가 묶인 러너 토큰 — 그 토큰의 러너만 이 에이전트를 맡는다. REST 에이전트 응답에만 싣는다. 없으면 아직 묶이지
   * 않았다(처음 알리는 러너에 묶인다). revoked 면 맡을 러너가 없다 — 연결 페이지에서 다른 러너에 다시 묶는다.
   * projectLabel 은 그 에이전트 프로젝트의 표시 이름(워크트리면 `<부모 라벨> · <브랜치>`) — member 도 받으므로 경로는 싣지 않는다.
   * 프로젝트가 없는 러너 에이전트(0031 이 보관한 옛 행)·이 필드 전 서버면 없다. bot 은 봇 에이전트(러너 봇 스펙 B11)만 true —
   * member 도 받는다(정의 내용은 runnerAgent.bot 에만). outsideWorkdir 는 「작업 디렉터리 밖 접근 허용」을 켠 에이전트만 true — 그 에이전트가
   * 파일 시스템 전체에 닿는다는 사실은 부르는 사람도 알아야 해 member 도 받는다(권한 모드·도구는 runnerAgent 에만 — 프로필 스펙 결정 3 의 예외)
   */
  runner: z
    .object({
      tokenId: Id,
      label: z.string(),
      revoked: z.boolean(),
      projectLabel: z.string().optional(),
      bot: z.literal(true).optional(),
      outsideWorkdir: z.literal(true).optional(),
    })
    .optional(),
  /**
   * OpenClaw 에이전트의 Gateway — REST 에이전트 응답에만, OpenClaw 에이전트에만 키가 있다. null 이면 Gateway 가 지워져 연결이 비었다
   * (owner 가 다른 Gateway 로 옮기기를 기다린다 — 멀티 Gateway 스펙 「에이전트 API」 절)
   */
  gateway: z.object({ id: Id, name: z.string() }).nullable().optional(),
  dmAccess: DmAccess.default("admins"),
  /** 런 상한(분) — null 이면 상한이 없다(기본). 사람 「중지」는 따로다 */
  runTimeoutMinutes: AgentRunTimeoutMinutes.nullable().default(null),
  /** 러너 에이전트의 프로그램 — 러너면 값, OpenClaw 면 null */
  program: RunnerProgram.nullable().default(null),
  /** 만든 사람(소유자) — 기록 전에 만든 에이전트는 null. 소유자에게 따로 권한은 없다(프로필 스펙 결정 2) */
  createdBy: Id.nullable().default(null),
  /**
   * 러너 에이전트의 「새 세션 시작값」 — 러너 에이전트에만 키가 있고 모두에게 싣는다(새 세션 창의 상태 줄이 이 값에서 출발한다 — S11).
   * 모델·권한 모드는 에이전트 정의가 아니라 대화마다다(세션 설정 스펙)
   */
  sessionDefaults: SessionDefaults.optional(),
  /**
   * 러너 에이전트의 정의(러너 일반화 스펙 5장) — REST 에이전트 응답에만, 러너 에이전트에만 키가 있다. projectId 가 null 이면 프로젝트가
   * 없는 옛 러너 에이전트(보관됨 — 되살릴 수 없다) — 단 bot 이 있으면 봇이다(러너 봇 스펙 B11, projectId 는 늘 null). 금지 도구는
   * 화면에서 고르지 않지만 이미 값이 있으면 런에 실린다. bot(정의 내용)은 기본 지시와 같은 사람(admin·연결 주인)에게만
   */
  runnerAgent: z
    .object({
      projectId: Id.nullable(),
      disallowedTools: RunnerToolNames,
      /** 작업 디렉터리 밖 접근 허용(러너 천장이 열어야 런에 쓰인다). 옛 서버는 싣지 않는다 — 없으면 꺼짐 */
      allowOutsideWorkdir: z.boolean().optional(),
      bot: RunnerBotDefinition.optional(),
    })
    .optional(),
});
export type Agent = z.infer<typeof Agent>;

export const RelayPair = z.object({ from: Id, to: Id });
export type RelayPair = z.infer<typeof RelayPair>;
export const RelayPolicy = z.object({
  maxRelayTurns: z.int().min(0).max(32).default(4),
  allowPairs: z.union([z.literal("all"), z.array(RelayPair).max(64)]).default("all"),
  dailyRunLimit: z.int().min(1).optional(),
  /** 위임을 모아 받는 시간 상한(분) — 없으면 마감이 없다(서브세션 스펙 「시간 초과」 — 사람이 「지금까지로 정리」로 끝낸다) */
  gatherTimeoutMinutes: z.int().min(1).max(1440).optional(),
});
export type RelayPolicy = z.infer<typeof RelayPolicy>;

/** 채널마다 누가 새 세션을 만드나(채널 세션 스펙 「권한」 장) — managers 면 그 채널의 세션 관리자와 admin 이상만 */
export const SessionPolicy = z.object({ create: z.enum(["members", "managers"]) });
export type SessionPolicy = z.infer<typeof SessionPolicy>;

/** direct 는 사람 DM·그룹 DM(사람 간 DM 스펙 3장) — 참여자는 channel_members 행이고 그 사람들만 읽는다 */
export const ChannelKind = z.enum(["channel", "dm", "direct"]);
export type ChannelKind = z.infer<typeof ChannelKind>;

export const Channel = z.object({
  id: Id,
  workspaceId: Id,
  name: z.string().min(1).max(80),
  topic: z.string().max(500).optional(),
  prompt: z.string().max(20_000).optional(),
  relayPolicy: RelayPolicy,
  visibility: z.enum(["public", "private"]),
  createdBy: Id,
  createdAt: IsoDateTime,
  /** 보관한 시각 — null 이면 살아 있다. 보관한 채널은 누구나 읽고 아무도 쓰지 못한다(보관 해제만 받는다) */
  archivedAt: IsoDateTime.nullable(),
  sessionPolicy: SessionPolicy.default({ create: "members" }),
  /**
   * dm 이면 주인 사람 하나 + 에이전트 하나의 1:1(에이전트 DM 스펙 2장) — 주인 말고는 owner·admin 도 읽지 못한다(서버 auth/channel-access.ts).
   * dmOwnerId·dmAgentId 는 dm 일 때만 값이 있다
   */
  kind: ChannelKind.default("channel"),
  dmOwnerId: Id.nullable().default(null),
  dmAgentId: Id.nullable().default(null),
});
export type Channel = z.infer<typeof Channel>;

/**
 * 읽기 전용 DM 의 사유 — 에이전트 DM 은 보관 → 꺼짐 → 허용 범위 순으로 하나(에이전트 DM 스펙 3.3), 사람 1:1 DM 은 상대 비활성
 * peer_deactivated 하나(사람 간 DM 스펙 4.3)
 */
export const DmReadOnlyReason = z.enum([
  "agent_archived",
  "agent_disabled",
  "dm_not_allowed",
  "peer_deactivated",
]);
export type DmReadOnlyReason = z.infer<typeof DmReadOnlyReason>;

/** 세션 제목(채널 세션 스펙 2.1) — 1~80자 */
export const ConversationTitle = z.string().trim().min(1).max(80);
/**
 * 채널 아래의 대화(세션). 채널의 메시지·런·에이전트 세션은 모두 대화 하나에 속한다(채널 세션 스펙 결정 1).
 * 기존 채널마다 마이그레이션이 만든 「이전 대화」는 id 가 그 채널 id 와 같다 — 저장된 세션 키가 그대로 맞는다
 */
/** 서브세션 중첩 상한 — 최상위 세션이 0, 그 자식이 1, 손자가 2 까지(서브세션 스펙 「중첩 깊이 상한」). 채널 설정으로 내지 않는다 */
export const SUBSESSION_MAX_DEPTH = 2;
/**
 * 서브세션 상태 — closing 은 close_subsession 을 부른 런이 끝나기를 기다리는 닫기 예약, needs_attention 은 열림인데 대기·실행 중
 * 런이 없다(서브세션 스펙 「확인 필요와 알림」)
 */
export const SubsessionState = z.enum(["open", "needs_attention", "closing", "closed"]);
export type SubsessionState = z.infer<typeof SubsessionState>;
/** 서브세션 = 본 세션에서 갈라져 나온 자식 대화. agentIds 는 참여 에이전트(맡은 에이전트 + 위임자) */
export const ConversationSubsession = z.object({
  parentConversationId: Id,
  /** 서브세션을 연 본 세션 쪽 글(앵커 글) */
  originMessageId: Id,
  depth: z.int().min(1).max(SUBSESSION_MAX_DEPTH),
  brief: z.string(),
  state: SubsessionState,
  resultText: z.string().optional(),
  agentIds: z.array(Id),
  /**
   * 에이전트가 연 서브세션만 — 그 위임자 런을 시킨 사람들. 서버는 이 사람들을 만든 사람으로 쳐 닫기·다시 열기·제목 바꾸기를
   * 허락한다(웹이 같은 판정으로 단추를 보인다). 없으면 그런 사람이 없다
   */
  requestedBy: z.array(Id).optional(),
  /** 이 서브세션에 맡긴 현황판의 항목 */
  boardItem: z.object({ id: Id, number: z.int().min(1).nullable(), title: z.string() }).optional(),
});
export type ConversationSubsession = z.infer<typeof ConversationSubsession>;
export const Conversation = z.object({
  id: Id,
  channelId: Id,
  title: ConversationTitle,
  titleSource: z.enum(["user", "auto"]),
  /** agent 는 에이전트가 open_subsessions 로 연 서브세션 */
  createdBy: z.object({ type: z.enum(["user", "automation", "agent"]), id: Id }),
  createdAt: IsoDateTime,
  lastMessageAt: IsoDateTime.optional(),
  lastSeq: z.int().min(0),
  closedAt: IsoDateTime.optional(),
  closedBy: Id.optional(),
  /** 서브세션일 때만 — 최상위 세션에는 없다 */
  subsession: ConversationSubsession.optional(),
  /** 직계 서브세션 수(열린·닫힌, 목록에서 지운 것은 빼고) — 없으면 0. 웹 세션 목록이 접기 단추를 달 줄을 가른다 */
  subsessionCount: z.int().min(1).optional(),
});
export type Conversation = z.infer<typeof Conversation>;

/** message.send 가 새 세션을 열 때(채널 세션 스펙 「세션 만들기·닫기」 절) — 제목이 없으면 첫 메시지 본문으로 짓는다 */
export const NewConversation = z.object({ title: ConversationTitle.optional() });
export type NewConversation = z.infer<typeof NewConversation>;

/**
 * PATCH /conversations/:id — 제목 바꾸기·닫기·다시 열기. 둘 다 있으면 제목부터. cascade 는 열린 서브세션이 있는 세션을 닫을 때 자손까지
 * 함께 닫는다는 확인 — 없이 닫으면 CONFLICT
 */
export const ConversationPatch = z
  .object({
    title: ConversationTitle.optional(),
    closed: z.boolean().optional(),
    cascade: z.boolean().optional(),
    /** 닫기를 「멈출 일이 없을 때만」 — 도는 일이나 열린 서브세션이 있으면 닫지 않고 409(`CloseBlocked`). 없으면 묻지 않고 닫는다 */
    ifIdle: z.boolean().optional(),
  })
  .refine((p) => p.title !== undefined || p.closed !== undefined, {
    message: "title이나 closed 중 하나는 있어야 합니다",
  });
export type ConversationPatch = z.infer<typeof ConversationPatch>;

/** 닫기가 막힌 409 CONFLICT 의 `details` — 열린 서브세션 수, 그 세션에 도는 일이 있는가(`ifIdle` 로 물었을 때만) */
export const CloseBlocked = z.object({
  openSubsessions: z.number().int().positive().optional(),
  working: z.literal(true).optional(),
});
export type CloseBlocked = z.infer<typeof CloseBlocked>;

/** GET /channels/:id/conversations 한 쪽 — 최근 활동순, nextCursor 가 없으면 끝 */
export const ConversationList = z.object({
  conversations: z.array(Conversation),
  nextCursor: z.string().optional(),
});
export type ConversationList = z.infer<typeof ConversationList>;

export const ChannelMember = z.object({
  id: Id,
  channelId: Id,
  memberType: z.enum(["user", "agent"]),
  memberId: Id,
  promptOverride: z.string().max(20_000).optional(), // agent만
  autoRespond: z.boolean().default(false), // agent만, 채널당 최대 1
  aliases: z.array(Handle).max(8).default([]), // agent만
  role: z.enum(["member", "manager"]).optional(), // user만 — manager 는 그 채널의 세션 관리자(채널 세션 스펙 「권한」 장)
  channelAdmin: z.literal(true).optional(), // 비공개 채널의 채널 관리자(user만) — 내보내기와 공개로 바꾸기를 맡는다
  joinedAt: IsoDateTime,
});
export type ChannelMember = z.infer<typeof ChannelMember>;

const AttachmentUrl = z.string().regex(/^(https:\/\/|artifact:\/\/)\S+$/);
export const Attachment = z.object({
  id: Id,
  kind: z.enum(["image", "file"]),
  url: AttachmentUrl,
  name: z.string().max(255),
  mime: z.string().max(127),
  size: z.int().min(0),
  width: z.int().optional(),
  height: z.int().optional(),
  thumbUrl: AttachmentUrl.optional(),
});
export type Attachment = z.infer<typeof Attachment>;

/** 첨부 상한(스펙 3장 4). 웹·서버·플러그인이 같은 값을 읽는다 */
export const ATTACHMENT_LIMITS = {
  userImageMaxBytes: 5 * 1024 * 1024,
  /** 사람이 올리는 이미지가 아닌 파일 — 이미지는 모델에게 내용으로 가므로 userImageMaxBytes 로 따로 묶는다(파일함 스펙 4.2) */
  userFileMaxBytes: 20 * 1024 * 1024,
  agentFileMaxBytes: 20 * 1024 * 1024,
  perMessage: 10,
  imageMimes: ["image/png", "image/jpeg", "image/gif", "image/webp"],
} as const;

/** 그려도 되는 이미지 MIME 인가 — SVG 는 스크립트 면이라 아니다(스펙 결정 8). 대소문자를 맞춰 주지 않는다 */
export function isImageMime(mime: string): boolean {
  return (ATTACHMENT_LIMITS.imageMimes as readonly string[]).includes(mime);
}

/**
 * 양방향 제어(U+202A–202E 내장·덮어쓰기, U+2066–2069 격리, U+200E·200F·061C 방향 표시) — \p{Cc} 가 아니라 따로 적는다. 남기면
 * `invoice<U+202E>fdp.exe` 가 화면에 `invoiceexe.pdf` 로 보여 확장자를 속인다. ZWJ(U+200D) 같은 이음 문자는 이모지 열이 깨지므로 넣지 않는다
 */
const BIDI_CONTROLS_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu;

/**
 * 화면에 그릴 첨부 이름 — 양방향 제어 문자만 뺀다. 서버가 저장 때 다듬기 전에 들어온 옛 이름도 위장 없이 보이게 한다.
 * 비면 "file"(`sanitizeAttachmentName` 과 같은 값)
 */
export function displayAttachmentName(name: string): string {
  return name.replace(BIDI_CONTROLS_RE, "") || "file";
}

/**
 * 표시·`artifact://` 해석용 이름. 경로 구분자·제어 문자·양방향 제어 문자(`BIDI_CONTROLS_RE`)를 빼고 앞뒤 공백과 앞쪽 점을 걷는다.
 * 비면 "file", 최대 255자
 */
export function sanitizeAttachmentName(raw: string): string {
  const cleaned = Array.from(
    raw
      .replace(BIDI_CONTROLS_RE, "")
      .replace(/[\p{Cc}/\\]/gu, "")
      .trim()
      .replace(/^\.+/, "")
      .trim(),
  )
    .slice(0, 255)
    .join("");
  return cleaned || "file";
}

const ARTIFACT_ID_RE = /^artifact:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const artifactUrl = (id: string): string => `artifact://${id}`;
/** 서버 첨부 id 를 가리키는 `artifact://<uuid>` 면 id, 아니면 null */
export function parseArtifactUrl(url: string): string | null {
  return ARTIFACT_ID_RE.exec(url)?.[1]?.toLowerCase() ?? null;
}

export const SystemKind = z.enum(["relay_limit", "relay_denied", "run_error", "run_limit", "info"]);
export type SystemKind = z.infer<typeof SystemKind>;
export const SystemMeta = z.object({
  kind: SystemKind,
  /** relay_limit/relay_denied: 이어가기 대상 */
  relay: z.object({ fromAgentId: Id, toAgentId: Id, sourceRunId: Id, rootMessageId: Id }).optional(),
  runId: Id.optional(),
  /** run_limit: 막은 범위와 그 한도 */
  limit: z.object({ scope: z.enum(["channel", "workspace"]), limit: z.int().min(1) }).optional(),
});
export type SystemMeta = z.infer<typeof SystemMeta>;

/** 이 메시지의 components 에 일어난 상호작용 하나. 정본은 서버의 component_interactions 테이블이다. */
export const MessageInteraction = z.object({
  id: Id,
  componentId: z.string().max(100),
  userId: Id,
  itemId: StoredItemId,
  values: z.record(z.string(), z.unknown()),
  createdAt: IsoDateTime,
});
export type MessageInteraction = z.infer<typeof MessageInteraction>;

/** 메시지에 싣는 상호작용 개수 상한. 넘으면 최신 쪽을 남긴다(설계 3장). */
export const INTERACTIONS_MAX = 20;

/** 사람이 달 수 있는 이모지 — 목록은 여기 한 곳이다(웹 피커·서버 검증·에이전트 문구가 모두 이것을 읽는다) */
export const REACTION_EMOJIS = ["👍", "👎", "❤️", "😂", "🎉", "👀", "✅", "❓"] as const;
export const ReactionEmoji = z.enum(REACTION_EMOJIS);
export type ReactionEmoji = z.infer<typeof ReactionEmoji>;

/** 메시지 하나의 이모지 하나 — 서버가 REACTION_EMOJIS 순서로 모아 싣는다. userIds 는 단 순서 */
export const MessageReaction = z.object({
  emoji: ReactionEmoji,
  count: z.int().min(1),
  userIds: z.array(Id),
});
export type MessageReaction = z.infer<typeof MessageReaction>;

/** 루트 메시지의 스레드 요약 — 답글이 있을 때만 싣는다(스레드·검색 스펙 4.1) */
export const ThreadSummary = z.object({
  count: z.int().min(1),
  lastAt: IsoDateTime,
  agentIds: z.array(Id).max(10),
  /**
   * 사람·에이전트 작성자를 섞어 최근에 쓴 순, 같은 작성자는 한 번. 루트 작성자는 답글을 안 썼으면 맨 뒤(10 안에 들 때만).
   * system·automation 은 넣지 않는다. 옛 서버는 싣지 않는다 — 웹은 없으면 agentIds 로 대신 그린다
   */
  participants: z
    .array(z.object({ kind: z.enum(["user", "agent"]), id: Id }))
    .max(10)
    .optional(),
});
export type ThreadSummary = z.infer<typeof ThreadSummary>;

/**
 * 메시지를 낸 런과 그 런이 시작된 루트 글 — 웹이 여러 에이전트 답을 루트 아래 묶을 때 쓴다(답 묶음 설계).
 * 서버가 에이전트 메시지(runId)와 run_error 시스템 메시지(systemMeta.runId)에만 runs 와 맞춰 붙인다. 옛 서버면 없다
 */
export const MessageRunRoot = z.object({
  runId: Id,
  agentId: Id,
  rootMessageId: Id,
  /** 런을 부른 글 — 릴레이면 부른 에이전트의 글. interaction 런이면 없다 */
  triggerMessageId: Id.optional(),
  /** 위임 결과로 위임자를 깨운 정리 런(triggerKind gather) — 웹이 위임 글을 묶음 앵커로 삼지 않는다 */
  gather: z.literal(true).optional(),
});
export type MessageRunRoot = z.infer<typeof MessageRunRoot>;

export const RunStatus = z.enum([
  "queued",
  "streaming",
  "tool",
  "awaiting_approval",
  "finalizing",
  "done",
  "error",
  "aborted",
]);
export type RunStatus = z.infer<typeof RunStatus>;

/**
 * 사람·에이전트 보통 글(최상위 또는 채널에도 보낸 답글)에 실리는, 그 글이 부른 런 하나(`triggerMessageId`, 없으면 `rootMessageId` 가
 * 그 글 — 답 묶음 설계 「줄의 원천은 런」). 메시지 없이 중지·실패한 런도 새로 불러온 뒤 줄이
 * 서게 서버(hydrateForClient)가 붙인다. 실시간 상태 변화는 run.state 가 맡고 루트 글을 다시 보내지는 않는다
 */
export const MessageRootRun = z.object({
  runId: Id,
  agentId: Id,
  status: RunStatus,
  triggerMessageId: Id.optional(),
  gather: z.literal(true).optional(),
});
export type MessageRootRun = z.infer<typeof MessageRootRun>;

/**
 * 루트 글 하나에 싣는 런 수의 상한 — 넘치면 최근 것(런 id 가 큰 것)부터 남긴다. 한 글에서 갈라지는 런은 보통 몇 개라 이 값이면 다
 * 실린다. 릴레이를 「이어 가기」로 계속 늘려도 글 한 개의 크기가 끝없이 커지지 않게 막는다
 */
export const ROOT_RUNS_MAX = 32;

/**
 * 위임(에이전트 글이 다른 에이전트를 부른 것)의 상태(위임 모아 받기 스펙). gathering → summarizing(위임자 정리 런) → done·failed.
 * stopped 는 사람이 위임자 런을 중지, no_delegator 는 위임자가 보관·비활성이거나 채널 보관, wake_blocked 는 정리 런이 런 관문에 막힘
 */
export const DelegationStatus = z.enum([
  "gathering",
  "summarizing",
  "done",
  "failed",
  "stopped",
  "no_delegator",
  "wake_blocked",
]);
export type DelegationStatus = z.infer<typeof DelegationStatus>;

/** 위임 글에 서버가 싣는 위임 요약 — 바뀌면 message.updated 로 갈아 끼운다 */
export const MessageDelegation = z.object({
  status: DelegationStatus,
  total: z.int().min(0),
  finished: z.int().min(0),
  /** 모아 받기 마감 — 채널 정책에 gatherTimeoutMinutes 가 없으면 없다(마감 없음) */
  deadline: IsoDateTime.optional(),
  timedOut: z.literal(true).optional(),
  wakeRunId: Id.optional(),
  /** 구성원이 서브세션인 위임 — 이 글이 서브세션 앵커 글이다 */
  subsessions: z.literal(true).optional(),
  /** 사람이 「지금까지로 정리」로 깨웠다 */
  gatheredByPerson: z.literal(true).optional(),
});
export type MessageDelegation = z.infer<typeof MessageDelegation>;

export const Message = z.object({
  id: Id,
  channelId: Id,
  conversationId: Id,
  seq: z.int().min(1),
  kind: z.enum(["normal", "system"]),
  authorType: z.enum(["user", "agent", "system", "automation"]),
  authorId: Id.optional(), // system이면 없음. automation 이면 자동화 id(자동화를 지워도 메시지는 남는다 — FK 가 아니다)
  /**
   * 자동화 글이고 그 자동화가 아직 있을 때만 — 서버 하이드레이션(withAutomationNames)이 붙인다. 자동화 목록 API 는 admin 전용이라
   * member 는 이것으로 이름을 본다. 지운 자동화면 없다
   */
  automationName: z.string().max(40).optional(),
  bodyMd: z.string().max(100_000),
  mentions: MentionSet,
  attachments: z.array(Attachment).max(ATTACHMENT_LIMITS.perMessage).default([]),
  // 읽기 스키마 — 저장된 행·서버가 내보내는 메시지. 새 카드는 쓰는 자리가 ComponentsV1 로 막는다(StoredItemId)
  components: StoredComponentsV1.optional(),
  componentState: StoredComponentState.optional(), // components가 있을 때 서버가 부여 (만료 시각·소비된 아이템)
  /** A2UI 카드 — components 와 함께 있지 않다. 옛 서버와 카드 없는 글에는 없다 */
  surface: MessageSurface.optional(),
  /**
   * 이 메시지 카드에 일어난 상호작용(설계 3장). **기본값이 있어 경계를 넘는 Message 에는 항상 있다** —
   * 없는 채로 message.updated 가 오면 웹 캐시가 기존 결과 줄을 지워 버린다.
   */
  interactions: z.array(MessageInteraction).max(INTERACTIONS_MAX).default([]),
  /** 기본값이 있어 경계를 넘는 Message 에는 항상 있다 — interactions 와 같은 까닭(없는 채로 message.updated 가 오면 웹 캐시가 칩을 지운다) */
  reactions: z.array(MessageReaction).max(REACTION_EMOJIS.length).default([]),
  systemMeta: SystemMeta.optional(), // kind === "system"일 때
  replyTo: Id.optional(),
  threadRootId: Id.optional(), // 스레드 답글이면 그 루트. 스레드 안의 스레드는 없다 — 루트만 가리킨다
  threadSummary: ThreadSummary.optional(),
  /** 채널(세션) 타임라인에도 보이는 사람 스레드 답글 — 참일 때만 싣는다. 옛 웹은 버리고 받는다(스레드에만 보인다) */
  alsoInChannel: z.literal(true).optional(),
  runId: Id.optional(), // agent 메시지: 만들어 낸 런
  runRoot: MessageRunRoot.optional(),
  /** 러너 에이전트의 보통 글이면 그 글을 쓴 실행의 프로그램과 모델 이름. 모델을 모르면(목록을 못 받은 러너, 0.8.0 까지의 실행) 프로그램만 */
  answeredBy: z.object({ program: RunnerProgram, model: z.string().max(80).optional() }).optional(),
  /**
   * 사람·에이전트 보통 글(최상위 또는 채널에도 보낸 답글)이면 그 글이 부른 런(`triggerMessageId`, 없으면 `rootMessageId` 가 그 글 — 런 id
   * 순, 최대 ROOT_RUNS_MAX). 옛 서버·대상 아닌 글이면 없다
   */
  rootRuns: z.array(MessageRootRun).max(ROOT_RUNS_MAX).optional(),
  /** 이 글이 위임 글이면 그 요약. 옛 서버·위임 아닌 글이면 없다 */
  delegation: MessageDelegation.optional(),
  /** 이 글을 쓴 실행이 시키지 않았는데 현황에 올린 항목 — 글 아래에 카드로 보인다. 제목은 싣지 않는다 */
  boardItemIds: z.array(Id).max(10).optional(),
  clientMsgId: z.string().max(64).optional(), // 사용자 전송 멱등 키
  externalId: z.string().max(128).optional(), // 브리지 outboundId
  createdAt: IsoDateTime,
  editedAt: IsoDateTime.optional(),
  /** 지운 글(메시지 수정·삭제 스펙 5.1) — 지운 글은 본문·첨부·반응이 빈 모양으로만 나간다(작성자·시각만). 옛 서버는 싣지 않는다 */
  deletedAt: IsoDateTime.optional(),
});
export type Message = z.infer<typeof Message>;

// command — 에이전트 명령 런(에이전트 명령 스펙 5.1). 릴레이·자동 응답을 일으키지 않는다
export const RunTriggerKind = z.enum([
  "mention",
  "auto_respond",
  "relay",
  "interaction",
  "continue",
  "command",
  // background — 러너가 백그라운드 작업이 끝나 스스로 연 턴을 받는 추가 응답 런(백그라운드 작업 스펙 5.5)
  "background",
  // gather — 위임 결과를 모아 위임자를 한 번 깨우는 정리 런(위임 모아 받기 스펙 「깨우기」)
  "gather",
]);
export type RunTriggerKind = z.infer<typeof RunTriggerKind>;
/** 런 끝 컨텍스트 세부의 한 줄(작성기 칩 스펙 5.1) — SDK getContextUsage 의 categories 를 줄였다. deferred 는 창 밖(불러올 때만) */
export const RunnerContextCategory = z.object({
  name: z.string().max(80),
  tokens: z.int().min(0),
  kind: z.enum(["used", "free", "buffer", "deferred"]),
});
export type RunnerContextCategory = z.infer<typeof RunnerContextCategory>;

/**
 * 러너가 런 끝에 SDK getContextUsage({ detail: "summary" }) 로 받아 줄인 것(작성기 칩 스펙 C2·C8). mcp_tools·memory_files 같은
 * 줄별 목록은 싣지 않는다 — 경로·이름이 머신 정보를 드러낸다. percentage 는 100 을 넘을 수 있다(창 초과)
 */
export const RunnerContextBreakdown = z.object({
  model: z.string().max(128),
  totalTokens: z.int().min(0),
  maxTokens: z.int().min(1),
  percentage: z.number().min(0),
  categories: z.array(RunnerContextCategory).max(32),
});
export type RunnerContextBreakdown = z.infer<typeof RunnerContextBreakdown>;

/** 러너가 쓰는 Claude 로그인 — 평소(`~/.claude`)·전용(설정 configDir). 옛 러너는 싣지 않는다 */
export const RunnerProgramLogin = z.enum(["default", "dedicated"]);
export type RunnerProgramLogin = z.infer<typeof RunnerProgramLogin>;

/**
 * 쓸 수 없는 까닭의 갈래 — 화면이 할 일을 고른다. missing 은 설치되지 않음, outdated 는 그 프로그램의 버전이 낮음, off 는 앱의 실행
 * 설정에서 꺼짐(서버가 붙인다), unusable 은 그 밖(샌드박스를 쓸 수 없음 등). 앞 버전의 러너는 싣지 않는다
 */
export const RunnerProgramIssue = z.enum(["missing", "outdated", "off", "unusable"]);
export type RunnerProgramIssue = z.infer<typeof RunnerProgramIssue>;

/** 러너가 hello 로 알린 그 프로그램의 모델 한 줄 — SDK supportedModels(). value "default" 줄은 화면이 「기본」에 합친다(C9) */
export const RunnerModelOption = z.object({
  value: z.string().min(1).max(128),
  displayName: z.string().max(80),
  efforts: z.array(RunnerEffort).max(5),
  /**
   * default 줄에만 — 「기본」이 지금 도는 모델의 표시 이름(채널 UI·권한 모드 스펙 2장). 화면은 「기본 · <이것>」. 옛 러너는 싣지 않는다
   * (화면은 「기본」 그대로)
   */
  resolvedLabel: z.string().max(80).optional(),
});
export type RunnerModelOption = z.infer<typeof RunnerModelOption>;

/**
 * 프로그램이 받는 모델 한 줄의 넓은 꼴(실행 프로그램 스펙 6장). hello 의 `models` 는 모르는 추론 강도 하나로 옛 서버가 hello 전체를
 * 거절하므로 그대로 좁게 두고, 거기 담을 수 없는 것이 있을 때만 이 꼴로 `modelCatalog` 에 함께 싣는다
 */
export const RunnerModelEntry = z.object({
  value: z.string().min(1).max(128),
  displayName: z.string().max(80),
  /** 묶어 보일 이름 — OpenCode 의 공급자 */
  group: z.string().max(80).optional(),
  efforts: z.array(EffortName).max(16),
  resolvedLabel: z.string().max(80).optional(),
});
export type RunnerModelEntry = z.infer<typeof RunnerModelEntry>;
export const RUNNER_MODEL_CATALOG_MAX = 256;

/** 모델 값의 표시 이름 — 「기본」(null)이면 default 줄이 가리키는 모델. 목록이나 그 줄이 없으면 null */
export function runnerModelLabel(models: readonly RunnerModelEntry[], model: string | null): string | null {
  const row = models.find((m) => m.value === (model ?? "default"));
  return (model === null ? row?.resolvedLabel : row?.displayName) || null;
}

export const RunUsage = z.object({
  inputTokens: z.int().optional(),
  outputTokens: z.int().optional(),
  costUsd: z.number().optional(),
  // 구독 로그인의 달러 값은 청구액이 아니라 공시 단가 환산이다(ADR 0007 4.8)
  costKind: z.enum(["api", "subscription_estimate"]).optional(),
  model: z.string().optional(),
  // 러너 실행 끝의 컨텍스트 사용량(세션 설정 스펙 5.1) — 상태 줄의 컨텍스트 % 가 마지막 실행의 이 둘로 그린다
  contextTokens: z.int().min(0).optional(),
  contextWindow: z.int().min(1).optional(),
  // 같은 실행 끝의 컨텍스트 세부 — 있으면 상태 줄 퍼센트도 이것의 percentage 로 낸다. 옛 러너는 싣지 않는다
  contextBreakdown: RunnerContextBreakdown.optional(),
});
export type RunUsage = z.infer<typeof RunUsage>;

/**
 * 러너가 쥔 백그라운드 작업 하나(백그라운드 작업 스펙 5.4) — 러너가 SDK 작업 메시지에서 줄인 것. description·summary 는 러너가
 * 작업 디렉터리 경로를 가리고 자른 글이다. originRunId 는 그 작업이 시작될 때 돌던 런 — 웹이 그 런 카드에 줄을 붙인다.
 * subagentRunId 가 있으면 그 이벤트가 실린 런이다(중첩이면 부모를 띄운 런 — 시작될 때 돌던 런과 다를 수 있다)
 */
export const BackgroundTask = z.object({
  taskId: z.string().min(1).max(128),
  kind: z.enum(["shell", "subagent", "other"]),
  description: z.string().max(200),
  subagentType: z.string().max(64).optional(),
  summary: z.string().max(300).optional(),
  lastToolName: z.string().max(128).optional(),
  startedAt: IsoDateTime,
  originRunId: Id,
  /** kind subagent — 원래 런 이벤트의 그 서브에이전트(SUBAGENT_STARTED). 활동을 보내지 않는 러너는 싣지 않는다 */
  subagentRunId: Id.optional(),
  /** 중첩이면 그것을 띄운 서브에이전트 — 부모가 먼저 끝나도 남는다 */
  parentSubagentRunId: Id.optional(),
});
export type BackgroundTask = z.infer<typeof BackgroundTask>;
/** 한 세션이 한 번에 싣는 작업 상한 — tasks.update·tasks.updated 가 같은 값 */
export const BACKGROUND_TASKS_MAX = 50;

export const Run = z.object({
  id: Id,
  channelId: Id,
  conversationId: Id,
  agentId: Id,
  triggerKind: RunTriggerKind,
  triggerMessageId: Id.optional(), // interaction이면 없음
  triggerInteractionId: Id.optional(),
  rootMessageId: Id, // 릴레이 체인의 루트
  threadRootId: Id.optional(), // 스레드 런이면 그 루트 — 채널 런은 없다
  relayDepth: z.int().min(0),
  parentRunId: Id.optional(), // 서브에이전트 자식 런
  backgroundOriginRunId: Id.optional(), // 추가 응답 런(triggerKind background)이면 그 작업을 띄운 원래 런
  sessionKey: z.string(),
  program: RunnerProgram.optional(), // 이 실행의 프로그램 — 대화 중에 바꿀 수 있어 에이전트의 것과 다를 수 있다. OpenClaw·앞 버전의 실행은 없다
  providerRunId: z.string().optional(), // OpenClaw runId
  status: RunStatus,
  hasCanonical: z.boolean().default(false),
  finalSource: z.enum(["plugin", "gateway"]).optional(),
  usage: RunUsage.optional(),
  // connectionClosed — 어댑터가 연결을 닫으며 닫은 런(RunSignal gateway_error 의 같은 표지). 늦게 온 정본을 가른다
  error: z
    .object({ code: z.string(), message: z.string(), connectionClosed: z.literal(true).optional() })
    .optional(),
  createdAt: IsoDateTime,
  startedAt: IsoDateTime.optional(),
  endedAt: IsoDateTime.optional(),
});
export type Run = z.infer<typeof Run>;

/** wire의 run.state에 실리는 요약 */
export const RunState = Run.pick({
  id: true,
  channelId: true,
  conversationId: true,
  threadRootId: true,
  agentId: true,
  program: true,
  status: true,
  relayDepth: true,
  parentRunId: true,
  backgroundOriginRunId: true, // 추가 응답 런 카드의 「추가 응답 · <원래 런 시작 시각> 런」(백그라운드 작업 스펙 5.7)
  hasCanonical: true,
  finalSource: true,
  error: true,
  startedAt: true,
  endedAt: true,
}).extend({
  // 선택 — Run 에서는 rootMessageId 가 필수라 pick 하면 옛 서버의 run.state 가 거부된다(답 묶음 설계)
  rootMessageId: Id.optional(),
  triggerMessageId: Id.optional(),
  /** 정리 런(triggerKind gather)이면 참 — 웹이 묶음 앵커 계산에서 뺀다 */
  gather: z.literal(true).optional(),
});
export type RunState = z.infer<typeof RunState>;

export const ComponentInteraction = z.object({
  id: Id,
  messageId: Id,
  componentId: z.string(),
  userId: Id,
  blockId: z.string().optional(),
  itemId: z.string(), // 버튼/셀렉트 id 또는 모달 id
  values: z.record(z.string(), z.unknown()),
  createdAt: IsoDateTime,
  deliveredAt: IsoDateTime.optional(),
});
export type ComponentInteraction = z.infer<typeof ComponentInteraction>;

// 승인 계약은 Gateway 실물에 맞춘다(승인 스파이크 3·4·5장, 설계 3.1). 값을 바꾸면 Gateway 가 조용히 거절로 확정한다.
// tool — Claude 러너의 도구 승인(러너 스펙 6장)
// dodok_control — 채널 안 에이전트의 제어 도구 쓰기 확인 카드(제어 MCP 스펙 「확인 카드」 장). 우리 서버가 낸 승인이라 어댑터로 가지
// 않고, 결정은 그 런을 시킨 사람 본인만 allow-once·deny 로 한다
export const ApprovalKind = z.enum(["exec", "plugin", "system-agent", "tool", "dodok_control"]);
export type ApprovalKind = z.infer<typeof ApprovalKind>;
/** `cancelled` 는 런 중단·Gateway 재기동. 만료는 `expired`(+ `reason: "timeout"`). */
export const ApprovalStatus = z.enum(["pending", "allowed", "denied", "expired", "cancelled"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;
/** `approval.resolve` 가 받는 값 셋. 그 승인의 `allowedDecisions` 밖 값은 Gateway 가 `malformed-verdict` 거절로 확정한다(스파이크 4.4). */
export const ApprovalDecision = z.enum(["allow-once", "allow-always", "deny"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;
export const ApprovalReason = z.enum([
  "user",
  "timeout",
  "malformed-verdict",
  "no-route",
  "run-aborted",
  "gateway-restart",
  "storage-corrupt",
]);
export type ApprovalReason = z.infer<typeof ApprovalReason>;
export const ApprovalSeverity = z.enum(["info", "warning", "critical"]);
export type ApprovalSeverity = z.infer<typeof ApprovalSeverity>;

export const Approval = z.object({
  id: Id,
  providerApprovalId: z.string().min(1).max(200), // "plugin:<uuid>" — 유일 인덱스
  kind: ApprovalKind,
  channelId: Id, // 대화의 채널
  conversationId: Id, // sessionKey 에서 푼다
  agentId: Id,
  runId: Id.optional(), // 승인 페이로드에 runId 가 없다 — sessionKey + toolCallId 로 런에 붙인다(스파이크 3.2)
  toolCallId: z.string().max(200).optional(),
  toolName: z.string().max(100).optional(),
  pluginId: z.string().max(100).optional(),
  title: z.string().min(1).max(200),
  description: z.string().max(512).optional(), // 툴 인자 JSON 원문 — Gateway 가 380자 초과분을 잘라 준다
  detail: z.string().max(16_384).optional(),
  severity: ApprovalSeverity,
  allowedDecisions: z.array(ApprovalDecision).min(1).max(3), // 이 목록대로만 버튼을 낸다
  urlPath: z.string().max(500).optional(),
  status: ApprovalStatus,
  decision: ApprovalDecision.optional(),
  reason: ApprovalReason.optional(),
  decidedBy: Id.optional(), // 우리 사용자 — 우리가 해결했을 때만
  // dodok_control 만 — 결정할 수 있는 사람(그 런을 시킨 사람). 다른 kind 는 비운다(지금처럼 admin 이상이 결정)
  requestedBy: Id.optional(),
  decidedAt: IsoDateTime.optional(),
  expiresAt: IsoDateTime, // 카운트다운의 근거. plugin 기본 TTL 120초, 우리가 늘릴 수단이 없다
  createdAt: IsoDateTime,
});
export type Approval = z.infer<typeof Approval>;

export const PushSubscription = z.object({
  id: Id,
  userId: Id,
  endpoint: z.url(),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
  userAgent: z.string().max(255).optional(),
  createdAt: IsoDateTime,
});
export type PushSubscription = z.infer<typeof PushSubscription>;
