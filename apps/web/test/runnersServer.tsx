import type {
  RunnerFsListing,
  RunnerProgramStatus,
  RunnerProject,
  RunnerProjectCheck,
  RunnerSummary,
} from "@dodok/shared";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { createAppRouter } from "@/app/router";
import { AppUI } from "@/ui/AppUI";
import { shellGet } from "./shellApi";

/** 「러너」 탭·러너 에이전트 만들기 시험의 가짜 서버 조각 — 러너·프로젝트·둘러보기 REST(러너 일반화 태스크 4 보고 1절의 꼴) */

type Reply = Response | Promise<Response>;
export const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
export const apiErr = (status: number, code: string, message: string, details?: Record<string, unknown>) =>
  json(status, { code, message, ...(details ? { details } : {}) });

export const runnerId = (n: number) => `0190c000-0000-7000-8000-${String(n).padStart(12, "0")}`;
export const projectId = (n: number) => `0190d000-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** Claude Code — 설치·로그인됨, 상한 acceptEdits·도구 상한 없음 */
export function programOf(over: Partial<RunnerProgramStatus> = {}): RunnerProgramStatus {
  return {
    program: "claude",
    available: true,
    version: "2.1.283",
    auth: "ok",
    capabilities: ["serverSessionIds", "approvals"],
    ceiling: { maxPermissionMode: "acceptEdits", allowedToolsCeiling: null },
    ...over,
  };
}

/** 붙은 러너 — 루트 둘(src·work), Claude Code 하나, 둘러보기 켜짐 */
export function runnerOf(n: number, over: Partial<RunnerSummary> = {}): RunnerSummary {
  const connected = over.connected ?? true;
  return {
    id: runnerId(n),
    label: `러너-${n}`,
    connected,
    revoked: false,
    runnerVersion: connected ? "0.2.0" : null,
    browse: connected ? true : null,
    roots: connected
      ? [
          { id: "src", label: "내 저장소들" },
          { id: "work", label: "회사" },
        ]
      : [],
    programs: connected ? [programOf()] : [],
    capabilities: connected ? ["threads", "interrupt", "approvals", "attachments", "worktrees"] : [],
    projectCount: 0,
    ...over,
  };
}

export function projectOf(n: number, over: Partial<RunnerProject> = {}): RunnerProject {
  return {
    id: projectId(n),
    runnerId: runnerId(1),
    rootId: "src",
    rootLabel: "내 저장소들",
    relPath: `app${n}`,
    label: `app${n}`,
    agentCount: 0,
    archivedAt: null,
    parentProjectId: null,
    branch: null,
    isGit: false,
    cleanupIssue: null,
    pathIssue: null,
    board: false,
    ...over,
  };
}

export type RunnerCall = { method: string; url: string; body: unknown };

/**
 * 러너 REST 를 처리하는 가짜 서버 조각 — 다른 가짜 서버(test/agentsPage 의 stubServer)의 `extra` 로 넘기거나 혼자 쓴다. 처리하지 않는
 * 요청이면 undefined. 프로젝트는 서버 상태로 들고 더하기·이름 바꾸기·보관·옮기기가 고친다
 */
export function runnersRoutes(
  opts: {
    runners?: RunnerSummary[];
    projects?: RunnerProject[];
    /** GET /runners/:id/fs — 기본은 빈 목록 */
    fs?: (runnerId: string, rootId: string, relPath: string) => Reply;
    /** POST /runners/:id/projects — 기본은 201 과 받은 본문으로 만든 프로젝트 */
    create?: (runnerId: string, body: Record<string, unknown>) => Reply | undefined;
    check?: (id: string) => Reply;
    move?: (id: string, body: Record<string, unknown>) => Reply | undefined;
  } = {},
) {
  const runners = opts.runners ?? [runnerOf(1)];
  const projects = [...(opts.projects ?? [])];
  const calls: RunnerCall[] = [];
  let seq = 100;
  const handle = (method: string, url: string, body: unknown): Reply | undefined => {
    if (!url.startsWith("/api/v1/orgs/default/runner")) return undefined;
    calls.push({ method, url, body });
    if (method === "GET" && url === "/api/v1/orgs/default/runners") return json(200, { runners });
    const fs = /^\/api\/v1\/orgs\/default\/runners\/([^/]+)\/fs\?rootId=([^&]*)&relPath=(.*)$/.exec(url);
    if (method === "GET" && fs) {
      const [, id = "", root = "", rel = ""] = fs;
      return (opts.fs ?? (() => json(200, { entries: [], truncated: false } satisfies RunnerFsListing)))(
        id,
        decodeURIComponent(root),
        decodeURIComponent(rel),
      );
    }
    const list = /^\/api\/v1\/orgs\/default\/runners\/([^/]+)\/projects$/.exec(url);
    if (list && method === "GET")
      return json(200, { projects: projects.filter((p) => p.runnerId === list[1]) });
    if (list && method === "POST") {
      const b = body as Record<string, unknown>;
      const custom = opts.create?.(list[1] ?? "", b);
      if (custom) return custom;
      const relPath = String(b.relPath);
      seq += 1;
      const project = projectOf(seq, {
        runnerId: list[1] ?? "",
        rootId: String(b.rootId),
        rootLabel: runners.find((r) => r.id === list[1])?.roots.find((r) => r.id === b.rootId)?.label ?? null,
        relPath,
        label: typeof b.label === "string" ? b.label : relPath.split("/").at(-1) || "root",
      });
      projects.push(project);
      return json(201, { project });
    }
    // 목록에서 지우기(비활성 항목 숨김 스펙 4.3) — 서버 실물처럼 지운 프로젝트는 목록 응답에서 빠진다
    const hideAll = /^\/api\/v1\/orgs\/default\/runners\/([^/]+)\/projects\/hide-inactive$/.exec(url);
    if (hideAll && method === "POST") {
      const gone = projects.filter((p) => p.runnerId === hideAll[1] && p.archivedAt !== null);
      for (const p of gone) projects.splice(projects.indexOf(p), 1);
      return json(200, { hidden: gone.length });
    }
    const hideOne = /^\/api\/v1\/orgs\/default\/runner-projects\/([^/]+)\/hide$/.exec(url);
    if (hideOne && method === "POST") {
      const i = projects.findIndex((p) => p.id === hideOne[1]);
      if (i < 0) return json(404, { code: "NOT_FOUND", message: "project not found" });
      projects.splice(i, 1);
      return json(200, { ok: true });
    }
    const one = /^\/api\/v1\/orgs\/default\/runner-projects\/([^/]+)(?:\/(archive|check|move))?$/.exec(url);
    if (one) {
      const [, id = "", action] = one;
      const i = projects.findIndex((p) => p.id === id);
      const current = projects[i];
      if (!current) return json(404, { code: "NOT_FOUND", message: "project not found" });
      const b = (body ?? {}) as Record<string, unknown>;
      if (method === "PATCH" && !action) {
        projects[i] = { ...current, label: String(b.label) };
        return json(200, { project: projects[i] });
      }
      if (method === "POST" && action === "archive") {
        projects[i] = { ...current, archivedAt: "2026-10-29T00:00:00.000Z" };
        return json(200, { project: projects[i] });
      }
      if (method === "POST" && action === "check")
        return (opts.check ?? (() => json(200, { ok: true, isGitRepo: true } satisfies RunnerProjectCheck)))(
          id,
        );
      if (method === "POST" && action === "move") {
        const custom = opts.move?.(id, b);
        if (custom) return custom;
        projects[i] = { ...current, runnerId: String(b.runnerId) };
        return json(200, { project: projects[i] });
      }
    }
    return undefined;
  };
  return { handle, calls, projects, runners };
}

/** 러너 REST 만 받는 가짜 fetch — 그 밖의 요청은 던진다 */
export function stubRunners(opts: Parameters<typeof runnersRoutes>[0] = {}, extra?: typeof globalThis.fetch) {
  const routes = runnersRoutes(opts);
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    const hit = routes.handle(method, url, body);
    if (hit) return hit;
    if (extra) return extra(input, init);
    // 셸째 띄울 때 사이드바·트리가 부르는 것
    const shell = shellGet(input, init);
    if (shell) return shell;
    throw new Error(`예상 밖 요청 ${method} ${url}`);
  };
  return { ...routes, fetch };
}

/** 러너 상세·프로젝트 상세 주소 */
export const runnerPath = (id: string = runnerId(1)) => `/settings/connection/runner/${id}`;
export const projectPath = (id: string) => `/settings/connection/project/${id}`;

/**
 * 「연결」 탭의 그 주소를 셸째 띄운다 — 기본은 첫 러너의 상세. 라우터를 돌려준다. 셸이 부르는 나머지(채널·에이전트·어댑터)는
 * 넘긴 fetch 가 shellGet 으로 받는다
 */
export function renderRunnersPage(
  role = "admin",
  qc: QueryClient = createQueryClient(() => {}),
  path: string = runnerPath(),
  /** 나의 사용자 id — 연결 목록의 주인과 맞춰 볼 때(uuid) */
  userId = "u",
) {
  qc.setQueryData(qk.me, { user: { id: userId, handle: "me" }, workspaceId: "w", role });
  const router = createAppRouter(qc, createMemoryHistory({ initialEntries: [path] }));
  render(
    <QueryClientProvider client={qc}>
      <AppUI router={router}>
        <RouterProvider router={router} />
      </AppUI>
    </QueryClientProvider>,
  );
  return Object.assign(qc, { router });
}
