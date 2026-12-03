import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type AppMcpMode,
  permissionModeRank,
  type RunnerCeilingView,
  type RunnerPathCheckResult,
  RunnerProgram,
  RunnerSettingsApply,
  type RunnerSettings,
  type RunnerSettingsReport,
  type RunnerSettingsRootStatus,
} from "@dodok/shared";
import { z } from "zod";
import { isInside } from "./ceiling";
import {
  expandHome,
  type FsLike,
  type MachineFile,
  nodeFs,
  type ProgramCeiling,
  type ResolvedRoot,
  type ResolvedRunnerConfig,
  type RunnerCeiling,
} from "./config";

// 앱의 러너 설정 × 머신 천장(러너 설정 앱 스펙 「합치기」) — 러너가 판정한다(서버 값은 믿지 않는다). 결과는 지금까지 설정 파일이
// 만들던 ResolvedRunnerConfig 와 같은 모양이라 천장 검사(checkCeiling)·둘러보기·워크트리가 그대로 쓴다. 판정은 경로 원문 없이
// 보고(report)로 서버에 간다

/** 실효 실행 설정 — 천장 검사가 받는 값과 동시 실행 수·둘러보기·앱 MCP. 머신 값(serverUrl…)까지 든 ResolvedRunnerConfig 로 쥔다 */
export type EffectiveRunnerSettings = Pick<
  ResolvedRunnerConfig,
  "roots" | "programs" | "botsDir" | "maxConcurrentRuns" | "browse" | "appMcp" | "appMcpCommands"
>;

const APP_MCP_RANK: Record<AppMcpMode, number> = { off: 0, http: 1, all: 2 };

/** 천장 보기 — 적은 칸만, 루트는 id·라벨(경로 원문은 서버로 가지 않는다) */
export function ceilingView(ceiling: RunnerCeiling | null): RunnerCeilingView | null {
  if (ceiling === null) return null;
  const { roots, ...rest } = ceiling;
  return {
    ...rest,
    ...(roots === undefined ? {} : { roots: roots.map((r) => ({ id: r.id, label: r.label })) }),
  };
}

type PathVerdict =
  | { ok: true; path: string }
  | { ok: false; status: Exclude<RunnerSettingsRootStatus, "ok"> };

/** realpath 로 풀고 디렉터리인지 — 던지지 않는다 */
function realDirectory(path: string, fs: FsLike): PathVerdict {
  let real: string;
  try {
    real = fs.realpath(path);
  } catch {
    return { ok: false, status: "missing" };
  }
  const st = fs.stat(real);
  if (!st) return { ok: false, status: "missing" };
  if (!st.isDirectory()) return { ok: false, status: "not_directory" };
  return { ok: true, path: real };
}

/**
 * 앱의 경로 모양 — `~` 는 러너의 홈, 그 밖에 절대 경로만. 천장 루트가 있으면 먼저 `~` 를 푼 글자 경로가 그 어느 하나 안이어야
 * 한다 — 파일 시스템을 보기 전에 가르므로 천장 밖 경로의 있음·없음이 새지 않는다. 그 뒤 realpath 로 링크 탈출을 다시 막는다(천장
 * 루트는 realpath 로 쥐므로, 링크를 거친 글자 경로는 천장 루트의 실제 경로로 적어야 한다)
 */
function resolveAppPath(
  raw: string,
  ceilingRoots: ResolvedRoot[] | undefined,
  home: string,
  fs: FsLike,
): PathVerdict {
  if (raw !== "~" && !raw.startsWith("~/") && !isAbsolute(raw)) return { ok: false, status: "missing" };
  const literal = resolve(expandHome(raw, home));
  if (ceilingRoots !== undefined && !ceilingRoots.some((r) => isInside(r.path, literal))) {
    return { ok: false, status: "outside_ceiling" };
  }
  const verdict = realDirectory(literal, fs);
  if (!verdict.ok) return verdict;
  if (ceilingRoots !== undefined && !ceilingRoots.some((r) => isInside(r.path, verdict.path))) {
    return { ok: false, status: "outside_ceiling" };
  }
  return verdict;
}

/** 앱이 루트를 더하기 전 확인 — 있음·없음·디렉터리 아님·천장 밖만(목록은 돌려주지 않는다) */
export function checkPath(
  raw: string,
  ceiling: RunnerCeiling | null,
  home: string,
  fs: FsLike = nodeFs,
): RunnerPathCheckResult {
  const verdict = resolveAppPath(raw, ceiling?.roots, home, fs);
  return verdict.ok ? { ok: true } : { ok: false, reason: verdict.status };
}

function sameList(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** 상한 목록의 교집합 — null 은 상한 없음 */
function intersect(app: string[] | null, ceiling: string[] | null | undefined): string[] | null {
  if (ceiling === undefined || ceiling === null) return app;
  if (app === null) return [...ceiling];
  return app.filter((t) => ceiling.includes(t));
}

export type EffectiveInput = {
  settings: RunnerSettings | null;
  ceiling: RunnerCeiling | null;
  /** 이 설정의 서버 버전 — 받은 것이 없으면 0 */
  version: number;
  /** 앱 설정을 받기 전의 값(loadRunnerConfig 의 config) — 머신 값과, settings 가 null 일 때의 실효값 */
  base: ResolvedRunnerConfig;
  /** 프로그램별 머신 값(configDir·executable, 홈을 푼 것) — 없으면 base.programs 에서 꺼낸다 */
  machinePrograms?: MachineFile["programs"];
  home: string;
  fs?: FsLike;
};

/**
 * 앱 설정과 머신 천장을 겹친다. settings 가 null 이면(앱 설정을 받지 못했다 — 옛 서버·첫 연결 전) 천장 그대로(base). 앱 설정이
 * 천장을 넘으면 깎고 깎인 칸 이름을 report.clipped 에 — 저장은 서버가 이미 했다
 */
export function effectiveSettings(input: EffectiveInput): {
  effective: ResolvedRunnerConfig;
  report: RunnerSettingsReport;
} {
  const { settings, ceiling, version, base, home } = input;
  const fs = input.fs ?? nodeFs;
  const view = ceilingView(ceiling);
  if (settings === null) {
    return {
      effective: base,
      report: {
        version,
        hasCeiling: ceiling !== null,
        roots: base.roots.map((r) => ({ id: r.id, status: "ok" })),
        clipped: [],
        ceiling: view,
        programs: programsReport(null, base.programs),
        appMcp: base.appMcp,
        appMcpCommands: base.appMcpCommands ?? null,
      },
    };
  }
  const clipped: string[] = [];
  const clip = (name: string) => {
    if (!clipped.includes(name) && clipped.length < 64) clipped.push(name);
  };

  // 루트 — 경로 모양은 realpath 가 천장 루트 안이어야, 천장 모양은 그 천장 루트 + relPath 가 그 루트 안이어야(링크를 푼다)
  const roots: ResolvedRoot[] = [];
  const rootReports: RunnerSettingsReport["roots"] = [];
  for (const r of settings.roots) {
    let verdict: PathVerdict;
    if (r.source.kind === "path") {
      verdict = resolveAppPath(r.source.path, ceiling?.roots, home, fs);
    } else {
      const { ceilingRootId, relPath } = r.source;
      const ceilingRoot = ceiling?.roots?.find((c) => c.id === ceilingRootId);
      if (ceiling?.roots === undefined) verdict = { ok: false, status: "missing" };
      else if (!ceilingRoot) verdict = { ok: false, status: "outside_ceiling" };
      else {
        verdict = realDirectory(relPath === "" ? ceilingRoot.path : join(ceilingRoot.path, relPath), fs);
        if (verdict.ok && !isInside(ceilingRoot.path, verdict.path))
          verdict = { ok: false, status: "outside_ceiling" };
      }
    }
    if (verdict.ok) {
      roots.push({ id: r.id, path: verdict.path, label: r.label });
      rootReports.push({ id: r.id, status: "ok" });
    } else {
      rootReports.push({ id: r.id, status: verdict.status });
      if (verdict.status === "outside_ceiling") clip("roots");
    }
  }

  const maxConcurrentRuns = Math.min(settings.maxConcurrentRuns, ceiling?.maxConcurrentRuns ?? Infinity);
  if (maxConcurrentRuns !== settings.maxConcurrentRuns) clip("maxConcurrentRuns");
  const browse = settings.browse && (ceiling?.browse ?? true);
  if (browse !== settings.browse) clip("browse");
  const ceilingMcp = ceiling?.appMcp;
  const appMcp =
    ceilingMcp !== undefined && APP_MCP_RANK[ceilingMcp] < APP_MCP_RANK[settings.appMcp]
      ? ceilingMcp
      : settings.appMcp;
  if (appMcp !== settings.appMcp) clip("appMcp");
  const appMcpCommands = intersect(settings.appMcpCommands, ceiling?.appMcpCommands);
  if (!sameList(appMcpCommands, settings.appMcpCommands)) clip("appMcpCommands");

  const machinePrograms =
    input.machinePrograms ??
    Object.fromEntries(
      Object.entries(base.programs).map(([p, c]) => [
        p,
        {
          ...(c?.configDir === undefined ? {} : { configDir: c.configDir }),
          ...(c?.executable === undefined ? {} : { executable: c.executable }),
        },
      ]),
    );
  const programs: ResolvedRunnerConfig["programs"] = {};
  for (const program of RunnerProgram.options) {
    const s = settings.programs[program];
    if (!s?.enabled) continue;
    const key = `programs.${program}`;
    // 천장에 programs 를 적었으면 거기 적은 프로그램만 켤 수 있다
    if (ceiling?.programs !== undefined && ceiling.programs[program] === undefined) {
      clip(`${key}.enabled`);
      continue;
    }
    const c = ceiling?.programs?.[program] ?? {};
    const maxPermissionMode =
      c.maxPermissionMode !== undefined &&
      permissionModeRank(c.maxPermissionMode) < permissionModeRank(s.maxPermissionMode)
        ? c.maxPermissionMode
        : s.maxPermissionMode;
    if (maxPermissionMode !== s.maxPermissionMode) clip(`${key}.maxPermissionMode`);
    const disallowedTools = [...new Set([...s.disallowedTools, ...(c.disallowedTools ?? [])])];
    if (disallowedTools.length !== s.disallowedTools.length) clip(`${key}.disallowedTools`);
    const allowedToolsCeiling = intersect(s.allowedToolsCeiling, c.allowedToolsCeiling);
    if (!sameList(allowedToolsCeiling, s.allowedToolsCeiling)) clip(`${key}.allowedToolsCeiling`);
    const allowOutsideWorkdir = s.allowOutsideWorkdir && (c.allowOutsideWorkdir ?? true);
    if (allowOutsideWorkdir !== s.allowOutsideWorkdir) clip(`${key}.allowOutsideWorkdir`);
    const m = machinePrograms[program] ?? {};
    const value: ProgramCeiling = {
      ...(m.configDir === undefined ? {} : { configDir: m.configDir }),
      ...(m.executable === undefined ? {} : { executable: m.executable }),
      maxPermissionMode,
      disallowedTools,
      allowedToolsCeiling,
      allowOutsideWorkdir,
    };
    programs[program] = value;
  }

  const { appMcpCommands: _drop, ...machine } = base;
  return {
    effective: {
      ...machine,
      roots,
      maxConcurrentRuns,
      browse,
      appMcp,
      ...(appMcpCommands === null ? {} : { appMcpCommands }),
      programs,
    },
    report: {
      version,
      hasCeiling: ceiling !== null,
      roots: rootReports,
      clipped,
      ceiling: view,
      programs: programsReport(settings, programs),
      appMcp,
      appMcpCommands,
    },
  };
}

/** 보고의 프로그램 상한 — 실효 프로그램은 켜짐, 앱 설정에 있지만 실효에 없는 것(앱이 껐다·천장이 금지)은 꺼짐 */
function programsReport(
  settings: RunnerSettings | null,
  programs: ResolvedRunnerConfig["programs"],
): NonNullable<RunnerSettingsReport["programs"]> {
  const out: NonNullable<RunnerSettingsReport["programs"]> = {};
  for (const program of RunnerProgram.options) {
    const e = programs[program];
    const s = settings?.programs[program];
    const from = e ?? s;
    if (!from) continue;
    out[program] = {
      enabled: e !== undefined,
      maxPermissionMode: from.maxPermissionMode,
      allowedToolsCeiling: from.allowedToolsCeiling,
      allowOutsideWorkdir: from.allowOutsideWorkdir === true,
    };
  }
  return out;
}

// ── 로컬 캐시 — 서버에 붙기 전에도 마지막 설정으로 돈다(스펙 「전달」). 설정 파일 옆, 0600

export const SETTINGS_CACHE_FILE = "settings-cache.json";

export function settingsCachePathFor(configPath: string): string {
  return join(dirname(configPath), SETTINGS_CACHE_FILE);
}

/** 캐시 파일 모양 — 설정을 준 서버 주소를 함께 둔다(다른 서버의 루트·권한을 쓰지 않게) */
const SettingsCacheFile = RunnerSettingsApply.extend({ serverUrl: z.string().min(1) });

const sameServer = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** 없거나 깨졌거나 다른 서버(serverUrl)의 것이면 undefined — 캐시는 정본이 아니다(서버가 다시 보낸다) */
export function readSettingsCache(path: string, serverUrl: string): RunnerSettingsApply | undefined {
  try {
    const parsed = SettingsCacheFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success || !sameServer(parsed.data.serverUrl, serverUrl)) return undefined;
    const { serverUrl: _from, ...apply } = parsed.data;
    return apply;
  } catch {
    return undefined;
  }
}

/** 옆 임시 파일에 쓰고 바꿔 끼운다 — 쓰다 끊겨도 반쪽 파일이 남지 않는다 */
export function writeSettingsCache(path: string, serverUrl: string, value: RunnerSettingsApply): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ serverUrl, ...value })}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
