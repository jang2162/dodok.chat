import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  CONTROL_CALL_TIMEOUT_MS,
  ControlResult,
  Id,
  RUNNER_NAMESPACE,
  RUNNER_NO_DRIVER_REASON,
  RUNNER_PROTOCOL,
  RUNNER_SHUTDOWN_STOP_REASON,
  RunnerApprovalResolve,
  RunnerCommandsList,
  type RunnerCommandsListResult,
  ceilingMessage,
  RunnerHelloResult,
  RunnerOutboundAck,
  type RunnerOutboundPost,
  RunnerSurfaceAck,
  type OutboundSurface,
  RunnerPathCheck,
  RunnerSettingsApply,
  type RunnerSettingsReport,
  RunnerProjectRef,
  RunnerProjectStatusRead,
  type RunnerProjectStatusResult,
  RunnerWorktreeCreate,
  RunnerBoardTree,
  RunnerBoardTreeRemove,
  parseDodokSessionKey,
  RunnerWorktreeRemove,
  RunnerRunAbort,
  RunnerRunStart,
  RUNNER_SUBAGENT_EVENTS_MAX,
  RunnerFollowupResult,
  RunnerSessionRelease,
  RunnerTaskStop,
  RunnerRestart,
  RunnerUpdate,
  isSubagentLifecycle,
  type RunEventBody,
  SUBAGENT_EVENTS_MAX,
  SUBAGENT_TRUNCATED_EVENT,
  type BackgroundTask,
  type RunnerUpdateResult,
  helloModels,
  programModels,
  type RunnerModelEntry,
  type RunnerCapability,
  type RunnerClientToServerEvents,
  type RunnerHello,
  type RunnerProgram,
  type RunnerProgramStatus,
  type RunnerServerToClientEvents,
} from "@dodok/shared";
import { homedir } from "node:os";
import { io, type Socket } from "socket.io-client";
import { type AttachmentsHttp, createAttachmentsHttp } from "./attachments-http";
import type { FileStore } from "./inbound-files";
import { checkCeiling, resolveBot, resolveProject } from "./ceiling";
import type { MachineFile, ProgramCeiling, ResolvedRunnerConfig, RunnerCeiling } from "./config";
import {
  type BackgroundHooks,
  capabilityList,
  type ProgramDriver,
  type RunSpec,
  type SubagentOut,
} from "./driver";
import { checkProject, listDirectory } from "./fs-browse";
import { readProject } from "./project-status";
import { conversationElsewhere, createBoardTrees, noteConversation } from "./board-trees";
import { createWorktree, removeWorktree } from "./worktrees";
import { createScheduler } from "./scheduler";
import { checkPath, effectiveSettings, readSettingsCache, writeSettingsCache } from "./settings";
import { abortedFinal, type ApprovalOutcome, createRunSink, type RunBridge, type RunEmitter } from "./sink";

export type RunnerLogger = { info(msg: string): void; warn(msg: string): void; error(msg: string): void };

export type RunnerVersions = Pick<RunnerHello, "runnerVersion" | "sdkVersion" | "bundleSha256">;

/** 드라이버가 없는 프로그램을 설정에 적었다 — 꺼진 것과 같지만 hello 에 사유와 함께 알린다(값은 웹과 같은 shared 상수) */
export const NO_DRIVER_REASON = RUNNER_NO_DRIVER_REASON;

const CAPABILITIES: RunnerCapability[] = [
  "threads",
  "interrupt",
  "approvals",
  "attachments",
  "worktrees",
  "boardTrees",
  "commands",
  "bots",
  // 봇 도구(러너 봇 2부 스펙 T5·T7) — 앱의 MCP 서버를 appMcp 천장으로 다시 판정해 붙이고, runnerControl 켠 봇에 러너 제어 도구를 싣는다
  "botMcp",
  "runnerControl",
  // 본문 시각을 InboundContext.timeZone 으로 그린다 — 서버는 이 능력이 있어야 턴 사실도 같은 시간대로 찍는다
  "headerTimeZone",
  // 제어 도구 오류 코드 OUT_OF_SCOPE 를 안다 — 없는 러너에는 서버가 NOT_FOUND 로 낸다
  "outOfScope",
  // 앱의 러너 설정(러너 설정 앱 스펙) — hello 결과 settings·settings.apply·path.check 를 받아 머신 천장과 겹쳐 쓴다
  "appSettings",
  "documents",
  "boardSelfAdd",
  "a2ui",
  "projectStatus",
  "modelsRefresh",
  "keepModel",
];
/** commands.list 를 끊는 시간 — 서버 ack 상한(RUNNER_COMMANDS_LIST_TIMEOUT_MS 30초)보다 앞서 failed 로 답한다 */
export const COMMANDS_LIST_TIMEOUT_MS = 25_000;
const HELLO_TIMEOUT_MS = 15_000;
/**
 * 프로그램을 알아보느라 hello 를 붙드는 시간 — 서버는 연결부터 10초만 기다린다(runner-adapter HELLO_TIMEOUT_MS). 멎은 프로그램 하나가 러너
 * 전체를 못 붙게 하지 않는다. Claude Code 가 쓰는 8초(판 읽기와 목록)보다는 길다
 */
export const DETECT_HOLD_MS = 8_500;
const DETECTING_REASON = "확인이 오래 걸리고 있습니다. 끝나면 상태가 바뀝니다";
/** outbound.post ack — 서버가 메시지를 저장하고 답한다. 넘으면 도구 결과로 실패를 돌려준다 */
const POST_ACK_TIMEOUT_MS = 30_000;
// 재접속 백오프 1초~30초(Global Constraints)
const DEFAULT_BACKOFF = { minMs: 1000, maxMs: 30_000 };
/** tasks.update 를 세션마다 묶는 간격(백그라운드 작업 스펙 9장 — 초당 한 번) */
export const TASKS_THROTTLE_MS = 1000;
/** subagent.events 한 프레임의 크기 상한 — 서버의 Socket.IO 는 1MB(maxHttpBufferSize 기본값)를 넘는 메시지에 연결을 끊는다 */
const SUBAGENT_FRAME_MAX_BYTES = 512 * 1024;
/** run.followup ack 상한 — 넘으면 거절로 본다(그 턴은 interrupt) */
export const FOLLOWUP_ACK_TIMEOUT_MS = 10_000;
/** 러너를 끝낼 때 중지한 런이 final 을 낼 때까지 기다리는 상한 — 런 쪽 close 유예(ABORT_CLOSE_MS)와 같다 */
export const STOP_WAIT_MS = 5000;
const STOP_SETTLE_MS = 50;

// 서버가 이 연결을 스스로 끊었다(socket.io 클라이언트 사유) — 러너 어댑터는 같은 토큰의 새 hello 가 오면 앞 연결을,
// 토큰을 폐기하면 그 세션을 끊는다. 다시 붙으면 같은 토큰의 두 러너가 서로를 끝없이 밀어낸다(리뷰 I2)
const SERVER_DISCONNECT = "io server disconnect";
const SERVER_DISCONNECT_MESSAGE =
  "서버가 이 러너의 연결을 해제했습니다. 같은 토큰으로 다른 러너가 연결되었거나 토큰이 폐기되었습니다";

/**
 * 드라이버가 받을 백그라운드 훅 자리 — 드라이버는 연결보다 먼저 만들어지므로(main) 자리를 먼저 넘기고 연결이 bind 로 잇는다. 잇기 전의
 * 부름은 끊겨 있는 것과 같다(추가 응답은 unknown, 목록은 버린다)
 */
export type BackgroundHooksSlot = { hooks: BackgroundHooks; bind(impl: BackgroundHooks): void };

export function createBackgroundHooksSlot(): BackgroundHooksSlot {
  let impl: BackgroundHooks | undefined;
  return {
    hooks: {
      requestFollowup: (req) =>
        impl ? impl.requestFollowup(req) : Promise.resolve({ ok: false, reason: "unknown" }),
      openFollowup: (run) => {
        if (!impl) throw new Error("background hooks are not bound");
        return impl.openFollowup(run);
      },
      tasksChanged: (key, tasks) => impl?.tasksChanged(key, tasks),
      held: (key, holding) => impl?.held(key, holding),
      canHold: () => impl?.canHold() ?? false,
      subagentEventsEnabled: () => impl?.subagentEventsEnabled() ?? false,
      subagentEvents: (key, out) => impl?.subagentEvents(key, out),
    },
    bind: (next) => {
      impl = next;
    },
  };
}

export type RunnerConnectionOptions = {
  /** 머신 값 + 앱 설정을 받기 전의 실효값(loadRunnerConfig 의 config) */
  config: ResolvedRunnerConfig;
  /** 머신 천장(설정 파일 ceiling·옛 모양) — 없으면 null(받은 앱 설정이 그대로 실효값) */
  ceiling?: RunnerCeiling | null;
  /** 프로그램별 머신 값(configDir·executable) — 앱 설정이 켠 프로그램에 붙인다. 없으면 config.programs 에서 꺼낸다 */
  machinePrograms?: MachineFile["programs"];
  /** 받은 앱 설정의 로컬 캐시 자리(settings.ts settingsCachePathFor) — 없으면 캐시하지 않는다 */
  settingsCachePath?: string;
  /** 앱 루트·path.check 의 `~` — 없으면 이 프로세스의 홈 */
  home?: string;
  token: string;
  /** 프로그램마다 하나 — 설정에 켠 프로그램 중 드라이버가 있는 것만 돈다 */
  drivers: ProgramDriver[];
  versions: RunnerVersions;
  logger: RunnerLogger;
  /** 서버가 러너를 받지 않는다(hello 판본 거절·UNAUTHORIZED·서버가 끊음) — 러너는 도는 런을 멈추고(최대 stopWaitMs) 사유를 출력한 뒤 이 코드로 끝난다 */
  onFatal: (exitCode: number) => void;
  backoff?: { minMs: number; maxMs: number };
  stopWaitMs?: number;
  /** 없으면 serverUrl·토큰으로 러너 첨부 HTTP 를 만든다 */
  attachmentsHttp?: AttachmentsHttp;
  /** 이미지가 아닌 첨부를 둘 자리 — 없으면 이름만 전한다 */
  files?: FileStore;
  postAckTimeoutMs?: number;
  /** 시험이 줄인다 — 기본 COMMANDS_LIST_TIMEOUT_MS */
  commandsListTimeoutMs?: number;
  /** 시험이 줄인다 — 기본 DETECT_HOLD_MS */
  detectHoldMs?: number;
  /**
   * 백그라운드 작업(백그라운드 작업 스펙 5.3·5.4) — 드라이버에 넘긴 훅 자리. 있고 background 가 있는 드라이버가 있으면 hello 능력
   * backgroundTasks 를 싣고 tasks.update·run.followup 을 내며 task.stop·session.release 를 받는다
   */
  background?: BackgroundHooksSlot;
  /** 시험이 줄인다 — 기본 TASKS_THROTTLE_MS·FOLLOWUP_ACK_TIMEOUT_MS */
  tasksThrottleMs?: number;
  followupAckTimeoutMs?: number;
  /**
   * 원격 업데이트(원격 업데이트 스펙 U3) — main 이 self-update.ts selfUpdate 를 이 러너의 argv·판으로 감싸 넘긴다. 있으면 hello 능력
   * remoteUpdate 를 싣는다. beforeRestart 는 설치가 끝난 뒤 — 연결이 서버에 ok 를 답하고 끊는다
   */
  selfUpdate?: (request: {
    version: string;
    enabled: boolean;
    busy: () => boolean;
    beforeRestart: () => Promise<void>;
  }) => Promise<RunnerUpdateResult>;
  /**
   * 원격 다시 시작(러너 다시 시작 스펙 4.2) — main 이 self-update.ts selfRestart 를 이 러너의 argv 로 감싸 넘긴다. 있으면 hello 능력
   * remoteRestart 를 싣는다(설정 remoteUpdate 와 무관). beforeRestart 는 설정 검사를 통과한 뒤 — 연결이 서버에 ok 를 답하고 끊는다
   */
  selfRestart?: (request: {
    busy: () => boolean;
    beforeRestart: () => Promise<void>;
  }) => Promise<RunnerUpdateResult>;
};

/** 업데이트 중에 온 run.start 의 run.error — 다시 붙은 러너에서 「다시 실행」하면 된다 */
export const UPDATING_RUN_MESSAGE = "러너를 업데이트하는 중입니다. 다시 연결되면 다시 실행하세요";
/** 다시 시작 중에 온 run.start 의 run.error */
export const RESTARTING_RUN_MESSAGE = "러너를 다시 시작하는 중입니다. 다시 연결되면 다시 실행하세요";
export const ALREADY_UPDATING_MESSAGE = "이미 업데이트하는 중입니다";
/** 업데이트·다시 시작이 진행 중일 때 온 runner.restart 의 답 */
export const ALREADY_RESTARTING_MESSAGE = "이미 다시 시작하는 중입니다";

type RunnerSocket = Socket<RunnerServerToClientEvents, RunnerClientToServerEvents>;

/**
 * 런 하나가 서버와 주고받는 길. live() 는 그 런을 시작한 연결 세대가 아직 붙어 있는가 — 끊겼거나 다시 붙은 연결로는
 * 보내지 않는다(서버는 그 런을 이미 닫았다). 끊기면 연결이 런을 먼저 멈추므로 대개는 런 signal 이 앞에서 막는다
 */
const FIELD_NAME = /^[A-Za-z_]\w{0,63}$/;
const INVALID_FIELDS_MAX = 5;

/** 틀린 필드의 이름 경로(`agent.allowedTools[0]`) — 스키마의 키만 싣고, 이름 꼴이 아닌 성분(맵 키 등 보낸 쪽의 값)은 `?` 로 */
export function invalidFields(issues: readonly { path: readonly PropertyKey[] }[]): string {
  const names = [
    ...new Set(
      issues.map(
        (i) =>
          i.path
            .map((k, n) =>
              typeof k === "number"
                ? `[${k}]`
                : `${n === 0 ? "" : "."}${typeof k === "string" && FIELD_NAME.test(k) ? k : "?"}`,
            )
            .join("") || "(최상위)",
      ),
    ),
  ];
  const shown = names.slice(0, INVALID_FIELDS_MAX).join(", ");
  return names.length > INVALID_FIELDS_MAX ? `${shown} 외 ${names.length - INVALID_FIELDS_MAX}개` : shown;
}

export function createRunBridge(o: {
  socket: Pick<RunnerSocket, "emit" | "timeout">;
  live: () => boolean;
  http: AttachmentsHttp;
  documents?: boolean;
  attachmentRead?: boolean;
  board?: boolean;
  boardSelfAdd?: boolean;
  a2ui?: boolean;
  a2uiForms?: boolean;
  a2uiMedia?: boolean;
  a2uiCharts?: boolean;
  /** 결정을 기다리는 승인(id 는 toolUseID) — 연결이 approval.resolve 를 여기로 넘긴다 */
  decisions: Map<string, (outcome: ApprovalOutcome) => void>;
  postAckTimeoutMs?: number;
}): RunBridge {
  /** 보내고 ack 를 기다린다. 던지지 않는다 */
  async function send<T>(
    event: "outbound.post" | "outbound.surface",
    payload: RunnerOutboundPost | OutboundSurface,
    ack: z.ZodType<T>,
  ): Promise<T | Extract<RunnerOutboundAck, { ok: false }>> {
    if (!o.live()) return { ok: false, code: "ADAPTER_UNAVAILABLE", message: "서버와 연결이 끊겼습니다" };
    try {
      const raw: unknown = await o.socket
        .timeout(o.postAckTimeoutMs ?? POST_ACK_TIMEOUT_MS)
        .emitWithAck(event, payload as never);
      const parsed = ack.safeParse(raw);
      return parsed.success
        ? parsed.data
        : { ok: false, code: "INTERNAL", message: "서버 응답이 계약과 다릅니다" };
    } catch {
      return { ok: false, code: "ADAPTER_UNAVAILABLE", message: "서버가 제때 답하지 않았습니다" };
    }
  }
  return {
    http: o.http,
    documents: o.documents ?? false,
    attachmentRead: o.attachmentRead ?? false,
    board: o.board ?? false,
    boardSelfAdd: o.boardSelfAdd ?? false,
    a2ui: o.a2ui ?? false,
    a2uiForms: o.a2uiForms ?? false,
    a2uiMedia: o.a2uiMedia ?? false,
    a2uiCharts: o.a2uiCharts ?? false,
    post: (message) => send("outbound.post", message, RunnerOutboundAck),
    updateSurface: (update) => send("outbound.surface", update, RunnerSurfaceAck),
    async control(call) {
      // 보내기 전에 끊겨 있었으면 서버에 닿지 않았다 — 실패로 알려도 된다
      if (!o.live()) {
        return {
          ok: false,
          error: { code: "ADAPTER_UNAVAILABLE", message: "서버와 연결이 끊겨 보내지 않았습니다" },
        };
      }
      let raw: unknown;
      try {
        // 서버는 확인 카드를 기다리는 동안 ack 를 미룬다 — shared CONTROL_CALL_TIMEOUT_MS 의 까닭. CLI 쪽 SDK MCP 도구 호출 상한이
        // 이보다 짧으면 그쪽이 먼저 끊는데, 번들 CLI 는 서버 timeout ?? env MCP_TOOL_TIMEOUT ?? 1e8ms 이고(ENV_ALLOWLIST 가 그 env 를
        // 넘기지 않는다) sdk 서버에는 idle 상한이 없다. SDK 를 올리면 번들 CLI 바이너리에서 `a.MCP_TOOL_TIMEOUT??` 둘레를 다시 본다
        raw = await o.socket.timeout(CONTROL_CALL_TIMEOUT_MS).emitWithAck("control.call", call);
      } catch {
        // 보낸 뒤 끊김(socket.io-client 가 기다리던 ack 를 곧바로 거절한다)·시간 초과 — 서버가 받았을 수 있다
        return { unknown: true };
      }
      const parsed = ControlResult.safeParse(raw);
      return parsed.success
        ? parsed.data
        : { ok: false, error: { code: "INTERNAL", message: "서버 응답이 계약과 다릅니다" } };
    },
    requestApproval(request) {
      if (o.live()) o.socket.emit("approval.requested", request);
    },
    withdrawApproval(providerApprovalId) {
      o.decisions.delete(providerApprovalId);
      if (o.live()) o.socket.emit("approval.withdrawn", { providerApprovalId });
    },
    waitDecision(providerApprovalId, signal) {
      return new Promise<ApprovalOutcome>((resolve, reject) => {
        if (signal.aborted) return reject(new Error("aborted"));
        const onAbort = () => {
          o.decisions.delete(providerApprovalId);
          reject(new Error("aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        o.decisions.set(providerApprovalId, (outcome) => {
          signal.removeEventListener("abort", onAbort);
          o.decisions.delete(providerApprovalId);
          resolve(outcome);
        });
      });
    },
  };
}

export function startRunnerConnection(opts: RunnerConnectionOptions) {
  const { logger } = opts;
  const ceiling = opts.ceiling ?? null;
  const home = opts.home ?? homedir();
  // 지금 실효값 — 앱 설정을 받으면 바꿔 끼운다. 런은 run.start 때 이 값으로 천장을 보고 RunSpec 을 만들어 끝까지 쥔다(도는 런은 그대로,
  // 새 설정은 다음 런부터 — 러너 설정 앱 스펙 「전달」). 캐시가 있으면 붙기 전부터 그 설정
  let config = opts.config;
  let settingsVersion = 0;
  let settingsReport: RunnerSettingsReport;
  const backoff = opts.backoff ?? DEFAULT_BACKOFF;
  const drivers = new Map<RunnerProgram, ProgramDriver>(opts.drivers.map((d) => [d.program, d]));
  const scheduler = createScheduler(config.maxConcurrentRuns);

  /** 받은 설정(없으면 null — 천장 그대로)을 천장과 겹쳐 지금 값으로 */
  function useSettings(apply: RunnerSettingsApply | null): void {
    const { effective, report } = effectiveSettings({
      settings: apply?.settings ?? null,
      ceiling,
      version: apply?.version ?? 0,
      base: opts.config,
      ...(opts.machinePrograms ? { machinePrograms: opts.machinePrograms } : {}),
      home,
    });
    const programsChanged =
      Object.keys(effective.programs).sort().join() !== Object.keys(config.programs).sort().join();
    const before = announcedCeilings();
    config = effective;
    settingsVersion = report.version;
    settingsReport = report;
    scheduler.setMax(config.maxConcurrentRuns);
    // 새로 켠 프로그램은 detect 해야 천장 검사의 「쓸 수 있나」가 맞다. 상한만 바뀌었으면 아는 상태에 새 상한을 실어 보낸다
    if (programsChanged && socket.connected)
      void detectPrograms()
        .then(announcePrograms)
        .catch(() => {});
    else if (announcedCeilings() !== before && socket.connected) announcePrograms();
  }

  /** 서버에 알리는 상한 — 설정이 바뀌었을 때 다시 알릴지 가른다 */
  function announcedCeilings(): string {
    return JSON.stringify(
      (Object.entries(config.programs) as Array<[RunnerProgram, ProgramCeiling]>).map(([program, ceiling]) =>
        baseStatus(program, ceiling),
      ),
    );
  }

  /**
   * 보내는 순간의 상한을 싣는다 — detect 는 시작할 때의 상한을 쥐고 있어, 알아보는 사이 설정이 바뀌면 늦은 답이 옛 상한으로 덮는다. 그사이 꺼진
   * 프로그램은 다음 detect 가 뺀다
   */
  function withCeilings(programs: RunnerProgramStatus[]): RunnerProgramStatus[] {
    return programs.map((status) => {
      const ceiling = config.programs[status.program];
      return ceiling ? { ...status, ...baseStatus(status.program, ceiling) } : status;
    });
  }

  /** hello 를 주고받는 중이면 붙은 뒤에 보낸다 */
  function announcePrograms(): void {
    owesPrograms = !ready;
    if (ready && serverPrograms && socket.connected)
      socket.emit("programs.update", { programs: withCeilings(detected) });
  }

  /**
   * 서버가 보낸 설정을 적용·캐시한다. hello 결과(authoritative)는 그 연결의 정본이라 버전과 상관없이 — 서버 DB 를 복원했거나 토큰 행을
   * 새로 만들어 서버 버전이 캐시보다 낮아도 앱의 값이 닿게. 연결 중 settings.apply 는 지금보다 새 버전만(늦게 온 옛 버전은 버린다)
   */
  function receiveSettings(apply: RunnerSettingsApply, authoritative = false): void {
    if (!authoritative && apply.version <= settingsVersion) return;
    useSettings(apply);
    const clipped =
      settingsReport.clipped.length > 0 ? `. 보안 제한으로 조정됨: ${settingsReport.clipped.join(", ")}` : "";
    logger.info(`dodok-runner: 앱 설정 ${apply.version}을 받았습니다${clipped}`);
    if (opts.settingsCachePath === undefined) return;
    try {
      writeSettingsCache(opts.settingsCachePath, opts.config.serverUrl, apply);
    } catch {
      logger.warn("dodok-runner: 앱 설정 캐시를 쓰지 못했습니다");
    }
  }
  // 마지막 hello 때 detect 한 프로그램 상태 — 천장 검사의 「프로그램을 쓸 수 있나」
  const available = new Map<RunnerProgram, boolean>();
  let detected: RunnerProgramStatus[] = [];
  /** 알아보기의 차례 — 늦게 온 앞 차례의 답은 버린다 */
  let detection = 0;
  let owesPrograms = false;
  const commandsListTimeoutMs = opts.commandsListTimeoutMs ?? COMMANDS_LIST_TIMEOUT_MS;
  let stopped = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  // 연결마다 올린다 — 끊긴 연결에서 시작한 런의 이벤트가 다시 붙은 연결로 새지 않게(서버는 그 런을 이미 닫았다)
  let generation = 0;
  // hello ack 를 기다리는 중 — 서버 끊김과 거절 ack 의 순서를 가린다(disconnect 처리기)
  let helloInFlight = false;
  const http =
    opts.attachmentsHttp ?? createAttachmentsHttp({ serverUrl: config.serverUrl, token: opts.token });
  // 결정을 기다리는 승인(id 는 toolUseID). 런이 멈추면 그 런의 signal 이 기다림을 거둔다
  const decisions = new Map<string, (outcome: ApprovalOutcome) => void>();
  // 이 프로세스의 id(러너 다시 시작 스펙 4.3) — 연결은 프로세스마다 하나라 여기서 한 번 만들고 재접속에도 그대로 싣는다. 다시 시작이
  // ok 뒤에 실패해 이 프로세스가 다시 붙으면 서버는 같은 값으로 실패를 안다
  const bootId = randomUUID();
  // runner.update 를 받아 설치하는 중 — 두 번째 요청은 busy, 새 run.start 는 받지 않는다(Review Focus 4)
  // 업데이트·다시 시작이 진행 중인가 — 둘은 한 번에 하나만 돈다(러너 다시 시작 스펙 4.2)
  let updating: "update" | "restart" | false = false;
  // 백그라운드 작업 — 훅 자리가 있고 작업을 쥐는 드라이버가 있을 때만(옛 동작은 그대로)
  const backgroundDriver = opts.background ? opts.drivers.find((d) => d.background) : undefined;
  const background = backgroundDriver?.background;
  // 이 연결 세대에서 hello 가 받아들여졌나 — 그 전에는 tasks.update 를 내지 않는다(붙은 뒤 held() 로 한꺼번에)
  let ready = false;
  // 마지막 hello 결과에 서버가 backgroundTasks 를 알렸나 — 그때만 드라이버가 프로세스를 붙든다(리뷰 C1). 연결마다 다시 정한다.
  // 끊긴 동안은 마지막 값을 쓴다(같은 서버에 다시 붙는 것이 보통이다)
  let serverHolds = false;
  // 마지막 hello 결과에 서버가 subagentEvents 를 알렸나 — serverHolds 와 같은 규칙
  let serverSubagents = false;
  let serverDocuments = false;
  let serverAttachmentRead = false;
  let serverBoard = false;
  let serverBoardSelfAdd = false;
  let serverA2ui = false;
  let serverA2uiForms = false;
  let serverA2uiMedia = false;
  let serverA2uiCharts = false;
  let serverPrograms = false;
  let serverRunModel = false;
  const projectReads = new Map<string, Promise<RunnerProjectStatusResult>>();
  // 이 연결에서 시작해 아직 run.final·run.error 를 보내지 않은 런. 서버는 그 둘을 받으면 런을 놓으므로(서브에이전트 보기 스펙 S14)
  // 서브에이전트 활동을 run.event 로 보낼지 subagent.events 로 보낼지 이것으로 가른다
  const openRuns = new Map<string, RunEmitter>();
  /** 열린 실행의 폴더와, 세션마다 마지막 실행의 폴더(붙든 프로세스는 세션으로만 안다) — 지우려는 워크트리가 쓰이는지 본다 */
  const runPlaces = new Map<string, string>();
  const sessionPlaces = new Map<string, string>();
  const boardTrees = createBoardTrees({
    inUse: () => [
      ...runPlaces.values(),
      ...(background?.held() ?? []).flatMap((h) => sessionPlaces.get(h.sessionKey) ?? []),
    ],
  });
  // 끝난 런의 서브에이전트 활동 — 세션마다 tasksThrottleMs 동안 묶고, 끊긴 동안은 다시 붙을 때까지 쥔다
  const lateSubagents = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout>; runs: Map<string, RunEventBody[]> }
  >();
  // 버퍼가 넘쳐 상한 표지로 바꾼 서브에이전트 — 끝날 때까지 안 활동을 더 보내지 않는다
  const cutSubagents = new Set<string>();
  // 추가 응답 런 → 중지(run.abort·끊김)
  const followups = new Map<string, AbortController>();
  const tasksThrottleMs = opts.tasksThrottleMs ?? TASKS_THROTTLE_MS;
  const taskSends = new Map<
    string,
    {
      last: number;
      timer?: ReturnType<typeof setTimeout>;
      pending?: BackgroundTask[];
      /** 서버에 마지막으로 닿은 목록이 비어 있지 않다 — 다시 붙을 때 비었는지 알려야 하는 세션 */
      shown?: boolean;
      /** 드라이버가 마지막으로 준 목록 — 끊긴 동안 버려졌을 수 있다 */
      latest: BackgroundTask[];
    }
  >();

  function sendTasks(sessionKey: string, tasks: BackgroundTask[]): void {
    if (!socket.connected || !ready) return;
    socket.emit("tasks.update", { sessionKey, tasks });
    const st = taskSends.get(sessionKey);
    if (st) st.shown = tasks.length > 0;
  }

  // 세션마다 tasksThrottleMs 에 한 번 — 묶는 동안 온 것은 마지막 값만(바꿔 끼우는 값이라 사이 값은 필요 없다)
  function tasksChanged(sessionKey: string, tasks: BackgroundTask[]): void {
    const now = Date.now();
    let st = taskSends.get(sessionKey);
    if (!st) {
      st = { last: 0, latest: tasks };
      taskSends.set(sessionKey, st);
    }
    st.latest = tasks;
    if (st.timer) {
      st.pending = tasks;
      return;
    }
    const wait = st.last + tasksThrottleMs - now;
    if (wait <= 0) {
      st.last = now;
      sendTasks(sessionKey, tasks);
      return;
    }
    st.pending = tasks;
    const state = st;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      state.last = Date.now();
      const pending = state.pending;
      state.pending = undefined;
      if (pending) sendTasks(sessionKey, pending);
    }, wait);
  }

  function subagentEvents(sessionKey: string, { originRunId, events }: SubagentOut): void {
    if (!serverSubagents) return;
    const open = openRuns.get(originRunId);
    if (open) {
      for (const e of events) open.event(e);
      return;
    }
    let st = lateSubagents.get(sessionKey);
    if (!st) {
      st = { runs: new Map() };
      lateSubagents.set(sessionKey, st);
    }
    const buf = st.runs.get(originRunId) ?? [];
    st.runs.set(originRunId, buf);
    const lifecycle = events.filter(isSubagentLifecycle);
    const inner = events.filter((e) => !isSubagentLifecycle(e));
    // 한 번에 온 것은 서브에이전트 하나의 메시지 하나다 — 통째로 넣거나 통째로 표지로 바꾼다
    const subagentRunId = inner[0] && "subagentRunId" in inner[0] ? inner[0].subagentRunId : undefined;
    if (subagentRunId !== undefined && !cutSubagents.has(subagentRunId)) {
      if (buf.length + inner.length <= SUBAGENT_EVENTS_MAX) buf.push(...inner);
      else {
        cutSubagents.add(subagentRunId);
        buf.push({ type: "CUSTOM", runId: originRunId, name: SUBAGENT_TRUNCATED_EVENT, subagentRunId });
      }
    }
    for (const e of lifecycle) {
      buf.push(e);
      if (e.type === "SUBAGENT_FINISHED" || e.type === "SUBAGENT_ERROR") cutSubagents.delete(e.subagentRunId);
    }
    if (stopped || !socket.connected || !ready) return;
    if (buf.length >= RUNNER_SUBAGENT_EVENTS_MAX) flushSubagents(sessionKey);
    else st.timer ??= setTimeout(() => flushSubagents(sessionKey), tasksThrottleMs);
  }

  /** 묶어 둔 서브에이전트 활동을 보낸다 — 끊겨 있으면 그대로 쥔다 */
  function flushSubagents(sessionKey: string): void {
    const st = lateSubagents.get(sessionKey);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    st.timer = undefined;
    if (!socket.connected || !ready) return;
    lateSubagents.delete(sessionKey);
    for (const [originRunId, events] of st.runs) {
      let frame: RunEventBody[] = [];
      let bytes = 0;
      const send = () => {
        if (frame.length > 0) socket.emit("subagent.events", { sessionKey, originRunId, events: frame });
        frame = [];
        bytes = 0;
      };
      for (const e of events) {
        const size = Buffer.byteLength(JSON.stringify(e));
        if (frame.length >= RUNNER_SUBAGENT_EVENTS_MAX || bytes + size > SUBAGENT_FRAME_MAX_BYTES) send();
        frame.push(e);
        bytes += size;
      }
      send();
    }
  }
  const flushAllSubagents = () => {
    for (const key of lateSubagents.keys()) flushSubagents(key);
  };

  /**
   * 설정에 켠 프로그램마다 — 드라이버가 없으면 사유와 함께 못 씀. detect 는 연결마다 다시 한다(그 사이 로그인했을 수 있다).
   * DETECT_HOLD_MS 안에 답하지 않은 것은 못 씀으로 두고 먼저 돌려준다 — 답이 오면 programs.update 로 고친다. fresh 는 서버가 오래 기다리므로
   * 끝까지 기다린다
   */
  async function detectPrograms(fresh = false): Promise<RunnerProgramStatus[]> {
    const entries = (
      Object.entries(config.programs) as Array<[RunnerProgram, ProgramCeiling | undefined]>
    ).flatMap(([program, ceiling]) => (ceiling ? [{ program, ceiling }] : []));
    const turn = ++detection;
    let returned = false;
    /** 답한 것 — 시간이 다 됐어도 나머지를 기다리는 사이 왔으면 그 답을 쓴다 */
    const answered = new Map<number, RunnerProgramStatus>();
    const held = await Promise.all(
      entries.map(({ program, ceiling }, i) => {
        const found = statusOf(program, ceiling, fresh);
        if (fresh) return found;
        void found.then((status) => {
          answered.set(i, status);
          if (!returned || turn !== detection) return;
          detected = detected.map((old, at) => (at === i ? status : old));
          available.set(program, status.available);
          announcePrograms();
        });
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<RunnerProgramStatus>((resolve) => {
          timer = setTimeout(
            () =>
              resolve({
                ...baseStatus(program, ceiling),
                available: false,
                auth: "unknown",
                issue: "unusable",
                reason: DETECTING_REASON,
                capabilities: [],
              }),
            opts.detectHoldMs ?? DETECT_HOLD_MS,
          );
        });
        return Promise.race([found, late]).finally(() => clearTimeout(timer));
      }),
    );
    const statuses = held.map((status, i) => answered.get(i) ?? status);
    if (turn === detection) {
      returned = true;
      detected = statuses;
      available.clear();
      for (const status of statuses) available.set(status.program, status.available);
    }
    return statuses;
  }

  function baseStatus(program: RunnerProgram, ceiling: ProgramCeiling) {
    return {
      program,
      ceiling: {
        maxPermissionMode: ceiling.maxPermissionMode,
        allowedToolsCeiling: ceiling.allowedToolsCeiling,
        // 앱 MCP 천장(T3) — strict 가 아닌 이 자리에 싣는다(hello 최상위에 키를 두면 옛 서버가 거절한다)
        appMcp: config.appMcp,
        appMcpCommands: config.appMcpCommands ?? null,
        allowOutsideWorkdir: ceiling.allowOutsideWorkdir === true,
      },
    };
  }

  async function statusOf(
    program: RunnerProgram,
    ceiling: ProgramCeiling,
    fresh: boolean,
  ): Promise<RunnerProgramStatus> {
    const base = baseStatus(program, ceiling);
    const driver = drivers.get(program);
    if (!driver)
      return { ...base, available: false, auth: "unknown", reason: NO_DRIVER_REASON, capabilities: [] };
    try {
      return { ...base, ...(await driver.detect(ceiling, { fresh })), capabilities: capabilityList(driver) };
    } catch {
      return {
        ...base,
        available: false,
        auth: "unknown",
        reason: "상태를 확인하지 못했습니다",
        capabilities: [],
      };
    }
  }

  // 루트는 id·라벨만 — 경로 원문은 서버로 보내지 않는다(러너 일반화 스펙 결정 3). 천장에 루트가 있으면 천장 루트를(앱 설정은
  // 서버가 이미 안다 — 서버는 이것으로 천장 루트를 앱 설정에 따라 넣는다), 없으면 지금 실효 루트를 싣는다
  const helloOf = (programs: RunnerProgramStatus[]): RunnerHello => ({
    runnerProtocol: RUNNER_PROTOCOL,
    ...opts.versions,
    capabilities: [
      ...CAPABILITIES,
      // 켜짐·꺼짐을 능력으로 — hello 는 strict 라 최상위 새 키는 옛 서버가 거절한다(shared RunnerCapability 주석)
      ...(opts.selfUpdate ? (["remoteUpdate"] as const) : []),
      ...(opts.selfUpdate && !config.remoteUpdate ? (["remoteUpdateOff"] as const) : []),
      // 다시 시작은 remoteUpdate: false 여도 받는다 — 코드가 바뀌지 않는 동작이다(러너 다시 시작 스펙 4.2)
      ...(opts.selfRestart ? (["remoteRestart"] as const) : []),
      ...(background ? (["backgroundTasks", "subagentEvents"] as const) : []),
      // 머신 천장이 있다 — hello 의 루트·상한이 천장 값이다. 없으면 그 값은 캐시(앱 설정)의 실효값이라, 앱 설정 행이 없는 서버는
      // 그것을 천장으로 오인하지 않고 안전한 기본값으로 시작한다(러너 설정 앱 스펙 「빌더 검토로 정한 것」 1)
      ...(ceiling ? (["appSettingsCeiling"] as const) : []),
    ],
    roots: (ceiling?.roots ?? config.roots).map((r) => ({ id: r.id, label: r.label })),
    browse: config.browse,
    programs,
    bootId,
  });

  // 재연결은 socket.io-client 옵션이 아니라 여기서 한다 — 미들웨어 거절(RATE_LIMITED)에는 socket.io-client 가
  // 다시 붙지 않는다(openclaw-plugin bridge-client 와 같은 까닭). UNAUTHORIZED·서버가 끊은 연결은 끝낸다(fatal)
  const socket: RunnerSocket = io(config.serverUrl.replace(/\/+$/, "") + RUNNER_NAMESPACE, {
    autoConnect: false,
    reconnection: false,
    transports: ["websocket"],
    auth: { token: opts.token },
  });

  // 캐시(같은 서버의 것만) → 없으면 천장 그대로(옛 서버에 붙어도 마지막 앱 설정으로 돈다)
  const cached =
    opts.settingsCachePath === undefined
      ? undefined
      : readSettingsCache(opts.settingsCachePath, opts.config.serverUrl);
  useSettings(cached ?? null);

  function scheduleReconnect(reason: string): void {
    if (stopped || retryTimer) return;
    const delay = Math.min(backoff.maxMs, backoff.minMs * 2 ** attempt);
    attempt += 1;
    logger.warn(`dodok-runner: ${delay}ms 뒤 다시 연결합니다(시도 ${attempt}, 이유 ${reason})`);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!stopped) socket.connect();
    }, delay);
  }

  // 곧바로 끊으면 방금 낸 run.final 이 서버에서 버려진다 — socket.io 서버는 받은 이벤트를 다음 틱에 「아직 붙어
  // 있으면」 내보내는데, 같은 읽기에 끊김 패킷이 함께 오면 그 틱에 이미 끊겨 있다(stop 테스트가 잡는다). 전송 버퍼가
  // 비기를 기다린 뒤 조금 더 둔다
  async function drained(): Promise<void> {
    const engine = socket.io.engine;
    if (engine && (engine.writeBuffer.length > 0 || engine.transport?.writable === false)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        engine.once("drain", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));
  }

  /**
   * 도는 런에 interrupt 를 걸고 그 런들이 끝날 때까지(최대 stopWaitMs) 기다린다. 러너가 끝나는 길이라 런은 사람 중지가 아닌
   * runner_shutdown 으로 닫는다
   */
  async function settleRuns(): Promise<void> {
    scheduler.abortAll(RUNNER_SHUTDOWN_STOP_REASON);
    for (const controller of followups.values()) controller.abort(RUNNER_SHUTDOWN_STOP_REASON);
    // 붙든 프로세스도 닫는다 — 러너가 끝나면 어차피 CLI 와 그 작업이 함께 끝난다(스펙 5.6). 서버가 「끝나지 못했습니다」를 남긴다
    for (const h of background?.held() ?? []) background?.release(h.sessionKey);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      scheduler.idle(),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, opts.stopWaitMs ?? STOP_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  function fatal(message: string): void {
    // 이미 끝나는 중이면(앞 사유의 fatal·stop) 사유만 남긴다 — onFatal 은 한 번
    if (stopped) {
      logger.warn(`dodok-runner: ${message}`);
      return;
    }
    logger.error(`dodok-runner: ${message}`);
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
    socket.disconnect();
    // stop() 과 같은 유예 — 곧바로 끝나면 interrupt 가 CLI 에 닿기 전에 러너가 끝나 CLI 가 고아로 남아 턴을 이어 간다
    // (토큰 폐기 뒤에도 미리 허용된 도구가 돈다 — 최종 리뷰 P1). 서버는 그 런을 이미 닫았으므로 final 은 버려져도 된다
    void settleRuns().then(() => opts.onFatal(2));
  }

  /** 실행하면서 다시 본 「기본」 — 달라졌을 때만 목록을 고쳐 알린다 */
  function setDefaultModel(program: RunnerProgram | undefined, row: RunnerModelEntry | undefined): void {
    const status = detected.find((p) => p.program === program);
    const all = programModels(status);
    if (!status || all.length === 0) return;
    const before = all.find((m) => m.value === "default");
    if (JSON.stringify(before) === JSON.stringify(row)) return;
    const { models: _, modelCatalog: __, ...rest } = status;
    const next = { ...rest, ...helloModels([...(row ? [row] : []), ...all.filter((m) => m !== before)]) };
    detected = detected.map((p) => (p === status ? next : p));
    announcePrograms();
  }

  function emitterFor(runId: string, gen: number, program?: RunnerProgram): RunEmitter {
    const live = () => socket.connected && gen === generation;
    const emitter: RunEmitter = {
      event: (event) => {
        if (live()) socket.emit("run.event", { runId, event });
      },
      final: (final) => {
        closeRun(runId, emitter);
        if (live()) socket.emit("run.final", { runId, ...final });
      },
      error: (code, message) => {
        closeRun(runId, emitter);
        if (live()) socket.emit("run.error", { runId, code, message });
      },
      session: (providerSessionId, replaces) => {
        if (live())
          socket.emit("run.session", {
            runId,
            providerSessionId,
            ...(replaces === undefined ? {} : { replaces }),
          });
      },
      model: (model, label) => {
        if (live() && serverRunModel)
          socket.emit("run.model", { runId, model: model.slice(0, 128), label: label.slice(0, 80) });
      },
      defaultModel: (row) => setDefaultModel(program, row),
    };
    return emitter;
  }
  // 같은 런 id 의 다른 emitter(거절 답)가 열린 런을 닫지 않게 자기 것만
  function closeRun(runId: string, emitter: RunEmitter): void {
    if (openRuns.get(runId) === emitter) openRuns.delete(runId);
  }

  const bridgeFor = (gen: number): RunBridge =>
    createRunBridge({
      socket,
      live: () => socket.connected && gen === generation,
      http,
      documents: serverDocuments,
      attachmentRead: serverAttachmentRead,
      board: serverBoard,
      boardSelfAdd: serverBoardSelfAdd,
      a2ui: serverA2ui,
      a2uiForms: serverA2uiForms,
      a2uiMedia: serverA2uiMedia,
      a2uiCharts: serverA2uiCharts,
      decisions,
      ...(opts.postAckTimeoutMs === undefined ? {} : { postAckTimeoutMs: opts.postAckTimeoutMs }),
    });

  socket.on("connect", () => {
    generation += 1;
    owesPrograms = false;
    void (async () => {
      try {
        const hello = helloOf(withCeilings(await detectPrograms()));
        helloInFlight = true;
        const raw: unknown = await socket
          .timeout(HELLO_TIMEOUT_MS)
          .emitWithAck("hello", hello)
          .finally(() => {
            helloInFlight = false;
          });
        const result = RunnerHelloResult.parse(raw);
        // hello 거절은 판본 불일치뿐이다(최종 리뷰 M3) — 다른 코드는 파싱에서 떨어져 아래 catch 가 백오프로 다시 붙는다
        if (!result.ok) {
          fatal(
            `서버가 러너를 거절했습니다(${result.code}: ${result.message}). 서버와 러너의 버전을 맞추세요`,
          );
          return;
        }
        attempt = 0;
        logger.info(`dodok-runner: 연결됨(서버 ${result.serverVersion})`);
        serverHolds = result.features?.includes("backgroundTasks") ?? false;
        serverSubagents = result.features?.includes("subagentEvents") ?? false;
        serverDocuments = result.features?.includes("documents") ?? false;
        serverAttachmentRead = result.features?.includes("attachmentRead") ?? false;
        serverBoard = result.features?.includes("board") ?? false;
        serverPrograms = result.features?.includes("programsUpdate") ?? false;
        serverRunModel = result.features?.includes("runModel") ?? false;
        serverBoardSelfAdd = result.features?.includes("boardSelfAdd") ?? false;
        serverA2ui = result.features?.includes("a2ui") ?? false;
        serverA2uiForms = result.features?.includes("a2uiForms") ?? false;
        serverA2uiMedia = result.features?.includes("a2uiMedia") ?? false;
        serverA2uiCharts = result.features?.includes("a2uiCharts") ?? false;
        if (result.settings) receiveSettings(result.settings, true);
        else if (settingsVersion === 0 && ceiling === null)
          logger.warn(
            "dodok-runner: 앱 설정을 받지 못했습니다. 저장된 설정과 보안 제한이 없어 기본값으로 실행합니다. 서버를 업데이트하세요",
          );
        ready = true;
        if (owesPrograms) announcePrograms();
        if (serverSubagents) flushAllSubagents();
        else lateSubagents.clear();
        // 끊긴 사이에도 CLI 와 작업은 살아 있다 — 붙은 뒤 세션마다 지금 목록을 한 번 보낸다(스펙 5.4)
        const held = background?.held() ?? [];
        for (const h of held) {
          const st = taskSends.get(h.sessionKey);
          if (st?.timer) clearTimeout(st.timer);
          taskSends.set(h.sessionKey, {
            last: Date.now(),
            latest: h.tasks,
            ...(st?.shown ? { shown: true } : {}),
          });
          sendTasks(h.sessionKey, h.tasks);
        }
        // 붙들지 않은 세션 — 끊긴 사이 작업이 끝나 놓은 세션의 빈 목록은 끊긴 동안 버려졌다. 서버가 아직 작업을 보이고 있으면
        // 마지막 목록(비었으면 [])을 한 번 보낸다(안 보내면 서버는 러너가 다시 시작된 것으로 읽는다 — 리뷰 C2)
        const heldKeys = new Set(held.map((h) => h.sessionKey));
        for (const [key, st] of taskSends) {
          if (heldKeys.has(key) || st.timer) continue;
          if (st.shown || st.latest.length > 0) {
            st.last = Date.now();
            sendTasks(key, st.latest);
          }
          if (st.latest.length === 0) taskSends.delete(key);
        }
      } catch (error) {
        if (stopped) return;
        logger.warn(`dodok-runner: hello 실패: ${error instanceof Error ? error.message : String(error)}`);
        socket.disconnect();
        scheduleReconnect("hello");
      }
    })();
  });

  socket.on("connect_error", (error) => {
    if (stopped) return;
    // 러너 어댑터 미들웨어의 거절 사유가 message 로 온다. RATE_LIMITED(가드 차단 — 1분)는 끝내지 않고 백오프로 다시
    // 시도한다(스펙 4장 「사유를 출력하고 종료」와 다르다 — 1분 뒤 풀리는 차단에 사람이 러너를 다시 띄울 까닭이 없다)
    if (error.message === "UNAUTHORIZED") {
      fatal(
        "서버가 러너 토큰을 거절했습니다(UNAUTHORIZED). 토큰이 틀렸거나 폐기됐습니다. " +
          "새 토큰을 발급해 tokenFile에 저장하고 다시 실행하세요",
      );
      return;
    }
    logger.warn(`dodok-runner: 연결 실패: ${error.message}`);
    scheduleReconnect("connect_error");
  });

  socket.on("disconnect", (reason) => {
    // 서버와 끊기면 도는 런을 곧바로 멈춘다(스펙 4.5, Review Focus 1) — 서버는 그 런을 ADAPTER_UNAVAILABLE 로 닫고,
    // 「다시 실행」은 다시 붙은 뒤 같은 세션을 이어 간다. 추가 응답 런도 같다 — 붙든 프로세스와 작업은 남는다
    ready = false;
    openRuns.clear();
    scheduler.abortAll();
    for (const controller of followups.values()) controller.abort();
    if (stopped) return;
    if (reason === SERVER_DISCONNECT) {
      // hello 거절은 거절 ack 와 끊김이 같은 TCP 조각으로 와서 ws 가 둘을 한 틱에 내보낸다 — ack 를 받은 hello 의 이어짐은
      // 마이크로태스크라 끊김이 먼저 처리된다. hello 를 기다리는 중이면 다음 틱으로 미뤄 판본 불일치 문구가 먼저 나가게 한다
      if (helloInFlight) setImmediate(() => fatal(SERVER_DISCONNECT_MESSAGE));
      else fatal(SERVER_DISCONNECT_MESSAGE);
      return;
    }
    // 전송 끊김(transport close·ping timeout 등 — 서버 재시작·네트워크·덮개 닫힘)은 다시 붙는다
    logger.warn(`dodok-runner: 서버와 연결이 끊겨(${reason}) 실행 중인 작업을 중지했습니다`);
    scheduleReconnect(`disconnect ${reason}`);
  });

  socket.on("run.start", (payload, ack) => {
    const parsed = RunnerRunStart.safeParse(payload);
    if (!parsed.success) {
      const rawRunId = (payload as { deliver?: { runId?: unknown } } | undefined)?.deliver?.runId;
      const runId = Id.safeParse(rawRunId);
      // 런 id 를 읽을 수 있으면 dispatch 뒤 VALIDATION — drop 이면 어댑터가 런을 놓아 멘션이 흔적 없이 사라진다(태스크 2 리뷰 M3,
      // 스펙 3장 「서버·러너 둘 다 VALIDATION」). 문구는 틀린 필드 이름만 — 값은 싣지 않는다
      if (runId.success) {
        const fields = invalidFields(parsed.error.issues);
        logger.warn(`dodok-runner: run.start 형식이 올바르지 않아 거절합니다(실행 ${runId.data}: ${fields})`);
        ack({ runId: runId.data, admission: "dispatch" });
        emitterFor(runId.data, generation).error(
          "VALIDATION",
          `run.start 형식이 올바르지 않습니다: ${fields}`,
        );
        return;
      }
      logger.warn("dodok-runner: run.start 형식이 올바르지 않고 실행 id도 읽을 수 없어 무시합니다");
      ack({ runId: String(rawRunId ?? ""), admission: "drop", reason: "invalid-run-start" });
      return;
    }
    const start = parsed.data;
    const { agent } = start;
    const runId = start.deliver.runId;
    const emit = emitterFor(runId, generation, agent.program);
    if (updating) {
      ack({ runId, admission: "dispatch" });
      emit.error(
        "ADAPTER_UNAVAILABLE",
        updating === "restart" ? RESTARTING_RUN_MESSAGE : UPDATING_RUN_MESSAGE,
      );
      return;
    }
    // 거절도 dispatch 뒤 run.error 로 — drop 이면 어댑터가 런을 놓아 오류 카드가 사라진다(리뷰 M1)
    const ceiling = checkCeiling(config, agent, (program) => available.get(program) === true);
    if (!ceiling.ok) {
      const message = ceilingMessage(ceiling.item, ceiling.reason);
      logger.warn(
        ceiling.item === "path"
          ? `dodok-runner: 프로젝트 폴더를 사용할 수 없어 거절 ${runId}(${message})`
          : `dodok-runner: 보안 제한에 걸려 거절 ${runId}(${message})`,
      );
      ack({ runId, admission: "dispatch" });
      emit.error("RUNNER_CEILING", message);
      return;
    }
    const conversationId = parseDodokSessionKey(start.deliver.sessionKey)?.conversationId;
    const refused = boardTrees.removing(ceiling.workdir)
      ? "not_found"
      : agent.project !== undefined &&
          conversationId !== undefined &&
          conversationElsewhere(ceiling.workdir, conversationId)
        ? "tree_elsewhere"
        : undefined;
    if (refused) {
      logger.warn(`dodok-runner: 워크트리에서 하던 대화라 거절 ${runId}(${refused})`);
      ack({ runId, admission: "dispatch" });
      emit.error("RUNNER_CEILING", ceilingMessage("path", refused));
      return;
    }
    if (agent.project !== undefined && conversationId !== undefined)
      noteConversation(ceiling.workdir, conversationId);
    // 천장 검사가 그 프로그램이 켜져 있고 드라이버가 있음을 확인했다
    const driver = drivers.get(agent.program)!;
    const programCeiling = config.programs[agent.program]!;
    const spec: RunSpec = {
      start,
      workdir: ceiling.workdir,
      ...(programCeiling.configDir === undefined ? {} : { configDir: programCeiling.configDir }),
      model: agent.model,
      ...(agent.keepModel === undefined ? {} : { keepModel: agent.keepModel }),
      effort: agent.effort ?? null,
      permissionMode: agent.permissionMode,
      allowedTools: agent.allowedTools,
      disallowedTools: [...new Set([...programCeiling.disallowedTools, ...agent.disallowedTools])],
      // 천장 검사가 상한이 열려 있음을 확인했다
      ...(agent.allowOutsideWorkdir === true ? { allowOutsideWorkdir: true } : {}),
      // 봇 MCP 는 드라이버가 이 천장으로 다시 판정한다(서버를 믿지 않는다 — T3)
      appMcp: {
        appMcp: config.appMcp,
        appMcpCommands: config.appMcpCommands ?? null,
        allowedToolsCeiling: programCeiling.allowedToolsCeiling,
      },
    };
    if (opts.files) {
      spec.files = opts.files.of(start.deliver.sessionKey);
      opts.files.touch(start.deliver.sessionKey);
    }
    const sink = createRunSink({
      workdir: spec.workdir,
      allowOutsideWorkdir: spec.allowOutsideWorkdir,
      ...(spec.files ? { files: spec.files } : {}),
      emit,
      bridge: bridgeFor(generation),
    });
    openRuns.set(runId, emit);
    runPlaces.set(runId, spec.workdir);
    sessionPlaces.set(start.deliver.sessionKey, spec.workdir);
    // 세션이 다른 프로그램으로 옮겨 왔으면 앞 프로그램이 붙들던 것을 놓는다 — 같은 폴더에서 둘이 함께 일하지 않게
    for (const other of drivers.values())
      if (other !== driver) other.background?.release(start.deliver.sessionKey);
    const submitted = scheduler.submit(
      runId,
      // 세션 id 를 프로그램이 짓는 드라이버면 첫 런에는 id 가 없다 — dodok 세션 키로 같은 세션의 겹침을 막는다
      start.providerSessionId ?? start.deliver.sessionKey,
      async (signal) => {
        logger.info(`dodok-runner: 실행 시작 ${runId}(${start.deliver.agentId})`);
        await driver.startRun(spec, sink, signal).finally(() => {
          runPlaces.delete(runId);
          closeRun(runId, emit);
          opts.files?.endRun(start.deliver.sessionKey, runId);
        });
        logger.info(`dodok-runner: 실행 종료 ${runId}(${start.deliver.agentId})`);
      },
      // 대기열에서 중지된 런 — 어댑터가 dispatch 뒤 추적하던 런을 놓게 final 로 닫는다(판정 R1)
      (reason) => {
        runPlaces.delete(runId);
        sink.final(abortedFinal(undefined, reason));
      },
      // 붙든 세션이면 그 프로세스의 자리를 이어 쓴다(자리를 더 쓰지 않는다)
      start.deliver.sessionKey,
    );
    if ("busy" in submitted) {
      runPlaces.delete(runId);
      ack({ runId, admission: "dispatch" });
      emit.error("CONFLICT", "같은 세션에서 이미 실행 중입니다");
      return;
    }
    ack({ runId, admission: "dispatch", ...submitted });
  });

  // 둘러보기·프로젝트 확인 — 형식이 틀린 요청은 없는 자리로 답한다(서버가 같은 스키마로 거른 뒤 보낸다)
  async function listCommands(req: RunnerCommandsList): Promise<RunnerCommandsListResult> {
    let workdir: string;
    if ("bot" in req) {
      // 봇 폴더(러너 봇 스펙 B13) — 런과 같은 자리 판정
      const bot = resolveBot(config.botsDir, req.bot.id);
      if (!bot.ok) return { ok: false, reason: "not_found" };
      workdir = bot.path;
    } else {
      const project = resolveProject(config.roots, req.project);
      if (!project.ok)
        return { ok: false, reason: project.reason === "root_missing" ? "root_missing" : "not_found" };
      workdir = project.path;
    }
    const driver = drivers.get("claude");
    if (!driver?.listCommands || available.get("claude") !== true) return { ok: false, reason: "failed" };
    const configDir = config.programs.claude?.configDir;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), commandsListTimeoutMs);
    try {
      const commands = await Promise.race([
        driver.listCommands({
          workdir,
          ...(configDir === undefined ? {} : { configDir }),
          signal: abort.signal,
        }),
        new Promise<never>((_, reject) =>
          abort.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }),
        ),
      ]);
      return { ok: true, commands };
    } catch (error) {
      logger.warn(
        `dodok-runner: 명령 목록을 받지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: false, reason: "failed" };
    } finally {
      clearTimeout(timer);
    }
  }

  // 앱 설정(러너 설정 앱 스펙 「전달」) — 지금보다 새 버전만 적용한다. 답은 늘 지금 보고(같거나 옛 버전이면 적용하지 않은 채)
  socket.on("settings.apply", (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    const parsed = RunnerSettingsApply.safeParse(payload);
    if (parsed.success) receiveSettings(parsed.data);
    else logger.warn("dodok-runner: settings.apply 형식이 틀려 버립니다");
    reply(settingsReport);
  });

  // 앱이 루트를 더하기 전 확인 — 있음·없음·디렉터리 아님·천장 밖만(목록은 돌려주지 않는다)
  socket.on("path.check", (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    const parsed = RunnerPathCheck.safeParse(payload);
    reply(parsed.success ? checkPath(parsed.data.path, ceiling, home) : { ok: false, reason: "missing" });
  });

  socket.on("fs.list", (payload, ack) => {
    const parsed = RunnerProjectRef.safeParse(payload);
    ack(parsed.success ? listDirectory(config, parsed.data) : { ok: false, code: "NOT_FOUND" });
  });

  socket.on("project.check", (payload, ack) => {
    const parsed = RunnerProjectRef.safeParse(payload);
    if (!parsed.success) return ack({ ok: false, reason: "not_found" });
    void checkProject(config, parsed.data).then(ack);
  });

  // 프로젝트의 지금 — 같은 자리를 겹쳐 물으면 도는 것의 답을 함께 준다. 저장소마다 프로그램을 여럿 띄우는 일이다
  socket.on("project.status", (payload, ack) => {
    const parsed = RunnerProjectStatusRead.safeParse(payload);
    if (!parsed.success) return ack({ ok: false, reason: "failed" });
    const key = JSON.stringify([parsed.data.rootId, parsed.data.relPath, parsed.data.prs]);
    const reading = projectReads.get(key) ?? readProject(config, parsed.data);
    projectReads.set(key, reading);
    void reading.finally(() => projectReads.delete(key)).then(ack);
  });

  // 명령 목록(에이전트 명령 C8) — 그 프로젝트 cwd 의 사람 명령·스킬까지. Claude 드라이버만 목록이 있다
  socket.on("commands.list", (payload, ack) => {
    const parsed = RunnerCommandsList.safeParse(payload);
    if (!parsed.success) return ack({ ok: false, reason: "not_found" });
    void listCommands(parsed.data).then(ack);
  });

  // 화면의 「모델 목록 새로고침」 — 겹쳐 물으면 도는 것의 답을 함께 준다. 프로그램마다 CLI 를 띄우는 일이다
  let refreshing: Promise<RunnerProgramStatus[]> | undefined;
  socket.on("models.refresh", (_payload, ack) => {
    refreshing ??= detectPrograms(true).finally(() => (refreshing = undefined));
    void refreshing.then((programs) => ack({ programs: withCeilings(programs) }));
  });

  // git 워크트리(워크트리 스펙 5.3) — 형식이 틀린 요청은 git 을 부르지 않고 git_failed
  socket.on("worktree.create", (payload, ack) => {
    const parsed = RunnerWorktreeCreate.safeParse(payload);
    if (!parsed.success) return ack({ ok: false, reason: "git_failed" });
    void createWorktree(config, parsed.data).then(ack);
  });

  socket.on("worktree.remove", (payload, ack) => {
    const parsed = RunnerWorktreeRemove.safeParse(payload);
    if (!parsed.success) return ack({ ok: false, reason: "git_failed" });
    void removeWorktree(config, parsed.data).then(ack);
  });

  // 현황판이 맡긴 일의 워크트리(현황판 스펙 15절)
  socket.on("boardTree.create", (payload, ack) => {
    const parsed = RunnerBoardTree.safeParse(payload);
    if (!parsed.success) return ack({ ok: false, reason: "git_failed" });
    void boardTrees.create(config, parsed.data).then(ack);
  });
  socket.on("boardTree.status", (payload, ack) => {
    const parsed = RunnerBoardTree.safeParse(payload);
    if (!parsed.success) return ack({ ok: false, reason: "git_failed" });
    void boardTrees.status(config, parsed.data).then(ack);
  });
  socket.on("boardTree.remove", (payload, ack) => {
    const parsed = RunnerBoardTreeRemove.safeParse(payload);
    if (!parsed.success) return ack({ ok: false, reason: "git_failed" });
    void boardTrees.remove(config, parsed.data).then(ack);
  });

  // 업데이트·다시 시작 공통 — 연결을 닫은 뒤 다시 띄운다. 성공이면 beforeRestart 가 ok 를 답하고 끊은 뒤 새 러너를 띄우고 끝난다
  const relaunchWith = (
    kind: "update" | "restart",
    reply: (r: RunnerUpdateResult) => void,
    run: (beforeRestart: () => Promise<void>) => Promise<RunnerUpdateResult>,
    texts: { ready: string; refused: string; failLog: string; failed: string; reconnect: string },
  ) => {
    updating = kind;
    void run(async () => {
      reply({ ok: true });
      logger.info(texts.ready);
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      flushAllSubagents();
      if (socket.connected) await drained();
      socket.disconnect();
    }).then(
      (result) => {
        if (result.ok) return;
        updating = false;
        logger.warn(`${texts.refused}(${result.reason}) — ${result.message ?? ""}`);
        reply(result);
      },
      (error: unknown) => {
        updating = false;
        // 연결을 닫은 뒤 다시 띄우기(spawn)가 던졌거나 서비스 다시 시작이 실패·시간 초과했다 — 새 러너는 뜨지 않았고 이 프로세스는 산
        // 채다. 그대로 두면 영영 붙지 않는다(리뷰 M1)
        logger.warn(`${texts.failLog} — ${error instanceof Error ? error.message : String(error)}`);
        if (stopped) {
          // beforeRestart 가 ok 를 이미 답했다 — ack 는 한 번뿐이라 failed 를 다시 보내도 서버에 닿지 않는다. 서버는 이 프로세스가 같은
          // bootId 로 다시 붙는 것으로 실패를 안다(다시 시작), 업데이트는 다시 붙은 판으로 가른다
          stopped = false;
          logger.warn(texts.reconnect);
          socket.connect();
          return;
        }
        reply({ ok: false, reason: "failed", message: texts.failed });
      },
    );
  };

  // 원격 업데이트(U3) — 판은 shared 스키마로 한 번, selfUpdate 가 한 번 더 본다. 성공이면 ok 를 답하고 끊은 뒤 새 판을 띄우고 끝난다
  socket.on("runner.update", (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    const parsed = RunnerUpdate.safeParse(payload);
    if (!parsed.success)
      return reply({
        ok: false,
        reason: "invalid_version",
        message: "정확한 버전(예: 0.9.0)만 사용할 수 있습니다",
      });
    const selfUpdate = opts.selfUpdate;
    if (!selfUpdate)
      return reply({
        ok: false,
        reason: "unsupported",
        message: "이 러너는 원격 업데이트를 지원하지 않습니다",
      });
    if (updating) return reply({ ok: false, reason: "busy", message: ALREADY_UPDATING_MESSAGE });
    const { version } = parsed.data;
    logger.info(`dodok-runner: 원격 업데이트 요청: ${version}`);
    relaunchWith(
      "update",
      reply,
      (beforeRestart) =>
        selfUpdate({
          version,
          enabled: config.remoteUpdate,
          busy: () => scheduler.size() > 0,
          beforeRestart,
        }),
      {
        ready:
          `dodok-runner: ${version}을 설치했습니다. 새 버전으로 다시 시작합니다. ` +
          "터미널에서 실행했다면 이 터미널은 새 러너의 출력을 계속 받지 않을 수 있습니다",
        refused: "dodok-runner: 원격 업데이트를 하지 않았습니다",
        failLog: "dodok-runner: 원격 업데이트 실패",
        failed: "원격 업데이트 중 오류가 났습니다",
        reconnect: "dodok-runner: 새 버전을 시작하지 못해 현재 버전으로 다시 연결합니다",
      },
    );
  });

  // 원격 다시 시작(러너 다시 시작 스펙 4.2) — 설치 없이 같은 판·같은 인자로 다시 띄워 설정 파일을 새로 읽는다. 설정 검사가 실패하면
  // selfRestart 가 failed 로 답하고 이 연결은 그대로 남는다
  socket.on("runner.restart", (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    if (!RunnerRestart.safeParse(payload ?? {}).success)
      return reply({ ok: false, reason: "failed", message: "다시 시작 요청을 읽지 못했습니다" });
    const selfRestart = opts.selfRestart;
    if (!selfRestart)
      return reply({
        ok: false,
        reason: "unsupported",
        message: "이 러너는 원격 다시 시작을 지원하지 않습니다",
      });
    if (updating) return reply({ ok: false, reason: "busy", message: ALREADY_RESTARTING_MESSAGE });
    logger.info("dodok-runner: 원격 다시 시작 요청");
    relaunchWith(
      "restart",
      reply,
      (beforeRestart) => selfRestart({ busy: () => scheduler.size() > 0, beforeRestart }),
      {
        ready:
          "dodok-runner: 설정 파일을 검사했습니다. 같은 인수로 다시 시작합니다. " +
          "터미널에서 실행했다면 이 터미널은 새 러너의 출력을 계속 받지 않을 수 있습니다",
        refused: "dodok-runner: 다시 시작하지 않았습니다",
        failLog: "dodok-runner: 다시 시작 실패",
        failed: "다시 시작 중 오류가 났습니다",
        reconnect: "dodok-runner: 다시 시작하지 못해 현재 프로세스로 다시 연결합니다",
      },
    );
  });

  socket.on("run.abort", (payload) => {
    const parsed = RunnerRunAbort.safeParse(payload);
    if (!parsed.success) return;
    scheduler.abort(parsed.data.runId);
    followups.get(parsed.data.runId)?.abort();
  });

  // 화면의 「종료」(백그라운드 작업 스펙 5.5) — 끈 결과는 tasks.update 로 돌아간다
  socket.on("task.stop", (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    const parsed = RunnerTaskStop.safeParse(payload);
    if (!parsed.success || !background) return reply({ ok: false });
    void background.stopTask(parsed.data.sessionKey, parsed.data.taskId).then(
      (ok) => reply({ ok }),
      () => reply({ ok: false }),
    );
  });

  // 세션 닫기·보관·내보내기 — 그 세션의 작업을 모두 끄고 붙든 프로세스를 닫는다
  socket.on("session.release", (payload) => {
    const parsed = RunnerSessionRelease.safeParse(payload);
    if (parsed.success) background?.release(parsed.data.sessionKey);
  });

  opts.background?.bind({
    async requestFollowup(req) {
      if (!socket.connected || !ready) return { ok: false, reason: "unknown" };
      try {
        const raw: unknown = await socket
          .timeout(opts.followupAckTimeoutMs ?? FOLLOWUP_ACK_TIMEOUT_MS)
          .emitWithAck("run.followup", req);
        const parsed = RunnerFollowupResult.safeParse(raw);
        return parsed.success ? parsed.data : { ok: false, reason: "unknown" };
      } catch {
        return { ok: false, reason: "unknown" };
      }
    },
    openFollowup({ runId, deliver, workdir, allowOutsideWorkdir, files }) {
      const controller = new AbortController();
      followups.set(runId, controller);
      if (!socket.connected) controller.abort();
      const emit = emitterFor(runId, generation);
      if (socket.connected) openRuns.set(runId, emit);
      const sink = createRunSink({
        workdir,
        allowOutsideWorkdir,
        ...(files ? { files } : {}),
        emit,
        bridge: bridgeFor(generation),
      });
      logger.info(`dodok-runner: 추가 응답 실행 시작 ${runId}`);
      return {
        sink,
        signal: controller.signal,
        close: () => {
          followups.delete(runId);
          closeRun(runId, emit);
          opts.files?.endRun(deliver.sessionKey, runId);
          logger.info(`dodok-runner: 추가 응답 실행 종료 ${runId}`);
        },
      };
    },
    tasksChanged,
    held: (sessionKey, holding) => (holding ? scheduler.hold(sessionKey) : scheduler.unhold(sessionKey)),
    canHold: () => serverHolds,
    subagentEventsEnabled: () => serverSubagents,
    subagentEvents,
  });

  // 기한이 지나면 서버가 deny + reason expired 를 보낸다(판정 P5). 모르는 id(이미 거둔 승인)는 버린다
  socket.on("approval.resolve", (payload) => {
    const parsed = RunnerApprovalResolve.safeParse(payload);
    if (!parsed.success) {
      logger.warn("dodok-runner: approval.resolve 형식이 틀려 버립니다");
      return;
    }
    const { providerApprovalId, decision, reason } = parsed.data;
    decisions.get(providerApprovalId)?.({ decision, ...(reason === undefined ? {} : { reason }) });
  });

  socket.connect();

  return {
    get connected(): boolean {
      return socket.connected;
    },
    /** 도는 런에 interrupt 를 걸고, 그 런들이 final 을 낼 때까지(최대 stopWaitMs) 기다린 뒤 끊는다 */
    async stop(): Promise<void> {
      stopped = true;
      for (const st of taskSends.values()) if (st.timer) clearTimeout(st.timer);
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      await settleRuns();
      flushAllSubagents();
      if (socket.connected) await drained();
      socket.disconnect();
    },
  };
}

export type RunnerConnection = ReturnType<typeof startRunnerConnection>;
