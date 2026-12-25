import { BridgeAuthGuard, createOpenClawAdapter } from "@dodok/openclaw-adapter";
import { createRunnerAdapter, type RunnerAdapter, type RunnerTokenVerifier } from "@dodok/runner-adapter";
import type { AdapterStatus, ApiError, ControlResult, GatewayLinkState } from "@dodok/shared";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import { eq, sql } from "drizzle-orm";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Server } from "socket.io";
import { v7 as uuidv7 } from "uuid";
import { type AdapterRegistry, createAdapterRegistry } from "./adapters/registry";
import { type AgentAdapter, hasGateways } from "./adapters/types";
import { type Auth, createAuth } from "./auth";
import { bootstrapOwner } from "./auth/owner";
import { createIpLimit, registerAuthRoutes } from "./auth/routes";
import { isLocalVapidSubject, type ServerConfig } from "./config";
import { createDb, type Db, type DbOrTx } from "./db/client";
import { agents as agentsTable, workspaces } from "./db/schema.sqlite";
import { type AgentTokenGuard, requireAgentToken } from "./http/agent-token";
import { clientAddressOf, fastifyTrustProxy, parseTrustProxy } from "./http/client-address";
import { HttpError, httpStatusToErrorCode } from "./http/errors";
import { allowedOrigins } from "./http/origins";
import { registerWebStatic } from "./http/web-static";
import { fastifyRequestIdOptions, registerCore } from "@sillplate/http/fastify";
import { createLogger, type Logger, RedactingLogController, requestLogSerializer } from "./logger";
import { registerAdapterRoutes } from "./modules/adapter/routes";
import { createAgentCommandsService } from "./modules/agents/commands";
import { registerAgentCommandRoutes } from "./modules/agents/commands.routes";
import { registerAgentRoutes } from "./modules/agents/routes";
import { registerAttachmentRoutes } from "./modules/attachments/routes";
import { type BlobStore, createBlobStore } from "./modules/attachments/blob-store";
import { createAttachmentSweep } from "./modules/attachments/service";
import { type BlobLocks, createBlobLocks } from "./modules/attachments/store";
import type { PostDeps } from "./modules/automations/post";
import { registerAutomationRoutes } from "./modules/automations/routes";
import { tick } from "./modules/automations/scheduler";
import { registerWebhookRoute } from "./modules/automations/webhook";
import { watchPluginHellos } from "./modules/channels/prompt-sync";
import { registerChannelRoutes } from "./modules/channels/routes";
import { registerAgentSettingsRoutes } from "./modules/conversations/agent-settings.routes";
import { registerInvitedAgentRoutes } from "./modules/conversations/invited-agents.routes";
import { registerConversationRoutes } from "./modules/conversations/routes";
import { registerDelegationRoutes } from "./modules/delegations/routes";
import { registerSubsessionRoutes } from "./modules/subsessions/routes";
import { registerDirectRoutes } from "./modules/directs/routes";
import { registerDmRoutes } from "./modules/dms/routes";
import { registerMcpRoute } from "./modules/control/mcp";
import { type Principal, principalForBridge, principalForRunner } from "./modules/control/principal";
import { type ControlService, createControlService } from "./modules/control/service";
import { getChannel } from "./modules/channels/service";
import { registerConnectionRoutes } from "./modules/connections/routes";
import { registerGatewayRoutes } from "./modules/gateways/routes";
import { bootGateways, gatewayConfig, getGatewayRow, listGatewayRows } from "./modules/gateways/service";
import { registerMemberManageRoutes } from "./modules/members/manage.routes";
import { registerMemberRoutes } from "./modules/members/routes";
import { registerMessageRoutes } from "./modules/messages/routes";
import {
  createDiskMonitor,
  DISCONNECT_EVENT_MS,
  type DiskState,
  watchConnections,
  watchGatewayVersion,
  watchRunFailures,
} from "./modules/ops/health";
import { createRestLimits } from "./modules/ops/http-limits";
import { ipPrefix } from "./modules/ops/ip";
import { LIMITS, type Limits } from "./modules/ops/limits";
import { monotonicNow, TokenBucket } from "./modules/ops/ratelimit";
import { registerOpsRoutes } from "./modules/ops/routes";
import { buildOpsStatus, type OpsStatusContext } from "./modules/ops/status";
import { getOpsSettings } from "./modules/ops/settings";
import { programsWithAgents } from "./modules/ops/summary";
import type { OpsService } from "./modules/ops/service";
import { loadFcmCredentials } from "./modules/push/fcm-credentials";
import { createPresenceHub, openRunAgentIds, type PresenceHub } from "./modules/presence/hub";
import { createPresence } from "./modules/push/presence";
import { registerPushRoutes } from "./modules/push/routes";
import {
  attachPushTriggers,
  createPushDispatcher,
  createTriggerLookups,
  pushCapabilities,
} from "./modules/push/service";
import { fcmTransport } from "./modules/push/transports/fcm";
import { loadApnsCredentials } from "./modules/push/credentials";
import { apnsTransport } from "./modules/push/transports/apns";
import type { PushTransports } from "./modules/push/transports/types";
import { type PushSend, webPushSender, webPushTransport } from "./modules/push/transports/webpush";
import { loadVapidKeys } from "./modules/push/vapid";
import type { BackgroundService } from "./modules/runs/background";
import type { Orchestrator, RunTimeouts } from "./modules/runs/orchestrator";
import {
  registerRunnerAdminRoutes,
  type RunnerOpsContext,
  startRunnerUpdate,
} from "./modules/runners/projects.routes";
import { registerRunnerRoutes, runnerServerUrl } from "./modules/runners/routes";
import { runnerSettingsHooks } from "./modules/runners/settings";
import { registerRunnerSettingsRoutes } from "./modules/runners/settings.routes";
import { createLatestRunnerVersion, type LatestRunnerVersion } from "./modules/runners/latest";
import { createLatestPluginRelease, type LatestPluginRelease } from "./modules/setup/plugin-latest";
import { createRemoteUpdates, createRunnerUpdateQueue } from "./modules/connections/remote-updates";
import { runnerAgentDefinition } from "./modules/runners/definition";
import { readRunnerFile, runnerDirCandidates } from "./modules/runners/runner-file";
import { activeRunnerTokenCount, verifyRunnerTokenDb } from "./modules/runners/tokens";
import { registerRunRoutes } from "./modules/runs/routes";
import { registerReadRoutes } from "./modules/reads/routes";
import { registerTokenRoutes } from "./modules/tokens/routes";
import { registerSearchRoutes } from "./modules/search/routes";
import { registerSessionLayoutRoutes } from "./modules/session-layout/routes";
import { registerSidebarRoutes } from "./modules/sidebar/routes";
import { renderLlmsTxt } from "./modules/setup/llms";
import { renderPluginInstallScript } from "./modules/setup/plugin-install-script";
import { pluginDirCandidates, readPluginFile } from "./modules/setup/plugin-file";
import { registerSetupRoutes } from "./modules/setup/routes";
import { bridgePublicUrl, buildSetupStatus } from "./modules/setup/status";
import { verifyBridgeTokenDb } from "./modules/setup/tokens";
import { ServerBus } from "./realtime/bus";
import { registerAvatarRoutes } from "./modules/profile/avatar-routes";
import { sweepAvatars } from "./modules/profile/avatars";
import { registerProfileRoutes } from "./modules/profile/routes";
import { dndState, startStatusExpiry } from "./modules/profile/status";
import { attachWireFanout } from "./realtime/events";
import { attachWire, disconnectSessions, disconnectUser, sweepExpiredSessions } from "./realtime/socket";
import type { WireServer } from "./realtime/types";
import { serverVersionLabel } from "./version";
import { createServices, type Services, sessionRecoverTargets } from "./wiring";
import { inSection } from "./http/in-section";

/** 스펙 2장 — 종료 전체 상한. 넘기면 warn 을 남기고 close() 를 끝낸다(남은 단계는 뒤에서 이어진다). */
export const APP_CLOSE_TIMEOUT_MS = 10_000;
/** 첨부 정리 주기(스펙 4.7 — 시작 때 한 번, 그 뒤 한 시간마다) */
export const ATTACHMENT_SWEEP_INTERVAL_MS = 3600_000;
/** 종료 때 진행 중인 푸시 발송을 기다리는 상한 — 넘기면 놓고 db 를 닫는다(늦게 온 결과의 구독 정리는 로그만 남고 버려진다) */
export const PUSH_DRAIN_TIMEOUT_MS = 2_000;
/** Gateway 가 이만큼 reconnecting 이면 운영자에게 알린다 — 토큰 불일치처럼 스스로 풀리지 않는 실패(sc-t11 걱정 2) */
export const GATEWAY_RECONNECTING_NOTICE_MS = 60_000;
/** 운영 사건 보존 정리 주기(운영 보강 스펙 3.1 — 부팅 때 한 번, 그 뒤 하루 한 번) */
export const OPS_SWEEP_INTERVAL_MS = 24 * 3600_000;
/** 만료 세션 청소 주기 — 만료 행을 지우고 그 wire 소켓을 끊는다(socket.ts sweepExpiredSessions). 만료 뒤 소켓은 최대 이만큼 산다 */
export const SESSION_SWEEP_INTERVAL_MS = 60_000;
/** 예약 자동화 틱 주기(자동화 스펙 결정 4) — 예약은 분 단위라 회차는 최대 이만큼 늦게 게시된다 */
export const AUTOMATION_TICK_INTERVAL_MS = 60_000;

export type AppDeps = {
  /**
   * 레지스트리에 올릴 어댑터(provider 마다 하나, OpenClaw 는 꼭 있어야 한다). 없으면 설정으로 실제 OpenClaw 어댑터
   * (createOpenClawAdapter — Gateway WS·/bridge) 하나. 테스트는 FakeAdapter 를 준다.
   */
  adapters?: AgentAdapter[] | undefined;
  logger?: Logger;
  /** wire 소켓별 미전송 큐 상한(기본 500) — 테스트가 낮춘다 */
  wireMaxPending?: number;
  /** 런 타임아웃·코얼레싱·동시 런 상한(기본 DEFAULT_RUN_TIMEOUTS) — 테스트가 낮춘다 */
  timeouts?: Partial<RunTimeouts>;
  /** close() 상한(기본 APP_CLOSE_TIMEOUT_MS) — 테스트가 낮춘다 */
  closeTimeoutMs?: number;
  /** 첨부 블롭 sha 잠금(기본은 앱마다 새로 하나) — 업로드 경로와 정리가 같은 객체를 쓰는지 테스트가 들여다본다 */
  blobLocks?: BlobLocks;
  /** 첨부 블롭 저장소(기본은 설정의 모드로 createBlobStore) — 테스트가 메모리 흉내 S3 를 준다. 부팅 때 check() 를 부른다 */
  blobStore?: BlobStore;
  /** 첨부 정리 주기(기본 ATTACHMENT_SWEEP_INTERVAL_MS) — 테스트가 낮춘다 */
  attachmentSweepIntervalMs?: number;
  /** 만료 세션 청소 주기(기본 SESSION_SWEEP_INTERVAL_MS) — 테스트가 낮춘다 */
  sessionSweepIntervalMs?: number;
  /** 상태 만료 확인 주기(기본 STATUS_EXPIRY_INTERVAL_MS) — 테스트가 낮춘다 */
  statusExpiryIntervalMs?: number;
  /** 아바타 디렉터리(기본 DODOK_DATA_DIR/avatars) — 테스트가 앱마다 임시 디렉터리를 준다(부팅 청소가 남의 파일을 지우지 않게) */
  avatarsDir?: string;
  /** 예약 자동화 틱 주기(기본 AUTOMATION_TICK_INTERVAL_MS) — 테스트가 낮추거나 부팅 틱만 보려고 늘린다 */
  automationTickMs?: number;
  /** 웹 푸시 통로 안의 발송기(기본은 VAPID 키로 만든 실제 web-push). 테스트·dev:fake 는 가짜를 준다 — 밖으로 보내지 않게 */
  pushSend?: PushSend;
  /**
   * 푸시 통로 덮기 — 준 통로가 앱이 만들 통로를 이긴다. 능력(`GET /push/capabilities`)은 붙은 통로로 정해지므로 테스트는
   * iOS off·Android on 같은 조합을 여기서 만든다. webpush 를 주지 않으면 pushSend 로 만든 웹 푸시 통로를 쓴다
   */
  pushTransports?: PushTransports;
  /** 품은 플러그인 tgz 를 찾을 디렉터리(기본 pluginDirCandidates) — 테스트가 임시 디렉터리나 []를 준다 */
  pluginDirs?: string[];
  /** npm @dodok/runner latest(원격 업데이트 스펙 U2) — 기본은 레지스트리에 묻는다. 테스트·dev:fake 는 고정 값을 준다 */
  latestRunner?: LatestRunnerVersion;
  /** npm @dodok/openclaw-plugin 중 이 서버와 프로토콜이 맞는 가장 새 판(플러그인 npm 배포 D6) — 테스트·dev:fake 는 고정 값을 준다 */
  latestPlugin?: LatestPluginRelease;
  /** 원격 업데이트 진행의 벽시계 — hello 의 connectedAt(ISO)과 견준다. 기본 Date.now */
  remoteUpdateClock?: () => number;
  /**
   * 앱이 실제 러너 어댑터(`/runner`, createRunnerAdapter)를 만들어 레지스트리에 올린다. 기본은 adapters 를 주지 않았을 때만 —
   * 테스트는 FakeAdapter 곁에 켠다. adapters 에 이미 runner 가 있으면 만들지 않는다
   */
  runnerAdapter?: boolean;
  /** 품은 러너 tgz 를 찾을 디렉터리(기본 runnerDirCandidates) — 테스트가 임시 디렉터리나 []를 준다 */
  runnerDirs?: string[];
  /** 러너 도구 승인 기한(기본 RUNNER_APPROVAL_TTL_MS 10분) — 통합 테스트가 실제 시계로 잴 만큼 줄인다 */
  runnerApprovalTtlMs?: number;
  /** 러너가 다시 붙은 뒤 백그라운드 작업 목록을 기다리는 시간(기본 BACKGROUND_RESYNC_MS) — 시험이 줄인다 */
  backgroundResyncMs?: number;
  /** 제어 도구 확인 카드 기한(기본 CONTROL_CONFIRM_TTL_MS 10분) — 테스트가 실제 시계로 잴 만큼 줄인다 */
  controlConfirmTtlMs?: number;
  /** 레이트리밋 숫자(기본 LIMITS, 얕게 덮는다) — 테스트가 수백 번 되풀이할 상한을 줄인다 */
  limits?: Partial<Limits>;
  /** 레이트리밋·브리지 실패 카운터의 시계(ms, 기본 단조 시계 monotonicNow) — 테스트가 창·버킷을 넘긴다. Better Auth·로컬 로그인 상한(@fastify/rate-limit)은 따르지 않는다 */
  limitClock?: () => number;
  /** DODOK_DATA_DIR 디스크 측정(기본 fs.statfs) — 테스트가 여유를 흉내 낸다 */
  statfs?: Parameters<typeof createDiskMonitor>[0]["statfs"];
  /** 끊김 사건 임계(기본 DISCONNECT_EVENT_MS) — 통합 테스트가 실제 시계로 잴 만큼 줄인다 */
  disconnectEventMs?: number;
  /** 실제 어댑터의 Gateway 재접속 백오프(기본 1초부터 두 배, 상한 30초) — dev:fake 가 끊김 훅 뒤 곧바로 붙게 상한을 줄인다 */
  gatewayBackoff?: { initialMs?: number; maxMs?: number };
};

export type App = {
  fastify: FastifyInstance;
  io: WireServer;
  db: Db;
  bus: ServerBus;
  logger: Logger;
  workspaceId: string;
  auth: Auth;
  /** 부팅 때 보장한 owner 의 id (= Better Auth user.id = users.id) */
  ownerUserId: string;
  /** 붙은 어댑터들 — 런은 에이전트의 provider 로 고른다 */
  registry: AdapterRegistry;
  orchestrator: Orchestrator;
  services: Services;
  /** 제어 도구 입구 — /mcp·러너·플러그인 통로가 부른다 */
  control: ControlService;
  /** 운영 사건 입구(= services.ops) — 프로세스 예외 처리기(main.ts)도 여기로 남긴다 */
  ops: OpsService;
  /** DODOK_DATA_DIR 디스크 여유 — 첫 측정은 createApp 이 끝나기 전에 끝난다. error 면 첨부 업로드가 507 */
  disk(): DiskState;
  /** 10분 주기를 기다리지 않고 지금 다시 재고 그 결과를 돌려준다(dev:fake 디스크 흉내) */
  checkDisk(): Promise<DiskState>;
  /** main 이 종료 표지(startRunState)를 읽은 뒤 직전 종료가 깨끗했는지 넘긴다 — ops/status 가 싣는다. 넘기기 전에는 null */
  setPreviousClean(previousClean: boolean | null): void;
  /** 업로드 경로와 첨부 정리가 함께 지나는 블롭 잠금 — 둘이 같은 객체인지 테스트가 본다 */
  readonly blobLocks: BlobLocks;
  /** 첨부 블롭 저장소(로컬·S3) — 업로드·내려받기·정리가 함께 쓴다(dev:fake 씨앗 첨부도) */
  readonly blobStore: BlobStore;
  /** listen 뒤에만 채워진다. 그 전에는 빈 문자열. */
  readonly url: string;
  /** 한 번만 실행한다 — 다시 부르면 같은 프로미스. 닫힌 어댑터를 다시 쓰지 않는다(sc-t11 재리뷰 이월). */
  close(): Promise<void>;
};

/**
 * 스펙 2장 부팅 순서: db → auth·owner → bus → Fastify → Socket.IO → 어댑터 생성(레지스트리) → 서비스 배선 → 라우트·wire →
 * 부팅 정리(recoverOnBoot) → ready → 어댑터마다 connect(). 도중에 실패하면 만든 것을 역순으로 닫고 그 오류를 다시 던진다.
 */
export async function createApp(config: ServerConfig, deps: AppDeps = {}): Promise<App> {
  const logger = deps.logger ?? createLogger(config.LOG_LEVEL);
  const startedAt = new Date();
  // 부팅 때 한 번 — 운영 상태·셋업 상태·MCP 서버 이름·브리지/러너 hello 가 같은 값을 쓴다
  const serverVersion = serverVersionLabel();
  let previousClean: boolean | null = null;
  const undo: Array<{ step: string; run: () => unknown }> = [];
  /** 접속 점 허브가 뒤에 생긴다 — 그 전에 만든 라우트·타이머가 이 자리를 부른다(허브가 채운다) */
  const presenceHooks: { modeChanged(userId: string): Promise<void> } = { modeChanged: async () => {} };
  try {
    // 첨부 저장소를 먼저 확인한다 — 틀린 S3 설정이면 서버가 뜨지 않는다(업로드만 조용히 실패하지 않게, S3 스펙 S3). 로컬은 디렉터리를 만든다
    const blobStore = deps.blobStore ?? createBlobStore(config);
    await blobStore.check();
    // DODOK_DATA_DIR 은 gitignore 라 새 클론·워크트리에 없다 — better-sqlite3 는 디렉터리를 만들지 않는다(리뷰 sc-t1 지적 2)
    if (config.dbPath !== ":memory:") mkdirSync(dirname(config.dbPath), { recursive: true });
    const db = createDb(config.dbPath, {
      onBackfill: (fixed) => {
        if (fixed > 0) logger.info({ fixed }, "attachment names normalized to NFC");
      },
    });
    undo.push({ step: "db", run: async () => db.$client.close() });
    undo.push({ step: "sections", run: () => db.idle() }); // 되돌리는 사이 시작된 구역이 닫힌 DB 에 쓰지 않게
    const workspaceId = await ensureWorkspace(db, config.DODOK_WORKSPACE_NAME);
    const auth = createAuth(db, config, logger);
    const { userId: ownerUserId } = await bootstrapOwner(db, auth, config, workspaceId);
    // 핸드셰이크와 첨부 HTTP 가 같은 검증을 쓴다 — 토큰 id 와 그 토큰의 Gateway. 꺼진·승인 전 Gateway 의 토큰은 핸드셰이크에서
    // 어댑터가, 첨부 HTTP 에서 acceptBridgeGateway 가 거절한다. DB 오류는 던지고, 부르는 쪽이 거절로 본다
    const verifyBridgeToken = (presented: unknown) => db.section(() => verifyBridgeTokenDb(db, presented));
    const verifyRunnerToken: RunnerTokenVerifier = (presented) =>
      db.section(() => verifyRunnerTokenDb(db, presented));
    const bus = new ServerBus();
    const limits: Limits = { ...LIMITS, ...deps.limits };
    const limitClock = deps.limitClock ?? monotonicNow;
    // 브리지 거절 로그·실패 카운터·wire 레이트리밋 사건의 소켓 주소와 REST request.ip 가 같은 판정을 쓴다(http/client-address.ts)
    const trustProxy = parseTrustProxy(config.TRUST_PROXY);
    // 브리지·러너의 핸드셰이크와 첨부 HTTP 가 같은 실패 카운터를 쓴다(스펙 4.1·러너 스펙 5장) — 한쪽에서 막힌 주소는 다른
    // 쪽에서도 막힌다
    const bridgeGuard = new BridgeAuthGuard(limits.bridgeFail);
    // 사건 서비스는 어댑터 뒤에 만들어진다 — 막힘은 listen 뒤 핸드셰이크에서만 일어나므로 그때는 있다.
    // 사건은 막히게 한 쪽마다 한 줄(key bridge:<path>) — 한 줄로 묶으면 detail 이 마지막 값으로 덮여 웹훅 소음(남의 틀린 토큰)이
    // 진짜 브리지 맞혀 보기를 가린다. detail.path 도 그대로 싣는다(러너 스펙 8장)
    let ops: OpsService;
    const onAuthBlocked = (address: string, path: "bridge" | "runner" | "mcp" | "webhook"): void => {
      void ops.record({
        kind: "bridge_auth_blocked",
        key: `bridge:${path}`,
        severity: "warn",
        detail: { ipPrefix: ipPrefix(address), path },
      });
    };
    const onBridgeBlocked = (address: string) => onAuthBlocked(address, "bridge");

    // 기본 제네릭(FastifyBaseLogger)으로 추론되게 한다 — pino Logger 로 추론되면 FastifyInstance·플러그인 타입과 어긋난다.
    // req 직렬화는 이 로거의 것이 Fastify 기본을 이긴다 — 요청 로그의 원격 주소·URL 속 웹훅 토큰을 가린다(deps.logger 를 받아도
    // 같다). 직렬화기를 거치지 않는 404 줄은 RedactingLogController 가 가린다
    const loggerInstance: FastifyBaseLogger = logger.child(
      {},
      { serializers: { req: requestLogSerializer } },
    );
    // 리버스 프록시 뒤면 request.ip(레이트리밋 키)가 믿는 프록시의 X-Forwarded-For 를 따르게 한다(리뷰 sc-t3 이월 4)
    const fastify = Fastify({
      loggerInstance,
      trustProxy: fastifyTrustProxy(trustProxy),
      logController: new RedactingLogController(),
      ...fastifyRequestIdOptions,
    });
    undo.push({ step: "fastify", run: () => fastify.close() });
    // 종료 ①: close() 가 켠다 — 새 wire 연결을 인증보다 먼저 거부하고(아래 io.use), 끝나는 HTTP 응답마다 쉬는 연결을 닫는다
    let shuttingDown = false;
    // server.close()(io.close() 가 부른다)는 쉬는 keep-alive 연결을 그 순간 한 번만 닫고, 응답이 아직 안 끝난 연결은 건너뛴다.
    // 그 응답(예: 첨부 내려받기 마지막 조각)이 조금 뒤 끝나면 연결은 쉬는 keep-alive 로 남아 keepAliveTimeout(Fastify 기본 72초)까지
    // close 를 붙잡는다 — 종료 중에는 응답이 끝날 때마다 다시 닫는다. setImmediate: 한 틱 뒤 — 같은 finish 의 다른 리스너가 끝난 뒤
    fastify.addHook("onResponse", (_request, _reply, done) => {
      if (shuttingDown) setImmediate(() => fastify.server.closeIdleConnections());
      done();
    });
    await fastify.register(cookie);
    // 라우트가 config.rateLimit 로 켠 곳에만 건다(/api/v1/auth/local)
    await fastify.register(rateLimit, { global: false });
    fastify.setErrorHandler((error, _req, reply) => {
      if (error instanceof HttpError) {
        // INTERNAL HttpError(저장값 계약 위반 등)는 서버 버그다 — 원인(cause)과 함께 남긴다
        if (error.body.code === "INTERNAL")
          logger.error({ err: error, cause: error.cause }, "internal error");
        return reply.status(error.status).send(error.body);
      }
      // Fastify 자체 4xx(잘못된 JSON·미지원 content-type·404·429)는 클라이언트 오류다 — 500 으로 바꾸지 않는다(리뷰 sc-t1 지적 1)
      const { statusCode, message } = error as { statusCode?: unknown; message?: unknown };
      const status = typeof statusCode === "number" ? statusCode : 500;
      if (status >= 400 && status < 500) {
        logger.warn({ err: error, status }, "client error");
        return reply.status(status).send({
          code: httpStatusToErrorCode(status),
          message: typeof message === "string" ? message : "bad request",
        });
      }
      logger.error({ err: error }, "unhandled");
      return reply.status(500).send({ code: "INTERNAL", message: "internal error" });
    });
    fastify.addHook("onRequest", (request, reply, done) => {
      reply.header("X-Request-Id", request.id);
      done();
    });
    // 빌드된 웹·보안 헤더(앱 컨테이너 하나 스펙 3.2). 보안 헤더 훅이 뒤에 붙는 모든 라우트에 걸리게 라우트보다 먼저 둔다
    let llmsTxt = "";
    registerWebStatic(fastify, {
      webDir: config.DODOK_WEB_DIR,
      httpsOrigin: new URL(config.PUBLIC_URL).protocol === "https:",
      logger,
      llmsTxt: () => llmsTxt,
    });

    const io: WireServer = new Server(fastify.server, {
      cors: { origin: allowedOrigins(config), credentials: true },
      // 웹은 socket.io-client 를 번들해 쓴다. 켜 두면 운영 번들에서는 client-dist 가 없어 GET /socket.io/socket.io.js 가
      // 200 머리만 보내고 끊긴다(소스 실행은 파일을 준다) — 쓰는 곳이 없는 표면이라 두 모드 모두 끈다(bundle-smoke 가 400 을 확인)
      serveClient: false,
    });
    undo.push({ step: "io", run: () => io.close() });

    // 정본 훅은 오케스트레이터를 부르는데 오케스트레이터는 어댑터를 받아 뒤에 만들어진다 — 브리지 연결은 listen 뒤라 그때는 있다
    let orchestrator: Orchestrator;
    // 백그라운드 작업 서비스도 같다 — 러너가 붙어 run.followup·tasks.update 를 보낼 때는 있다
    let background: BackgroundService;
    // 제어 도구 호출도 같다 — 제어 서비스는 라우트 문맥을 받아 어댑터 뒤에 만들어진다. 주체는 그 연결의 열린 런에서 찾고(스펙 「그 런을
    // 시킨 사람」 절), 없으면 끝난 런의 이름이라 실행하지 않는다
    let control: ControlService;
    const controlCall = async (
      principal: Principal | undefined,
      call: { tool: string; args: unknown },
    ): Promise<ControlResult> =>
      principal
        ? control.call(principal, call.tool, call.args)
        : { ok: false, error: { code: "NOT_FOUND", message: "no open run for this call" } };
    const clientAddress = clientAddressOf(trustProxy);
    const adapters: AgentAdapter[] = deps.adapters
      ? [...deps.adapters]
      : [
          // Gateway 연결은 아래 bootGateways 가 DB 에서 넣는다 — 0개여도 뜬다(멀티 Gateway 스펙 「.env」 절)
          createOpenClawAdapter({
            dataDir: config.DODOK_DATA_DIR,
            bridge: {
              io,
              verifyToken: verifyBridgeToken,
              clientAddress,
              logAddress: ipPrefix,
              serverVersion,
              authGuard: bridgeGuard,
              onBlocked: onBridgeBlocked,
              now: limitClock,
            },
            logger: logger.child({ mod: "adapter" }),
            onCanonical: (message, connectionId) =>
              orchestrator.onCanonical(message, "openclaw", connectionId),
            onControlCall: async (connectionId, call, peer) =>
              controlCall(
                await db.section(() =>
                  principalForBridge(db, connectionId, call.sessionKey, call.runId, peer.outOfScope),
                ),
                call,
              ),
            sessionKeysToRecover: (connectionId) =>
              db.section(async () => (await sessionRecoverTargets(db)).get(connectionId) ?? []),
            ...(config.DODOK_OPENCLAW_FRAME_DUMP_PATH === undefined
              ? {}
              : { frameDumpPath: config.DODOK_OPENCLAW_FRAME_DUMP_PATH }),
            ...(deps.gatewayBackoff === undefined ? {} : { backoff: deps.gatewayBackoff }),
          }),
        ];
    // 러너(러너 스펙 2장) — 사람 머신의 러너가 /runner 로 붙어 온다. 최종 답·post 는 OpenClaw 정본과 같은 자리로 저장한다
    // 러너 첨부 GET 의 읽기 범위를 이 어댑터에 묻는다(판정 R5) — 어댑터가 없으면(테스트의 가짜 runner) 열린 런도 없다
    let runnerAdapter: RunnerAdapter | undefined;
    // 어댑터의 상태는 기다리지 않고 답한다 — 러너 토큰의 수는 여기 들고 있다가 발급·폐기 때 다시 센다
    let runnerTokenCount = await activeRunnerTokenCount(db, workspaceId);
    if (
      (deps.runnerAdapter ?? deps.adapters === undefined) &&
      !adapters.some((a) => a.provider === "runner")
    ) {
      runnerAdapter = createRunnerAdapter({
        io,
        verifyToken: verifyRunnerToken,
        clientAddress: (socket) => clientAddress(socket.handshake),
        logAddress: ipPrefix,
        authGuard: bridgeGuard,
        onBlocked: (address) => onAuthBlocked(address, "runner"),
        now: limitClock,
        serverVersion,
        logger: logger.child({ mod: "runner-adapter" }),
        channelName: (channelId) =>
          db.section(async () => (await getChannel(db, channelId, workspaceId))?.name),
        onOutbound: async (message, connectionId) => {
          const { messageId } = await orchestrator.onCanonical(message, "runner", connectionId);
          if (messageId === undefined) throw new Error("canonical store returned no message id");
          return { messageId };
        },
        tokenCount: () => runnerTokenCount,
        onControlCall: async (connectionId, call, peer) =>
          controlCall(
            await db.section(() => principalForRunner(db, connectionId, call.runId, peer.outOfScope)),
            call,
          ),
        // 백그라운드 작업(백그라운드 작업 스펙 5.5) — 둘 다 있어야 어댑터가 hello 결과에 backgroundTasks 를 알린다
        onFollowup: (connectionId, req) => background.onFollowup(connectionId, req),
        onTasks: (connectionId, update) => background.onTasks(connectionId, update),
        // 있으면 어댑터가 hello 결과에 subagentEvents 를 알린다(서브에이전트 보기 스펙 S13)
        onSubagentEvents: (connectionId, p) => background.onSubagentEvents(connectionId, p),
        agentDefinition: (agentId, tokenId, conversationId) =>
          db.section(async () => runnerAgentDefinition(db, workspaceId, agentId, tokenId, conversationId)),
        // 러너 소켓마다 버킷(러너 스펙 밖 — 이월 「러너 프레임 속도 제한」). 사건은 어댑터가 주소별 1분에 한 번만 부른다
        frameLimit: {
          buckets: () => ({
            events: new TokenBucket({ ...limits.runner.events, now: limitClock }),
            control: new TokenBucket({ ...limits.runner.control, now: limitClock }),
          }),
          onLimited: (address, frame, dropped) =>
            void ops.record({
              kind: "ratelimit",
              key: `runner:${frame}`,
              severity: "info",
              detail: { ipPrefix: ipPrefix(address), dropped },
            }),
        },
        ...(deps.runnerApprovalTtlMs === undefined ? {} : { approvalTtlMs: deps.runnerApprovalTtlMs }),
        // 앱의 러너 설정(러너 설정 앱 스펙 「전달」) — hello 결과에 최신을 싣고, 보고로 천장 루트·첫 값을 맞춘다
        ...runnerSettingsHooks({
          db,
          logger,
          push: (tokenId, apply) => runnerAdapter?.pushSettings(tokenId, apply) ?? Promise.resolve(null),
        }),
      });
      adapters.push(runnerAdapter);
    }
    const closeAdapters = () => Promise.all(adapters.map((adapter) => adapter.close()));
    undo.push({ step: "adapter", run: closeAdapters });
    const registry = createAdapterRegistry(adapters);
    // 설정 마법사·운영 화면의 Gateway·브리지 줄, Gateway 감시는 OpenClaw 어댑터의 것이다
    const openclaw = registry.forProvider("openclaw");
    if (!openclaw) throw new Error("an OpenClaw adapter is required");
    if (!hasGateways(openclaw)) throw new Error("the OpenClaw adapter does not manage gateways");
    // DB 의 Gateway 를 모두 넣는다(꺼진 것은 enabled: false) — 연결은 아래 connect() 가 시작한다
    const gatewayCount = await bootGateways(db, workspaceId, openclaw, (gatewayId, err) =>
      logger.error({ err, gatewayId }, "gateway config rejected by the adapter"),
    );
    if (gatewayCount === 0) logger.info("no OpenClaw gateway configured — add one in the connection page");
    // 명령 목록 캐시는 하나 — 작성기 목록(라우트)과 라우터의 스킬 별칭 판정(에이전트 명령 C4)이 같이 쓴다
    const agentCommands = createAgentCommandsService({ registry, runners: runnerAdapter ?? null, logger });
    const services = await createServices({
      db,
      bus,
      logger,
      registry,
      workspaceId,
      timeouts: deps.timeouts,
      appOrigin: config.PUBLIC_URL,
      skillAliases: async (agent) => agentCommands.skillAliases(db, agent),
      ...(deps.backgroundResyncMs === undefined ? {} : { backgroundResyncMs: deps.backgroundResyncMs }),
    });
    orchestrator = services.orchestrator;
    background = services.background;
    ops = services.ops;
    // requireSession·업로드가 request.server.restLimits 로 찾는다(http-limits.ts)
    fastify.decorate("restLimits", createRestLimits({ limits, ops, now: limitClock }));
    undo.push({ step: "orchestrator", run: () => services.orchestrator.stop() });
    undo.push({ step: "delegations", run: async () => services.delegations.stop() });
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
    // 만료 세션: 지금 한 번, 그 뒤 주기마다. 실패는 로그만 남기고 부팅·주기를 막지 않는다
    const sweepSessions = async () => {
      try {
        const ids = await sweepExpiredSessions(io, db);
        if (ids.length > 0) logger.info({ count: ids.length }, "expired sessions swept");
      } catch (err) {
        logger.error({ err }, "session sweep failed");
      }
    };
    await sweepSessions();
    const sessionSweepTimer = setInterval(
      () => db.later(sweepSessions, sweepFailed),
      deps.sessionSweepIntervalMs ?? SESSION_SWEEP_INTERVAL_MS,
    );
    sessionSweepTimer.unref();
    const closeSessionSweep = async () => clearInterval(sessionSweepTimer);
    undo.push({ step: "session-sweep", run: closeSessionSweep });
    // 디스크 여유(운영 보강 스펙 5.4): 지금 한 번, 그 뒤 10분마다. 사건을 남기므로 ops 뒤에 만들고 ops 보다 먼저 닫는다
    const disk = createDiskMonitor({
      dataDir: config.DODOK_DATA_DIR,
      ops,
      logger,
      ...(deps.statfs === undefined ? {} : { statfs: deps.statfs }),
    });
    undo.push({ step: "disk", run: async () => disk.close() });
    await disk.ready;

    const secureCookie = new URL(config.PUBLIC_URL).protocol === "https:";
    // 로그인·me/password(비밀번호 추측)와 초대 조회·수락·재설정(폭주)은 버킷이 따로다 — 한쪽이 차도 다른 쪽은 된다
    const loginLimit = createIpLimit(fastify, { perMin: limits.localLoginPerMin, ops });
    const invitePublicLimit = createIpLimit(fastify, { perMin: limits.invitePublicPerMin, ops });
    registerAuthRoutes(fastify, {
      auth,
      db,
      logger,
      workspaceId,
      secureCookie,
      betterAuthPerMin: limits.betterAuthPerMin,
      loginLimit,
      ops,
      disconnectSessions: (sessionIds) => disconnectSessions(io, sessionIds),
    });
    registerMemberRoutes(fastify, {
      auth,
      db,
      bus,
      logger,
      workspaceId,
      appOrigin: config.PUBLIC_URL,
      secureCookie,
      limits,
      loginLimit,
      invitePublicLimit,
      ops,
      limitNow: limitClock,
      disconnectUser: (userId) => disconnectUser(io, workspaceId, userId),
      disconnectSessions: (sessionIds) => disconnectSessions(io, sessionIds),
    });
    // 상태(프로필 스펙 3.2) — 수동 모드가 바뀌면(사람이 바꾸거나 만료가 지나면) 접속 점을 다시 계산한다
    const onModeChanged = async (userId: string) => presenceHooks.modeChanged(userId);
    registerProfileRoutes(fastify, { auth, db, bus, workspaceId, onModeChanged });
    registerSidebarRoutes(fastify, { auth, db, bus, workspaceId });
    registerSessionLayoutRoutes(fastify, { auth, db, bus, workspaceId });
    // 아바타(프로필 스펙 3.6) — 첨부 디렉터리와 따로. 부팅 때 한 번 어느 행도 안 가리키는 파일을 치운다(첨부 청소와 따로)
    const avatarsDir = deps.avatarsDir ?? join(config.DODOK_DATA_DIR, "avatars");
    const sweptAvatars = await sweepAvatars(db, avatarsDir);
    if (sweptAvatars > 0) logger.info({ removed: sweptAvatars }, "avatars swept");
    registerAvatarRoutes(fastify, {
      auth,
      db,
      bus,
      workspaceId,
      dir: avatarsDir,
      perMin: limits.avatarUploadPerMin,
      limitNow: limitClock,
      ops,
    });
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
      runners: runnerAdapter ?? null,
      agentCommands,
    };
    registerChannelRoutes(fastify, routeContext);
    registerAgentRoutes(fastify, routeContext);
    registerAgentCommandRoutes(fastify, routeContext);
    registerMessageRoutes(fastify, routeContext);
    registerConversationRoutes(fastify, routeContext);
    registerDelegationRoutes(fastify, { auth, db, workspaceId, delegations: services.delegations });
    registerSubsessionRoutes(fastify, { auth, db, workspaceId, subsessions: services.subsessions });
    registerAgentSettingsRoutes(fastify, routeContext);
    registerInvitedAgentRoutes(fastify, routeContext);
    registerDmRoutes(fastify, routeContext);
    registerDirectRoutes(fastify, routeContext);
    registerMemberManageRoutes(fastify, {
      auth,
      db,
      bus,
      workspaceId,
      ops,
      logger,
      disconnectUser: (userId) => disconnectUser(io, workspaceId, userId),
    });
    registerRunRoutes(fastify, routeContext);
    registerAdapterRoutes(fastify, routeContext);
    registerSearchRoutes(fastify, { auth, db, workspaceId, limits, ops, now: limitClock });
    registerReadRoutes(fastify, { auth, db, workspaceId });
    registerTokenRoutes(fastify, { auth, db, workspaceId });
    // 첨부: 업로드의 「블롭 쓰기 + 행 넣기」와 정리의 「행 없음 확인 + 블롭 지우기」는 같은 잠금 객체를 지나야 한다 —
    // 이 한 변수로만 넘긴다(App.blobLocks 로도 내보내 테스트가 잠근다)
    const blobLocks = deps.blobLocks ?? createBlobLocks();
    // 꺼진(또는 아직 승인되지 않은) Gateway 의 토큰은 401 이되 실패로 세지 않는다. 첨부 HTTP 는 핸드셰이크와 같은 값 — 어댑터에 넘기는
    // gatewayConfig 의 enabled(켜짐 && 승인)를 그대로 본다(승인 전에는 이 서버의 일에 끼지 않는다, 연결 탭 통합 스펙 5.4).
    // 설치 파일(plugin.tgz 등)은 켜짐만 본다 — 승인 전에도 미리 설치해 둘 수 있어야 한다(같은 절)
    const acceptBridgeGateway = async (gatewayId: string) => {
      const row = await getGatewayRow(db, workspaceId, gatewayId);
      return row !== undefined && gatewayConfig(row).enabled;
    };
    const acceptInstallerGateway = async (gatewayId: string) =>
      (await getGatewayRow(db, workspaceId, gatewayId))?.enabled === true;
    const agentTokenGuard: AgentTokenGuard = {
      guard: bridgeGuard,
      now: limitClock,
      onBlocked: onAuthBlocked,
    };
    registerAttachmentRoutes(fastify, {
      auth,
      db,
      workspaceId,
      store: blobStore,
      verifyBridgeToken,
      acceptBridgeGateway,
      runner: {
        verifyToken: verifyRunnerToken,
        mayRead: (tokenId, attachmentId) => runnerAdapter?.mayReadAttachment(tokenId, attachmentId) ?? false,
      },
      bridgeGuard: agentTokenGuard,
      locks: blobLocks,
      diskFull: () => disk.current().level === "error",
    });
    // 푸시: 키는 환경변수 둘 또는 DODOK_DATA_DIR/vapid.json(스펙 5.1). 망가진 키 파일은 부팅을 막는다(덮어쓰면 모든 구독이 무효)
    const vapid = loadVapidKeys({
      dataDir: config.DODOK_DATA_DIR,
      publicKey: config.vapid.publicKey,
      privateKey: config.vapid.privateKey,
    });
    if (isLocalVapidSubject(config.vapid.subject))
      logger.warn(
        { vapidSubject: config.vapid.subject },
        "VAPID subject is a local placeholder — Apple Push rejects it (403 BadJwtToken)",
      );
    // 통로(네이티브 푸시 스펙 「통로」 장) — 웹 푸시는 VAPID 키가 늘 있으니 늘 켜진다. 네이티브 통로는 자격 증명이 있을 때만
    let apns: ReturnType<typeof apnsTransport> | undefined;
    if (deps.pushTransports?.apns === undefined) {
      const credentials = loadApnsCredentials({
        dataDir: config.DODOK_DATA_DIR,
        ...(config.DODOK_APNS_KEY_PATH === undefined ? {} : { keyPath: config.DODOK_APNS_KEY_PATH }),
        ...(config.DODOK_APNS_KEY_ID === undefined ? {} : { keyId: config.DODOK_APNS_KEY_ID }),
        ...(config.DODOK_APNS_TEAM_ID === undefined ? {} : { teamId: config.DODOK_APNS_TEAM_ID }),
      });
      if ("off" in credentials) logger.info(`push transport apns: off(${credentials.off})`);
      else {
        apns = apnsTransport({
          credentials,
          logger,
          ...(config.DODOK_APNS_HOST === undefined ? {} : { host: config.DODOK_APNS_HOST }),
          ...(config.DODOK_APNS_CA_PATH === undefined ? {} : { ca: readFileSync(config.DODOK_APNS_CA_PATH) }),
        });
        logger.info("push transport apns: on");
        const opened = apns;
        undo.push({ step: "apns", run: () => opened.close() });
      }
    }
    let fcm = deps.pushTransports?.fcm;
    if (fcm === undefined) {
      const credentials = loadFcmCredentials({
        dataDir: config.DODOK_DATA_DIR,
        path: config.DODOK_FCM_SERVICE_ACCOUNT_PATH,
      });
      if ("off" in credentials) logger.info(`push transport fcm: off(${credentials.off})`);
      else {
        logger.info("push transport fcm: on");
        fcm = fcmTransport({
          credentials,
          host: config.DODOK_FCM_HOST,
          tokenUri: config.DODOK_FCM_TOKEN_URI,
          logger,
        });
      }
    }
    const pushTransports: PushTransports = {
      ...(apns === undefined ? {} : { apns }),
      ...deps.pushTransports,
      ...(fcm === undefined ? {} : { fcm }),
      webpush:
        deps.pushTransports?.webpush ??
        webPushTransport(
          deps.pushSend ??
            webPushSender({
              subject: config.vapid.subject,
              publicKey: vapid.publicKey,
              privateKey: vapid.privateKey,
            }),
          logger,
        ),
    };
    const capabilities = pushCapabilities(pushTransports);
    registerPushRoutes(fastify, {
      auth,
      db,
      workspaceId,
      publicKey: vapid.publicKey,
      capabilities: () => capabilities,
    });
    const sweepOnce = createAttachmentSweep({ db, store: blobStore, locks: blobLocks });
    const sweeper = startAttachmentSweeper(
      () =>
        sweepOnce().then(
          (r) => (r.rows > 0 || r.blobs > 0 ? logger.info(r, "attachments swept") : undefined),
          (err: unknown) => logger.error({ err }, "attachments sweep failed"),
        ),
      deps.attachmentSweepIntervalMs ?? ATTACHMENT_SWEEP_INTERVAL_MS,
    );
    undo.push({ step: "attachments-sweep", run: () => sweeper.close() });
    // 설정 마법사(스펙 3장): 상태는 읽을 때마다 조립한다 — 어댑터 상세·활성 토큰이 바뀌면 다음 읽기에 따른다
    const pluginFile = readPluginFile(deps.pluginDirs ?? pluginDirCandidates(config));
    if (!pluginFile)
      logger.info("plugin file not found — build it with pnpm -F @dodok/openclaw-plugin run pack:plugin");
    const runnerFile = readRunnerFile(deps.runnerDirs ?? runnerDirCandidates(config));
    if (!runnerFile)
      logger.info("runner file not found — build it with pnpm -F @dodok/runner run pack:runner");
    const publicUrl = bridgePublicUrl(config);
    // 원격 업데이트(원격 업데이트 스펙 U2·U9) — npm latest 캐시와 연결마다의 진행(메모리)
    const latestRunner = deps.latestRunner ?? createLatestRunnerVersion({});
    // 부팅 때 한 번 미리 — 첫 러너 목록부터 「최신」이 있게(리뷰 L2). 실패는 null 로 쥔다
    void latestRunner.get();
    const latestPlugin = deps.latestPlugin ?? createLatestPluginRelease({});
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
    // 「업데이트 대기」(러너 봇 2부 스펙 T16) — 런이 끝나거나 러너가 다시 붙을 때 판정해 웹 「업데이트」와 같은 요청을 보낸다
    const updateQueue = createRunnerUpdateQueue({
      db,
      workspaceId,
      logger,
      connected: (tokenId) => runnerAdapter?.runnerInfo(tokenId) != null,
      start: (tokenId, userId) => startRunnerUpdate(runnerOps, tokenId, userId),
      onChanged: async () => bus.emit("connections.changed", {}),
    });
    const runnerOps: RunnerOpsContext = {
      db,
      logger,
      workspaceId,
      bus,
      runners: runnerAdapter ?? null,
      latest: latestRunner,
      remoteUpdates,
      updateQueue,
      background: services.background,
    };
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
        // 러너가 붙거나 끊겼다 — 대기가 있는 러너를 판정한다(끊긴 사이 런이 끝났으면 다시 붙을 때 나간다)
        await updateQueue.onRunnersChanged();
      }, eventFailed);
    });
    undo.push({ step: "setup-events", run: async () => offSetup() });
    undo.push({ step: "update-queue", run: async () => updateQueue.close() });
    const offPromptResync = watchPluginHellos({ db, bus, logger, registry });
    undo.push({ step: "prompt-resync", run: async () => offPromptResync() });
    const serverUrl = runnerServerUrl(publicUrl);
    // 파일은 부팅 때 한 번 잰다 — 본문도 그때 한 번(다시 빌드된 파일은 재시작해야 내려 주는 것과 같다)
    llmsTxt = renderLlmsTxt({
      origin: serverUrl,
      webOrigin: config.PUBLIC_URL,
      bridgeUrl: publicUrl,
      plugin: pluginFile,
    });
    registerSetupRoutes(fastify, {
      auth,
      db,
      workspaceId,
      pluginFile,
      status: setupStatus,
      bridgeToken: requireAgentToken({
        verify: verifyBridgeToken,
        guard: agentTokenGuard,
        path: "bridge",
        route: "installer",
        accept: (result) =>
          db.section(() => acceptInstallerGateway((result as { gatewayId: string }).gatewayId)),
      }),
      llmsTxt,
      llmsLimit: createIpLimit(fastify, { perMin: limits.llmsTxtPerMin, ops }),
      // npm 판(플러그인 npm 배포 D2·D6)은 서버가 고른 것 — 처음 묻는 요청은 레지스트리 답(상한 5초)을 기다린다
      pluginInstallScript: async () => {
        const npm = await latestPlugin.get();
        return pluginFile || npm
          ? renderPluginInstallScript({ origin: serverUrl, bridgeUrl: publicUrl, plugin: pluginFile, npm })
          : null;
      },
    });
    registerGatewayRoutes(fastify, {
      auth,
      db,
      logger,
      workspaceId,
      gateways: openclaw,
      publicUrl,
      changed: emitSetupStatus,
      agentsChanged: async () => bus.emit("agents.changed", {}),
      pluginFile,
      remoteUpdates,
      latestPlugin,
    });
    registerRunnerRoutes(fastify, {
      auth,
      db,
      logger,
      workspaceId,
      registry,
      runnerFile,
      serverUrl,
      runnerToken: requireAgentToken({
        verify: verifyRunnerToken,
        guard: agentTokenGuard,
        path: "runner",
        route: "installer",
      }),
      runnerTokenSelf: (verified) =>
        requireAgentToken({
          // 자기 확인은 러너가 붙은 것이 아니다 — lastUsedAt 을 건드리지 않는다
          verify: (presented) =>
            db.section(() => verifyRunnerTokenDb(db, presented, new Date(), { touch: false })),
          guard: agentTokenGuard,
          path: "runner",
          route: "self",
          verified,
        }),
      changed: async () => {
        runnerTokenCount = await activeRunnerTokenCount(db, workspaceId);
        await emitSetupStatus();
      },
    });
    registerConnectionRoutes(fastify, {
      auth,
      db,
      workspaceId,
      connectedRunnerIds: () => new Set(runnerDetail().map((runner) => runner.tokenId)),
    });
    registerRunnerAdminRoutes(fastify, {
      auth,
      db,
      logger,
      workspaceId,
      bus,
      runners: runnerAdapter ?? null,
      limits,
      ops,
      now: limitClock,
      latest: latestRunner,
      remoteUpdates,
      updateQueue,
      background: services.background,
    });
    registerRunnerSettingsRoutes(fastify, {
      auth,
      db,
      logger,
      workspaceId,
      runners: runnerAdapter ?? null,
      limits,
      ops,
      now: limitClock,
    });
    // 자동화(자동화 스펙): 예약 틱·웹훅·「지금 실행」이 같은 게시(라우터로 멘션 런)와 같은 워크스페이스 시간대를 쓴다
    const automationPost: PostDeps = {
      db,
      bus,
      logger,
      route: (message) => services.router.routeMessage(message),
    };
    const workspaceTimeZone = async () => (await getOpsSettings(db, workspaceId, logger)).timeZone;
    registerAutomationRoutes(fastify, {
      auth,
      db,
      workspaceId,
      post: automationPost,
      // 웹훅 URL 은 웹 오리진(PUBLIC_URL)이 아니라 서버 공개 주소로 — 러너 serverUrl 과 같은 값(계획 판정 PA2)
      publicOrigin: () => serverUrl,
      timeZone: workspaceTimeZone,
    });
    // 웹훅 토큰을 맞혀 보는 것은 같은 숫자(bridgeFail)의 웹훅 전용 실패 카운터가 막는다 — 나누는 까닭은 WebhookRouteContext.guard
    registerWebhookRoute(fastify, {
      db,
      post: automationPost,
      guard: new BridgeAuthGuard(limits.bridgeFail),
      onBlocked: (address) => onAuthBlocked(address, "webhook"),
      limits,
      ops,
      now: limitClock,
    });
    // 운영 상태 요약 — 운영 API 와 제어 도구 ops_status 가 같은 문맥으로 만든다
    const opsStatusContext: OpsStatusContext = {
      db,
      workspaceId,
      adapter: openclaw,
      ops,
      disk: () => disk.current(),
      serverVersion,
      startedAt,
      previousClean: () => previousClean,
    };
    // 운영 API(운영 보강 스펙 6장) — /healthz 에서 뺀 워크스페이스 id·어댑터 상세도 여기서 owner 에게만
    registerOpsRoutes(fastify, {
      ...opsStatusContext,
      auth,
      // 붙은 어댑터에 등록된 에이전트의 프로그램 — 러너 어댑터는 늘 붙으므로, 러너 에이전트가 없는 배포는 OpenClaw 만 쓰는 배포와 같다
      programsInUse: async () =>
        programsWithAgents(
          db,
          workspaceId,
          adapters.map((adapter) => adapter.provider),
        ),
      ops,
    });
    // 제어 도구(제어 MCP 스펙) — REST 와 같은 액션 함수·정책 함수로 처리한다. 런 종료·확인 카드 결정이 되돌아오도록 서비스에 잇는다 —
    // 부팅 정리(recoverOnBoot)가 닫는 런의 카드도 닫히게 그보다 먼저
    control = createControlService({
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
      ...(deps.controlConfirmTtlMs === undefined ? {} : { confirmTtlMs: deps.controlConfirmTtlMs }),
    });
    services.bindControl(control);
    // 바깥 MCP 클라이언트(스펙 「바깥 — /mcp」 절) — 개인 토큰 실패는 같은 숫자(bridgeFail)의 /mcp 전용 카운터가 센다. 브리지·러너
    // 카운터와 나누는 까닭: 사람 머신의 MCP 클라이언트에 남은 폐기된 토큰이나, 같은 출구 주소(NAT) 뒤 한 사람의 잘못된 설정이 그
    // 주소의 러너·플러그인 핸드셰이크와 런 도중 첨부 HTTP 를 막으면 안 된다. 토큰은 256비트라 맞혀 보기 방어는 나눠도 같다
    registerMcpRoute(fastify, {
      db,
      workspaceId,
      control,
      guard: { guard: new BridgeAuthGuard(limits.bridgeFail), now: limitClock, onBlocked: onAuthBlocked },
      serverVersion,
    });
    // 새 오류 형식(problem+json)과 예약 경로 검사는 이 안에만 걸린다. 바깥에 걸면 없는 주소에 온 깨진 본문까지 새 형식으로 나가,
    // 이미 나간 러너·플러그인·데스크톱 앱이 읽는 { code, message } 가 바뀐다
    await fastify.register(async (core) => {
      await registerCore(core, {
        publicConfig: () => config.publicValues,
        readiness: [
          {
            name: "database",
            check: async () => {
              if (shuttingDown) throw new Error("shutting down");
              if (!(await db.section(() => pingDb(db, logger)))) throw new Error("database unavailable");
            },
          },
        ],
        notFoundHandler: false,
      });
    });
    // 인증 없이 열려 있다 — 워크스페이스 id·어댑터 상세는 내놓지 않는다(운영 보강 스펙 8장, 상세는 owner 전용 ops/status)
    fastify.get(
      "/healthz",
      inSection(db, async (_request, reply) => {
        const dbOk = await pingDb(db, logger);
        return reply.status(dbOk ? 200 : 503).send({ ok: dbOk, db: dbOk ? "ok" : "error" });
      }),
    );

    // 종료 ①: close() 가 켜면 새 wire 연결을 인증보다 먼저 거부한다. 기존 연결·/bridge 는 어댑터가 닫힐 때까지 둔다
    io.use((_socket, next) => (shuttingDown ? next(shuttingDownError()) : next()));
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
            .all()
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
      ...adapters.map((adapter) =>
        adapter.onEvent((e) => {
          if (e.kind === "status" || e.kind === "setup")
            later(async () => hub.recomputeAgents(), eventFailed);
        }),
      ),
    ];
    const closePresence = async () => {
      for (const off of presenceOffs) off();
      hub.close();
    };
    undo.push({ step: "presence", run: closePresence });
    attachWire(io, {
      auth,
      db,
      bus,
      logger,
      workspaceId,
      route: (message) => services.router.routeMessage(message),
      runs: services.runs,
      runners: runnerAdapter ?? null,
      registry,
      appOrigin: config.PUBLIC_URL,
      presence,
      presenceSnapshot: async () => hub.snapshot(),
      limits,
      now: limitClock,
      ops,
      clientAddress,
    });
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
    const pushTriggers = attachPushTriggers(
      bus,
      pushDispatcher,
      createTriggerLookups(db, workspaceId),
      logger,
    );
    undo.push({ step: "push-triggers", run: async () => pushTriggers.close() });
    undo.push({ step: "received", run: () => db.idle() }); // 이미 받은 이벤트는 구독을 떼기 전에 끝낸다

    await services.orchestrator.recoverOnBoot();
    // 닫기 예약 중이던 서브세션 — 예약한 런이 이미 끝났으면 닫는다. 위임 복구보다 먼저(닫힘이 위임을 풀 수 있다)
    await services.subsessions.recoverOnBoot();
    // 열린 위임은 부팅 정리가 런을 닫은 뒤에 잰다 — 닫힌 구성원은 실패로 넘어가고 마감 타이머를 다시 건다
    await services.delegations.recoverOnBoot();
    await fastify.ready();
    // Gateway 접속 실패는 부팅을 막지 않는다(스펙 2장) — connect() 는 던지지 않는 계약이지만 방어한다
    for (const adapter of adapters) {
      try {
        await adapter.connect();
      } catch (err) {
        logger.warn({ err, provider: adapter.provider }, "adapter connect failed");
      }
    }

    // 예약 자동화(자동화 스펙 「스케줄러」 절): 부팅 정리와 어댑터 연결 뒤에 첫 틱 — 그보다 먼저 만든 멘션 런은 recoverOnBoot 가
    // 지난 부팅의 것으로 보고 닫는다
    const automationTicks = startAttachmentSweeper(
      () =>
        tick({ ...automationPost, ops, workspaceId, timeZone: workspaceTimeZone }, new Date()).catch(
          (err: unknown) => logger.error({ err }, "automation tick failed"),
        ),
      deps.automationTickMs ?? AUTOMATION_TICK_INTERVAL_MS,
    );

    const closeTimeoutMs = deps.closeTimeoutMs ?? APP_CLOSE_TIMEOUT_MS;
    const step = async (name: string, run: () => unknown) => {
      try {
        await run();
      } catch (err) {
        logger.warn({ err, step: name }, "app close step failed");
      }
    };
    /** 스펙 2장 종료 순서. 진행 중 런은 그대로 두고 다음 부팅의 recoverOnBoot 가 닫는다. */
    const shutdown = async () => {
      shuttingDown = true; // ① 새 wire 연결 거부
      await step("received", () => db.idle()); // 이미 받은 이벤트는 구독을 떼기 전에 끝낸다(푸시·사건 기록)
      await step("watch", () => watch.close());
      // 사건을 남기는 감시는 ops 를 닫기 전에 끈다 — 그 뒤 기록은 창 없이 즉시 나간다(OpsService.close)
      await step("connections", () => connections.close());
      await step("gateway-version", () => gatewayVersion.close());
      await step("run-failures", () => runFailures.close());
      await step("disk", () => disk.close());
      await step("setup-events", () => offSetup());
      // 업데이트 대기의 미룬 판정 — DB 를 닫기 전에 거둔다
      await step("update-queue", () => updateQueue.close());
      await step("prompt-resync", () => offPromptResync());
      await step("push-triggers", () => pushTriggers.close()); // 새 발송을 받지 않는다 — 이미 나간 것은 ⑥ 앞에서 잠깐 기다린다
      // 진행 중인 틱이 게시·사건 기록을 끝낸 뒤 ops·orchestrator 를 닫는다
      await step("automations", () => automationTicks.close());
      await step("attachments-sweep", () => sweeper.close()); // 진행 중인 정리가 db 를 닫기 전에 끝나게
      await step("session-sweep", closeSessionSweep);
      await step("status-expiry", () => statusExpiry.close());
      // 아래 io.close() 의 소켓 끊김이 허브를 다시 부르지 않게 먼저 닫는다
      await step("presence", closePresence);
      await step("ops", closeOps);
      await step("delegations", () => services.delegations.stop()); // 마감 타이머 — 다음 부팅이 다시 건다
      await step("orchestrator", () => services.orchestrator.stop()); // ② 타이머·어댑터 구독 해제
      await step("background", () => services.background.close());
      // ③ 브리지 system.notice shutdown → Gateway stop. io.close() 가 /bridge 소켓까지 끊으므로 그보다 먼저
      await step("adapter", closeAdapters);
      await step("fanout", () => fanout.close());
      await step("io", () => io.close()); // ④ 남은 wire·브리지 소켓
      await step("fastify", () => fastify.close()); // ⑤
      // 진행 중인 푸시가 구독 정리(404·410)로 db 를 쓸 수 있다 — 짧게만 기다린다(응답 없는 푸시 서비스가 종료를 막지 않게)
      await step("push-drain", () => pushDispatcher.drain(PUSH_DRAIN_TIMEOUT_MS));
      await step("apns", async () => apns?.close()); // 발송이 끝난 뒤에 세션을 닫는다
      await step("sections", () => db.idle()); // 타이머가 이미 시작한 구역이 닫힌 DB 에 쓰지 않게
      await step("db", () => db.$client.close()); // ⑥ (리뷰 sc-t1 이월 1)
    };
    let closing: Promise<void> | undefined;

    return {
      fastify,
      io,
      db,
      bus,
      logger,
      workspaceId,
      auth,
      ownerUserId,
      registry,
      orchestrator: services.orchestrator,
      services,
      control,
      ops: services.ops,
      disk: () => disk.current(),
      async checkDisk() {
        await disk.check();
        return disk.current();
      },
      setPreviousClean(value) {
        previousClean = value;
      },
      blobLocks,
      blobStore,
      get url() {
        const addr = fastify.server.address();
        return typeof addr === "object" && addr ? `http://127.0.0.1:${addr.port}` : "";
      },
      close() {
        closing ??= withDeadline(shutdown(), closeTimeoutMs, () =>
          logger.warn({ timeoutMs: closeTimeoutMs }, "app close timed out"),
        );
        return closing;
      },
    };
  } catch (err) {
    for (const { step, run } of undo.reverse()) {
      try {
        await run();
      } catch (cleanupErr) {
        logger.warn({ err: cleanupErr, step }, "cleanup after failed boot failed");
      }
    }
    throw err;
  }
}

/**
 * 어댑터 status 이벤트로 Gateway 마다 상태를 본다. 한 Gateway 의 reconnecting 이 delayMs 동안 이어지면 그 Gateway 이름을 넣은
 * system.notice warn 을 한 번 보낸다(멀티 Gateway 스펙 「운영」 절). reconnecting 을 벗어나면 다시 잰다. 꺼진·지운 Gateway 는 재지 않는다.
 * 타이머는 unref — 프로세스를 붙잡지 않는다.
 */
export function watchGatewayReconnecting(
  adapter: Pick<AgentAdapter, "status" | "onEvent">,
  bus: ServerBus,
  logger: Pick<Logger, "warn">,
  delayMs = GATEWAY_RECONNECTING_NOTICE_MS,
): { close(): void } {
  type Watched = { name: string; state: GatewayLinkState; timer?: ReturnType<typeof setTimeout> };
  const watched = new Map<string, Watched>();
  const observe = (status: AdapterStatus) => {
    // Gateway 는 OpenClaw 어댑터에만 있다
    if (status.provider !== "openclaw") return;
    const listed = new Set<string>();
    for (const entry of status.gateways) {
      listed.add(entry.id);
      const w = watched.get(entry.id) ?? { name: entry.name, state: entry.gateway };
      const changed = !watched.has(entry.id) || w.state !== entry.gateway;
      watched.set(entry.id, w);
      w.name = entry.name;
      if (!changed) continue;
      w.state = entry.gateway;
      clearTimeout(w.timer);
      w.timer = undefined;
      if (entry.gateway !== "reconnecting") continue;
      w.timer = setTimeout(() => {
        w.timer = undefined;
        logger.warn({ delayMs, gatewayId: entry.id }, "gateway still reconnecting");
        void bus.emit("system.notice", {
          level: "warn",
          message: `OpenClaw Gateway 「${w.name}」에 연결하지 못하고 있습니다`,
        });
      }, delayMs);
      w.timer.unref();
    }
    for (const [id, w] of watched) {
      if (listed.has(id)) continue;
      clearTimeout(w.timer);
      watched.delete(id);
    }
  };
  const off = adapter.onEvent((e) => {
    if (e.kind === "status") observe(e.status);
  });
  observe(adapter.status());
  return {
    close() {
      off();
      for (const w of watched.values()) clearTimeout(w.timer);
      watched.clear();
    },
  };
}

/**
 * 주기 작업(첨부 정리·자동화 틱)을 지금 한 번, 그 뒤 intervalMs 마다 부른다. 앞 회가 안 끝났으면 그 주기는 건너뛴다(겹쳐 돌지 않는다).
 * run 이 던져도 다음 주기에 다시 돈다. 타이머는 unref. close() 는 타이머를 멈추고 진행 중인 회를 기다린다
 */
export function startAttachmentSweeper(
  run: () => Promise<unknown>,
  intervalMs: number,
): { close(): Promise<void> } {
  let inflight: Promise<void> | undefined;
  let stopped = false;
  const tick = () => {
    if (stopped || inflight) return;
    inflight = (async () => {
      try {
        await run();
      } catch {
        // run 이 로그를 남긴다 — 여기서는 다음 주기를 막지 않게 삼킨다
      } finally {
        inflight = undefined;
      }
    })();
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return {
    async close() {
      stopped = true;
      clearInterval(timer);
      await inflight;
    },
  };
}

/** 워크스페이스는 하나 — 있으면 그 id, 없으면 만든다. dev:fake 가 createApp 전에 시드를 넣을 때도 쓴다 */
export async function ensureWorkspace(db: DbOrTx, name: string): Promise<string> {
  const existing = await db.select().from(workspaces).get();
  if (existing) return existing.id;
  const id = uuidv7();
  await db.insert(workspaces).values({ id, name, createdAt: new Date() }).run();
  return id;
}

/** /healthz — 상수 대신 실제로 한 번 읽는다(리뷰 sc-t1 이월 6) */
async function pingDb(db: Db, logger: Logger): Promise<boolean> {
  try {
    await db.get(sql`select 1`);
    return true;
  } catch (err) {
    logger.error({ err }, "healthz db check failed");
    return false;
  }
}

function shuttingDownError(): Error & { data: ApiError } {
  return Object.assign(new Error("ADAPTER_UNAVAILABLE"), {
    data: { code: "ADAPTER_UNAVAILABLE" as const, message: "server shutting down" },
  });
}

function withDeadline(work: Promise<void>, ms: number, onTimeout: () => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      onTimeout();
      resolve();
    }, ms);
    timer.unref();
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
