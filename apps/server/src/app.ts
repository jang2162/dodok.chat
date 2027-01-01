import { BridgeAuthGuard, createOpenClawAdapter } from "@dodok/openclaw-adapter";
import { createRunnerAdapter, type RunnerAdapter, type RunnerTokenVerifier } from "@dodok/runner-adapter";
import { type ApiError, BRIDGE_SERVER_FEATURES, type ControlResult } from "@dodok/shared";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { mkdirSync, readFileSync } from "node:fs";
import { Server } from "socket.io";
import { type AdapterRegistry, createAdapterRegistry } from "./adapters/registry";
import { type AgentAdapter, hasGateways } from "./adapters/types";
import { unlockAfterUpgrade } from "./accounts/rollback";
import { type Auth, createAuth } from "./auth";
import { previousToken } from "./auth/previous-token";
import { toHttpError } from "./auth/problem";
import { toAuthRequest } from "./auth/request";
import { createIpLimit, ownerIdOf, registerAuthRoutes } from "./auth/routes";
import { isLocalVapidSubject, type ServerConfig } from "./config";
import { createOrgDb, type Db } from "./db/client";
import { openPg } from "./db/pg";
import { assertMigrated } from "./db/pg-migrate";
import { watchOldData } from "./old-data";
import { avatarsDirOf, gatewaysDirOf } from "./org-files";
import { renewSecrets } from "./db/renew-secrets";
import { useSecretKeys } from "./db/secrets";
import { gatewayField, keyFile } from "./key-files";
import { syncKeyFiles } from "./key-files-sync";
import { lockServer } from "./db/server-lock";
import { startAdoptingBlobs } from "./sqlite-import/adopt-blobs";
import { markServed } from "./sqlite-import/import";
import { workspaces } from "./db/schema";
import { type AgentTokenGuard, requireAgentToken } from "./http/agent-token";
import { clientAddressOf, fastifyTrustProxy, parseTrustProxy } from "./http/client-address";
import { apiError, HttpError, httpStatusToErrorCode } from "./http/errors";
import { isOrgRequest, registerOrgScope, sendProblem } from "./http/org-scope";
import { allowedOrigins } from "./http/origins";
import { registerWebStatic } from "./http/web-static";
import { registerAuth } from "@sillplate/auth/fastify";
import { HttpProblem } from "@sillplate/http";
import { fastifyRequestIdOptions, registerCore } from "@sillplate/http/fastify";
import { createLogger, type Logger, RedactingLogController, requestLogSerializer } from "./logger";
import { registerAttachmentRoutes } from "./modules/attachments/routes";
import { type Cleaner, createCleaner } from "./modules/documents/cleaner";
import { createDocumentFiles, DOCUMENT_SWEEP_INTERVAL_MS } from "./modules/documents/files";
import { registerDocumentRoutes } from "./modules/documents/routes";
import { type BlobStore, createBlobStore, createDocumentStore } from "./modules/attachments/blob-store";
import { createAttachmentSweep } from "./modules/attachments/service";
import { type BlobLocks, createBlobLocks } from "./modules/attachments/store";
import { registerWebhookRoute } from "./modules/automations/webhook";
import { registerMcpRoute } from "./modules/control/mcp";
import { type Principal, principalForBridge, principalForRunner } from "./modules/control/principal";
import { type ControlService } from "./modules/control/service";
import { getChannel } from "./modules/channels/service";
import { registerMemberManageRoutes } from "./modules/members/manage.routes";
import { registerMemberRoutes } from "./modules/members/routes";
import { createDiskMonitor, type DiskState } from "./modules/ops/health";
import { createRestLimits, recordRateLimit } from "./modules/ops/http-limits";
import { ipPrefix } from "./modules/ops/ip";
import { LIMITS, type Limits } from "./modules/ops/limits";
import { monotonicNow, TokenBucket } from "./modules/ops/ratelimit";
import type { OpsService } from "./modules/ops/service";
import { loadFcmCredentials } from "./modules/push/fcm-credentials";
import { registerPushRoutes } from "./modules/push/routes";
import { pushCapabilities } from "./modules/push/service";
import { fcmTransport } from "./modules/push/transports/fcm";
import { loadApnsCredentials } from "./modules/push/credentials";
import { apnsTransport } from "./modules/push/transports/apns";
import type { PushTransports } from "./modules/push/transports/types";
import { type PushSend, webPushSender, webPushTransport } from "./modules/push/transports/webpush";
import { loadVapidKeys } from "./modules/push/vapid";
import type { Orchestrator, RunTimeouts } from "./modules/runs/orchestrator";
import { registerRunnerRoutes, runnerServerUrl } from "./modules/runners/routes";
import { runnerSettingsHooks } from "./modules/runners/settings";
import { createLatestRunnerVersion, type LatestRunnerVersion } from "./modules/runners/latest";
import { createLatestPluginRelease, type LatestPluginRelease } from "./modules/setup/plugin-latest";
import { runnerAgentDefinition } from "./modules/runners/definition";
import { readRunnerFile, runnerDirCandidates } from "./modules/runners/runner-file";
import { activeRunnerTokenCount, verifyRunnerTokenDb } from "./modules/runners/tokens";
import { registerTokenRoutes } from "./modules/tokens/routes";
import { renderLlmsTxt } from "./modules/setup/llms";
import { renderPluginInstallScript } from "./modules/setup/plugin-install-script";
import { pluginDirCandidates, readPluginFile } from "./modules/setup/plugin-file";
import { registerSetupRoutes } from "./modules/setup/routes";
import { bridgePublicUrl } from "./modules/setup/status";
import { verifyBridgeTokenDb } from "./modules/setup/tokens";
import { ServerBus } from "./realtime/bus";
import { sweepAvatars } from "./modules/profile/avatars";
import { attachWire, disconnectSessions, disconnectUser, sweepSessions } from "./realtime/socket";
import type { WireServer } from "./realtime/types";
import { serverVersionLabel } from "./version";
import { type Services, sessionRecoverTargets } from "./wiring";

import { createOrg, PUSH_DRAIN_TIMEOUT_MS } from "./org";
import { DEFAULT_ORG_ID } from "./default-org";
import { withoutDbAddress } from "./safe-error";
import { createOrgs, type Orgs } from "./orgs";
import { startAttachmentSweeper } from "./periodic";
import { watchGatewayReconnecting } from "./modules/ops/reconnecting";

export { PUSH_DRAIN_TIMEOUT_MS, startAttachmentSweeper, watchGatewayReconnecting };

/** 스펙 2장 — 종료 전체 상한. 넘기면 warn 을 남기고 close() 를 끝낸다(남은 단계는 뒤에서 이어진다). */
export const APP_CLOSE_TIMEOUT_MS = 10_000;
/** 첨부 정리 주기(스펙 4.7 — 시작 때 한 번, 그 뒤 한 시간마다) */
export const ATTACHMENT_SWEEP_INTERVAL_MS = 3600_000;
/** 만료 세션 청소 주기 — 만료 행을 지우고 그 wire 소켓을 끊는다(socket.ts sweepSessions). 만료 뒤 소켓은 최대 이만큼 산다 */
export const SESSION_SWEEP_INTERVAL_MS = 60_000;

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
  /** 문서 저장소(기본은 createDocumentStore — 첨부와 같은 디스크나 버킷의 다른 폴더) */
  documentStore?: BlobStore;
  /** 문서 정리(기본은 워커 스레드) — 테스트가 갈아 끼운다 */
  documentCleaner?: Cleaner;
  /** 첨부 정리 주기(기본 ATTACHMENT_SWEEP_INTERVAL_MS) — 테스트가 낮춘다 */
  attachmentSweepIntervalMs?: number;
  /** 만료 세션 청소 주기(기본 SESSION_SWEEP_INTERVAL_MS) — 테스트가 낮춘다 */
  sessionSweepIntervalMs?: number;
  /** 상태 만료 확인 주기(기본 STATUS_EXPIRY_INTERVAL_MS) — 테스트가 낮춘다 */
  statusExpiryIntervalMs?: number;
  /** 아바타 디렉터리(기본 DODOK_DATA_DIR/orgs/<조직>/avatars) — 테스트가 앱마다 임시 디렉터리를 준다(부팅 청소가 남의 파일을 지우지 않게) */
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
  /** 비공개 채널을 만들고 비공개로 바꾸는 길(기본 닫힘) — 이미 있는 비공개 채널은 이것과 상관없이 참여자만 읽는다 */
  privateChannels?: boolean;
  /** 제어 도구 확인 카드 기한(기본 CONTROL_CONFIRM_TTL_MS 10분) — 테스트가 실제 시계로 잴 만큼 줄인다 */
  controlConfirmTtlMs?: number;
  /** 레이트리밋 숫자(기본 LIMITS, 얕게 덮는다) — 테스트가 수백 번 되풀이할 상한을 줄인다 */
  limits?: Partial<Limits>;
  /** 레이트리밋·브리지 실패 카운터의 시계(ms, 기본 단조 시계 monotonicNow) — 테스트가 창·버킷을 넘긴다. Better Auth·로컬 로그인 상한(@fastify/rate-limit)은 따르지 않는다 */
  limitClock?: () => number;
  /** DODOK_DATA_DIR 디스크 측정(기본 fs.statfs) — 테스트가 여유를 흉내 낸다 */
  statfs?: Parameters<typeof createDiskMonitor>[0]["statfs"];
  /** 앞 서버가 내려가기를 기다리는 시간(기본 SERVER_LOCK_WAIT_MS) */
  serverLockWaitMs?: number;
  /** 다른 서버가 이 DB 를 잡았을 때(기본 SIGTERM — 스스로 내려간다) */
  onServerLockLost?: () => void;
  /** 끊김 사건 임계(기본 DISCONNECT_EVENT_MS) — 통합 테스트가 실제 시계로 잴 만큼 줄인다 */
  disconnectEventMs?: number;
  /** 실제 어댑터의 Gateway 재접속 백오프(기본 1초부터 두 배, 상한 30초) — dev:fake 가 끊김 훅 뒤 곧바로 붙게 상한을 줄인다 */
  gatewayBackoff?: { initialMs?: number; maxMs?: number };
};

export type App = {
  fastify: FastifyInstance;
  io: WireServer;
  db: Db;
  /** 붙어 있는 DB 의 주소 — 비밀이 들어 있다. 로그에 싣지 않는다 */
  readonly databaseUrl: string;
  bus: ServerBus;
  logger: Logger;
  /** 조직마다의 서비스 묶음. 아래의 bus·services·control·ops 는 기본 조직의 것이다 */
  orgs: Orgs;
  workspaceId: string;
  auth: Auth;
  /** 뜰 때의 소유자. 첫 설정을 마치기 전에 떴으면 빈 글자다 — 시험과 개발 서버만 읽는다 */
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
 * 스펙 2장 부팅 순서: db → auth → bus → Fastify → Socket.IO → 어댑터 생성(레지스트리) → 서비스 배선 → 라우트·wire →
 * 부팅 정리(recoverOnBoot) → ready → 어댑터마다 connect(). 도중에 실패하면 만든 것을 역순으로 닫고 그 오류를 다시 던진다.
 */
export async function createApp(config: ServerConfig, deps: AppDeps = {}): Promise<App> {
  const logger = deps.logger ?? createLogger(config.LOG_LEVEL);
  const startedAt = new Date();
  // 부팅 때 한 번 — 운영 상태·셋업 상태·MCP 서버 이름·브리지/러너 hello 가 같은 값을 쓴다
  const serverVersion = serverVersionLabel();
  let previousClean: boolean | null = null;
  const undo: Array<{ step: string; run: () => unknown }> = [];
  try {
    // 첨부 저장소를 먼저 확인한다 — 틀린 S3 설정이면 서버가 뜨지 않는다(업로드만 조용히 실패하지 않게, S3 스펙 S3). 로컬은 디렉터리를 만든다
    const blobStore = deps.blobStore ?? createBlobStore(config, DEFAULT_ORG_ID);
    await blobStore.check();
    // 첨부와 같은 디스크나 버킷이라 위의 확인으로 충분하다. 폴더는 쓸 때 만든다
    const documentStore = deps.documentStore ?? createDocumentStore(config, DEFAULT_ORG_ID);
    useSecretKeys(config.SECRET_ENCRYPTION_KEYS);
    // DODOK_DATA_DIR 은 gitignore 라 새 클론·워크트리에 없다
    mkdirSync(config.DODOK_DATA_DIR, { recursive: true });
    const pg = openPg(config.database, {
      onError: (err) => logger.warn({ err: withoutDbAddress(err) }, "idle database connection failed"),
    });
    undo.push({ step: "db", run: () => pg.close() });
    await assertMigrated(pg, { sqliteFile: config.dbPath });
    const lock = await lockServer(pg, {
      ...(deps.serverLockWaitMs === undefined ? {} : { waitMs: deps.serverLockWaitMs }),
      onTaken: (err) => {
        logger.fatal({ err }, "another server took over this database");
        (deps.onServerLockLost ?? (() => process.kill(process.pid, "SIGTERM")))();
      },
    });
    undo.push({ step: "server-lock", run: () => lock.release() });
    // 무엇이든 쓰기 전에 적는다 — 그 뒤로는 옛 SQLite 가 바뀌어도 이 DB 를 비우고 다시 옮기지 않는다(sqlite-import/import.ts)
    await markServed(pg);
    const db = createOrgDb(pg, DEFAULT_ORG_ID);
    undo.push({ step: "sections", run: () => db.idle() }); // 되돌리는 사이 시작된 구역이 닫힌 DB 에 쓰지 않게
    db.onSlow((entered) => logger.warn({ err: entered }, "section held the line too long"));
    await db.section(() => ensureWorkspace(db));
    await db.section(() => renewSecrets(db, logger));
    syncKeyFiles(config.DODOK_DATA_DIR, logger);
    const workspaceId = db.orgId;
    /** 소켓 서버가 생기면 채운다. 그 전에는 닫을 소켓이 없다 */
    let closeSockets: (sessionIds: readonly string[]) => void = () => {};
    const auth = createAuth({ db, config, logger, onSessionsEnded: (ids) => closeSockets(ids) });
    // 되돌렸다가 다시 올린 서버 — 앞 버전은 이제 떠 있지 않다
    const unlocked = await unlockAfterUpgrade(pg.pool);
    if (unlocked > 0) logger.info({ count: unlocked }, "accounts locked for rollback unlocked");
    const ownerUserId = (await db.section(() => ownerIdOf(db, workspaceId))) ?? "";
    // 핸드셰이크와 첨부 HTTP 가 같은 검증을 쓴다 — 토큰 id 와 그 토큰의 Gateway. 꺼진·승인 전 Gateway 의 토큰은 핸드셰이크에서
    // 어댑터가, 첨부 HTTP 에서 acceptBridgeGateway 가 거절한다. DB 오류는 던지고, 부르는 쪽이 거절로 본다
    const verifyBridgeToken = (presented: unknown) => db.section(() => verifyBridgeTokenDb(db, presented));
    const verifyRunnerToken: RunnerTokenVerifier = (presented) =>
      db.section(() => verifyRunnerTokenDb(db, presented));
    /** 조직마다의 서비스 묶음 — 어댑터·소켓이 뒤에 부른다(접속은 listen 뒤라 그때는 있다) */
    const orgs = createOrgs(workspaceId);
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
    const onAuthBlocked = (address: string, path: "bridge" | "runner" | "mcp" | "webhook"): void => {
      void orgs.default.ops.record({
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
    // 새 주소(조직)는 application/problem+json, 옛 주소와 러너·플러그인·앱이 읽는 답은 { code, message } 그대로
    const sendError = (request: FastifyRequest, reply: FastifyReply, error: HttpError) =>
      isOrgRequest(request)
        ? sendProblem(request, reply, error)
        : reply.status(error.status).send(error.body);
    fastify.setErrorHandler((thrown, request, reply) => {
      const error = thrown instanceof HttpProblem ? toHttpError(thrown) : thrown;
      if (thrown instanceof HttpProblem && thrown.headers) reply.headers(thrown.headers);
      if (error instanceof HttpError) {
        // INTERNAL HttpError(저장값 계약 위반 등)는 서버 버그다 — 원인(cause)과 함께 남긴다
        if (error.body.code === "INTERNAL")
          logger.error({ err: error, cause: error.cause }, "internal error");
        return sendError(request, reply, error);
      }
      // Fastify 자체 4xx(잘못된 JSON·미지원 content-type·404·429)는 클라이언트 오류다 — 500 으로 바꾸지 않는다(리뷰 sc-t1 지적 1)
      const { statusCode, message } = error as { statusCode?: unknown; message?: unknown };
      const status = typeof statusCode === "number" ? statusCode : 500;
      if (status >= 400 && status < 500) {
        logger.warn({ err: error, status }, "client error");
        return sendError(
          request,
          reply,
          new HttpError(status, {
            code: httpStatusToErrorCode(status),
            message: typeof message === "string" ? message : "bad request",
          }),
        );
      }
      logger.error({ err: error }, "unhandled");
      return sendError(request, reply, apiError("INTERNAL", "internal error"));
    });
    // 처리기가 구역 안에서 답을 보내면 저장이 먼저다 — 저장하지 못했으면 됐다고 답하지 않는다
    fastify.addHook("onSend", async (_request, _reply, payload) => {
      await db.commit();
      return payload;
    });
    fastify.addHook("onRequest", (request, reply, done) => {
      reply.header("X-Request-Id", request.id);
      done();
    });
    // 첫 설정을 마치기 전의 새 서버는 화면과 첫 설정 말고 모두 401 이다
    fastify.addHook("onRequest", async (request) => auth.gate(toAuthRequest(request)));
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
    closeSockets = (ids) => db.afterCommit(() => disconnectSessions(io, ids));

    // 제어 도구의 주체는 그 연결의 열린 런에서 찾고(스펙 「그 런을 시킨 사람」 절), 없으면 끝난 런의 이름이라 실행하지 않는다
    const controlCall = async (
      connectionId: string,
      principal: Principal | undefined,
      call: { callId: string; tool: string; args: unknown },
    ): Promise<ControlResult> =>
      principal
        ? orgs.ofConnection(connectionId).control.call(principal, call.tool, call.args, call.callId)
        : { ok: false, error: { code: "NOT_FOUND", message: "no open run for this call" } };
    const clientAddress = clientAddressOf(trustProxy);
    const adapters: AgentAdapter[] = deps.adapters
      ? [...deps.adapters]
      : [
          // Gateway 연결은 아래 bootGateways 가 DB 에서 넣는다 — 0개여도 뜬다(멀티 Gateway 스펙 「.env」 절)
          createOpenClawAdapter({
            gatewaysDir: gatewaysDirOf(config, DEFAULT_ORG_ID),
            openDeviceFile: (path) =>
              keyFile(path, gatewayField(path), (err) =>
                logger.error({ err, file: path }, "sealed copy of a key file could not be written"),
              ),
            bridge: {
              io,
              verifyToken: verifyBridgeToken,
              clientAddress,
              logAddress: ipPrefix,
              serverVersion,
              features: BRIDGE_SERVER_FEATURES,
              authGuard: bridgeGuard,
              onBlocked: onBridgeBlocked,
              now: limitClock,
            },
            logger: logger.child({ mod: "adapter" }),
            onCanonical: (message, connectionId) =>
              orgs
                .ofConnection(connectionId)
                .services.orchestrator.onCanonical(message, "openclaw", connectionId),
            onSurface: async (update, connectionId) =>
              orgs
                .ofConnection(connectionId)
                .services.orchestrator.onSurface(update, "openclaw", connectionId),
            onControlCall: async (connectionId, call, peer) =>
              controlCall(
                connectionId,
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
    let runnerTokenCount = await db.section(() => activeRunnerTokenCount(db, workspaceId));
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
        documents: true,
        attachmentRead: true,
        board: true,
        logger: logger.child({ mod: "runner-adapter" }),
        channelName: (channelId) =>
          db.section(async () => (await getChannel(db, channelId, workspaceId))?.name),
        onOutbound: async (message, connectionId) => {
          const { messageId, surfaceId } = await orgs
            .ofConnection(connectionId)
            .services.orchestrator.onCanonical(message, "runner", connectionId);
          if (messageId === undefined) throw new Error("canonical store returned no message id");
          return { messageId, ...(surfaceId ? { surfaceId } : {}) };
        },
        onSurface: async (update, connectionId) =>
          orgs.ofConnection(connectionId).services.orchestrator.onSurface(update, "runner", connectionId),
        tokenCount: () => runnerTokenCount,
        onControlCall: async (connectionId, call, peer) =>
          controlCall(
            connectionId,
            await db.section(() => principalForRunner(db, connectionId, call.runId, peer.outOfScope)),
            call,
          ),
        // 백그라운드 작업(백그라운드 작업 스펙 5.5) — 둘 다 있어야 어댑터가 hello 결과에 backgroundTasks 를 알린다
        onFollowup: (connectionId, req) =>
          orgs.ofConnection(connectionId).services.background.onFollowup(connectionId, req),
        onTasks: (connectionId, update) =>
          orgs.ofConnection(connectionId).services.background.onTasks(connectionId, update),
        // 있으면 어댑터가 hello 결과에 subagentEvents 를 알린다(서브에이전트 보기 스펙 S13)
        onSubagentEvents: (connectionId, p) =>
          orgs.ofConnection(connectionId).services.background.onSubagentEvents(connectionId, p),
        agentDefinition: (agentId, tokenId, conversationId, program) =>
          db.section(async () =>
            runnerAgentDefinition(db, workspaceId, agentId, tokenId, conversationId, program),
          ),
        // 러너 소켓마다 버킷(러너 스펙 밖 — 이월 「러너 프레임 속도 제한」). 사건은 어댑터가 주소별 1분에 한 번만 부른다
        frameLimit: {
          buckets: () => ({
            events: new TokenBucket({ ...limits.runner.events, now: limitClock }),
            control: new TokenBucket({ ...limits.runner.control, now: limitClock }),
          }),
          onLimited: (address, frame, dropped) =>
            void orgs.default.ops.record({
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
    // 아바타(프로필 스펙 3.6) — 첨부 디렉터리와 따로. 부팅 때 한 번 어느 행도 안 가리키는 파일을 치운다(첨부 청소와 따로)
    const avatarsDir = deps.avatarsDir ?? avatarsDirOf(config, workspaceId);
    const sweptAvatars = await db.section(() => sweepAvatars(db, avatarsDir));
    if (sweptAvatars > 0) logger.info({ removed: sweptAvatars }, "avatars swept");
    // 푸시: 키는 환경변수 둘 또는 DODOK_DATA_DIR/vapid.json(스펙 5.1). 망가진 키 파일은 부팅을 막는다(덮어쓰면 모든 구독이 무효)
    const vapid = loadVapidKeys({
      dataDir: config.DODOK_DATA_DIR,
      publicKey: config.vapid.publicKey,
      privateKey: config.vapid.privateKey,
    });
    if (vapid === null) logger.error("web push is off until vapid.json.sealed can be opened");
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
      ...(vapid === null
        ? {}
        : {
            webpush:
              deps.pushTransports?.webpush ??
              webPushTransport(
                deps.pushSend ?? webPushSender({ subject: config.vapid.subject, ...vapid }),
                logger,
              ),
          }),
    };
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
    const serverUrl = runnerServerUrl(publicUrl);
    // 첨부: 업로드의 「블롭 쓰기 + 행 넣기」와 정리의 「행 없음 확인 + 블롭 지우기」는 같은 잠금 객체를 지나야 한다 —
    // 이 한 변수로만 넘긴다(App.blobLocks 로도 내보내 테스트가 잠근다)
    const blobLocks = deps.blobLocks ?? createBlobLocks();
    // 조직을 만들기 전에 켠다 — 조직을 만들다 부팅이 실패해도 이미 켜진 정리를 undo 가 끝까지 기다린다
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
    const adopting = startAdoptingBlobs({ db, store: blobStore, sqliteFile: config.dbPath, logger });
    undo.push({ step: "attachments-adopt", run: () => adopting.close() });
    const oldData = watchOldData({ config, logger });
    undo.push({ step: "old-data", run: async () => oldData.close() });
    // 문서 — 첨부와 다른 폴더라 잠금도 정리도 따로다(org-files.ts documentsDirOf)
    const documentDeps = {
      db,
      files: createDocumentFiles({ db, store: documentStore, locks: createBlobLocks() }),
      clean: deps.documentCleaner ?? createCleaner(),
      changed: (doc: { documentId: string; channelId: string }) => void org.bus.emit("document.changed", doc),
    };
    const documentSweeper = startAttachmentSweeper(
      () =>
        documentDeps.files.sweep().then(
          (files) => (files > 0 ? logger.info({ files }, "documents swept") : undefined),
          (err: unknown) => logger.error({ err }, "documents sweep failed"),
        ),
      DOCUMENT_SWEEP_INTERVAL_MS,
    );
    undo.push({ step: "documents-sweep", run: () => documentSweeper.close() });
    // 조직의 것(버스·런·위임·접속 점·운영 사건·제어 도구)은 묶음 하나로 — 서버에 하나인 것을 넘겨 만든다
    let disk: ReturnType<typeof createDiskMonitor> | undefined;
    const org = await createOrg(
      {
        config,
        deps,
        logger,
        db,
        auth,
        io,
        limits,
        limitClock,
        documents: {
          ...documentDeps,
          attachments: blobStore,
          diskFull: () => disk?.current().level === "error",
        },
        registry,
        openclaw,
        runnerAdapter: runnerAdapter ?? null,
        pushTransports,
        pluginFile,
        runnerFile,
        publicUrl,
        serverUrl,
        serverVersion,
        latestRunner,
        latestPlugin,
        avatarsDir,
        startedAt,
        previousClean: () => previousClean,
        disk: () => disk?.current() ?? { level: "unknown" },
        oldData: () => oldData.current(),
        ownerOfConnection: (connectionId) => orgs.ofConnection(connectionId).orgId,
        undo,
      },
      workspaceId,
    );
    orgs.add(org);
    const { bus, services, control, ops } = org;
    // requireSession·업로드가 request.server.restLimits 로 찾는다(http-limits.ts)
    fastify.decorate("restLimits", createRestLimits({ limits, ops, now: limitClock }));
    // 만료 세션: 지금 한 번, 그 뒤 주기마다. 실패는 로그만 남기고 부팅·주기를 막지 않는다
    let sweeping: Promise<void> | undefined;
    const sweepOnceMore = () =>
      (sweeping ??= sweepSessions(io, { auth, appOrigin: config.PUBLIC_URL })
        .then(
          (count) => void (count > 0 && logger.info({ count }, "sockets of ended sessions closed")),
          (err: unknown) => logger.error({ err }, "session sweep failed"),
        )
        .finally(() => (sweeping = undefined)));
    await sweepOnceMore();
    const sessionSweepTimer = setInterval(
      sweepOnceMore,
      deps.sessionSweepIntervalMs ?? SESSION_SWEEP_INTERVAL_MS,
    );
    sessionSweepTimer.unref();
    const closeSessionSweep = async () => {
      clearInterval(sessionSweepTimer);
      await sweeping;
    };
    undo.push({ step: "session-sweep", run: closeSessionSweep });
    // 디스크 여유(운영 보강 스펙 5.4): 지금 한 번, 그 뒤 10분마다. 사건을 남기므로 ops 뒤에 만들고 ops 보다 먼저 닫는다
    const monitor = createDiskMonitor({
      dataDir: config.DODOK_DATA_DIR,
      ops,
      logger,
      ...(deps.statfs === undefined ? {} : { statfs: deps.statfs }),
    });
    undo.push({ step: "disk", run: async () => monitor.close() });
    disk = monitor;
    await monitor.ready;

    // 라우트보다 먼저 — 이 뒤에 등록하는 조직 주소에 조직 확인과 옛 주소가 붙는다
    registerOrgScope(fastify, { auth, db, workspaceId });
    // 로그인·me/password(비밀번호 추측)와 초대 조회·수락·재설정(폭주)은 버킷이 따로다 — 한쪽이 차도 다른 쪽은 된다
    const loginLimit = createIpLimit(fastify, { perMin: limits.localLoginPerMin, ops });
    const invitePublicLimit = createIpLimit(fastify, { perMin: limits.invitePublicPerMin, ops });
    registerAuthRoutes(fastify, {
      auth,
      db,
      logger,
      workspaceId,
      loginLimit,
      disconnectSessions: (sessionIds) => db.afterCommit(() => disconnectSessions(io, sessionIds)),
    });
    registerMemberRoutes(fastify, {
      auth,
      db,
      bus,
      logger,
      workspaceId,
      appOrigin: config.PUBLIC_URL,
      limits,
      loginLimit,
      invitePublicLimit,
      ops,
      limitNow: limitClock,
    });
    registerMemberManageRoutes(fastify, {
      auth,
      db,
      bus,
      workspaceId,
      ops,
      logger,
      disconnectUser: (userId) => db.afterCommit(() => disconnectUser(io, workspaceId, userId)),
      settleSeats: async (userId) => orgs.default.settleSeats(userId),
    });
    registerTokenRoutes(fastify, { auth, db, workspaceId });
    const agentTokenGuard: AgentTokenGuard = {
      guard: bridgeGuard,
      now: limitClock,
      onBlocked: onAuthBlocked,
    };
    registerDocumentRoutes(fastify, {
      ...documentDeps,
      auth,
      workspaceId,
      registry,
      attachments: blobStore,
      diskFull: () => monitor.current().level === "error",
      ops,
      publicLimit: createIpLimit(fastify, { perMin: limits.documentPublicPerMin, ops }),
    });
    registerAttachmentRoutes(fastify, {
      auth,
      db,
      workspaceId,
      store: blobStore,
      verifyBridgeToken,
      acceptBridgeGateway: org.acceptBridgeGateway,
      redeemGrant: org.control.redeemAttachment,
      runner: {
        verifyToken: verifyRunnerToken,
        mayRead: (tokenId, attachmentId) => runnerAdapter?.mayReadAttachment(tokenId, attachmentId) ?? false,
      },
      bridgeGuard: agentTokenGuard,
      locks: blobLocks,
      diskFull: () => monitor.current().level === "error",
    });
    const capabilities = pushCapabilities(pushTransports);
    registerPushRoutes(fastify, {
      auth,
      db,
      workspaceId,
      publicKey: vapid?.publicKey ?? null,
      capabilities: () => capabilities,
    });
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
      status: org.setupStatus,
      bridgeToken: requireAgentToken({
        verify: verifyBridgeToken,
        guard: agentTokenGuard,
        path: "bridge",
        route: "installer",
        accept: (result) =>
          db.section(() => org.acceptInstallerGateway((result as { gatewayId: string }).gatewayId)),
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
        runnerTokenCount = await db.section(() => activeRunnerTokenCount(db, workspaceId));
        await org.emitSetupStatus();
      },
    });
    org.registerRoutes(fastify);
    // 웹훅 토큰을 맞혀 보는 것은 같은 숫자(bridgeFail)의 웹훅 전용 실패 카운터가 막는다 — 나누는 까닭은 WebhookRouteContext.guard
    registerWebhookRoute(fastify, {
      db,
      post: org.automationPost,
      guard: new BridgeAuthGuard(limits.bridgeFail),
      onBlocked: (address) => onAuthBlocked(address, "webhook"),
      limits,
      ops,
      now: limitClock,
    });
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
    const localToken = await previousToken.known(db.pg.pool);
    await fastify.register(async (core) => {
      await registerCore(core, {
        publicConfig: async () => {
          const login = await auth.publicConfig();
          // 소유자가 늘 누르던 자리에 바뀐 방법을 알린다(apps/web LoginPage)
          return { ...config.publicValues, ...login, auth: { ...login.auth, localToken } };
        },
        readiness: [
          {
            name: "database",
            check: async () => {
              if (shuttingDown) throw new Error("shutting down");
              if (!(await pingDb(db, logger))) throw new Error("database unavailable");
            },
          },
        ],
        notFoundHandler: false,
      });
      // 로그인의 주소(`/api/auth/*`)도 새 오류 형식이라 이 안에 둔다
      await registerAuth(core, auth);
      core.addHook("onResponse", async (request, reply) => {
        if (reply.statusCode === 429) recordRateLimit(ops, request);
      });
    });
    // 인증 없이 열려 있다 — 워크스페이스 id·어댑터 상세는 내놓지 않는다(운영 보강 스펙 8장, 상세는 owner 전용 ops/status)
    fastify.get(
      "/healthz",
      // 구역에 들지 않는다 — 앞의 일이 길어져도 살아 있는지는 바로 답한다
      async (_request, reply) => {
        const dbOk = await pingDb(db, logger);
        return reply.status(dbOk ? 200 : 503).send({ ok: dbOk, db: dbOk ? "ok" : "error" });
      },
    );

    // 종료 ①: close() 가 켜면 새 wire 연결을 인증보다 먼저 거부한다. 기존 연결·/bridge 는 어댑터가 닫힐 때까지 둔다
    io.use((_socket, next) => (shuttingDown ? next(shuttingDownError()) : next()));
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
      presence: org.presence,
      presenceSnapshot: () => org.presenceSnapshot(),
      workSnapshot: (userId) => org.workSnapshot(userId),
      limits,
      now: limitClock,
      ops,
      clientAddress,
    });
    undo.push({ step: "received", run: () => db.idle() }); // 이미 받은 이벤트는 구독을 떼기 전에 끝낸다
    await org.recover();
    await fastify.ready();
    // Gateway 접속 실패는 부팅을 막지 않는다(스펙 2장) — connect() 는 던지지 않는 계약이지만 방어한다
    for (const adapter of adapters) {
      try {
        await adapter.connect();
      } catch (err) {
        logger.warn({ err, provider: adapter.provider }, "adapter connect failed");
      }
    }

    org.start();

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
      await step("disk", () => monitor.close()); // 사건을 남긴다 — 조직의 ops 를 닫기 전에
      await step("old-data", () => oldData.close());
      await step("attachments-sweep", () => sweeper.close()); // 진행 중인 정리가 db 를 닫기 전에 끝나게
      await step("attachments-adopt", () => adopting.close()); // 복사를 끊는다 — 다음에 뜬 서버가 남은 것부터 잇는다
      await step("documents-sweep", () => documentSweeper.close());
      await step("session-sweep", closeSessionSweep);
      await org.stop(step); // ② 감시·타이머·어댑터 구독
      // ③ 브리지 system.notice shutdown → Gateway stop. io.close() 가 /bridge 소켓까지 끊으므로 그보다 먼저
      await step("adapter", closeAdapters);
      await step("fanout", () => org.closeFanout());
      await step("io", () => io.close()); // ④ 남은 wire·브리지 소켓
      await step("fastify", () => fastify.close()); // ⑤
      // 진행 중인 푸시가 구독 정리(404·410)로 db 를 쓸 수 있다 — 짧게만 기다린다(응답 없는 푸시 서비스가 종료를 막지 않게)
      await step("push-drain", () => org.drainPush());
      await step("apns", async () => apns?.close()); // 발송이 끝난 뒤에 세션을 닫는다
      await step("sections", () => db.idle()); // 타이머가 이미 시작한 구역이 닫힌 DB 에 쓰지 않게
      await step("server-lock", () => lock.release());
      await step("db", () => pg.close()); // ⑥ (리뷰 sc-t1 이월 1)
    };
    let closing: Promise<void> | undefined;

    return {
      fastify,
      io,
      db,
      databaseUrl: config.database.url,
      bus,
      logger,
      orgs,
      workspaceId,
      auth,
      ownerUserId,
      registry,
      orchestrator: services.orchestrator,
      services,
      control,
      ops: services.ops,
      disk: () => monitor.current(),
      async checkDisk() {
        await monitor.check();
        return monitor.current();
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

/** 이 조직의 행이 없으면 만든다. 이름은 첫 설정이 바꾼다. dev:fake 가 createApp 전에 시드를 넣을 때도 쓴다 */
export async function ensureWorkspace(db: Db): Promise<void> {
  await db
    .insert(workspaces)
    .values({ id: db.orgId, name: "dodok", createdAt: new Date() })
    .onConflictDoNothing();
}

/** /healthz — 상수 대신 실제로 한 번 읽는다(리뷰 sc-t1 이월 6) */
async function pingDb(db: Db, logger: Logger): Promise<boolean> {
  try {
    await db.pg.pool.query("SELECT 1");
    return true;
  } catch (err) {
    logger.error({ err: withoutDbAddress(err as Error) }, "healthz db check failed");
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
