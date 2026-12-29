import { TERMINAL_STATUSES } from "./modules/runs/machine";
import type { OpenClawAdapterOptions } from "@dodok/openclaw-adapter";
import { eq, asc } from "drizzle-orm";
import { connectionIdOf } from "./adapters/connection";
import type { AdapterRegistry } from "./adapters/registry";
import type { Db, DbOrTx } from "./db/client";
import { agentSessions, agents } from "./db/schema";
import { apiError } from "./http/errors";
import type { Logger } from "./logger";
import { type ApprovalsService, createApprovalsService } from "./modules/approvals/service";
import { interact } from "./modules/components/service";
import { pressSurface } from "./modules/surfaces/action";
import { createDelegationService, type DelegationService } from "./modules/delegations/service";
import { createRunGate } from "./modules/ops/budget";
import type { ControlService } from "./modules/control/service";
import { createOpsService, type OpsService } from "./modules/ops/service";
import { createRouter, type Router, type RouterDeps } from "./modules/router/service";
import { type BackgroundService, createBackgroundService } from "./modules/runs/background";
import { createOrchestrator, type Orchestrator, type RunTimeouts } from "./modules/runs/orchestrator";
import * as store from "./modules/runs/store";
import { createSubsessionService, type SubsessionService } from "./modules/subsessions/service";
import type { BoardStartDeps } from "./modules/board/start";
import { type BoardTreeKeeper, createTreeKeeper, type TreeRunners } from "./modules/board/trees";
import { createProjectReads, type ProjectReader, type ProjectReads } from "./modules/board/projects";
import { createBoardScan } from "./modules/board/scan";
import { placeOwn } from "./modules/board/self-add";
import { type BoardWakes, createBoardWakes } from "./modules/board/wakes";
import { type BoardWatch, createBoardWatch } from "./modules/board/watch";
import { watchBackgroundWork } from "./modules/subsessions/working";
import type { ServerBus } from "./realtime/bus";
import type { RunsFacade } from "./realtime/types";

export type ServicesDeps = {
  /** 지금 새 런을 보내지 않는 연결(OrchestratorDeps.held) */
  held?: (connectionId: string) => boolean;
  /** 업데이트하는 중인 러너(BackgroundService) */
  updating?: (connectionId: string) => boolean;
  db: Db;
  bus: ServerBus;
  logger: Logger;
  registry: AdapterRegistry;
  /** 런·메시지의 채널이 이 워크스페이스에 있어야 wire 가 다룬다(REST 와 같은 경계) */
  workspaceId: string;
  timeouts?: Partial<RunTimeouts> | undefined;
  /** 웹 오리진(PUBLIC_URL) — 런의 트리거 글에서 같은 앱의 메시지 링크를 펼친다(메시지 링크 스펙). 없으면 펼치지 않는다 */
  appOrigin?: string;
  /** 러너 에이전트의 사람 스킬 별칭 — 라우터가 명령을 막을지 본다(에이전트 명령 C4). 없으면 별칭을 보지 않는다 */
  skillAliases?: RouterDeps["skillAliases"];
  /** 러너가 다시 붙은 뒤 백그라운드 작업 목록을 기다리는 시간 — 시험이 줄인다 */
  backgroundResyncMs?: number;
  /** 서브세션이 백그라운드 작업 뒤에 다시 재는 시간 — 시험이 줄인다 */
  /** 현황판이 멈춤을 재는 시계 — 시험이 돌린다 */
  boardNow?: () => Date;
  /** 현황판이 프로젝트를 읽는 러너. 없으면 읽지 못한 것으로 보인다 */
  boardRunners?: (ProjectReader & TreeRunners) | null;
  subsessionTimings?: { settleMs?: number; restartRecheckMs?: number };
};

export type Services = {
  router: Router;
  orchestrator: Orchestrator;
  runs: RunsFacade;
  approvals: ApprovalsService;
  ops: OpsService;
  /** 러너 백그라운드 작업(백그라운드 작업 스펙 5.5) — 러너 어댑터의 onFollowup·onTasks 가 여기로 온다 */
  background: BackgroundService;
  /** 위임 모아 받기 — run.state 를 구독한다. 부팅 때 orchestrator.recoverOnBoot 다음에 recoverOnBoot, 종료 때 stop */
  delegations: DelegationService;
  /** 서브세션 — run.state 를 구독한다(위임 다음). 부팅 때 delegations.recoverOnBoot 앞에 recoverOnBoot */
  subsessions: SubsessionService;
  /** 현황판 — 라우트와 바깥 도구가 쓰는 자리와, 실행을 보고 상태를 옮기는 판정 */
  board: {
    deps: BoardStartDeps;
    watch: BoardWatch;
    trees: BoardTreeKeeper;
    wakes: BoardWakes;
    reads: ProjectReads;
    scan: { tick(): Promise<void> };
    /** 닫힌 뒤에 DB 를 쓰지 않게 — 러너의 답을 기다리던 읽기는 버린다 */
    close(): void;
  };
  /**
   * 제어 서비스를 잇는다 — 제어 서비스는 이 서비스들과 앱의 운영 상태·라우트 문맥을 받아 뒤에 만들어진다. 잇기 전에는 확인 카드가 열릴
   * 일이 없다(카드를 여는 것이 제어 서비스다)
   */
  bindControl(control: ControlHooks): void;
};

/** 승인·오케스트레이터가 제어 서비스로 되돌려 부르는 면 */
export type ControlHooks = Pick<ControlService, "onApprovalSettled" | "onRunEnded">;

export type SessionRecoverTarget = Awaited<
  ReturnType<NonNullable<OpenClawAdapterOptions["sessionKeysToRecover"]>>
>[number];

/**
 * OpenClaw 어댑터 재접속 복구 대상 — OpenClaw 에이전트의 agent_sessions 전부를 연결(Gateway)별로. agentId 는 Gateway 쪽 id
 * (providerAgentId), 커서는 저장된 것만 싣는다. 다른 provider 의 세션은 Gateway 에 없다
 */
export async function sessionRecoverTargets(db: DbOrTx): Promise<Map<string, SessionRecoverTarget[]>> {
  const rows = await db
    .select({
      sessionKey: agentSessions.sessionKey,
      agentId: agents.providerAgentId,
      cursor: agentSessions.historyCursor,
      provider: agents.provider,
      gatewayId: agents.gatewayId,
    })
    .from(agentSessions)
    .innerJoin(agents, eq(agents.id, agentSessions.agentId))
    .where(eq(agents.provider, "openclaw"))
    .orderBy(asc(agentSessions.id));
  const byConnection = new Map<string, SessionRecoverTarget[]>();
  for (const { cursor, provider, gatewayId, ...target } of rows) {
    const connectionId = connectionIdOf({ provider, gatewayId, runnerTokenId: null });
    if (connectionId === null) continue;
    const list = byConnection.get(connectionId) ?? [];
    list.push(cursor === null ? target : { ...target, cursor });
    byConnection.set(connectionId, list);
  }
  return byConnection;
}

/**
 * 라우터 ↔ 오케스트레이터 상호 참조를 묶는다 — 라우터는 enqueue 로 오케스트레이터를 부르고,
 * 오케스트레이터는 정본 저장 직후 라우터로 릴레이를 판단한다.
 */
export async function createServices(deps: ServicesDeps): Promise<Services> {
  const { db, bus, logger, registry, workspaceId } = deps;
  const ops = await createOpsService({ db, bus, logger, workspaceId });
  // 라우터를 먼저 만든다 — enqueue 는 메시지가 들어올 때(이 함수가 끝난 뒤) 불리므로 그때는 orchestrator 가 있다
  let orchestrator: Orchestrator;
  const enqueue: Orchestrator["enqueueRun"] = (plan, trigger) => orchestrator.enqueueRun(plan, trigger);
  // 런을 만드는 경로(라우터·상호작용·다시 실행)는 모두 관문을 지난다(스펙 3.2)
  const gate = createRunGate({ db, bus, ops, workspaceId, enqueue });
  // 정리 런도 관문을 지난다(스펙 「깨우기」 — 일일 한도). 런 종료마다 열린 위임을 다시 잰다
  const delegations = createDelegationService({
    db,
    workspaceId,
    bus,
    enqueue: gate.enqueue,
    abortRun: (runId) => orchestrator.abort(runId),
    onIdle: (conversationId) => subsessions.recheck(conversationId),
    logger,
  });
  bus.on("run.state", async ({ run }) => delegations.onRunState(run));
  // 서브세션 열기·닫기 예약·확인 필요(서브세션 스펙) — 브리프 런도 관문을 지난다. 위임 구독 뒤에 — 위임이 먼저 그 대화를 잰다
  const subsessions: SubsessionService = createSubsessionService({
    db,
    workspaceId,
    bus,
    enqueue: gate.enqueue,
    delegations,
    runs: { abortConversation: (conversationId) => orchestrator.abortConversation(conversationId) },
    ...deps.subsessionTimings,
    logger,
  });
  bus.on("run.state", async ({ run }) => subsessions.onRunState(run));
  const router = createRouter({
    db,
    bus,
    logger,
    enqueue: gate.enqueue,
    delegations,
    supportsCommands: async (agent) => orchestrator.supportsCommands(agent),
    ...(deps.skillAliases === undefined ? {} : { skillAliases: deps.skillAliases }),
  });
  let control: ControlHooks | undefined;
  // 승인 서비스도 같은 방식으로 먼저 만든다 — 런 이벤트·신호를 오케스트레이터로 되돌려 보내고,
  // 오케스트레이터는 어댑터 승인 이벤트를 이 서비스로 넘긴다(서로가 서로를 부른다)
  const approvals = createApprovalsService({
    db,
    bus,
    logger,
    registry,
    workspaceId,
    // 기다린다 — 승인을 닫은 쪽(만료 감시)이 런의 다음 상태를 보고 타이머를 다시 건다
    onSignal: (runId, signal) => orchestrator.signal(runId, signal),
    appendEvent: (runId, event) => orchestrator.applyRunEvent(runId, event),
    onControlSettled: (approval) => control?.onApprovalSettled(approval),
  });
  orchestrator = createOrchestrator({
    db,
    workspaceId,
    bus,
    registry,
    logger,
    approvals,
    timeouts: deps.timeouts,
    ...(deps.appOrigin === undefined ? {} : { appOrigin: deps.appOrigin }),
    onAgentMessage: (message) => router.routeMessage(message),
    onRunEnded: async (runId) => control?.onRunEnded(runId),
    ...(deps.held === undefined ? {} : { held: deps.held }),
  });

  const visibleRun = async (runId: string, userId: string) => {
    const run = await db.section(() => store.getRunInWorkspace(db, runId, workspaceId, userId));
    if (!run) throw apiError("NOT_FOUND", "run not found");
    return run;
  };

  const background = createBackgroundService({
    db,
    bus,
    orchestrator,
    gate,
    ...(deps.updating === undefined ? {} : { updating: deps.updating }),
    registry,
    logger,
    ...(deps.backgroundResyncMs === undefined ? {} : { resyncMs: deps.backgroundResyncMs }),
  });

  watchBackgroundWork(db, background.hasTasks);
  bus.on("tasks.updated", async ({ conversationId }) =>
    subsessions.onBackgroundTasks(conversationId, background.hasTasks(conversationId)),
  );

  // 위임과 서브세션이 그 실행을 다 받아들인 뒤에 잰다
  const boardDeps: BoardStartDeps = {
    db,
    bus,
    subsessions,
    ...(deps.appOrigin === undefined ? {} : { appOrigin: deps.appOrigin }),
    ...(deps.boardNow === undefined ? {} : { now: deps.boardNow }),
    kick: () => wakes.kick(),
    trees: deps.boardRunners ?? null,
    kickTrees: () => db.afterCommit(() => db.detached(() => void trees.sweep())),
  };
  // 깨우기가 먼저 끝난 실행을 거두고, 그 뒤에 판정이 항목을 잰다 — 거꾸로면 끝난 깨우기를 아직 도는 일로 본다
  const wakes = createBoardWakes({
    ...boardDeps,
    enqueue: gate.enqueue,
    logger,
    settleClosed: async (item, conversationId) => watch.settleClosed(item, conversationId),
  });
  bus.on("run.state", async ({ run }) => wakes.onRunState(run));
  // 스스로 올린 것의 카드 — 실행이 끝난 뒤, 또는 끝난 뒤 늦게 온 글에. 실패해도 항목은 현황에 있다
  const place = async (runId: string) =>
    placeOwn(boardDeps, runId).catch((err: unknown) => logger.error({ err, runId }, "board card failed"));
  const offPlace = [
    bus.on("run.state", async ({ run }) => {
      if (TERMINAL_STATUSES.has(run.status)) await place(run.id);
    }),
    bus.on("message.created", async ({ message }) => {
      if (message.authorType === "agent" && message.runId !== undefined) await place(message.runId);
    }),
  ];
  const watch = createBoardWatch({ ...boardDeps, logger });
  const reads = createProjectReads({ ...boardDeps, logger, runners: deps.boardRunners ?? null });
  const trees = createTreeKeeper({ ...boardDeps, logger });
  const scan = createBoardScan({ ...boardDeps, logger, reads });
  bus.on("run.state", async ({ run }) => watch.onRunState(run));
  bus.on("subsession.attention", async ({ conversation }) => watch.onAttention(conversation.id));
  bus.on("conversation.updated", async ({ conversation }) => watch.onConversation(conversation));

  const runs: RunsFacade = {
    activeRuns: async (channelId) => orchestrator.activeRuns(channelId),
    backgroundTasks: (channelId) => background.snapshot(channelId),
    async stopTask(runId, taskId, userId) {
      await visibleRun(runId, userId);
      logger.info({ runId, taskId, userId }, "background task stop requested");
      await background.stop(runId, taskId);
    },
    pendingApprovals: async (channelId) => approvals.pendingForChannel(channelId),
    async resolveApproval({ approvalId, decision, userId }) {
      logger.info({ approvalId, decision, userId }, "approval resolve requested");
      await approvals.resolve({ approvalId, decision, userId });
    },
    async abort(runId, userId) {
      await visibleRun(runId, userId);
      logger.info({ runId, userId }, "run abort requested");
      await orchestrator.abort(runId);
    },
    async replay(runId, afterSeq, userId, attributed = false) {
      const run = await visibleRun(runId, userId);
      return {
        events: await store.listRunEvents(db, runId, afterSeq, { attributed }),
        run: store.toRunState(run),
      };
    },
    interact: (input) => interact({ db, bus, workspaceId, gate }, input),
    pressSurface: (input) => pressSurface({ db, bus, workspaceId, gate }, input),
  };

  return {
    router,
    orchestrator,
    runs,
    approvals,
    ops,
    background,
    delegations,
    subsessions,
    board: {
      deps: boardDeps,
      watch,
      wakes,
      reads,
      scan,
      trees,
      close() {
        trees.close();
        for (const off of offPlace) off();
        reads.close();
      },
    },
    bindControl(c) {
      control = c;
    },
  };
}
