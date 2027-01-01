import { PLUGIN_UPDATE_DEADLINE_MS, RUNNER_UPDATE_DEADLINE_MS, PRIVATE_CHANNELS_OPEN } from "@dodok/shared";
import { type RunnerAdapter } from "@dodok/runner-adapter";
import { eq } from "drizzle-orm";
import { type FastifyInstance } from "fastify";
import { type AdapterRegistry } from "./adapters/registry";
import { type AgentAdapter } from "./adapters/types";
import { type Auth } from "./auth";
import { type ServerConfig } from "./config";
import { type Db } from "./db/client";
import { agents as agentsTable } from "./db/schema";
import { type Logger } from "./logger";
import { registerAdapterRoutes } from "./modules/adapter/routes";
import { createAgentCommandsService } from "./modules/agents/commands";
import { registerAgentCommandRoutes } from "./modules/agents/commands.routes";
import { registerAgentRoutes } from "./modules/agents/routes";
import type { PostDeps } from "./modules/automations/post";
import { registerAutomationRoutes } from "./modules/automations/routes";
import { tick } from "./modules/automations/scheduler";
import { watchPluginHellos } from "./modules/channels/prompt-sync";
import { registerChannelRoutes } from "./modules/channels/routes";
import { settleSeatsOf } from "./modules/channels/seats";
import { registerAgentSettingsRoutes } from "./modules/conversations/agent-settings.routes";
import { registerInvitedAgentRoutes } from "./modules/conversations/invited-agents.routes";
import { registerConversationRoutes } from "./modules/conversations/routes";
import { registerBoardRoutes } from "./modules/board/routes";
import { BOARD_TICK_MS } from "./modules/board/watch";
import { registerDelegationRoutes } from "./modules/delegations/routes";
import { registerSubsessionRoutes } from "./modules/subsessions/routes";
import { registerDirectRoutes } from "./modules/directs/routes";
import { registerDmRoutes } from "./modules/dms/routes";
import type { DocumentToolDeps } from "./modules/documents/tools";
import { createControlService } from "./modules/control/service";
import { registerConnectionRoutes } from "./modules/connections/routes";
import { prepareGatewayUpdate, registerGatewayRoutes } from "./modules/gateways/routes";
import { bootGateways, gatewayConfig, getGatewayRow, listGatewayRows } from "./modules/gateways/service";
import { registerMessageRoutes } from "./modules/messages/routes";
import {
  DISCONNECT_EVENT_MS,
  type DiskState,
  watchConnections,
  watchGatewayVersion,
  watchRunFailures,
} from "./modules/ops/health";
import { type Limits } from "./modules/ops/limits";
import { registerOpsRoutes } from "./modules/ops/routes";
import { buildOpsStatus, type OpsStatusContext } from "./modules/ops/status";
import { getOpsSettings } from "./modules/ops/settings";
import { programsWithAgents } from "./modules/ops/summary";
import { createPresenceHub, openRunAgentIds, type PresenceHub } from "./modules/presence/hub";
import { createPresence } from "./modules/push/presence";
import { createWorkHub } from "./modules/work/hub";
import { attachPushTriggers, createPushDispatcher, createTriggerLookups } from "./modules/push/service";
import type { PushTransports } from "./modules/push/transports/types";
import {
  registerRunnerAdminRoutes,
  type RunnerOpsContext,
  prepareRunnerUpdate,
} from "./modules/runners/projects.routes";
import { registerRunnerSettingsRoutes } from "./modules/runners/settings.routes";
import { type LatestRunnerVersion } from "./modules/runners/latest";
import { type LatestPluginRelease } from "./modules/setup/plugin-latest";
import { createRemoteUpdates } from "./modules/connections/remote-updates";
import { createUpdateQueue, type UpdateQueue } from "./modules/connections/update-queue";
import { registerUpdateRoutes } from "./modules/connections/updates.routes";
import { createProjectPaths } from "./modules/runners/project-paths";
import { readRunnerFile } from "./modules/runners/runner-file";
import { registerModelRefreshRoutes } from "./modules/runners/models.routes";
import { registerRunRoutes } from "./modules/runs/routes";
import { registerReadRoutes } from "./modules/reads/routes";
import { registerHomeRoutes } from "./modules/home/routes";
import { registerSearchRoutes } from "./modules/search/routes";
import { registerSessionLayoutRoutes } from "./modules/session-layout/routes";
import { registerSidebarRoutes } from "./modules/sidebar/routes";
import { readPluginFile } from "./modules/setup/plugin-file";
import { runnerServerUrl } from "./modules/runners/routes";
import { buildSetupStatus } from "./modules/setup/status";
import { ServerBus } from "./realtime/bus";
import { registerAvatarRoutes } from "./modules/profile/avatar-routes";
import { registerProfileRoutes } from "./modules/profile/routes";
import { dndState, startStatusExpiry } from "./modules/profile/status";
import { attachWireFanout } from "./realtime/events";
import type { WireServer } from "./realtime/types";
import { createServices } from "./wiring";
import type { AppDeps } from "./app";
import { startAttachmentSweeper } from "./periodic";
import { watchGatewayReconnecting } from "./modules/ops/reconnecting";
import type { OpenClawGateways } from "./adapters/types";
import { scopeRegistry } from "./adapters/registry";

/** 종료 때 진행 중인 푸시 발송을 기다리는 상한 — 넘기면 놓고 db 를 닫는다(늦게 온 결과의 구독 정리는 로그만 남고 버려진다) */
export const PUSH_DRAIN_TIMEOUT_MS = 2_000;
/** 운영 사건 보존 정리 주기(운영 보강 스펙 3.1 — 부팅 때 한 번, 그 뒤 하루 한 번) */
export const OPS_SWEEP_INTERVAL_MS = 24 * 3600_000;
/** 서버를 띄운 뒤 밀린 깨우기를 시작하기까지 — 러너와 플러그인이 다시 붙을 틈 */
export const BOARD_WAKE_BOOT_MS = 30_000;
/** 예약 자동화 틱 주기(자동화 스펙 결정 4) — 예약은 분 단위라 회차는 최대 이만큼 늦게 게시된다 */
export const AUTOMATION_TICK_INTERVAL_MS = 60_000;

/** 서버에 하나인 것 — 조직의 묶음이 받아 쓴다 */
export type OrgServer = {
  config: ServerConfig;
  deps: AppDeps;
  logger: Logger;
  db: Db;
  auth: Auth;
  io: WireServer;
  limits: Limits;
  limitClock: () => number;
  documents: DocumentToolDeps;
  registry: AdapterRegistry;
  openclaw: AgentAdapter & OpenClawGateways;
  runnerAdapter: RunnerAdapter | null;
  pushTransports: PushTransports;
  pluginFile: ReturnType<typeof readPluginFile>;
  runnerFile: ReturnType<typeof readRunnerFile>;
  /** 플러그인이 붙을 공개 주소 */
  publicUrl: string;
  /** 러너·웹훅·설치 스크립트가 쓰는 서버의 공개 주소 */
  serverUrl: string;
  serverVersion: string;
  latestRunner: LatestRunnerVersion;
  latestPlugin: LatestPluginRelease;
  avatarsDir: string;
  startedAt: Date;
  previousClean: () => boolean | null;
  disk: () => DiskState;
  oldData: OpsStatusContext["oldData"];
  /** 그 연결(Gateway·러너 토큰)이 어느 조직의 것인가 — 어댑터는 조직들이 함께 쓴다 */
  ownerOfConnection: (connectionId: string) => string;
  /** 부팅이 실패하면 거꾸로 되돌릴 일 */
  undo: { step: string; run: () => unknown }[];
};

export type Org = Awaited<ReturnType<typeof createOrg>>;

/**
 * 조직 하나의 서비스 묶음 — 이벤트 버스, 런 대기열, 라우터, 승인, 위임, 서브세션, 자동화, 운영 사건, 접속 점, 제어 도구가 조직마다 한
 * 벌이다. 안의 코드는 「내 조직」 하나만 안다. 만들기만 하고, 부팅 정리는 `recover`, 예약 틱은 `start` 가 시작한다
 */
export async function createOrg(server: OrgServer, workspaceId: string) {
  const { config, deps, logger, db, auth, io, limits, limitClock, openclaw, runnerAdapter, undo } = server;
  const { pushTransports, pluginFile, runnerFile, publicUrl, serverUrl, serverVersion } = server;
  const { latestRunner, latestPlugin, avatarsDir, startedAt } = server;
  const bus = new ServerBus(db.section);
  const registry = scopeRegistry(server.registry, (id) => server.ownerOfConnection(id) === workspaceId);
  // DB 의 Gateway 를 모두 넣는다(꺼진 것은 enabled: false) — 연결은 아래 connect() 가 시작한다
  const gatewayCount = await db.section(() =>
    bootGateways(db, workspaceId, openclaw, (gatewayId, err) =>
      logger.error({ err, gatewayId }, "gateway config rejected by the adapter"),
    ),
  );
  if (gatewayCount === 0) logger.info("no OpenClaw gateway configured — add one in the connection page");
  // 명령 목록 캐시는 하나 — 작성기 목록(라우트)과 라우터의 스킬 별칭 판정(에이전트 명령 C4)이 같이 쓴다
  const agentCommands = createAgentCommandsService({ registry, runners: runnerAdapter, logger });
  // 줄은 이 서비스들을 받아 뒤에 만들어진다 — 그전에는 보낼 런이 없다
  const holds: { queue?: Pick<UpdateQueue, "held" | "updating"> } = {};
  const services = await createServices({
    held: (connectionId) => holds.queue?.held(connectionId) ?? false,
    updating: (connectionId) => holds.queue?.updating(connectionId) ?? false,
    db,
    bus,
    logger,
    registry,
    workspaceId,
    timeouts: deps.timeouts,
    appOrigin: config.PUBLIC_URL,
    skillAliases: async (agent) => agentCommands.skillAliases(db, agent),
    boardRunners: runnerAdapter,
    ...(deps.backgroundResyncMs === undefined ? {} : { backgroundResyncMs: deps.backgroundResyncMs }),
  });
  const { ops } = services;
  undo.push({ step: "orchestrator", run: () => services.orchestrator.stop() });
  undo.push({ step: "delegations", run: async () => services.delegations.stop() });
  undo.push({ step: "subsessions", run: async () => services.subsessions.stop() });
  undo.push({ step: "background", run: async () => services.background.close() });
  // 운영 사건 보존: 30일 지난 줄을 지금 한 번, 그 뒤 하루 한 번 지운다. 실패는 로그만 남기고 부팅·주기를 막지 않는다
  const sweepFailed = (err: unknown) => logger.error({ err }, "sweep failed");
  const sweepOps = async () => {
    try {
      await services.ops.sweep();
    } catch (err) {
      logger.error({ err }, "ops sweep failed");
    }
  };
  await sweepOps();
  const opsSweepTimer = setInterval(() => db.later(sweepOps, sweepFailed), OPS_SWEEP_INTERVAL_MS);
  opsSweepTimer.unref();
  const closeOps = async () => {
    clearInterval(opsSweepTimer);
    await services.ops.close(); // 모으던 ops.event·로그를 내보낸다 — io 를 닫기 전에
  };
  undo.push({ step: "ops", run: closeOps });
  /** 접속 점 허브가 뒤에 생긴다 — 그 전에 만든 라우트·타이머가 이 자리를 부른다(허브가 채운다) */
  const presenceHooks: { modeChanged(userId: string): Promise<void> } = { modeChanged: async () => {} };
  // 상태(프로필 스펙 3.2) — 수동 모드가 바뀌면(사람이 바꾸거나 만료가 지나면) 접속 점을 다시 계산한다
  const onModeChanged = async (userId: string) => presenceHooks.modeChanged(userId);
  const statusExpiry = startStatusExpiry({
    db,
    bus,
    workspaceId,
    onModeChanged,
    onError: (err) => logger.error({ err }, "status expiry failed"),
    ...(deps.statusExpiryIntervalMs === undefined ? {} : { intervalMs: deps.statusExpiryIntervalMs }),
  });
  undo.push({ step: "status-expiry", run: async () => statusExpiry.close() });
  const routeContext = {
    auth,
    db,
    bus,
    logger,
    workspaceId,
    registry,
    orchestrator: services.orchestrator,
    subsessions: services.subsessions,
    runners: runnerAdapter,
    agentCommands,
    privateChannels: deps.privateChannels ?? PRIVATE_CHANNELS_OPEN,
  };
  // 꺼진(또는 아직 승인되지 않은) Gateway 의 토큰은 401 이되 실패로 세지 않는다. 첨부 HTTP 는 핸드셰이크와 같은 값 — 어댑터에 넘기는
  // gatewayConfig 의 enabled(켜짐 && 승인)를 그대로 본다(승인 전에는 이 서버의 일에 끼지 않는다, 연결 탭 통합 스펙 5.4).
  // 설치 파일(plugin.tgz 등)은 켜짐만 본다 — 승인 전에도 미리 설치해 둘 수 있어야 한다(같은 절)
  const acceptBridgeGateway = async (gatewayId: string) => {
    const row = await getGatewayRow(db, workspaceId, gatewayId);
    return row !== undefined && gatewayConfig(row).enabled;
  };
  const acceptInstallerGateway = async (gatewayId: string) =>
    (await getGatewayRow(db, workspaceId, gatewayId))?.enabled === true;
  // 상태는 기다리지 않고 쥔 값을 싣는다 — 낡았으면 뒤에서 다시 묻고, 값이 바뀌면 열린 「연결」 탭이 다시 받게 한다
  const pluginReleaseNow = () => {
    const held = latestPlugin.peek();
    if (!held.fresh)
      void latestPlugin.get().then((value) => {
        if (value !== held.value)
          db.later(
            async () => emitSetupStatus(),
            (err) => logger.error({ err }, "setup status emit failed"),
          );
      });
    return { value: held.value, failed: held.failed ?? false };
  };
  const remoteUpdates = createRemoteUpdates({ now: deps.remoteUpdateClock ?? Date.now });
  // 러너와 플러그인의 업데이트는 하나씩, 하던 실행이 끝난 뒤에(connections/update-queue.ts)
  const updateQueue: UpdateQueue = createUpdateQueue({
    db,
    workspaceId,
    logger,
    updates: remoteUpdates,
    targets: {
      runner: {
        connected: (id) => runnerAdapter?.runnerInfo(id) != null,
        prepare: (id) => prepareRunnerUpdate(runnerOps, id),
        view: (id) => remoteUpdates.runnerView(id, runnerAdapter?.runnerInfo(id) ?? null),
        deadlineMs: RUNNER_UPDATE_DEADLINE_MS,
      },
      gateway: {
        connected: (id) => pluginOf(id) !== null,
        prepare: (id) =>
          prepareGatewayUpdate({ db, workspaceId, gateways: openclaw, latestPlugin, pluginFile }, id),
        view: (id) => remoteUpdates.gatewayView(id, pluginOf(id), pluginFile?.bundleSha256 ?? null),
        deadlineMs: PLUGIN_UPDATE_DEADLINE_MS,
      },
    },
    runs: {
      sent: (id) => services.orchestrator.sentRunsOn(id),
      resume: () => services.orchestrator.resume(),
    },
    // 플러그인의 진행은 설정 상태에 실린다
    onChanged: async () => emitSetupStatus(),
    ...(deps.remoteUpdateClock === undefined ? {} : { now: deps.remoteUpdateClock }),
  });
  holds.queue = updateQueue;
  const pluginOf = (id: string) =>
    openclaw.gatewaySetupDetails().find((entry) => entry.id === id)?.bridge.plugin ?? null;
  const runnerOps: RunnerOpsContext = {
    db,
    logger,
    workspaceId,
    bus,
    runners: runnerAdapter,
    latest: latestRunner,
    remoteUpdates,
    updateQueue,
    background: services.background,
  };
  const projectPaths = createProjectPaths({
    db,
    runners: runnerAdapter,
    logger,
    onChanged: async () => bus.emit("connections.changed", {}),
  });
  undo.push({ step: "project-paths", run: async () => projectPaths.close() });
  const runnerDetail = () => {
    const detail = registry.forProvider("runner")?.setupDetail();
    return detail?.provider === "runner" ? detail.runners : [];
  };
  const setupStatus = async () =>
    buildSetupStatus({
      gateways: await listGatewayRows(db, workspaceId),
      details: openclaw.gatewaySetupDetails(),
      pluginFile,
      runners: runnerDetail(),
      runnerFile,
      serverVersion,
      publicUrl,
      serverUrl: runnerServerUrl(publicUrl),
      remoteUpdates,
      pluginRelease: pluginReleaseNow(),
    });
  // 어느 어댑터든 setup 이벤트(마이크로태스크 뒤 — 러너 붙음·끊김 포함)·Gateway 저장·승인·토큰 발급·폐기 때 다시 읽은 상태를 보내고
  // (팬아웃이 사람마다 거른다) 연결 목록이 바뀌었다고 알린다(연결 탭 통합 스펙 5.3)
  const emitSetupStatus = async () => {
    try {
      await bus.emit("setup.status", { status: await setupStatus() });
    } catch (err) {
      logger.error({ err }, "setup status emit failed");
    }
    await bus.emit("connections.changed", {});
  };
  /** 어댑터 이벤트가 띄우는 일 — 온 순서대로 구역 하나씩 */
  const later: typeof db.later = (work, failed) => db.later(work, failed);
  const eventFailed = (err: unknown) => logger.error({ err }, "adapter event handling failed");
  const offSetup = registry.onEvent((event) => {
    if (event.kind !== "setup") return;
    later(async () => {
      await emitSetupStatus();
      // 업데이트가 끝나 다시 붙었거나, 줄에 선 연결이 돌아왔다
      updateQueue.onConnectionsChanged();
      for (const { tokenId } of runnerDetail()) db.detached(() => void projectPaths.check(tokenId));
    }, eventFailed);
  });
  undo.push({ step: "setup-events", run: async () => offSetup() });
  undo.push({ step: "update-queue", run: async () => updateQueue.close() });
  const offPromptResync = watchPluginHellos({ db, bus, logger, registry });
  undo.push({ step: "prompt-resync", run: async () => offPromptResync() });
  // 자동화(자동화 스펙): 예약 틱·웹훅·「지금 실행」이 같은 게시(라우터로 멘션 런)와 같은 워크스페이스 시간대를 쓴다
  const automationPost: PostDeps = {
    db,
    bus,
    logger,
    route: (message) => services.router.routeMessage(message),
  };
  const workspaceTimeZone = async () => (await getOpsSettings(db, workspaceId, logger)).timeZone;
  // 운영 상태 요약 — 운영 API 와 제어 도구 ops_status 가 같은 문맥으로 만든다
  const opsStatusContext: OpsStatusContext = {
    db,
    workspaceId,
    adapter: openclaw,
    ops,
    disk: server.disk,
    oldData: server.oldData,
    serverVersion,
    startedAt,
    previousClean: server.previousClean,
  };
  // 제어 도구(제어 MCP 스펙) — REST 와 같은 액션 함수·정책 함수로 처리한다. 런 종료·확인 카드 결정이 되돌아오도록 서비스에 잇는다 —
  // 부팅 정리(recoverOnBoot)가 닫는 런의 카드도 닫히게 그보다 먼저
  const control = createControlService({
    db,
    bus,
    logger: logger.child({ mod: "control" }),
    workspaceId,
    ops,
    limits,
    now: limitClock,
    approvals: services.approvals,
    channels: routeContext,
    agents: routeContext,
    opsStatus: async () => buildOpsStatus(opsStatusContext),
    // 「이 러너 설정 제어」 도구(러너 봇 2부 스펙 T8) — 러너 REST 와 같은 함수·같은 대기열
    runner: runnerOps,
    appOrigin: config.PUBLIC_URL,
    // 서브세션 도구(open_subsessions·close_subsession) — 채널 안 에이전트 런만
    subsessions: services.subsessions,
    documents: server.documents,
    board: services.board.deps,
    ...(deps.controlConfirmTtlMs === undefined ? {} : { confirmTtlMs: deps.controlConfirmTtlMs }),
  });
  services.bindControl(control);
  // 접속 점(프로필 스펙 3.3) — 푸시 거르기의 소켓별 보임이 입력이다. 허브는 아래에서 바로 만든다(서로를 부른다)
  let presenceHub: PresenceHub | undefined;
  const presence = createPresence({
    // 소켓이 부른다 — 기다릴 사람이 없다
    onChange: (userId) =>
      db.later(
        async () => presenceHub?.recomputeUser(userId),
        (err) => logger.error({ err }, "presence recompute failed"),
      ),
  });
  /** 연결이 살아 있는 에이전트 — OpenClaw 는 그 Gateway 의 플러그인이 붙음, 러너는 묶인 토큰의 러너가 붙음 */
  const connectedAgentIds = async (): Promise<ReadonlySet<string>> => {
    const gateways = new Set(
      openclaw
        .gatewaySetupDetails()
        .filter((g) => g.enabled && g.bridge.state === "connected")
        .map((g) => g.id),
    );
    const runnerTokens = new Set(runnerDetail().map((r) => r.tokenId));
    return new Set(
      (
        await db
          .select({
            id: agentsTable.id,
            gatewayId: agentsTable.gatewayId,
            runnerTokenId: agentsTable.runnerTokenId,
            provider: agentsTable.provider,
          })
          .from(agentsTable)
          .where(eq(agentsTable.workspaceId, workspaceId))
      )
        .filter((a) =>
          a.provider === "runner"
            ? a.runnerTokenId !== null && runnerTokens.has(a.runnerTokenId)
            : a.gatewayId !== null && gateways.has(a.gatewayId),
        )
        .map((a) => a.id),
    );
  };
  const hub = createPresenceHub({
    db,
    workspaceId,
    presence,
    connectedAgentIds,
    workingAgentIds: async () => openRunAgentIds(db, workspaceId),
    emit: async (entries) => bus.emit("presence.changed", { entries }),
  });
  presenceHub = hub;
  presenceHooks.modeChanged = async (userId) => hub.recomputeUser(userId);
  // 에이전트 점의 계기 — 런 시작·끝, 에이전트 수정·보관·되살리기, 어댑터 연결(플러그인·러너 붙음·끊김). 사람 목록(비활성화)도
  const presenceOffs = [
    bus.on("run.state", async () => hub.recomputeAgents()),
    bus.on("agents.changed", async () => hub.recomputeAgents()),
    bus.on("people.changed", async () => hub.recomputeAll()),
    ...registry.all().map((adapter) =>
      adapter.onEvent((e) => {
        if (e.kind === "status" || e.kind === "setup") later(async () => hub.recomputeAgents(), eventFailed);
      }),
    ),
  ];
  const closePresence = async () => {
    for (const off of presenceOffs) off();
    hub.close();
  };
  undo.push({ step: "presence", run: closePresence });
  // 채널에서 도는 일 — 부팅 정리(recoverOnBoot)가 닫는 실행도 보게 그보다 먼저 듣는다
  const work = createWorkHub({
    db,
    bus,
    onError: (err) => logger.error({ err }, "channel work recompute failed"),
  });
  undo.push({ step: "work", run: async () => work.close() });
  const fanout = attachWireFanout(io, bus, { logger, db, workspaceId, maxPending: deps.wireMaxPending });
  undo.push({ step: "fanout", run: async () => fanout.close() });
  const watch = watchGatewayReconnecting(openclaw, bus, logger);
  undo.push({ step: "watch", run: async () => watch.close() });
  // 운영 사건(스펙 5.2·5.3·3.1 run_failed) — 위 system.notice 감시와 따로 돈다. 부팅 정리(recoverOnBoot)가 닫는 런도 센다
  const connections = await watchConnections(
    openclaw,
    ops,
    deps.disconnectEventMs ?? DISCONNECT_EVENT_MS,
    later,
  );
  undo.push({ step: "connections", run: async () => connections.close() });
  const gatewayVersion = await watchGatewayVersion(openclaw, { db, workspaceId, ops, logger, later });
  undo.push({ step: "gateway-version", run: async () => gatewayVersion.close() });
  const runFailures = watchRunFailures(bus, ops);
  undo.push({ step: "run-failures", run: async () => runFailures.close() });
  // 푸시(스펙 5.2~5.4): 버스 → 트리거 → 보고 있으면 거르기 → 발송. 발송은 버스 처리기를 막지 않는다
  const pushDispatcher = createPushDispatcher({
    db,
    logger,
    presence,
    dnd: async (userId) => dndState(db, userId, new Date()),
    transports: pushTransports,
    ops,
    onDeliver: async (userId, payload) => bus.emit("me.notify", { userId, notification: payload }),
  });
  // undo 는 역순이다 — 트리거를 뗀 다음, db 를 닫기 전에 진행 중인 발송을 정상 종료와 같은 상한으로 기다린다(구독 정리가 db 를 쓴다)
  undo.push({ step: "push-drain", run: () => pushDispatcher.drain(PUSH_DRAIN_TIMEOUT_MS) });
  const pushTriggers = attachPushTriggers(bus, pushDispatcher, createTriggerLookups(db, workspaceId), logger);
  undo.push({ step: "push-triggers", run: async () => pushTriggers.close() });

  let boardTicks: ReturnType<typeof startAttachmentSweeper> | undefined;
  let scanning: Promise<void> | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let automationTicks: ReturnType<typeof startAttachmentSweeper> | undefined;

  return {
    orgId: workspaceId,
    bus,
    services,
    ops,
    control,
    presence,
    presenceSnapshot: () => hub.snapshot(),
    workSnapshot: async (userId: string) => work.snapshotFor(userId),
    automationPost,
    acceptBridgeGateway,
    acceptInstallerGateway,
    setupStatus,
    emitSetupStatus,
    settleSeats: async (userId: string) => settleSeatsOf(routeContext, userId),

    /** 이 조직의 리소스 라우트 */
    registerRoutes(scope: FastifyInstance): void {
      registerProfileRoutes(scope, { auth, db, bus, workspaceId, onModeChanged });
      registerSidebarRoutes(scope, { auth, db, bus, workspaceId });
      registerSessionLayoutRoutes(scope, { auth, db, bus, workspaceId });
      registerAvatarRoutes(scope, {
        auth,
        db,
        bus,
        workspaceId,
        dir: avatarsDir,
        perMin: limits.avatarUploadPerMin,
        limitNow: limitClock,
        ops,
      });
      registerChannelRoutes(scope, routeContext);
      registerAgentRoutes(scope, routeContext);
      registerAgentCommandRoutes(scope, routeContext);
      registerMessageRoutes(scope, routeContext);
      registerConversationRoutes(scope, routeContext);
      registerDelegationRoutes(scope, { auth, db, workspaceId, delegations: services.delegations });
      registerSubsessionRoutes(scope, { auth, db, workspaceId, subsessions: services.subsessions });
      registerBoardRoutes(scope, {
        ...services.board.deps,
        auth,
        workspaceId,
        reads: services.board.reads,
        treeKeeper: services.board.trees,
        paths: projectPaths,
        connections: {
          registry,
          gatewayDetails: () => server.openclaw.gatewaySetupDetails(),
          runners: server.runnerAdapter,
        },
      });
      registerAgentSettingsRoutes(scope, routeContext);
      registerModelRefreshRoutes(scope, {
        auth,
        db,
        workspaceId,
        runners: server.runnerAdapter,
        limits,
        ops,
        now: limitClock,
      });
      registerInvitedAgentRoutes(scope, routeContext);
      registerDmRoutes(scope, routeContext);
      registerDirectRoutes(scope, routeContext);
      registerRunRoutes(scope, routeContext);
      registerAdapterRoutes(scope, routeContext);
      registerSearchRoutes(scope, { auth, db, workspaceId, limits, ops, now: limitClock });
      registerHomeRoutes(scope, { auth, db, workspaceId });
      registerReadRoutes(scope, { auth, db, workspaceId });
      registerGatewayRoutes(scope, {
        auth,
        db,
        logger,
        workspaceId,
        gateways: openclaw,
        publicUrl,
        changed: emitSetupStatus,
        agentsChanged: async () => bus.emit("agents.changed", {}),
        pluginFile,
        updateQueue,
        latestPlugin,
      });
      registerUpdateRoutes(scope, {
        auth,
        db,
        workspaceId,
        logger,
        updateQueue,
        runners: runnerAdapter,
        status: setupStatus,
        latestRunner,
        remoteUpdates,
        background: services.background,
        sentRuns: (id) => services.orchestrator.sentRunsOn(id),
        changed: async () => bus.emit("connections.changed", {}),
      });
      registerConnectionRoutes(scope, {
        auth,
        db,
        workspaceId,
        connectedRunnerIds: () => new Set(runnerDetail().map((runner) => runner.tokenId)),
      });
      registerRunnerAdminRoutes(scope, {
        auth,
        db,
        logger,
        workspaceId,
        bus,
        runners: runnerAdapter,
        limits,
        ops,
        now: limitClock,
        latest: latestRunner,
        remoteUpdates,
        updateQueue,
        background: services.background,
        paths: projectPaths,
      });
      registerRunnerSettingsRoutes(scope, {
        auth,
        db,
        logger,
        workspaceId,
        runners: runnerAdapter,
        limits,
        ops,
        now: limitClock,
      });
      registerAutomationRoutes(scope, {
        auth,
        db,
        workspaceId,
        post: automationPost,
        // 웹훅 URL 은 웹 오리진(PUBLIC_URL)이 아니라 서버 공개 주소로 — 러너 serverUrl 과 같은 값(계획 판정 PA2)
        publicOrigin: () => serverUrl,
        timeZone: workspaceTimeZone,
      });
      // 운영 API(운영 보강 스펙 6장) — /healthz 에서 뺀 워크스페이스 id·어댑터 상세도 여기서 owner 에게만
      registerOpsRoutes(scope, {
        ...opsStatusContext,
        auth,
        // 붙은 어댑터에 등록된 에이전트의 프로그램 — 러너 어댑터는 늘 붙으므로, 러너 에이전트가 없는 배포는 OpenClaw 만 쓰는 배포와 같다
        programsInUse: async () =>
          programsWithAgents(
            db,
            workspaceId,
            registry.all().map((adapter) => adapter.provider),
          ),
        ops,
      });
    },

    /** 앞 프로세스가 남긴 런·닫기·위임을 정리한다 — 어댑터가 붙기 전에 */
    async recover(): Promise<void> {
      // 부팅 정리가 닫는 런이 줄을 깨우기 전에, 앞의 서버가 보낸 업데이트를 되살린다
      await updateQueue.boot();
      await services.orchestrator.recoverOnBoot();
      // 닫기 예약 중이던 서브세션 — 예약한 런이 이미 끝났으면 닫는다. 위임 복구보다 먼저(닫힘이 위임을 풀 수 있다)
      await services.subsessions.recoverOnBoot();
      // 열린 위임은 부팅 정리가 런을 닫은 뒤에 잰다 — 닫힌 구성원은 실패로 넘어가고 마감 타이머를 다시 건다
      await services.delegations.recoverOnBoot();
      // 밀린 깨우기는 어댑터가 붙은 뒤에(start). 그전에 세운 실행은 받을 곳이 없다
      services.board.wakes.hold();
      // 진행 중이던 항목 — 실행이 사라진 것은 지금부터 2분을 센다. 바로 옮기지 않는다
      await services.board.watch.tick();
    },

    start(): void {
      // 예약 자동화(자동화 스펙 「스케줄러」 절): 부팅 정리와 어댑터 연결 뒤에 첫 틱 — 그보다 먼저 만든 멘션 런은 recoverOnBoot 가
      // 지난 부팅의 것으로 보고 닫는다
      automationTicks = startAttachmentSweeper(
        () =>
          tick({ ...automationPost, ops, workspaceId, timeZone: workspaceTimeZone }, new Date()).catch(
            (err: unknown) => logger.error({ err }, "automation tick failed"),
          ),
        deps.automationTickMs ?? AUTOMATION_TICK_INTERVAL_MS,
      );
      wakeTimer = setTimeout(() => services.board.wakes.resume(), BOARD_WAKE_BOOT_MS);
      wakeTimer.unref();
      boardTicks = startAttachmentSweeper(async () => {
        const { wakes, watch: items } = services.board;
        // 하나가 실패해도 나머지는 돈다 — 맞추기가 막혔다고 멈춤 판정까지 서지 않게
        for (const [step, run] of [
          ["reconcile", async () => wakes.reconcile()],
          ["items", async () => items.tick()],
          ["wakes", async () => wakes.pump()],
        ] as const)
          await run().catch((err: unknown) => logger.error({ err, step }, "board tick failed"));
        void services.board.trees.sweep();
        // 러너의 답을 기다리는 일이라 멈춤 판정의 주기를 붙들지 않게 따로. 앞의 것이 끝나기 전에는 다시 시작하지 않는다
        scanning ??= services.board.scan
          .tick()
          .catch((err: unknown) => logger.error({ err, step: "scan" }, "board tick failed"))
          .finally(() => {
            scanning = undefined;
          });
      }, BOARD_TICK_MS);
    },

    /**
     * 끄기 — 감시와 타이머, 어댑터 구독을 뗀다. 사건을 남기는 감시는 ops 를 닫기 전에 끈다(그 뒤 기록은 창 없이 즉시 나간다 —
     * OpsService.close). 진행 중 런은 그대로 두고 다음 부팅의 recover 가 닫는다
     */
    async stop(step: (name: string, run: () => unknown) => Promise<void>): Promise<void> {
      await step("watch", () => watch.close());
      await step("connections", () => connections.close());
      await step("gateway-version", () => gatewayVersion.close());
      await step("run-failures", () => runFailures.close());
      await step("setup-events", () => offSetup());
      // 업데이트 대기의 미룬 판정 — DB 를 닫기 전에 거둔다
      await step("update-queue", () => updateQueue.close());
      await step("prompt-resync", () => offPromptResync());
      await step("push-triggers", () => pushTriggers.close()); // 새 발송을 받지 않는다 — 이미 나간 것은 drainPush 가 잠깐 기다린다
      // 진행 중인 틱이 게시·사건 기록을 끝낸 뒤 ops·orchestrator 를 닫는다
      await step("automations", () => automationTicks?.close());
      clearTimeout(wakeTimer);
      await step("board", () => boardTicks?.close());
      await step("board-events", () => services.board.close());
      await step("status-expiry", () => statusExpiry.close());
      // io.close() 의 소켓 끊김이 허브를 다시 부르지 않게 먼저 닫는다
      await step("presence", closePresence);
      await step("work", () => work.close());
      await step("ops", closeOps);
      await step("subsessions", () => services.subsessions.stop());
      await step("delegations", () => services.delegations.stop()); // 마감 타이머 — 다음 부팅이 다시 건다
      await step("orchestrator", () => services.orchestrator.stop());
      await step("background", () => services.background.close());
    },
    closeFanout: () => fanout.close(),
    /** 진행 중인 푸시가 구독 정리(404·410)로 db 를 쓸 수 있다 — 짧게만 기다린다(응답 없는 푸시 서비스가 종료를 막지 않게) */
    drainPush: () => pushDispatcher.drain(PUSH_DRAIN_TIMEOUT_MS),
  };
}
