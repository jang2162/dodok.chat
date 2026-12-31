import type {
  AgentCommand,
  AppMcpCeiling,
  BackgroundTask,
  InboundDeliver,
  RunnerFollowupRequest,
  RunnerFollowupResult,
  RunnerPermissionMode,
  RunnerProgram,
  RunnerProgramCapability,
  RunnerProgramStatus,
  RunnerRunStart,
  RunEventBody,
} from "@dodok/shared";
import type { ProgramCeiling } from "./config";
import type { SessionFiles } from "./inbound-files";
import type { RunSink } from "./sink";

/** 추가 응답 런 하나 — 연결이 그 런 id 로 sink 와 중지 signal(run.abort)을 만든다. 턴이 끝나면 close */
export type FollowupRun = { sink: RunSink; signal: AbortSignal; close(): void };

/** 한 서브에이전트의 활동 — originRunId 는 그것을 띄운 런이다(그 런이 끝난 뒤에도) */
export type SubagentOut = { originRunId: string; events: RunEventBody[] };

/**
 * 백그라운드 작업(백그라운드 작업 스펙 5.3·5.4) — 드라이버가 런보다 오래 사는 작업을 서버에 알리는 길. 연결이 채운다
 * (createBackgroundHooksSlot). 드라이버는 연결보다 먼저 만들어지므로 자리를 먼저 받고 연결이 나중에 잇는다
 */
export type BackgroundHooks = {
  /** CLI 가 작업 알림 뒤 스스로 연 턴 — 서버에 추가 응답 런을 청한다. 끊겨 있거나 답이 없으면 { ok: false, reason: "unknown" } */
  requestFollowup(req: RunnerFollowupRequest): Promise<RunnerFollowupResult>;
  /** 서버가 받아 준 추가 응답 런의 sink·signal */
  openFollowup(run: {
    runId: string;
    deliver: InboundDeliver;
    workdir: string;
    allowOutsideWorkdir?: boolean;
    files?: SessionFiles;
  }): FollowupRun;
  /** 그 세션의 작업 전체가 바뀌었다(바꿔 끼우는 값) — 연결이 세션마다 묶어 tasks.update 로 낸다 */
  tasksChanged(sessionKey: string, tasks: BackgroundTask[]): void;
  /** 그 세션의 프로세스를 붙들기 시작했다·놓았다 — 스케줄러 자리 하나 */
  held(sessionKey: string, holding: boolean): void;
  /**
   * 지금 프로세스를 붙들어도 되나 — 서버가 마지막 hello 결과에 backgroundTasks 를 알렸을 때만 참(리뷰 C1). 옛 서버는 추가 응답·작업
   * 끄기·세션 놓기를 보내지 않아 붙든 프로세스를 끌 길이 없다. 거짓이면 첫 result 에서 닫는다(지금 동작)
   */
  canHold(): boolean;
  /**
   * 서버가 마지막 hello 결과에 subagentEvents 를 알렸나(서브에이전트 보기 스펙 S13). 거짓이면 드라이버는 서브에이전트 안 활동을 만들지
   * 않는다 — 옛 서버는 소속 칸을 버려 그 활동이 본 답에 섞인다
   */
  subagentEventsEnabled(): boolean;
  /** 서브에이전트 활동 — 그 런이 열려 있으면 run.event, 끝났으면 subagent.events 로. 가르는 것은 연결이 한다 */
  subagentEvents(sessionKey: string, out: SubagentOut): void;
};

// 프로그램 드라이버 계약(러너 일반화 스펙 4장). 연결은 천장 검사를 마친 런을 RunSpec 으로 풀어 드라이버에 넘기고, 드라이버는
// 결과를 sink 로만 낸다 — final·error 중 하나를 한 번 내고 던지지 않는다. 이번 드라이버는 drivers/claude 하나다

/** 천장 검사를 통과한 런 하나 — 경로는 러너 안에서만 쓰는 풀린 절대 경로다 */
export type RunSpec = {
  start: RunnerRunStart;
  /** 프로젝트 디렉터리의 realpath — 루트 안임을 천장 검사가 확인했다 */
  workdir: string;
  /** 그 프로그램의 전용 로그인 디렉터리(설정 programs.<program>.configDir). 없으면 평소 로그인(러너 프로세스의 CLAUDE_CONFIG_DIR 또는 ~/.claude) */
  configDir?: string;
  model: string | null;
  /** model 이 null 일 때 이 대화가 유지할 모델 — 쓸 수 없으면 다른 모델로 넘어가지 않고 거절한다 */
  keepModel?: string;
  /** null·없음이면 프로그램 기본 — 천장이 없다(세션 설정 스펙 5.6). 단계의 이름은 프로그램마다 달라 드라이버가 자기 것인지 본다 */
  effort?: string | null;
  permissionMode: RunnerPermissionMode;
  /** null 이면 미리 허용한 도구가 없다 */
  allowedTools: string[] | null;
  /** 설정의 disallowedTools 와 에이전트의 것을 합친 것 — 드라이버가 늘 막는 도구는 드라이버가 더한다 */
  disallowedTools: string[];
  /** 작업 디렉터리 밖 경로를 안처럼 다룬다 — 천장 검사가 상한이 열려 있음을 확인했다. 없으면 꺼짐 */
  allowOutsideWorkdir?: boolean;
  /** 이 세션의 첨부 파일 자리 — 드라이버가 이 폴더만 읽기로 연다. 없으면 파일은 이름만 전한다 */
  files?: SessionFiles;
  /** 앱 MCP 천장(러너 로컬 appMcp·appMcpCommands·allowedToolsCeiling — 러너 봇 2부 스펙 T2). 없으면 앱 MCP 를 모두 막는다 */
  appMcp?: AppMcpCeiling;
};

export type ProgramDetection = Pick<
  RunnerProgramStatus,
  "available" | "version" | "auth" | "reason" | "issue" | "login" | "cli" | "models" | "modelCatalog"
>;

export interface ProgramDriver {
  program: RunnerProgram;
  /** 사람에게 보이는 프로그램 이름 — 오류 문구(「러너의 <이름> 로그인을 확인하세요」)에 쓴다 */
  label: string;
  capabilities: Record<RunnerProgramCapability, boolean>;
  /** 설치·판본·로그인 상태. 던지지 않는다 — 못 쓰면 available false 와 사유 */
  detect(
    ceiling: ProgramCeiling,
    opts?: { /** 기억해 둔 모델 목록을 쓰지 않는다 — 화면의 새로고침 */ fresh?: boolean },
  ): Promise<ProgramDetection>;
  startRun(spec: RunSpec, sink: RunSink, signal: AbortSignal): Promise<void>;
  /**
   * 그 프로젝트(workdir)에서 쓸 수 있는 명령(commands.list — 에이전트 명령 C8). 없으면 그 프로그램은 명령 목록이 없다. 던질 수 있다 —
   * 연결이 failed 로 답한다
   */
  listCommands?(args: { workdir: string; configDir?: string; signal: AbortSignal }): Promise<AgentCommand[]>;
  /**
   * 백그라운드 작업(백그라운드 작업 스펙 5.2·5.5) — 런보다 오래 사는 작업을 쥐는 드라이버만. 있으면 연결이 hello 에 능력
   * backgroundTasks 를 싣는다
   */
  background?: {
    /** 화면의 「종료」 — 없는 세션·작업이면 false */
    stopTask(sessionKey: string, taskId: string): Promise<boolean>;
    /** 세션 닫기·보관 — 도는 턴을 멈추고 작업을 모두 끈 채 프로세스를 닫는다 */
    release(sessionKey: string): void;
    /** 작업이 남은 세션마다 지금 목록 — 다시 붙은 뒤 한 번씩 보낸다 */
    held(): Array<{ sessionKey: string; tasks: BackgroundTask[] }>;
  };
}

/** hello 의 programs[].capabilities — 드라이버가 할 수 있는 것만 */
export const capabilityList = (driver: ProgramDriver): RunnerProgramCapability[] =>
  (Object.keys(driver.capabilities) as RunnerProgramCapability[]).filter((c) => driver.capabilities[c]);
