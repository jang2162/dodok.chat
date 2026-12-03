import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RUNNER_SETTINGS, type RunnerSettings } from "@dodok/shared";
import { afterEach, describe, expect, it } from "vitest";
import { configFromCeiling, type ResolvedRunnerConfig, type RunnerCeiling } from "../src/config";
import {
  checkPath,
  effectiveSettings,
  readSettingsCache,
  settingsCachePathFor,
  writeSettingsCache,
} from "../src/settings";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** 홈(base) 아래 work/a·work/b·other, work/file.txt, work/escape → other(밖으로 나가는 링크) */
function tree() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dodok-settings-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, "work", "a"), { recursive: true });
  mkdirSync(join(base, "work", "b"), { recursive: true });
  mkdirSync(join(base, "other"), { recursive: true });
  writeFileSync(join(base, "work", "file.txt"), "x");
  symlinkSync(join(base, "other"), join(base, "work", "escape"));
  return { base, work: join(base, "work"), other: join(base, "other") };
}

const MACHINE = {
  serverUrl: "https://chat.example.com",
  botsDir: "/bots",
  remoteUpdate: true,
  programs: { claude: { configDir: "/cfg/claude" } },
};

function run(settings: RunnerSettings | null, ceiling: RunnerCeiling | null, home: string, version = 1) {
  const base: ResolvedRunnerConfig = configFromCeiling(MACHINE, ceiling);
  return effectiveSettings({ settings, ceiling, version, base, machinePrograms: MACHINE.programs, home });
}

const withProgram = (p: Partial<NonNullable<RunnerSettings["programs"]["claude"]>>): RunnerSettings => ({
  ...DEFAULT_RUNNER_SETTINGS,
  programs: { claude: { ...DEFAULT_RUNNER_SETTINGS.programs.claude!, ...p } },
});

describe("effectiveSettings — 루트", () => {
  it("천장 없음 — 경로 모양은 realpath 로, ~ 를 풀고, 없음·디렉터리 아님·상대 경로를 가른다", () => {
    const t = tree();
    const settings: RunnerSettings = {
      ...DEFAULT_RUNNER_SETTINGS,
      roots: [
        { id: "a", label: "A", source: { kind: "path", path: "~/work/a" } },
        { id: "gone", label: "G", source: { kind: "path", path: join(t.base, "nope") } },
        { id: "file", label: "F", source: { kind: "path", path: join(t.work, "file.txt") } },
        { id: "rel", label: "R", source: { kind: "path", path: "work/a" } },
        // 천장이 없으면 링크가 어디를 가리키든 쓴다
        { id: "esc", label: "E", source: { kind: "path", path: join(t.work, "escape") } },
      ],
    };
    const { effective, report } = run(settings, null, t.base);
    expect(effective.roots).toEqual([
      { id: "a", path: join(t.work, "a"), label: "A" },
      { id: "esc", path: t.other, label: "E" },
    ]);
    expect(report.roots).toEqual([
      { id: "a", status: "ok" },
      { id: "gone", status: "missing" },
      { id: "file", status: "not_directory" },
      { id: "rel", status: "missing" },
      { id: "esc", status: "ok" },
    ]);
    expect(report.hasCeiling).toBe(false);
    expect(report.ceiling).toBeNull();
  });

  it("천장 루트가 있으면 경로 모양은 그 안이어야 한다 — 밖은 outside_ceiling", () => {
    const t = tree();
    const ceiling: RunnerCeiling = { roots: [{ id: "work", path: t.work, label: "work" }] };
    const settings: RunnerSettings = {
      ...DEFAULT_RUNNER_SETTINGS,
      roots: [
        { id: "a", label: "A", source: { kind: "path", path: join(t.work, "a") } },
        { id: "w", label: "W", source: { kind: "path", path: t.work } },
        { id: "o", label: "O", source: { kind: "path", path: t.other } },
      ],
    };
    const { effective, report } = run(settings, ceiling, t.base);
    expect(effective.roots.map((r) => r.id)).toEqual(["a", "w"]);
    expect(report.roots).toEqual([
      { id: "a", status: "ok" },
      { id: "w", status: "ok" },
      { id: "o", status: "outside_ceiling" },
    ]);
    expect(report.clipped).toContain("roots");
  });

  it("symlink escaping ceiling root is outside_ceiling", () => {
    const t = tree();
    const ceiling: RunnerCeiling = { roots: [{ id: "work", path: t.work, label: "work" }] };
    const settings: RunnerSettings = {
      ...DEFAULT_RUNNER_SETTINGS,
      roots: [
        // 글자로는 천장 루트 안이지만 링크를 풀면 밖
        { id: "p", label: "P", source: { kind: "path", path: join(t.work, "escape") } },
        { id: "c", label: "C", source: { kind: "ceiling", ceilingRootId: "work", relPath: "escape" } },
      ],
    };
    const { effective, report } = run(settings, ceiling, t.base);
    expect(effective.roots).toEqual([]);
    expect(report.roots).toEqual([
      { id: "p", status: "outside_ceiling" },
      { id: "c", status: "outside_ceiling" },
    ]);
  });

  it("천장 루트 모양 — 그 루트 + relPath, 천장에서 빠진 루트는 outside_ceiling, 천장이 없으면 missing", () => {
    const t = tree();
    const ceiling: RunnerCeiling = { roots: [{ id: "work", path: t.work, label: "작업" }] };
    const settings: RunnerSettings = {
      ...DEFAULT_RUNNER_SETTINGS,
      roots: [
        { id: "work", label: "작업", source: { kind: "ceiling", ceilingRootId: "work", relPath: "" } },
        { id: "wb", label: "B", source: { kind: "ceiling", ceilingRootId: "work", relPath: "b" } },
        { id: "wn", label: "N", source: { kind: "ceiling", ceilingRootId: "work", relPath: "nope" } },
        { id: "wf", label: "F", source: { kind: "ceiling", ceilingRootId: "work", relPath: "file.txt" } },
        { id: "gone", label: "G", source: { kind: "ceiling", ceilingRootId: "gone", relPath: "" } },
      ],
    };
    const { effective, report } = run(settings, ceiling, t.base);
    expect(effective.roots).toEqual([
      { id: "work", path: t.work, label: "작업" },
      { id: "wb", path: join(t.work, "b"), label: "B" },
    ]);
    expect(report.roots.map((r) => r.status)).toEqual([
      "ok",
      "ok",
      "missing",
      "not_directory",
      "outside_ceiling",
    ]);
    const none = run(settings, null, t.base);
    expect(none.report.roots.every((r) => r.status === "missing")).toBe(true);
  });

  it("ceiling.roots [] 는 모든 앱 루트를 막는다", () => {
    const t = tree();
    const settings: RunnerSettings = {
      ...DEFAULT_RUNNER_SETTINGS,
      roots: [{ id: "a", label: "A", source: { kind: "path", path: join(t.work, "a") } }],
    };
    const { effective, report } = run(settings, { roots: [] }, t.base);
    expect(effective.roots).toEqual([]);
    expect(report.roots).toEqual([{ id: "a", status: "outside_ceiling" }]);
  });
});

describe("effectiveSettings — 합치기 표(스펙 「합치기」)", () => {
  const home = "/nohome";

  it("천장이 없으면 앱 설정 그대로 — 머신 값(configDir·botsDir)을 붙인다", () => {
    const { effective, report } = run(
      withProgram({ maxPermissionMode: "bypassPermissions", allowOutsideWorkdir: true }),
      null,
      home,
      4,
    );
    expect(effective.programs.claude).toEqual({
      configDir: "/cfg/claude",
      maxPermissionMode: "bypassPermissions",
      disallowedTools: [],
      allowedToolsCeiling: null,
      allowOutsideWorkdir: true,
    });
    expect(effective).toMatchObject({
      serverUrl: MACHINE.serverUrl,
      botsDir: "/bots",
      maxConcurrentRuns: 3,
      browse: true,
      appMcp: "http",
    });
    expect(report).toEqual({
      version: 4,
      hasCeiling: false,
      roots: [],
      clipped: [],
      ceiling: null,
      programs: {
        claude: {
          enabled: true,
          maxPermissionMode: "bypassPermissions",
          allowedToolsCeiling: null,
          allowOutsideWorkdir: true,
        },
      },
      appMcp: "http",
      appMcpCommands: null,
    });
  });

  it("권한 상한 — 둘 중 낮은 것", () => {
    const ceiling: RunnerCeiling = { programs: { claude: { maxPermissionMode: "acceptEdits" } } };
    const up = run(withProgram({ maxPermissionMode: "auto" }), ceiling, home);
    expect(up.effective.programs.claude?.maxPermissionMode).toBe("acceptEdits");
    expect(up.report.clipped).toEqual(["programs.claude.maxPermissionMode"]);
    const down = run(withProgram({ maxPermissionMode: "plan" }), ceiling, home);
    expect(down.effective.programs.claude?.maxPermissionMode).toBe("plan");
    expect(down.report.clipped).toEqual([]);
  });

  it("금지 도구 — 합집합", () => {
    const ceiling: RunnerCeiling = { programs: { claude: { disallowedTools: ["Bash", "WebFetch"] } } };
    const r = run(withProgram({ disallowedTools: ["Grep", "Bash"] }), ceiling, home);
    expect(r.effective.programs.claude?.disallowedTools).toEqual(["Grep", "Bash", "WebFetch"]);
    expect(r.report.clipped).toEqual(["programs.claude.disallowedTools"]);
  });

  it("허용 도구 상한 — 교집합, 한쪽이 null 이면 다른 쪽", () => {
    const both = run(
      withProgram({ allowedToolsCeiling: ["Read", "Grep", "Edit"] }),
      { programs: { claude: { allowedToolsCeiling: ["Read", "Grep", "Glob"] } } },
      home,
    );
    expect(both.effective.programs.claude?.allowedToolsCeiling).toEqual(["Read", "Grep"]);
    expect(both.report.clipped).toEqual(["programs.claude.allowedToolsCeiling"]);
    const appNull = run(
      withProgram({ allowedToolsCeiling: null }),
      {
        programs: { claude: { allowedToolsCeiling: ["Read"] } },
      },
      home,
    );
    expect(appNull.effective.programs.claude?.allowedToolsCeiling).toEqual(["Read"]);
    expect(appNull.report.clipped).toEqual(["programs.claude.allowedToolsCeiling"]);
    const ceilNull = run(
      withProgram({ allowedToolsCeiling: ["Read"] }),
      {
        programs: { claude: { allowedToolsCeiling: null } },
      },
      home,
    );
    expect(ceilNull.effective.programs.claude?.allowedToolsCeiling).toEqual(["Read"]);
    expect(ceilNull.report.clipped).toEqual([]);
  });

  it("작업 디렉터리 밖 접근 — 둘 다 참일 때만", () => {
    const closed = run(
      withProgram({ allowOutsideWorkdir: true }),
      {
        programs: { claude: { allowOutsideWorkdir: false } },
      },
      home,
    );
    expect(closed.effective.programs.claude?.allowOutsideWorkdir).toBe(false);
    expect(closed.report.clipped).toEqual(["programs.claude.allowOutsideWorkdir"]);
    const open = run(
      withProgram({ allowOutsideWorkdir: true }),
      {
        programs: { claude: { allowOutsideWorkdir: true } },
      },
      home,
    );
    expect(open.effective.programs.claude?.allowOutsideWorkdir).toBe(true);
    // 천장 칸이 없으면 천장 없음
    expect(
      run(withProgram({ allowOutsideWorkdir: true }), { programs: { claude: {} } }, home).effective.programs
        .claude?.allowOutsideWorkdir,
    ).toBe(true);
  });

  it("프로그램 켜기 — 앱이 끄면 없고, 천장 programs 에 없는 프로그램은 금지", () => {
    expect(run(withProgram({ enabled: false }), null, home).effective.programs).toEqual({});
    const forbidden = run(withProgram({}), { programs: {} }, home);
    expect(forbidden.effective.programs).toEqual({});
    expect(forbidden.report.clipped).toEqual(["programs.claude.enabled"]);
  });

  it("report carries effective program ceilings", () => {
    const ceiling: RunnerCeiling = {
      programs: {
        claude: {
          maxPermissionMode: "acceptEdits",
          allowedToolsCeiling: ["Read", "Grep"],
          allowOutsideWorkdir: false,
        },
      },
    };
    const r = run(
      withProgram({
        maxPermissionMode: "auto",
        allowedToolsCeiling: ["Read", "Edit"],
        allowOutsideWorkdir: true,
      }),
      ceiling,
      home,
    );
    // 천장으로 깎인 값 — 서버는 합치기 규칙을 복제하지 않고 이것을 상한으로 쓴다
    expect(r.report.programs).toEqual({
      claude: {
        enabled: true,
        maxPermissionMode: "acceptEdits",
        allowedToolsCeiling: ["Read"],
        allowOutsideWorkdir: false,
      },
    });
    // 앱이 끈 프로그램·천장이 금지한 프로그램은 꺼진 것으로
    expect(run(withProgram({ enabled: false }), null, home).report.programs?.claude?.enabled).toBe(false);
    expect(run(withProgram({}), { programs: {} }, home).report.programs?.claude?.enabled).toBe(false);
    expect(run(withProgram({ maxPermissionMode: "auto" }), null, home).report.programs?.claude).toEqual({
      enabled: true,
      maxPermissionMode: "auto",
      allowedToolsCeiling: null,
      allowOutsideWorkdir: false,
    });
  });

  it("동시 실행 수 — 작은 것, 둘러보기 — 둘 다 참일 때만", () => {
    const r = run(
      { ...DEFAULT_RUNNER_SETTINGS, maxConcurrentRuns: 8 },
      { maxConcurrentRuns: 2, browse: false },
      home,
    );
    expect([r.effective.maxConcurrentRuns, r.effective.browse]).toEqual([2, false]);
    expect(r.report.clipped).toEqual(["maxConcurrentRuns", "browse"]);
    const small = run({ ...DEFAULT_RUNNER_SETTINGS, maxConcurrentRuns: 1 }, { maxConcurrentRuns: 2 }, home);
    expect(small.effective.maxConcurrentRuns).toBe(1);
  });

  it("앱 MCP — 더 좁은 것(off < http < all), 명령 목록은 교집합", () => {
    const all = { ...DEFAULT_RUNNER_SETTINGS, appMcp: "all" as const, appMcpCommands: ["npx", "uvx"] };
    const http = run(all, { appMcp: "http" }, home);
    expect(http.effective.appMcp).toBe("http");
    expect(http.report.clipped).toEqual(["appMcp"]);
    const cmds = run(all, { appMcp: "all", appMcpCommands: ["npx", "node"] }, home);
    expect([cmds.effective.appMcp, cmds.effective.appMcpCommands]).toEqual(["all", ["npx"]]);
    expect(cmds.report.clipped).toEqual(["appMcpCommands"]);
    const appNull = run({ ...all, appMcpCommands: null }, { appMcpCommands: ["npx"] }, home);
    expect(appNull.effective.appMcpCommands).toEqual(["npx"]);
    const off = run({ ...DEFAULT_RUNNER_SETTINGS, appMcp: "off" }, { appMcp: "all" }, home);
    expect(off.effective.appMcp).toBe("off");
    expect(off.report.clipped).toEqual([]);
  });

  it("report carries effective app MCP ceiling", () => {
    const all = { ...DEFAULT_RUNNER_SETTINGS, appMcp: "all" as const, appMcpCommands: ["npx", "uvx"] };
    // 천장으로 깎인 값 — 서버는 hello 의 appMcp 대신 이것으로 판정한다
    const clipped = run(all, { appMcp: "http", appMcpCommands: ["npx", "node"] }, home);
    expect([clipped.report.appMcp, clipped.report.appMcpCommands]).toEqual(["http", ["npx"]]);
    // 천장이 없으면 앱 설정 그대로, 명령 제한이 없으면 null
    const open = run({ ...all, appMcpCommands: null }, null, home);
    expect([open.report.appMcp, open.report.appMcpCommands]).toEqual(["all", null]);
    const off = run({ ...DEFAULT_RUNNER_SETTINGS, appMcp: "off" }, { appMcp: "all" }, home);
    expect(off.report.appMcp).toBe("off");
  });

  it("null settings fall back to ceiling — 옛 파일 + 옛 서버는 지금과 같은 천장", () => {
    const t = tree();
    const ceiling: RunnerCeiling = {
      roots: [{ id: "work", path: t.work, label: "작업" }],
      appMcp: "http",
      appMcpCommands: null,
      programs: {
        claude: {
          maxPermissionMode: "auto",
          disallowedTools: [],
          allowedToolsCeiling: null,
          allowOutsideWorkdir: true,
        },
      },
    };
    const { effective, report } = run(null, ceiling, t.base, 0);
    expect(effective).toEqual(configFromCeiling(MACHINE, ceiling));
    expect(effective.roots).toEqual([{ id: "work", path: t.work, label: "작업" }]);
    expect(effective.programs.claude?.maxPermissionMode).toBe("auto");
    expect(report).toEqual({
      version: 0,
      hasCeiling: true,
      roots: [{ id: "work", status: "ok" }],
      clipped: [],
      programs: {
        claude: {
          enabled: true,
          maxPermissionMode: "auto",
          allowedToolsCeiling: null,
          allowOutsideWorkdir: true,
        },
      },
      appMcp: "http",
      appMcpCommands: null,
      // 천장 보기에는 경로가 없다
      ceiling: {
        roots: [{ id: "work", label: "작업" }],
        appMcp: "http",
        appMcpCommands: null,
        programs: ceiling.programs,
      },
    });
    expect(JSON.stringify(report)).not.toContain(t.base);
  });
});

describe("checkPath — 앱이 루트를 더하기 전 확인(path.check)", () => {
  it("있음·없음·디렉터리 아님·천장 밖(링크를 풀어서)", () => {
    const t = tree();
    expect(checkPath("~/work/a", null, t.base)).toEqual({ ok: true });
    expect(checkPath(join(t.base, "nope"), null, t.base)).toEqual({ ok: false, reason: "missing" });
    expect(checkPath("work/a", null, t.base)).toEqual({ ok: false, reason: "missing" });
    expect(checkPath(join(t.work, "file.txt"), null, t.base)).toEqual({ ok: false, reason: "not_directory" });
    const ceiling: RunnerCeiling = { roots: [{ id: "work", path: t.work, label: "w" }] };
    expect(checkPath(join(t.work, "b"), ceiling, t.base)).toEqual({ ok: true });
    expect(checkPath(join(t.work, "escape"), ceiling, t.base)).toEqual({
      ok: false,
      reason: "outside_ceiling",
    });
    expect(checkPath(t.other, ceiling, t.base)).toEqual({ ok: false, reason: "outside_ceiling" });
  });

  it("outside ceiling path is reported without probing the filesystem", () => {
    const touched: string[] = [];
    const fs = {
      readFile: (p: string) => {
        touched.push(`readFile ${p}`);
        throw new Error("no");
      },
      stat: (p: string) => {
        touched.push(`stat ${p}`);
        return undefined;
      },
      realpath: (p: string) => {
        touched.push(`realpath ${p}`);
        throw new Error("no");
      },
    };
    const ceiling: RunnerCeiling = { roots: [{ id: "work", path: "/srv/work", label: "w" }] };
    expect(checkPath("/etc/secret", ceiling, "/home/me", fs)).toEqual({
      ok: false,
      reason: "outside_ceiling",
    });
    expect(checkPath("~/x", ceiling, "/home/me", fs)).toEqual({ ok: false, reason: "outside_ceiling" });
    // `..` 로 글자만 루트 안처럼 보이는 경로도 푼 글자로 가른다
    expect(checkPath("/srv/work/../other", ceiling, "/home/me", fs)).toEqual({
      ok: false,
      reason: "outside_ceiling",
    });
    expect(touched).toEqual([]);
    // 글자로 안인 경로는 그 뒤 realpath 로 다시 본다
    expect(checkPath("/srv/work/a", ceiling, "/home/me", fs)).toEqual({ ok: false, reason: "missing" });
    expect(touched).toEqual(["realpath /srv/work/a"]);
  });
});

describe("설정 캐시 — 설정 파일 옆 settings-cache.json(0600)", () => {
  const URL = "https://dodok.example";
  it("쓰고 읽는다 — 없거나 깨졌으면 undefined", () => {
    const t = tree();
    const path = settingsCachePathFor(join(t.base, "config.json"));
    expect(path).toBe(join(t.base, "settings-cache.json"));
    expect(readSettingsCache(path, URL)).toBeUndefined();
    writeSettingsCache(path, URL, { version: 3, settings: DEFAULT_RUNNER_SETTINGS });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readSettingsCache(path, URL)).toEqual({ version: 3, settings: DEFAULT_RUNNER_SETTINGS });
    writeFileSync(path, "{ nope");
    expect(readSettingsCache(path, URL)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ serverUrl: URL, version: 0, settings: DEFAULT_RUNNER_SETTINGS }));
    expect(readSettingsCache(path, URL)).toBeUndefined();
    expect(readFileSync(path, "utf8")).toContain('"version":0');
  });

  it("cache from another server is ignored", () => {
    const t = tree();
    const path = settingsCachePathFor(join(t.base, "config.json"));
    writeSettingsCache(path, URL, { version: 3, settings: DEFAULT_RUNNER_SETTINGS });
    expect(readFileSync(path, "utf8")).toContain(`"serverUrl":"${URL}"`);
    // 다른 서버의 루트·권한을 쓰지 않는다
    expect(readSettingsCache(path, "https://other.example")).toBeUndefined();
    // 끝 / 만 다른 것은 같은 서버
    expect(readSettingsCache(path, `${URL}/`)).toEqual({ version: 3, settings: DEFAULT_RUNNER_SETTINGS });
    // 서버 주소가 없는 캐시(이 판 전)는 어느 서버의 것인지 모른다
    writeFileSync(path, JSON.stringify({ version: 3, settings: DEFAULT_RUNNER_SETTINGS }));
    expect(readSettingsCache(path, URL)).toBeUndefined();
  });
});
