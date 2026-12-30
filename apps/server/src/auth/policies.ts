import {
  permissionModeRank,
  roleAtLeast,
  type RunnerPermissionMode,
  type SessionPolicy,
  type TeamRole,
} from "@dodok/shared";
import { apiError } from "../http/errors";

// 역할 정책 — 제어 도구에 대응하는 REST 경로마다 하나. REST 라우트(requirePolicy·핸들러)와 제어 서비스가 같은 함수를 불러
// 둘의 판정이 갈라지지 않는다(제어 MCP 계획 판정 PC1). 매트릭스의 정본은 팀 스펙 「역할과 권한」 절 표다.
// 순수 함수라 역할은 부르는 쪽이 그때 읽어 넘긴다 — undefined(멤버 아님·비활성)면 어떤 정책도 통과하지 않는다.
// 도구 쪽의 「확인 카드가 필요한가」(shared CONTROL_TOOLS 의 access)는 여기서 정하지 않는다(계획 판정 PC5)

/** POST /channels·PATCH /channels/:id 에서 member 가 줄 수 있는 필드. 목록 밖 필드가 하나라도 있으면 admin — 새 필드는 기본이 admin 이다 */
export const MEMBER_EDITABLE_CHANNEL_FIELDS: ReadonlySet<string> = new Set(["name", "topic"]);

/**
 * 채널의 에이전트 멤버(POST /channels/:id/members 의 에이전트·PATCH …/members/:memberId)에서 member 가 줄 수 있는 필드.
 * promptOverride·autoRespond 는 에이전트 동작·비용 설정이라 admin
 */
export const MEMBER_EDITABLE_AGENT_MEMBER_FIELDS: ReadonlySet<string> = new Set([
  "memberType",
  "memberId",
  "aliases",
]);

/** 본문 키 중 allowed 밖이 하나라도 있는가 — 파싱이 버린 모르는 키도 센다(부분 적용 없이 통째로 막으려고) */
export function hasFieldOutside(body: unknown, allowed: ReadonlySet<string>): boolean {
  if (typeof body !== "object" || body === null) return false;
  return Object.keys(body).some((key) => !allowed.has(key));
}

/** min 에 못 미치면 403 FORBIDDEN. 문구는 REST 의 requireRole 과 같다 */
export function requireAtLeast(role: TeamRole | undefined, min: TeamRole): void {
  if (!roleAtLeast(role, min))
    throw apiError(
      "FORBIDDEN",
      min === "owner"
        ? "소유자만 사용할 수 있습니다"
        : `${min === "admin" ? "관리자" : "멤버"} 이상만 사용할 수 있습니다`,
    );
}

/** 본문에 allowed 밖 필드가 있으면 admin 이상 — 없으면 멤버면 된다 */
function requireFields(role: TeamRole | undefined, body: unknown, allowed: ReadonlySet<string>): void {
  requireAtLeast(role, hasFieldOutside(body, allowed) ? "admin" : "member");
}

// ── 읽기 ────────────────────────────────────────────────────

/**
 * 워크스페이스 멤버면 누구나 — GET /channels·/channels/:id·/channels/:id/members·/agents·/people·/search·
 * /runs/:id·/channels/:id/conversations·/conversations/:id·/conversations/:id/messages·/conversations/:id/threads/:rootId/messages
 */
export function authorizeRead(role: TeamRole | undefined): void {
  requireAtLeast(role, "member");
}

/** GET /ops/status(admin 이상) */
export function authorizeOpsRead(role: TeamRole | undefined): void {
  requireAtLeast(role, "admin");
}

// ── 채널 ────────────────────────────────────────────────────

const CREATE_FIELDS: ReadonlySet<string> = new Set([...MEMBER_EDITABLE_CHANNEL_FIELDS, "visibility"]);
/** POST /channels — 이름·주제·공개 범위는 누구나, 프롬프트·릴레이 정책을 실으면 admin 이상 */
export function authorizeChannelCreate(role: TeamRole | undefined, body: unknown): void {
  requireFields(role, body, CREATE_FIELDS);
}

/** PATCH /channels/:id — 이름·주제는 누구나, 그 밖(프롬프트·릴레이 정책·일일 한도·공개 범위)이 섞이면 통째로 admin 이상 */
export function authorizeChannelPatch(role: TeamRole | undefined, body: unknown): void {
  requireFields(role, body, MEMBER_EDITABLE_CHANNEL_FIELDS);
}

/** POST /channels/:id/members — 에이전트면 promptOverride·autoRespond 를 실을 때 admin 이상, 사람 멤버는 누구나 */
export function authorizeChannelMemberAdd(role: TeamRole | undefined, body: unknown): void {
  const agent =
    typeof body === "object" && body !== null && (body as { memberType?: unknown }).memberType === "agent";
  if (agent) requireFields(role, body, MEMBER_EDITABLE_AGENT_MEMBER_FIELDS);
  else requireAtLeast(role, "member");
}

/** PATCH /channels/:id/members/:memberId — aliases 는 누구나, promptOverride·autoRespond 가 섞이면 통째로 admin 이상 */
export function authorizeChannelAgentPatch(role: TeamRole | undefined, body: unknown): void {
  requireFields(role, body, MEMBER_EDITABLE_AGENT_MEMBER_FIELDS);
}

/** DELETE /channels/:id/members/:memberId — 누구나 */
export function authorizeChannelMemberRemove(role: TeamRole | undefined): void {
  requireAtLeast(role, "member");
}

/** POST /channels/:id/archive(admin 이상) */
export function authorizeChannelArchive(role: TeamRole | undefined): void {
  requireAtLeast(role, "admin");
}

/** POST /channels/:id/unarchive(admin 이상) */
export function authorizeChannelUnarchive(role: TeamRole | undefined): void {
  requireAtLeast(role, "admin");
}

// ── 세션(채널 세션 스펙 「권한」 장) ──────────────────────────────────

/** 새 세션(wire message.send 의 newConversation) — 정책 members 면 누구나, managers 면 그 채널의 세션 관리자와 admin 이상 */
export function authorizeConversationCreate(
  role: TeamRole | undefined,
  policy: SessionPolicy,
  isManager: boolean,
): void {
  requireAtLeast(role, "member");
  if (policy.create === "members" || isManager || roleAtLeast(role, "admin")) return;
  throw apiError("FORBIDDEN", "이 채널은 세션 관리자만 새 세션을 만들 수 있습니다");
}

/** PATCH /conversations/:id — 제목·닫기·다시 열기. 만든 사람(자기 세션), 세션 관리자, admin 이상 */
export function authorizeConversationManage(
  role: TeamRole | undefined,
  actor: { isCreator: boolean; isManager: boolean },
): void {
  requireAtLeast(role, "member");
  if (actor.isCreator || actor.isManager || roleAtLeast(role, "admin")) return;
  throw apiError("FORBIDDEN", "만든 사람, 세션 관리자, 관리자 이상만 이 세션을 변경할 수 있습니다");
}

/**
 * 러너 에이전트의 세션 설정(세션 설정 스펙 S2·5.3) — GET·PATCH /conversations/:id/agent-settings 와 새 세션 첫 글의 agentSettings 가
 * 같은 판정을 쓴다. 그 대화를 못 읽으면 404. 권한 모드가 default 보다 높으면(acceptEdits) 그 러너(연결)의 주인·admin 이상 — 비교 기준은
 * 지금 값이 아니라 default 다(내린 뒤 되돌리지 못하는 일이 없게). ceiling 은 그 러너가 hello 로 알린 상한 — 넘으면 누구도 못 고른다
 * (VALIDATION, 러너가 끊겨 null 이면 대조를 건너뛴다 — 런에서 러너가 RUNNER_CEILING 으로 거절한다). permissionMode 가 undefined 면
 * 권한을 바꾸지 않는 요청이다
 */
export function authorizeSessionSettings(input: {
  canRead: boolean;
  ownsConnection: boolean;
  role: TeamRole | undefined;
  permissionMode: RunnerPermissionMode | null | undefined;
  ceiling: RunnerPermissionMode | null;
}): void {
  if (!input.canRead) throw apiError("NOT_FOUND", "conversation not found");
  requireAtLeast(input.role, "member");
  const mode = input.permissionMode;
  if (mode === undefined || mode === null) return;
  if (
    permissionModeRank(mode) > permissionModeRank("default") &&
    !input.ownsConnection &&
    !roleAtLeast(input.role, "admin")
  )
    throw apiError(
      "FORBIDDEN",
      "러너 소유자와 관리자 이상만 default보다 높은 권한 모드를 선택할 수 있습니다",
    );
  if (input.ceiling !== null && permissionModeRank(mode) > permissionModeRank(input.ceiling))
    throw apiError("VALIDATION", `러너의 최대 권한(${input.ceiling})보다 높은 권한 모드입니다`, {
      field: "permissionMode",
    });
}

/** PUT·DELETE /channels/:id/session-managers/:userId(admin 이상). 세션 정책은 PATCH /channels/:id 의 필드 가르기가 본다(admin) */
export function authorizeSessionManagers(role: TeamRole | undefined): void {
  requireAtLeast(role, "admin");
}

// ── 연결(연결 탭 통합 스펙 5장) — Gateway·러너와 그 안의 프로젝트·에이전트 ─────────────────────
// 프로젝트·에이전트는 따로 주인을 갖지 않고 자기가 속한 연결의 주인을 따른다(5.1). 주인 여부는 부르는 쪽이 읽어 넘긴다
// (modules/connections/owner.ts) — 연결이 없으면(삭제된 Gateway·폐기 안 된 러너 없음) 주인도 없다(false)

/** 이 연결을 다루는 사람 — role 은 그 요청의 역할, ownsConnection 은 그 연결의 주인인가 */
export type ConnectionActor = { role: TeamRole | undefined; ownsConnection: boolean };

/** 그 연결의 주인(member 이상)이거나 admin 이상 */
function requireConnection(actor: ConnectionActor): void {
  requireAtLeast(actor.role, "member");
  if (actor.ownsConnection || roleAtLeast(actor.role, "admin")) return;
  throw apiError("FORBIDDEN", "연결 소유자와 관리자 이상만 사용할 수 있습니다");
}

/** 두 연결 사이로 옮기기 — admin 이상, 또는 두 쪽이 다 자기 연결인 member(5.2 — 남의 Gateway·컴퓨터에 일을 떠넘기지 못하게) */
function requireBothOwned(role: TeamRole | undefined, ownsBoth: boolean): void {
  requireAtLeast(role, "member");
  if (ownsBoth || roleAtLeast(role, "admin")) return;
  throw apiError("FORBIDDEN", "두 연결의 소유자와 관리자 이상만 이동할 수 있습니다");
}

/** POST /gateways·POST /setup/runner-tokens — 멤버면 누구나(member 의 Gateway 는 승인 대기로 만들어진다) */
export function authorizeConnectionCreate(role: TeamRole | undefined): void {
  requireAtLeast(role, "member");
}

/**
 * 연결 관리 — PATCH·DELETE /gateways/:id, 브리지 토큰 발급·폐기, 러너 토큰 다시 발급·폐기
 */
export function authorizeConnectionManage(actor: ConnectionActor): void {
  requireConnection(actor);
}

/** 연결의 주소·토큰 목록·설치 정보 보기 — GET /gateways/:id/bridge-tokens, 걸러진 GET /setup/status·/setup/runner-tokens·/gateways */
export function authorizeConnectionRead(actor: ConnectionActor): void {
  requireConnection(actor);
}

/**
 * Gateway 를 승인할 수 있는가(admin 이상, 연결 탭 통합 스펙 5.4) — 승인 단추(authorizeGatewayApprove)와 서비스의 두 자리(만들 때 자동
 * 승인·주소를 바꿀 때 승인 유지)가 함께 본다. 한쪽만 바뀌면 「승인할 수 없는 사람이 만들면 승인된다」가 생긴다
 */
export function canApproveGateway(role: TeamRole | undefined): boolean {
  return roleAtLeast(role, "admin");
}

/** POST /gateways/:id/approve(admin 이상) */
export function authorizeGatewayApprove(role: TeamRole | undefined): void {
  if (!canApproveGateway(role)) throw apiError("FORBIDDEN", "관리자 이상만 사용할 수 있습니다");
}

// ── 에이전트 ─────────────────────────────────────────────────

/** GET /agents/discover — 그 Gateway 의 주인·admin 이상 */
export function authorizeAgentDiscover(actor: ConnectionActor): void {
  requireConnection(actor);
}

/** POST /agents — 그 Gateway(OpenClaw)·그 프로젝트의 러너(러너 에이전트)의 주인·admin 이상 */
export function authorizeAgentRegister(actor: ConnectionActor): void {
  requireConnection(actor);
}

/** PATCH /agents/:id·아바타 — 핸들·이름·아바타·메모(러너는 지시)·켜기/끄기. 그 에이전트 연결의 주인·admin 이상 */
export function authorizeAgentPatch(actor: ConnectionActor): void {
  requireConnection(actor);
}

/** DELETE /agents/:id(보관)·POST /agents/:id/restore — 그 에이전트 연결의 주인·admin 이상. 연결이 없으면 admin 이상 */
export function authorizeAgentArchive(actor: ConnectionActor): void {
  requireConnection(actor);
}

/** PUT /agents/:id/gateway — admin 이상, 또는 원래 Gateway 와 옮길 Gateway 가 둘 다 자기 것 */
export function authorizeAgentMoveGateway(role: TeamRole | undefined, ownsBoth: boolean): void {
  requireBothOwned(role, ownsBoth);
}

// ── 러너(러너 일반화 스펙 6장) ─────────────────────────────────────

/**
 * 러너 관리 — GET /runners/:id/fs·/runners/:id/projects, POST /runners/:id/projects, PATCH /runner-projects/:id,
 * POST /runner-projects/:id/archive·/check. 그 러너의 주인·admin 이상. 러너 에이전트 만들기·고치기는 POST·PATCH /agents 의 정책
 */
export function authorizeRunnerManage(actor: ConnectionActor): void {
  requireConnection(actor);
}

/** POST /runner-projects/:id/move — admin 이상, 또는 두 러너가 다 자기 것 */
export function authorizeProjectMove(role: TeamRole | undefined, ownsBoth: boolean): void {
  requireBothOwned(role, ownsBoth);
}
