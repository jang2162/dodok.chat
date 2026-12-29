import { describe, expect, it } from "vitest";
import {
  ceilingMessage,
  ErrorCode,
  parseCeilingMessage,
  permissionModeRank,
  RUNNER_PERMISSION_MODES,
  RUNNER_PROTOCOL,
  RunnerFsListResult,
  RunnerHelloResult,
  RunnerHello,
  RunnerPermissionMode,
  RunnerProgram,
  RunnerProjectCheckResult,
  RunnerCeilingItem,
  RunnerCommandsList,
  RunnerProjectRef,
  RunnerRelPath,
  RunnerRootId,
  RunnerRunFinal,
  RunnerRunSession,
  RunnerRunStart,
  RunnerWorktreeCreate,
  RunnerWorktreeCreateResult,
  RunnerWorktreeRemove,
  RunnerWorktreeRemoveResult,
  RUNNER_BOT_MCP_UPDATE_MESSAGE,
  DEFAULT_RUNNER_SETTINGS,
  RUNNER_SERVER_FEATURES,
  RunnerCapability,
  RunnerPathCheck,
  RunnerPathCheckResult,
  RunnerSettings,
  RunnerSettingsApply,
  RunnerSettingsReport,
} from "../src";

const ID = "01a09fc9-d204-7551-89d6-38544d07a101";
const CH = "01a09fc9-d204-7551-89d6-38544d07a102";
const MSG = "01a09fc9-d204-7551-89d6-38544d07a103";
const SESSION = "5d3c1c2e-7f0a-4b8e-9c1d-2a3b4c5d6e7f";

const HELLO = {
  runnerProtocol: RUNNER_PROTOCOL,
  runnerVersion: "0.0.0",
  sdkVersion: "0.3.283",
  bundleSha256: null,
  capabilities: ["threads", "interrupt", "approvals", "attachments"],
  roots: [{ id: "src", label: "내 저장소들" }],
  browse: true,
  programs: [
    {
      program: "claude",
      available: true,
      version: "2.1.283",
      auth: "unknown",
      capabilities: ["serverSessionIds", "approvals", "images", "interrupt", "mcpTools", "costs"],
      ceiling: { maxPermissionMode: "acceptEdits", allowedToolsCeiling: null },
    },
  ],
};

const AGENT = {
  program: "claude",
  project: { rootId: "src", relPath: "dodok" },
  model: null,
  permissionMode: "default",
  allowedTools: null,
  disallowedTools: [],
};

const START = {
  deliver: {
    deliveryId: ID,
    kind: "message",
    channelId: CH,
    conversationId: CH,
    conversationTitle: "배포 점검",
    agentId: "r-0123456789",
    sessionKey: `agent:r-0123456789:dodok:channel:${CH}`,
    runId: ID,
    message: {
      id: MSG,
      author: { type: "user", handle: "mia", displayName: "Mia" },
      text: "@coder 안녕",
      attachments: [],
      ts: "2026-10-29T00:00:00.000Z",
    },
    context: { recentMessages: [], participants: [], relayRules: "" },
  },
  providerSessionId: SESSION,
  channelRulesAppend: "",
  turnFacts: "",
  sessionTitle: "",
  agent: AGENT,
};

describe("RunnerRelPath — 서버·러너가 같은 스키마로 거른다", () => {
  it.each(["", "a", "a/b", "my repo/x-1", "a/.hidden", "한글/폴더"])("받는다: %j", (p) => {
    expect(RunnerRelPath.safeParse(p).success).toBe(true);
  });

  it.each([
    ["..", "위로"],
    ["a/../b", "가운데 위로"],
    [".", "점 하나"],
    ["a/./b", "가운데 점 하나"],
    ["a//b", "빈 성분"],
    ["a/", "끝 빈 성분"],
    ["/a", "앞 /"],
    ["a\\b", "백슬래시"],
    ["a\u0000b", "NUL"],
    ["x".repeat(513), "513자"],
  ])("거절한다: %j(%s)", (p) => {
    expect(RunnerRelPath.safeParse(p).success).toBe(false);
  });

  it("512자는 받는다", () => {
    expect(RunnerRelPath.safeParse("x".repeat(512)).success).toBe(true);
  });
});

describe("RunnerRootId", () => {
  it("[a-z0-9-]{1,32}", () => {
    expect(RunnerRootId.safeParse("src").success).toBe(true);
    expect(RunnerRootId.safeParse("my-work-2").success).toBe(true);
    expect(RunnerRootId.safeParse("x".repeat(32)).success).toBe(true);
    for (const bad of ["", "Src", "a_b", "a.b", "x".repeat(33), "a b"]) {
      expect(RunnerRootId.safeParse(bad).success).toBe(false);
    }
  });
});

describe("권한 모드 순서 — 묻지 않고 돌 수 있는 것이 많은 순(스펙 2장)", () => {
  it("plan < dontAsk < default < acceptEdits < auto < bypassPermissions — 끝 둘은 상한이 열어야 쓴다", () => {
    expect(RUNNER_PERMISSION_MODES).toEqual([
      "plan",
      "dontAsk",
      "default",
      "acceptEdits",
      "auto",
      "bypassPermissions",
    ]);
    expect(permissionModeRank("plan")).toBeLessThan(permissionModeRank("dontAsk"));
    expect(permissionModeRank("dontAsk")).toBeLessThan(permissionModeRank("default"));
    expect(permissionModeRank("default")).toBeLessThan(permissionModeRank("acceptEdits"));
    expect(permissionModeRank("auto")).toBeGreaterThan(permissionModeRank("acceptEdits"));
    expect(permissionModeRank("bypassPermissions")).toBeGreaterThan(permissionModeRank("auto"));
    expect(RunnerPermissionMode.parse("bypassPermissions")).toBe("bypassPermissions");
    for (const mode of ["auto", "bypassPermissions"] as const)
      expect(
        RunnerRunStart.parse({ ...START, agent: { ...AGENT, permissionMode: mode } }).agent.permissionMode,
      ).toBe(mode);
    expect(RunnerRunStart.safeParse({ ...START, agent: { ...AGENT, permissionMode: "yolo" } }).success).toBe(
      false,
    );
  });
});

describe("RunnerHello", () => {
  it("roots·browse·programs 를 받는다", () => {
    expect(RunnerHello.parse(HELLO)).toEqual(HELLO);
    expect(RunnerProgram.options).toEqual(["claude", "codex", "opencode"]);
  });

  it("옛 키(agents·claudeCodeVersion)가 있으면 거절한다 — strict", () => {
    expect(RunnerHello.safeParse({ ...HELLO, agents: [] }).success).toBe(false);
    expect(RunnerHello.safeParse({ ...HELLO, claudeCodeVersion: "2.1.283" }).success).toBe(false);
  });

  it("루트는 id·label 뿐 — path 를 실으면 거절, 17개도 거절", () => {
    expect(
      RunnerHello.safeParse({ ...HELLO, roots: [{ id: "src", label: "x", path: "/home/u/src" }] }).success,
    ).toBe(false);
    const roots = Array.from({ length: 17 }, (_, i) => ({ id: `r${i}`, label: `r${i}` }));
    expect(RunnerHello.safeParse({ ...HELLO, roots }).success).toBe(false);
  });

  it("프로그램 능력은 문자열이면 받는다 — 모르는 값은 서버가 버린다", () => {
    const programs = [{ ...HELLO.programs[0], capabilities: ["future-cap"] }];
    expect(RunnerHello.safeParse({ ...HELLO, programs }).success).toBe(true);
  });

  it("hello 프로그램 상태 — login 은 default·dedicated 를 받고 없어도 받는다", () => {
    for (const login of ["default", "dedicated"] as const) {
      const programs = [{ ...HELLO.programs[0], login }];
      expect(RunnerHello.parse({ ...HELLO, programs }).programs[0]?.login).toBe(login);
    }
    expect(RunnerHello.parse(HELLO).programs[0]?.login).toBeUndefined();
  });

  it("hello 프로그램 상태 — cli 는 installed·bundled 를 받고 없어도(옛 러너) 받는다", () => {
    for (const cli of ["installed", "bundled"] as const) {
      const programs = [{ ...HELLO.programs[0], cli }];
      expect(RunnerHello.parse({ ...HELLO, programs }).programs[0]?.cli).toBe(cli);
    }
    expect(RunnerHello.parse(HELLO).programs[0]?.cli).toBeUndefined();
  });

  it("새 러너의 모르는 값 하나로 hello 전체를 거절하지 않는다 — cli·login·추론 강도·넓은 목록", () => {
    const models = [{ value: "gpt", displayName: "GPT", efforts: ["low", "ultra", "max"] }];
    const programs = [{ ...HELLO.programs[0], cli: "npm", login: "shared", models, modelCatalog: "x" }];
    const status = RunnerHello.parse({ ...HELLO, programs }).programs[0]!;
    expect(status.cli).toBeUndefined();
    expect(status.login).toBeUndefined();
    expect(status.models).toEqual([{ value: "gpt", displayName: "GPT", efforts: ["low", "max"] }]);
    expect(status.modelCatalog).toBeUndefined();
  });

  it("상한 권한 모드는 auto·bypassPermissions 까지 받는다, 모르는 값은 거절", () => {
    const withMax = (maxPermissionMode: string) => [
      { ...HELLO.programs[0], ceiling: { maxPermissionMode, allowedToolsCeiling: null } },
    ];
    for (const mode of ["auto", "bypassPermissions"])
      expect(RunnerHello.safeParse({ ...HELLO, programs: withMax(mode) }).success, mode).toBe(true);
    expect(RunnerHello.safeParse({ ...HELLO, programs: withMax("yolo") }).success).toBe(false);
  });

  it("hello 결과 — 받음·판본 불일치", () => {
    expect(RunnerHelloResult.parse({ ok: true, serverVersion: "x" })).toEqual({
      ok: true,
      serverVersion: "x",
    });
    expect(RunnerHelloResult.safeParse({ ok: false, code: "PROTOCOL_MISMATCH", message: "m" }).success).toBe(
      true,
    );
    expect(RunnerHelloResult.safeParse({ ok: false, code: "RATE_LIMITED", message: "m" }).success).toBe(
      false,
    );
  });
});

describe("RunnerRunStart", () => {
  it("지금 것 + agent, providerSessionId 는 선택", () => {
    expect(RunnerRunStart.parse(START).agent).toEqual(AGENT);
    const { providerSessionId: _, ...noSession } = START;
    expect(RunnerRunStart.safeParse(noSession).success).toBe(true);
  });

  it("agent 의 relPath·rootId 는 같은 스키마로 거른다", () => {
    const bad = (project: object) =>
      RunnerRunStart.safeParse({ ...START, agent: { ...AGENT, project } }).success;
    expect(bad({ rootId: "src", relPath: "../etc" })).toBe(false);
    expect(bad({ rootId: "Src", relPath: "a" })).toBe(false);
    expect(bad({ rootId: "src", relPath: "" })).toBe(true);
  });

  it("agent 가 없으면 거절 — 서버가 에이전트 정의를 통째로 싣는다", () => {
    const { agent: _, ...v1 } = START;
    expect(RunnerRunStart.safeParse(v1).success).toBe(false);
  });
});

describe("봇 런 — project 대신 bot(러너 봇 스펙 B2·B7)", () => {
  const { project: _, ...noProject } = AGENT;
  const BOT = { id: "r-0123456789", soul: "# 리뷰 봇\n" };

  it("bot 만 실으면 받는다, project·bot 둘 다/둘 다 없음은 거절", () => {
    expect(RunnerRunStart.parse({ ...START, agent: { ...noProject, bot: BOT } }).agent.bot).toEqual(BOT);
    expect(RunnerRunStart.safeParse({ ...START, agent: { ...AGENT, bot: BOT } }).success).toBe(false);
    expect(RunnerRunStart.safeParse({ ...START, agent: noProject }).success).toBe(false);
  });

  it.each([
    "r-../../etc",
    "r-0123456789/..",
    "R-0123456789",
    "r-012345678",
    "r-0123456789a",
    "../r-0123456789",
    "",
  ])("봇 id 는 r-hex10 만 — %j 거절", (id) => {
    expect(RunnerRunStart.safeParse({ ...START, agent: { ...noProject, bot: { ...BOT, id } } }).success).toBe(
      false,
    );
  });

  it("천장 항목 bot·명령 목록 봇 갈래", () => {
    expect(RunnerCeilingItem.parse("bot")).toBe("bot");
    expect(RunnerCommandsList.parse({ bot: { id: "r-0123456789" } })).toEqual({
      bot: { id: "r-0123456789" },
    });
    expect(RunnerCommandsList.safeParse({ bot: { id: "../x" } }).success).toBe(false);
  });
});

describe("세션 설정 — effort·컨텍스트 사용량", () => {
  it("effort 없는 옛 run.start.agent 도 받고, 단계의 이름은 프로그램의 것이라 꼴만 본다", () => {
    expect(RunnerRunStart.parse(START).agent.effort).toBeUndefined();
    expect(RunnerRunStart.parse({ ...START, agent: { ...AGENT, effort: "high" } }).agent.effort).toBe("high");
    expect(RunnerRunStart.parse({ ...START, agent: { ...AGENT, effort: null } }).agent.effort).toBeNull();
    expect(RunnerRunStart.parse({ ...START, agent: { ...AGENT, effort: "ultra" } }).agent.effort).toBe(
      "ultra",
    );
    expect(RunnerRunStart.safeParse({ ...START, agent: { ...AGENT, effort: "--yolo x" } }).success).toBe(
      false,
    );
  });

  it("run.final usage 의 contextTokens·contextWindow — 선택, 창 크기 0 은 거절", () => {
    const final = { runId: ID, text: "끝", stopReason: "end_turn", costKind: "api" };
    const usage = { inputTokens: 10, outputTokens: 3, contextTokens: 32100, contextWindow: 200000 };
    expect(RunnerRunFinal.parse({ ...final, usage }).usage).toEqual(usage);
    expect(RunnerRunFinal.safeParse({ ...final, usage: { inputTokens: 1 } }).success).toBe(true);
    expect(RunnerRunFinal.safeParse({ ...final, usage: { ...usage, contextWindow: 0 } }).success).toBe(false);
    expect(RunnerRunFinal.safeParse({ ...final, usage: { ...usage, contextTokens: -1 } }).success).toBe(
      false,
    );
  });
});

describe("둘러보기·프로젝트 확인·세션 프레임", () => {
  it("fs.list 요청·결과", () => {
    expect(RunnerProjectRef.safeParse({ rootId: "src", relPath: "a/b" }).success).toBe(true);
    expect(RunnerProjectRef.safeParse({ rootId: "src", relPath: "a/../b" }).success).toBe(false);
    const ok = { ok: true, entries: [{ name: "dodok", isGitRepo: true }], truncated: false };
    expect(RunnerFsListResult.parse(ok)).toEqual(ok);
    expect(RunnerFsListResult.safeParse({ ok: false, code: "FORBIDDEN" }).success).toBe(true);
    expect(RunnerFsListResult.safeParse({ ok: false, code: "NOT_FOUND" }).success).toBe(true);
    expect(RunnerFsListResult.safeParse({ ok: false, code: "INTERNAL" }).success).toBe(false);
    const many = {
      ok: true,
      entries: Array.from({ length: 501 }, (_, i) => ({ name: `d${i}`, isGitRepo: false })),
      truncated: true,
    };
    expect(RunnerFsListResult.safeParse(many).success).toBe(false);
  });

  it("project.check 결과 — 사유 넷", () => {
    expect(RunnerProjectCheckResult.safeParse({ ok: true, isGitRepo: false }).success).toBe(true);
    for (const reason of ["root_missing", "not_found", "not_directory", "outside_root"]) {
      expect(RunnerProjectCheckResult.safeParse({ ok: false, reason }).success).toBe(true);
    }
    expect(RunnerProjectCheckResult.safeParse({ ok: false, reason: "nope" }).success).toBe(false);
  });

  it("project.check ok 의 isGitTop — 옛 러너(없음)도 통과", () => {
    expect(RunnerProjectCheckResult.parse({ ok: true, isGitRepo: true, isGitTop: true })).toEqual({
      ok: true,
      isGitRepo: true,
      isGitTop: true,
    });
    expect(RunnerProjectCheckResult.parse({ ok: true, isGitRepo: true })).toEqual({
      ok: true,
      isGitRepo: true,
    });
  });

  it("worktree.create 요청·결과", () => {
    const ref = { rootId: "src", relPath: "dodok" };
    const target = { rootId: "src", relPath: "dodok/.worktrees/feat" };
    expect(RunnerWorktreeCreate.safeParse({ repo: ref, target, branch: "dodok/feat" }).success).toBe(true);
    expect(RunnerWorktreeCreate.safeParse({ repo: ref, target, branch: "" }).success).toBe(false);
    expect(RunnerWorktreeCreate.safeParse({ repo: ref, target, branch: "b".repeat(201) }).success).toBe(
      false,
    );
    expect(
      RunnerWorktreeCreate.safeParse({ repo: ref, target: { rootId: "src", relPath: "../x" }, branch: "b" })
        .success,
    ).toBe(false);
    const ok = { ok: true, created: true, adopted: false, base: "abc1234" };
    expect(RunnerWorktreeCreateResult.parse(ok)).toEqual(ok);
    expect(RunnerWorktreeCreateResult.safeParse({ ...ok, base: "a".repeat(65) }).success).toBe(false);
    for (const reason of [
      "not_git",
      "is_worktree",
      "target_exists",
      "outside_root",
      "root_missing",
      "branch_in_use",
      "invalid_branch",
      "git_failed",
    ]) {
      expect(RunnerWorktreeCreateResult.safeParse({ ok: false, reason }).success, reason).toBe(true);
    }
    expect(RunnerWorktreeCreateResult.safeParse({ ok: false, reason: "dirty" }).success).toBe(false);
    expect(
      RunnerWorktreeCreateResult.safeParse({ ok: false, reason: "git_failed", message: "m".repeat(200) })
        .success,
    ).toBe(true);
    expect(
      RunnerWorktreeCreateResult.safeParse({ ok: false, reason: "git_failed", message: "m".repeat(201) })
        .success,
    ).toBe(false);
  });

  it("worktree.remove 요청·결과", () => {
    const ref = { rootId: "src", relPath: "dodok" };
    expect(
      RunnerWorktreeRemove.safeParse({
        repo: ref,
        target: { rootId: "src", relPath: "dodok/.worktrees/feat" },
      }).success,
    ).toBe(true);
    expect(RunnerWorktreeRemove.safeParse({ repo: ref }).success).toBe(false);
    expect(RunnerWorktreeRemoveResult.parse({ ok: true })).toEqual({ ok: true });
    for (const reason of ["dirty", "not_worktree", "git_failed"]) {
      expect(RunnerWorktreeRemoveResult.safeParse({ ok: false, reason }).success, reason).toBe(true);
    }
    expect(RunnerWorktreeRemoveResult.safeParse({ ok: false, reason: "target_exists" }).success).toBe(false);
    expect(
      RunnerWorktreeRemoveResult.safeParse({ ok: false, reason: "dirty", message: "m".repeat(201) }).success,
    ).toBe(false);
  });

  it("run.session", () => {
    expect(RunnerRunSession.safeParse({ runId: ID, providerSessionId: "thread_abc" }).success).toBe(true);
    expect(RunnerRunSession.safeParse({ runId: ID, providerSessionId: "" }).success).toBe(false);
  });

  it("천장 거절의 글 — 자리의 까닭은 항목 뒤에 붙고, 옛 러너의 항목만 온 글과 모르는 글도 읽는다", () => {
    expect(ceilingMessage("path", "not_found")).toBe("path:not_found");
    expect(ceilingMessage("root")).toBe("root");
    expect(parseCeilingMessage("path:not_directory")).toEqual({ item: "path", reason: "not_directory" });
    expect(parseCeilingMessage("path")).toEqual({ item: "path" });
    expect(parseCeilingMessage("path:/Users/someone/secret")).toEqual({ item: "path" });
    expect(parseCeilingMessage("root:not_found")).toEqual({ item: "root" });
    expect(parseCeilingMessage("/Users/someone/secret")).toBeNull();
  });

  it("ErrorCode 에 RUNNER_CEILING", () => {
    expect(ErrorCode.safeParse("RUNNER_CEILING").success).toBe(true);
  });
});

describe("봇 도구 — hello 천장·run.start bot(러너 봇 2부 스펙 T3·T5·T7)", () => {
  const { project: _, ...noProject } = AGENT;
  const BOT = { id: "r-0123456789", soul: "# 봇\n" };
  const ceiling = HELLO.programs[0]!.ceiling;

  it("옛 hello(천장에 appMcp 없음)는 그대로, 새 hello 는 천장 안에 appMcp·appMcpCommands", () => {
    expect(RunnerHello.parse(HELLO).programs[0]?.ceiling.appMcp).toBeUndefined();
    const hello = {
      ...HELLO,
      programs: [{ ...HELLO.programs[0], ceiling: { ...ceiling, appMcp: "all", appMcpCommands: ["npx"] } }],
    };
    expect(RunnerHello.parse(hello).programs[0]?.ceiling).toEqual({
      ...ceiling,
      appMcp: "all",
      appMcpCommands: ["npx"],
    });
    const bad = { ...HELLO, programs: [{ ...HELLO.programs[0], ceiling: { ...ceiling, appMcp: "stdio" } }] };
    expect(RunnerHello.safeParse(bad).success).toBe(false);
    // 최상위에는 새 키를 두지 않는다 — strict
    expect(RunnerHello.safeParse({ ...HELLO, appMcp: "http" }).success).toBe(false);
  });

  it("bot 에 mcpServers·mcpAutoAllow·builtinTools 를 싣는다 — 없어도 받는다", () => {
    const bot = {
      ...BOT,
      mcpServers: { gh: { type: "http", url: "https://example.com/mcp", headers: { A: "b" } } },
      mcpAutoAllow: { gh: { mode: "tools", tools: ["search"] } },
      builtinTools: ["runnerControl"],
    };
    expect(RunnerRunStart.parse({ ...START, agent: { ...noProject, bot } }).agent.bot).toEqual(bot);
    expect(RunnerRunStart.parse({ ...START, agent: { ...noProject, bot: BOT } }).agent.bot).toEqual(BOT);
  });

  it("서버를 믿지 않는다 — dodok 이름·틀린 꼴의 MCP 는 run.start 째로 거절", () => {
    const bad = { ...BOT, mcpServers: { dodok: { type: "http", url: "https://example.com/" } } };
    expect(RunnerRunStart.safeParse({ ...START, agent: { ...noProject, bot: bad } }).success).toBe(false);
  });

  it("옛 러너 문구", () => {
    expect(RUNNER_BOT_MCP_UPDATE_MESSAGE).toBe("러너를 업데이트하세요(봇 도구는 0.10.0부터)");
  });
});

describe("러너 설정 — 앱이 정본, 러너가 천장과 겹친다(러너 설정 앱 스펙)", () => {
  it("기본값은 안전한 첫 값 — claude 켜짐·default·밖 접근 막음·http·3·둘러보기·루트 없음", () => {
    expect(RunnerSettings.parse(DEFAULT_RUNNER_SETTINGS)).toEqual(DEFAULT_RUNNER_SETTINGS);
    expect(DEFAULT_RUNNER_SETTINGS).toEqual({
      roots: [],
      maxConcurrentRuns: 3,
      browse: true,
      appMcp: "http",
      appMcpCommands: null,
      programs: {
        claude: {
          enabled: true,
          maxPermissionMode: "default",
          disallowedTools: [],
          allowedToolsCeiling: null,
          allowOutsideWorkdir: false,
        },
      },
    });
  });

  it("루트 두 모양 — 경로·천장 루트 + 상대 경로", () => {
    const roots = [
      { id: "src", label: "내 저장소", source: { kind: "path", path: "~/src" } },
      { id: "work", label: "일", source: { kind: "ceiling", ceilingRootId: "work", relPath: "a/b" } },
    ];
    expect(RunnerSettings.parse({ ...DEFAULT_RUNNER_SETTINGS, roots }).roots).toEqual(roots);
    const bad = [
      { id: "x", label: "x", source: { kind: "ceiling", ceilingRootId: "work", relPath: "../a" } },
    ];
    expect(RunnerSettings.safeParse({ ...DEFAULT_RUNNER_SETTINGS, roots: bad }).success).toBe(false);
  });

  it("동시 실행 수 1~16", () => {
    expect(RunnerSettings.safeParse({ ...DEFAULT_RUNNER_SETTINGS, maxConcurrentRuns: 17 }).success).toBe(
      false,
    );
    expect(RunnerSettings.safeParse({ ...DEFAULT_RUNNER_SETTINGS, maxConcurrentRuns: 0 }).success).toBe(
      false,
    );
    expect(RunnerSettings.safeParse({ ...DEFAULT_RUNNER_SETTINGS, maxConcurrentRuns: 16 }).success).toBe(
      true,
    );
  });

  it("appMcpCommands 는 실행 파일 이름(basename)만 — 러너 설정과 같은 규칙", () => {
    const ok = (appMcpCommands: unknown) =>
      RunnerSettings.safeParse({ ...DEFAULT_RUNNER_SETTINGS, appMcpCommands }).success;
    expect(ok(["npx", "uvx"])).toBe(true);
    expect(ok(null)).toBe(true);
    expect(ok(["/usr/bin/npx"])).toBe(false);
    expect(ok(["bin\\npx"])).toBe(false);
    expect(ok(["../npx"])).toBe(false);
    expect(ok([""])).toBe(false);
    expect(ok(["a".repeat(128)])).toBe(true);
    expect(ok(["a".repeat(129)])).toBe(false);
  });

  it("roots 의 id 가 겹치면 거절 — 라벨은 겹쳐도 된다", () => {
    const root = (id: string, label: string) => ({
      id,
      label,
      source: { kind: "path", path: `/home/x/${id}` },
    });
    expect(
      RunnerSettings.safeParse({ ...DEFAULT_RUNNER_SETTINGS, roots: [root("a", "같음"), root("b", "같음")] })
        .success,
    ).toBe(true);
    expect(
      RunnerSettings.safeParse({ ...DEFAULT_RUNNER_SETTINGS, roots: [root("a", "하나"), root("a", "둘")] })
        .success,
    ).toBe(false);
  });

  it("apply·report·path.check 모양", () => {
    expect(RunnerSettingsApply.safeParse({ version: 0, settings: DEFAULT_RUNNER_SETTINGS }).success).toBe(
      false,
    );
    expect(RunnerSettingsApply.safeParse({ version: 1, settings: DEFAULT_RUNNER_SETTINGS }).success).toBe(
      true,
    );
    const report = {
      version: 2,
      hasCeiling: true,
      roots: [{ id: "src", status: "outside_ceiling" }],
      clipped: ["programs.claude.maxPermissionMode"],
      ceiling: {
        roots: [{ id: "src", label: "src" }],
        programs: { claude: { maxPermissionMode: "acceptEdits" } },
      },
    };
    expect(RunnerSettingsReport.parse(report)).toEqual(report);
    expect(RunnerSettingsReport.safeParse({ ...report, ceiling: null, hasCeiling: false }).success).toBe(
      true,
    );
    // 실효 프로그램 상한(선택) — 옛 러너는 싣지 않는다
    const programs = {
      claude: {
        enabled: true,
        maxPermissionMode: "acceptEdits",
        allowedToolsCeiling: ["Read"],
        allowOutsideWorkdir: false,
      },
    };
    expect(RunnerSettingsReport.parse({ ...report, programs })).toEqual({ ...report, programs });
    expect(
      RunnerSettingsReport.safeParse({
        ...report,
        programs: { claude: { ...programs.claude, enabled: undefined } },
      }).success,
    ).toBe(false);
    // 실효 앱 MCP 천장(선택) — 옛 러너는 싣지 않는다, 모르는 모드는 거절
    const mcp = { appMcp: "all", appMcpCommands: ["npx"] };
    expect(RunnerSettingsReport.parse({ ...report, ...mcp })).toEqual({ ...report, ...mcp });
    expect(RunnerSettingsReport.parse({ ...report, appMcp: "off", appMcpCommands: null })).toMatchObject({
      appMcp: "off",
      appMcpCommands: null,
    });
    expect(RunnerSettingsReport.safeParse({ ...report, appMcp: "everything" }).success).toBe(false);
    // 천장 보기에는 경로가 실리지 않는다
    const withPath = { ...report, ceiling: { roots: [{ id: "src", label: "src", path: "/home/x" }] } };
    expect(RunnerSettingsReport.safeParse(withPath).success).toBe(false);
    expect(RunnerPathCheck.safeParse({ path: "" }).success).toBe(false);
    expect(RunnerPathCheckResult.parse({ ok: true })).toEqual({ ok: true });
    expect(RunnerPathCheckResult.safeParse({ ok: false, reason: "outside_ceiling" }).success).toBe(true);
    expect(RunnerPathCheckResult.safeParse({ ok: false, reason: "nope" }).success).toBe(false);
  });

  it("능력 appSettings·appSettingsCeiling·서버 기능 runnerSettings", () => {
    expect(RunnerCapability.safeParse("appSettings").success).toBe(true);
    expect(RunnerCapability.safeParse("appSettingsCeiling").success).toBe(true);
    expect(RUNNER_SERVER_FEATURES).toContain("runnerSettings");
  });

  it("hello 결과에 settings — 없어도 받는다(옛 서버)", () => {
    const settings = { version: 3, settings: DEFAULT_RUNNER_SETTINGS };
    expect(RunnerHelloResult.parse({ ok: true, serverVersion: "x", settings })).toEqual({
      ok: true,
      serverVersion: "x",
      settings,
    });
    expect(RunnerHelloResult.safeParse({ ok: true, serverVersion: "x" }).success).toBe(true);
  });

  it("옛 hello(능력 없음)는 그대로 받는다", () => {
    expect(RunnerHello.safeParse(HELLO).success).toBe(true);
  });
});
