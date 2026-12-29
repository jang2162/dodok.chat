/**
 * 붙은 러너에 묻는 REST 쪽 도우미 — 러너 어댑터의 hello 내용(메모리)·fs.list·project.check, 그리고 러너 천장과의 대조. 천장은
 * 러너가 런마다 다시 본다(RUNNER_CEILING) — 여기 대조는 만들고 고칠 때 화면에 바로 알리는 몫이다(러너 일반화 계획 Task 4)
 */
import { released } from "../../db/section";
import {
  permissionModeRank,
  type RunnerCeilingItem,
  type RunnerRootState,
  type RunnerPermissionMode,
  type RunnerProgram,
  type RunnerProgramStatus,
} from "@dodok/shared";
import type { RunnerAdapter, RunnerLive } from "@dodok/runner-adapter";
import { AdapterError } from "../../adapters/types";
import type { Db } from "../../db/client";
import { apiError } from "../../http/errors";
import { getRunnerSettings } from "./settings";

/** 서버가 쓰는 러너 어댑터의 몫 — 러너 어댑터가 없으면(OpenClaw 만 붙인 테스트 앱) null */
export type RunnerLiveApi = Pick<
  RunnerAdapter,
  | "runnerInfo"
  | "fsList"
  | "projectCheck"
  | "worktreeCreate"
  | "worktreeRemove"
  | "hasCapability"
  | "runnerUpdate"
  | "runnerRestart"
  | "runnerBootId"
  | "nextHello"
  | "modelsRefresh"
  | "settingsReport"
>;

export type RunnerRootView = { id: string; label: string; status: RunnerRootState };

/**
 * 러너의 루트 목록 — 「프로젝트 추가」·둘러보기·만들기·옮기기 검증·프로젝트 rootLabel 이 모두 이것을 지난다. 앱 설정 러너(붙어 있으면
 * 능력 appSettings, 끊겼으면 저장된 설정이 있는 러너)는 서버에 저장된 설정의 루트에 마지막 보고의 상태를 붙인다 — 저장 직후 러너가
 * 다시 붙지 않아도 보인다. 보고가 없거나(끊김·아직 답 없음) 보고에 없는 루트는 unchecked. 옛 러너는 붙어 있을 때 hello 의 루트(ok)
 */
export async function runnerRootsOf(
  db: Db,
  runners: RunnerLiveApi | null,
  tokenId: string,
): Promise<RunnerRootView[]> {
  const live = runners?.runnerInfo(tokenId) ?? null;
  const appSettings = live === null || (runners?.hasCapability(tokenId, "appSettings") ?? false);
  const saved = appSettings ? await getRunnerSettings(db, tokenId) : undefined;
  if (!saved) return live ? live.roots.map((r) => ({ id: r.id, label: r.label, status: "ok" })) : [];
  const report = live ? (runners?.settingsReport(tokenId) ?? null) : null;
  const statusOf = new Map(report?.roots.map((r) => [r.id, r.status]));
  return saved.settings.roots.map((r) => ({
    id: r.id,
    label: r.label,
    status: statusOf.get(r.id) ?? "unchecked",
  }));
}

/** 앱 실행 설정이 끈 프로그램(보고에서 꺼짐)의 사유 — 화면의 프로그램 줄에 그대로 보인다 */
export const PROGRAM_OFF_IN_APP_SETTINGS = "앱 실행 설정에서 꺼져 있습니다";

/**
 * 러너의 프로그램 상태와 상한 — 에이전트 만들기·고치기·옮기기 검증(ceilingMiss), GET /runners 요약(웹의 봇 MCP 판정 appMcpCeilingOf 가
 * 여기의 ceiling.appMcp·appMcpCommands 를 읽는다), 대화 칩의 권한 상한(runnerPermissionCeiling)이 모두 이것을 지난다. hello 는 연결
 * 때만 오므로, 앱 설정 러너(능력 appSettings)가 마지막 보고에 실효 프로그램 상한(report.programs)·실효 앱 MCP 천장(report.appMcp·
 * appMcpCommands)을 실었으면 그 값을 hello 위에 얹는다 — 앱에서 상한을 바꾸면 다시 붙지 않아도 맞는다. 합치기는 러너가 한 값이라
 * 서버는 규칙을 다시 세우지 않는다. 보고에서 꺼진(없는) 프로그램은 쓸 수 없다. 보고에만 있고 hello 에 없는 프로그램(연결 뒤 앱에서
 * 켠 것)은 설치·로그인을 모르니 더하지 않는다 — 다시 붙어야 보인다. 옛 러너·보고 전·보고에 없는 칸은 hello 그대로
 */
export function runnerProgramsOf(
  runners: Pick<RunnerLiveApi, "runnerInfo" | "hasCapability" | "settingsReport"> | null,
  tokenId: string,
): RunnerProgramStatus[] {
  const live = runners?.runnerInfo(tokenId) ?? null;
  if (!live) return [];
  const report = runners?.hasCapability(tokenId, "appSettings") ? runners.settingsReport(tokenId) : null;
  if (!report) return live.programs;
  const reported = report.programs;
  // 앱 MCP 천장은 러너 전체 값이라 프로그램마다 같은 값을 얹는다(hello 도 프로그램마다 같은 값을 싣는다)
  const mcp = {
    ...(report.appMcp === undefined ? {} : { appMcp: report.appMcp }),
    ...(report.appMcpCommands === undefined ? {} : { appMcpCommands: report.appMcpCommands }),
  };
  return live.programs.map((status) => {
    if (!reported) return { ...status, ceiling: { ...status.ceiling, ...mcp } };
    const r = reported[status.program];
    // 이미 못 쓰는 프로그램(설치 안 됨·드라이버 없음)은 그 사유가 더 쓸모 있다 — 덮지 않는다
    if (!r?.enabled)
      return status.available
        ? { ...status, available: false, reason: PROGRAM_OFF_IN_APP_SETTINGS, issue: "off" }
        : status;
    return {
      ...status,
      ceiling: {
        ...status.ceiling,
        ...mcp,
        maxPermissionMode: r.maxPermissionMode,
        allowedToolsCeiling: r.allowedToolsCeiling,
        allowOutsideWorkdir: r.allowOutsideWorkdir,
      },
    };
  });
}

/** 붙은 러너의 hello 에 지금 프로그램 상한(runnerProgramsOf)을 얹은 것 — 붙어 있지 않으면 null */
export function runnerLiveOf(runners: RunnerLiveApi | null, tokenId: string): RunnerLive | null {
  const live = runners?.runnerInfo(tokenId) ?? null;
  return live ? { ...live, programs: runnerProgramsOf(runners, tokenId) } : null;
}

/**
 * 러너에 묻는다. 러너 어댑터가 없거나 러너가 붙어 있지 않으면 503 ADAPTER_UNAVAILABLE, 어댑터의 AdapterError 코드는 그대로 API 오류
 * 코드로(TIMEOUT 504·VALIDATION 400·INTERNAL 500 — 태스크 3 보고)
 */
export async function askRunner<T>(
  runners: RunnerLiveApi | null,
  ask: (api: RunnerLiveApi) => Promise<T>,
): Promise<T> {
  if (!runners) throw apiError("ADAPTER_UNAVAILABLE", "runner adapter not configured");
  try {
    return await released(() => ask(runners));
  } catch (err) {
    if (err instanceof AdapterError) throw apiError(err.code, err.message);
    throw err;
  }
}

/** 붙은 러너의 hello(프로그램 상한은 runnerProgramsOf) — 없으면 503(만들기·옮기기는 붙은 러너에만) */
export function liveRunner(runners: RunnerLiveApi | null, tokenId: string): RunnerLive {
  const live = runnerLiveOf(runners, tokenId);
  if (!live) throw apiError("ADAPTER_UNAVAILABLE", "runner is not connected");
  return live;
}

type CeilingFields = {
  permissionMode?: RunnerPermissionMode;
  allowedTools?: string[] | null;
  allowOutsideWorkdir?: boolean;
};

const beyond = (item: RunnerCeilingItem) =>
  apiError("VALIDATION", `러너 설정이 이 에이전트를 허용하지 않습니다(${item})`, { field: item });

/**
 * 러너 에이전트 정의가 붙은 러너의 천장(runnerLiveOf·liveRunner 의 프로그램 상한) 밖이면 그 항목, 안이면 null(러너 일반화 스펙 2장 — 러너 ceiling.ts checkCeiling 과 같은
 * 규칙). 준 필드만 본다 — 만들기·옮기기는 모두, 고치기(PATCH)는 바꾸는 항목만. 프로그램은 requireAvailable 이면(만들기·옮기기) 그
 * 러너가 알리고 쓸 수 있어야 한다 — 고치기는 그 러너가 프로그램을 알리지 않으면 상한을 모르니 건너뛴다(런에서 러너가 거절한다).
 * allowedTools 는 글자 그대로의 부분집합(null 은 미리 허용한 도구가 없다 — 어느 상한에도 든다). allowOutsideWorkdir true 는 그
 * 프로그램 천장이 열었을 때만(옛 러너는 알리지 않는다 — 막힌 것으로 본다), false 는 어느 천장에도 든다
 */
export function ceilingMiss(
  live: RunnerLive,
  program: RunnerProgram,
  fields: CeilingFields,
  opts: { requireAvailable: boolean },
): RunnerCeilingItem | null {
  const status = live.programs.find((p) => p.program === program);
  if (opts.requireAvailable && !status?.available) return "program";
  if (!status) return null;
  const { maxPermissionMode, allowedToolsCeiling } = status.ceiling;
  if (
    fields.permissionMode !== undefined &&
    permissionModeRank(fields.permissionMode) > permissionModeRank(maxPermissionMode)
  )
    return "permissionMode";
  if (allowedToolsCeiling !== null && fields.allowedTools?.some((t) => !allowedToolsCeiling.includes(t)))
    return "allowedTools";
  if (fields.allowOutsideWorkdir === true && status.ceiling.allowOutsideWorkdir !== true)
    return "outsideWorkdir";
  return null;
}

/** ceilingMiss 가 항목을 내면 400 VALIDATION, details.field 는 항목 이름 */
export function assertWithinCeiling(
  live: RunnerLive,
  program: RunnerProgram,
  fields: CeilingFields,
  opts: { requireAvailable: boolean },
): void {
  const item = ceilingMiss(live, program, fields, opts);
  if (item) throw beyond(item);
}
