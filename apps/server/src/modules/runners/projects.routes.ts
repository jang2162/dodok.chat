/**
 * 러너 REST(러너 일반화 스펙 5·6·7장) — 그 러너의 주인·admin 이상(authorizeRunnerManage, 연결 탭 통합 스펙 5.2). 러너 목록(member 는 자기
 * 러너만)·디렉터리 둘러보기·프로젝트 더하기·이름 바꾸기·보관·확인·옮기기(두 러너가 다 자기 것이거나 admin 이상). 러너 토큰 발급·다시
 * 발급·폐기는 routes.ts, 러너 에이전트 만들기·고치기는 POST·PATCH /agents(agents/routes.ts). 연결 상태·hello 내용은 메모리에만 있다 — 끊긴 러너는 null·빈 목록으로 보인다(스펙 5장)
 */
import { mapAsync } from "../../async";
import { released } from "../../db/section";
import {
  ArchiveRunnerProjectBody,
  compareVersions,
  CreateRunnerProjectBody,
  CreateWorktreeBody,
  Id,
  MoveRunnerProjectBody,
  RelocateRunnerProjectBody,
  RenameRunnerProjectBody,
  RunnerCapability,
  type RunnerFsListing,
  RunnerFsQuery,
  isSelectableRoot,
  type RunnerProject,
  type RunnerProjectCheck,
  type RunnerSummary,
  RUNNER_RESTART_RECONNECT_TIMEOUT_MS,
  RUNNER_UPDATE_DEADLINE_MS,
  type RemoteUpdateProgress,
  type RemoteUpdateStarted,
} from "@dodok/shared";
import type { RunnerLive } from "@dodok/runner-adapter";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { authorizeProjectMove, authorizeRunnerManage } from "../../auth/policies";
import { requireSession } from "../../auth/roles";
import { sessionUser } from "../../auth/routes";
import { type Db, one } from "../../db/client";
import { runnerTokens } from "../../db/schema";
import { apiError, HttpError } from "../../http/errors";
import { parseBody, parseParams, parseQuery } from "../../http/validate";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { canReadConnection, isOwner } from "../connections/owner";
import {
  type RemoteUpdates,
  type RunnerUpdateQueue,
  runnerRestartSupport,
  runnerSupport,
  runnerUpdateKey,
  sendUpdate,
} from "../connections/remote-updates";
import { recordRateLimit } from "../ops/http-limits";
import type { Limits } from "../ops/limits";
import { KeyedLimiter } from "../ops/ratelimit";
import type { OpsService } from "../ops/service";
import type { LatestRunnerVersion } from "./latest";
import {
  askRunner,
  ceilingMiss,
  liveRunner,
  type RunnerLiveApi,
  runnerProgramsOf,
  runnerRootsOf,
  type RunnerRootView,
} from "./live";
import {
  activeAgentCounts,
  activeProjectAgents,
  activeProjectCounts,
  archiveRunnerProject,
  assertMovable,
  assertRelocatable,
  createProject,
  createWorktreeProject,
  getProject,
  hideArchivedProjects,
  hideProject,
  listProjects,
  moveProject,
  relocateProject,
  renameProject,
  type RunnerProjectRow,
  setProjectIsGit,
} from "./projects";
import { type ProjectPaths, savePathIssue } from "./project-paths";
import { listRunnerTokens } from "./tokens";
import type { BackgroundService } from "../runs/background";
import { inSection } from "../../http/in-section";

export type RunnerAdminRouteContext = {
  auth: Auth;
  db: Db;
  logger: Logger;
  workspaceId: string;
  bus: ServerBus;
  /** 러너 어댑터 — 없으면 러너에 묻는 경로는 503 ADAPTER_UNAVAILABLE */
  runners: RunnerLiveApi | null;
  limits: Pick<Limits, "runnerBrowsePerMin">;
  ops: Pick<OpsService, "record">;
  /** 레이트리밋 시계 — app.ts 의 limitClock(테스트가 주입) */
  now: () => number;
  /** npm @dodok/runner latest(원격 업데이트 스펙 U2) */
  latest: LatestRunnerVersion;
  /** 원격 업데이트 진행(U9) — Gateway 라우트와 같은 것 */
  remoteUpdates: RemoteUpdates;
  /** 「업데이트 대기」(러너 봇 2부 스펙 T16) — 봇의 request_runner_update 가 둔 것 */
  updateQueue: RunnerUpdateQueue;
  /** 러너가 쥔 백그라운드 작업 수(백그라운드 작업 스펙 5.6 — 업데이트 확인). 없으면 0 */
  background?: Pick<BackgroundService, "taskCount">;
  /** 목록을 열 때 폴더가 아직 있는지 뒤에서 확인한다 */
  paths: ProjectPaths;
};

/**
 * 러너 REST 의 「검사 + 저장 + 알림」 — 라우트와 「이 러너 설정 제어」 도구(control/handlers.ts)가 같은 함수를 부른다(러너 봇 2부 스펙
 * T9). 역할 검사는 부르는 쪽이 먼저 한다
 */
export type RunnerOpsContext = Pick<
  RunnerAdminRouteContext,
  | "db"
  | "logger"
  | "workspaceId"
  | "bus"
  | "runners"
  | "latest"
  | "remoteUpdates"
  | "updateQueue"
  | "background"
>;

const liveOf = (ctx: Pick<RunnerOpsContext, "runners">, tokenId: string): RunnerLive | null =>
  ctx.runners?.runnerInfo(tokenId) ?? null;

const rootsOf = async (
  ctx: Pick<RunnerOpsContext, "db" | "runners">,
  tokenId: string,
): Promise<RunnerRootView[]> => runnerRootsOf(ctx.db, ctx.runners, tokenId);

/**
 * 프로젝트를 그 루트에 둘 수 있는가 — 러너에 묻기 전에. 목록에 없으면 404(둘러보기)·400(만들기·옮기기), 마지막 보고가 쓸 수 없다고 한
 * 루트(missing 등)는 400 VALIDATION. unchecked 는 지나간다 — 러너가 판정한다. 끊긴 러너는 건너뛴다
 */
async function assertSelectableRoot(
  ctx: Pick<RunnerOpsContext, "db" | "runners">,
  tokenId: string,
  rootId: string,
  notListed: "NOT_FOUND" | "VALIDATION",
): Promise<void> {
  // 끊긴 러너는 뒤따르는 러너 질문이 503 으로 답한다 — 루트 판정보다 끊김을 먼저 알린다
  if (!liveOf(ctx, tokenId)) return;
  const root = (await rootsOf(ctx, tokenId)).find((r) => r.id === rootId);
  if (!root)
    throw notListed === "NOT_FOUND"
      ? apiError("NOT_FOUND", "root not found")
      : apiError("VALIDATION", "unknown root", { field: "rootId", reason: "unknown_root" });
  if (!isSelectableRoot(root))
    throw apiError("VALIDATION", `root is not usable: ${root.status}`, {
      field: "rootId",
      reason: root.status,
    });
}

/** 트리의 프로젝트 줄이 바뀌었다 — 열린 「연결」 탭이 GET /connections 를 다시 받게(연결 탭 통합 스펙 5.3) */
const connectionsChangedOf = (ctx: Pick<RunnerOpsContext, "bus">) => async () =>
  ctx.bus.emit("connections.changed", {});

/** 이 워크스페이스의 러너(토큰 행) — 없으면 404. 폐기한 러너도 돌려준다(목록·프로젝트 보기는 된다) */
export async function runnerRowOf(ctx: Pick<RunnerOpsContext, "db" | "workspaceId">, id: string) {
  const row = await one(
    ctx.db
      .select({
        id: runnerTokens.id,
        revokedAt: runnerTokens.revokedAt,
        ownerUserId: runnerTokens.ownerUserId,
      })
      .from(runnerTokens)
      .where(and(eq(runnerTokens.id, id), eq(runnerTokens.workspaceId, ctx.workspaceId))),
  );
  if (!row) throw apiError("NOT_FOUND", "runner not found");
  return row;
}

/** 폐기한 러너에는 더하거나 옮기지 않는다 — 다시 붙을 수 없다 */
async function activeRunnerOf(ctx: Pick<RunnerOpsContext, "db" | "workspaceId">, id: string) {
  const row = await runnerRowOf(ctx, id);
  if (row.revokedAt !== null) throw apiError("CONFLICT", "runner token is revoked");
  return row;
}

export async function apiProjectOf(
  ctx: Pick<RunnerOpsContext, "db" | "runners">,
  row: RunnerProjectRow,
): Promise<RunnerProject> {
  return toApiProject(row, await rootsOf(ctx, row.runnerTokenId), await activeAgentCounts(ctx.db, [row.id]));
}

/** 그 러너의 프로젝트 — 보관한 것까지 */
export async function runnerProjectsOf(
  ctx: Pick<RunnerOpsContext, "db" | "runners">,
  tokenId: string,
): Promise<RunnerProject[]> {
  const rows = await listProjects(ctx.db, tokenId);
  const counts = await activeAgentCounts(
    ctx.db,
    rows.map((r) => r.id),
  );
  const roots = await rootsOf(ctx, tokenId);
  return rows.map((row) => toApiProject(row, roots, counts));
}

/** GET /runners 의 러너 하나 */
export async function runnerSummaryOf(
  ctx: Pick<RunnerOpsContext, "db" | "runners" | "remoteUpdates" | "updateQueue" | "background">,
  token: { id: string; label: string; revokedAt: Date | string | null },
  projectCount: number,
  latestVersion: string | null | undefined,
): Promise<RunnerSummary> {
  const hello = liveOf(ctx, token.id);
  return {
    id: token.id,
    label: token.label,
    connected: hello !== null,
    revoked: token.revokedAt !== null,
    runnerVersion: hello?.runnerVersion ?? null,
    browse: hello?.browse ?? null,
    roots: await rootsOf(ctx, token.id),
    programs: runnerProgramsOf(ctx.runners, token.id),
    capabilities: hello
      ? RunnerCapability.options.filter((c) => ctx.runners?.hasCapability(token.id, c) ?? false)
      : [],
    projectCount,
    ...(latestVersion === undefined ? {} : { latestVersion }),
    remoteUpdate: hello ? runnerSupport((c) => ctx.runners?.hasCapability(token.id, c) ?? false) : null,
    restart: hello ? runnerRestartSupport((c) => ctx.runners?.hasCapability(token.id, c) ?? false) : null,
    update: ctx.remoteUpdates.runnerView(token.id, hello),
    updateQueued: await ctx.updateQueue.view(token.id),
    backgroundTasks: ctx.background?.taskCount(token.id) ?? 0,
  };
}

/** 러너의 project.check — 쓸 수 없는 자리면 400 VALIDATION(details.reason 은 러너의 사유) */
async function checkPlaceOf(
  ctx: Pick<RunnerOpsContext, "runners">,
  tokenId: string,
  place: { rootId: string; relPath: string },
) {
  const check = await askRunner(ctx.runners, (api) => api.projectCheck(tokenId, place));
  if (!check.ok)
    throw apiError("VALIDATION", `project check failed: ${check.reason}`, {
      field: "relPath",
      reason: check.reason,
    });
  return check;
}

/** 프로젝트 더하기 — 러너에 project.check 를 먼저 묻는다(붙어 있지 않으면 503) */
export async function addRunnerProject(
  ctx: RunnerOpsContext,
  tokenId: string,
  body: CreateRunnerProjectBody,
  userId: string,
): Promise<RunnerProject> {
  return ctx.db.section(async () => {
    await activeRunnerOf(ctx, tokenId);
    await assertSelectableRoot(ctx, tokenId, body.rootId, "VALIDATION");
    const check = await checkPlaceOf(ctx, tokenId, body);
    const rootLabel = (await rootsOf(ctx, tokenId)).find((r) => r.id === body.rootId)?.label;
    const row = await createProject(ctx.db, {
      workspaceId: ctx.workspaceId,
      runnerTokenId: tokenId,
      rootId: body.rootId,
      relPath: body.relPath,
      ...(body.label === undefined ? {} : { label: body.label }),
      ...(rootLabel === undefined ? {} : { rootLabel }),
      createdBy: userId,
      isGit: check.isGitTop ?? false,
    });
    ctx.logger.info({ runnerId: tokenId, projectId: row.id, rootId: row.rootId }, "runner project added");
    await connectionsChangedOf(ctx)();
    return apiProjectOf(ctx, row);
  });
}

export async function renameRunnerProject(
  ctx: RunnerOpsContext,
  id: string,
  label: string,
): Promise<RunnerProject> {
  const renamed = await renameProject(ctx.db, { workspaceId: ctx.workspaceId, id, label });
  await connectionsChangedOf(ctx)();
  return apiProjectOf(ctx, renamed);
}

/** 러너에 묻는 서비스 호출 — 어댑터 오류를 API 오류로(askRunner 와 같은 규칙) */
const viaRunnerOf =
  (ctx: Pick<RunnerOpsContext, "runners">) =>
  <T>(fn: () => Promise<T>): Promise<T> =>
    askRunner(ctx.runners, () => fn());

export async function addRunnerWorktree(
  ctx: RunnerOpsContext,
  parent: RunnerProjectRow,
  body: CreateWorktreeBody,
  userId: string,
): Promise<RunnerProject> {
  return ctx.db.section(async () => {
    await activeRunnerOf(ctx, parent.runnerTokenId);
    const row = await createWorktreeProject(
      ctx.db,
      ctx.runners,
      {
        workspaceId: ctx.workspaceId,
        parentId: parent.id,
        label: body.label,
        ...(body.branch === undefined ? {} : { branch: body.branch }),
        ...(body.location === undefined ? {} : { location: body.location }),
        createdBy: userId,
      },
      viaRunnerOf(ctx),
    );
    ctx.logger.info(
      { projectId: row.id, parentId: parent.id, rootId: row.rootId },
      "runner worktree created",
    );
    await connectionsChangedOf(ctx)();
    return apiProjectOf(ctx, row);
  });
}

export async function archiveRunnerProjectAndNotify(
  ctx: RunnerOpsContext,
  id: string,
  keepFolder: boolean,
): Promise<RunnerProject> {
  return ctx.db.section(async () => {
    try {
      const archived = await archiveRunnerProject(
        ctx.db,
        ctx.runners,
        { workspaceId: ctx.workspaceId, id, ...(keepFolder ? { keepFolder: true } : {}) },
        viaRunnerOf(ctx),
      );
      await connectionsChangedOf(ctx)();
      return await apiProjectOf(ctx, archived);
    } catch (err) {
      // 정리 실패 사유가 그 줄에 남았다 — 열린 「연결」 탭이 다시 받게
      await connectionsChangedOf(ctx)();
      throw err;
    }
  });
}

/**
 * 원격 업데이트 시작(원격 업데이트 스펙 U3·U7·U9) — 웹 「업데이트」와 업데이트 대기(T16)가 같은 함수. 붙어 있고(503), 능력이 있고 켜져
 * 있고(409), npm latest 를 알고(503), 지금보다 높을 때만. 진행 중이면 409. 러너의 곧바른 거절(런 중·꺼짐 등)은 409 와 그 사유
 */
export async function startRunnerUpdate(
  ctx: RunnerOpsContext,
  id: string,
  userId: string | null,
): Promise<RemoteUpdateProgress> {
  return ctx.db.section(async () => {
    const row = await runnerRowOf(ctx, id);
    if (row.revokedAt !== null) throw apiError("CONFLICT", "runner token is revoked");
    const target = await updateTarget(ctx, id);
    const key = runnerUpdateKey(id);
    const { view, startedAt } = ctx.remoteUpdates.begin(key, {
      targetVersion: target.latest,
      deadlineMs: RUNNER_UPDATE_DEADLINE_MS,
    });
    ctx.logger.info(
      { userId, runnerId: id, from: target.from, to: target.latest },
      "runner remote update requested",
    );
    await sendUpdate({
      updates: ctx.remoteUpdates,
      key,
      startedAt,
      send: () => askRunner(ctx.runners, (api) => api.runnerUpdate(id, target.latest)),
      onLate: connectionsChangedOf(ctx),
    });
    await connectionsChangedOf(ctx)();
    return view;
  });
}

/** 올릴 판 — 붙어 있고 지원하고 켜져 있고 latest 가 지금보다 높을 때만(아니면 그 사유의 오류) */
export async function updateTarget(
  ctx: Pick<RunnerOpsContext, "runners" | "latest">,
  id: string,
): Promise<{ from: string; latest: string }> {
  const hello = liveRunner(ctx.runners, id);
  const support = runnerSupport((c) => ctx.runners?.hasCapability(id, c) ?? false);
  if (support === "unsupported")
    throw apiError(
      "CONFLICT",
      "이 러너 버전은 원격 업데이트를 지원하지 않습니다. 그 컴퓨터에서 npm i -g @dodok/runner@latest를 실행하세요",
      { reason: "unsupported" },
    );
  if (support === "off")
    throw apiError("CONFLICT", "이 머신에서 원격 업데이트를 껐습니다", { reason: "disabled" });
  const latest = await released(() => ctx.latest.get());
  if (latest === null)
    throw apiError("ADAPTER_UNAVAILABLE", "npm 레지스트리에 연결할 수 없어 최신 버전을 알 수 없습니다");
  if (!(compareVersions(latest, hello.runnerVersion) > 0))
    throw apiError("CONFLICT", "이미 최신 버전입니다", { reason: "invalid_version" });
  return { from: hello.runnerVersion, latest };
}

const RunnerParams = z.object({ id: Id });
const ProjectParams = z.object({ id: Id });

/** 목록에 없거나 쓸 수 없다고 보고된 루트는 null — 화면의 「루트 없음」 */
function rootLabelOf(roots: readonly RunnerRootView[], rootId: string): string | null {
  const root = roots.find((r) => r.id === rootId);
  return root && isSelectableRoot(root) ? root.label : null;
}

function toApiProject(
  row: RunnerProjectRow,
  roots: readonly RunnerRootView[],
  agentCounts: ReadonlyMap<string, number>,
): RunnerProject {
  return {
    id: row.id,
    runnerId: row.runnerTokenId,
    rootId: row.rootId,
    rootLabel: rootLabelOf(roots, row.rootId),
    relPath: row.relPath,
    label: row.label,
    agentCount: agentCounts.get(row.id) ?? 0,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    parentProjectId: row.parentProjectId,
    branch: row.branch,
    isGit: row.isGit,
    cleanupIssue: row.origin === "board" ? null : row.worktreeCleanup,
    pathIssue: row.pathIssue,
    board: row.origin === "board",
  };
}

export function registerRunnerAdminRoutes(fastify: FastifyInstance, ctx: RunnerAdminRouteContext): void {
  const session = requireSession(ctx);
  // 둘러보기는 사람 머신에 요청을 보낸다 — REST 상한(requireSession 이 먼저 부른다) 위에 사용자당 한 번 더
  const browseLimiter = new KeyedLimiter({ perMin: ctx.limits.runnerBrowsePerMin, now: ctx.now });
  const browseLimit = async (request: FastifyRequest): Promise<void> => {
    if (browseLimiter.take(sessionUser(request).id)) return;
    recordRateLimit(ctx.ops, request);
    throw apiError("RATE_LIMITED", "둘러보기 요청이 너무 많습니다");
  };

  const connectionsChanged = connectionsChangedOf(ctx);
  const runnerRow = async (id: string) => runnerRowOf(ctx, id);
  const activeRunner = async (id: string) => activeRunnerOf(ctx, id);
  const projectOr404 = async (id: string): Promise<RunnerProjectRow> => {
    const row = await getProject(ctx.db, ctx.workspaceId, id);
    if (!row) throw apiError("NOT_FOUND", "runner project not found");
    return row;
  };
  /** 이 요청의 사람이 그 러너(주인)를 다룰 수 있는가 — 없는 러너는 먼저 404 */
  const owns = (request: FastifyRequest, ownerUserId: string | null) => {
    const user = sessionUser(request);
    return { role: user.role, ownsConnection: isOwner(ownerUserId, user.id) };
  };
  const manageRunner = async (request: FastifyRequest, id: string) => {
    const row = await runnerRow(id);
    authorizeRunnerManage(owns(request, row.ownerUserId));
    return row;
  };
  /** 프로젝트는 자기가 있는 러너의 주인을 따른다 */
  const manageProject = async (request: FastifyRequest, id: string): Promise<RunnerProjectRow> => {
    const project = await projectOr404(id);
    authorizeRunnerManage(owns(request, (await runnerRow(project.runnerTokenId)).ownerUserId));
    return project;
  };
  /** 둘러보기 — 상한은 판정을 지난 요청만 센다(거절된 요청이 버킷을 쓰지 않게) */
  const browseGuard = async (request: FastifyRequest): Promise<void> => {
    const { id } = parseParams(RunnerParams, request.params);
    await ctx.db.section(() => manageRunner(request, id));
  };
  const apiProject = async (row: RunnerProjectRow): Promise<RunnerProject> => apiProjectOf(ctx, row);
  const checkPlace = (tokenId: string, place: { rootId: string; relPath: string }) =>
    checkPlaceOf(ctx, tokenId, place);

  /** member 는 자기 러너만(루트·프로그램은 그 머신의 사정이다), admin 이상은 모두 */
  fastify.get(
    "/api/v1/orgs/:orgSlug/runners",
    { preHandler: session },
    inSection(ctx.db, async (request): Promise<{ runners: RunnerSummary[] }> => {
      const user = sessionUser(request);
      const projectCounts = await activeProjectCounts(ctx.db, ctx.workspaceId);
      // 레지스트리를 기다리지 않는다(리뷰 L2) — 쥔 값이 없거나 낡았으면 뒤에서 묻고, 값이 바뀌면 연결 변경으로 웹이 다시 받는다. 한 번도
      // 묻지 않았으면 latestVersion 없이 답한다(웹은 판 줄을 숨긴다)
      const peeked = ctx.latest.peek();
      if (!peeked.fresh)
        void ctx.db.detached(async () => {
          if ((await ctx.latest.get()) !== peeked.value) await ctx.db.section(connectionsChanged);
        });
      const latestVersion = peeked.value;
      return {
        runners: await mapAsync(
          (await listRunnerTokens(ctx.db, ctx.workspaceId, new Set())).filter((token) =>
            canReadConnection(user, token.ownerUserId),
          ),
          async (token) => runnerSummaryOf(ctx, token, projectCounts.get(token.id) ?? 0, latestVersion),
        ),
      };
    }),
  );

  /**
   * 원격 업데이트(원격 업데이트 스펙 U3·U7·U9) — 그 러너의 주인·admin 이상. 붙어 있고(503), 능력이 있고 켜져 있고(409), npm latest 를 알고
   * (503 「최신을 알 수 없음」), 지금보다 높을 때만. 진행 중이면 409(Review Focus 4). 러너의 곧바른 거절(런 중·꺼짐 등)은 409 와 그 사유,
   * 받아들여지면 202 — 다시 붙으면 끝, 상한 3분
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runners/:id/update",
    { preHandler: session },
    inSection(ctx.db, async (request, reply): Promise<RemoteUpdateStarted> => {
      const { id } = parseParams(RunnerParams, request.params);
      await manageRunner(request, id);
      const view = await startRunnerUpdate(ctx, id, sessionUser(request).id);
      return reply.status(202).send({ update: view });
    }),
  );

  /**
   * 원격 다시 시작(러너 다시 시작 스펙 4.3) — 그 러너의 주인·admin 이상(업데이트와 같은 정책). 폐기했으면 409, 붙어 있지 않으면 503,
   * 능력 remoteRestart 가 없으면 409 unsupported(러너에 보내지 않는다). 러너가 설정 검사를 끝내고 답할 때까지 기다린다 — 거절(런 중·
   * 검사 실패 등)은 409 와 그 사유·글. 받아들이면(ok) 러너는 그 답을 보낸 뒤 스스로 다시 띄우므로, 그 러너가 다시 hello 할 때까지
   * (RUNNER_RESTART_RECONNECT_TIMEOUT_MS) 더 기다린다 — 다른 bootId 면 새 프로세스라 200 ok, 같은 bootId 면 다시 띄우기(서비스 다시
   * 시작)가 실패해 지금 프로세스가 다시 붙은 것이라 409 failed, 상한 안에 안 붙으면 504. 운영 사건은 남기지 않는다
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runners/:id/restart",
    { preHandler: session },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(RunnerParams, request.params);
      const row = await manageRunner(request, id);
      if (row.revokedAt !== null) throw apiError("CONFLICT", "runner token is revoked");
      liveRunner(ctx.runners, id);
      if (runnerRestartSupport((c) => ctx.runners?.hasCapability(id, c) ?? false) === "unsupported")
        throw apiError(
          "CONFLICT",
          "이 러너 버전은 원격 다시 시작을 지원하지 않습니다. 러너를 업데이트하세요",
          {
            reason: "unsupported",
          },
        );
      ctx.logger.info({ userId: sessionUser(request).id, runnerId: id }, "runner remote restart requested");
      const runners = ctx.runners;
      if (!runners) throw apiError("ADAPTER_UNAVAILABLE", "runner adapter not configured");
      const before = runners.runnerBootId(id);
      // 504 는 두 갈래다 — ack 시간 초과와 다시 붙기 대기 시간 초과. 화면이 글을 그대로 보이므로 둘 다 한국어로 싣는다(어댑터 공용
      // 문구는 영어 그대로 둔다)
      const result = await askRunner(runners, (api) => api.runnerRestart(id)).catch((err: unknown) => {
        if (err instanceof HttpError && err.body.code === "TIMEOUT")
          throw apiError("TIMEOUT", "러너가 다시 시작 요청에 답하지 않았습니다");
        throw err;
      });
      if (!result.ok)
        throw apiError("CONFLICT", result.message ?? `다시 시작하지 않았습니다(${result.reason})`, {
          reason: result.reason,
        });
      // ok 는 러너가 다시 띄우기 전에 보낸다 — 그 뒤의 실패는 ack 로 오지 않으므로 다시 붙은 프로세스로 가른다. bootId 를 싣지 않는 러너는
      // 가를 수 없어 다시 붙으면 성공으로 본다(능력 remoteRestart 를 내는 러너는 늘 싣는다)
      const next = await released(() => runners.nextHello(id, RUNNER_RESTART_RECONNECT_TIMEOUT_MS));
      if (!next) throw apiError("TIMEOUT", "다시 시작을 요청했지만 아직 다시 연결되지 않았습니다");
      if (before !== null && next.bootId === before) {
        ctx.logger.warn({ runnerId: id }, "runner remote restart failed — the same process reconnected");
        throw apiError(
          "CONFLICT",
          "다시 시작하지 못해 현재 러너로 다시 연결했습니다. 그 컴퓨터의 러너 로그를 확인하세요",
          { reason: "failed" },
        );
      }
      return { ok: true as const };
    }),
  );

  /** 「업데이트 대기」 취소(러너 봇 2부 스펙 T16) — 그 러너의 주인·admin 이상. 대기가 없으면 404 */
  fastify.delete(
    "/api/v1/orgs/:orgSlug/runners/:id/update-queue",
    { preHandler: session },
    inSection(ctx.db, async (request, reply) => {
      const { id } = parseParams(RunnerParams, request.params);
      await manageRunner(request, id);
      if (!(await ctx.updateQueue.cancel(id))) throw apiError("NOT_FOUND", "no queued update");
      ctx.logger.info({ userId: sessionUser(request).id, runnerId: id }, "queued runner update cancelled");
      return reply.status(204).send();
    }),
  );

  /**
   * 디렉터리 둘러보기 — 러너 fs.list 그대로. 운영 로그 한 줄은 누가·어느 러너·루트 id 만 남긴다 — relPath 는 머신의 디렉터리 구조라
   * 싣지 않는다(스펙 6장, 요청 줄의 쿼리는 logger.ts redactUrl 이 가린다)
   */
  fastify.get(
    "/api/v1/orgs/:orgSlug/runners/:id/fs",
    { preHandler: [session, browseGuard, browseLimit] },
    inSection(ctx.db, async (request): Promise<RunnerFsListing> => {
      const { id } = parseParams(RunnerParams, request.params);
      const { rootId, relPath } = parseQuery(RunnerFsQuery, request.query);
      ctx.logger.info({ userId: sessionUser(request).id, runnerId: id, rootId }, "runner fs browse");
      await assertSelectableRoot(ctx, id, rootId, "NOT_FOUND");
      const result = await askRunner(ctx.runners, (api) => api.fsList(id, { rootId, relPath }));
      if (result.ok) return { entries: result.entries, truncated: result.truncated };
      if (result.code === "FORBIDDEN") throw apiError("FORBIDDEN", "this runner does not allow browsing");
      throw apiError("NOT_FOUND", "directory not found");
    }),
  );

  fastify.get(
    "/api/v1/orgs/:orgSlug/runners/:id/projects",
    { preHandler: session },
    inSection(ctx.db, async (request): Promise<{ projects: RunnerProject[] }> => {
      const { id } = parseParams(RunnerParams, request.params);
      await manageRunner(request, id);
      ctx.db.detached(() => void ctx.paths.check(id));
      const rows = await listProjects(ctx.db, id);
      const counts = await activeAgentCounts(
        ctx.db,
        rows.map((r) => r.id),
      );
      const roots = await rootsOf(ctx, id);
      return { projects: rows.map((row) => toApiProject(row, roots, counts)) };
    }),
  );

  /** 프로젝트 더하기 — 러너에 project.check 를 먼저 묻는다(붙어 있지 않으면 503) */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runners/:id/projects",
    { preHandler: session },
    inSection(ctx.db, async (request, reply) => {
      const { id } = parseParams(RunnerParams, request.params);
      await manageRunner(request, id);
      const body = parseBody(CreateRunnerProjectBody, request.body);
      const project = await addRunnerProject(ctx, id, body, sessionUser(request).id);
      return reply.code(201).send({ project });
    }),
  );

  fastify.patch(
    "/api/v1/orgs/:orgSlug/runner-projects/:id",
    { preHandler: session },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ProjectParams, request.params);
      await manageProject(request, id);
      const { label } = parseBody(RenameRunnerProjectBody, request.body);
      return { project: await renameRunnerProject(ctx, id, label) };
    }),
  );

  /**
   * 워크트리 만들기(워크트리 스펙 5.4) — 부모(git 저장소 프로젝트)를 다룰 수 있는 사람(W10), 폐기하지 않은 러너. 러너에
   * worktree.create 를 묻고 성공해야 행을 만든다. 실패면 400(details.reason 은 러너 사유), 끊김·같은 자리면 409
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runner-projects/:id/worktrees",
    { preHandler: session },
    inSection(ctx.db, async (request, reply) => {
      const { id } = parseParams(ProjectParams, request.params);
      const parent = await manageProject(request, id);
      const body = parseBody(CreateWorktreeBody, request.body);
      const project = await addRunnerWorktree(ctx, parent, body, sessionUser(request).id);
      return reply.code(201).send({ project });
    }),
  );

  /**
   * 보관 — 일반 프로젝트는 목록 정리일 뿐 이미 있는 에이전트는 남고 런도 돈다(스펙 8장). 워크트리는 러너가 폴더를 지워야 보관한다(W7),
   * 본문 { keepFolder: true } 면 묻지 않고 행만(W12). 정리 실패는 409 details.reason, 그 줄의 cleanupIssue 로 남는다
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runner-projects/:id/archive",
    { preHandler: session },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ProjectParams, request.params);
      await manageProject(request, id);
      const body = parseBody(ArchiveRunnerProjectBody, request.body ?? {});
      return { project: await archiveRunnerProjectAndNotify(ctx, id, body.keepFolder === true) };
    }),
  );

  /** 목록에서 지우기(비활성 항목 숨김 스펙 4.3) — 그 러너의 주인·admin 이상(보관과 같다). 보관한 프로젝트만(살아 있으면 409) */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runner-projects/:id/hide",
    { preHandler: session },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ProjectParams, request.params);
      await manageProject(request, id);
      await hideProject(ctx.db, ctx.workspaceId, id);
      await connectionsChanged();
      return { ok: true };
    }),
  );

  /** 그 러너의 보관한 프로젝트 모두 지우기 */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runners/:id/projects/hide-inactive",
    { preHandler: session },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(RunnerParams, request.params);
      await manageRunner(request, id);
      const hidden = await hideArchivedProjects(ctx.db, ctx.workspaceId, id);
      if (hidden > 0) await connectionsChanged();
      return { hidden };
    }),
  );

  /** 위치 변경 — 옮긴 폴더를 다시 고른다. 러너의 project.check 를 지나야 하고, 기다리는 사이 바뀐 것은 저장할 때 다시 본다 */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runner-projects/:id/relocate",
    { preHandler: session, config: { orgOnly: true } },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ProjectParams, request.params);
      const place = parseBody(RelocateRunnerProjectBody, request.body);
      const project = await manageProject(request, id);
      const byUserId = sessionUser(request).id;
      await assertRelocatable(ctx.db, project, byUserId);
      await activeRunner(project.runnerTokenId);
      await assertSelectableRoot(ctx, project.runnerTokenId, place.rootId, "VALIDATION");
      const check = await checkPlace(project.runnerTokenId, place);
      const row = await relocateProject(ctx.db, {
        workspaceId: ctx.workspaceId,
        id,
        ...place,
        byUserId,
        isGit: check.isGitTop ?? false,
      });
      ctx.logger.info({ projectId: id, rootId: place.rootId }, "runner project relocated");
      await connectionsChanged();
      return { project: await apiProject(row) };
    }),
  );

  /** 확인 — 그 러너의 project.check 결과 그대로(쓸 수 없는 자리도 200 — ok:false 와 사유) */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runner-projects/:id/check",
    { preHandler: session },
    inSection(ctx.db, async (request): Promise<RunnerProjectCheck> => {
      const { id } = parseParams(ProjectParams, request.params);
      const project = await manageProject(request, id);
      const check = await askRunner(ctx.runners, (api) =>
        api.projectCheck(project.runnerTokenId, { rootId: project.rootId, relPath: project.relPath }),
      );
      if (
        await savePathIssue(
          ctx.db,
          project,
          check.ok || check.reason === "root_missing" ? null : check.reason,
          new Date(),
        )
      )
        await connectionsChanged();
      // git 여부를 갱신한다(W14) — 워크트리 행은 언제나 거짓(워크트리 안의 워크트리 막기)
      if (check.ok && project.parentProjectId === null) {
        const isGit = check.isGitTop ?? false;
        if (isGit !== project.isGit) {
          await setProjectIsGit(ctx.db, project.id, isGit);
          await connectionsChanged();
        }
      }
      return check;
    }),
  );

  /**
   * 다른 러너로 옮기기(계획 판정 PR8) — 옮길 러너가 붙어 있고, 그 프로젝트의 보관 안 된 에이전트가 모두 그 러너의 천장 안이고(태스크
   * 4 리뷰 L1 — 아니면 옮긴 뒤 런마다 RUNNER_CEILING 카드다. 사람이 에이전트를 먼저 낮추고 옮긴다), 같은 자리가 그 러너의
   * project.check 를 지날 때만. 천장 밖이면 400 VALIDATION details { field: "runnerId", agentIds, item(첫 에이전트의 항목) } — 아무것도
   * 옮기지 않는다
   */
  fastify.post(
    "/api/v1/orgs/:orgSlug/runner-projects/:id/move",
    { preHandler: session },
    inSection(ctx.db, async (request) => {
      const { id } = parseParams(ProjectParams, request.params);
      const { runnerId } = parseBody(MoveRunnerProjectBody, request.body);
      const project = await projectOr404(id);
      const from = await runnerRow(project.runnerTokenId);
      const to = await runnerRow(runnerId);
      const userId = sessionUser(request).id;
      // 남의 러너로 밀어 넣으면 남의 컴퓨터가 일을 떠맡는다 — 두 러너가 다 자기 것이거나 admin 이상(스펙 5.2)
      authorizeProjectMove(
        sessionUser(request).role,
        isOwner(from.ownerUserId, userId) && isOwner(to.ownerUserId, userId),
      );
      await assertMovable(ctx.db, project);
      if (project.runnerTokenId === runnerId) return { project: await apiProject(project) };
      await activeRunner(runnerId);
      const target = liveRunner(ctx.runners, runnerId);
      const misses = (await activeProjectAgents(ctx.db, id)).flatMap((agent) => {
        const item =
          agent.program === null
            ? null
            : ceilingMiss(
                target,
                agent.program,
                {
                  ...(agent.permissionMode === null ? {} : { permissionMode: agent.permissionMode }),
                  ...(agent.allowOutsideWorkdir ? { allowOutsideWorkdir: true } : {}),
                },
                { requireAvailable: true },
              );
        return item ? [{ agentId: agent.id, item }] : [];
      });
      const first = misses[0];
      if (first)
        throw apiError(
          "VALIDATION",
          `이동할 러너의 설정이 이 프로젝트의 에이전트를 허용하지 않습니다(${first.item})`,
          {
            field: "runnerId",
            agentIds: misses.map((m) => m.agentId),
            item: first.item,
          },
        );
      await assertSelectableRoot(ctx, runnerId, project.rootId, "VALIDATION");
      await checkPlace(runnerId, project);
      const { project: moved, agentIds } = await moveProject(ctx.db, {
        workspaceId: ctx.workspaceId,
        id,
        runnerTokenId: runnerId,
      });
      ctx.logger.info(
        { projectId: id, from: project.runnerTokenId, to: runnerId, agents: agentIds.length },
        "runner project moved",
      );
      // 에이전트 응답의 runner(묶인 러너 라벨)가 바뀌었다
      if (agentIds.length > 0) await ctx.bus.emit("agents.changed", {});
      await connectionsChanged();
      return { project: await apiProject(moved) };
    }),
  );
}
