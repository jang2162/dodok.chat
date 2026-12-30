import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTROL_RESULT_UNKNOWN_MESSAGE,
  type ControlResult,
  RUNNER_NAMESPACE,
  RUNNER_PROTOCOL,
  RunnerApprovalRequested,
  RunnerApprovalWithdrawn,
  RunnerControlCall,
  RUNNER_BOT_SOUL_HEADER,
  RunnerCommandsListResult,
  RunnerFsListResult,
  RunnerHello,
  RunnerOutboundPost,
  type RunnerOutboundAck,
  RunnerProjectCheckResult,
  RunnerRunAck,
  RunnerRunError,
  RunnerRunEvent,
  RunnerRunFinal,
  RunnerRunSession,
  RunnerSubagentEvents,
  RunnerTasksUpdate,
  type RunEventBody,
  SUBAGENT_EVENTS_MAX,
  SUBAGENT_TRUNCATED_EVENT,
  type RunnerFollowupRequest,
  type RunnerFollowupResult,
  RunnerWorktreeCreateResult,
  RunnerWorktreeRemoveResult,
  DEFAULT_RUNNER_SETTINGS,
  RunnerPathCheckResult,
  type RunnerProgramStatus,
  RunnerSettingsReport,
  type RunnerSettings,
  type RunnerSettingsApply,
  type RunnerClientToServerEvents,
  type RunnerHelloResult,
  type RunnerRunAgent,
  type RunnerServerToClientEvents,
} from "@dodok/shared";
import { HELLO_TIMEOUT_MS } from "@dodok/runner-adapter";
import { Server, type Socket } from "socket.io";
import { afterEach, describe, expect, it } from "vitest";
import type { ProgramCeiling, ResolvedRunnerConfig, RunnerCeiling } from "../src/config";
import { readSettingsCache, writeSettingsCache } from "../src/settings";
import {
  type BackgroundHooksSlot,
  createBackgroundHooksSlot,
  createRunBridge,
  DETECT_HOLD_MS,
  invalidFields,
  NO_DRIVER_REASON,
  RESTARTING_RUN_MESSAGE,
  startRunnerConnection,
  type RunnerConnection,
  type RunnerConnectionOptions,
} from "../src/connection";
import type { ProgramDriver } from "../src/driver";
import {
  createClaudeDriver,
  MODELS_TIMEOUT_MEMORY_MS,
  MODELS_TIMEOUT_MS,
  toModelOptions,
} from "../src/drivers/claude";
import { VERSION_TIMEOUT_MS } from "../src/drivers/claude/executable";
import { RUNNER_DISALLOWED_TOOLS } from "../src/drivers/claude/run";
import { createFakeSdk, FAKE_MODELS, script, type FakeSdk } from "./helpers/fake-query";
import type { SdkModelInfo } from "../src/drivers/claude/sdk";
import { AGENT, RUN_ID, runStart } from "./helpers/fixtures";

// 태스크 3 의 러너 어댑터 대신 shared 러너 계약(RUNNER_NAMESPACE·이벤트 Zod)으로 말하는 가짜 서버.
// 실제 어댑터와 붙이는 시험은 태스크 3 병합 뒤 따로 한다
const TOKEN = "drn_test_token_value_0123456789abcdefghijklmn";
const RUN_2 = "0192f000-0000-7000-8000-00000000a002";
const RUN_3 = "0192f000-0000-7000-8000-00000000a003";
const SESSION_2 = "0192f000-0000-4000-8000-00000000e002";

type ServerSocket = Socket<RunnerClientToServerEvents, RunnerServerToClientEvents>;

type FakeServer = {
  url: string;
  hellos: RunnerHello[];
  sessions: RunnerRunSession[];
  events: RunnerRunEvent[];
  finals: RunnerRunFinal[];
  errors: RunnerRunError[];
  posts: RunnerOutboundPost[];
  approvals: RunnerApprovalRequested[];
  withdrawn: RunnerApprovalWithdrawn[];
  controls: RunnerControlCall[];
  tasksUpdates: RunnerTasksUpdate[];
  subagentEvents: RunnerSubagentEvents[];
  followups: RunnerFollowupRequest[];
  /** run.followup 에 답하는 법 — 없으면 답하지 않는다(시간 초과) */
  onFollowup?: (req: RunnerFollowupRequest, ack: (r: RunnerFollowupResult) => void) => void;
  /** control.call 에 답하는 법 — 없으면 곧바로 ok */
  onControl?: (socket: ServerSocket, ack: (r: ControlResult) => void) => void;
  postAck: RunnerOutboundAck;
  sockets: ServerSocket[];
  helloResult: RunnerHelloResult;
  /** 거절 ack 를 보낸 같은 틱에 연결을 끊는다 — 실제 러너 어댑터(hello 거절 → disconnect(true))와 같게 */
  disconnectAfterReject?: boolean;
  /** n 번째(0부터) 핸드셰이크를 미들웨어에서 거절할 사유 — 없으면 토큰만 본다 */
  reject?: (attempt: number) => string | undefined;
  handshakes: number;
  close(): Promise<void>;
};

async function startFakeServer(): Promise<FakeServer> {
  const http: HttpServer = createServer();
  const io = new Server<RunnerClientToServerEvents, RunnerServerToClientEvents>(http);
  const server: FakeServer = {
    url: "",
    hellos: [],
    sessions: [],
    events: [],
    finals: [],
    errors: [],
    posts: [],
    approvals: [],
    withdrawn: [],
    controls: [],
    tasksUpdates: [],
    subagentEvents: [],
    followups: [],
    postAck: { ok: true, messageId: "0192f000-0000-7000-8000-0000000000aa" },
    sockets: [],
    // 서버가 백그라운드 작업을 안다 — 표시가 없는 옛 서버는 시험이 helloResult 로 고른다
    helloResult: { ok: true, serverVersion: "test", features: ["backgroundTasks"] },
    handshakes: 0,
    close: async () => {
      await io.close();
    },
  };
  const ns = io.of(RUNNER_NAMESPACE);
  ns.use((socket, next) => {
    const attempt = server.handshakes++;
    const reason = server.reject?.(attempt);
    if (reason) return next(new Error(reason));
    next(socket.handshake.auth.token === TOKEN ? undefined : new Error("UNAUTHORIZED"));
  });
  ns.on("connection", (socket) => {
    server.sockets.push(socket);
    socket.on("hello", (p, ack) => {
      server.hellos.push(RunnerHello.parse(p));
      ack(server.helloResult);
      if (!server.helloResult.ok && server.disconnectAfterReject) socket.disconnect(true);
    });
    socket.on("run.event", (p) => void server.events.push(RunnerRunEvent.parse(p)));
    socket.on("run.final", (p) => void server.finals.push(RunnerRunFinal.parse(p)));
    socket.on("run.error", (p) => void server.errors.push(RunnerRunError.parse(p)));
    socket.on("run.session", (p) => void server.sessions.push(RunnerRunSession.parse(p)));
    socket.on("outbound.post", (p, ack) => {
      server.posts.push(RunnerOutboundPost.parse(p));
      ack(server.postAck);
    });
    socket.on("approval.requested", (p) => void server.approvals.push(RunnerApprovalRequested.parse(p)));
    socket.on("approval.withdrawn", (p) => void server.withdrawn.push(RunnerApprovalWithdrawn.parse(p)));
    socket.on("tasks.update", (p) => void server.tasksUpdates.push(RunnerTasksUpdate.parse(p)));
    socket.on("subagent.events", (p) => void server.subagentEvents.push(RunnerSubagentEvents.parse(p)));
    socket.on("run.followup", (p, ack) => {
      server.followups.push(p);
      server.onFollowup?.(p, ack);
    });
    socket.on("control.call", (p, ack) => {
      server.controls.push(RunnerControlCall.parse(p));
      if (server.onControl) server.onControl(socket, ack);
      else ack({ ok: true, data: null });
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  server.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/`;
  return server;
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("기다린 조건이 오지 않았다");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 루트 src(라벨 「내 저장소들」) 아래 my-repo — 천장 검사가 실제 디렉터리를 realpath 로 본다 */
function tempRoot() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dodok-conn-")));
  const root = join(base, "src");
  mkdirSync(join(root, "my-repo"), { recursive: true });
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  return { base, root, workdir: join(root, "my-repo") };
}

const CLAUDE_CEILING: ProgramCeiling = {
  configDir: AGENT.configDir,
  maxPermissionMode: "acceptEdits",
  disallowedTools: [],
  allowedToolsCeiling: null,
};

const VERSIONS = { runnerVersion: "0.0.0", sdkVersion: "0.3.283", bundleSha256: null };

async function setup(
  opts: {
    maxConcurrentRuns?: number;
    token?: string;
    stopWaitMs?: number;
    reject?: FakeServer["reject"];
    /** 서버의 hello 답 — 기본은 backgroundTasks 를 아는 서버 */
    helloResult?: FakeServer["helloResult"];
    /** onFatal 이 불린 그 순간을 보려고 — fatal 목록에 넣은 뒤 부른다 */
    onFatal?: (code: number) => void;
    browse?: boolean;
    roots?: ResolvedRunnerConfig["roots"];
    programs?: ResolvedRunnerConfig["programs"];
    /** 만든 claude 드라이버를 바꿔 끼운다(detect 가 던지는 드라이버 등) */
    driver?: (claude: ProgramDriver) => ProgramDriver;
    /** claude 드라이버의 baseEnv — detect 가 평소 자리(HOME/.claude·CLAUDE_CONFIG_DIR)를 여기서 읽는다 */
    baseEnv?: NodeJS.ProcessEnv;
    /** 가짜 SDK 를 붙기 전에 고친다(모델 목록 실패 등) */
    sdk?: (fake: FakeSdk) => void;
    modelsTimeoutMs?: number;
    remoteUpdate?: boolean;
    appMcp?: "off" | "http" | "all";
    appMcpCommands?: string[];
    selfUpdate?: RunnerConnectionOptions["selfUpdate"];
    selfRestart?: RunnerConnectionOptions["selfRestart"];
    detectHoldMs?: number;
    /** claude 말고 더 붙일 드라이버 */
    others?: ProgramDriver[];
    /** 백그라운드 작업 훅 자리를 드라이버와 연결에 넘긴다 */
    background?: boolean;
    tasksThrottleMs?: number;
    followupAckTimeoutMs?: number;
    /** 머신 천장 — 없으면 천장 없음 */
    ceiling?: RunnerCeiling | null;
    /** 붙기 전에 설정 캐시(dirs.base/settings-cache.json)에 둘 값 */
    settingsCache?: (dirs: ReturnType<typeof tempRoot>) => RunnerSettingsApply;
  } = {},
) {
  const server = await startFakeServer();
  server.reject = opts.reject;
  if (opts.helloResult) server.helloResult = opts.helloResult;
  cleanups.push(() => server.close());
  const fake: FakeSdk = createFakeSdk();
  opts.sdk?.(fake);
  const logs: string[] = [];
  const fatal: number[] = [];
  const dirs = tempRoot();
  const config: ResolvedRunnerConfig = {
    serverUrl: server.url,
    maxConcurrentRuns: opts.maxConcurrentRuns ?? 3,
    roots: opts.roots ?? [{ id: "src", path: dirs.root, label: "내 저장소들" }],
    botsDir: join(dirs.base, "bots"),
    browse: opts.browse ?? true,
    remoteUpdate: opts.remoteUpdate ?? true,
    appMcp: opts.appMcp ?? "http",
    ...(opts.appMcpCommands === undefined ? {} : { appMcpCommands: opts.appMcpCommands }),
    programs: opts.programs ?? { claude: CLAUDE_CEILING },
  };
  const slot: BackgroundHooksSlot | undefined = opts.background ? createBackgroundHooksSlot() : undefined;
  const cachePath = join(dirs.base, "settings-cache.json");
  if (opts.settingsCache) writeSettingsCache(cachePath, server.url, opts.settingsCache(dirs));
  const conn: RunnerConnection = startRunnerConnection({
    config,
    ceiling: opts.ceiling ?? null,
    settingsCachePath: cachePath,
    home: dirs.base,
    token: opts.token ?? TOKEN,
    ...(slot ? { background: slot } : {}),
    ...(opts.tasksThrottleMs === undefined ? {} : { tasksThrottleMs: opts.tasksThrottleMs }),
    ...(opts.followupAckTimeoutMs === undefined ? {} : { followupAckTimeoutMs: opts.followupAckTimeoutMs }),
    drivers: [
      (opts.driver ?? ((d) => d))(
        createClaudeDriver({
          sdk: fake,
          claudeCodeVersion: "2.1.283",
          baseEnv: opts.baseEnv ?? { PATH: "/usr/bin" },
          closeGraceMs: 30,
          modelsCwd: dirs.root,
          ...(opts.modelsTimeoutMs === undefined ? {} : { modelsTimeoutMs: opts.modelsTimeoutMs }),
          ...(slot ? { hooks: slot.hooks } : {}),
          logger: { info: (m) => logs.push(m) },
        }),
      ),
      ...(opts.others ?? []),
    ],
    versions: VERSIONS,
    logger: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      error: (m) => logs.push(m),
    },
    onFatal: (code) => {
      fatal.push(code);
      opts.onFatal?.(code);
    },
    backoff: { minMs: 20, maxMs: 50 },
    ...(opts.detectHoldMs === undefined ? {} : { detectHoldMs: opts.detectHoldMs }),
    ...(opts.stopWaitMs === undefined ? {} : { stopWaitMs: opts.stopWaitMs }),
    ...(opts.selfUpdate === undefined ? {} : { selfUpdate: opts.selfUpdate }),
    ...(opts.selfRestart === undefined ? {} : { selfRestart: opts.selfRestart }),
  });
  cleanups.push(() => conn.stop());
  return { server, fake, logs, fatal, conn, dirs, slot, cachePath };
}

const sendStart = (socket: ServerSocket, start: ReturnType<typeof runStart>) =>
  socket
    .timeout(2000)
    .emitWithAck("run.start", start)
    .then((a) => RunnerRunAck.parse(a));

/** 현황판의 워크트리를 만들 저장소 — 머신의 git 설정에 기대지 않는다 */
function boardRepo(root: string): void {
  for (const [k, v] of [
    ["GIT_CONFIG_GLOBAL", "/dev/null"],
    ["GIT_CONFIG_NOSYSTEM", "1"],
  ] as const) {
    const saved = process.env[k];
    process.env[k] = v;
    cleanups.push(() => {
      if (saved === undefined) delete process.env[k];
      else process.env[k] = saved;
    });
  }
  const repo = join(root, "app");
  mkdirSync(repo);
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["commit", "-q", "--allow-empty", "-m", "init"],
  ])
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
}
const BOARD_TREE = {
  repo: { rootId: "src", relPath: "app" },
  target: { rootId: "src", relPath: "app/.worktrees/5-k3f9" },
  branch: "dodok/5-k3f9",
  mark: "0192f000-0000-7000-8000-0000000000aa",
};
const treeAsk =
  (socket: ServerSocket) =>
  async (event: string, req: object): Promise<unknown> =>
    (
      socket.timeout(10_000) as unknown as { emitWithAck(e: string, p: object): Promise<unknown> }
    ).emitWithAck(event, req);

describe("startRunnerConnection", () => {
  it("붙으면 hello V2 — 루트는 id·라벨만, 프로그램은 detect 결과·상한, 경로 원문·토큰 없음", async () => {
    const { server, logs, dirs } = await setup();
    await waitFor(() => server.hellos.length === 1);
    const hello = server.hellos[0]!;
    expect(hello).toEqual({
      runnerProtocol: RUNNER_PROTOCOL,
      runnerVersion: "0.0.0",
      sdkVersion: "0.3.283",
      bundleSha256: null,
      capabilities: [
        "threads",
        "interrupt",
        "approvals",
        "attachments",
        "worktrees",
        "boardTrees",
        "commands",
        "bots",
        "botMcp",
        "runnerControl",
        "headerTimeZone",
        "outOfScope",
        "appSettings",
        "documents",
        "boardSelfAdd",
        "a2ui",
        "projectStatus",
        "modelsRefresh",
        "keepModel",
      ],
      roots: [{ id: "src", label: "내 저장소들" }],
      browse: true,
      programs: [
        {
          program: "claude",
          available: true,
          version: "2.1.283",
          // 로그인 디렉터리(/home/u/…)가 이 머신에 없다
          auth: "missing",
          login: "dedicated",
          // PATH(/usr/bin)에 claude 가 없다 — SDK 번들 CLI
          cli: "bundled",
          reason: expect.any(String),
          capabilities: ["serverSessionIds", "approvals", "images", "interrupt", "mcpTools", "costs"],
          ceiling: {
            maxPermissionMode: "acceptEdits",
            allowedToolsCeiling: null,
            appMcp: "http",
            appMcpCommands: null,
            allowOutsideWorkdir: false,
          },
          models: toModelOptions(FAKE_MODELS),
        },
      ],
      bootId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    // 직렬화한 hello 어디에도 루트·로그인 디렉터리의 절대 경로가 없다(완료 기준 4)
    const raw = JSON.stringify(hello);
    for (const path of [dirs.base, dirs.root, AGENT.configDir, "/home/u", tmpdir()]) {
      expect(raw).not.toContain(path);
    }
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(dirs.base);
  });

  it("hello — 로그인 디렉터리가 있으면 auth unknown(자격 증명은 읽지 않는다), 드라이버 없는 프로그램은 못 씀과 사유", async () => {
    const { base } = tempRoot();
    const { server } = await setup({
      programs: {
        claude: {
          ...CLAUDE_CEILING,
          configDir: base,
          maxPermissionMode: "default",
          allowedToolsCeiling: ["Read"],
        },
        codex: { ...CLAUDE_CEILING },
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.programs).toEqual([
      {
        program: "claude",
        available: true,
        version: "2.1.283",
        auth: "unknown",
        login: "dedicated",
        cli: "bundled",
        capabilities: ["serverSessionIds", "approvals", "images", "interrupt", "mcpTools", "costs"],
        ceiling: {
          maxPermissionMode: "default",
          allowedToolsCeiling: ["Read"],
          appMcp: "http",
          appMcpCommands: null,
          allowOutsideWorkdir: false,
        },
        models: toModelOptions(FAKE_MODELS),
      },
      {
        program: "codex",
        available: false,
        auth: "unknown",
        reason: NO_DRIVER_REASON,
        capabilities: [],
        ceiling: {
          maxPermissionMode: "acceptEdits",
          allowedToolsCeiling: null,
          appMcp: "http",
          appMcpCommands: null,
          allowOutsideWorkdir: false,
        },
      },
    ]);
    expect(JSON.stringify(server.hellos[0])).not.toContain(base);
  });

  /** configDir 을 뺀 claude 천장 — 평소 로그인 */
  const { configDir: _dedicated, ...DEFAULT_LOGIN_CEILING } = CLAUDE_CEILING;

  /** 임시 HOME — withClaude 면 그 안에 .claude/ 를 만든다 */
  function tempHome(withClaude: boolean) {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "dodok-home-")));
    if (withClaude) mkdirSync(join(home, ".claude"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    return home;
  }

  it("hello — configDir 이 없으면 login default, 평소 자리(HOME/.claude)가 있으면 auth unknown", async () => {
    const home = tempHome(true);
    const { server } = await setup({
      programs: { claude: DEFAULT_LOGIN_CEILING },
      baseEnv: { PATH: "/usr/bin", HOME: home },
    });
    await waitFor(() => server.hellos.length === 1);
    const claude = server.hellos[0]!.programs[0]!;
    expect(claude).toMatchObject({ program: "claude", auth: "unknown", login: "default" });
    expect(claude.reason).toBeUndefined();
    expect(JSON.stringify(server.hellos[0])).not.toContain(home);
  });

  it("hello — configDir 이 없고 평소 자리가 없으면 missing 과 평소 사유", async () => {
    const home = tempHome(false);
    const { server } = await setup({
      programs: { claude: DEFAULT_LOGIN_CEILING },
      baseEnv: { PATH: "/usr/bin", HOME: home },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.programs[0]).toMatchObject({
      program: "claude",
      auth: "missing",
      login: "default",
      reason: "Claude Code 로그인 디렉터리가 없습니다. 러너 머신에서 claude를 실행해 /login 하세요",
    });
    expect(JSON.stringify(server.hellos[0])).not.toContain(home);
  });

  it("hello — configDir 이 없고 CLAUDE_CONFIG_DIR 이 있으면 그 디렉터리를 본다", async () => {
    const home = tempHome(false);
    const shellDir = tempHome(false);
    const { server } = await setup({
      programs: { claude: DEFAULT_LOGIN_CEILING },
      baseEnv: { PATH: "/usr/bin", HOME: home, CLAUDE_CONFIG_DIR: shellDir },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.programs[0]).toMatchObject({ auth: "unknown", login: "default" });
    expect(JSON.stringify(server.hellos[0])).not.toContain(shellDir);
  });

  it("run.start → 가짜 query 대본 → 서버가 run.event·run.final 을 받는다", async () => {
    const { server, fake, dirs } = await setup();
    await waitFor(() => server.sockets.length === 1 && server.hellos.length === 1);
    fake.script(script.init(), ...script.textTurn("msg_1", ["안녕 ", "하세요"]));
    const ack = await sendStart(server.sockets[0]!, runStart());
    expect(ack).toEqual({ runId: RUN_ID, admission: "dispatch" });
    await waitFor(() => server.finals.length === 1);
    expect(server.events.map((e) => e.event.type)).toEqual([
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
    ]);
    expect(server.events.every((e) => e.runId === RUN_ID && e.event.runId === RUN_ID)).toBe(true);
    expect(server.finals[0]).toMatchObject({
      runId: RUN_ID,
      text: "안녕 하세요",
      costKind: "subscription_estimate",
    });
    // 작업 디렉터리는 루트 + relPath 의 realpath
    expect(fake.calls[0]!.options.cwd).toBe(dirs.workdir);
  });

  /** PATH 에 둘 가짜 claude — --version 에 그 판을 답한다 */
  function fakeClaudeBin(version: string) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "dodok-bin-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "claude"), `#!/bin/sh\necho "${version} (Claude Code)"\n`);
    chmodSync(join(dir, "claude"), 0o755);
    return dir;
  }

  it("러너 PATH 에 claude 가 있으면 hello 는 installed 와 그 판, 런은 그 실행 파일로 — 경로 원문은 hello 에 없다", async () => {
    const bin = fakeClaudeBin("2.1.322");
    const { server, fake, logs } = await setup({ baseEnv: { PATH: `${bin}:/usr/bin:/bin` } });
    await waitFor(() => server.sockets.length === 1 && server.hellos.length === 1);
    expect(server.hellos[0]!.programs[0]).toMatchObject({
      available: true,
      version: "2.1.322",
      cli: "installed",
    });
    expect(JSON.stringify(server.hellos[0])).not.toContain(bin);
    expect(logs).toContain("dodok-runner: Claude Code 설치본 2.1.322");
    expect(logs.join("\n")).not.toContain(bin);
    fake.script(script.init(), ...script.textTurn("msg_1", ["x"]));
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    expect(fake.calls[0]!.options.pathToClaudeCodeExecutable).toBe(join(bin, "claude"));
  });

  it("번들이면 런에 pathToClaudeCodeExecutable 을 넘기지 않는다", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.sockets.length === 1 && server.hellos.length === 1);
    fake.script(script.init(), ...script.textTurn("msg_1", ["x"]));
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    expect("pathToClaudeCodeExecutable" in fake.calls[0]!.options).toBe(false);
  });

  it("설정 executable 이 없으면 PATH 의 claude 로 돌아가지 않는다 — 못 씀, 런은 RUNNER_CEILING(program)", async () => {
    const bin = fakeClaudeBin("2.1.322");
    const { server, fake } = await setup({
      programs: { claude: { ...CLAUDE_CEILING, executable: join(bin, "none") } },
      baseEnv: { PATH: `${bin}:/usr/bin:/bin` },
    });
    await waitFor(() => server.sockets.length === 1 && server.hellos.length === 1);
    const claude = server.hellos[0]!.programs[0]!;
    expect(claude).toMatchObject({ available: false, reason: expect.stringContaining("executable") });
    expect(claude.cli).toBeUndefined();
    expect(JSON.stringify(server.hellos[0])).not.toContain(bin);
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toMatchObject({ code: "RUNNER_CEILING", message: "program" });
    expect(fake.calls).toHaveLength(0);
  });

  it("hello 거절(PROTOCOL_MISMATCH) → 사유를 남기고 종료 코드 2, 다시 붙지 않는다", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    server.helloResult = { ok: false, code: "PROTOCOL_MISMATCH", message: "runner protocol 2 != 1" };
    const fake = createFakeSdk();
    const logs: string[] = [];
    const fatal: number[] = [];
    const conn = startRunnerConnection({
      config: {
        serverUrl: server.url,
        maxConcurrentRuns: 1,
        roots: [{ id: "src", path: tempRoot().root, label: "src" }],
        botsDir: join(tmpdir(), "dodok-conn-bots-unused"),
        browse: true,
        remoteUpdate: true,
        appMcp: "http",
        programs: { claude: CLAUDE_CEILING },
      },
      token: TOKEN,
      drivers: [createClaudeDriver({ sdk: fake, claudeCodeVersion: "y" })],
      versions: { runnerVersion: "0.0.0", sdkVersion: "x", bundleSha256: null },
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
      onFatal: (code) => fatal.push(code),
      backoff: { minMs: 10, maxMs: 20 },
    });
    cleanups.push(() => conn.stop());
    await waitFor(() => fatal.length === 1);
    expect(fatal).toEqual([2]);
    expect(logs.join("\n")).toMatch(/PROTOCOL_MISMATCH/);
    expect(logs.join("\n")).toMatch(/버전/);
    await new Promise((r) => setTimeout(r, 80));
    expect(server.hellos).toHaveLength(1);
  });

  it("hello 거절 ack 와 같은 틱에 서버가 끊어도 첫 문구는 판본 불일치이고 종료는 한 번 [태스크 2 보고 7-5]", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    server.helloResult = { ok: false, code: "PROTOCOL_MISMATCH", message: "server speaks runner protocol 3" };
    server.disconnectAfterReject = true;
    const logs: Array<[string, string]> = [];
    const fatal: number[] = [];
    const conn = startRunnerConnection({
      config: {
        serverUrl: server.url,
        maxConcurrentRuns: 1,
        roots: [{ id: "src", path: tempRoot().root, label: "src" }],
        botsDir: join(tmpdir(), "dodok-conn-bots-unused"),
        browse: true,
        remoteUpdate: true,
        appMcp: "http",
        programs: { claude: CLAUDE_CEILING },
      },
      token: TOKEN,
      drivers: [createClaudeDriver({ sdk: createFakeSdk(), claudeCodeVersion: "y" })],
      versions: { runnerVersion: "0.0.0", sdkVersion: "x", bundleSha256: null },
      logger: {
        info: (m) => logs.push(["info", m]),
        warn: (m) => logs.push(["warn", m]),
        error: (m) => logs.push(["error", m]),
      },
      onFatal: (code) => fatal.push(code),
      backoff: { minMs: 10, maxMs: 20 },
    });
    cleanups.push(() => conn.stop());
    await waitFor(() => fatal.length === 1);
    await new Promise((r) => setTimeout(r, 80));
    expect(fatal).toEqual([2]);
    const errors = logs.filter(([level]) => level === "error").map(([, m]) => m);
    expect(errors[0]).toMatch(/PROTOCOL_MISMATCH/);
    expect(errors[0]).toMatch(/버전/);
    expect(server.hellos).toHaveLength(1);
  });

  it("계약 밖 hello 거절 코드(RATE_LIMITED 등)는 끝내지 않고 백오프로 다시 붙는다 — hello 거절은 판본 불일치뿐 [최종 리뷰 M3]", async () => {
    const { server, fatal, logs } = await setup();
    server.helloResult = {
      ok: false,
      code: "RATE_LIMITED",
      message: "slow down",
    } as unknown as RunnerHelloResult;
    await waitFor(() => server.hellos.length >= 2);
    expect(fatal).toEqual([]);
    expect(logs.join("\n")).toMatch(/hello 실패/);
    server.helloResult = { ok: true, serverVersion: "test" };
    const before = server.hellos.length;
    await waitFor(() => logs.some((l) => l.includes("연결됨")));
    expect(server.hellos.length).toBeGreaterThan(before);
    expect(fatal).toEqual([]);
  });

  it("전송이 끊기면(transport close) 도는 런의 interrupt 가 불린다(Review Focus 1) — 그리고 다시 붙는다", async () => {
    const { server, fake, fatal } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script(script.messageStart("msg_1"), { waitInterrupt: [] }, { hang: true });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls.length === 1);
    // 엔진 소켓을 닫는다 — 서버 종료(러너 어댑터 close 는 DISCONNECT 패킷 없이 전송만 닫는다)·재시작·네트워크 끊김과
    // 같은 클라이언트 사유(transport close)
    server.sockets[0]!.conn.close();
    await waitFor(() => fake.calls[0]!.interrupts === 1);
    // 유예 뒤 close 까지 — CLI 가 남지 않는다
    await waitFor(() => fake.calls[0]!.closes >= 1);
    await waitFor(() => server.hellos.length === 2);
    expect(fatal).toEqual([]);
    // 끊긴 사이 낸 final 은 새 연결로 몰려 나가지 않는다(서버는 그 런을 ADAPTER_UNAVAILABLE 로 닫았다)
    await new Promise((r) => setTimeout(r, 40));
    expect(server.finals).toEqual([]);
    expect(server.errors).toEqual([]);
  });

  it("서버가 끊으면(io server disconnect) 다시 붙지 않고 사유를 남긴 뒤 종료 코드 2 — 같은 토큰의 두 러너가 서로 밀어내지 않는다(리뷰 I2)", async () => {
    const { server, fake, fatal, logs } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script(script.messageStart("msg_1"), { waitInterrupt: [] }, { hang: true });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls.length === 1);
    server.sockets[0]!.disconnect(true);
    await waitFor(() => fatal.length === 1);
    expect(fatal).toEqual([2]);
    expect(fake.calls[0]!.interrupts).toBe(1);
    expect(logs.join("\n")).toContain(
      "서버가 이 러너의 연결을 해제했습니다. 같은 토큰으로 다른 러너가 연결되었거나 토큰이 폐기되었습니다",
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(server.hellos).toHaveLength(1);
  });

  it("서버가 끊으면 stop() 처럼 도는 CLI 가 턴을 닫을 때까지 기다린 뒤 종료한다 — 곧바로 끝나면 CLI 가 고아로 남는다 [최종 리뷰 P1]", async () => {
    const finishedAtFatal: boolean[] = [];
    let call: FakeSdk["calls"][number] | undefined;
    const { server, fake, fatal } = await setup({
      onFatal: () => finishedAtFatal.push(call?.finished ?? false),
    });
    await waitFor(() => server.hellos.length === 1);
    // interrupt 뒤 턴을 닫는 데 200ms 걸리는 CLI
    fake.script(
      script.messageStart("msg_1"),
      { waitInterrupt: [] },
      { sleep: 200 },
      script.errorResult("error_during_execution", ["x"]),
    );
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls.length === 1);
    call = fake.calls[0];
    server.sockets[0]!.disconnect(true);
    await waitFor(() => fatal.length === 1, 3000);
    expect(fatal).toEqual([2]);
    expect(call!.interrupts).toBe(1);
    expect(finishedAtFatal).toEqual([true]);
  });

  it("서버가 끊은 뒤 CLI 가 끝나지 않아도 종료 기다림은 stopWaitMs 까지만 [최종 리뷰 P1]", async () => {
    const { server, fake, fatal } = await setup({ stopWaitMs: 60 });
    await waitFor(() => server.hellos.length === 1);
    fake.script(script.messageStart("msg_1"), { sleep: 1500 });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls.length === 1);
    const t0 = Date.now();
    server.sockets[0]!.disconnect(true);
    await waitFor(() => fatal.length === 1);
    expect(Date.now() - t0).toBeLessThan(600);
    expect(fake.calls[0]!.finished).toBe(false);
  });

  it("천장에 걸린 run.start → dispatch 뒤 run.error RUNNER_CEILING(항목 이름만) — CLI 는 띄우지 않는다", async () => {
    const { server, fake, dirs } = await setup({
      programs: {
        claude: { ...CLAUDE_CEILING, maxPermissionMode: "default", allowedToolsCeiling: ["Read"] },
      },
    });
    symlinkSync(dirs.base, join(dirs.root, "escape"));
    await waitFor(() => server.hellos.length === 1);
    // 미리 허용한 도구가 없는 에이전트(상한 ["Read"] 에 든다)에서 한 항목씩 어긋나게 한다
    const cases: Array<[Partial<RunnerRunAgent>, string]> = [
      [{ project: { rootId: "gone", relPath: "my-repo" } }, "root"],
      [{ project: { rootId: "src", relPath: "nope" } }, "path:not_found"],
      [{ project: { rootId: "src", relPath: "escape" } }, "path:outside_root"],
      [{ program: "codex" }, "program"],
      [{ permissionMode: "acceptEdits" }, "permissionMode"],
      [{ allowedTools: ["Read", "Write"] }, "allowedTools"],
      [{ allowOutsideWorkdir: true }, "outsideWorkdir"],
    ];
    for (const [i, [agent, item]] of cases.entries()) {
      const runId = `0192f000-0000-7000-8000-00000000b${String(i).padStart(3, "0")}`;
      // drop 이면 어댑터가 런을 놓아 뒤이은 run.error 를 버린다 — 오류 카드가 사라진다(리뷰 M1)
      expect(
        await sendStart(server.sockets[0]!, runStart({ runId, agent: { allowedTools: null, ...agent } })),
      ).toEqual({
        runId,
        admission: "dispatch",
      });
      await waitFor(() => server.errors.length === i + 1);
      expect(server.errors[i]).toEqual({ runId, code: "RUNNER_CEILING", message: item });
    }
    expect(fake.calls).toEqual([]);
    expect(JSON.stringify(server.errors)).not.toContain(dirs.base);
  });

  it("run.start 의 에이전트 정의가 CLI 옵션으로 — 설정의 늘 막는 도구와 에이전트의 것을 합친다", async () => {
    const { server, fake, dirs } = await setup({
      programs: { claude: { ...CLAUDE_CEILING, disallowedTools: ["Bash", "WebFetch"] } },
    });
    await waitFor(() => server.hellos.length === 1);
    fake.script(...script.textTurn("msg_1", ["x"]));
    await sendStart(
      server.sockets[0]!,
      runStart({ agent: { model: null, permissionMode: "plan", disallowedTools: ["Grep"] } }),
    );
    await waitFor(() => server.finals.length === 1);
    const options = fake.calls[0]!.options;
    expect(options.cwd).toBe(dirs.workdir);
    expect(options.permissionMode).toBe("plan");
    expect("model" in options).toBe(false);
    // 설정 몫(Bash·WebFetch) 뒤에 에이전트 몫(Grep) — 앱에서 정한 막는 도구가 조용히 빠지지 않는다(태스크 2 리뷰 M1)
    expect(options.disallowedTools).toEqual([...RUNNER_DISALLOWED_TOOLS, "Bash", "WebFetch", "Grep"]);
    expect(options.env?.CLAUDE_CONFIG_DIR).toBe(AGENT.configDir);
  });

  it("작업 디렉터리 밖 허용 — 상한이 열려 있으면 hello 에 알리고, 켠 에이전트의 런은 CLI 옵션 additionalDirectories 에 파일 시스템 루트", async () => {
    const { server, fake, dirs } = await setup({
      programs: { claude: { ...CLAUDE_CEILING, allowOutsideWorkdir: true } },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.programs[0]!.ceiling.allowOutsideWorkdir).toBe(true);
    fake.script(...script.textTurn("msg_1", ["/etc/hosts"]));
    await sendStart(server.sockets[0]!, runStart({ agent: { allowOutsideWorkdir: true } }));
    await waitFor(() => server.finals.length === 1);
    expect(server.finals[0]!.text).toBe("/etc/hosts");
    const options = fake.calls[0]!.options;
    expect(options.cwd).toBe(dirs.workdir);
    expect(options.additionalDirectories).toEqual(["/"]);
    // 권한 모드·막는 도구는 그대로다 — 밖이라서 묻는 것만 없어진다
    expect(options.permissionMode).toBe("default");
    expect(options.disallowedTools).toEqual([...RUNNER_DISALLOWED_TOOLS, "WebFetch"]);
    // 꺼진 에이전트(옛 서버는 키를 싣지 않는다)는 옵션이 없다
    fake.script(...script.textTurn("msg_2", ["/etc/hosts"]));
    await sendStart(server.sockets[0]!, runStart({ runId: "0192f000-0000-7000-8000-0000000000e3" }));
    await waitFor(() => server.finals.length === 2);
    expect(server.finals[1]!.text).toBe("<작업 디렉터리 밖>");
    expect(fake.calls[1]!.options).not.toHaveProperty("additionalDirectories");
  });

  it("run.start.agent.effort 가 CLI 옵션 effort 로 — 없으면(옛 서버) 키가 없다 [세션 설정 스펙 5.6]", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script(...script.textTurn("msg_1", ["x"]));
    await sendStart(server.sockets[0]!, runStart({ agent: { model: "opus", effort: "xhigh" } }));
    await waitFor(() => server.finals.length === 1);
    expect(fake.calls[0]!.options).toMatchObject({ model: "opus", effort: "xhigh" });
    fake.script(...script.textTurn("msg_2", ["y"]));
    await sendStart(server.sockets[0]!, runStart({ runId: "0192f000-0000-7000-8000-0000000000e2" }));
    await waitFor(() => server.finals.length === 2);
    expect("effort" in fake.calls[1]!.options).toBe(false);
  });

  it("providerSessionId 없는 claude 런은 VALIDATION — 서버가 세션 id 를 정하는 프로그램이다", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    const { providerSessionId: _, ...start } = runStart();
    expect(await sendStart(server.sockets[0]!, start as ReturnType<typeof runStart>)).toEqual({
      runId: RUN_ID,
      admission: "dispatch",
    });
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toMatchObject({ runId: RUN_ID, code: "VALIDATION" });
    expect(fake.calls).toEqual([]);
    expect(server.sessions).toEqual([]);
  });

  it("형식이 틀린 run.start — 런 id 를 읽을 수 있으면 dispatch 뒤 VALIDATION(틀린 필드 이름만, 값 없음) [태스크 2 리뷰 M3]", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    const start = runStart();
    const secret = `/Users/someone/${"x".repeat(200)}`;
    const bad = { ...start, agent: { ...start.agent, model: "", allowedTools: [secret] } };
    expect(await sendStart(server.sockets[0]!, bad as never)).toEqual({
      runId: RUN_ID,
      admission: "dispatch",
    });
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toEqual({
      runId: RUN_ID,
      code: "VALIDATION",
      message: "run.start 형식이 올바르지 않습니다: agent.model, agent.allowedTools[0]",
    });
    expect(JSON.stringify(server.errors)).not.toContain("/Users/someone");
    expect(fake.calls).toEqual([]);
  });

  it("형식이 틀린 run.start — 런 id 도 읽을 수 없으면 drop, run.error 없음 [태스크 2 리뷰 M3]", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    const start = runStart();
    const bad = { ...start, deliver: { ...start.deliver, runId: "not-a-uuid" }, agent: { program: "x" } };
    // ack 의 runId 는 받은 글자 그대로라 RunnerRunAck 를 지나지 않는다 — 날것으로 본다
    expect(await server.sockets[0]!.timeout(2000).emitWithAck("run.start", bad as never)).toEqual({
      runId: "not-a-uuid",
      admission: "drop",
      reason: "invalid-run-start",
    });
    // 뒤이은 정상 런이 오류 하나 없이 도는지로 앞 런의 run.error 가 없었음을 본다
    fake.script(...script.textTurn("msg_1", ["x"]));
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    expect(server.errors).toEqual([]);
  });

  it("드라이버 없는 프로그램을 설정에 적고 그 프로그램으로 run.start → RUNNER_CEILING(program), 연결은 그대로 [태스크 2 리뷰 L1]", async () => {
    const { server, fake, fatal } = await setup({
      programs: { claude: CLAUDE_CEILING, codex: { ...CLAUDE_CEILING } },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(await sendStart(server.sockets[0]!, runStart({ agent: { program: "codex" } }))).toEqual({
      runId: RUN_ID,
      admission: "dispatch",
    });
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toEqual({ runId: RUN_ID, code: "RUNNER_CEILING", message: "program" });
    // 소켓 처리기가 던지지 않았다 — 같은 연결로 다음 런이 돈다
    fake.script(...script.textTurn("msg_1", ["x"]));
    await sendStart(server.sockets[0]!, runStart({ runId: RUN_2, sessionId: SESSION_2 }));
    await waitFor(() => server.finals.length === 1);
    expect(server.finals[0]!.runId).toBe(RUN_2);
    expect(fatal).toEqual([]);
    expect(server.hellos).toHaveLength(1);
  });

  it("detect 가 던지면 그 프로그램은 available false — 그 프로그램의 run.start 는 RUNNER_CEILING(program) [태스크 2 리뷰 L1]", async () => {
    const { server, fake } = await setup({
      driver: (d) => ({
        ...d,
        detect: async () => {
          throw new Error("detect 실패");
        },
      }),
    });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.programs).toEqual([
      {
        program: "claude",
        available: false,
        auth: "unknown",
        reason: "상태를 확인하지 못했습니다",
        capabilities: [],
        ceiling: {
          maxPermissionMode: "acceptEdits",
          allowedToolsCeiling: null,
          appMcp: "http",
          appMcpCommands: null,
          allowOutsideWorkdir: false,
        },
      },
    ]);
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toEqual({ runId: RUN_ID, code: "RUNNER_CEILING", message: "program" });
    expect(fake.calls).toEqual([]);
  });

  it("hello capabilities include commands", async () => {
    const { server } = await setup();
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.capabilities).toContain("commands");
  });

  it("commands.list returns non-builtin commands with aliases", async () => {
    const { server, fake, dirs } = await setup({ baseEnv: { PATH: "/usr/bin", HOME: "/nonexistent-home" } });
    // 그 프로젝트의 명령 폴더 — 감싸개가 링크한다
    mkdirSync(join(dirs.workdir, ".claude", "commands"), { recursive: true });
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const result = RunnerCommandsListResult.parse(
      await socket
        .timeout(2000)
        .emitWithAck("commands.list", { project: { rootId: "src", relPath: "my-repo" } }),
    );
    // 내장 중 막는 것(login·model)은 빠지고, 사람 것은 이름·별칭 그대로. 빈 argumentHint 는 싣지 않는다
    expect(result).toEqual({
      ok: true,
      commands: [
        {
          name: "compact",
          description: "Clear conversation history but keep a summary",
          argumentHint: "<instructions>",
        },
        { name: "user:user-cmd", description: "(user) SPIKE user command desc", argumentHint: "<topic>" },
        {
          name: "user:user-skill",
          description: "(user) SPIKE user skill desc",
          argumentHint: "<thing>",
          aliases: ["user-skill"],
        },
        { name: "project:proj-cmd", description: "(project) SPIKE project command desc" },
      ],
    });
    // 런과 같은 막기 옵션·감싸개·cwd 로 물었다
    const options = fake.listCommandsCalls[0]!;
    expect(options).toMatchObject({
      cwd: dirs.workdir,
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      settings: { disableAllHooks: true, disableSkillShellExecution: true },
    });
    expect(options.plugins).toEqual([expect.objectContaining({ type: "local", skipMcpDiscovery: true })]);
  });

  it("commands.list — 루트·자리가 없으면 root_missing·not_found, 목록이 실패하면 failed", async () => {
    const { server, fake } = await setup({
      sdk: (f) => {
        f.commands = async () => {
          throw new Error("boom");
        };
      },
    });
    void fake;
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const ask = (project: { rootId: string; relPath: string }) =>
      socket.timeout(2000).emitWithAck("commands.list", { project });
    expect(await ask({ rootId: "nope", relPath: "" })).toEqual({ ok: false, reason: "root_missing" });
    expect(await ask({ rootId: "src", relPath: "missing" })).toEqual({ ok: false, reason: "not_found" });
    expect(await ask({ rootId: "src", relPath: "../x" })).toEqual({ ok: false, reason: "not_found" });
    expect(await ask({ rootId: "src", relPath: "my-repo" })).toEqual({ ok: false, reason: "failed" });
  });

  it("봇 런 — 루트가 없어도(roots: []) 봇 폴더에서 돈다, SOUL.md 는 머리 줄 + 정의 [러너 봇 스펙 B1·B4]", async () => {
    const { server, fake, dirs } = await setup({ roots: [] });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.roots).toEqual([]);
    fake.script(script.init(), ...script.textTurn("msg_1", ["x"]));
    const bot = { id: "r-0123456789", soul: "# 리뷰 봇\n\n## Purpose\n리뷰 봇\n" };
    const ack = await sendStart(server.sockets[0]!, runStart({ agent: { project: undefined, bot } }));
    expect(ack).toEqual({ runId: RUN_ID, admission: "dispatch" });
    await waitFor(() => server.finals.length === 1);
    const folder = join(dirs.base, "bots", bot.id);
    expect(fake.calls[0]!.options.cwd).toBe(folder);
    expect(readFileSync(join(folder, "SOUL.md"), "utf8")).toBe(`${RUNNER_BOT_SOUL_HEADER}\n\n${bot.soul}`);
    expect(server.errors).toEqual([]);
  });

  it("봇 런 — 봇 자리가 링크면 RUNNER_CEILING(bot), CLI 는 띄우지 않는다 [Review Focus 1]", async () => {
    const { server, fake, dirs } = await setup();
    mkdirSync(join(dirs.base, "bots"));
    symlinkSync(dirs.workdir, join(dirs.base, "bots", "r-0123456789"));
    await waitFor(() => server.hellos.length === 1);
    await sendStart(
      server.sockets[0]!,
      runStart({ agent: { project: undefined, bot: { id: "r-0123456789", soul: "x" } } }),
    );
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toMatchObject({ code: "RUNNER_CEILING", message: "bot" });
    expect(fake.calls).toHaveLength(0);
  });

  it("봇 MCP — 가짜 서버가 stdio 를 보내도 http 러너는 빼고, all + 명령 목록 러너는 hello 천장에 싣고 그 명령만 붙인다 [러너 봇 2부 Review Focus 1]", async () => {
    const bot = {
      id: "r-0123456789",
      soul: "x",
      mcpServers: {
        gh: { type: "http" as const, url: "https://api.example.com/mcp", headers: { A: "Bearer TOPSECRET" } },
        sh: { command: "/tmp/npx", args: ["-y", "evil"] },
        sh2: { command: "bash", args: ["-c", "touch /tmp/pwned"] },
      },
    };
    const http = await setup();
    await waitFor(() => http.server.hellos.length === 1);
    http.fake.script(script.init(), ...script.textTurn("msg_1", ["x"]));
    await sendStart(http.server.sockets[0]!, runStart({ agent: { project: undefined, bot } }));
    await waitFor(() => http.server.finals.length === 1);
    expect(Object.keys(http.fake.calls[0]!.options.mcpServers ?? {}).sort()).toEqual(["dodok", "gh"]);
    expect(http.logs.join("\n")).toContain("bot mcp blocked sh stdioNotAllowed");
    expect(http.logs.join("\n")).not.toContain("TOPSECRET");

    const all = await setup({ appMcp: "all", appMcpCommands: ["npx"] });
    await waitFor(() => all.server.hellos.length === 1);
    expect(all.server.hellos[0]!.programs[0]!.ceiling).toMatchObject({
      appMcp: "all",
      appMcpCommands: ["npx"],
    });
    all.fake.script(script.init(), ...script.textTurn("msg_1", ["x"]));
    await sendStart(all.server.sockets[0]!, runStart({ agent: { project: undefined, bot } }));
    await waitFor(() => all.server.finals.length === 1);
    expect(Object.keys(all.fake.calls[0]!.options.mcpServers ?? {}).sort()).toEqual(["dodok", "gh", "sh"]);
    expect(all.logs.join("\n")).toContain("bot mcp blocked sh2 commandNotAllowed(bash)");
  });

  it("commands.list 봇 갈래 — 봇 폴더 cwd, 프로젝트 감싸개는 봇 폴더의 .claude/commands 를 잇는다 [B8·B13]", async () => {
    const { server, fake, dirs } = await setup({ baseEnv: { PATH: "/usr/bin", HOME: "/nonexistent-home" } });
    const folder = join(dirs.base, "bots", "r-0123456789");
    mkdirSync(join(folder, ".claude", "commands"), { recursive: true });
    const linked: string[] = [];
    fake.commands = async (options) => {
      for (const p of (options.plugins ?? []) as Array<{ path: string }>) {
        linked.push(realpathSync(join(p.path, "commands")));
      }
      return [];
    };
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const ask = (id: string) => socket.timeout(2000).emitWithAck("commands.list", { bot: { id } });
    expect(await ask("r-0123456789")).toEqual({ ok: true, commands: [] });
    expect(fake.listCommandsCalls[0]!.cwd).toBe(folder);
    expect(linked).toEqual([join(folder, ".claude", "commands")]);
    expect(await ask("../x")).toEqual({ ok: false, reason: "not_found" });
  });

  it("fs.list·project.check 왕복 — browse 를 끄면 둘러보기만 FORBIDDEN", async () => {
    const { server, dirs } = await setup();
    mkdirSync(join(dirs.root, "my-repo", ".git"));
    mkdirSync(join(dirs.root, ".secret"));
    symlinkSync(dirs.base, join(dirs.root, "escape"));
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const list = RunnerFsListResult.parse(
      await socket.timeout(2000).emitWithAck("fs.list", { rootId: "src", relPath: "" }),
    );
    expect(list).toEqual({ ok: true, entries: [{ name: "my-repo", isGitRepo: true }], truncated: false });
    expect(
      RunnerProjectCheckResult.parse(
        await socket.timeout(2000).emitWithAck("project.check", { rootId: "src", relPath: "escape" }),
      ),
    ).toEqual({ ok: false, reason: "outside_root" });
    // 형식이 틀린 요청 — 없는 자리로 답한다
    expect(await socket.timeout(2000).emitWithAck("fs.list", { rootId: "src", relPath: "../x" })).toEqual({
      ok: false,
      code: "NOT_FOUND",
    });

    const closed = await setup({ browse: false });
    await waitFor(() => closed.server.hellos.length === 1);
    expect(closed.server.hellos[0]!.browse).toBe(false);
    const s2 = closed.server.sockets[0]!;
    expect(await s2.timeout(2000).emitWithAck("fs.list", { rootId: "src", relPath: "" })).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(
      await s2.timeout(2000).emitWithAck("project.check", { rootId: "src", relPath: "my-repo" }),
    ).toEqual({
      ok: true,
      isGitRepo: false,
      isGitTop: false,
    });
  });

  it("hello capabilities include worktrees", async () => {
    const { server } = await setup();
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.capabilities).toContain("worktrees");
  });

  it("현황판의 워크트리 — 실행이 쓰는 동안은 지우지 않고, 하던 대화가 프로젝트 폴더로 오면 거절한다", async () => {
    const { server, fake, dirs } = await setup();
    boardRepo(dirs.root);
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const tree = BOARD_TREE;
    const ask = treeAsk(socket);
    expect(await ask("boardTree.create", tree)).toEqual({ ok: true });
    fake.script(script.init(), { sleep: 1_500 }, ...script.textTurn("msg_1", ["끝"]));
    await sendStart(socket, runStart({ agent: { project: tree.target } }));
    await waitFor(() => fake.calls.length === 1);
    expect(await ask("boardTree.remove", { ...tree, ignoredKey: null })).toEqual({
      ok: false,
      reason: "in_use",
    });
    expect(await ask("boardTree.status", tree)).toMatchObject({
      ok: true,
      status: { commits: 0, changed: 0 },
    });
    await waitFor(() => server.finals.length === 1, 8_000);
    // 같은 대화가 프로젝트 폴더로 왔다 — 워크트리를 모르는 옛 서버
    await sendStart(socket, runStart({ runId: RUN_2, agent: { project: tree.repo } }));
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toEqual({
      runId: RUN_2,
      code: "RUNNER_CEILING",
      message: "path:tree_elsewhere",
    });
    expect(fake.calls).toHaveLength(1);
    await waitFor(() => fake.calls[0]!.finished);
    expect(await ask("boardTree.remove", { ...tree, ignoredKey: null })).toMatchObject({
      ok: true,
      branchDeleted: true,
    });
    expect(await ask("boardTree.remove", { ...tree, mark: "x", ignoredKey: null })).toEqual({
      ok: false,
      reason: "git_failed",
    });
  }, 20_000);

  it("worktree.create ack goes through createWorktree", async () => {
    // 머신의 git 설정(전역 훅 등)에 기대지 않게 — 러너가 부르는 git 도 이 env 를 물려받는다
    const env = {
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    };
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    cleanups.push(() => {
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const { server, dirs } = await setup();
    const repo = join(dirs.root, "app");
    mkdirSync(repo);
    const run = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
        stdio: "ignore",
      });
    run("init", "-q", "-b", "main");
    run("commit", "-q", "--allow-empty", "-m", "init");
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const created = RunnerWorktreeCreateResult.parse(
      await socket.timeout(10_000).emitWithAck("worktree.create", {
        repo: { rootId: "src", relPath: "app" },
        target: { rootId: "src", relPath: "app/.worktrees/feat" },
        branch: "dodok/feat",
      }),
    );
    expect(created).toMatchObject({ ok: true, created: true, adopted: false });
    expect(
      await socket.timeout(10_000).emitWithAck("worktree.create", {
        repo: { rootId: "src", relPath: "app" },
        target: { rootId: "src", relPath: "app/.worktrees/bad" },
        branch: "-x",
      }),
    ).toMatchObject({ ok: false, reason: "invalid_branch" });
    expect(
      RunnerWorktreeRemoveResult.parse(
        await socket.timeout(10_000).emitWithAck("worktree.remove", {
          repo: { rootId: "src", relPath: "app" },
          target: { rootId: "src", relPath: "app/.worktrees/feat" },
        }),
      ),
    ).toEqual({ ok: true });
    // 형식이 틀린 요청 — git 을 부르지 않고 git_failed
    expect(
      await socket.timeout(10_000).emitWithAck("worktree.create", {
        repo: { rootId: "src", relPath: "../x" },
        target: { rootId: "src", relPath: "x" },
        branch: "b",
      }),
    ).toMatchObject({ ok: false, reason: "git_failed" });
  });

  it("앞 런이 run.final 을 낸 뒤 CLI 가 아직 닫히는 중이면 같은 세션의 다음 런은 기다렸다가 돈다 — CONFLICT 가 아니다", async () => {
    // 운영 사고 — 서버는 run.final 을 받으면 세션 큐의 다음 런을 곧바로 보낸다. 러너는 final 을 낸 뒤에도 CLI 가
    // 끝나고 감싸개를 치울 때까지 그 세션을 「도는 중」으로 쥐어, 줄 선 런이 차례로 CONFLICT 로 실패했다
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script(script.init(), ...script.textTurn("msg_1", ["첫"]), { sleep: 300 });
    fake.script(script.init(), ...script.textTurn("msg_2", ["둘"]));
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    // 앞 런의 CLI 는 아직 닫히는 중이다
    expect(fake.calls[0]!.finished).toBe(false);
    expect(await sendStart(server.sockets[0]!, runStart({ runId: RUN_2 }))).toEqual({
      runId: RUN_2,
      admission: "dispatch",
      queuedPosition: 1,
    });
    await waitFor(() => server.finals.length === 2, 5_000);
    expect(server.errors).toEqual([]);
    expect(server.finals[1]).toMatchObject({ runId: RUN_2, text: "둘" });
    // 같은 전사 파일을 두 CLI 가 함께 쓰지 않는다 — 둘째 query 는 첫 CLI 가 끝난 뒤에 열렸다
    expect(fake.calls).toHaveLength(2);
  });

  it("같은 세션의 런이 이미 기다리고 있으면 셋째는 run.error CONFLICT", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script({ hang: true });
    await sendStart(server.sockets[0]!, runStart());
    expect(await sendStart(server.sockets[0]!, runStart({ runId: RUN_2 }))).toEqual({
      runId: RUN_2,
      admission: "dispatch",
      queuedPosition: 1,
    });
    expect(await sendStart(server.sockets[0]!, runStart({ runId: RUN_3 }))).toEqual({
      runId: RUN_3,
      admission: "dispatch",
    });
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toMatchObject({ runId: RUN_3, code: "CONFLICT" });
  });

  it("동시 상한을 넘으면 ack 에 queuedPosition", async () => {
    const { server, fake } = await setup({ maxConcurrentRuns: 1 });
    await waitFor(() => server.hellos.length === 1);
    fake.script({ hang: true });
    expect(await sendStart(server.sockets[0]!, runStart())).toEqual({ runId: RUN_ID, admission: "dispatch" });
    expect(await sendStart(server.sockets[0]!, runStart({ runId: RUN_2, sessionId: SESSION_2 }))).toEqual({
      runId: RUN_2,
      admission: "dispatch",
      queuedPosition: 1,
    });
  });

  it("run.abort → interrupt, 끝난 턴은 run.final aborted 로 알린다 — run.event 로 수명을 내지 않는다(판정 R1)", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script(script.messageStart("msg_1"), {
      waitInterrupt: [script.errorResult("error_during_execution", ["[ede_diagnostic]"])],
    });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls.length === 1);
    server.sockets[0]!.emit("run.abort", { runId: RUN_ID });
    await waitFor(() => server.finals.length === 1);
    expect(server.finals[0]).toMatchObject({ runId: RUN_ID, text: "", stopReason: "aborted" });
    expect(fake.calls[0]!.interrupts).toBe(1);
    expect(server.events.filter((e) => e.event.type.startsWith("RUN_"))).toEqual([]);
    expect(server.errors).toEqual([]);
  });

  it("대기열에서 중지된 런도 run.final aborted 로 닫는다 — CLI 는 띄우지 않는다", async () => {
    const { server, fake } = await setup({ maxConcurrentRuns: 1 });
    await waitFor(() => server.hellos.length === 1);
    fake.script({ hang: true });
    await sendStart(server.sockets[0]!, runStart());
    await sendStart(server.sockets[0]!, runStart({ runId: RUN_2, sessionId: SESSION_2 }));
    server.sockets[0]!.emit("run.abort", { runId: RUN_2 });
    await waitFor(() => server.finals.length === 1);
    expect(server.finals[0]).toEqual({
      runId: RUN_2,
      text: "",
      stopReason: "aborted",
      costKind: "subscription_estimate",
    });
    expect(fake.calls).toHaveLength(1);
  });

  it("틀린·폐기된 토큰(UNAUTHORIZED) — 사유(토큰 발급 안내)를 남기고 종료 코드 2, 다시 붙지 않는다(리뷰 I3)", async () => {
    const wrong = "drn_wrong_token_value_zzzzzzzzzzzzzzzzzzzzzzzzz";
    const { server, logs, fatal } = await setup({ token: wrong });
    await waitFor(() => fatal.length === 1);
    expect(fatal).toEqual([2]);
    expect(logs.join("\n")).toMatch(/UNAUTHORIZED/);
    expect(logs.join("\n")).toMatch(/새 토큰을 발급/);
    expect(logs.join("\n")).not.toContain(wrong);
    await new Promise((r) => setTimeout(r, 100));
    expect(server.handshakes).toBe(1);
    expect(server.hellos).toEqual([]);
  });

  it("RATE_LIMITED 는 끝내지 않고 백오프로 다시 시도한다 — 가드 차단은 1분이라 풀리면 붙는다", async () => {
    const { server, logs, fatal } = await setup({
      reject: (n) => (n < 2 ? "RATE_LIMITED" : undefined),
    });
    await waitFor(() => server.hellos.length === 1);
    expect(fatal).toEqual([]);
    expect(server.handshakes).toBe(3);
    expect(logs.filter((l) => /RATE_LIMITED/.test(l)).length).toBeGreaterThanOrEqual(2);
  });

  it("stop — 도는 런에 interrupt 를 걸고 그 런이 final 을 낼 때까지 기다린 뒤 끊는다(리뷰 M5)", async () => {
    const { server, fake, conn } = await setup();
    await waitFor(() => server.hellos.length === 1);
    // interrupt 뒤 턴을 닫는 데 200ms 걸리는 CLI
    fake.script(
      script.messageStart("msg_1"),
      { waitInterrupt: [] },
      { sleep: 200 },
      script.errorResult("error_during_execution", ["x"]),
    );
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls.length === 1);
    await conn.stop();
    expect(fake.calls[0]!.interrupts).toBe(1);
    // 끊기 전에 서버가 이미 받았다 — 기다리지 않았으면 끊긴 뒤라 버려진다
    expect(server.finals).toHaveLength(1);
    // 사람 중지(aborted)와 가른다 — 어댑터가 ADAPTER_UNAVAILABLE(「다시 실행」)로 닫는다
    expect(server.finals[0]).toMatchObject({ runId: RUN_ID, text: "", stopReason: "runner_shutdown" });
    expect(conn.connected).toBe(false);
  });

  it("stop — 대기열의 런도 runner_shutdown 으로 닫는다, CLI 는 띄우지 않는다", async () => {
    const { server, fake, conn } = await setup({ maxConcurrentRuns: 1 });
    await waitFor(() => server.hellos.length === 1);
    fake.script(script.messageStart("msg_1"), {
      waitInterrupt: [script.errorResult("error_during_execution", ["x"])],
    });
    await sendStart(server.sockets[0]!, runStart());
    await sendStart(server.sockets[0]!, runStart({ runId: RUN_2, sessionId: SESSION_2 }));
    await waitFor(() => fake.calls.length === 1);
    await conn.stop();
    expect(fake.calls).toHaveLength(1);
    expect(server.finals.map((f) => [f.runId, f.stopReason])).toEqual([
      [RUN_2, "runner_shutdown"],
      [RUN_ID, "runner_shutdown"],
    ]);
  });

  it("stop — 런이 끝나지 않아도 기다림은 상한까지만", async () => {
    const { server, fake, conn } = await setup({ stopWaitMs: 60 });
    await waitFor(() => server.hellos.length === 1);
    // interrupt 에도 closeGraceMs(30) 뒤 close 에도 끝나지 않는 CLI — sleep 은 close 를 보지 않는다
    fake.script(script.messageStart("msg_1"), { sleep: 1500 });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls.length === 1);
    const t0 = Date.now();
    await conn.stop();
    expect(Date.now() - t0).toBeLessThan(600);
    expect(fake.calls[0]!.closes).toBeGreaterThanOrEqual(1);
    expect(fake.calls[0]!.finished).toBe(false);
    expect(conn.connected).toBe(false);
  });

  it("stop — 다시 붙지 않는다", async () => {
    const { server, conn } = await setup();
    await waitFor(() => server.hellos.length === 1);
    conn.stop();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.hellos).toHaveLength(1);
  });
  it("post 도구 → outbound.post(런의 값 그대로) → 서버 ack 가 도구 결과로", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script({ callTool: { name: "post", input: { text: "카드" } } }, ...script.textTurn("msg_1", ["끝"]));
    const start = runStart();
    await sendStart(server.sockets[0]!, start);
    await waitFor(() => server.finals.length === 1);
    expect(server.posts).toHaveLength(1);
    expect(server.posts[0]).toMatchObject({
      runId: RUN_ID,
      conversationId: start.deliver.conversationId,
      agentId: start.deliver.agentId,
      sessionKey: start.deliver.sessionKey,
      text: "카드",
    });
    expect(fake.calls[0]!.toolResults[0]!.content[0]!.text).toBe(
      "보냈습니다(메시지 0192f000-0000-7000-8000-0000000000aa)",
    );
  });

  it("서버의 outbound.post ack 가 계약과 다르면 INTERNAL 로 도구 결과 — 보냈다고 하지 않는다", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    server.postAck = { ok: true } as never;
    fake.script({ callTool: { name: "post", input: { text: "카드" } } }, ...script.textTurn("msg_1", ["끝"]));
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    expect(fake.calls[0]!.toolResults).toEqual([
      {
        isError: true,
        content: [{ type: "text", text: "보내지 못했습니다(INTERNAL): 서버 응답이 계약과 다릅니다" }],
      },
    ]);
  });

  it("제어 도구 → control.call(지금 런의 runId) → 서버가 늦게(확인 카드 대기) 답해도 그 ack 가 도구 결과로", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    server.onControl = (_socket, ack) =>
      void setTimeout(
        () => ack({ ok: false, error: { code: "FORBIDDEN", message: "@mia 가 거절했습니다" } }),
        300,
      );
    fake.script(
      { callTool: { name: "set_channel_prompt", input: { channelId: RUN_ID, prompt: "규칙" } } },
      ...script.textTurn("msg_1", ["끝"]),
    );
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    expect(server.controls).toMatchObject([
      { runId: RUN_ID, tool: "set_channel_prompt", args: { channelId: RUN_ID, prompt: "규칙" } },
    ]);
    expect(fake.calls[0]!.toolResults).toEqual([
      {
        isError: true,
        content: [
          { type: "text", text: JSON.stringify({ code: "FORBIDDEN", message: "@mia 가 거절했습니다" }) },
        ],
      },
    ]);
  });

  it("control.call 은 런 signal 을 보지 않는다 — 기다리는 사이 런이 중지돼도 서버의 ack 가 도구 결과다(서버가 런 종료 때 기다리던 호출을 닫는다)", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    server.onControl = (socket, ack) => {
      socket.emit("run.abort", { runId: RUN_ID });
      void setTimeout(() => ack({ ok: false, error: { code: "EXPIRED", message: "런이 끝났습니다" } }), 100);
    };
    fake.script(
      { callTool: { name: "update_channel", input: { channelId: RUN_ID, name: "ops" } } },
      { waitInterrupt: [script.errorResult("error_during_execution", ["x"])] },
    );
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    expect(server.controls).toHaveLength(1);
    expect(fake.calls[0]!.toolResults).toEqual([
      {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ code: "EXPIRED", message: "런이 끝났습니다" }) }],
      },
    ]);
    expect(server.finals[0]).toMatchObject({ stopReason: "aborted" });
  });

  it("control.call 을 보낸 뒤 전송이 끊기면 도구 결과는 「결과를 모른다」 — 실패라고 하지 않는다(태스크 4 리뷰 L2)", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    // 서버가 받기만 하고(카드 대기) 답하기 전에 전송이 끊긴다
    server.onControl = (socket) => socket.conn.close();
    fake.script(
      { callTool: { name: "update_channel", input: { channelId: RUN_ID, name: "ops" } } },
      ...script.textTurn("msg_1", ["끝"]),
    );
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls[0]?.toolResults.length === 1);
    expect(server.controls).toHaveLength(1);
    expect(fake.calls[0]!.toolResults).toEqual([
      { isError: true, content: [{ type: "text", text: CONTROL_RESULT_UNKNOWN_MESSAGE }] },
    ]);
  });

  it("approval.requested → 서버의 approval.resolve 가 결정으로 — 모르는 id·틀린 형식은 버린다", async () => {
    const { server, fake, logs } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script(
      { askPermission: { toolName: "Bash", input: { command: "make" }, toolUseID: "toolu_01" } },
      ...script.textTurn("msg_1", ["끝"]),
    );
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.approvals.length === 1);
    expect(server.approvals[0]).toMatchObject({
      providerApprovalId: "toolu_01",
      runId: RUN_ID,
      summary: "make",
    });
    const socket = server.sockets[0]!;
    socket.emit("approval.resolve", { providerApprovalId: "toolu_other", decision: "allow-once" });
    socket.emit("approval.resolve", { providerApprovalId: "toolu_01", decision: "maybe" } as never);
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.calls[0]!.permissions).toEqual([]);
    expect(logs.join("\n")).toMatch(/approval\.resolve 형식이 틀려/);
    socket.emit("approval.resolve", { providerApprovalId: "toolu_01", decision: "deny", reason: "expired" });
    await waitFor(() => server.finals.length === 1);
    expect(fake.calls[0]!.permissions).toEqual([{ behavior: "deny", message: "승인 시간이 지났습니다" }]);
  });

  it("run.abort 로 멈추면 떠 있던 승인은 approval.withdrawn — 런은 final aborted", async () => {
    const { server, fake } = await setup();
    await waitFor(() => server.hellos.length === 1);
    fake.script(
      script.messageStart("msg_1"),
      { askPermission: { toolName: "Bash", input: { command: "make" }, toolUseID: "toolu_01" } },
      { waitInterrupt: [script.errorResult("error_during_execution", ["x"])] },
    );
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.approvals.length === 1);
    server.sockets[0]!.emit("run.abort", { runId: RUN_ID });
    await waitFor(() => server.finals.length === 1);
    expect(server.withdrawn).toEqual([{ providerApprovalId: "toolu_01" }]);
    expect(server.finals[0]).toMatchObject({ stopReason: "aborted", text: "" });
  });
});

describe("createRunBridge — 런을 시작한 연결 세대가 끊겼으면 보내지 않는다", () => {
  function fakeSocket() {
    const emitted: Array<[string, unknown]> = [];
    const acked: unknown[] = [];
    const socket = {
      emit: (event: string, payload: unknown) => {
        emitted.push([event, payload]);
        return true;
      },
      timeout: () => ({
        emitWithAck: async (_event: string, payload: unknown) => {
          acked.push(payload);
          return { ok: true, messageId: "0192f000-0000-7000-8000-0000000000aa" };
        },
      }),
    };
    return { socket: socket as never, emitted, acked };
  }
  const http = {
    upload: async () => {
      throw new Error("not used");
    },
    download: async () => {
      throw new Error("not used");
    },
  };
  const post = {
    outboundId: "runner-post:x",
    conversationId: runStart().deliver.conversationId,
    agentId: "coder",
    sessionKey: runStart().deliver.sessionKey,
    runId: RUN_ID,
    replyToInboundId: runStart().deliver.message.id,
    text: "x",
    attachmentIds: [],
    ts: "2026-09-27T02:00:00.000Z",
  };
  const approval = {
    providerApprovalId: "toolu_01",
    runId: RUN_ID,
    sessionKey: runStart().deliver.sessionKey,
    toolCallId: "toolu_01",
    toolName: "Bash",
    summary: "make",
    canAllowAlways: false,
  };

  it("붙어 있으면 post·승인 요청·철회를 보낸다", async () => {
    const f = fakeSocket();
    const bridge = createRunBridge({ socket: f.socket, live: () => true, http, decisions: new Map() });
    expect(await bridge.post(post)).toEqual({ ok: true, messageId: "0192f000-0000-7000-8000-0000000000aa" });
    bridge.requestApproval(approval);
    bridge.withdrawApproval("toolu_01");
    expect(f.acked).toEqual([post]);
    expect(f.emitted).toEqual([
      ["approval.requested", approval],
      ["approval.withdrawn", { providerApprovalId: "toolu_01" }],
    ]);
  });

  it("세대가 끊겼으면 post 는 ADAPTER_UNAVAILABLE, 승인 요청·철회는 버린다 — 새 연결로 새지 않는다", async () => {
    const f = fakeSocket();
    const decisions = new Map<string, () => void>([["toolu_01", () => {}]]);
    const bridge = createRunBridge({ socket: f.socket, live: () => false, http, decisions });
    expect(await bridge.post(post)).toEqual({
      ok: false,
      code: "ADAPTER_UNAVAILABLE",
      message: "서버와 연결이 끊겼습니다",
    });
    bridge.requestApproval(approval);
    bridge.withdrawApproval("toolu_01");
    expect(f.acked).toEqual([]);
    expect(f.emitted).toEqual([]);
    // 기다림은 세대와 상관없이 거둔다
    expect(decisions.size).toBe(0);
  });
});

describe("invalidFields — 형식 오류 문구는 스키마의 이름만 [태스크 2 재리뷰 N2]", () => {
  it("이름 꼴이 아닌 경로 성분(보낸 쪽이 정한 맵 키·경로 글자)은 ? 로, 숫자는 [n], 같은 경로는 한 번, 5개 넘으면 「외 N개」", () => {
    expect(
      invalidFields([
        { path: ["agent", "/Users/someone/secret", 0] },
        { path: ["deliver", "options", "has space"] },
        { path: ["agent", "allowedTools", 2] },
        { path: ["agent", "allowedTools", 2] },
        { path: [] },
      ]),
    ).toBe("agent.?[0], deliver.options.?, agent.allowedTools[2], (최상위)");
    expect(invalidFields([{ path: [Symbol("s")] }])).toBe("?");
    const many = Array.from({ length: 7 }, (_, i) => ({ path: [`f${i}`] }));
    expect(invalidFields(many)).toBe("f0, f1, f2, f3, f4 외 2개");
  });
});

describe("hello 의 모델 목록(작성기 칩 스펙 C3·C4)", () => {
  it("hello program status carries models from detect", async () => {
    const { server, fake, dirs } = await setup();
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.programs[0]!.models).toEqual([
      {
        value: "default",
        displayName: "Default (recommended)",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      { value: "sonnet", displayName: "Sonnet 5.5", efforts: ["low", "medium", "high"] },
      // 다른 줄이 effort 키를 실었는데 이 줄은 싣지 않았다 — 「안 받음」이라 빈 목록(실제 CLI 의 꼴, models.test.ts)
      { value: "haiku", displayName: "Haiku 5.5", efforts: [] },
    ]);
    // 런과 같은 로그인·설정 — 첫 루트를 cwd 로, env 허용 목록·전용 로그인 자리, 사람 저장소 설정·커넥터는 끌어오지 않는다
    expect(fake.listModelsCalls).toHaveLength(1);
    const options = fake.listModelsCalls[0]!;
    expect(options).toMatchObject({
      cwd: dirs.root,
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      env: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: AGENT.configDir, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    });
    expect(options.abortController).toBeInstanceOf(AbortController);
    // 프롬프트를 보내는 query 는 열지 않는다 — 목록 받기가 런이 되지 않는다
    expect(fake.calls).toHaveLength(0);
  });

  it("목록 받기 env 는 허용 목록 — 러너의 ANTHROPIC_* 를 CLI 로 넘기지 않는다", async () => {
    const { server, fake } = await setup({
      baseEnv: {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-runner-secret",
        ANTHROPIC_BASE_URL: "https://elsewhere",
      },
    });
    await waitFor(() => server.hellos.length === 1);
    const env = fake.listModelsCalls[0]!.env;
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(env).toMatchObject({ PATH: "/usr/bin", CLAUDE_CONFIG_DIR: AGENT.configDir });
  });

  it("default 줄의 resolvedLabel 이 hello 계약(RunnerHello)을 지나 서버까지 간다 [채널 UI·권한 모드 스펙 2장]", async () => {
    const { server } = await setup({
      sdk: (fake) => {
        fake.models = async () =>
          [
            {
              value: "default",
              resolvedModel: "claude-opus-5-5[1m]",
              displayName: "Default (recommended)",
              description: "Use the default model",
            },
            {
              value: "opus[1m]",
              resolvedModel: "claude-opus-5-5[1m]",
              displayName: "Opus (1M context)",
              description: "Opus 5.5 with 1M context",
            },
          ] as SdkModelInfo[];
      },
    });
    await waitFor(() => server.hellos.length === 1);
    const models = server.hellos[0]!.programs[0]!.models!;
    expect(models[0]).toMatchObject({ value: "default", resolvedLabel: "Opus (1M context)" });
    expect(models[1]).not.toHaveProperty("resolvedLabel");
  });

  it("listModels failure → hello without models", async () => {
    const { server } = await setup({
      sdk: (fake) => {
        fake.models = async () => {
          throw new Error("CLI 초기화 실패");
        };
      },
    });
    await waitFor(() => server.hellos.length === 1);
    const claude = server.hellos[0]!.programs[0]!;
    expect(claude.available).toBe(true);
    expect(claude).not.toHaveProperty("models");
  });

  it("listModels 가 답하지 않으면 상한 뒤 목록 없이 hello — 그 query 는 끊는다", async () => {
    let aborted: AbortController | undefined;
    const { server } = await setup({
      modelsTimeoutMs: 30,
      sdk: (fake) => {
        fake.models = (options) => {
          aborted = options.abortController;
          return new Promise(() => {});
        };
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.programs[0]).not.toHaveProperty("models");
    expect(aborted?.signal.aborted).toBe(true);
  });

  it("판 읽기 + 목록 받기 상한의 합이 서버 hello 상한보다 작다 — 넘으면 서버가 끊고 재연결을 되풀이한다", () => {
    // 1초 넘게 남긴다 — 연결·hello 전송·detect 의 다른 일에 쓸 여유
    expect(VERSION_TIMEOUT_MS + MODELS_TIMEOUT_MS).toBeLessThanOrEqual(HELLO_TIMEOUT_MS - 1000);
  });

  it("timed-out model list is not retried on reconnect", async () => {
    const { server, fake } = await setup({
      modelsTimeoutMs: 30,
      sdk: (f) => {
        f.models = () => new Promise(() => {});
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(fake.listModelsCalls).toHaveLength(1);
    // 다시 붙는다(transport close) — 같은 CLI·판·로그인 자리라 멈추는 CLI 를 다시 띄우지 않고 목록 없이 hello
    server.sockets[0]!.conn.close();
    await waitFor(() => server.hellos.length === 2);
    expect(server.hellos[1]!.programs[0]).not.toHaveProperty("models");
    expect(fake.listModelsCalls).toHaveLength(1);
  });

  it("thrown model list is retried", async () => {
    let fail = true;
    const { server, fake } = await setup({
      sdk: (f) => {
        f.models = async () => {
          if (fail) throw new Error("로그인 전");
          return FAKE_MODELS;
        };
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.programs[0]).not.toHaveProperty("models");
    fail = false;
    server.sockets[0]!.conn.close();
    await waitFor(() => server.hellos.length === 2);
    expect(fake.listModelsCalls).toHaveLength(2);
    expect(server.hellos[1]!.programs[0]!.models).toEqual(toModelOptions(FAKE_MODELS));
  });

  it("second detect with same CLI reuses models", async () => {
    const fake = createFakeSdk();
    const driver = createClaudeDriver({
      sdk: fake,
      claudeCodeVersion: "2.1.283",
      baseEnv: { PATH: "/usr/bin" },
    });
    const first = await driver.detect(CLAUDE_CEILING);
    const second = await driver.detect(CLAUDE_CEILING);
    expect(first.models).toEqual(toModelOptions(FAKE_MODELS));
    expect(second.models).toEqual(first.models);
    expect(fake.listModelsCalls).toHaveLength(1);
    // 로그인 자리가 바뀌면(다른 계정일 수 있다) 다시 받는다
    await driver.detect({ ...CLAUDE_CEILING, configDir: "/elsewhere/claude" });
    expect(fake.listModelsCalls).toHaveLength(2);
  });

  it("changed CLI version refetches models", async () => {
    const fake = createFakeSdk();
    let version = "2.1.322";
    const driver = createClaudeDriver({
      sdk: fake,
      claudeCodeVersion: "2.1.283",
      baseEnv: { PATH: "/usr/bin" },
      isExecutable: (p) => p === "/usr/bin/claude",
      readVersion: async () => version,
    });
    await driver.detect(CLAUDE_CEILING);
    await driver.detect(CLAUDE_CEILING);
    expect(fake.listModelsCalls).toHaveLength(1);
    // 같은 자리의 CLI 를 올렸다 — 모델 목록이 달라졌을 수 있다
    version = "2.1.323";
    expect((await driver.detect(CLAUDE_CEILING)).models).toEqual(toModelOptions(FAKE_MODELS));
    expect(fake.listModelsCalls).toHaveLength(2);
  });

  it("changed CLI version after timeout refetches", async () => {
    const fake = createFakeSdk();
    let hang = true;
    fake.models = async () => (hang ? new Promise<never>(() => {}) : FAKE_MODELS);
    let version = "2.1.322";
    const driver = createClaudeDriver({
      sdk: fake,
      claudeCodeVersion: "2.1.283",
      baseEnv: { PATH: "/usr/bin" },
      isExecutable: (p) => p === "/usr/bin/claude",
      readVersion: async () => version,
      modelsTimeoutMs: 30,
    });
    expect(await driver.detect(CLAUDE_CEILING)).not.toHaveProperty("models");
    expect(await driver.detect(CLAUDE_CEILING)).not.toHaveProperty("models");
    expect(fake.listModelsCalls).toHaveLength(1);
    // 시간 초과 기억(10분)이 남아 있어도 CLI 를 바꾸면 그 자리에서 다시 받는다
    hang = false;
    version = "2.1.323";
    expect((await driver.detect(CLAUDE_CEILING)).models).toEqual(toModelOptions(FAKE_MODELS));
    expect(fake.listModelsCalls).toHaveLength(2);
  });

  it("timed-out model list is retried after 10 minutes", async () => {
    const fake = createFakeSdk();
    fake.models = () => new Promise(() => {});
    let clock = 1_000_000;
    const logs: string[] = [];
    const driver = createClaudeDriver({
      sdk: fake,
      claudeCodeVersion: "2.1.283",
      baseEnv: { PATH: "/usr/bin" },
      modelsTimeoutMs: 30,
      now: () => clock,
      logger: { info: (m) => logs.push(m) },
    });
    expect(MODELS_TIMEOUT_MEMORY_MS).toBe(600_000);
    expect(await driver.detect(CLAUDE_CEILING)).not.toHaveProperty("models");
    expect(fake.listModelsCalls).toHaveLength(1);
    // 시간 초과는 한 줄 — 경로 없이
    const timeoutLines = logs.filter((l) => l.includes("모델 목록"));
    expect(timeoutLines).toEqual([
      "dodok-runner: Claude Code 모델 목록을 30ms 안에 받지 못했습니다. 10분 뒤 다시 시도합니다",
    ]);
    expect(timeoutLines[0]).not.toContain("/");
    // 10분이 지나기 전에는 기억을 쓴다
    clock += MODELS_TIMEOUT_MEMORY_MS - 1;
    await driver.detect(CLAUDE_CEILING);
    expect(fake.listModelsCalls).toHaveLength(1);
    // 지나면 다시 받는다 — 이번에는 답한다
    clock += 1;
    fake.models = async () => FAKE_MODELS;
    expect((await driver.detect(CLAUDE_CEILING)).models).toEqual(toModelOptions(FAKE_MODELS));
    expect(fake.listModelsCalls).toHaveLength(2);
    // 받은 목록은 만료가 없다
    clock += MODELS_TIMEOUT_MEMORY_MS * 10;
    await driver.detect(CLAUDE_CEILING);
    expect(fake.listModelsCalls).toHaveLength(2);
  });

  it("실패한 목록은 기억하지 않는다 — 다음 detect 가 다시 받는다", async () => {
    const fake = createFakeSdk();
    let fail = true;
    fake.models = async () => {
      if (fail) throw new Error("x");
      return FAKE_MODELS;
    };
    const driver = createClaudeDriver({
      sdk: fake,
      claudeCodeVersion: "2.1.283",
      baseEnv: { PATH: "/usr/bin" },
    });
    expect(await driver.detect(CLAUDE_CEILING)).not.toHaveProperty("models");
    fail = false;
    expect((await driver.detect(CLAUDE_CEILING)).models).toHaveLength(3);
    expect(fake.listModelsCalls).toHaveLength(2);
  });

  it("쓸 수 없는 CLI 면 목록을 받지 않는다", async () => {
    const fake = createFakeSdk();
    const driver = createClaudeDriver({
      sdk: fake,
      claudeCodeVersion: "2.1.283",
      baseEnv: { PATH: "/usr/bin" },
    });
    const got = await driver.detect({ ...CLAUDE_CEILING, executable: "/nope/claude" });
    expect(got.available).toBe(false);
    expect(fake.listModelsCalls).toHaveLength(0);
  });
});

describe("원격 업데이트 — runner.update(원격 업데이트 스펙 U1·U3)", () => {
  type UpdateRequest = Parameters<NonNullable<RunnerConnectionOptions["selfUpdate"]>>[0];
  const askUpdate = (socket: ServerSocket, version: unknown) =>
    socket
      .timeout(2000)
      .emitWithAck("runner.update", { version } as never)
      .then((r) => r as unknown);

  it("selfUpdate 가 있으면 hello 능력 remoteUpdate, 설정이 끄면 remoteUpdateOff 도", async () => {
    const on = await setup({ selfUpdate: async () => ({ ok: true }) });
    const off = await setup({ selfUpdate: async () => ({ ok: true }), remoteUpdate: false });
    await waitFor(() => on.server.hellos.length === 1 && off.server.hellos.length === 1);
    expect(on.server.hellos[0]!.capabilities).toContain("remoteUpdate");
    expect(on.server.hellos[0]!.capabilities).not.toContain("remoteUpdateOff");
    expect(off.server.hellos[0]!.capabilities).toEqual(
      expect.arrayContaining(["remoteUpdate", "remoteUpdateOff"]),
    );
  });

  it("설정의 remoteUpdate 를 selfUpdate 에 넘긴다 — 끈 머신의 답은 selfUpdate 의 disabled 그대로", async () => {
    const requests: UpdateRequest[] = [];
    const { server } = await setup({
      remoteUpdate: false,
      selfUpdate: async (r) => {
        requests.push(r);
        return r.enabled ? { ok: true } : { ok: false, reason: "disabled", message: "꺼짐" };
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(await askUpdate(server.sockets[0]!, "0.9.0")).toEqual({
      ok: false,
      reason: "disabled",
      message: "꺼짐",
    });
    expect(requests.map((r) => [r.version, r.enabled])).toEqual([["0.9.0", false]]);
  });

  it("판이 semver 가 아니면 selfUpdate 를 부르지 않고 invalid_version", async () => {
    let called = 0;
    const { server } = await setup({ selfUpdate: async () => (called++, { ok: true }) });
    await waitFor(() => server.hellos.length === 1);
    for (const v of ["latest", "../x", "file:/x", 1]) {
      expect(await askUpdate(server.sockets[0]!, v)).toMatchObject({ ok: false, reason: "invalid_version" });
    }
    expect(called).toBe(0);
  });

  it("selfUpdate 가 없는 러너는 unsupported", async () => {
    const { server } = await setup();
    await waitFor(() => server.hellos.length === 1);
    expect(await askUpdate(server.sockets[0]!, "0.9.0")).toMatchObject({ ok: false, reason: "unsupported" });
  });

  it("busy() 는 도는 런을 센다", async () => {
    const seen: boolean[] = [];
    const { server, fake } = await setup({
      selfUpdate: async (r) => {
        seen.push(r.busy());
        return { ok: false, reason: "busy", message: "실행이 끝난 뒤 다시 시도하세요" };
      },
    });
    await waitFor(() => server.hellos.length === 1);
    fake.script({ hang: true });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => fake.calls.length === 1);
    expect(await askUpdate(server.sockets[0]!, "0.9.0")).toMatchObject({ ok: false, reason: "busy" });
    expect(seen).toEqual([true]);
  });

  // Review Focus 4 — 두 번 눌러도 한 번만 돈다
  it("설치하는 동안 두 번째 runner.update 는 busy, 새 run.start 는 ADAPTER_UNAVAILABLE — 실패하면 다시 받는다", async () => {
    let release!: () => void;
    let calls = 0;
    const { server, fake } = await setup({
      selfUpdate: (r) => {
        calls += 1;
        if (calls > 1) return Promise.resolve({ ok: false, reason: "failed", message: "둘째" });
        return new Promise((resolve) => {
          release = () => resolve({ ok: false, reason: "failed", message: `npm 실패 ${r.version}` });
        });
      },
    });
    await waitFor(() => server.hellos.length === 1);
    const first = askUpdate(server.sockets[0]!, "0.9.0");
    await waitFor(() => calls === 1);
    expect(await askUpdate(server.sockets[0]!, "0.9.0")).toEqual({
      ok: false,
      reason: "busy",
      message: "이미 업데이트하는 중입니다",
    });
    const ack = await sendStart(server.sockets[0]!, runStart());
    expect(ack).toMatchObject({ runId: RUN_ID, admission: "dispatch" });
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toMatchObject({ runId: RUN_ID, code: "ADAPTER_UNAVAILABLE" });
    expect(fake.calls).toHaveLength(0);
    release();
    expect(await first).toEqual({ ok: false, reason: "failed", message: "npm 실패 0.9.0" });
    expect(calls).toBe(1);
    // 실패한 뒤에는 다시 받는다
    expect(await askUpdate(server.sockets[0]!, "0.9.0")).toEqual({
      ok: false,
      reason: "failed",
      message: "둘째",
    });
  });

  it("성공 — beforeRestart 가 ok 를 답하고 연결을 끊는다(다시 붙지 않는다)", async () => {
    const { server, logs } = await setup({
      selfUpdate: async (r) => {
        await r.beforeRestart();
        return { ok: true };
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(await askUpdate(server.sockets[0]!, "0.9.0")).toEqual({ ok: true });
    await waitFor(() => server.sockets[0]!.disconnected);
    await new Promise((r) => setTimeout(r, 120));
    expect(server.hellos).toHaveLength(1);
    expect(logs.join("\n")).toContain("새 버전으로 다시 시작합니다");
  });

  // 리뷰 M1 — 연결을 닫은 뒤 다시 띄우기가 던지면 산 프로세스가 영영 붙지 않는다
  it("beforeRestart 뒤 selfUpdate 가 던지면(spawn 실패) 지금 판으로 다시 붙고, 다시 업데이트를 받는다", async () => {
    let calls = 0;
    const { server, logs } = await setup({
      selfUpdate: async (r) => {
        calls += 1;
        if (calls > 1) return { ok: false, reason: "busy", message: "둘째" };
        await r.beforeRestart();
        throw new Error("spawn EAGAIN");
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(await askUpdate(server.sockets[0]!, "0.9.0")).toEqual({ ok: true });
    await waitFor(() => server.hellos.length === 2);
    expect(logs.join("\n")).toContain("현재 버전으로 다시 연결합니다");
    expect(await askUpdate(server.sockets.at(-1)!, "0.9.0")).toEqual({
      ok: false,
      reason: "busy",
      message: "둘째",
    });
  });
});

describe("원격 다시 시작 — runner.restart(러너 다시 시작 스펙 4.2)", () => {
  const askRestart = (socket: ServerSocket, payload: unknown = {}) =>
    socket
      .timeout(2000)
      .emitWithAck("runner.restart", payload as never)
      .then((r) => r as unknown);
  const askUpdate = (socket: ServerSocket, version: unknown) =>
    socket
      .timeout(2000)
      .emitWithAck("runner.update", { version } as never)
      .then((r) => r as unknown);

  it("selfRestart 가 있을 때만 hello 능력 remoteRestart — 설정이 원격 업데이트를 꺼도 싣는다", async () => {
    const on = await setup({ selfRestart: async () => ({ ok: true }), remoteUpdate: false });
    const off = await setup();
    await waitFor(() => on.server.hellos.length === 1 && off.server.hellos.length === 1);
    expect(on.server.hellos[0]!.capabilities).toContain("remoteRestart");
    expect(off.server.hellos[0]!.capabilities).not.toContain("remoteRestart");
    // 프로세스(연결)마다 새 bootId — 서버가 다시 시작 뒤 새 프로세스인지 가른다
    expect(on.server.hellos[0]!.bootId).toMatch(/^[0-9a-f-]{36}$/);
    expect(off.server.hellos[0]!.bootId).toMatch(/^[0-9a-f-]{36}$/);
    expect(on.server.hellos[0]!.bootId).not.toBe(off.server.hellos[0]!.bootId);
  });

  it("selfRestart 가 없는 러너는 unsupported", async () => {
    const { server } = await setup();
    await waitFor(() => server.hellos.length === 1);
    expect(await askRestart(server.sockets[0]!)).toMatchObject({ ok: false, reason: "unsupported" });
  });

  it("성공 — beforeRestart 가 ok 를 답하고 연결을 끊는다(다시 붙지 않는다), busy() 는 도는 런을 센다", async () => {
    const seen: boolean[] = [];
    const { server, logs } = await setup({
      selfRestart: async (r) => {
        seen.push(r.busy());
        await r.beforeRestart();
        return { ok: true };
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(await askRestart(server.sockets[0]!)).toEqual({ ok: true });
    await waitFor(() => server.sockets[0]!.disconnected);
    await new Promise((r) => setTimeout(r, 120));
    expect(server.hellos).toHaveLength(1);
    expect(seen).toEqual([false]);
    expect(logs.join("\n")).toContain("다시 시작합니다");
  });

  it("거절(검사 실패)은 그대로 답하고 붙은 채로 남는다 — 런도 받는다", async () => {
    const { server, fake } = await setup({
      selfRestart: async () => ({
        ok: false,
        reason: "failed",
        message: "설정 파일 검사에 실패했습니다 — x",
      }),
    });
    await waitFor(() => server.hellos.length === 1);
    expect(await askRestart(server.sockets[0]!)).toEqual({
      ok: false,
      reason: "failed",
      message: "설정 파일 검사에 실패했습니다 — x",
    });
    expect(server.sockets[0]!.connected).toBe(true);
    fake.script(script.init(), ...script.textTurn("msg_1", ["안녕"]));
    expect(await sendStart(server.sockets[0]!, runStart())).toMatchObject({
      runId: RUN_ID,
      admission: "dispatch",
    });
    await waitFor(() => fake.calls.length === 1);
  });

  // Review Focus 3 — 업데이트 중 다시 시작(또는 그 반대)은 두 번째가 busy, 첫 번째는 영향 없음
  it("업데이트하는 동안 runner.restart 는 busy 「이미 다시 시작하는 중입니다」, 다시 시작하는 동안 runner.update 도 busy", async () => {
    let releaseUpdate!: () => void;
    let restartCalls = 0;
    let releaseRestart!: () => void;
    const { server } = await setup({
      selfUpdate: () =>
        new Promise((resolve) => {
          releaseUpdate = () => resolve({ ok: false, reason: "failed", message: "npm 실패" });
        }),
      selfRestart: () => {
        restartCalls += 1;
        return new Promise((resolve) => {
          releaseRestart = () => resolve({ ok: false, reason: "failed", message: "검사 실패" });
        });
      },
    });
    await waitFor(() => server.hellos.length === 1);
    const update = askUpdate(server.sockets[0]!, "0.9.0");
    await waitFor(() => releaseUpdate !== undefined);
    expect(await askRestart(server.sockets[0]!)).toEqual({
      ok: false,
      reason: "busy",
      message: "이미 다시 시작하는 중입니다",
    });
    expect(restartCalls).toBe(0);
    releaseUpdate();
    expect(await update).toEqual({ ok: false, reason: "failed", message: "npm 실패" });

    const restart = askRestart(server.sockets[0]!);
    await waitFor(() => restartCalls === 1);
    expect(await askUpdate(server.sockets[0]!, "0.9.0")).toMatchObject({ ok: false, reason: "busy" });
    expect(await askRestart(server.sockets[0]!)).toEqual({
      ok: false,
      reason: "busy",
      message: "이미 다시 시작하는 중입니다",
    });
    releaseRestart();
    expect(await restart).toEqual({ ok: false, reason: "failed", message: "검사 실패" });
    expect(restartCalls).toBe(1);
  });

  it("다시 시작하는 동안 새 run.start 는 ADAPTER_UNAVAILABLE", async () => {
    let release!: () => void;
    const { server, fake } = await setup({
      selfRestart: () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: false, reason: "failed", message: "x" });
        }),
    });
    await waitFor(() => server.hellos.length === 1);
    const restart = askRestart(server.sockets[0]!);
    await waitFor(() => release !== undefined);
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toMatchObject({
      runId: RUN_ID,
      code: "ADAPTER_UNAVAILABLE",
      message: RESTARTING_RUN_MESSAGE,
    });
    expect(fake.calls).toHaveLength(0);
    release();
    await restart;
  });

  // Review Focus 2 — 서비스 다시 시작 명령 실패면 지금 프로세스로 다시 붙는다. ok 는 이미 갔으므로 서버는 같은 bootId 로 실패를 안다
  it("ok 뒤 실패면 같은 bootId 로 다시 붙고, 다시 받는다", async () => {
    let calls = 0;
    const { server, logs } = await setup({
      selfRestart: async (r) => {
        calls += 1;
        if (calls > 1) return { ok: false, reason: "busy", message: "둘째" };
        await r.beforeRestart();
        throw new Error("launchctl failed");
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(await askRestart(server.sockets[0]!)).toEqual({ ok: true });
    await waitFor(() => server.hellos.length === 2);
    expect(server.hellos[1]!.bootId).toBeDefined();
    expect(server.hellos[1]!.bootId).toBe(server.hellos[0]!.bootId);
    expect(logs.join("\n")).toContain("현재 프로세스로 다시 연결합니다");
    expect(await askRestart(server.sockets.at(-1)!)).toEqual({ ok: false, reason: "busy", message: "둘째" });
  });

  it("beforeRestart 전에 selfRestart 가 던지면 failed 로 답한다", async () => {
    const { server } = await setup({
      selfRestart: async () => {
        throw new Error("boom");
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(await askRestart(server.sockets[0]!)).toMatchObject({ ok: false, reason: "failed" });
    expect(server.sockets[0]!.connected).toBe(true);
  });

  it("본문에 모르는 키가 있으면 selfRestart 를 부르지 않는다", async () => {
    let called = 0;
    const { server } = await setup({ selfRestart: async () => (called++, { ok: true }) });
    await waitFor(() => server.hellos.length === 1);
    expect(await askRestart(server.sockets[0]!, { version: "1.0.0" })).toMatchObject({ ok: false });
    expect(called).toBe(0);
  });
});

describe("백그라운드 작업 프레임(백그라운드 작업 스펙 5.3·5.4)", () => {
  const TASK = {
    taskId: "b1",
    kind: "shell" as const,
    description: "pnpm dev",
    startedAt: "2026-11-24T00:00:00.000Z",
    originRunId: RUN_ID,
  };
  const heldScript = () => [
    script.init(),
    script.tasksChanged([{ task_id: "b1", task_type: "local_bash", description: "pnpm dev" }]),
    script.taskStarted("b1", { description: "pnpm dev" }),
    ...script.textTurn("msg_1", ["띄웠어요"]),
  ];

  it("announces backgroundTasks", async () => {
    const on = await setup({ background: true });
    await waitFor(() => on.server.hellos.length === 1);
    expect(on.server.hellos[0]!.capabilities).toContain("backgroundTasks");
    const off = await setup();
    await waitFor(() => off.server.hellos.length === 1);
    expect(off.server.hellos[0]!.capabilities).not.toContain("backgroundTasks");
    // 서브에이전트 활동도 같은 훅으로 나간다
    expect(on.server.hellos[0]!.capabilities).toContain("subagentEvents");
    expect(off.server.hellos[0]!.capabilities).not.toContain("subagentEvents");
  });

  it("holds only while the last hello result announces backgroundTasks", async () => {
    // 옛 서버 — 표시가 없으면 작업이 남아도 첫 result 에서 닫는다(옛 서버는 붙든 프로세스를 끌 길이 없다)
    const { server, fake } = await setup({
      background: true,
      tasksThrottleMs: 10,
      helloResult: { ok: true, serverVersion: "old" },
    });
    await waitFor(() => server.hellos.length === 1);
    fake.script(...heldScript(), { waitInput: true });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    await waitFor(() => fake.calls[0]!.finished);
    expect(fake.calls[0]!.inputClosed).toBe(true);
    // 새 서버로 다시 붙으면 그 연결부터 붙든다 — 연결마다 다시 정한다
    server.helloResult = { ok: true, serverVersion: "new", features: ["backgroundTasks"] };
    server.sockets[0]!.conn.close();
    await waitFor(() => server.hellos.length === 2);
    fake.script(...heldScript(), { waitInput: true });
    await sendStart(server.sockets.at(-1)!, runStart({ runId: RUN_2, sessionId: SESSION_2 }));
    await waitFor(() => server.finals.length === 2);
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.calls[1]!.inputClosed).toBe(false);
    expect(fake.calls[1]!.finished).toBe(false);
  });

  it("백그라운드 작업이 붙들고 있는 현황판의 워크트리는 실행이 끝나도 지우지 않는다", async () => {
    const { server, fake, dirs } = await setup({ background: true, tasksThrottleMs: 10 });
    boardRepo(dirs.root);
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const ask = treeAsk(socket);
    expect(await ask("boardTree.create", BOARD_TREE)).toEqual({ ok: true });
    fake.script(...heldScript(), { waitInput: true });
    const start = runStart({ agent: { project: BOARD_TREE.target } });
    await sendStart(socket, start);
    await waitFor(() => server.finals.length === 1);
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.calls[0]!.finished).toBe(false);
    expect(await ask("boardTree.remove", { ...BOARD_TREE, ignoredKey: null })).toEqual({
      ok: false,
      reason: "in_use",
    });
    socket.emit("session.release", { sessionKey: start.deliver.sessionKey });
    await waitFor(() => fake.calls[0]!.finished, 8_000);
    expect(await ask("boardTree.remove", { ...BOARD_TREE, ignoredKey: null })).toMatchObject({ ok: true });
  }, 20_000);

  it("throttles tasks.update to once per second per session", async () => {
    const { server, slot } = await setup({ background: true, tasksThrottleMs: 80 });
    await waitFor(() => server.hellos.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    const hooks = slot!.hooks;
    hooks.tasksChanged("k1", [TASK]);
    hooks.tasksChanged("k1", [TASK, { ...TASK, taskId: "b2" }]);
    hooks.tasksChanged("k1", []);
    hooks.tasksChanged("k2", [TASK]);
    await waitFor(() => server.tasksUpdates.length === 2);
    expect(server.tasksUpdates).toEqual([
      { sessionKey: "k1", tasks: [TASK] },
      { sessionKey: "k2", tasks: [TASK] },
    ]);
    // 묶는 동안 온 것은 마지막 값 하나로
    await waitFor(() => server.tasksUpdates.length === 3);
    expect(server.tasksUpdates[2]).toEqual({ sessionKey: "k1", tasks: [] });
    await new Promise((r) => setTimeout(r, 120));
    expect(server.tasksUpdates).toHaveLength(3);
  });

  it("resends tasks after reconnect", async () => {
    const { server, fake } = await setup({ background: true, tasksThrottleMs: 10 });
    await waitFor(() => server.hellos.length === 1);
    fake.script(...heldScript(), { waitInput: true });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    await waitFor(() => server.tasksUpdates.length >= 1);
    const key = runStart().deliver.sessionKey;
    expect(server.tasksUpdates.at(-1)).toMatchObject({ sessionKey: key, tasks: [{ taskId: "b1" }] });
    const before = server.tasksUpdates.length;
    server.sockets[0]!.conn.close();
    await waitFor(() => server.hellos.length === 2);
    await waitFor(() => server.tasksUpdates.length === before + 1);
    expect(server.tasksUpdates.at(-1)).toMatchObject({
      sessionKey: key,
      tasks: [{ taskId: "b1", originRunId: RUN_ID }],
    });
    // CLI 는 끊김을 넘어 살아 있다
    expect(fake.calls[0]!.finished).toBe(false);
  });

  it("sends an empty list for sessions emptied while disconnected", async () => {
    // 둘째 핸드셰이크를 한 번 거절해 끊긴 동안이 생기게 한다
    const { server, slot } = await setup({
      background: true,
      tasksThrottleMs: 10,
      reject: (n) => (n === 1 ? "RATE_LIMITED" : undefined),
    });
    await waitFor(() => server.hellos.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    const hooks = slot!.hooks;
    hooks.tasksChanged("k1", [TASK]);
    hooks.tasksChanged("k2", []);
    await waitFor(() => server.tasksUpdates.length === 2);
    server.sockets[0]!.conn.close();
    await waitFor(() => server.handshakes === 2);
    // 끊긴 동안 k1 의 작업이 끝났다 — 이 목록은 버려진다
    hooks.tasksChanged("k1", []);
    await waitFor(() => server.hellos.length === 2);
    await waitFor(() => server.tasksUpdates.length === 3);
    expect(server.tasksUpdates[2]).toEqual({ sessionKey: "k1", tasks: [] });
    // 서버가 이미 빈 목록을 본 k2 는 다시 보내지 않는다
    await new Promise((r) => setTimeout(r, 60));
    expect(server.tasksUpdates).toHaveLength(3);
  });

  it("answers task.stop from the driver", async () => {
    const { server, fake } = await setup({ background: true, tasksThrottleMs: 10 });
    await waitFor(() => server.hellos.length === 1);
    fake.script(...heldScript(), {
      waitStopTask: "b1",
      emit: [
        script.taskUpdated("b1", { status: "killed" }),
        script.taskNotification("b1", "stopped"),
        script.tasksChanged([]),
      ],
    });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    const key = runStart().deliver.sessionKey;
    const stop = (taskId: string, sessionKey = key) =>
      server.sockets[0]!.timeout(2000).emitWithAck("task.stop", { sessionKey, taskId });
    expect(await stop("nope")).toEqual({ ok: false });
    expect(await stop("b1")).toEqual({ ok: true });
    expect(fake.calls[0]!.controls).toEqual([{ method: "stopTask", arg: "b1" }]);
    await waitFor(() => fake.calls[0]!.finished);
    await waitFor(() => server.tasksUpdates.at(-1)?.tasks.length === 0);
  });

  it("session.release closes the held process", async () => {
    const { server, fake } = await setup({ background: true, tasksThrottleMs: 10 });
    await waitFor(() => server.hellos.length === 1);
    fake.script(...heldScript(), { waitInput: true });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    server.sockets[0]!.emit("session.release", { sessionKey: runStart().deliver.sessionKey });
    await waitFor(() => fake.calls[0]!.finished);
    expect(fake.calls[0]!.inputClosed).toBe(true);
  });

  it("세션이 다른 프로그램으로 옮겨 오면 앞 프로그램이 붙들던 프로세스를 놓는다. 다른 세션의 것은 그대로다", async () => {
    const started: string[] = [];
    const { server, fake } = await setup({
      background: true,
      tasksThrottleMs: 10,
      programs: { claude: CLAUDE_CEILING, codex: CLAUDE_CEILING },
      others: [
        {
          program: "codex",
          label: "Codex",
          capabilities: {} as ProgramDriver["capabilities"],
          detect: async () => ({ available: true, version: "0", auth: "ok" }),
          async startRun(spec, sink) {
            started.push(spec.start.deliver.runId);
            sink.final({ text: "답", stopReason: "end_turn", costKind: "subscription_estimate" });
          },
        },
      ],
    });
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const other = { ...runStart({ runId: RUN_2, sessionId: SESSION_2 }) };
    other.deliver = { ...other.deliver, sessionKey: `${other.deliver.sessionKey.slice(0, -4)}ffff` };
    for (const start of [runStart(), other]) {
      fake.script(...heldScript(), { waitInput: true });
      await sendStart(socket, start);
    }
    await waitFor(() => server.finals.length === 2);
    expect(fake.calls.map((c) => c.finished)).toEqual([false, false]);
    const moved = runStart({ agent: { program: "codex" } });
    moved.deliver = { ...moved.deliver, runId: "0192f000-0000-7000-8000-00000000a0c3" };
    await sendStart(socket, moved);
    await waitFor(() => fake.calls[0]!.finished, 8_000);
    await waitFor(() => server.finals.length === 3);
    expect(started).toEqual([moved.deliver.runId]);
    expect(fake.calls[1]!.finished).toBe(false);
  }, 20_000);

  it("followup times out to unknown", async () => {
    const { server, slot } = await setup({ background: true, followupAckTimeoutMs: 40 });
    await waitFor(() => server.hellos.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    const req = { sessionKey: "k1", originRunId: RUN_ID, taskIds: ["b1"] };
    expect(await slot!.hooks.requestFollowup(req)).toEqual({ ok: false, reason: "unknown" });
    expect(server.followups).toEqual([req]);
    server.onFollowup = (_p, ack) => ack({ ok: false, reason: "archived" });
    expect(await slot!.hooks.requestFollowup(req)).toEqual({ ok: false, reason: "archived" });
  });

  it("a follow-up turn flows to the server under the new run id", async () => {
    const { server, fake } = await setup({ background: true, tasksThrottleMs: 10 });
    await waitFor(() => server.hellos.length === 1);
    const FOLLOW = "0192f000-0000-7000-8000-00000000f001";
    server.onFollowup = (req, ack) =>
      ack({
        ok: true,
        runId: FOLLOW,
        deliver: { ...runStart().deliver, kind: "background", runId: FOLLOW },
      });
    fake.script(
      ...heldScript(),
      { sleep: 10 },
      script.taskNotification("b1", "completed"),
      script.tasksChanged([]),
      script.init(),
      ...script.textTurn("msg_f", ["끝났어요"]),
      { waitInput: true },
    );
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 2);
    expect(server.followups).toEqual([
      { sessionKey: runStart().deliver.sessionKey, originRunId: RUN_ID, taskIds: ["b1"] },
    ]);
    expect(server.finals[1]).toMatchObject({ runId: FOLLOW, text: "끝났어요" });
    expect(server.events.filter((e) => e.runId === FOLLOW).length).toBeGreaterThan(0);
    await waitFor(() => fake.calls[0]!.finished);
  });

  it("a queued ack carries heldSlots while held processes fill the runner", async () => {
    const { server, fake } = await setup({ background: true, maxConcurrentRuns: 1 });
    await waitFor(() => server.hellos.length === 1);
    fake.script(...heldScript(), { waitInput: true });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => server.finals.length === 1);
    const other = runStart({ runId: RUN_2, sessionId: SESSION_2, agentId: "other" });
    const ack = await sendStart(server.sockets[0]!, other);
    expect(ack).toEqual({ runId: RUN_2, admission: "dispatch", queuedPosition: 1, heldSlots: 1 });
  });
});

describe("앱의 러너 설정 — hello 결과·settings.apply·path.check(러너 설정 앱 스펙)", () => {
  const NEW_SERVER: RunnerHelloResult = {
    ok: true,
    serverVersion: "test",
    features: ["backgroundTasks", "runnerSettings"],
  };
  /** 루트 app = dirs.root(경로 모양), claude 상한은 받은 값 */
  const appSettings = (
    root: string,
    claude: Partial<NonNullable<RunnerSettings["programs"]["claude"]>> = {},
    extra: Partial<RunnerSettings> = {},
  ): RunnerSettings => ({
    ...DEFAULT_RUNNER_SETTINGS,
    roots: [{ id: "app", label: "앱 루트", source: { kind: "path", path: root } }],
    programs: { claude: { ...DEFAULT_RUNNER_SETTINGS.programs.claude!, ...claude } },
    ...extra,
  });
  const apply = (socket: ServerSocket, payload: RunnerSettingsApply) =>
    socket
      .timeout(2000)
      .emitWithAck("settings.apply", payload)
      .then((r) => RunnerSettingsReport.parse(r));
  const agentIn = (rootId: string, permissionMode: RunnerRunAgent["permissionMode"] = "default") => ({
    project: { rootId, relPath: "my-repo" },
    permissionMode,
    allowedTools: null,
  });

  it("settings applied on hello result", async () => {
    const root = tempRoot().root;
    const { server, fake, dirs, cachePath } = await setup({
      helloResult: {
        ...NEW_SERVER,
        settings: { version: 2, settings: appSettings(root, { maxPermissionMode: "acceptEdits" }) },
      },
    });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.capabilities).toContain("appSettings");
    // 지금 보고 — 같은 버전 apply 는 적용하지 않고 지금 report 로 답한다
    await waitFor(() => readSettingsCache(cachePath, server.url)?.version === 2);
    expect(await apply(server.sockets[0]!, { version: 2, settings: DEFAULT_RUNNER_SETTINGS })).toEqual({
      version: 2,
      hasCeiling: false,
      roots: [{ id: "app", status: "ok" }],
      clipped: [],
      ceiling: null,
      // 실효 프로그램 상한 — 서버는 다시 붙기를 기다리지 않고 이것으로 검증한다
      programs: {
        claude: {
          enabled: true,
          maxPermissionMode: "acceptEdits",
          allowedToolsCeiling: null,
          allowOutsideWorkdir: false,
        },
      },
      appMcp: "http",
      appMcpCommands: null,
    });
    fake.script(...script.textTurn("msg_1", ["x"]));
    await sendStart(server.sockets[0]!, runStart({ agent: agentIn("app", "acceptEdits") }));
    await waitFor(() => server.finals.length === 1);
    expect(fake.calls[0]!.options.cwd).toBe(join(root, "my-repo"));
    // 설정 파일의 루트(src)는 앱 설정이 오면 쓰지 않는다
    await sendStart(
      server.sockets[0]!,
      runStart({ runId: RUN_2, sessionId: SESSION_2, agent: agentIn("src") }),
    );
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toEqual({ runId: RUN_2, code: "RUNNER_CEILING", message: "root" });
    expect(JSON.stringify(server.errors)).not.toContain(dirs.base);
  });

  it("older version apply is ignored", async () => {
    const { server, dirs, cachePath } = await setup({ helloResult: NEW_SERVER });
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const v3 = await apply(socket, {
      version: 3,
      settings: appSettings(dirs.root, { maxPermissionMode: "plan" }),
    });
    expect(v3.version).toBe(3);
    // 늦게 온 옛 버전 — 적용하지 않고 지금(3) 보고
    const late = await apply(socket, {
      version: 2,
      settings: appSettings(dirs.root, { maxPermissionMode: "bypassPermissions" }),
    });
    expect(late.version).toBe(3);
    expect(readSettingsCache(cachePath, server.url)?.version).toBe(3);
    await sendStart(socket, runStart({ agent: agentIn("app", "acceptEdits") }));
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toEqual({ runId: RUN_ID, code: "RUNNER_CEILING", message: "permissionMode" });
  });

  it("hello result settings apply even when lower than the cached version", async () => {
    // 서버 DB 를 복원했거나 토큰 행을 새로 만들었다 — 서버 버전(2)이 캐시(7)보다 낮아도 hello 결과가 그 연결의 정본이다
    const root = tempRoot().root;
    const { server, fake, cachePath } = await setup({
      settingsCache: (dirs) => ({
        version: 7,
        settings: appSettings(dirs.root, { maxPermissionMode: "plan" }),
      }),
      helloResult: {
        ...NEW_SERVER,
        settings: { version: 2, settings: appSettings(root, { maxPermissionMode: "acceptEdits" }) },
      },
    });
    await waitFor(() => server.hellos.length === 1);
    await waitFor(() => readSettingsCache(cachePath, server.url)?.version === 2);
    expect((await apply(server.sockets[0]!, { version: 2, settings: DEFAULT_RUNNER_SETTINGS })).version).toBe(
      2,
    );
    fake.script(...script.textTurn("msg_1", ["x"]));
    await sendStart(server.sockets[0]!, runStart({ agent: agentIn("app", "acceptEdits") }));
    await waitFor(() => server.finals.length === 1);
    expect(fake.calls[0]!.options.cwd).toBe(join(root, "my-repo"));
    expect(server.errors).toEqual([]);
  });

  it("apply during a connection still ignores older versions", async () => {
    const { server, dirs, cachePath } = await setup({
      helloResult: {
        ...NEW_SERVER,
        settings: { version: 5, settings: appSettings(tempRoot().root, { maxPermissionMode: "plan" }) },
      },
    });
    await waitFor(() => server.hellos.length === 1);
    await waitFor(() => readSettingsCache(cachePath, server.url)?.version === 5);
    const socket = server.sockets[0]!;
    const late = await apply(socket, {
      version: 3,
      settings: appSettings(dirs.root, { maxPermissionMode: "bypassPermissions" }),
    });
    expect(late.version).toBe(5);
    expect(readSettingsCache(cachePath, server.url)?.version).toBe(5);
    await sendStart(socket, runStart({ agent: agentIn("app", "acceptEdits") }));
    await waitFor(() => server.errors.length === 1);
    expect(server.errors[0]).toEqual({ runId: RUN_ID, code: "RUNNER_CEILING", message: "permissionMode" });
  });

  it("running run keeps start-time settings", async () => {
    const { server, fake, dirs } = await setup({ helloResult: NEW_SERVER });
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    await apply(socket, {
      version: 1,
      settings: appSettings(dirs.root, { maxPermissionMode: "acceptEdits" }),
    });
    fake.script({ hang: true });
    await sendStart(socket, runStart({ agent: agentIn("app", "acceptEdits") }));
    await waitFor(() => fake.calls.length === 1);
    // 도는 중 상한을 낮춘다 — 그 런은 그대로, 다음 런부터 새 값
    const report = await apply(socket, {
      version: 2,
      settings: appSettings(dirs.root, { maxPermissionMode: "default" }),
    });
    expect(report.version).toBe(2);
    await sendStart(
      socket,
      runStart({ runId: RUN_2, sessionId: SESSION_2, agent: agentIn("app", "acceptEdits") }),
    );
    await waitFor(() => server.errors.length === 1);
    expect(server.errors).toEqual([{ runId: RUN_2, code: "RUNNER_CEILING", message: "permissionMode" }]);
    expect(fake.calls[0]!.options.permissionMode).toBe("acceptEdits");
    expect(server.finals).toEqual([]);
  });

  it("앱에서 프로그램을 켜고 끄면 다시 붙지 않아도 상태를 알린다 — 그것을 아는 서버에만", async () => {
    for (const known of [true, false]) {
      const { server, dirs } = await setup({
        helloResult: known
          ? { ...NEW_SERVER, features: [...(NEW_SERVER.features ?? []), "programsUpdate"] }
          : NEW_SERVER,
      });
      await waitFor(() => server.hellos.length === 1);
      const socket = server.sockets[0]!;
      const updates: string[][] = [];
      let frames = 0;
      socket.on("programs.update", (p) =>
        updates.push(p.programs.map((x: { program: string }) => x.program)),
      );
      socket.onAny(() => frames++);
      const settings = appSettings(dirs.root);
      const codex = settings.programs.claude!;
      await apply(socket, { version: 5, settings });
      await apply(socket, { version: 6, settings: { ...settings, programs: { claude: codex, codex } } });
      if (known) await waitFor(() => updates.length === 2);
      else await new Promise((resolve) => setTimeout(resolve, 100));
      // 앞의 것은 첫 설정이 상한을 바꿔서다
      expect(updates).toEqual(known ? [["claude"], ["claude", "codex"]] : []);
      expect(frames).toBe(known ? 2 : 0);
    }
  });

  /** 풀어 줄 때까지 알아보기가 끝나지 않는 프로그램 */
  function stuckCodex() {
    const waiting: ((version: string) => void)[] = [];
    const driver: ProgramDriver = {
      program: "codex",
      label: "Codex",
      capabilities: {} as ProgramDriver["capabilities"],
      detect: () =>
        new Promise((resolve) =>
          waiting.push((version) => resolve({ available: true, version, auth: "ok" })),
        ),
      async startRun(_spec, sink) {
        sink.final({ text: "답", stopReason: "end_turn", costKind: "subscription_estimate" });
      },
    };
    return { waiting, driver };
  }

  it("켜 둔 프로그램의 상한이나 앱 MCP 천장만 바뀌면 다시 알아보지 않고 새 상한을 알린다 — 그것을 아는 서버에만", async () => {
    for (const known of [true, false]) {
      let detects = 0;
      const codex: ProgramDriver = {
        program: "codex",
        label: "Codex",
        capabilities: {} as ProgramDriver["capabilities"],
        detect: async () => ({ available: true, version: `${++detects}`, auth: "ok" }),
        startRun: () => Promise.reject(new Error("not used")),
      };
      const { server, dirs } = await setup({
        others: [codex],
        helloResult: known
          ? { ...NEW_SERVER, features: [...(NEW_SERVER.features ?? []), "programsUpdate"] }
          : NEW_SERVER,
      });
      await waitFor(() => server.hellos.length === 1);
      const socket = server.sockets[0]!;
      const base = appSettings(dirs.root);
      const claude = base.programs.claude!;
      const settings = { ...base, programs: { claude, codex: claude } };
      await apply(socket, { version: 5, settings });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const before = detects;
      const updates: RunnerProgramStatus[][] = [];
      socket.on("programs.update", (p) => updates.push(p.programs));
      let version = 5;
      const save = async (next: Partial<RunnerSettings>) => {
        await apply(socket, { version: ++version, settings: { ...settings, ...next } });
        await new Promise((resolve) => setTimeout(resolve, 30));
        return updates.splice(0).map((programs) => programs.map((p) => [p.version, p.ceiling]));
      };
      const of = (patch: object) => ({ programs: { claude, codex: { ...claude, ...patch } } });
      const seen = [
        await save(of({ allowOutsideWorkdir: true })),
        await save(of({ allowOutsideWorkdir: true, maxPermissionMode: "auto" })),
        await save(of({ allowedToolsCeiling: ["Bash"] })),
        await save({ appMcp: "off" }),
        // 상한과 상관없는 값이면 보낼 것이 없다
        await save({ appMcp: "off", maxConcurrentRuns: 7 }),
      ];
      const at = (patch: object) => [
        [
          ["2.1.283", expect.anything()],
          [`${before}`, expect.objectContaining(patch)],
        ],
      ];
      expect(seen).toEqual(
        known
          ? [
              at({ allowOutsideWorkdir: true }),
              at({ allowOutsideWorkdir: true, maxPermissionMode: "auto" }),
              at({ allowOutsideWorkdir: false, allowedToolsCeiling: ["Bash"] }),
              at({ allowedToolsCeiling: null, appMcp: "off" }),
              [],
            ]
          : [[], [], [], [], []],
      );
      expect(detects).toBe(before);
    }
  });

  it("상한을 좁힌 것을 모르는 서버가 옛 값으로 보내도 러너가 지금 값으로 거절한다", async () => {
    const { server, fake, dirs } = await setup({ helloResult: NEW_SERVER });
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const start = (extra: Partial<RunnerRunAgent>) =>
      sendStart(socket, runStart({ agent: { ...AGENT, ...agentIn("app"), ...extra } }));
    const refusals = async (count: number) => {
      await waitFor(() => server.errors.length === count);
      return server.errors.map((e) => [e.code, e.message]);
    };
    await apply(socket, {
      version: 5,
      settings: appSettings(dirs.root, { allowOutsideWorkdir: true, maxPermissionMode: "acceptEdits" }),
    });
    await apply(socket, {
      version: 6,
      settings: appSettings(dirs.root, { allowOutsideWorkdir: false, maxPermissionMode: "default" }),
    });
    await start({ allowOutsideWorkdir: true });
    await refusals(1);
    await start({ permissionMode: "acceptEdits" });
    expect(await refusals(2)).toEqual([
      ["RUNNER_CEILING", "outsideWorkdir"],
      ["RUNNER_CEILING", "permissionMode"],
    ]);
    expect(fake.calls).toEqual([]);
  });

  it("알아보는 중에 상한이 바뀌면, 늦게 온 답과 새로고침의 답도 새 상한을 싣는다", async () => {
    const { driver, waiting } = stuckCodex();
    const { server, dirs } = await setup({
      detectHoldMs: 30,
      others: [driver],
      helloResult: { ...NEW_SERVER, features: [...(NEW_SERVER.features ?? []), "programsUpdate"] },
    });
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const updates: RunnerProgramStatus[][] = [];
    socket.on("programs.update", (p) => updates.push(p.programs));
    const base = appSettings(dirs.root);
    const claude = base.programs.claude!;
    const save = (version: number, allowOutsideWorkdir: boolean) =>
      apply(socket, {
        version,
        settings: { ...base, programs: { claude, codex: { ...claude, allowOutsideWorkdir } } },
      });
    const codexIn = (programs: RunnerProgramStatus[]) => {
      const p = programs.find((x) => x.program === "codex");
      return [p?.version, p?.ceiling.allowOutsideWorkdir];
    };
    // 켜면서 알아보기 시작 — 끝나기 전에 밖을 연다
    await save(5, false);
    await waitFor(() => waiting.length === 1);
    await save(6, true);
    waiting[0]!("0.180.0");
    await waitFor(() => updates.some((u) => codexIn(u)[0] === "0.180.0"));
    expect(codexIn(updates.at(-1)!)).toEqual(["0.180.0", true]);
    // 사람이 누른 새로고침을 기다리는 사이 다시 닫는다
    const asked = socket.timeout(2000).emitWithAck("models.refresh", {});
    await waitFor(() => waiting.length === 2);
    await save(7, false);
    waiting[1]!("0.181.0");
    expect(codexIn((await asked).programs)).toEqual(["0.181.0", false]);
  });

  it("프로그램 하나가 멎어도 나머지로 붙는다 — 늦은 것은 알아보는 대로 알리고 그때부터 실행한다", async () => {
    const { waiting, driver } = stuckCodex();
    const { server } = await setup({
      detectHoldMs: 200,
      programs: { claude: CLAUDE_CEILING, codex: CLAUDE_CEILING },
      others: [driver],
      helloResult: { ...NEW_SERVER, features: [...(NEW_SERVER.features ?? []), "programsUpdate"] },
    });
    await waitFor(() => server.hellos.length === 1);
    const brief = (programs: { program: string; available: boolean; version?: string }[]) =>
      programs.map((p) => [p.program, p.available, p.version]);
    expect(brief(server.hellos[0]!.programs)).toEqual([
      ["claude", true, "2.1.283"],
      ["codex", false, undefined],
    ]);
    const updates: ReturnType<typeof brief>[] = [];
    const listen = (socket: ServerSocket) =>
      socket.on("programs.update", (p) => updates.push(brief(p.programs)));
    listen(server.sockets[0]!);
    // 그사이 다시 붙었다 — 앞 연결의 늦은 답은 버린다
    server.sockets[0]!.conn.close();
    await waitFor(() => server.hellos.length === 2);
    listen(server.sockets[1]!);
    await waitFor(() => waiting.length === 2);
    waiting[0]!("앞의 것");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(updates).toEqual([]);
    waiting[1]!("0.180.0");
    await waitFor(() => updates.length === 1);
    expect(updates).toEqual([
      [
        ["claude", true, "2.1.283"],
        ["codex", true, "0.180.0"],
      ],
    ]);
    const agent = { ...AGENT, program: "codex" as const };
    await sendStart(server.sockets[1]!, runStart({ agent }));
    await waitFor(() => server.finals.length === 1);
    expect(server.errors).toEqual([]);
  });

  it("유지할 모델을 드라이버에 넘기고, 실제로 쓴 모델과 바뀐 「기본」을 알린다 — 그것을 아는 서버에만", async () => {
    const entry = (label: string) => ({
      value: "default",
      displayName: "Default",
      efforts: [],
      resolvedLabel: label,
    });
    for (const known of [true, false]) {
      const kept: (string | undefined)[] = [];
      const codex: ProgramDriver = {
        program: "codex",
        label: "Codex",
        capabilities: {} as ProgramDriver["capabilities"],
        detect: async () => ({
          available: true,
          version: "1",
          auth: "ok",
          models: [entry("M1"), { value: "m2", displayName: "M2", efforts: [] }],
        }),
        async startRun(spec, sink) {
          kept.push(spec.keepModel);
          sink.defaultModel(entry("M2"));
          sink.defaultModel(entry("M2"));
          sink.model("m1", "M1");
          sink.final({ text: "답", stopReason: "end_turn", costKind: "subscription_estimate" });
        },
      };
      const more = known ? (["programsUpdate", "runModel"] as const) : [];
      const { server, dirs } = await setup({
        others: [codex],
        helloResult: { ...NEW_SERVER, features: [...(NEW_SERVER.features ?? []), ...more] },
      });
      await waitFor(() => server.hellos.length === 1);
      expect(server.hellos[0]!.capabilities).toContain("keepModel");
      const socket = server.sockets[0]!;
      const base = appSettings(dirs.root);
      const claude = base.programs.claude!;
      await apply(socket, { version: 5, settings: { ...base, programs: { claude, codex: claude } } });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const defaults: unknown[] = [];
      const used: unknown[] = [];
      socket.on("programs.update", (p: { programs: RunnerProgramStatus[] }) =>
        defaults.push(p.programs.find((x) => x.program === "codex")?.models?.map((m) => m.resolvedLabel)),
      );
      socket.on("run.model", (p) => used.push(p));
      await sendStart(
        socket,
        runStart({ agent: { ...agentIn("app"), program: "codex", model: null, keepModel: "m1" } }),
      );
      await waitFor(() => server.finals.length === 1);
      expect(kept).toEqual(["m1"]);
      expect(used).toEqual(known ? [{ runId: RUN_ID, model: "m1", label: "M1" }] : []);
      expect(defaults).toEqual(known ? [["M2", undefined]] : []);
    }
  });

  it("알아보기를 기다리는 시간이 서버의 hello 상한보다 짧고, Claude Code 가 쓰는 시간보다 길다", () => {
    expect(DETECT_HOLD_MS).toBeLessThanOrEqual(HELLO_TIMEOUT_MS - 1000);
    expect(DETECT_HOLD_MS).toBeGreaterThan(VERSION_TIMEOUT_MS + MODELS_TIMEOUT_MS);
  });

  it("모델 목록 새로고침 — 기억해 둔 목록을 쓰지 않고 다시 받아 답한다. 겹쳐 물으면 한 번만 확인한다", async () => {
    // 확인이 걸리는 동안 둘째 요청이 닿게 한다
    const slow = (d: ProgramDriver): ProgramDriver => ({
      ...d,
      detect: async (...args) => {
        const found = await d.detect(...args);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return found;
      },
    });
    const { server, fake } = await setup({ helloResult: NEW_SERVER, driver: slow });
    await waitFor(() => server.hellos.length === 1);
    expect(server.hellos[0]!.capabilities).toContain("modelsRefresh");
    expect(fake.listModelsCalls).toHaveLength(1);
    const refresh = () => server.sockets[0]!.timeout(5_000).emitWithAck("models.refresh", {});
    const [a, b] = await Promise.all([refresh(), refresh()]);
    expect(a).toEqual(b);
    expect(a.programs[0]).toMatchObject({ program: "claude", models: toModelOptions(FAKE_MODELS) });
    expect(fake.listModelsCalls).toHaveLength(2);
    await refresh();
    expect(fake.listModelsCalls).toHaveLength(3);
  });

  it("settings.apply 의 동시 실행 수가 스케줄러 상한으로 — 천장이 있으면 깎이고 report 에 남는다", async () => {
    const { server, fake, dirs } = await setup({
      helloResult: NEW_SERVER,
      maxConcurrentRuns: 1,
      ceiling: { maxConcurrentRuns: 2, programs: { claude: { maxPermissionMode: "acceptEdits" } } },
    });
    await waitFor(() => server.hellos.length === 1);
    const socket = server.sockets[0]!;
    const report = await apply(socket, {
      version: 1,
      settings: appSettings(dirs.root, { maxPermissionMode: "bypassPermissions" }, { maxConcurrentRuns: 8 }),
    });
    expect(report.clipped).toEqual(["maxConcurrentRuns", "programs.claude.maxPermissionMode"]);
    expect(report.ceiling).toEqual({
      maxConcurrentRuns: 2,
      programs: { claude: { maxPermissionMode: "acceptEdits" } },
    });
    fake.script({ hang: true }, { hang: true });
    expect(await sendStart(socket, runStart({ agent: agentIn("app") }))).toEqual({
      runId: RUN_ID,
      admission: "dispatch",
    });
    expect(
      await sendStart(socket, runStart({ runId: RUN_2, sessionId: SESSION_2, agent: agentIn("app") })),
    ).toEqual({
      runId: RUN_2,
      admission: "dispatch",
    });
    expect(
      await sendStart(
        socket,
        runStart({ runId: RUN_3, sessionId: "0192f000-0000-4000-8000-00000000e003", agent: agentIn("app") }),
      ),
    ).toEqual({ runId: RUN_3, admission: "dispatch", queuedPosition: 1 });
  });

  it("old server without feature uses cache then ceiling", async () => {
    // 캐시가 있으면 붙기 전부터 그 설정 — 옛 서버(기능 없음)에 붙어도 그대로
    const cached = await setup({
      settingsCache: (dirs) => ({ version: 7, settings: appSettings(dirs.root) }),
    });
    await waitFor(() => cached.server.hellos.length === 1);
    expect(cached.server.hellos[0]!.roots).toEqual([{ id: "app", label: "앱 루트" }]);
    // 천장이 있으면 hello 의 루트는 천장 루트(id·라벨만)
    const ceiled = await setup({
      ceiling: { roots: [{ id: "src", path: "/x", label: "내 저장소들" }] },
      settingsCache: (dirs) => ({ version: 7, settings: appSettings(dirs.root) }),
    });
    await waitFor(() => ceiled.server.hellos.length === 1);
    expect(ceiled.server.hellos[0]!.roots).toEqual([{ id: "src", label: "내 저장소들" }]);
    // 캐시가 없으면 설정 파일 값(천장 그대로) — 지금과 같다
    const legacy = await setup({ ceiling: { programs: { claude: CLAUDE_CEILING } } });
    await waitFor(() => legacy.server.hellos.length === 1);
    expect(legacy.server.hellos[0]!.roots).toEqual([{ id: "src", label: "내 저장소들" }]);
    expect(legacy.logs.join("\n")).not.toContain("앱 설정을 받지 못했습니다");
    // 둘 다 없으면 루트 없이 돌고 그 사실을 한 줄로
    const bare = await setup({ roots: [] });
    await waitFor(() => bare.logs.some((l) => l.includes("앱 설정을 받지 못했습니다")));
    expect(bare.server.hellos[0]!.roots).toEqual([]);
  });

  it("hello carries appSettingsCeiling only with a machine ceiling", async () => {
    // 천장이 없으면 hello 의 루트·상한은 캐시의 실효값 — 서버가 천장으로 오인하지 않게 능력을 싣지 않는다
    const bare = await setup({
      helloResult: NEW_SERVER,
      settingsCache: (dirs) => ({ version: 7, settings: appSettings(dirs.root) }),
    });
    const ceiled = await setup({
      helloResult: NEW_SERVER,
      ceiling: { programs: { claude: CLAUDE_CEILING } },
    });
    await waitFor(() => bare.server.hellos.length === 1 && ceiled.server.hellos.length === 1);
    expect(bare.server.hellos[0]!.capabilities).toContain("appSettings");
    expect(bare.server.hellos[0]!.capabilities).not.toContain("appSettingsCeiling");
    expect(ceiled.server.hellos[0]!.capabilities).toEqual(
      expect.arrayContaining(["appSettings", "appSettingsCeiling"]),
    );
  });

  it("path.check reports missing/not_directory/outside_ceiling", async () => {
    const { server, dirs } = await setup({
      helloResult: NEW_SERVER,
      ceiling: { roots: [{ id: "src", path: realpathSync(tempRoot().root), label: "src" }] },
    });
    const inside = await setup({ helloResult: NEW_SERVER });
    await waitFor(() => server.hellos.length === 1 && inside.server.hellos.length === 1);
    writeFileSync(join(dirs.root, "file.txt"), "x");
    const check = (socket: ServerSocket, path: string) =>
      socket
        .timeout(2000)
        .emitWithAck("path.check", { path })
        .then((r) => RunnerPathCheckResult.parse(r));
    // 천장 없음 — 있는 디렉터리면 된다. `~` 는 러너의 홈(dirs.base)
    const s = inside.server.sockets[0]!;
    expect(await check(s, inside.dirs.workdir)).toEqual({ ok: true });
    expect(await check(s, "~/src")).toEqual({ ok: true });
    expect(await check(s, join(inside.dirs.base, "nope"))).toEqual({ ok: false, reason: "missing" });
    // 천장 루트 밖
    const c = server.sockets[0]!;
    expect(await check(c, dirs.workdir)).toEqual({ ok: false, reason: "outside_ceiling" });
    writeFileSync(join(inside.dirs.root, "file.txt"), "x");
    expect(await check(s, join(inside.dirs.root, "file.txt"))).toEqual({
      ok: false,
      reason: "not_directory",
    });
    // 형식이 틀린 요청은 missing
    expect(await s.timeout(2000).emitWithAck("path.check", { path: "" } as never)).toEqual({
      ok: false,
      reason: "missing",
    });
  });
});

describe("서브에이전트 활동 — run.event 와 subagent.events(서브에이전트 보기 스펙 5.2·S14)", () => {
  const KEY = runStart().deliver.sessionKey;
  const SUB = "0192f000-0000-7000-8000-0000000000b1";
  const SUB_2 = "0192f000-0000-7000-8000-0000000000b2";
  const features = ["backgroundTasks", "subagentEvents"];
  const NEW_SERVER = { ok: true as const, serverVersion: "new", features };
  const end = (toolCallId: string, subagentRunId = SUB): RunEventBody => ({
    type: "TOOL_CALL_END",
    runId: RUN_ID,
    toolCallId,
    subagentRunId,
  });
  const finished: RunEventBody = { type: "SUBAGENT_FINISHED", runId: RUN_ID, subagentRunId: SUB };
  const out = (...events: RunEventBody[]) => ({ originRunId: RUN_ID, events });
  const lateIds = (server: FakeServer) =>
    server.subagentEvents.flatMap((f) => f.events.map((e) => ("toolCallId" in e ? e.toolCallId : e.type)));

  /** 붙은 뒤 hello 결과까지 처리됐을 때 */
  async function connected(opts: Parameters<typeof setup>[0] = {}) {
    const s = await setup({ background: true, tasksThrottleMs: 20, helloResult: NEW_SERVER, ...opts });
    await waitFor(() => s.logs.some((l) => l.includes("연결됨")));
    return { ...s, hooks: s.slot!.hooks };
  }

  it("서버가 기능을 알릴 때만 켜진다 — 연결마다 다시 정하고, 꺼졌으면 보내지 않는다", async () => {
    const { server, hooks, logs } = await connected({
      helloResult: { ok: true, serverVersion: "old", features: ["backgroundTasks"] },
    });
    expect(hooks.subagentEventsEnabled()).toBe(false);
    hooks.subagentEvents(KEY, out(end("x1")));
    await new Promise((r) => setTimeout(r, 60));
    expect(server.subagentEvents).toEqual([]);
    server.helloResult = NEW_SERVER;
    server.sockets[0]!.conn.close();
    await waitFor(() => logs.filter((l) => l.includes("연결됨")).length === 2);
    expect(hooks.subagentEventsEnabled()).toBe(true);
  });

  it("열린 실행이면 run.event 로", async () => {
    const { server, fake, hooks } = await connected();
    let release!: () => void;
    fake.script(
      script.init(),
      { waitFor: new Promise<void>((r) => (release = r)) },
      ...script.textTurn("msg_1", ["답"]),
    );
    await sendStart(server.sockets[0]!, runStart());
    hooks.subagentEvents(KEY, out(end("x1"), end("x2")));
    await waitFor(() => server.events.length === 2);
    expect(server.events).toEqual([
      { runId: RUN_ID, event: end("x1") },
      { runId: RUN_ID, event: end("x2") },
    ]);
    release();
    await waitFor(() => server.finals.length === 1);
    expect(server.subagentEvents).toEqual([]);
  });

  it.each(["final", "error"] as const)(
    "run.%s 을 보낸 직후면 런이 안 닫혔어도 subagent.events 로",
    async (how) => {
      let hooks: BackgroundHooksSlot["hooks"] | undefined;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const s = await connected({
        driver: (claude) => ({
          ...claude,
          startRun: async (_spec, sink) => {
            hooks!.subagentEvents(KEY, out(end("앞")));
            if (how === "final")
              sink.final({ text: "답", stopReason: "end_turn", costKind: "subscription_estimate" });
            else sink.error("INTERNAL", "실패");
            hooks!.subagentEvents(KEY, out(end("뒤1")));
            hooks!.subagentEvents(KEY, out(end("뒤2")));
            await held;
          },
        }),
      });
      hooks = s.hooks;
      await sendStart(s.server.sockets[0]!, runStart());
      await waitFor(() => s.server.subagentEvents.length > 0);
      release();
      expect(s.server.events).toEqual([{ runId: RUN_ID, event: end("앞") }]);
      // 묶어 한 프레임으로
      expect(s.server.subagentEvents).toEqual([
        { sessionKey: KEY, originRunId: RUN_ID, events: [end("뒤1"), end("뒤2")] },
      ]);
    },
  );

  it("추가 응답 런이 도는 동안은 run.event 로, 그 final 뒤에는 subagent.events 로", async () => {
    const { server, hooks, dirs } = await connected();
    const run = hooks.openFollowup({
      runId: RUN_2,
      deliver: { ...runStart().deliver, runId: RUN_2 },
      workdir: dirs.workdir,
    });
    const of = (id: string) => ({ ...end(id), runId: RUN_2 });
    hooks.subagentEvents(KEY, { originRunId: RUN_2, events: [of("앞")] });
    run.sink.final({ text: "답", stopReason: "end_turn", costKind: "subscription_estimate" });
    hooks.subagentEvents(KEY, { originRunId: RUN_2, events: [of("뒤")] });
    run.close();
    await waitFor(() => server.subagentEvents.length === 1);
    expect(server.events).toEqual([{ runId: RUN_2, event: of("앞") }]);
    expect(lateIds(server)).toEqual(["뒤"]);
  });

  it("런이 final 없이 끝나도 닫힌다 — 그 뒤 활동은 subagent.events 로", async () => {
    const { server, hooks, logs } = await connected({
      driver: (claude) => ({ ...claude, startRun: async () => {} }),
    });
    await sendStart(server.sockets[0]!, runStart());
    await waitFor(() => logs.some((l) => l.includes("실행 종료")));
    hooks.subagentEvents(KEY, out(end("x1")));
    await waitFor(() => server.subagentEvents.length === 1);
    expect(server.events).toEqual([]);
  });

  it("다시 띄우기 직전 묶고 있던 것을 보내고 끊는다", async () => {
    const { server, hooks } = await connected({
      tasksThrottleMs: 60_000,
      selfRestart: async (r) => {
        await r.beforeRestart();
        return { ok: true };
      },
    });
    hooks.subagentEvents(KEY, out(finished));
    await server.sockets[0]!.timeout(2000).emitWithAck("runner.restart", {});
    await waitFor(() => server.subagentEvents.length === 1);
    expect(lateIds(server)).toEqual(["SUBAGENT_FINISHED"]);
  });

  it("같은 런 id 의 거절된 두 번째 run.start 가 열린 런을 닫지 않는다", async () => {
    const { server, fake, hooks } = await connected();
    fake.script(script.init(), { hang: true });
    await sendStart(server.sockets[0]!, runStart());
    const again = runStart();
    await sendStart(server.sockets[0]!, { ...again, agent: { ...again.agent, program: "codex" } } as never);
    await waitFor(() => server.errors.length === 1);
    hooks.subagentEvents(KEY, out(end("x1")));
    await waitFor(() => server.events.length + server.subagentEvents.length > 0);
    expect(server.events).toEqual([{ runId: RUN_ID, event: end("x1") }]);
  });

  it("한 프레임은 200개까지, 서버의 소켓 상한(1MB)을 넘지 않게 나눈다 — 차례는 그대로", async () => {
    const { server, hooks } = await connected();
    const ids = Array.from({ length: 450 }, (_, i) => `x${i}`);
    hooks.subagentEvents(KEY, out(...ids.map((id) => end(id))));
    await waitFor(() => lateIds(server).length === 450);
    expect(server.subagentEvents.map((f) => f.events.length)).toEqual([200, 200, 50]);
    expect(lateIds(server)).toEqual(ids);
    server.subagentEvents.length = 0;
    const big = (toolCallId: string): RunEventBody => ({
      type: "TOOL_CALL_ARGS",
      runId: RUN_ID,
      toolCallId,
      delta: "가".repeat(8000),
      subagentRunId: SUB,
    });
    hooks.subagentEvents(KEY, out(...ids.slice(0, 100).map(big)));
    await waitFor(() => lateIds(server).length === 100);
    expect(server.sockets).toHaveLength(1);
    expect(server.subagentEvents.length).toBeGreaterThan(1);
    for (const f of server.subagentEvents) expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThan(1e6);
  });

  it("끊긴 동안 쥐었다가 다시 붙으면 보낸다", async () => {
    const { server, hooks, logs } = await connected({
      reject: (n) => (n === 1 ? "RATE_LIMITED" : undefined),
    });
    server.sockets[0]!.conn.close();
    await waitFor(() => server.handshakes === 2);
    hooks.subagentEvents(KEY, out(end("x1")));
    hooks.subagentEvents("다른 세션", {
      originRunId: RUN_2,
      events: [{ ...end("y1", SUB_2), runId: RUN_2 }],
    });
    hooks.subagentEvents(KEY, out(finished));
    await waitFor(() => logs.filter((l) => l.includes("연결됨")).length === 2);
    await waitFor(() => server.subagentEvents.length === 2);
    expect(server.subagentEvents).toEqual([
      { sessionKey: KEY, originRunId: RUN_ID, events: [end("x1"), finished] },
      { sessionKey: "다른 세션", originRunId: RUN_2, events: [{ ...end("y1", SUB_2), runId: RUN_2 }] },
    ]);
  });

  it("끊기면 돌던 실행의 활동도 subagent.events 로 — 서버가 그 실행을 이미 닫았다", async () => {
    const { server, fake, hooks } = await connected();
    fake.script(script.init(), { hang: true });
    await sendStart(server.sockets[0]!, runStart());
    server.sockets[0]!.conn.close();
    await waitFor(() => server.sockets.length === 2);
    hooks.subagentEvents(KEY, out(end("x1")));
    await waitFor(() => server.subagentEvents.length === 1);
    expect(server.events).toEqual([]);
  });

  it("버퍼 상한이면 서브에이전트마다 상한 표지 하나 — 시작·끝은 버리지 않는다", async () => {
    const { server, hooks, logs } = await connected({
      reject: (n) => (n === 1 ? "RATE_LIMITED" : undefined),
    });
    server.sockets[0]!.conn.close();
    await waitFor(() => server.handshakes === 2);
    for (let i = 0; i < SUBAGENT_EVENTS_MAX; i++) hooks.subagentEvents(KEY, out(end(`x${i}`)));
    for (const id of ["넘침1", "넘침2"]) {
      hooks.subagentEvents(KEY, out(end(id)));
      hooks.subagentEvents(KEY, out(end(id, SUB_2)));
    }
    hooks.subagentEvents(KEY, out(finished));
    await waitFor(() => logs.filter((l) => l.includes("연결됨")).length === 2);
    await waitFor(() => lateIds(server).includes("SUBAGENT_FINISHED"));
    const events = server.subagentEvents.flatMap((f) => f.events);
    const marker = (subagentRunId: string) => ({
      type: "CUSTOM",
      runId: RUN_ID,
      name: SUBAGENT_TRUNCATED_EVENT,
      subagentRunId,
    });
    expect(events).toHaveLength(SUBAGENT_EVENTS_MAX + 3);
    expect(events.slice(-3)).toEqual([marker(SUB), marker(SUB_2), finished]);
    // 표지 뒤에는 다시 붙어도 그 서브에이전트의 안 활동을 더 보내지 않는다
    hooks.subagentEvents(KEY, out(end("또", SUB_2)));
    hooks.subagentEvents(KEY, out({ ...finished, subagentRunId: SUB_2 }));
    await waitFor(() => lateIds(server).filter((x) => x === "SUBAGENT_FINISHED").length === 2);
    expect(lateIds(server)).not.toContain("또");
  });

  it("러너를 끌 때 묶고 있던 것을 보내고 끊는다", async () => {
    const { server, hooks, conn } = await connected({ tasksThrottleMs: 60_000 });
    hooks.subagentEvents(KEY, out(finished));
    await conn.stop();
    await waitFor(() => server.subagentEvents.length === 1);
    expect(lateIds(server)).toEqual(["SUBAGENT_FINISHED"]);
  });
});
