import { z } from "zod";
import { ErrorCode, Id } from "../common";
import { InboundDeliver, OutboundMessage } from "../bridge";
import type { ControlResult, RunnerControlCall } from "../control";
import {
  EffortName,
  ApprovalDecision,
  BACKGROUND_TASKS_MAX,
  BackgroundTask,
  permissionModeRank,
  RUNNER_PERMISSION_MODES,
  RunnerContextBreakdown,
  RunnerEffort,
  RUNNER_EFFORTS,
  RUNNER_MODEL_CATALOG_MAX,
  RunnerModelEntry,
  RunnerModelOption,
  RunnerPermissionMode,
  RunnerProgram,
  RunnerProgramIssue,
  RunnerProgramLogin,
  RunnerToolNames,
} from "../domain";
import {
  BoardTreeKept,
  BoardTreeStatus,
  PROJECT_PRS_MAX,
  PROJECT_PRS_WATCHED,
  ProjectPr,
  ProjectPrError,
  ProjectStatus,
} from "../board";
import { AGENT_COMMANDS_MAX, AgentCommand } from "../commands";
import { isSubagentLifecycle, readLegacySubagentName, RunEvent, subagentRunIdOf } from "../events";
import { RemoteUpdateAck, RemoteUpdateVersion } from "../setup";
import { type OutboundSurface, OutboundSurfaceResult, SurfaceId } from "../surfaces";
import { type AppMcpCeiling, AppMcpMode, McpAutoAllowMap, McpServers, RunnerBotBuiltinTools } from "./mcp";

// `/runner` 계약(러너 스펙 3장, 계획 판정 P1) — Socket.IO 네임스페이스, 프레임은 이벤트 이름 + ack. 경계에서 이 Zod 로 파싱한다.
// 하트비트는 Socket.IO 가 한다 — ping/pong 프레임은 두지 않는다

export * from "./failures";
export * from "./prompt";
export * from "./bot-templates";
export * from "./mcp";
export { permissionModeRank, RUNNER_PERMISSION_MODES, RunnerPermissionMode, RunnerProgram };

export const RUNNER_NAMESPACE = "/runner";
/** 첨부 바이트 HTTP(GET·POST, 러너 토큰) — 브리지의 /bridge/attachments 와 같은 모양 */
export const RUNNER_ATTACHMENTS_PATH = "/runner/attachments";
/** 2 — 러너는 천장만 쥐고 서버가 run.start 에 에이전트 정의를 싣는다(러너 일반화 스펙 3장). 옛 러너(1)는 PROTOCOL_MISMATCH */
export const RUNNER_PROTOCOL = 2;

// commands — run.start 의 deliver.command 를 그대로 프롬프트로 보내고 commands.list 에 답한다(에이전트 명령 C7·C8)
// remoteUpdate — runner.update 에 답한다. remoteUpdateOff — 그 머신의 설정이 원격 업데이트를 껐다(원격 업데이트 스펙 U1·U8). hello 가
// strict 라 최상위에 새 키를 두면 옛 서버가 새 러너를 거절한다 — 켜짐·꺼짐은 능력 문자열로 싣는다(옛 서버는 모르는 능력을 버린다)
export const RunnerCapability = z.enum([
  "threads",
  "interrupt",
  "approvals",
  "attachments",
  "worktrees",
  "commands",
  // 봇(러너 봇 스펙 B7) — run.start.agent.bot·commands.list 의 bot 갈래를 받는다. 없는 러너에는 봇 런을 보내지 않는다
  "bots",
  // 봇 MCP(러너 봇 2부 스펙 T5) — run.start.agent.bot.mcpServers·mcpAutoAllow 를 받는다. 없는 러너에 MCP 가 있는 봇 런은 보내지 않는다
  "botMcp",
  // 「이 러너 설정 제어」(T7) — run.start.agent.bot.builtinTools 에 runnerControl 이면 러너 제어 도구를 dodok MCP 에 싣는다
  "runnerControl",
  "remoteUpdate",
  "remoteUpdateOff",
  // 백그라운드 작업(백그라운드 작업 스펙 6장) — tasks.update·run.followup 을 내고 task.stop·session.release 를 받는다. 없는 러너에는
  // 서버가 새 프레임을 보내지 않는다(옛 러너는 첫 result 에서 CLI 를 닫는 지금 동작 그대로)
  "backgroundTasks",
  // 헤더 시간대 — InboundContext.timeZone 으로 본문 시각을 그리고 `시각 기준:` 줄을 싣는다. 없는 러너에는 서버가 턴 사실(buildTurnFacts)도
  // UTC 로 찍는다(옛 러너 본문은 UTC 라 한 턴 안에서 시간대가 섞이지 않게)
  "headerTimeZone",
  // 제어 도구 오류 코드 OUT_OF_SCOPE 를 안다 — 없는 러너(옛 ErrorCode 라 ControlResult 파싱이 깨진다)에는 서버가 NOT_FOUND 로 낸다
  "outOfScope",
  // 앱의 러너 설정(러너 설정 앱 스펙) — hello 결과 settings·settings.apply·path.check 를 받고, 받은 설정을 머신 천장과 겹쳐 쓴다.
  // 없는 러너에는 서버가 설정을 보내지 않는다(옛 러너는 로컬 설정만 쓴다)
  "appSettings",
  // 머신 천장이 있다(설정 파일 ceiling·옛 모양) — 이때만 hello 의 roots·programs[].ceiling 이 천장 값이다. 없으면 그 값은 앱 설정
  // 캐시의 실효값이라, 앱 설정 행이 없는 서버는 hello 로 첫 설정을 만들지 않고 안전한 기본값(DEFAULT_RUNNER_SETTINGS)으로 시작한다
  "appSettingsCeiling",
  // 원격 다시 시작(러너 다시 시작 스펙 4.1) — runner.restart 에 답한다. 없는 러너에는 서버가 명령을 보내지 않고 화면은 버튼을 끈다.
  // remoteUpdateOff 여도 다시 시작은 막지 않는다(코드가 바뀌지 않는 동작)
  "remoteRestart",
  // 서브에이전트 활동(서브에이전트 보기 스펙 S13) — 소속 칸이 붙은 run.event 와 subagent.events 를 낸다
  "subagentEvents",
  // 문서 도구(문서 스펙 6.2) — 서버가 기능 documents 를 알리면 publish_document·read_document 를 싣는다
  "documents",
  // create_board_items 의 onOwnInitiative 를 싣는다 — 없는 러너에는 서버가 스스로 추가하라는 줄을 보내지 않는다
  "boardSelfAdd",
  // 프로젝트의 브랜치·커밋·PR 읽기 — project.status 에 답한다
  "projectStatus",
  // 카드 도구(A2UI 스펙 5.7) — 서버가 기능 a2ui 를 알리면 show_ui·update_ui 를 싣는다
  "a2ui",
  // 현황판이 맡긴 일의 워크트리 — boardTree.create·status·remove 에 답한다
  "boardTrees",
  // 화면의 「모델 목록 새로고침」 — models.refresh 에 답한다
  "modelsRefresh",
  // 이어 가는 대화의 모델 — run.start.agent.keepModel 로 실행한다. 없는 러너는 「기본」이면 그때의 기본으로 실행한다
  "keepModel",
]);
export type RunnerCapability = z.infer<typeof RunnerCapability>;

/** 능력 `bots` 가 없는 러너 — 봇 만들기 잠금 사유와 봇 런의 run_error 가 같은 글(러너 봇 스펙 B7) */
export const RUNNER_BOTS_UPDATE_MESSAGE = "러너를 업데이트하세요(봇은 0.9.0부터)";

/** 능력 `botMcp` 가 없는 러너에 MCP 가 있는 봇 런 — run_error 글(러너 봇 2부 스펙 T5) */
export const RUNNER_BOT_MCP_UPDATE_MESSAGE = "러너를 업데이트하세요(봇 도구는 0.10.0부터)";

/** queuedPosition 이 있으면 러너 동시 상한에 걸려 기다린다 — 어댑터가 RUN_QUEUED 를 낸다 */
export const RunnerRunAck = z.object({
  runId: Id,
  admission: z.enum(["dispatch", "drop"]),
  queuedPosition: z.int().min(1).optional(),
  /** 기다리는 까닭이 붙든 프로세스일 때 그 수(백그라운드 작업 스펙 D7) — 어댑터가 RUN_QUEUED.heldSlots 로 싣는다 */
  heldSlots: z.int().min(0).optional(),
  reason: z.string().optional(),
});
export type RunnerRunAck = z.infer<typeof RunnerRunAck>;

// RunEvent 변형마다 seq·ts 를 뺀다 — 서버가 붙인다. 러너가 실어 보내도 strip 으로 버린다
type OmitSeqTs<T> = T extends z.ZodObject<infer S, infer C> ? z.ZodObject<Omit<S, "seq" | "ts">, C> : never;
type OmitEach<T extends readonly unknown[]> = { -readonly [K in keyof T]: OmitSeqTs<T[K]> };
type RunEventBodyOptions = OmitEach<typeof RunEvent.options>;
// map 은 튜플 모양을 잃는다 — 변형마다 같은 omit 이라 모양은 위 매핑 타입과 같다
const runEventBodyOptions = RunEvent.options.map((o) =>
  (o as z.ZodObject).omit({ seq: true, ts: true }),
) as unknown as RunEventBodyOptions;
const runEventBodyUnion = z.discriminatedUnion("type", runEventBodyOptions);
export const RunEventBodySchema = Object.assign(z.preprocess(readLegacySubagentName, runEventBodyUnion), {
  options: runEventBodyUnion.options,
});

export const RunnerRunEvent = z.object({ runId: Id, event: RunEventBodySchema });
export type RunnerRunEvent = z.infer<typeof RunnerRunEvent>;

/**
 * 러너가 꺼지느라(SIGINT·SIGTERM) 멈춘 턴의 run.final stopReason — 어댑터가 사람 중지(`aborted`)와 가르고
 * `ADAPTER_UNAVAILABLE` 로 닫는다(「다시 실행」이 붙게)
 */
export const RUNNER_SHUTDOWN_STOP_REASON = "runner_shutdown";

/**
 * 드라이버가 없는 프로그램을 러너 설정에 적었을 때 hello `programs` 줄의 `reason` — 꺼진 것과 같지만 사유와 함께 알린다.
 * 웹은 이 사유를 「설치되지 않음」이 아니라 「업데이트 필요」로 그린다. 러너와 웹이 같은 값을 쓴다
 */
export const RUNNER_NO_DRIVER_REASON = "이 러너 판본에는 이 프로그램의 드라이버가 없습니다";

/** 그 프롬프트 턴의 result. costUsd 는 세션 누적 비용의 런 전후 차이(ADR 0007 5.9) */
export const RunnerRunFinal = z.object({
  runId: Id,
  text: z.string(),
  stopReason: z.string(),
  usage: z
    .object({
      inputTokens: z.int().optional(),
      outputTokens: z.int().optional(),
      /** 그 턴의 마지막 API 호출 입력(+캐시) 토큰 — 컨텍스트 사용률의 분자. 옛 러너는 싣지 않는다 */
      contextTokens: z.int().min(0).optional(),
      /** 그 모델의 컨텍스트 창 크기 — 사용률의 분모. 옛 러너는 싣지 않는다 */
      contextWindow: z.int().min(1).optional(),
      /** 런 끝 컨텍스트 세부(작성기 칩 스펙 C7) — 받지 못했으면 없다. 옛 러너는 싣지 않는다 */
      contextBreakdown: RunnerContextBreakdown.optional(),
    })
    .optional(),
  costUsd: z.number().min(0).optional(),
  costKind: z.enum(["api", "subscription_estimate"]),
});
export type RunnerRunFinal = z.infer<typeof RunnerRunFinal>;

/** result 전에 SDK 예외·CLI 종료가 났을 때만. 로그인 문제는 PROVIDER_AUTH */
export const RunnerRunError = z.object({ runId: Id, code: ErrorCode, message: z.string().max(2000) });
export type RunnerRunError = z.infer<typeof RunnerRunError>;

export const RunnerRunAbort = z.object({ runId: Id });
export type RunnerRunAbort = z.infer<typeof RunnerRunAbort>;

/**
 * 러너 `post` 의 outboundId 접두사. 어댑터가 최종 답을 `runner-final:<runId>` 로 저장하므로 러너가 고른 id 는 이 접두사로 묶는다 —
 * 그 키(와 다른 메시지의 external_id)를 먼저 써서 최종 답을 막거나 남의 메시지 id 를 돌려받지 못하게(최종 리뷰 M4)
 */
export const RUNNER_POST_ID_PREFIX = "runner-post:";

/** dodok 도구 `mcp__dodok__post` — 첨부는 먼저 /runner/attachments 로 올린 artifact id */
export const RunnerOutboundPost = OutboundMessage.safeExtend({
  outboundId: z
    .string()
    .min(RUNNER_POST_ID_PREFIX.length + 1)
    .max(128)
    .startsWith(RUNNER_POST_ID_PREFIX),
});
export type RunnerOutboundPost = z.infer<typeof RunnerOutboundPost>;
export const RunnerOutboundAck = z.union([
  // surfaceId 는 카드를 보냈을 때만
  z.object({ ok: z.literal(true), messageId: Id, surfaceId: SurfaceId.optional() }),
  z.object({ ok: z.literal(false), code: ErrorCode, message: z.string() }),
]);
export type RunnerOutboundAck = z.infer<typeof RunnerOutboundAck>;
export const RunnerSurfaceAck = z.union([
  OutboundSurfaceResult.extend({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), code: ErrorCode, message: z.string() }),
]);
export type RunnerSurfaceAck = z.infer<typeof RunnerSurfaceAck>;

/** canUseTool 이 불렸다(러너 스펙 6장). summary 는 작업 디렉터리 상대 경로로 — 밖이면 `<작업 디렉터리 밖>`, 밖 접근 허용을 켠 에이전트면 원문 */
export const RunnerApprovalRequested = z.object({
  providerApprovalId: z.string().min(1).max(128),
  runId: Id,
  sessionKey: z.string(),
  toolCallId: z.string(),
  toolName: z.string().max(128),
  summary: z.string().max(400),
  /**
   * 도구 입력 JSON 전체(가림·숨김 글자 드러내기는 summary 와 같은 규칙, 넘으면 끝을 자르고 표시) — 카드의 「전체 보기」.
   * 선택: 옛 러너는 보내지 않는다(그때 카드는 요약만)
   */
  args: z.string().max(16_000).optional(),
  canAllowAlways: z.boolean(),
});
export type RunnerApprovalRequested = z.infer<typeof RunnerApprovalRequested>;

/**
 * 승인하면 넓어지는 것을 요약(summary)의 첫 줄에 싣는다 — 옛 서버의 카드에도 보인다. 러너는 요약의 줄바꿈을 `⏎` 로 바꾸므로 명령이 이
 * 줄을 지어낼 수 없다. 카드는 이 줄을 코드 글꼴 밖에 보인다
 */
export const APPROVAL_NOTICES = {
  sandbox: "승인하면 샌드박스 밖에서 실행됩니다.",
  confined:
    "승인하면 작업 디렉터리 밖의 파일에도 접근합니다. 이 컴퓨터의 Codex에 저장된 허용 규칙이 있어 네트워크는 계속 막힙니다.",
  outside: "작업 디렉터리 밖의 파일을 변경합니다.",
  protected: "설정이나 자동 실행 파일을 변경합니다.",
} as const;

/** 요약에서 안내 줄을 가른다 — 없으면 요약 그대로 */
export function splitApprovalNotice(summary: string): { notice?: string; text: string } {
  const cut = summary.indexOf("\n");
  const first = cut < 0 ? summary : summary.slice(0, cut);
  return (Object.values(APPROVAL_NOTICES) as string[]).includes(first)
    ? { notice: first, text: cut < 0 ? "" : summary.slice(cut + 1) }
    : { text: summary };
}

/** 콜백 signal 이 끊겼다(런 중지 등) — 카드는 철회로 닫힌다 */
export const RunnerApprovalWithdrawn = z.object({ providerApprovalId: z.string() });
export type RunnerApprovalWithdrawn = z.infer<typeof RunnerApprovalWithdrawn>;

/** 기한(판정 P5)이 지나 서버가 보내는 거절은 reason: "expired" */
export const RunnerApprovalResolve = z.object({
  providerApprovalId: z.string(),
  decision: ApprovalDecision,
  reason: z.enum(["expired"]).optional(),
});
export type RunnerApprovalResolve = z.infer<typeof RunnerApprovalResolve>;

// ── 백그라운드 작업(백그라운드 작업 스펙 5.3·5.4·5.5) — 능력 backgroundTasks 인 러너만

/** 러너 → 서버. 그 세션 프로세스의 작업 전체(바꿔 끼우는 값) — 프로세스가 닫히면 빈 목록 */
export const RunnerTasksUpdate = z.object({
  sessionKey: z.string(),
  tasks: z.array(BackgroundTask).max(BACKGROUND_TASKS_MAX),
});
export type RunnerTasksUpdate = z.infer<typeof RunnerTasksUpdate>;

export const RUNNER_SUBAGENT_EVENTS_MAX = 200;
/**
 * 러너 → 서버(능력 subagentEvents). run.final·run.error 를 이미 보낸 런의 서브에이전트 활동 — 서버가 그 런의 기록에 이어 붙인다.
 * 소속 칸이 있는 이벤트와 SUBAGENT_* 만 싣는다
 */
export const RunnerSubagentEvents = z.object({
  sessionKey: z.string(),
  originRunId: Id,
  events: z
    .array(
      RunEventBodySchema.refine(
        (e) => isSubagentLifecycle(e) || subagentRunIdOf(e) !== undefined,
        "event is not attributed to a subagent",
      ),
    )
    .min(1)
    .max(RUNNER_SUBAGENT_EVENTS_MAX),
});
export type RunnerSubagentEvents = z.infer<typeof RunnerSubagentEvents>;

/** 러너 → 서버(ack). CLI 가 작업 알림 뒤 스스로 연 턴에 서버의 추가 응답 런을 청한다 */
export const RunnerFollowupRequest = z.object({
  sessionKey: z.string(),
  originRunId: Id,
  taskIds: z.array(z.string().min(1).max(128)).min(1).max(BACKGROUND_TASKS_MAX),
});
export type RunnerFollowupRequest = z.infer<typeof RunnerFollowupRequest>;

/** 거절이면 러너는 그 턴을 interrupt 하고 모은 메시지를 버린다 — 거절 알림은 서버가 스레드에 남긴다 */
export const RunnerFollowupResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), runId: Id, deliver: InboundDeliver }),
  z.object({ ok: z.literal(false), reason: z.enum(["limit", "archived", "inactive", "closed", "unknown"]) }),
]);
export type RunnerFollowupResult = z.infer<typeof RunnerFollowupResult>;

/** 서버 → 러너(ack). 화면의 「종료」 — 끈 결과는 tasks.update 로 돌아온다 */
export const RunnerTaskStop = z.object({ sessionKey: z.string(), taskId: z.string().min(1).max(128) });
export type RunnerTaskStop = z.infer<typeof RunnerTaskStop>;
export const RunnerTaskStopResult = z.object({ ok: z.boolean() });
export type RunnerTaskStopResult = z.infer<typeof RunnerTaskStopResult>;

/** 서버 → 러너. 세션 닫기·보관·내보내기 — 그 세션의 작업을 모두 끄고 붙든 프로세스를 닫는다 */
export const RunnerSessionRelease = z.object({ sessionKey: z.string() });
export type RunnerSessionRelease = z.infer<typeof RunnerSessionRelease>;

export interface RunnerClientToServerEvents {
  hello: (p: RunnerHello, ack: (r: RunnerHelloResult) => void) => void;
  "run.session": (p: RunnerRunSession) => void;
  "run.model": (p: RunnerRunModel) => void;
  "run.event": (p: RunnerRunEvent) => void;
  "run.final": (p: RunnerRunFinal) => void;
  "run.error": (p: RunnerRunError) => void;
  "outbound.post": (p: RunnerOutboundPost, ack: (r: RunnerOutboundAck) => void) => void;
  "outbound.surface": (p: OutboundSurface, ack: (r: RunnerSurfaceAck) => void) => void;
  "approval.requested": (p: RunnerApprovalRequested) => void;
  "approval.withdrawn": (p: RunnerApprovalWithdrawn) => void;
  "control.call": (p: RunnerControlCall, ack: (r: ControlResult) => void) => void;
  "tasks.update": (p: RunnerTasksUpdate) => void;
  "subagent.events": (p: RunnerSubagentEvents) => void;
  "programs.update": (p: RunnerProgramsUpdate) => void;
  "run.followup": (p: RunnerFollowupRequest, ack: (r: RunnerFollowupResult) => void) => void;
}

export interface RunnerServerToClientEvents {
  "run.start": (p: RunnerRunStart, ack: (r: RunnerRunAck) => void) => void;
  "run.abort": (p: RunnerRunAbort) => void;
  "approval.resolve": (p: RunnerApprovalResolve) => void;
  "fs.list": (p: RunnerProjectRef, ack: (r: RunnerFsListResult) => void) => void;
  "project.check": (p: RunnerProjectRef, ack: (r: RunnerProjectCheckResult) => void) => void;
  "project.status": (p: RunnerProjectStatusRead, ack: (r: RunnerProjectStatusResult) => void) => void;
  "worktree.create": (p: RunnerWorktreeCreate, ack: (r: RunnerWorktreeCreateResult) => void) => void;
  "worktree.remove": (p: RunnerWorktreeRemove, ack: (r: RunnerWorktreeRemoveResult) => void) => void;
  "boardTree.create": (p: RunnerBoardTree, ack: (r: RunnerBoardTreeCreateResult) => void) => void;
  "boardTree.status": (p: RunnerBoardTree, ack: (r: RunnerBoardTreeStatusResult) => void) => void;
  "boardTree.remove": (p: RunnerBoardTreeRemove, ack: (r: RunnerBoardTreeRemoveResult) => void) => void;
  "commands.list": (p: RunnerCommandsList, ack: (r: RunnerCommandsListResult) => void) => void;
  "models.refresh": (
    p: z.infer<typeof RunnerModelsRefresh>,
    ack: (r: RunnerModelsRefreshResult) => void,
  ) => void;
  "runner.update": (p: RunnerUpdate, ack: (r: RunnerUpdateResult) => void) => void;
  "runner.restart": (p: RunnerRestart, ack: (r: RunnerRestartResult) => void) => void;
  "task.stop": (p: RunnerTaskStop, ack: (r: RunnerTaskStopResult) => void) => void;
  "session.release": (p: RunnerSessionRelease) => void;
  "settings.apply": (p: RunnerSettingsApply, ack: (r: RunnerSettingsReport) => void) => void;
  "path.check": (p: RunnerPathCheck, ack: (r: RunnerPathCheckResult) => void) => void;
}

// ── 원격 업데이트(원격 업데이트 스펙 U3) — 서버 → 러너 ack 요청. 러너는 npm 의 그 판(지금보다 높은 정확한 semver)을 자기 전역 자리에
// 설치하고 ok 로 답한 뒤 같은 인자로 스스로 다시 띄운다

export const RunnerUpdate = z.object({ version: RemoteUpdateVersion });
export type RunnerUpdate = z.infer<typeof RunnerUpdate>;
export const RunnerUpdateResult = RemoteUpdateAck;
export type RunnerUpdateResult = RemoteUpdateAck;
/** runner.update ack 상한 — 러너는 npm 설치(상한 RUNNER_NPM_INSTALL_TIMEOUT_MS)를 끝내고 답한다 */
export const RUNNER_UPDATE_ACK_TIMEOUT_MS = 170_000;
/** 러너가 npm 설치를 끊는 시간 — ack 상한보다 앞선다 */
export const RUNNER_NPM_INSTALL_TIMEOUT_MS = 150_000;

// ── 원격 다시 시작(러너 다시 시작 스펙 4.1) — 서버 → 러너 ack 요청. 러너는 지금 설정 파일을 검사하고 ok 로 답한 뒤 같은 판·같은
// 인자로 스스로 다시 띄운다(설치 없음). 검사가 실패하면 거절하고 붙은 채로 남는다

export const RunnerRestart = z.object({}).strict();
export type RunnerRestart = z.infer<typeof RunnerRestart>;
export const RunnerRestartResult = RemoteUpdateAck;
export type RunnerRestartResult = RemoteUpdateAck;
/**
 * runner.restart ack 상한 — 러너는 설정 검사(CHECK_TIMEOUT_MS 20초)를 끝내고 다시 띄우기 전에 답하므로 ack 가 덮는 것은 검사뿐이다. 값은
 * 요청 하나의 예산(검사 20초 + 다시 붙기 대기 RUNNER_RESTART_RECONNECT_TIMEOUT_MS 70초)으로 둔다
 */
export const RUNNER_RESTART_ACK_TIMEOUT_MS = 90_000;
/**
 * ok 를 받은 뒤 그 러너가 다른 bootId 로 다시 hello 하기를 서버가 기다리는 상한 — 서비스 다시 시작(60초) + 새 프로세스의 hello. 검사(20초)
 * 와 더해도 RUNNER_RESTART_ACK_TIMEOUT_MS 안이라 요청 하나가 그 예산을 넘지 않는다
 */
export const RUNNER_RESTART_RECONNECT_TIMEOUT_MS = 70_000;

// ── 천장·프로젝트(러너 일반화 스펙 2·3장) — 러너는 천장(루트·프로그램·권한 상한)만 쥐고, 서버가 run.start 에 에이전트 정의를
// 통째로 싣는다

/** 러너 로컬 설정의 루트 id — 바꾸면 그 루트의 프로젝트가 「루트 없음」이 된다 */
export const RunnerRootId = z.string().regex(/^[a-z0-9-]{1,32}$/, "root id must match [a-z0-9-]{1,32}");
export type RunnerRootId = z.infer<typeof RunnerRootId>;

/**
 * 루트 안의 상대 경로 — 서버·러너가 같은 스키마로 거른다. 빈 문자열은 루트 자신. `/` 로만 나누고 `..`·`.`·빈 성분·NUL·`\`·앞 `/`
 * 는 거절한다. 러너는 이 검사를 믿지 않고 realpath 로 루트 안인지 다시 본다(심볼릭 링크는 글자로 못 거른다)
 */
export const RunnerRelPath = z
  .string()
  .max(512)
  .refine(
    (p) =>
      p === "" ||
      (!p.includes("\0") &&
        !p.includes("\\") &&
        p.split("/").every((part) => part !== "" && part !== "." && part !== "..")),
    "relPath must be a relative path inside the root",
  );
export type RunnerRelPath = z.infer<typeof RunnerRelPath>;

/** 루트 하나 안의 디렉터리 — 프로젝트의 자리이자 fs.list·project.check 요청 */
export const RunnerProjectRef = z.object({ rootId: RunnerRootId, relPath: RunnerRelPath });
export type RunnerProjectRef = z.infer<typeof RunnerProjectRef>;

/** project.status — 자리와 읽을 PR 만 받는다. 명령이나 옵션은 받지 않는다 */
export const RunnerProjectStatusRead = RunnerProjectRef.extend({
  prs: z.boolean(),
  /** 항목에 연결한 PR — 이 저장소의 것이면 열린 목록에 없어도 읽는다. repo 는 `호스트/소유자/저장소` */
  watch: z
    .array(z.object({ repo: z.string().max(300), number: z.int().min(1) }))
    .max(PROJECT_PRS_WATCHED)
    .default([]),
});
export type RunnerProjectStatusRead = z.infer<typeof RunnerProjectStatusRead>;
export const RunnerProjectStatusResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    status: ProjectStatus,
    /** prs 를 물었을 때만. 열린 것과 watch 로 물은 것 */
    prs: z
      .discriminatedUnion("ok", [
        z.object({
          ok: z.literal(true),
          items: z.array(ProjectPr).max(PROJECT_PRS_MAX + PROJECT_PRS_WATCHED),
        }),
        z.object({ ok: z.literal(false), reason: ProjectPrError }),
      ])
      .optional(),
  }),
  z.object({ ok: z.literal(false), reason: z.enum(["not_git", "missing", "git_missing", "failed"]) }),
]);
export type RunnerProjectStatusResult = z.infer<typeof RunnerProjectStatusResult>;

/** 프로그램 드라이버가 할 수 있는 것(계획 판정 PR3) — 서버가 그 러너·그 프로그램의 값으로 런 전에 가른다 */
export const RunnerProgramCapability = z.enum([
  "serverSessionIds",
  "approvals",
  "images",
  "interrupt",
  "mcpTools",
  "costs",
]);
export type RunnerProgramCapability = z.infer<typeof RunnerProgramCapability>;

/** 러너가 띄우는 CLI — 머신에 설치된 것(설정 executable 또는 PATH)·SDK 에 든 것. 옛 러너는 싣지 않는다 */
export const RunnerProgramCli = z.enum(["installed", "bundled"]);
export type RunnerProgramCli = z.infer<typeof RunnerProgramCli>;

/** 모르는 추론 강도만 뺀다 — 새 러너의 값 하나로 hello 전체를 거절하지 않게 */
const KNOWN_EFFORTS: ReadonlySet<unknown> = new Set(RUNNER_EFFORTS);
const KnownModelOption = z.preprocess((row) => {
  const efforts = (row as { efforts?: unknown } | null)?.efforts;
  return Array.isArray(efforts)
    ? { ...(row as object), efforts: efforts.filter((e) => KNOWN_EFFORTS.has(e)) }
    : row;
}, RunnerModelOption);

export const RunnerProgramStatus = z.object({
  program: RunnerProgram,
  /** 이 러너가 그 프로그램을 돌릴 수 있나 — 드라이버가 있고 설치돼 있다 */
  available: z.boolean(),
  version: z.string().max(64).optional(),
  auth: z.enum(["ok", "missing", "unknown"]),
  // 모르는 값이면 없는 것으로 읽는다 — 새 러너의 값 하나로 hello 전체를 거절하지 않게
  login: RunnerProgramLogin.optional().catch(undefined),
  cli: RunnerProgramCli.optional().catch(undefined),
  /** 못 쓰는 까닭·로그인 안내 — 경로 원문은 싣지 않는다 */
  reason: z.string().max(200).optional(),
  issue: RunnerProgramIssue.optional().catch(undefined),
  // 문자열이면 받는다 — 모르는 값은 서버가 버린다(hello capabilities 와 같은 까닭)
  capabilities: z.array(z.string()),
  ceiling: z.object({
    maxPermissionMode: RunnerPermissionMode,
    /** 배열이면 에이전트의 allowedTools 는 그 부분집합이어야 한다. null 이면 상한 없음 */
    allowedToolsCeiling: RunnerToolNames.nullable(),
    /**
     * 앱에서 온 MCP 의 천장(러너 봇 2부 스펙 T2·T3) — 러너 로컬 appMcp·appMcpCommands. 이 객체는 strict 가 아니라 옛 서버는 지운다
     * (hello 최상위에 키를 두면 옛 서버가 새 러너를 거절한다). 옛 러너는 싣지 않는다 — 서버는 없으면 "off" 로 읽는다
     */
    appMcp: AppMcpMode.optional(),
    appMcpCommands: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
    /**
     * 작업 디렉터리 밖 접근을 열 수 있는가 — 러너 로컬 allowOutsideWorkdir(기본 false). appMcp 와 같은 까닭으로 이 객체에 둔다. 옛 러너는
     * 싣지 않는다 — 서버는 없으면 false 로 읽는다(옛 러너는 run.start 의 allowOutsideWorkdir 를 모르고 버린다)
     */
    allowOutsideWorkdir: z.boolean().optional(),
  }),
  /**
   * 그 프로그램이 받는 모델(SDK supportedModels — 작성기 칩 스펙 C3). 받지 못했으면 없다. 옛 러너는 싣지 않는다 — 이 객체는
   * strict 가 아니라 옛 서버는 이 키를 지운다(hello 최상위에는 새 키를 두지 않는다)
   */
  models: z.array(KnownModelOption).max(32).optional(),
  /**
   * `models` 에 다 담지 못했을 때의 전체 목록 — 있으면 이것을 쓴다(programModels). 옛 서버는 이 키를 지우고 `models` 만 본다. 모양이
   * 틀리면 없는 것으로 읽는다
   */
  modelCatalog: z.array(RunnerModelEntry).max(RUNNER_MODEL_CATALOG_MAX).optional().catch(undefined),
});
export type RunnerProgramStatus = z.infer<typeof RunnerProgramStatus>;

/** 붙어 있는 동안 달라진 프로그램의 상태(기능 programsUpdate) — 앱에서 프로그램을 켜면 다시 붙지 않아도 보인다. hello 의 값을 통째로 갈아 끼운다 */
export const RunnerProgramsUpdate = z.object({ programs: z.array(RunnerProgramStatus).max(8) });
export type RunnerProgramsUpdate = z.infer<typeof RunnerProgramsUpdate>;

/** 서버 → 러너 models.refresh */
export const RunnerModelsRefresh = z.strictObject({});
/** models.refresh 의 답 — 프로그램의 상태를 모두 다시 확인한 결과. 형식이 틀린 답은 어댑터가 INTERNAL 로 친다 */
export const RunnerModelsRefreshResult = z.object({ programs: z.array(RunnerProgramStatus).max(8) });
export type RunnerModelsRefreshResult = z.infer<typeof RunnerModelsRefreshResult>;
/** 프로그램을 띄워 모델 목록까지 받는다 — Codex 의 확인 제한 시간보다 길게 */
export const RUNNER_MODELS_REFRESH_TIMEOUT_MS = 60_000;

/** 그 프로그램이 받는 모델 — 넓은 목록이 있으면 그것 */
export const programModels = (
  status: Pick<RunnerProgramStatus, "models" | "modelCatalog"> | undefined,
): RunnerModelEntry[] => status?.modelCatalog ?? status?.models ?? [];

/**
 * 「기본」으로 이어 가는 대화가 앞에서 쓴 모델을 유지하는 프로그램. OpenCode 의 기본은 마지막에 쓴 모델이고 Codex 의 기본은 사람의 설정
 * 파일이라 대화 도중에 바뀐다. Codex 는 스스로도 유지한다. Claude Code 의 기본은 CLI 의 값이라 늘 그것을 따른다
 */
export const keepsModel = (program: RunnerProgram | null): program is "codex" | "opencode" =>
  program === "codex" || program === "opencode";

/** 러너가 hello 에 실을 모델 칸 — 옛 서버도 받는 `models` 와, 거기 다 담지 못했을 때만 `modelCatalog` */
export function helloModels(
  all: readonly RunnerModelEntry[],
): Pick<RunnerProgramStatus, "models" | "modelCatalog"> {
  const catalog = all.slice(0, RUNNER_MODEL_CATALOG_MAX);
  const models = catalog.slice(0, 32).map(({ value, displayName, efforts, resolvedLabel }) => ({
    value,
    displayName,
    efforts: efforts.filter((e): e is RunnerEffort => KNOWN_EFFORTS.has(e)),
    ...(resolvedLabel === undefined ? {} : { resolvedLabel }),
  }));
  const fits =
    models.length === catalog.length &&
    catalog.every((m, i) => m.group === undefined && m.efforts.length === models[i]?.efforts.length);
  return { models, ...(fits ? {} : { modelCatalog: catalog }) };
}

/** hello 의 그 프로그램 천장에서 MCP 판정 천장(appMcpVerdict 의 첫 인자)을 꺼낸다 — 옛 러너(appMcp 없음)는 "off" */
export function appMcpCeilingOf(status: Pick<RunnerProgramStatus, "ceiling"> | undefined): AppMcpCeiling {
  return {
    appMcp: status?.ceiling.appMcp ?? "off",
    appMcpCommands: status?.ceiling.appMcpCommands ?? null,
    allowedToolsCeiling: status?.ceiling.allowedToolsCeiling ?? null,
  };
}

/**
 * 러너 → 서버 hello. 루트는 id·라벨뿐이다 — hello 에는 호스트 경로를 싣지 않는다. 다만 「호스트 경로는 서버로 가지 않는다」는
 * 천장에 루트를 둔 러너에서만 지켜진다 — 천장 루트가 없는 러너는 앱 설정의 루트(호스트 절대 경로, RunnerSettingsRoot)를 서버가 저장하고
 * 러너에 보낸다. strict 라 옛 hello 의 agents·claudeCodeVersion(과 루트의 path)이 실리면 거절한다
 */
export const RunnerHello = z.strictObject({
  runnerProtocol: z.int(),
  runnerVersion: z.string(),
  sdkVersion: z.string(),
  bundleSha256: z.string().nullable(),
  capabilities: z.array(z.string()),
  roots: z.array(z.strictObject({ id: RunnerRootId, label: z.string().min(1).max(64) })).max(16),
  browse: z.boolean(),
  programs: z.array(RunnerProgramStatus).max(8),
  /**
   * 프로세스마다 새로 만드는 id(러너 다시 시작 스펙 4.3) — 프로세스가 뜰 때 한 번 만들고 재접속에도 그대로 싣는다. 서버는 다시 시작 뒤
   * 다른 값으로 붙어야 새 프로세스로 본다. 선택 — 옛 러너는 싣지 않는다(능력 remoteRestart 를 내는 러너는 늘 싣는다)
   */
  bootId: z.string().min(1).max(64).optional(),
});
export type RunnerHello = z.infer<typeof RunnerHello>;

/**
 * 거절이면 러너는 사유를 출력하고 종료한다. hello 거절은 판본 불일치뿐이다 — 토큰 틀림(UNAUTHORIZED)·가드 차단(RATE_LIMITED)은
 * 핸드셰이크 미들웨어가 connect_error 로 거절하고, 러너는 거기서 가른다(RATE_LIMITED 는 끝내지 않는다 — 최종 리뷰 M3)
 */
export const RunnerHelloResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    serverVersion: z.string(),
    /**
     * 서버가 아는 러너 기능(RUNNER_SERVER_FEATURES). 러너는 서버가 「backgroundTasks」를 알릴 때만 백그라운드 작업이 남은 프로세스를
     * 붙든다 — 옛 서버는 추가 응답·작업 끄기·세션 놓기를 보내지 않아 붙든 프로세스를 끌 길이 없다(리뷰 C1). 없으면 아무것도 모른다
     */
    features: z.array(z.string()).max(32).optional(),
    /** 앱의 러너 설정(기능 runnerSettings) — 서버는 능력 appSettings 인 러너에만 싣는다. 옛 서버는 싣지 않는다 */
    settings: z.lazy(() => RunnerSettingsApply).optional(),
  }),
  z.object({ ok: z.literal(false), code: z.literal("PROTOCOL_MISMATCH"), message: z.string() }),
]);
export type RunnerHelloResult = z.infer<typeof RunnerHelloResult>;

/** hello 결과 features 의 값 — 문자열 배열이라 옛 러너는 모르는 값을 그냥 지나친다 */
export const RUNNER_SERVER_FEATURES = [
  "backgroundTasks",
  "runnerSettings",
  "subagentEvents",
  "documents",
  "board",
  "boardSelfAdd",
  "a2ui",
  // 카드에 입력 칸을 받는다 — 0.11.0 부터의 서버는 a2ui 만 알린다. 알리지 않으면 폼의 설명을 싣지 않는다
  "a2uiForms",
  // 표, 이미지, 파일과 show_ui 의 files / 차트
  "a2uiMedia",
  "a2uiCharts",
  "programsUpdate",
  // 실제로 쓴 모델(run.model)을 받는다
  "runModel",
  // 앞서 온 첨부를 읽는 도구(read_attachment)의 호출을 받는다
  "attachmentRead",
] as const;
export type RunnerServerFeature = (typeof RUNNER_SERVER_FEATURES)[number];

/**
 * 봇 id — 그 봇 에이전트의 providerAgentId(서버가 짓는 `r-` + 소문자 hex 10, 러너 봇 스펙 B1). 러너가 `botsDir/<id>` 를 런 자리로
 * 쓰므로 이 꼴만 받는다(`..`·`/` 가 들어갈 자리가 없다). 러너는 이 검사를 믿지 않고 realpath 로 다시 본다
 */
export const RUNNER_BOT_ID_PATTERN = /^r-[0-9a-f]{10}$/;
export const RunnerBotId = z.string().regex(RUNNER_BOT_ID_PATTERN, "bot id must match r-[0-9a-f]{10}");
export type RunnerBotId = z.infer<typeof RunnerBotId>;

/** 봇 런의 자리 — soul 은 러너가 봇 폴더의 `SOUL.md` 로 쓰는 본문(서버 `renderBotSoul`). 지시는 서버가 channelRulesAppend 에 넣는다(B9) */
export const RunnerRunBot = z.object({
  id: RunnerBotId,
  soul: z.string().max(16_000),
  /**
   * 봇의 MCP 서버 원문(러너 봇 2부 스펙 T5·T6) — 서버는 능력 botMcp 가 있는 러너에만 싣는다. 러너는 받은 것을 appMcpVerdict 로 다시
   * 판정해 통과한 것만 SDK mcpServers 에 넣는다. strict 가 아니라 옛 러너는 이 키들을 버린다
   */
  mcpServers: McpServers.optional(),
  mcpAutoAllow: McpAutoAllowMap.optional(),
  /** 내장 도구(T7) — 서버는 능력 runnerControl 이 없는 러너에는 빼고 싣는다 */
  builtinTools: RunnerBotBuiltinTools.optional(),
});
export type RunnerRunBot = z.infer<typeof RunnerRunBot>;

/**
 * 서버가 정한 에이전트 정의 — 러너는 런마다 천장(로컬 설정)과 견주고 넘으면 RUNNER_CEILING 으로 거절한다. 자리는 project·bot 중
 * 정확히 하나(러너 봇 스펙 B2). 옛 러너는 project 를 요구한다 — 서버는 능력 `bots` 가 없는 러너에 봇 런을 보내지 않는다(B7).
 * refine 이 붙어 `.pick` 을 못 쓴다 — 필드 스키마는 `.shape` 로 꺼낸다
 */
export const RunnerRunAgent = z
  .object({
    program: RunnerProgram,
    project: RunnerProjectRef.optional(),
    bot: RunnerRunBot.optional(),
    /** null 이면 프로그램 기본 모델 */
    model: z.string().min(1).max(128).nullable(),
    /**
     * model 이 null 일 때만 — 이 대화가 앞의 실행에서 쓴 모델. 쓸 수 없게 됐어도 러너는 다른 모델로 넘어가지 않고 거절한다. 서버는 능력
     * keepModel 인 러너에만 싣는다
     */
    keepModel: z.string().min(1).max(128).optional(),
    permissionMode: RunnerPermissionMode,
    /** null·없음이면 프로그램 기본. 옛 서버는 싣지 않는다 — strict 가 아니라 옛 러너는 이 키를 버린다 */
    effort: EffortName.nullable().optional(),
    /** 묻지 않고 허용하는 도구. null 이면 미리 허용한 도구가 없다(상한 안에서 프로그램 기본). 서버는 늘 null 을 보낸다 — 옛 러너가 이 키를 요구한다 */
    allowedTools: RunnerToolNames.nullable(),
    disallowedTools: RunnerToolNames,
    /**
     * 작업 디렉터리 밖 경로를 작업 디렉터리 안처럼 다룬다 — 밖이라서 묻거나 막는 것만 없어지고 권한 모드·도구 목록은 그대로다. 러너 천장
     * (programs.<program>.allowOutsideWorkdir)이 false 면 RUNNER_CEILING outsideWorkdir. 서버는 켜졌을 때만 싣는다 — strict 가
     * 아니라 옛 러너는 이 키를 버린다(그래서 서버가 천장을 알리지 않은 러너에는 보내지 않고 닫는다)
     */
    allowOutsideWorkdir: z.boolean().optional(),
  })
  .refine((a) => (a.project === undefined) !== (a.bot === undefined), {
    message: "agent needs exactly one of project or bot",
  });
export type RunnerRunAgent = z.infer<typeof RunnerRunAgent>;

/**
 * 런 하나. resume 은 싣지 않는다 — 러너가 그 providerSessionId 의 전사가 있으면 이어 가고 없으면 새로 연다(판정 P2).
 * channelRulesAppend·turnFacts 는 서버가 `buildChannelRulesAppend`·`buildTurnFacts` 로 만든다(판정 P3 — 에이전트 지시도 그 틀 안,
 * 러너 일반화 계획 판정 PR1). providerSessionId 는 서버가 세션 id 를 정할 수 있는 프로그램(serverSessionIds)이면 늘, 아니면 그
 * 프로그램이 run.session 으로 알린 값이 있을 때만 싣는다
 */
export const RunnerRunStart = z.object({
  deliver: InboundDeliver,
  providerSessionId: z.string().min(1).max(128).optional(),
  channelRulesAppend: z.string(),
  turnFacts: z.string(),
  sessionTitle: z.string().max(120),
  agent: RunnerRunAgent,
});
export type RunnerRunStart = z.infer<typeof RunnerRunStart>;

/**
 * 프로그램이 스스로 지은 세션 id — 서버가 세션 행에 저장해 다음 런에 싣는다. `replaces` 는 이어 가려던 세션이 그 컴퓨터에 없어 새로 열었을
 * 때 그 앞의 id 다. 서버는 지금 값이 그것일 때만 바꾼다
 */
export const RunnerRunSession = z.object({
  runId: Id,
  providerSessionId: z.string().min(1).max(128),
  replaces: z.string().min(1).max(128).optional(),
});
export type RunnerRunSession = z.infer<typeof RunnerRunSession>;

/**
 * 그 실행이 실제로 쓰는 모델 — 러너는 프로그램이 모델을 정한 뒤, 첫 글보다 먼저 보낸다. 「기본」이 무엇이 될지는 실행하는 순간에 정해져
 * 서버가 미리 알 수 없다. 서버가 기능 runModel 을 알릴 때만 보낸다
 */
export const RunnerRunModel = z.object({
  runId: Id,
  model: z.string().min(1).max(128),
  label: z.string().min(1).max(80),
});
export type RunnerRunModel = z.infer<typeof RunnerRunModel>;

/** fs.list — 디렉터리만, 숨김(`.` 시작) 빼고, 루트 밖을 가리키는 링크 빼고, 이름순 500개 */
export const RUNNER_FS_LIST_MAX = 500;
export const RunnerFsEntry = z.object({ name: z.string().min(1).max(255), isGitRepo: z.boolean() });
export type RunnerFsEntry = z.infer<typeof RunnerFsEntry>;
export const RunnerFsListResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    entries: z.array(RunnerFsEntry).max(RUNNER_FS_LIST_MAX),
    truncated: z.boolean(),
  }),
  // FORBIDDEN — 러너가 둘러보기를 껐다(browse: false). NOT_FOUND — 루트·디렉터리가 없거나 루트 밖
  z.object({ ok: z.literal(false), code: z.enum(["FORBIDDEN", "NOT_FOUND"]) }),
]);
export type RunnerFsListResult = z.infer<typeof RunnerFsListResult>;

export const RunnerProjectCheckResult = z.discriminatedUnion("ok", [
  // isGitTop — 저장소의 주 작업 트리 맨 위일 때만 참(워크트리 스펙 W14). 옛 러너는 싣지 않는다(서버는 false 로 읽는다)
  z.object({ ok: z.literal(true), isGitRepo: z.boolean(), isGitTop: z.boolean().optional() }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(["root_missing", "not_found", "not_directory", "outside_root"]),
  }),
]);
export type RunnerProjectCheckResult = z.infer<typeof RunnerProjectCheckResult>;

// ── git 워크트리(워크트리 스펙 5.2) — 서버 → 러너 ack 요청. message 는 러너가 경로를 가리고 200자로 자른 git stderr

/** worktree.create — repo 는 저장소(주 작업 트리 맨 위), target 은 만들 워크트리 폴더(아직 없거나 빈 디렉터리) */
export const RunnerWorktreeCreate = z.object({
  repo: RunnerProjectRef,
  target: RunnerProjectRef,
  branch: z.string().min(1).max(200),
});
export type RunnerWorktreeCreate = z.infer<typeof RunnerWorktreeCreate>;

export const RunnerWorktreeCreateResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    /** 새 브랜치였나 */
    created: z.boolean(),
    /** 이미 그 자리에 같은 브랜치로 등록된 워크트리를 받아들였나(W13) */
    adopted: z.boolean(),
    /** 기준 커밋 짧은 해시 */
    base: z.string().max(64),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum([
      "not_git",
      "is_worktree",
      "target_exists",
      "outside_root",
      "root_missing",
      "branch_in_use",
      "invalid_branch",
      "git_failed",
    ]),
    message: z.string().max(200).optional(),
  }),
]);
export type RunnerWorktreeCreateResult = z.infer<typeof RunnerWorktreeCreateResult>;

/**
 * worktree.remove — `--force` 없이 지운다. 커밋하지 않은 변경·추적 안 된 파일이 있으면 dirty(W7), 분리된 HEAD 의 커밋이 어떤
 * 브랜치에도 닿지 않으면 unmerged_detached(지우면 그 커밋을 찾을 길이 없다)
 */
export const RunnerWorktreeRemove = z.object({ repo: RunnerProjectRef, target: RunnerProjectRef });
export type RunnerWorktreeRemove = z.infer<typeof RunnerWorktreeRemove>;

export const RunnerWorktreeRemoveResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(["dirty", "unmerged_detached", "not_worktree", "git_failed"]),
    message: z.string().max(200).optional(),
  }),
]);
export type RunnerWorktreeRemoveResult = z.infer<typeof RunnerWorktreeRemoveResult>;

// ── 현황판이 맡긴 일의 워크트리(현황판 스펙 15절) — 사람이 만든 워크트리와 길을 나눈다. 러너는 만들 때 남긴 표식과 자리와 브랜치가 모두 맞을
// 때만 지운다. message 는 경로를 가린 git 의 오류

export const RunnerBoardTree = z
  .object({
    repo: RunnerProjectRef,
    target: RunnerProjectRef,
    branch: z.string().regex(/^dodok\/[\w][\w.-]{0,59}$/),
    /** 서버가 짓는 표식 — 저장소의 git 폴더에 남긴다 */
    mark: Id,
  })
  .strict();
export type RunnerBoardTree = z.infer<typeof RunnerBoardTree>;

export const RunnerBoardTreeCreateResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    reason: z.enum([
      "missing",
      "not_git",
      "target_exists",
      "branch_in_use",
      // 저장소에 적힌 프로그램을 실행하지 않고는 파일이 온전하지 않다
      "filters",
      "submodules",
      "git_failed",
    ]),
    message: z.string().max(200).optional(),
  }),
]);
export type RunnerBoardTreeCreateResult = z.infer<typeof RunnerBoardTreeCreateResult>;

export const RunnerBoardTreeStatusResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), status: BoardTreeStatus }),
  z.object({ ok: z.literal(false), reason: z.enum(["gone", "not_ours", "git_failed"]) }),
]);
export type RunnerBoardTreeStatusResult = z.infer<typeof RunnerBoardTreeStatusResult>;

export const RunnerBoardTreeRemove = RunnerBoardTree.extend({
  /** 사람이 보고 함께 지우기로 한 목록의 지문. null 이면 무시하는 파일이 있을 때 지우지 않는다 */
  ignoredKey: z.string().max(64).nullable(),
}).strict();
export type RunnerBoardTreeRemove = z.infer<typeof RunnerBoardTreeRemove>;
export const RunnerBoardTreeRemoveResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    /** 커밋이 하나도 없어 브랜치도 지웠다 */
    branchDeleted: z.boolean(),
    /** 지우기 직전의 상태. 이미 없던 폴더면 없다 */
    status: BoardTreeStatus.optional(),
  }),
  z.object({ ok: z.literal(false), reason: BoardTreeKept, status: BoardTreeStatus.optional() }),
]);
export type RunnerBoardTreeRemoveResult = z.infer<typeof RunnerBoardTreeRemoveResult>;

/** 천장 검사가 걸린 항목 — run.error RUNNER_CEILING 의 message 가 이 이름이다(자리면 까닭이 붙는다 — ceilingMessage) */
export const RunnerCeilingItem = z.enum([
  "root",
  "path",
  "program",
  "permissionMode",
  "allowedTools",
  "bot",
  "outsideWorkdir",
]);
export type RunnerCeilingItem = z.infer<typeof RunnerCeilingItem>;

/** 항목이 path 일 때 그 자리를 못 쓰는 까닭 */
export const RunnerPathReason = z.enum([
  "not_found",
  "not_directory",
  "outside_root",
  // 워크트리에서 하던 대화인데 프로젝트 폴더에서 실행하라고 왔다 — 워크트리를 모르는 옛 서버로 되돌렸을 때
  "tree_elsewhere",
]);
export type RunnerPathReason = z.infer<typeof RunnerPathReason>;
/** 프로젝트의 폴더를 못 쓰는 까닭 — project.check 의 답에서 */
export const ProjectPathIssue = z.enum(["not_found", "not_directory", "outside_root"]);
export type ProjectPathIssue = z.infer<typeof ProjectPathIssue>;

/**
 * RUNNER_CEILING 의 message. 까닭은 새 칸이 아니라 항목 뒤에 붙인다 — 옛 서버는 모르는 글이면 항목 이름만 빼고 같은 카드를 낸다. 옛
 * 러너는 까닭 없이 `path` 만 보낸다
 */
export const ceilingMessage = (item: RunnerCeilingItem, reason?: RunnerPathReason): string =>
  reason === undefined ? item : `${item}:${reason}`;

/** 러너가 보낸 글이라 아는 값만 읽는다. 모르는 항목이면 null */
export function parseCeilingMessage(
  message: string,
): { item: RunnerCeilingItem; reason?: RunnerPathReason } | null {
  const [head, tail] = message.split(":", 2);
  const item = RunnerCeilingItem.safeParse(head);
  if (!item.success) return null;
  const reason = item.data === "path" ? RunnerPathReason.safeParse(tail) : undefined;
  return reason?.success ? { item: item.data, reason: reason.data } : { item: item.data };
}

// ── 명령 목록(에이전트 명령 스펙 C8) — 서버 → 러너 ack 요청. 프로젝트마다 묻는다(프로젝트 명령이 cwd 마다 다르다). 봇은 그 봇
// 폴더로 묻는다(러너 봇 스펙 B13 — 능력 `bots` 인 러너에만)

/** 러너 명령 목록 ack 상한 — 프롬프트 없는 query 를 열고 supportedCommands() 를 받는 시간 */
export const RUNNER_COMMANDS_LIST_TIMEOUT_MS = 30_000;

export const RunnerCommandsList = z.union([
  z.object({ project: RunnerProjectRef }),
  z.object({ bot: z.object({ id: RunnerBotId }) }),
]);
export type RunnerCommandsList = z.infer<typeof RunnerCommandsList>;

export const RunnerCommandsListResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), commands: z.array(AgentCommand).max(AGENT_COMMANDS_MAX) }),
  z.object({ ok: z.literal(false), reason: z.enum(["root_missing", "not_found", "failed"]) }),
]);
export type RunnerCommandsListResult = z.infer<typeof RunnerCommandsListResult>;

// ── 앱의 러너 설정(러너 설정 앱 스펙) — 서버 DB 가 정본이고 러너는 받은 설정을 머신의 선택 천장(설정 파일 ceiling)과 겹쳐 쓴다.
// 천장 판정은 러너가 런마다 한다 — 서버 값은 믿지 않는다

/**
 * 앱 루트 — 천장 없는 러너는 호스트 절대 경로(`~` 는 러너가 푼다), 천장에 루트가 있는 러너는 천장 루트 id + 그 아래 상대 경로.
 * id 는 모양과 상관없이 그 항목의 고정 id 라 프로젝트(rootId)가 계속 가리킨다
 */
export const RunnerSettingsRoot = z.object({
  id: RunnerRootId,
  label: z.string().min(1).max(64),
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("path"), path: z.string().min(1).max(1024) }),
    z.object({ kind: z.literal("ceiling"), ceilingRootId: RunnerRootId, relPath: RunnerRelPath }),
  ]),
});
export type RunnerSettingsRoot = z.infer<typeof RunnerSettingsRoot>;

/** 실행 파일 이름(basename)만 — 러너 설정 파일(claude-runner config.ts)과 같은 규칙 */
const AppMcpCommands = z
  .array(
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[^/\\]+$/, "basename only"),
  )
  .max(64);

export const RunnerSettingsProgram = z.object({
  enabled: z.boolean(),
  maxPermissionMode: RunnerPermissionMode,
  disallowedTools: RunnerToolNames,
  /** null 이면 상한 없음 */
  allowedToolsCeiling: RunnerToolNames.nullable(),
  allowOutsideWorkdir: z.boolean(),
});
export type RunnerSettingsProgram = z.infer<typeof RunnerSettingsProgram>;

export const RunnerSettings = z.object({
  // id 는 프로젝트(rootId)가 가리키는 열쇠라 겹치면 안 된다. 라벨은 겹쳐도 된다
  roots: z
    .array(RunnerSettingsRoot)
    .max(16)
    .refine((roots) => new Set(roots.map((r) => r.id)).size === roots.length, "duplicate root id"),
  maxConcurrentRuns: z.int().min(1).max(16),
  browse: z.boolean(),
  appMcp: AppMcpMode,
  appMcpCommands: AppMcpCommands.nullable(),
  programs: z.partialRecord(RunnerProgram, RunnerSettingsProgram),
});
export type RunnerSettings = z.infer<typeof RunnerSettings>;

/** 천장 없는 새 러너의 첫 값 — 「제한 없음」은 천장이 없다는 뜻이지 처음부터 다 열린다는 뜻이 아니다(스펙 「빌더 검토로 정한 것」 1) */
export const DEFAULT_RUNNER_SETTINGS: RunnerSettings = {
  roots: [],
  maxConcurrentRuns: 3,
  browse: true,
  appMcp: "http",
  appMcpCommands: null,
  programs: {
    claude: {
      enabled: true,
      maxPermissionMode: "default",
      disallowedTools: [],
      allowedToolsCeiling: null,
      allowOutsideWorkdir: false,
    },
  },
};

/**
 * 서버 → 러너(hello 결과·settings.apply). version 은 저장마다 1 씩 오른다. hello 결과의 것은 그 연결의 정본이라 버전과 상관없이
 * 적용하고(서버 DB 복원으로 캐시보다 낮을 수 있다), 연결 중 settings.apply 는 지금보다 큰 것만 적용한다
 */
export const RunnerSettingsApply = z.object({ version: z.int().min(1), settings: RunnerSettings });
export type RunnerSettingsApply = z.infer<typeof RunnerSettingsApply>;

/** 머신 천장을 앱에 보이는 모양 — 적은 칸만 있다. 루트는 id·라벨뿐, 경로는 싣지 않는다 */
export const RunnerCeilingView = z.object({
  roots: z
    .array(z.strictObject({ id: RunnerRootId, label: z.string().min(1).max(64) }))
    .max(16)
    .optional(),
  maxConcurrentRuns: z.int().min(1).max(16).optional(),
  browse: z.boolean().optional(),
  appMcp: AppMcpMode.optional(),
  appMcpCommands: AppMcpCommands.nullable().optional(),
  programs: z
    .partialRecord(
      RunnerProgram,
      z.object({
        maxPermissionMode: RunnerPermissionMode.optional(),
        disallowedTools: RunnerToolNames.optional(),
        allowedToolsCeiling: RunnerToolNames.nullable().optional(),
        allowOutsideWorkdir: z.boolean().optional(),
      }),
    )
    .optional(),
});
export type RunnerCeilingView = z.infer<typeof RunnerCeilingView>;

export const RunnerSettingsRootStatus = z.enum(["ok", "outside_ceiling", "missing", "not_directory"]);
export type RunnerSettingsRootStatus = z.infer<typeof RunnerSettingsRootStatus>;

/**
 * 러너 → 서버(settings.apply ack). 러너가 지금 쓰는 설정 버전과 그 실효 판정 — clipped 는 천장으로 깎인 칸 이름
 * (예 `programs.claude.maxPermissionMode`), roots 는 앱 루트마다 쓸 수 있는가
 */
export const RunnerSettingsReport = z.object({
  version: z.int().min(0),
  hasCeiling: z.boolean(),
  roots: z.array(z.object({ id: RunnerRootId, status: RunnerSettingsRootStatus })).max(16),
  clipped: z.array(z.string().max(64)).max(64),
  ceiling: RunnerCeilingView.nullable(),
  /**
   * 프로그램마다 지금 실효 상한(앱 설정 × 머신 천장) — 러너가 합친 값이 정본이라 서버는 규칙을 복제하지 않고 이것을 에이전트 검증·화면의
   * 상한으로 쓴다(hello 는 연결 때만 온다). 꺼진 프로그램은 enabled false. 옛 러너는 싣지 않는다 — 서버는 hello 의 상한을 쓴다
   */
  programs: z
    .partialRecord(
      RunnerProgram,
      z.object({
        enabled: z.boolean(),
        maxPermissionMode: RunnerPermissionMode,
        allowedToolsCeiling: RunnerToolNames.nullable(),
        allowOutsideWorkdir: z.boolean(),
      }),
    )
    .optional(),
  /**
   * 지금 실효 앱 MCP 천장(앱 설정 × 머신 천장) — programs 와 같은 까닭으로 서버가 hello 의 ceiling.appMcp·appMcpCommands 대신 쓴다.
   * appMcpCommands null 은 명령 목록 제한 없음. 옛 러너는 싣지 않는다 — 서버는 hello 의 값을 쓴다
   */
  appMcp: AppMcpMode.optional(),
  appMcpCommands: AppMcpCommands.nullable().optional(),
});
export type RunnerSettingsReport = z.infer<typeof RunnerSettingsReport>;

/** 서버 → 러너(ack). 앱이 루트를 더하기 전에 그 경로가 디렉터리인지만 묻는다 — 목록은 돌려주지 않는다 */
export const RunnerPathCheck = z.object({ path: z.string().min(1).max(1024) });
export type RunnerPathCheck = z.infer<typeof RunnerPathCheck>;
export const RunnerPathCheckResult = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: z.enum(["missing", "not_directory", "outside_ceiling"]) }),
]);
export type RunnerPathCheckResult = z.infer<typeof RunnerPathCheckResult>;
