import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  expandHome,
  LEGACY_AGENTS_MESSAGE,
  loadRunnerConfig,
  resolveConfigPath,
  RunnerConfigError,
  type FsLike,
} from "../src/config";

const HOME = "/home/u";
const TOKEN = "drn_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

function memFs(
  files: Record<string, { content?: string; mode?: number; dir?: boolean; realpath?: string }>,
): FsLike {
  return {
    realpath: (p) => files[p]?.realpath ?? p,
    readFile: (p) => {
      const f = files[p];
      if (!f || f.dir || f.content === undefined)
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return f.content;
    },
    stat: (p) => {
      const f = files[p];
      return f ? { isDirectory: () => Boolean(f.dir), mode: f.mode ?? 0o100600 } : undefined;
    },
  };
}

const baseConfig = {
  serverUrl: "https://chat.example.com",
  roots: [{ id: "src", path: "~/src" }],
  programs: { claude: { configDir: "~/.dodok-runner/claude" } },
};

function load(config: unknown, opts: { env?: NodeJS.ProcessEnv; extra?: Parameters<typeof memFs>[0] } = {}) {
  const fs = memFs({
    "/cfg/config.json": { content: typeof config === "string" ? config : JSON.stringify(config) },
    "/home/u/src": { dir: true },
    ...opts.extra,
  });
  return loadRunnerConfig("/cfg/config.json", { HOME, ...(opts.env ?? { DODOK_RUNNER_TOKEN: TOKEN }) }, fs);
}

function errorOf(fn: () => unknown): RunnerConfigError {
  try {
    fn();
  } catch (e) {
    if (e instanceof RunnerConfigError) return e;
    throw e;
  }
  throw new Error("오류가 나지 않았다");
}

describe("loadRunnerConfig", () => {
  it("~ 를 풀고 기본값을 채운다 — 라벨은 디렉터리 이름, 토큰은 env", () => {
    const { config, token, warnings } = load(baseConfig);
    expect(token).toBe(TOKEN);
    expect(warnings).toEqual([]);
    expect(config.maxConcurrentRuns).toBe(3);
    expect(config.browse).toBe(true);
    // 원격 업데이트는 기본 허용(원격 업데이트 스펙 U1)
    expect(config.remoteUpdate).toBe(true);
    expect(config.roots).toEqual([{ id: "src", path: "/home/u/src", label: "src" }]);
    expect(config.programs).toEqual({
      claude: {
        configDir: "/home/u/.dodok-runner/claude",
        maxPermissionMode: "default",
        disallowedTools: [],
        allowedToolsCeiling: null,
        allowOutsideWorkdir: false,
      },
    });
  });

  it("appMcp — 기본 http, off·all 을 받고 다른 값은 거절, appMcpCommands 는 basename 만(러너 봇 2부 스펙 T2)", () => {
    expect(load(baseConfig).config.appMcp).toBe("http");
    expect(load(baseConfig).config.appMcpCommands).toBeUndefined();
    expect(load({ ...baseConfig, appMcp: "off" }).config.appMcp).toBe("off");
    const all = load({ ...baseConfig, appMcp: "all", appMcpCommands: ["npx", "uvx"] }).config;
    expect([all.appMcp, all.appMcpCommands]).toEqual(["all", ["npx", "uvx"]]);
    expect(errorOf(() => load({ ...baseConfig, appMcp: "stdio" })).message).toContain("appMcp");
    expect(errorOf(() => load({ ...baseConfig, appMcp: true })).message).toContain("appMcp");
    expect(errorOf(() => load({ ...baseConfig, appMcpCommands: ["/usr/bin/npx"] })).message).toContain(
      "appMcpCommands",
    );
  });

  it("remoteUpdate: false 로 원격 업데이트를 끈다 — 불리언이 아니면 거절", () => {
    expect(load({ ...baseConfig, remoteUpdate: false }).config.remoteUpdate).toBe(false);
    expect(errorOf(() => load({ ...baseConfig, remoteUpdate: "no" })).message).toContain("remoteUpdate");
  });

  it("스펙 2장 예시 설정이 그대로 풀린다", () => {
    const { config } = load(
      {
        serverUrl: "https://chat.example.com",
        tokenFile: "~/.dodok-runner/token",
        maxConcurrentRuns: 3,
        roots: [{ id: "src", path: "~/src", label: "내 저장소들" }],
        browse: true,
        programs: {
          claude: {
            configDir: "~/.dodok-runner/claude",
            maxPermissionMode: "acceptEdits",
            disallowedTools: [],
            allowedToolsCeiling: null,
          },
        },
      },
      { env: {}, extra: { "/home/u/.dodok-runner/token": { content: TOKEN, mode: 0o100600 } } },
    );
    expect(config.roots).toEqual([{ id: "src", path: "/home/u/src", label: "내 저장소들" }]);
    expect(config.programs.claude?.maxPermissionMode).toBe("acceptEdits");
  });

  it("루트 path 는 realpath 로 쥔다 — 천장 검사가 풀린 경로끼리 견준다", () => {
    const { config } = load(baseConfig, {
      extra: { "/home/u/src": { dir: true, realpath: "/Volumes/data/src" } },
    });
    expect(config.roots[0]!.path).toBe("/Volumes/data/src");
  });

  it("옛 설정의 agents 키 — 정해진 문구로 거절한다(다른 오류보다 먼저)", () => {
    const e = errorOf(() =>
      load({
        serverUrl: "https://chat.example.com",
        claudeConfigDir: "~/.dodok-runner/claude",
        agents: [{ id: "coder", name: "코더", workdir: "~/src/my-repo", model: "sonnet" }],
      }),
    );
    expect(e.message).toBe("에이전트는 이제 앱에서 만듭니다 — 설정에서 agents 를 지우고 roots 를 적으세요");
    expect(LEGACY_AGENTS_MESSAGE).toBe(e.message);
  });

  it("programs.claude.configDir 이 없어도 받는다 — 해석된 값에도 없다", () => {
    const { config } = load({ ...baseConfig, programs: { claude: {} } });
    expect(config.programs.claude).toBeDefined();
    expect(config.programs.claude?.configDir).toBeUndefined();
    expect(config.programs.claude && "configDir" in config.programs.claude).toBe(false);
  });

  it("configDir 빈 문자열은 거절", () => {
    const e = errorOf(() => load({ ...baseConfig, programs: { claude: { configDir: "" } } }));
    expect(e.message).toContain("programs.claude.configDir");
  });

  it("programs.claude.executable — ~ 를 풀어 쥐고, 없으면 해석된 값에도 없다", () => {
    const { config } = load({
      ...baseConfig,
      programs: { claude: { executable: "~/.local/bin/claude" } },
    });
    expect(config.programs.claude?.executable).toBe("/home/u/.local/bin/claude");
    const none = load(baseConfig).config.programs.claude;
    expect(none && "executable" in none).toBe(false);
    const abs = load({ ...baseConfig, programs: { claude: { executable: "/opt/claude/bin/claude" } } });
    expect(abs.config.programs.claude?.executable).toBe("/opt/claude/bin/claude");
  });

  it("executable 빈 문자열은 거절", () => {
    const e = errorOf(() => load({ ...baseConfig, programs: { claude: { executable: "" } } }));
    expect(e.message).toContain("programs.claude.executable");
  });

  it("권한 상한 — 적지 않으면 default, auto·bypassPermissions 는 받고 모르는 값은 거절", () => {
    const { config } = load({ ...baseConfig, programs: { claude: { configDir: "~/c" } } });
    expect(config.programs.claude?.maxPermissionMode).toBe("default");
    for (const maxPermissionMode of ["auto", "bypassPermissions"] as const) {
      const opened = load({ ...baseConfig, programs: { claude: { configDir: "~/c", maxPermissionMode } } });
      expect(opened.config.programs.claude?.maxPermissionMode).toBe(maxPermissionMode);
    }
    const e = errorOf(() =>
      load({ ...baseConfig, programs: { claude: { configDir: "~/c", maxPermissionMode: "yolo" } } }),
    );
    expect(e.message).toContain("programs.claude.maxPermissionMode");
  });

  it("작업 디렉터리 밖 허용 상한 — 적지 않으면 막힘, 불리언만 받는다", () => {
    expect(load(baseConfig).config.programs.claude?.allowOutsideWorkdir).toBe(false);
    const opened = load({
      ...baseConfig,
      programs: { claude: { configDir: "~/c", allowOutsideWorkdir: true } },
    });
    expect(opened.config.programs.claude?.allowOutsideWorkdir).toBe(true);
    const e = errorOf(() =>
      load({ ...baseConfig, programs: { claude: { configDir: "~/c", allowOutsideWorkdir: "yes" } } }),
    );
    expect(e.message).toContain("programs.claude.allowOutsideWorkdir");
  });

  it("programs 에 적지 않은 프로그램은 꺼진 것이다 — 모르는 프로그램 키는 거절", () => {
    const { config } = load({ ...baseConfig, programs: {} });
    expect(config.programs).toEqual({});
    const e = errorOf(() => load({ ...baseConfig, programs: { gemini: { configDir: "~/g" } } }));
    expect(e.message).toContain("programs");
  });

  it("상한 도구 목록·늘 막는 도구를 받는다", () => {
    const { config } = load({
      ...baseConfig,
      programs: {
        claude: { configDir: "~/c", disallowedTools: ["WebFetch"], allowedToolsCeiling: ["Read", "Grep"] },
      },
    });
    expect(config.programs.claude).toMatchObject({
      disallowedTools: ["WebFetch"],
      allowedToolsCeiling: ["Read", "Grep"],
    });
  });

  it("roots 가 비어도 받는다 — 봇만 쓰는 러너(러너 봇 스펙 B1)", () => {
    expect(load({ ...baseConfig, roots: [] }).config.roots).toEqual([]);
  });

  it("botsDir — 없으면 ~/.dodok-runner/bots, 적으면 ~ 를 푼다, 빈 문자열은 거절", () => {
    expect(load(baseConfig).config.botsDir).toBe("/home/u/.dodok-runner/bots");
    expect(load({ ...baseConfig, botsDir: "~/my-bots" }).config.botsDir).toBe("/home/u/my-bots");
    expect(errorOf(() => load({ ...baseConfig, botsDir: "" })).message).toContain("botsDir");
  });

  it("tokenFile 이 있으면 그 파일에서 읽고 끝 줄바꿈을 걷는다", () => {
    const { token } = load(
      { ...baseConfig, tokenFile: "~/.dodok-runner/token" },
      { env: {}, extra: { "/home/u/.dodok-runner/token": { content: `${TOKEN}\n`, mode: 0o100600 } } },
    );
    expect(token).toBe(TOKEN);
  });

  it("tokenFile 권한이 0600 이 아니면 경고한다 — 경고에 토큰이 없다", () => {
    const { warnings } = load(
      { ...baseConfig, tokenFile: "~/.dodok-runner/token" },
      { env: {}, extra: { "/home/u/.dodok-runner/token": { content: TOKEN, mode: 0o100644 } } },
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/tokenFile/);
    expect(warnings[0]).toMatch(/0600/);
    expect(warnings[0]).toMatch(/0644/);
    expect(warnings[0]).not.toContain(TOKEN);
  });

  it("틀린 JSON — 한 줄로 알린다", () => {
    const e = errorOf(() => load("{ serverUrl: "));
    expect(e.message).toMatch(/JSON/);
    expect(e.message).not.toContain("\n");
  });

  it("대문자 루트 id — 키 경로가 든 한 줄, 토큰 값은 싣지 않는다", () => {
    const e = errorOf(() => load({ ...baseConfig, roots: [{ ...baseConfig.roots[0], id: "Src" }] }));
    expect(e.message).toContain("roots[0].id");
    expect(e.message).not.toContain("\n");
    expect(e.message).not.toContain(TOKEN);
  });

  it("스키마 오류가 여럿이면 한 줄에 모두 싣는다", () => {
    const e = errorOf(() => load({ ...baseConfig, serverUrl: "nope", maxConcurrentRuns: 99 }));
    expect(e.message).toContain("serverUrl");
    expect(e.message).toContain("maxConcurrentRuns");
    expect(e.message).not.toContain("\n");
  });

  it("없는 루트 path — 키 경로와 라벨만, 경로 원문은 싣지 않는다", () => {
    const e = errorOf(() =>
      load({ ...baseConfig, roots: [{ id: "src", path: "~/src/gone", label: "gone-repo" }] }),
    );
    expect(e.message).toContain("roots[0].path");
    expect(e.message).toContain("gone-repo");
    expect(e.message).not.toContain("/home/u");
    expect(e.message).not.toContain("~/src/gone");
  });

  it("루트 path 가 파일이면 디렉터리가 아니라고 알린다", () => {
    const e = errorOf(() =>
      load(
        { ...baseConfig, roots: [{ id: "src", path: "/srv/file.txt" }] },
        { extra: { "/srv/file.txt": { content: "x" } } },
      ),
    );
    expect(e.message).toContain("roots[0].path");
    expect(e.message).not.toContain("/srv");
  });

  it("토큰이 어디에도 없으면 두 자리를 모두 가리킨다", () => {
    const e = errorOf(() => load(baseConfig, { env: {} }));
    expect(e.message).toContain("tokenFile");
    expect(e.message).toContain("DODOK_RUNNER_TOKEN");
  });

  it("tokenFile 을 읽을 수 없으면 env 로 넘어가지 않고 멈춘다 — 경로 원문 없음", () => {
    const e = errorOf(() => load({ ...baseConfig, tokenFile: "~/.dodok-runner/token" }));
    expect(e.message).toContain("tokenFile");
    expect(e.message).not.toContain("/home/u");
  });

  it("같은 루트 id 가 둘이면 거절한다", () => {
    const e = errorOf(() => load({ ...baseConfig, roots: [baseConfig.roots[0], baseConfig.roots[0]] }));
    expect(e.message).toContain("roots[1].id");
  });

  it("설정 파일 본문에 토큰 키를 두면 거절한다 — 토큰은 tokenFile·env 에만", () => {
    const e = errorOf(() => load({ ...baseConfig, token: TOKEN }));
    expect(e.message).toContain("token");
    expect(e.message).not.toContain(TOKEN);
  });

  it("설정 파일이 없으면 --config 를 가리킨다", () => {
    const e = errorOf(() =>
      loadRunnerConfig("/nope/config.json", { HOME, DODOK_RUNNER_TOKEN: TOKEN }, memFs({})),
    );
    expect(e.message).toMatch(/--config/);
    expect(e.message).not.toContain("/nope");
  });
});

describe("천장 — 옛 모양은 전체가 천장, 새 모양은 ceiling 묶음만(러너 설정 앱 스펙)", () => {
  it("legacy file is read as a full ceiling", () => {
    // 사용자 맥 모양 — 최상위 roots·programs.claude 에 auto·밖 접근 허용
    const loaded = load(
      {
        serverUrl: "https://chat.example.com",
        tokenFile: "~/.dodok-runner/token",
        roots: [{ id: "src", path: "~/src", label: "내 저장소" }],
        programs: { claude: { maxPermissionMode: "auto", allowOutsideWorkdir: true } },
      },
      { env: {}, extra: { "/home/u/.dodok-runner/token": { content: TOKEN, mode: 0o100600 } } },
    );
    expect(loaded.legacy).toBe(true);
    expect(loaded.ceiling).toEqual({
      roots: [{ id: "src", path: "/home/u/src", label: "내 저장소" }],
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
    });
    // 앱 설정을 받기 전의 실효값은 지금까지와 같다
    expect(loaded.config.roots).toEqual([{ id: "src", path: "/home/u/src", label: "내 저장소" }]);
    expect(loaded.config.programs.claude).toEqual({
      maxPermissionMode: "auto",
      disallowedTools: [],
      allowedToolsCeiling: null,
      allowOutsideWorkdir: true,
    });
    expect(loaded.config.tokenFile).toBe("/home/u/.dodok-runner/token");
  });

  it("legacy omitted security fields are ceilings", () => {
    const { ceiling } = load({ serverUrl: "https://chat.example.com", roots: [], programs: { claude: {} } });
    // 적지 않은 보안 칸은 스키마 기본값이 천장 — 적지 않은 프로그램(codex…)은 programs 에 없어 금지
    expect(ceiling).toEqual({
      roots: [],
      appMcp: "http",
      appMcpCommands: null,
      programs: {
        claude: {
          maxPermissionMode: "default",
          disallowedTools: [],
          allowedToolsCeiling: null,
          allowOutsideWorkdir: false,
        },
      },
    });
    // 보안과 무관한 칸은 적었을 때만 천장
    const written = load({ ...baseConfig, maxConcurrentRuns: 2, browse: false }).ceiling;
    expect([written?.maxConcurrentRuns, written?.browse]).toEqual([2, false]);
  });

  it("new file without ceiling has no ceiling", () => {
    const loaded = load({
      serverUrl: "https://chat.example.com",
      programs: { claude: { configDir: "~/.dodok-runner/claude" } },
    });
    expect(loaded.legacy).toBe(false);
    expect(loaded.ceiling).toBeNull();
    // 받기 전 실효값 — 안전한 기본값, 루트 없음. 머신 값(configDir)은 그대로
    expect(loaded.config).toMatchObject({
      roots: [],
      maxConcurrentRuns: 3,
      browse: true,
      appMcp: "http",
      remoteUpdate: true,
      botsDir: "/home/u/.dodok-runner/bots",
      programs: {
        claude: {
          configDir: "/home/u/.dodok-runner/claude",
          maxPermissionMode: "default",
          disallowedTools: [],
          allowedToolsCeiling: null,
        },
      },
    });
    expect(loaded.config.programs.claude?.allowOutsideWorkdir).toBeFalsy();
  });

  it("새 모양 ceiling — 적은 칸만, 루트는 realpath, 적은 프로그램만", () => {
    const loaded = load(
      {
        serverUrl: "https://chat.example.com",
        ceiling: {
          roots: [{ id: "src", path: "~/src" }],
          programs: { claude: { maxPermissionMode: "acceptEdits" } },
        },
      },
      { extra: { "/home/u/src": { dir: true, realpath: "/Volumes/d/src" } } },
    );
    expect(loaded.legacy).toBe(false);
    expect(loaded.ceiling).toEqual({
      roots: [{ id: "src", path: "/Volumes/d/src", label: "src" }],
      programs: { claude: { maxPermissionMode: "acceptEdits" } },
    });
    expect(loaded.config.programs.claude?.maxPermissionMode).toBe("acceptEdits");
    expect(loaded.config.roots).toEqual([{ id: "src", path: "/Volumes/d/src", label: "src" }]);
  });

  it("ceiling.roots [] forbids roots", () => {
    const loaded = load({ serverUrl: "https://chat.example.com", ceiling: { roots: [] } });
    expect(loaded.ceiling).toEqual({ roots: [] });
    const none = load({ serverUrl: "https://chat.example.com", ceiling: {} });
    expect(none.ceiling).toEqual({});
    expect(none.ceiling && "roots" in none.ceiling).toBe(false);
  });

  it("새 모양 ceiling 의 없는 루트 — 키 경로와 라벨만", () => {
    const e = errorOf(() =>
      load({
        serverUrl: "https://chat.example.com",
        ceiling: { roots: [{ id: "g", path: "~/gone", label: "gone" }] },
      }),
    );
    expect(e.message).toContain("ceiling.roots[0].path");
    expect(e.message).not.toContain("/home/u");
  });

  it("mixed shapes rejected", () => {
    const e = errorOf(() => load({ ...baseConfig, ceiling: {} }));
    expect(e.message).toContain("ceiling");
    expect(e.message).toContain("roots");
    // 새 모양에 옛 최상위 실행 키 — strict 가 거절한다
    expect(errorOf(() => load({ serverUrl: "https://chat.example.com", browse: false })).message).toContain(
      "browse",
    );
    expect(
      errorOf(() =>
        load({ serverUrl: "https://chat.example.com", programs: { claude: { maxPermissionMode: "auto" } } }),
      ).message,
    ).toContain("programs.claude");
  });
});

describe("expandHome — --config 인자와 설정 파일 안 경로가 함께 쓴다(리뷰 M6)", () => {
  it("`~` 하나·`~/…`·상대·절대", () => {
    expect(expandHome("~", "/home/u")).toBe("/home/u");
    expect(expandHome("~/.dodok-runner/config.json", "/home/u")).toBe("/home/u/.dodok-runner/config.json");
    expect(expandHome("/etc/x.json", "/home/u")).toBe("/etc/x.json");
    expect(expandHome("rel/x.json", "/home/u")).toBe(resolve("rel/x.json"));
    expect(expandHome("~other/x", "/home/u")).toBe(resolve("~other/x"));
  });

  it("--config 인자 — 없으면 ~/.dodok-runner/config.json, 있으면 `~` 를 푼다(main 이 쓴다)", () => {
    expect(resolveConfigPath(undefined, "/home/u")).toBe("/home/u/.dodok-runner/config.json");
    expect(resolveConfigPath("~/alt.json", "/home/u")).toBe("/home/u/alt.json");
    expect(resolveConfigPath("~", "/home/u")).toBe("/home/u");
  });
});
