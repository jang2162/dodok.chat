import { z } from "zod";
import { Id, IsoDateTime } from "../common";
import {
  RunnerCapability,
  RunnerFsEntry,
  RunnerProgramStatus,
  ProjectPathIssue,
  RunnerProjectCheckResult,
  RunnerProjectRef,
  RunnerRelPath,
  RunnerRootId,
  RunnerSettingsRootStatus,
} from "../runner";
import { RemoteUpdateProgress, RemoteUpdateSupport } from "../setup";

// 「러너」 탭 REST(러너 일반화 스펙 5·6·7장) — admin 이상. 러너는 runner_tokens 행 하나다. 연결 상태·hello 내용은 서버 메모리에만
// 있어(스펙 5장) 끊긴 러너는 「마지막으로 알린」 값 없이 null·빈 목록으로 온다

/**
 * 러너 루트 하나의 쓸 수 있음 — 앱 설정 러너는 마지막 보고의 판정(RunnerSettingsRootStatus), 보고가 없거나(꺼짐·아직 답 없음) 보고에
 * 없는 루트는 unchecked. 고를 수 없는 것은 missing·not_directory·outside_ceiling 뿐이다 — unchecked 는 런마다 러너가 판정한다
 */
export const RunnerRootState = z.enum([...RunnerSettingsRootStatus.options, "unchecked"]);
export type RunnerRootState = z.infer<typeof RunnerRootState>;

/** 프로젝트를 둘 루트로 고를 수 있는가 — status 가 없으면(옛 서버) 고를 수 있다 */
export const isSelectableRoot = (root: { status?: RunnerRootState }): boolean =>
  root.status === undefined || root.status === "ok" || root.status === "unchecked";

/**
 * GET /api/v1/runners 의 러너 하나 — 끊겼으면 runnerVersion·browse 가 null, programs·capabilities 가 빈 목록. roots 는 앱 설정 러너면
 * 서버에 저장된 설정의 루트(끊겼어도 unchecked 로), 옛 러너면 붙어 있을 때 hello 의 루트(끊겼으면 빈 목록)
 */
export const RunnerSummary = z.object({
  id: Id,
  label: z.string(),
  connected: z.boolean(),
  revoked: z.boolean(),
  runnerVersion: z.string().nullable(),
  browse: z.boolean().nullable(),
  roots: z.array(z.object({ id: RunnerRootId, label: z.string(), status: RunnerRootState.optional() })),
  programs: z.array(RunnerProgramStatus),
  /** 붙은 러너가 hello 로 알린 능력(워크트리 스펙 5.2 — worktrees 가 없으면 웹이 워크트리 만들기를 잠근다). 끊겼으면 빈 목록 */
  capabilities: z.array(RunnerCapability),
  /** 보관하지 않은 프로젝트 수 */
  projectCount: z.int().min(0),
  /** npm `@dodok/runner` 의 latest(서버 1시간 캐시, 원격 업데이트 스펙 U2). 레지스트리에 닿지 않으면 null — 「최신을 알 수 없음」 */
  latestVersion: z.string().nullable().optional(),
  /** 붙은 러너의 원격 업데이트(U1·U8). 끊겼으면 null */
  remoteUpdate: RemoteUpdateSupport.nullable().optional(),
  /** 붙은 러너의 원격 다시 시작(러너 다시 시작 스펙 4.1) — 능력 remoteRestart 가 없으면 unsupported. 끊겼으면 null, 옛 서버는 싣지 않는다 */
  restart: z.enum(["on", "unsupported"]).nullable().optional(),
  /** 서버가 쥔 업데이트 진행(U9). 없으면 null */
  update: RemoteUpdateProgress.nullable().optional(),
  /**
   * 「업데이트 대기 — 런이 끝나면 올립니다」(러너 봇 2부 스펙 T16) — 봇의 request_runner_update 가 둔 것. 그 러너의 열린 런이 모두 끝나면
   * 서버가 웹 「업데이트」와 같은 요청을 보낸다. 없으면 null
   */
  updateQueued: z.object({ requestedAt: IsoDateTime }).nullable().optional(),
  /** 그 러너가 쥔 백그라운드 작업 수(백그라운드 작업 스펙 5.6) — 업데이트 확인 「백그라운드 작업 N개가 꺼집니다」. 옛 서버는 싣지 않는다 */
  backgroundTasks: z.int().min(0).optional(),
});
export type RunnerSummary = z.infer<typeof RunnerSummary>;

/** GET /api/v1/runners/:id/fs 쿼리 — relPath 를 빼면 루트 자신 */
export const RunnerFsQuery = z.object({ rootId: RunnerRootId, relPath: RunnerRelPath.default("") });
export type RunnerFsQuery = z.infer<typeof RunnerFsQuery>;

/**
 * GET /api/v1/runners/:id/fs 응답 — 러너 fs.list 의 ok 결과. 러너가 둘러보기를 껐으면 403 FORBIDDEN, 루트·디렉터리가 없거나 루트
 * 밖이면 404 NOT_FOUND
 */
export const RunnerFsListing = z.object({ entries: z.array(RunnerFsEntry), truncated: z.boolean() });
export type RunnerFsListing = z.infer<typeof RunnerFsListing>;

/**
 * 러너 프로젝트 하나 — rootLabel 은 RunnerSummary.roots 와 같은 목록에서 온다. null 이면 「루트 없음」 — 그 루트가 목록에 없거나
 * (앱 설정에서 뺐거나, 옛 러너가 끊겼거나 그 루트를 더는 알리지 않는다) 러너가 쓸 수 없다고 보고했다(missing·not_directory·outside_ceiling)
 */
export const RunnerProject = z.object({
  id: Id,
  runnerId: Id,
  rootId: RunnerRootId,
  rootLabel: z.string().nullable(),
  relPath: RunnerRelPath,
  label: z.string(),
  /** 보관하지 않은 에이전트 수 */
  agentCount: z.int().min(0),
  archivedAt: IsoDateTime.nullable(),
  /** 워크트리면 부모 프로젝트(저장소) id — 부모의 부모는 없다(워크트리 스펙 W2) */
  parentProjectId: Id.nullable(),
  /** 워크트리면 그 브랜치 이름 */
  branch: z.string().nullable(),
  /** 저장소의 주 작업 트리 맨 위(W14) — 거짓이면 워크트리 만들기가 잠긴다 */
  isGit: z.boolean(),
  /** 마지막 워크트리 정리(보관) 시도가 실패한 사유 코드 — 화면 표시용(W12) */
  cleanupIssue: z.string().nullable(),
  /** 폴더를 쓸 수 없는 까닭 — 러너가 붙거나 이 목록을 열 때 확인한다 */
  pathIssue: ProjectPathIssue.nullable(),
  /** 현황판이 맡긴 일의 워크트리 — 항목을 닫으면 저절로 지운다 */
  board: z.boolean(),
});
export type RunnerProject = z.infer<typeof RunnerProject>;

/** POST /api/v1/runners/:id/projects — 서버가 먼저 러너에 project.check 를 묻는다(실패면 400 VALIDATION, details.reason) */
export const CreateRunnerProjectBody = z.object({
  rootId: RunnerRootId,
  relPath: RunnerRelPath,
  label: z.string().optional(),
});
export type CreateRunnerProjectBody = z.infer<typeof CreateRunnerProjectBody>;

/**
 * POST /api/v1/runner-projects/:id/worktrees — 부모(git 프로젝트) 아래 워크트리 하위 프로젝트. branch 기본 `dodok/<슬러그>`,
 * location 기본 `<부모 relPath>/.worktrees/<슬러그>`(워크트리 스펙 W3·W4·W6)
 */
export const CreateWorktreeBody = z.object({
  label: z.string(),
  branch: z.string().optional(),
  location: RunnerProjectRef.optional(),
});
export type CreateWorktreeBody = z.infer<typeof CreateWorktreeBody>;

/** POST /api/v1/runner-projects/:id/archive 본문(선택) — keepFolder 면 러너에 묻지 않고 행만 보관한다(W12) */
export const ArchiveRunnerProjectBody = z.object({ keepFolder: z.literal(true).optional() });
export type ArchiveRunnerProjectBody = z.infer<typeof ArchiveRunnerProjectBody>;

/** PATCH /api/v1/runner-projects/:id */
export const RenameRunnerProjectBody = z.object({ label: z.string() });
export type RenameRunnerProjectBody = z.infer<typeof RenameRunnerProjectBody>;

/**
 * POST /api/v1/runner-projects/:id/move — 옮길 러너가 붙어 있고 같은 rootId·relPath 가 그 러너의 project.check 를 지날 때만.
 * 프로젝트의 에이전트가 함께 가고 그 에이전트들의 러너 세션 id 를 비운다(세션 전사는 옛 머신에 있다 — 스펙 5장)
 */
export const MoveRunnerProjectBody = z.object({ runnerId: Id });
export type MoveRunnerProjectBody = z.infer<typeof MoveRunnerProjectBody>;

/** POST /api/v1/orgs/:orgSlug/runner-projects/:id/relocate — 같은 러너의 다른 폴더로. 에이전트의 러너 세션은 새로 연다 */
export const RelocateRunnerProjectBody = z.object({ rootId: RunnerRootId, relPath: RunnerRelPath }).strict();
export type RelocateRunnerProjectBody = z.infer<typeof RelocateRunnerProjectBody>;

/** POST /api/v1/runner-projects/:id/check 응답 — 러너 project.check 결과 그대로 */
export const RunnerProjectCheck = RunnerProjectCheckResult;
export type RunnerProjectCheck = z.infer<typeof RunnerProjectCheck>;
