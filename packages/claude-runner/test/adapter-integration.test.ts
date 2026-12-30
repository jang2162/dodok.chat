import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AdapterEvent,
  type Attachment,
  BridgeAuthGuard,
  dodokSessionKey,
  type InboundDeliver,
  type OutboundMessage,
  type ProviderApproval,
  type RunnerFollowupRequest,
  type RunnerFollowupResult,
  type RunnerPermissionMode,
  type RunnerSettings,
  type RunnerSettingsApply,
  type RunnerSettingsReport,
  type RunnerTasksUpdate,
} from "@dodok/shared";
import {
  createRunnerAdapter,
  type RunnerAdapter,
  type RunnerAdapterOptions,
  firstRunnerSettings,
  settingsWithCeiling,
  withCeilingRoots,
} from "@dodok/runner-adapter";
import { Server } from "socket.io";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AttachmentsHttp } from "../src/attachments-http";
import {
  createBackgroundHooksSlot,
  startRunnerConnection,
  type RunnerConnection,
  type RunnerConnectionOptions,
} from "../src/connection";
import { loadRunnerConfig } from "../src/config";
import { createClaudeDriver } from "../src/drivers/claude";
import { POST_STOPPED_MESSAGE } from "../src/post-tool";
import { readSettingsCache, settingsCachePathFor } from "../src/settings";
import { createFakeSdk, script, type FakeSdk } from "./helpers/fake-query";
import { AGENT, CHANNEL_ID, RUN_AGENT } from "./helpers/fixtures";

// 실제 러너 어댑터(@dodok/runner-adapter, 실제 socket.io 서버)와 러너(연결·런·가짜 query)를 붙인다 — 두 태스크가 따로 맞춘
// 계약(조율자 판정 R1: 중지는 run.final aborted, outbound.post 는 열린 런에 묶임, 승인 왕복, 교체·재시작)이 실제로 맞물리는지.
// 판정은 어댑터가 오케스트레이터에 내는 AdapterEvent 로 한다. 모델 런 0 — CLI 를 띄우지 않는다

const TOKEN = "drn_integration_token_0123456789abcdefghijklmnop";
const TOKEN_ID = "7a0e2d3c-2d1f-4f5e-9a6b-000000000001";
const SESSION_ID = "0192f000-0000-4000-8000-00000000e001";
const RUN_1 = "0192f000-0000-7000-8000-00000000a101";
const RUN_2 = "0192f000-0000-7000-8000-00000000a102";
const RUN_3 = "0192f000-0000-7000-8000-00000000a103";
const UPLOADED = "0192f000-0000-7000-8000-0000000000f1";
const SUGGESTION = {
  type: "addRules" as const,
  rules: [{ toolName: "Bash", ruleContent: "npm test" }],
  behavior: "allow" as const,
  destination: "localSettings" as const,
};

type ServerSide = {
  http: HttpServer;
  io: Server;
  adapter: RunnerAdapter;
  url: string;
  port: number;
  events: AdapterEvent[];
  outbound: Array<{ message: OutboundMessage; messageId: string }>;
  close(): Promise<void>;
};

let n = 0;
async function startServer(
  port = 0,
  opts: {
    approvalTtlMs?: number;
    followup?: (req: RunnerFollowupRequest) => Promise<RunnerFollowupResult>;
    tasks?: Array<RunnerTasksUpdate | { disconnected: true }>;
    /** 앱의 러너 설정 — 어댑터가 생긴 뒤 부르므로 adapter 를 받는다 */
    settings?: (
      adapter: () => RunnerAdapter,
    ) => Pick<RunnerAdapterOptions, "settingsFor" | "onSettingsReport">;
  } = {},
): Promise<ServerSide> {
  const http = createServer();
  const io = new Server(http, { transports: ["websocket"] });
  await new Promise<void>((resolve) => http.listen(port, "127.0.0.1", resolve));
  const actual = (http.address() as AddressInfo).port;
  const events: AdapterEvent[] = [];
  const outbound: ServerSide["outbound"] = [];
  const adapter = createRunnerAdapter({
    io,
    verifyToken: (presented) => (presented === TOKEN ? { tokenId: TOKEN_ID, label: "laptop" } : null),
    clientAddress: (socket) => socket.handshake.address,
    authGuard: new BridgeAuthGuard({ maxFailures: 3 }),
    onBlocked: () => {},
    now: Date.now,
    serverVersion: "integration",
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    channelName: () => "dev",
    onOutbound: async (message) => {
      n += 1;
      const messageId = `0192f000-0000-7000-8000-${String(n).padStart(12, "0")}`;
      outbound.push({ message, messageId });
      return { messageId };
    },
    tokenCount: () => 1,
    // 서버 DB 의 러너 에이전트 coder — 그 토큰의 러너, 프로젝트는 루트 src 자신. 프레임 제한 없음
    agentDefinition: (agentId, tokenId) =>
      tokenId !== TOKEN_ID
        ? null
        : agentId === "coder"
          ? {
              name: "코더",
              instructions: null,
              agent: { ...RUN_AGENT, project: { rootId: "src", relPath: "" } },
            }
          : agentId === "auto-coder" || agentId === "yolo"
            ? {
                name: agentId,
                instructions: null,
                agent: {
                  ...RUN_AGENT,
                  project: { rootId: "src", relPath: "" },
                  permissionMode: agentId === "yolo" ? ("bypassPermissions" as const) : ("auto" as const),
                },
              }
            : agentId === "outsider"
              ? {
                  name: agentId,
                  instructions: null,
                  agent: {
                    ...RUN_AGENT,
                    project: { rootId: "src", relPath: "" },
                    allowOutsideWorkdir: true as const,
                  },
                }
              : // 러너 설정에서 지운 루트의 프로젝트(Review Focus 2)
                agentId === "ghost"
                ? {
                    name: "유령",
                    instructions: null,
                    agent: { ...RUN_AGENT, project: { rootId: "gone", relPath: "" } },
                  }
                : null,
    frameLimit: {
      buckets: () => ({ events: { take: () => true }, control: { take: () => true } }),
      onLimited: () => {},
    },
    ...(opts.approvalTtlMs === undefined ? {} : { approvalTtlMs: opts.approvalTtlMs }),
    ...(opts.followup
      ? { onFollowup: (_id: string, req: RunnerFollowupRequest) => opts.followup!(req) }
      : {}),
    ...(opts.tasks
      ? { onTasks: (_id: string, u: RunnerTasksUpdate | { disconnected: true }) => void opts.tasks!.push(u) }
      : {}),
    ...(opts.settings ? opts.settings(() => adapter) : {}),
  });
  adapter.onEvent((e) => events.push(e));
  await adapter.connect();
  let closed = false;
  return {
    http,
    io,
    adapter,
    url: `http://127.0.0.1:${actual}`,
    port: actual,
    events,
    outbound,
    async close() {
      if (closed) return;
      closed = true;
      // 서버 종료 순서 그대로 — 어댑터가 먼저 전송만 닫고(DISCONNECT 패킷 없음) 그 뒤 io 를 닫는다. 러너는 transport close 로
      // 보고 다시 붙는다(종료 코드 2 가 아니다)
      await adapter.close();
      await new Promise<void>((resolve) => void io.close(() => resolve()));
    },
  };
}

async function waitFor(check: () => boolean, label: string, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error(`기다린 조건이 오지 않았다: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

let workdir: string;
const cleanups: Array<() => unknown> = [];
beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "dodok-int-"));
  writeFileSync(join(workdir, "report.md"), "# 보고");
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  rmSync(workdir, { recursive: true, force: true });
});

function startRunner(
  server: { url: string },
  fake: FakeSdk,
  opts: {
    uploadGate?: Promise<void>;
    selfUpdate?: RunnerConnectionOptions["selfUpdate"];
    selfRestart?: RunnerConnectionOptions["selfRestart"];
    remoteUpdate?: boolean;
    appMcp?: "off" | "http" | "all";
    appMcpCommands?: string[];
    maxPermissionMode?: RunnerPermissionMode;
    /** 백그라운드 작업 훅 자리를 드라이버·연결에 넘긴다 */
    background?: boolean;
  } = {},
) {
  const slot = opts.background ? createBackgroundHooksSlot() : undefined;
  const fatal: number[] = [];
  const logs: string[] = [];
  const uploads: string[] = [];
  const attachmentsHttp: AttachmentsHttp = {
    upload: async ({ name, bytes }) => {
      uploads.push(name);
      await opts.uploadGate;
      return {
        id: UPLOADED,
        kind: "file",
        url: `artifact://${UPLOADED}`,
        name,
        mime: "text/plain",
        size: bytes.length,
      } satisfies Attachment;
    },
    download: async () => {
      throw new Error("not used");
    },
  };
  // 루트 src 가 곧 작업 디렉터리 — 서버가 run.start.agent.project 로 { rootId: "src", relPath: "" } 를 싣는다
  const conn: RunnerConnection = startRunnerConnection({
    config: {
      serverUrl: server.url,
      maxConcurrentRuns: 3,
      roots: [{ id: "src", path: realpathSync(workdir), label: "my-repo" }],
      botsDir: join(realpathSync(workdir), ".bots-unused"),
      browse: true,
      remoteUpdate: opts.remoteUpdate ?? true,
      appMcp: opts.appMcp ?? "http",
      ...(opts.appMcpCommands === undefined ? {} : { appMcpCommands: opts.appMcpCommands }),
      programs: {
        claude: {
          configDir: AGENT.configDir,
          maxPermissionMode: opts.maxPermissionMode ?? "acceptEdits",
          disallowedTools: [],
          allowedToolsCeiling: null,
        },
      },
    },
    token: TOKEN,
    ...(slot ? { background: slot, tasksThrottleMs: 10 } : {}),
    drivers: [
      createClaudeDriver({
        sdk: fake,
        claudeCodeVersion: "2.1.283",
        baseEnv: { PATH: "/usr/bin" },
        closeGraceMs: 30,
        ...(slot ? { hooks: slot.hooks } : {}),
      }),
    ],
    versions: { runnerVersion: "0.0.0", sdkVersion: "0.3.283", bundleSha256: null },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    onFatal: (code) => fatal.push(code),
    backoff: { minMs: 20, maxMs: 50 },
    attachmentsHttp,
    ...(opts.selfUpdate ? { selfUpdate: opts.selfUpdate } : {}),
    ...(opts.selfRestart ? { selfRestart: opts.selfRestart } : {}),
  });
  cleanups.push(() => conn.stop());
  return { conn, fatal, logs, uploads };
}

function deliver(runId: string): InboundDeliver {
  return {
    deliveryId: runId.replace(/a1(\d\d)$/, "d1$1"),
    kind: "message",
    channelId: CHANNEL_ID,
    conversationId: CHANNEL_ID,
    conversationTitle: "배포 점검",
    agentId: "coder",
    sessionKey: dodokSessionKey("coder", CHANNEL_ID),
    runId,
    message: {
      id: runId.replace(/a1(\d\d)$/, "b1$1"),
      author: { type: "user", handle: "mia", displayName: "Mia" },
      text: "@coder 테스트 돌려 줘",
      attachments: [],
      ts: "2026-09-27T01:02:03.000Z",
    },
    context: {
      recentMessages: [],
      participants: [{ type: "agent", handle: "coder", displayName: "코더", isSelf: true }],
      relayRules: "릴레이 규칙",
    },
    options: {},
  };
}

const signals = (s: ServerSide, runId: string) =>
  s.events.flatMap((e) => (e.kind === "run_signal" && e.runId === runId ? [e.signal.kind] : []));
const runEvents = (s: ServerSide, runId: string) =>
  s.events.flatMap((e) => (e.kind === "run_event" && e.runId === runId ? [e.event] : []));
const approvals = (s: ServerSide) =>
  s.events.flatMap((e): ProviderApproval[] => (e.kind === "approval" ? [e.approval] : []));

async function ready(server: ServerSide) {
  await waitFor(() => server.adapter.status().runners.connected === 1, "러너 hello");
}

describe("러너 ↔ 실제 러너 어댑터", () => {
  it("원격 업데이트 — 능력 remoteUpdate·remoteUpdateOff 가 어댑터에 닿고, runner.update 의 판·답이 그대로 오간다", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    const asked: Array<[string, boolean]> = [];
    startRunner(server, createFakeSdk(), {
      remoteUpdate: false,
      selfUpdate: async (r) => {
        asked.push([r.version, r.enabled]);
        return { ok: false, reason: "disabled", message: "꺼짐" };
      },
    });
    await ready(server);
    expect(server.adapter.hasCapability(TOKEN_ID, "remoteUpdate")).toBe(true);
    expect(server.adapter.hasCapability(TOKEN_ID, "remoteUpdateOff")).toBe(true);
    expect(await server.adapter.runnerUpdate(TOKEN_ID, "0.9.0")).toEqual({
      ok: false,
      reason: "disabled",
      message: "꺼짐",
    });
    expect(asked).toEqual([["0.9.0", false]]);
    // 서버 쪽 계약이 먼저 거른다 — 정확한 semver 가 아니면 러너에 가지 않는다
    await expect(server.adapter.runnerUpdate(TOKEN_ID, "latest")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    expect(asked).toHaveLength(1);
  });

  it("원격 다시 시작 — 능력 remoteRestart 가 어댑터에 닿고, runner.restart 의 답이 그대로 오간다", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    let asked = 0;
    startRunner(server, createFakeSdk(), {
      remoteUpdate: false,
      selfRestart: async () => {
        asked += 1;
        return { ok: false, reason: "failed", message: "설정 파일 검사에 실패했습니다" };
      },
    });
    await ready(server);
    expect(server.adapter.hasCapability(TOKEN_ID, "remoteRestart")).toBe(true);
    expect(await server.adapter.runnerRestart(TOKEN_ID)).toEqual({
      ok: false,
      reason: "failed",
      message: "설정 파일 검사에 실패했습니다",
    });
    expect(asked).toBe(1);
  });

  it("hello — 루트·프로그램·능력을 알리고, 에이전트는 알리지 않으며, 어디에도 작업 디렉터리 경로가 없다", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    startRunner(server, createFakeSdk());
    await ready(server);
    expect(await server.adapter.listAgents(null)).toEqual([]);
    expect(server.adapter.setupDetail().runners[0]!.capabilities).toEqual([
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
    ]);
    const info = server.adapter.runnerInfo(TOKEN_ID);
    expect(info).toMatchObject({ roots: [{ id: "src", label: "my-repo" }], browse: true });
    expect(
      info?.programs.map((p) => [p.program, p.version, p.capabilities.includes("serverSessionIds")]),
    ).toEqual([["claude", "2.1.283", true]]);
    expect((await server.adapter.capabilitiesFor("coder", TOKEN_ID)).serverSessionIds).toBe(true);
    expect(JSON.stringify(server.adapter.setupDetail())).not.toContain(workdir);
    expect(JSON.stringify(info)).not.toContain(workdir);
  });

  it("천장에 걸린 에이전트 — 러너가 dispatch 뒤 RUNNER_CEILING(root)으로 닫고 CLI 는 뜨지 않는다 [Review Focus 2]", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    startRunner(server, fake);
    await ready(server);
    const input = { ...deliver(RUN_1), agentId: "ghost", sessionKey: dodokSessionKey("ghost", CHANNEL_ID) };
    const sent = await server.adapter.send(input, { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
    expect(sent).toMatchObject({ admission: "dispatch" });
    await waitFor(() => signals(server, RUN_1).includes("gateway_error"), "천장 오류");
    expect(runEvents(server, RUN_1)).toEqual([
      { type: "RUN_ERROR", runId: RUN_1, code: "RUNNER_CEILING", message: "root" },
    ]);
    expect(fake.calls).toHaveLength(0);
  });

  it("상한 acceptEdits 러너에 auto·bypassPermissions 에이전트 — 어댑터가 보내지 않고 RUNNER_CEILING(permissionMode), CLI 는 뜨지 않는다 [Review Focus]", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    const runner = startRunner(server, fake);
    await ready(server);
    for (const [agentId, runId] of [
      ["auto-coder", RUN_1],
      ["yolo", RUN_2],
    ] as const) {
      const input = { ...deliver(runId), agentId, sessionKey: dodokSessionKey(agentId, CHANNEL_ID) };
      const sent = await server.adapter.send(input, {
        connectionId: TOKEN_ID,
        providerSessionId: SESSION_ID,
      });
      expect(sent).toMatchObject({ admission: "dispatch" });
      await waitFor(() => signals(server, runId).includes("gateway_error"), `${agentId} 천장 오류`);
      expect(runEvents(server, runId)).toEqual([
        { type: "RUN_ERROR", runId, code: "RUNNER_CEILING", message: "permissionMode" },
      ]);
    }
    expect(fake.calls).toHaveLength(0);
    // 러너는 run.start 를 받지 않았다 — 옛 러너라면 그 값을 몰라 VALIDATION 으로 버렸을 것이다
    expect(runner.logs.filter((l) => l.includes("run.start") || l.includes("보안 제한에 걸려"))).toEqual([]);
  });

  it("상한 bypassPermissions 러너 — auto 는 그대로, bypassPermissions 는 확인 깃발과 함께 SDK 에 간다", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    startRunner(server, fake, { maxPermissionMode: "bypassPermissions" });
    await ready(server);
    expect(server.adapter.runnerInfo(TOKEN_ID)?.programs[0]?.ceiling.maxPermissionMode).toBe(
      "bypassPermissions",
    );
    for (const [agentId, runId] of [
      ["auto-coder", RUN_1],
      ["yolo", RUN_2],
    ] as const) {
      fake.script(...script.textTurn(`msg_${agentId}`, ["끝"]));
      const input = { ...deliver(runId), agentId, sessionKey: dodokSessionKey(agentId, CHANNEL_ID) };
      await server.adapter.send(input, { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
      await waitFor(() => signals(server, runId).includes("gateway_final"), `${agentId} 최종 답`);
    }
    expect(
      fake.calls.map((c) => [c.options.permissionMode, c.options.allowDangerouslySkipPermissions]),
    ).toEqual([
      ["auto", undefined],
      ["bypassPermissions", true],
    ]);
  });

  it("fs.list·project.check — 어댑터가 묻고 러너가 루트 안에서 답한다", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    mkdirSync(join(workdir, "repo", ".git"), { recursive: true });
    mkdirSync(join(workdir, ".hidden"));
    startRunner(server, createFakeSdk());
    await ready(server);
    expect(await server.adapter.fsList(TOKEN_ID, { rootId: "src", relPath: "" })).toEqual({
      ok: true,
      entries: [{ name: "repo", isGitRepo: true }],
      truncated: false,
    });
    expect(await server.adapter.projectCheck(TOKEN_ID, { rootId: "src", relPath: "repo" })).toEqual({
      ok: true,
      isGitRepo: true,
      isGitTop: false,
    });
    expect(await server.adapter.projectCheck(TOKEN_ID, { rootId: "gone", relPath: "" })).toEqual({
      ok: false,
      reason: "root_missing",
    });
  });

  it("run.start → 글·도구·승인 왕복·post(파일) → 최종 답 — post 는 열린 런에 묶여 통과한다", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    const runner = startRunner(server, fake);
    await ready(server);
    fake.script(
      script.init(),
      script.messageStart("msg_1"),
      script.blockStart(0, { type: "text", text: "" }),
      script.textDelta(0, "확인합니다 "),
      script.blockStop(0),
      script.blockStart(1, { type: "tool_use", id: "toolu_01", name: "Bash" }),
      script.jsonDelta(1, '{"command":"npm test"}'),
      script.blockStop(1),
      script.messageStop(),
      {
        askPermission: {
          toolName: "Bash",
          input: { command: "npm test" },
          toolUseID: "toolu_01",
          suggestions: [SUGGESTION],
        },
      },
      script.toolResult("toolu_01", "ok"),
      { callTool: { name: "post", input: { text: "보고서입니다", files: ["report.md"] } } },
      ...script.textTurn("msg_2", ["끝났습니다"]),
    );

    const sent = await server.adapter.send(deliver(RUN_1), {
      connectionId: TOKEN_ID,
      providerSessionId: SESSION_ID,
    });
    expect(sent).toEqual({
      admission: "dispatch",
      providerRunId: RUN_1,
      connectionId: TOKEN_ID,
      // 이름은 hello 의 모델 목록에서 온다
      execution: {
        program: "claude",
        model: "sonnet",
        modelLabel: "Sonnet 5.5",
        effort: null,
        permissionMode: "default",
      },
    });

    // 승인 카드가 서버에 뜬다 — 요약(description)은 명령, 전체 보기(detail)는 입력 JSON, 항상 허용 가능
    await waitFor(() => approvals(server).some((a) => a.status === "pending"), "승인 요청");
    const pending = approvals(server)[0]!;
    expect(pending).toMatchObject({
      providerApprovalId: `runner:${TOKEN_ID}:toolu_01`,
      kind: "tool",
      sessionKey: dodokSessionKey("coder", CHANNEL_ID),
      toolCallId: "toolu_01",
      toolName: "Bash",
      description: "npm test",
      detail: '{"command":"npm test"}',
      allowedDecisions: ["allow-once", "allow-always", "deny"],
    });
    const resolved = await server.adapter.resolveApproval(
      pending.providerApprovalId,
      "tool",
      "allow-always",
      TOKEN_ID,
    );
    expect(resolved).toMatchObject({ status: "allowed", decision: "allow-always" });

    await waitFor(() => signals(server, RUN_1).includes("gateway_final"), "최종 답");
    expect(fake.calls[0]!.permissions).toEqual([
      {
        behavior: "allow",
        updatedInput: { command: "npm test" },
        updatedPermissions: [{ ...SUGGESTION, destination: "session" }],
      },
    ]);

    // post — 파일을 올리고, 런의 채널·에이전트·세션 그대로 어댑터를 통과해 메시지가 된다
    expect(runner.uploads).toEqual(["report.md"]);
    const [post, final] = server.outbound;
    expect(post!.message).toMatchObject({
      conversationId: CHANNEL_ID,
      agentId: "coder",
      sessionKey: dodokSessionKey("coder", CHANNEL_ID),
      runId: RUN_1,
      text: "보고서입니다",
      attachmentIds: [UPLOADED],
    });
    expect(post!.message.outboundId).toMatch(/^runner-post:/);
    expect(fake.calls[0]!.toolResults).toEqual([
      { content: [{ type: "text", text: `보냈습니다(메시지 ${post!.messageId})` }] },
    ]);
    expect(server.events).toContainEqual({
      kind: "canonical",
      connectionId: TOKEN_ID,
      message: post!.message,
    });
    expect(final!.message).toMatchObject({
      outboundId: `runner-final:${RUN_1}`,
      text: "끝났습니다",
      runId: RUN_1,
    });
    expect(server.outbound).toHaveLength(2);

    expect(signals(server, RUN_1)).toEqual([
      "gateway_started",
      "text_delta",
      "tool_start",
      "tool_end",
      "text_delta",
      "gateway_final",
    ]);
    const types = runEvents(server, RUN_1).map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining(["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT"]),
    );
    expect(runEvents(server, RUN_1).at(-1)).toMatchObject({ type: "CUSTOM", name: "dodok.usage" });
    expect(types).not.toContain("RUN_ERROR");
  });

  it("중지 — 떠 있던 승인은 철회로, 중지된 런의 post 는 보내지 않고, final aborted 는 메시지 없는 중지로(판정 R1)", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    startRunner(server, fake);
    await ready(server);
    fake.script(
      script.init(),
      script.messageStart("msg_1"),
      script.blockStart(0, { type: "text", text: "" }),
      script.textDelta(0, "빌드합니다 "),
      script.blockStop(0),
      { askPermission: { toolName: "Bash", input: { command: "make" }, toolUseID: "toolu_02" } },
      // interrupt 뒤에도 CLI 가 도구를 부르는 경우 — 러너가 런 signal 을 보고 보내지 않는다
      { callTool: { name: "post", input: { text: "늦은 글" } } },
      { waitInterrupt: [script.errorResult("error_during_execution", ["interrupted"])] },
    );
    await server.adapter.send(deliver(RUN_2), { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
    await waitFor(() => approvals(server).some((a) => a.status === "pending"), "승인 요청");

    await server.adapter.abort(RUN_2, dodokSessionKey("coder", CHANNEL_ID), null);
    await waitFor(() => signals(server, RUN_2).includes("gateway_aborted"), "중지 신호");

    expect(fake.calls[0]!.interrupts).toBeGreaterThanOrEqual(1);
    expect(approvals(server).map((a) => a.status)).toEqual(["pending", "cancelled"]);
    expect(fake.calls[0]!.permissions).toEqual([{ behavior: "deny", message: "승인 요청이 철회됐습니다" }]);
    expect(fake.calls[0]!.toolResults).toEqual([
      { isError: true, content: [{ type: "text", text: POST_STOPPED_MESSAGE }] },
    ]);
    // 메시지 없는 중지 — 중간 답도 늦은 글도 채널에 가지 않는다
    expect(server.outbound).toEqual([]);
    expect(runEvents(server, RUN_2).filter((e) => e.type === "RUN_ABORTED")).toEqual([
      { type: "RUN_ABORTED", runId: RUN_2, by: "user" },
    ]);
    expect(signals(server, RUN_2).filter((s) => s === "gateway_final" || s === "gateway_error")).toEqual([]);
  });

  it("서버가 런을 닫은 뒤 run.abort 가 닿기 전에 나간 post 는 어댑터가 FORBIDDEN — 도구 결과로 돌아온다", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    let releaseUpload!: () => void;
    const runner = startRunner(server, fake, { uploadGate: new Promise((r) => (releaseUpload = r)) });
    await ready(server);
    fake.script(
      script.init(),
      script.messageStart("msg_1"),
      { callTool: { name: "post", input: { text: "보고서", files: ["report.md"] } } },
      { waitInterrupt: [script.errorResult("error_during_execution", ["interrupted"])] },
    );
    await server.adapter.send(deliver(RUN_2), { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
    await waitFor(() => runner.uploads.length === 1, "올리기 시작");

    // 서버는 곧바로 런을 닫는다 — 같은 틱에 올리기를 풀면 러너는 run.abort 를 받기 전에 post 를 보낸다
    void server.adapter.abort(RUN_2, dodokSessionKey("coder", CHANNEL_ID), null);
    releaseUpload();
    await waitFor(() => fake.calls[0]!.toolResults.length === 1, "post 결과");
    await waitFor(() => signals(server, RUN_2).includes("gateway_aborted"), "중지 신호");

    expect(fake.calls[0]!.toolResults[0]).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "보내지 못했습니다(FORBIDDEN): post must belong to an open run of this runner",
        },
      ],
    });
    expect(server.outbound).toEqual([]);
  });

  it("승인 기한이 지나면 어댑터가 만료로 닫고, 러너는 「승인 시간이 지났습니다」로 거절해 런을 끝까지 간다(Review Focus 4)", async () => {
    const server = await startServer(0, { approvalTtlMs: 40 });
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    startRunner(server, fake);
    await ready(server);
    fake.script(
      script.init(),
      { askPermission: { toolName: "Bash", input: { command: "rm -rf build" }, toolUseID: "toolu_03" } },
      ...script.textTurn("msg_1", ["거절돼서 멈춥니다"]),
    );
    await server.adapter.send(deliver(RUN_1), { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
    await waitFor(() => signals(server, RUN_1).includes("gateway_final"), "최종 답");

    expect(approvals(server).map((a) => a.status)).toEqual(["pending", "expired"]);
    expect(fake.calls[0]!.permissions).toEqual([{ behavior: "deny", message: "승인 시간이 지났습니다" }]);
    expect(server.outbound.map((o) => o.message.text)).toEqual(["거절돼서 멈춥니다"]);
  });

  it("서버가 재시작하면(전송 끊김) 러너는 도는 런을 멈추고 같은 주소로 다시 붙는다", async () => {
    const first = await startServer();
    cleanups.push(() => first.close());
    const fake = createFakeSdk();
    const runner = startRunner(first, fake);
    await ready(first);
    fake.script(script.messageStart("msg_1"), { hang: true });
    await first.adapter.send(deliver(RUN_1), { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
    await waitFor(() => fake.calls.length === 1, "런 시작");

    await first.close();
    await waitFor(() => !runner.conn.connected, "러너 끊김");
    await waitFor(() => fake.calls[0]!.finished, "끊기면 런을 멈춘다");
    expect(fake.calls[0]!.interrupts).toBe(1);

    const second = await startServer(first.port);
    cleanups.push(() => second.close());
    await ready(second);
    expect(runner.conn.connected).toBe(true);
    expect(runner.fatal).toEqual([]);
    // 끊긴 연결에서 시작한 런의 final 은 새 연결로 새지 않는다(서버는 그 런을 이미 닫았다)
    await new Promise((r) => setTimeout(r, 60));
    expect(second.events.filter((e) => e.kind === "run_event" || e.kind === "run_signal")).toEqual([]);
  });

  it("같은 토큰으로 두 번째 러너가 붙으면 앞 러너는 교체되어 종료 코드 2 로 끝난다 — 뒤가 이어 받는다", async () => {
    const server = await startServer();
    cleanups.push(() => server.close());
    const a = startRunner(server, createFakeSdk());
    await ready(server);
    const fakeB = createFakeSdk();
    const b = startRunner(server, fakeB);
    await waitFor(() => a.fatal.length === 1, "앞 러너 종료");
    expect(a.fatal).toEqual([2]);
    expect(a.logs.join("\n")).toMatch(/같은 토큰으로 다른 러너가 연결되었거나/);
    await waitFor(() => b.conn.connected && server.adapter.status().runners.connected === 1, "뒤 러너");
    // 뒤 러너가 그 에이전트를 받는다 — 런이 뒤 러너로 간다
    fakeB.script(...script.textTurn("msg_1", ["뒤 러너"]));
    await server.adapter.send(deliver(RUN_1), { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
    await waitFor(() => signals(server, RUN_1).includes("gateway_final"), "뒤 러너의 최종 답");
    expect(server.outbound.map((o) => o.message.text)).toEqual(["뒤 러너"]);
    // 앞 러너는 다시 붙지 않는다
    await new Promise((r) => setTimeout(r, 80));
    expect(a.conn.connected).toBe(false);
    expect(server.adapter.status().runners.connected).toBe(1);
  });

  it("a server that cannot take follow-ups gets no held process", async () => {
    // onFollowup 이 없는 서버 — 어댑터가 hello 에 backgroundTasks 를 싣지 않아 러너는 첫 result 에서 닫는다
    const tasks: Array<RunnerTasksUpdate | { disconnected: true }> = [];
    const server = await startServer(0, { tasks });
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    startRunner(server, fake, { background: true });
    await ready(server);
    fake.script(
      script.init(),
      script.tasksChanged([{ task_id: "b1", task_type: "local_bash", description: "pnpm dev" }]),
      script.taskStarted("b1", { description: "pnpm dev" }),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { waitInput: true },
    );
    await server.adapter.send(deliver(RUN_1), { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
    await waitFor(() => signals(server, RUN_1).includes("gateway_final"), "최종 답");
    await waitFor(() => fake.calls[0]!.finished, "CLI 종료");
    expect(fake.calls[0]!.inputClosed).toBe(true);
  });

  it("held process follow-up flows through the real adapter", async () => {
    const FOLLOW = "0192f000-0000-7000-8000-00000000f101";
    const tasks: Array<RunnerTasksUpdate | { disconnected: true }> = [];
    const requests: RunnerFollowupRequest[] = [];
    const server = await startServer(0, {
      tasks,
      followup: async (req) => {
        requests.push(req);
        return {
          ok: true,
          runId: FOLLOW,
          deliver: { ...deliver(FOLLOW), kind: "background", threadId: deliver(RUN_1).message!.id },
        };
      },
    });
    cleanups.push(() => server.close());
    const fake = createFakeSdk();
    startRunner(server, fake, { background: true });
    await ready(server);
    fake.script(
      script.init(),
      script.tasksChanged([{ task_id: "b1", task_type: "local_bash", description: "sleep 3" }]),
      script.taskStarted("b1", { description: "sleep 3" }),
      ...script.textTurn("msg_1", ["띄웠어요 — 끝나면 알려 드릴게요"]),
      { sleep: 20 },
      script.taskUpdated("b1", { status: "completed" }),
      script.taskNotification("b1", "completed"),
      script.tasksChanged([]),
      script.init(),
      ...script.textTurn("msg_f", ["끝났습니다"]),
      { waitInput: true },
    );
    await server.adapter.send(deliver(RUN_1), { connectionId: TOKEN_ID, providerSessionId: SESSION_ID });
    await waitFor(() => server.outbound.some((o) => o.message.runId === FOLLOW), "추가 응답 최종 답");
    expect(requests).toEqual([
      { sessionKey: dodokSessionKey("coder", CHANNEL_ID), originRunId: RUN_1, taskIds: ["b1"] },
    ]);
    expect(server.outbound.map((o) => [o.message.runId, o.message.text])).toEqual([
      [RUN_1, "띄웠어요 — 끝나면 알려 드릴게요"],
      [FOLLOW, "끝났습니다"],
    ]);
    expect(runEvents(server, FOLLOW).some((e) => e.type === "TEXT_MESSAGE_CONTENT")).toBe(true);
    expect(signals(server, FOLLOW)).toContain("gateway_final");
    // 작업 줄은 생겼다 사라졌다
    await waitFor(() => tasks.length >= 2, "작업 목록");
    expect(tasks[0]).toMatchObject({ tasks: [{ taskId: "b1", originRunId: RUN_1, kind: "shell" }] });
    expect(tasks.at(-1)).toMatchObject({ tasks: [] });
    // 작업이 비어 CLI 를 닫았다 — 프로세스는 하나
    await waitFor(() => fake.calls[0]!.finished, "CLI 종료");
    expect(fake.calls).toHaveLength(1);
  });
});

/**
 * 서버의 러너 설정 흉내 — apps/server runnerSettingsHooks 와 같은 규칙(없으면 hello 로 만들고, 사람이 안 고친 첫 값은 보고의 천장
 * 보기로 다듬고, 고친 설정은 새 천장 루트만 더한다 — 어느 쪽이든 처음 보는 천장 루트 id 만). 첫 값·다듬기는 서버가 쓰는 어댑터
 * 함수 그대로다
 */
function settingsStore() {
  const state = {
    stored: undefined as (RunnerSettingsApply & { pristine: boolean }) | undefined,
    reports: [] as RunnerSettingsReport[],
    seenCeilingRootIds: [] as string[],
  };
  const hooks = (
    adapter: () => RunnerAdapter,
  ): Pick<RunnerAdapterOptions, "settingsFor" | "onSettingsReport"> => ({
    settingsFor: (_tokenId, hello) => {
      if (!state.stored) {
        // 서버 seedRunnerSettings 와 같은 갈래 — 천장 없는 러너는 안전한 기본값
        const first = firstRunnerSettings(hello);
        state.stored = { version: 1, settings: first.settings, pristine: true };
        state.seenCeilingRootIds = first.ceiling?.roots?.map((r) => r.id) ?? [];
      }
      return { version: state.stored.version, settings: state.stored.settings };
    },
    onSettingsReport: (tokenId, report) => {
      state.reports.push(report);
      const current = state.stored;
      if (!current || report.ceiling === null) return;
      const seen = new Set(state.seenCeilingRootIds);
      const fresh = (report.ceiling.roots ?? []).filter((r) => !seen.has(r.id));
      state.seenCeilingRootIds.push(...fresh.map((r) => r.id));
      const next = current.pristine
        ? settingsWithCeiling(current.settings, { ...report.ceiling, roots: fresh })
        : withCeilingRoots(current.settings, fresh);
      if (JSON.stringify(next) === JSON.stringify(current.settings)) return;
      state.stored = { ...current, version: current.version + 1, settings: next };
      void adapter().pushSettings(tokenId, { version: state.stored.version, settings: next });
    },
  });
  return { state, hooks };
}

describe("앱의 러너 설정 ↔ 실제 러너 어댑터(러너 설정 앱 스펙)", () => {
  /** 사용자 맥 모양의 옛 설정 파일 — 최상위 roots·programs, 동시 실행·둘러보기·앱 MCP·금지 도구까지 적었다 */
  function legacyConfig() {
    const root = realpathSync(workdir);
    const configPath = join(root, "config.json");
    writeFileSync(join(root, "token"), TOKEN, { mode: 0o600 });
    return (serverUrl: string) => {
      writeFileSync(
        configPath,
        JSON.stringify({
          serverUrl,
          tokenFile: join(root, "token"),
          roots: [{ id: "src", path: root, label: "my-repo" }],
          maxConcurrentRuns: 2,
          browse: false,
          appMcp: "all",
          programs: {
            claude: {
              maxPermissionMode: "auto",
              disallowedTools: ["WebFetch"],
              allowOutsideWorkdir: true,
            },
          },
        }),
      );
      return { configPath, loaded: loadRunnerConfig(configPath, { HOME: root }) };
    };
  }

  function startLoaded(
    server: ServerSide,
    loaded: ReturnType<typeof loadRunnerConfig>,
    cachePath: string,
    sdk: FakeSdk = createFakeSdk(),
  ) {
    const logs: string[] = [];
    const conn = startRunnerConnection({
      config: loaded.config,
      ceiling: loaded.ceiling,
      machinePrograms: loaded.machinePrograms,
      settingsCachePath: cachePath,
      home: realpathSync(workdir),
      token: loaded.token,
      drivers: [
        createClaudeDriver({
          sdk,
          claudeCodeVersion: "2.1.283",
          baseEnv: { PATH: "/usr/bin" },
          closeGraceMs: 30,
        }),
      ],
      versions: { runnerVersion: "0.0.0", sdkVersion: "0.3.283", bundleSha256: null },
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
      onFatal: () => {},
      backoff: { minMs: 20, maxMs: 50 },
    });
    cleanups.push(() => conn.stop());
    return conn;
  }

  it("legacy config first connect: effective equals previous ceiling", async () => {
    const store = settingsStore();
    const server = await startServer(0, { settings: store.hooks });
    cleanups.push(() => server.close());
    const { configPath, loaded } = legacyConfig()(server.url);
    expect(loaded.legacy).toBe(true);
    startLoaded(server, loaded, settingsCachePathFor(configPath));
    await ready(server);
    // seed(v1) → 같은 버전의 보고 → 천장 보기로 다듬은 v2 → v2 의 보고는 바뀐 것이 없어 멈춘다
    await waitFor(() => store.state.reports.some((r) => r.version === 2), "v2 보고");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.state.stored?.version).toBe(2);
    const last = server.adapter.settingsReport(TOKEN_ID)!;
    expect(last).toMatchObject({
      version: 2,
      hasCeiling: true,
      clipped: [],
      roots: [{ id: "src", status: "ok" }],
    });
    // 깎인 칸이 없다 = 실효값이 앱 설정 그대로이고, 그 앱 설정이 옛 파일의 천장과 같다(아무것도 풀리지도 조이지도 않았다)
    const settings = store.state.stored!.settings;
    const expected: RunnerSettings = {
      roots: [
        { id: "src", label: "my-repo", source: { kind: "ceiling", ceilingRootId: "src", relPath: "" } },
      ],
      maxConcurrentRuns: 2,
      browse: false,
      appMcp: "all",
      appMcpCommands: null,
      programs: {
        claude: {
          enabled: true,
          maxPermissionMode: "auto",
          disallowedTools: ["WebFetch"],
          allowedToolsCeiling: null,
          allowOutsideWorkdir: true,
        },
      },
    };
    expect(settings).toEqual(expected);
    // 러너가 캐시에 둔 것도 v2
    expect(readSettingsCache(settingsCachePathFor(configPath), server.url)?.version).toBe(2);
  });

  it("save while offline then reconnect gets latest version", async () => {
    const store = settingsStore();
    const server = await startServer(0, { settings: store.hooks });
    cleanups.push(() => server.close());
    const { configPath, loaded } = legacyConfig()(server.url);
    const cachePath = settingsCachePathFor(configPath);
    const first = startLoaded(server, loaded, cachePath);
    await waitFor(() => store.state.reports.some((r) => r.version === 2), "v2 보고");
    await first.stop();
    await waitFor(() => server.adapter.status().runners.connected === 0, "러너 끊김");

    // 꺼진 사이 사람이 저장했다 — 동시 실행 1
    const current = store.state.stored!;
    store.state.stored = {
      version: current.version + 1,
      settings: { ...current.settings, maxConcurrentRuns: 1 },
      pristine: false,
    };
    // 다시 띄운 러너는 캐시(v2)로 시작해 hello 결과로 최신(v3)을 받는다
    expect(readSettingsCache(cachePath, server.url)?.version).toBe(2);
    startLoaded(server, loaded, cachePath);
    await waitFor(() => server.adapter.settingsReport(TOKEN_ID)?.version === 3, "v3 보고");
    expect(server.adapter.settingsReport(TOKEN_ID)).toMatchObject({ version: 3, clipped: [] });
    expect(readSettingsCache(cachePath, server.url)).toMatchObject({
      version: 3,
      settings: { maxConcurrentRuns: 1 },
    });
  });

  /** 붙어 있는 채 Claude Code 의 상한만 바꿔 저장한다. 러너의 보고까지 받고 돌아온다 */
  const saveClaude = async (
    server: ServerSide,
    store: ReturnType<typeof settingsStore>,
    patch: Partial<NonNullable<RunnerSettings["programs"]["claude"]>>,
  ) => {
    const { version, settings } = store.state.stored!;
    const claude = { ...settings.programs.claude!, ...patch };
    const next = { ...settings, programs: { ...settings.programs, claude } };
    store.state.stored = { version: version + 1, settings: next, pristine: false };
    const report = await server.adapter.pushSettings(TOKEN_ID, { version: version + 1, settings: next });
    expect(report?.version).toBe(version + 1);
  };
  /** 상한이 닫힌 채 붙은 러너 — hello 가 닫힌 값을 알린다 */
  const closedRunner = async (fake: FakeSdk) => {
    const store = settingsStore();
    const server = await startServer(0, { settings: store.hooks });
    cleanups.push(() => server.close());
    const { configPath, loaded } = legacyConfig()(server.url);
    const first = startLoaded(server, loaded, settingsCachePathFor(configPath));
    await waitFor(() => store.state.reports.some((r) => r.version === 2), "v2 보고");
    await saveClaude(server, store, { maxPermissionMode: "acceptEdits", allowOutsideWorkdir: false });
    await first.stop();
    await waitFor(() => server.adapter.status().runners.connected === 0, "러너 끊김");
    startLoaded(server, loaded, settingsCachePathFor(configPath), fake);
    await waitFor(() => server.adapter.settingsReport(TOKEN_ID)?.version === 3, "v3 보고");
    // 천장이 있는 러너도 hello 의 프로그램 상한은 지금 실효값이다
    expect(liveCeiling(server)).toMatchObject({
      maxPermissionMode: "acceptEdits",
      allowOutsideWorkdir: false,
    });
    return { server, store };
  };
  const liveCeiling = (server: ServerSide) => server.adapter.runnerInfo(TOKEN_ID)!.programs[0]!.ceiling;
  const send = (server: ServerSide, runId: string, agentId: string) =>
    server.adapter.send(
      { ...deliver(runId), agentId },
      { connectionId: TOKEN_ID, providerSessionId: SESSION_ID },
    );

  it.each([
    ["outsider", { allowOutsideWorkdir: true }, "outsideWorkdir"],
    ["auto-coder", { maxPermissionMode: "auto" }, "permissionMode"],
  ] as const)(
    "켜 둔 프로그램의 상한을 넓히면 다시 붙지 않아도 다음 실행부터 지나가고, 좁히면 막힌다 — %s",
    async (agentId, wider, item) => {
      const fake = createFakeSdk();
      const { server, store } = await closedRunner(fake);
      const errors = (runId: string) => runEvents(server, runId).filter((e) => e.type === "RUN_ERROR");
      await send(server, RUN_1, agentId);
      await waitFor(() => errors(RUN_1).length === 1, "거절");
      expect(errors(RUN_1)).toMatchObject([{ code: "RUNNER_CEILING", message: item }]);

      await saveClaude(server, store, wider);
      fake.script(script.init(), ...script.textTurn("msg_1", ["됐습니다"]));
      await send(server, RUN_2, agentId);
      await waitFor(() => server.outbound.length === 1 || errors(RUN_2).length > 0, "답");
      expect(errors(RUN_2)).toEqual([]);
      // 화면과 전환 검사가 읽는 자리도 새 값이다
      await waitFor(
        () => JSON.stringify(liveCeiling(server)).includes(JSON.stringify(wider).slice(1, -1)),
        "알림",
      );

      await saveClaude(server, store, { maxPermissionMode: "acceptEdits", allowOutsideWorkdir: false });
      await waitFor(() => liveCeiling(server).allowOutsideWorkdir === false, "좁힌 알림");
      expect(liveCeiling(server).maxPermissionMode).toBe("acceptEdits");
      await send(server, RUN_3, agentId);
      await waitFor(() => errors(RUN_3).length === 1, "다시 거절");
      expect(errors(RUN_3)).toMatchObject([{ code: "RUNNER_CEILING", message: item }]);
      expect(fake.calls).toHaveLength(1);
    },
  );
});
