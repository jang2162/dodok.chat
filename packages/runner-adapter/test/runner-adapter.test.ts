import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AdapterEvent,
  AdapterError,
  artifactUrl,
  BridgeAuthGuard,
  type ControlResult,
  dodokSessionKey,
  formatReactionFacts,
  formatSubsessionLine,
  formatThreadUpdates,
  type InboundDeliver,
  OutboundMessage,
  type ProviderApproval,
  RUNNER_COMMANDS_LIST_TIMEOUT_MS,
  type RunEventBody,
  type RunnerControlCall,
  type RunnerFollowupRequest,
  type RunnerFollowupResult,
  type RunnerPermissionMode,
  type RunnerSubagentEvents,
  type RunnerTasksUpdate,
  DEFAULT_RUNNER_SETTINGS,
  type RunnerPathCheck,
  type RunnerPathCheckResult,
  type RunnerSettingsApply,
  type RunnerHello,
  RUNNER_PROTOCOL,
  type RunnerProgramStatus,
  type RunnerSettingsReport,
} from "@dodok/shared";
import { Server } from "socket.io";
import { io as connect } from "socket.io-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRunnerAdapter,
  RUNNER_APPROVAL_TTL_MS,
  RUNNER_GIT_ACK_TIMEOUT_MS,
  type RunnerAdapter,
  type RunnerAdapterOptions,
  type RunnerAgentDefinition,
  firstRunnerSettings,
} from "../src";
import { FRAME_BUCKET, RUN_FREE_APPROVALS } from "../src/runner-adapter";
import { connectRunner, type FakeRunner } from "./helpers/fake-runner-client";

const TOKEN_A = "drn_token-a";
const TOKEN_B = "drn_token-b";
/** 러너 A 의 연결 id(= 토큰 id) — 이벤트·send 결과에 실린다. 승인·설정 동기화가 받는 연결 자리에도 쓴다(러너 어댑터는 보지 않는다) */
const RUNNER_A_CONNECTION = "7a0e2d3c-2d1f-4f5e-9a6b-000000000001";
const TOKENS: Record<string, { tokenId: string; label: string }> = {
  [TOKEN_A]: { tokenId: RUNNER_A_CONNECTION, label: "laptop" },
  [TOKEN_B]: { tokenId: "7a0e2d3c-2d1f-4f5e-9a6b-000000000002", label: "desktop" },
};
const RUNNER_B_CONNECTION = "7a0e2d3c-2d1f-4f5e-9a6b-000000000002";
const CH = "01a09fc9-d204-7551-89d6-38544d07a102";
const CH2 = "01a09fc9-d204-7551-89d6-38544d07a103";
const SESSION_ID = "5f0c8a52-3f7e-4c1b-8d2a-1b2c3d4e5f60";

type LogLine = { level: string; obj: object; msg?: string };

type Harness = {
  adapter: RunnerAdapter;
  url: string;
  events: AdapterEvent[];
  outbound: OutboundMessage[];
  /** onOutbound 이 받은 연결 id — outbound 와 같은 순서 */
  outboundConnections: string[];
  logs: LogLine[];
  blocked: string[];
  runners: FakeRunner[];
  setNow(ms: number): void;
  setChannelName(channelId: string, name: string): void;
  failOutbound(on: boolean | Error): void;
  /** frameLimit.onLimited 가 받은 것 — [주소, 프레임, 버린 수] */
  limited: Array<[string, string, number]>;
  /**
   * 에이전트 id → 그 에이전트가 묶인 러너 토큰 id. 없는 id 는 어느 토큰에서나 정의가 있다(기본 definition). 값이 null 이면 정의가
   * 없다(프로젝트 없음)
   */
  owners: Map<string, string | null>;
  /** agentDefinition 이 돌려줄 정의를 바꾼다 */
  defineAgent(
    agentId: string,
    over: Partial<RunnerAgentDefinition["agent"]> & {
      instructions?: string | null;
      name?: string;
      botDefinition?: RunnerAgentDefinition["botDefinition"];
    },
  ): void;
  /** agentDefinition 이 받은 것 — [에이전트 id, 토큰 id] */
  definitionCalls: Array<[string, string]>;
  /** agentDefinition 이 받은 프로그램 */
  definitionPrograms: (string | undefined)[];
  /** agentDefinition 이 받은 대화 id — definitionCalls 와 같은 순서 */
  definitionConversations: Array<string | undefined>;
  /** onControlCall 이 받은 것 — [연결 id, 호출] */
  controlCalls: Array<[string, RunnerControlCall]>;
  /** onControlCall 이 받은 peer — controlCalls 와 같은 순서 */
  controlPeers: Array<{ outOfScope: boolean }>;
  /** onTasks 가 받은 것 — [연결 id, 갱신] */
  tasks: Array<[string, RunnerTasksUpdate | { disconnected: true }]>;
  /** onSubagentEvents 가 받은 것 — [연결 id, 프레임] */
  subagents: Array<[string, RunnerSubagentEvents]>;
  runner(token: string): Promise<FakeRunner>;
};

/** 에이전트 정의 기본값 — 프로젝트는 src/<id>, 프로그램 claude */
function definition(agentId: string): RunnerAgentDefinition {
  return {
    name: agentId.charAt(0).toUpperCase() + agentId.slice(1),
    instructions: null,
    agent: {
      program: "claude",
      project: { rootId: "src", relPath: agentId },
      model: "sonnet",
      permissionMode: "default",
      allowedTools: null,
      disallowedTools: [],
    },
  };
}

/** 보낸 값 — 이 러너의 hello 는 모델 목록이 없어 이름을 모른다 */
const EXECUTION = {
  program: "claude",
  model: "sonnet",
  modelLabel: null,
  effort: null,
  permissionMode: "default",
};

let current: { http: HttpServer; io: Server; adapter: RunnerAdapter; runners: FakeRunner[] } | undefined;

/** 소켓마다 새 버킷 — 각 버킷은 처음 n 번만 통과한다(시간으로 차지 않는다) */
type FrameAllowance = { events: number; control: number };

async function setup(
  opts: {
    fakeTimers?: boolean;
    frames?: FrameAllowance;
    owners?: Record<string, string | null>;
    /** 서버의 제어 도구 처리 — 기본은 받은 호출을 그대로 data 로 돌려준다. null 이면 옵션을 주지 않는다 */
    control?: RunnerAdapterOptions["onControlCall"] | null;
    /** 서버의 추가 응답 런 만들기(백그라운드 작업 스펙 5.5) — 없으면 옵션을 주지 않는다 */
    followup?: RunnerAdapterOptions["onFollowup"];
    /** 참이면 onTasks 옵션을 주지 않는다 */
    noTasks?: boolean;
    /** 참이면 onSubagentEvents 옵션을 준다(서브에이전트 보기 스펙) */
    subagents?: boolean;
    /** 앱의 러너 설정(러너 설정 앱 스펙) — 없으면 옵션을 주지 않는다 */
    settingsFor?: RunnerAdapterOptions["settingsFor"];
    onSettingsReport?: RunnerAdapterOptions["onSettingsReport"];
    verifyToken?: RunnerAdapterOptions["verifyToken"];
    /** 카드 고치기 — 없으면 옵션을 주지 않는다 */
    onSurface?: RunnerAdapterOptions["onSurface"];
    /** 서버가 에이전트 정의를 읽는 동안 붙든다 */
    reading?: () => Promise<void> | undefined;
  } = {},
): Promise<Harness> {
  // 가짜 시계로 10분을 건너뛰어도 Socket.IO 하트비트가 끊지 않게 핑 간격을 늘린다
  if (opts.fakeTimers) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const http = createServer();
  const io = new Server(http, { transports: ["websocket"], pingInterval: 3_600_000, pingTimeout: 3_600_000 });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const events: AdapterEvent[] = [];
  const outbound: OutboundMessage[] = [];
  const outboundConnections: string[] = [];
  const logs: LogLine[] = [];
  const blocked: string[] = [];
  const runners: FakeRunner[] = [];
  let nowMs = Date.parse("2026-09-27T00:00:00.000Z");
  let outboundFails: boolean | Error = false;
  const channelNames = new Map([[CH, "general"]]);
  const limited: Array<[string, string, number]> = [];
  const owners = new Map<string, string | null>(Object.entries(opts.owners ?? {}));
  const definitions = new Map<string, RunnerAgentDefinition>();
  const definitionCalls: Array<[string, string]> = [];
  const definitionPrograms: (string | undefined)[] = [];
  const definitionConversations: Array<string | undefined> = [];
  const controlCalls: Array<[string, RunnerControlCall]> = [];
  const controlPeers: Array<{ outOfScope: boolean }> = [];
  const tasks: Harness["tasks"] = [];
  const subagents: Harness["subagents"] = [];
  const control =
    opts.control === null
      ? undefined
      : (opts.control ??
        (async (_id: string, call: RunnerControlCall): Promise<ControlResult> => ({ ok: true, data: call })));
  const frames = opts.frames ?? { events: Number.POSITIVE_INFINITY, control: Number.POSITIVE_INFINITY };
  const allowance = (n: number) => {
    let left = n;
    return { take: () => left-- > 0 };
  };
  const log = (level: string) => (obj: object, msg?: string) => logs.push({ level, obj, msg });
  const adapter = createRunnerAdapter({
    io,
    verifyToken:
      opts.verifyToken ??
      ((presented) => (typeof presented === "string" ? (TOKENS[presented] ?? null) : null)),
    clientAddress: (socket) => socket.handshake.address,
    authGuard: new BridgeAuthGuard({ maxFailures: 3 }),
    onBlocked: (address) => blocked.push(address),
    now: () => nowMs,
    serverVersion: "test-server",
    logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
    channelName: (channelId) => channelNames.get(channelId),
    onOutbound: async (m, connectionId) => {
      if (outboundFails) throw outboundFails === true ? new Error("db is locked") : outboundFails;
      outbound.push(m);
      outboundConnections.push(connectionId);
      return { messageId: randomUUID(), ...(m.surface ? { surfaceId: "srf_1" } : {}) };
    },
    ...(opts.onSurface ? { onSurface: opts.onSurface } : {}),
    tokenCount: () => 2,
    ...(control === undefined
      ? {}
      : {
          onControlCall: (connectionId: string, call: RunnerControlCall, peer: { outOfScope: boolean }) => {
            controlCalls.push([connectionId, call]);
            controlPeers.push(peer);
            return control(connectionId, call, peer);
          },
        }),
    ...(opts.noTasks
      ? {}
      : {
          onTasks: (connectionId: string, update: RunnerTasksUpdate | { disconnected: true }) =>
            void tasks.push([connectionId, update]),
        }),
    ...(opts.followup ? { onFollowup: opts.followup } : {}),
    ...(opts.subagents
      ? {
          onSubagentEvents: (connectionId: string, p: RunnerSubagentEvents) =>
            void subagents.push([connectionId, p]),
        }
      : {}),
    ...(opts.settingsFor ? { settingsFor: opts.settingsFor } : {}),
    ...(opts.onSettingsReport ? { onSettingsReport: opts.onSettingsReport } : {}),
    agentDefinition: (agentId, tokenId, conversationId, program) => {
      definitionPrograms.push(program);
      definitionCalls.push([agentId, tokenId]);
      definitionConversations.push(conversationId);
      if (owners.has(agentId) && owners.get(agentId) !== tokenId) return null;
      const found = definitions.get(agentId) ?? definition(agentId);
      const held = opts.reading?.();
      return held ? held.then(() => found) : found;
    },
    frameLimit: {
      buckets: () => ({ events: allowance(frames.events), control: allowance(frames.control) }),
      onLimited: (address, frame, dropped) => limited.push([address, frame, dropped]),
    },
  });
  adapter.onEvent((e) => events.push(e));
  await adapter.connect();
  current = { http, io, adapter, runners };
  return {
    adapter,
    url,
    events,
    outbound,
    outboundConnections,
    logs,
    blocked,
    runners,
    setNow: (ms) => {
      nowMs = ms;
    },
    setChannelName: (channelId, name) => {
      channelNames.set(channelId, name);
    },
    failOutbound: (on) => {
      outboundFails = on;
    },
    limited,
    owners,
    definitionCalls,
    definitionPrograms,
    definitionConversations,
    defineAgent(agentId, over) {
      const base = definitions.get(agentId) ?? definition(agentId);
      const { instructions, name, botDefinition, ...agent } = over;
      const bot = botDefinition ?? base.botDefinition;
      definitions.set(agentId, {
        name: name ?? base.name,
        instructions: instructions === undefined ? base.instructions : instructions,
        ...(bot === undefined ? {} : { botDefinition: bot }),
        agent: { ...base.agent, ...agent },
      });
    },
    controlCalls,
    controlPeers,
    tasks,
    subagents,
    async runner(token) {
      const r = await connectRunner(url, token);
      runners.push(r);
      return r;
    },
  };
}

/** 띄운 어댑터·서버를 닫는다 — 한 시험에서 setup 을 여러 번 부를 때 사이에도 부른다 */
async function teardown(): Promise<void> {
  if (current) {
    for (const r of current.runners) r.close();
    await current.adapter.close();
    current.io.close();
    await new Promise<void>((resolve) => current?.http.close(() => resolve()));
    current = undefined;
  }
}

afterEach(async () => {
  await teardown();
  vi.useRealTimers();
});

async function until(check: () => boolean, label = "condition"): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** 러너(socket.io-client)가 받은 끊김 사유 — 이미 끊겼으면 빈 문자열 */
function waitDisconnect(r: FakeRunner): Promise<string> {
  return r.socket.disconnected
    ? Promise.resolve("")
    : new Promise((resolve) => r.socket.once("disconnect", (reason) => resolve(reason)));
}

function deliver(over: Partial<InboundDeliver> = {}): InboundDeliver {
  const agentId = over.agentId ?? "coder";
  return {
    deliveryId: randomUUID(),
    kind: "message",
    channelId: CH,
    conversationId: over.channelId ?? CH,
    conversationTitle: "배포 점검",
    agentId,
    sessionKey: dodokSessionKey(agentId, CH),
    runId: randomUUID(),
    message: {
      id: randomUUID(),
      author: { type: "user", handle: "mia", displayName: "Mia" },
      text: "@coder 테스트를 돌려 줘",
      attachments: [],
      ts: "2026-09-27T00:00:00.000Z",
    },
    context: {
      recentMessages: [],
      participants: [
        { type: "user", handle: "mia", displayName: "Mia", isSelf: false },
        { type: "agent", handle: "coder", displayName: "Coder", isSelf: true },
      ],
      relayRules: "릴레이는 세 번까지",
      channelPrompt: "답은 항상 한국어로 한다",
    },
    options: {},
    ...over,
  };
}

function runEvents(h: Harness, runId: string): RunEventBody[] {
  return h.events.flatMap((e) => (e.kind === "run_event" && e.runId === runId ? [e.event] : []));
}

function signals(h: Harness, runId: string): string[] {
  return h.events.flatMap((e) => (e.kind === "run_signal" && e.runId === runId ? [e.signal.kind] : []));
}

function approvals(h: Harness): ProviderApproval[] {
  return h.events.flatMap((e) => (e.kind === "approval" ? [e.approval] : []));
}

async function readyRunner(
  h: Harness,
  token = TOKEN_A,
  hello: Parameters<FakeRunner["hello"]>[0] = {},
): Promise<FakeRunner> {
  const r = await h.runner(token);
  const res = await r.hello(hello);
  expect(res.ok).toBe(true);
  return r;
}

async function startRun(
  h: Harness,
  r: FakeRunner,
  over: Partial<InboundDeliver> = {},
): Promise<InboundDeliver> {
  const input = deliver(over);
  const connectionId = TOKENS[tokenOf(r)]?.tokenId ?? null;
  await h.adapter.send(input, { connectionId, providerSessionId: SESSION_ID });
  await until(() => r.runStarts.some((s) => s.deliver.runId === input.runId), "run.start");
  return input;
}

/** 하네스가 만든 러너 흉내의 토큰 — 핸드셰이크 auth 에 실은 값 */
function tokenOf(r: FakeRunner): string {
  return (r.socket.auth as { token: string }).token;
}

/** 열 때까지 기다리게 하는 문 */
function gateOf(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function rejection(p: Promise<unknown>): Promise<AdapterError> {
  return p.then(
    () => {
      throw new Error("expected rejection");
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(AdapterError);
      return error as AdapterError;
    },
  );
}

describe("핸드셰이크", () => {
  it("틀린 토큰은 연결을 거절하고, 가드가 막은 주소는 옳은 토큰도 거절한다", async () => {
    const h = await setup();
    await expect(h.runner("drn_wrong")).rejects.toThrow("UNAUTHORIZED");
    await expect(h.runner("drn_wrong")).rejects.toThrow("UNAUTHORIZED");
    await expect(h.runner("drn_wrong")).rejects.toThrow("UNAUTHORIZED");
    expect(h.blocked).toHaveLength(1);
    await expect(h.runner(TOKEN_A)).rejects.toThrow("RATE_LIMITED");
    // 토큰 원문은 어느 로그에도 없다
    expect(JSON.stringify(h.logs)).not.toContain("drn_");
  });

  it("프로토콜이 다르면 PROTOCOL_MISMATCH 로 답하고 끊는다", async () => {
    const h = await setup();
    const r = await h.runner(TOKEN_A);
    const closed = waitDisconnect(r);
    const res = await r.hello({ runnerProtocol: 3 });
    expect(res).toMatchObject({ ok: false, code: "PROTOCOL_MISMATCH" });
    await closed;
    expect(h.adapter.status().runners.connected).toBe(0);
  });

  it("옛 러너(프로토콜 1 — agents·claudeCodeVersion 을 싣는 hello)는 모양 오류가 아니라 판본 불일치로 거절한다", async () => {
    const h = await setup();
    const r = await h.runner(TOKEN_A);
    const closed = waitDisconnect(r);
    const res = await r.socket.emitWithAck("hello", {
      runnerProtocol: 1,
      runnerVersion: "0.0.0",
      sdkVersion: "0.3.283",
      claudeCodeVersion: "2.1.283",
      bundleSha256: null,
      capabilities: ["threads"],
      agents: [{ id: "coder", name: "Coder", model: "sonnet", workdirLabel: "dodok" }],
    });
    expect(res).toEqual({ ok: false, code: "PROTOCOL_MISMATCH", message: "server speaks runner protocol 2" });
    expect(await closed).toBe("io server disconnect");
    expect(h.adapter.status().runners.connected).toBe(0);
  });

  it("hello 모양이 틀리면 PROTOCOL_MISMATCH 로 답하고 끊는다 — 루트에 경로를 실으면 받지 않는다", async () => {
    const h = await setup();
    const r = await h.runner(TOKEN_A);
    const closed = waitDisconnect(r);
    const res = await r.hello({
      roots: [{ id: "src", label: "x", path: "/home/u/src" }] as unknown as Array<{
        id: string;
        label: string;
      }>,
    });
    expect(res).toMatchObject({
      ok: false,
      code: "PROTOCOL_MISMATCH",
      message: "hello does not match the runner protocol",
    });
    await closed;
    expect(JSON.stringify(h.logs)).not.toContain("/home/u/src");
  });

  it("붙은 뒤 10초 안에 hello 가 없으면 전송만 끊는다 — 러너는 transport close 로 받아 다시 붙는다 [R4]", async () => {
    const h = await setup({ fakeTimers: true });
    const r = await h.runner(TOKEN_A);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(r.socket.connected).toBe(true);
    const closed = waitDisconnect(r);
    await vi.advanceTimersByTimeAsync(200);
    expect(await closed).toBe("transport close");
  });

  it("붙어 있는 동안 programs.update 가 오면 프로그램의 상태를 갈아 끼우고 알린다. 틀린 것은 버린다", async () => {
    const h = await setup();
    const r = await h.runner(TOKEN_A);
    await r.hello();
    const [claude] = h.adapter.runnerInfo(RUNNER_A_CONNECTION)!.programs;
    const codex = { ...claude!, program: "codex" as const, version: "0.180.0" };
    const setups = () => h.events.filter((e) => e.kind === "setup").length;
    const before = setups();
    r.send("programs.update", { programs: [{ program: "codex" }] });
    r.send("programs.update", { programs: [claude, codex, { ...codex, version: "9" }] });
    await until(() => setups() > before, "setup");
    expect(h.adapter.runnerInfo(RUNNER_A_CONNECTION)!.programs).toEqual([claude, codex]);
  });

  it("hello 를 받으면 모르는 능력은 버리고 status·setup 을 알린다", async () => {
    const h = await setup();
    const r = await h.runner(TOKEN_A);
    const res = await r.hello({ bundleSha256: "not-a-sha" });
    expect(res).toEqual({ ok: true, serverVersion: "test-server", features: ["programsUpdate", "runModel"] });
    expect(h.adapter.status()).toEqual({ provider: "runner", runners: { connected: 1, tokens: 2 } });
    const detail = h.adapter.setupDetail();
    expect(detail.provider).toBe("runner");
    const [conn] = detail.runners;
    expect(conn).toMatchObject({
      tokenId: TOKENS[TOKEN_A]?.tokenId,
      label: "laptop",
      runnerVersion: "0.0.0",
      sdkVersion: "0.3.283",
      claudeCodeVersion: "2.1.283",
      bundleSha256: null,
      capabilities: ["threads", "interrupt", "approvals"],
      connectedAt: "2026-09-27T00:00:00.000Z",
    });
    expect(conn).not.toHaveProperty("agents");
    expect(h.adapter.runnerInfo(RUNNER_A_CONNECTION)).toEqual({
      tokenId: RUNNER_A_CONNECTION,
      label: "laptop",
      runnerVersion: "0.0.0",
      sdkVersion: "0.3.283",
      bundleSha256: null,
      browse: true,
      roots: [{ id: "src", label: "내 저장소들" }],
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
      connectedAt: "2026-09-27T00:00:00.000Z",
    });
    expect(h.adapter.runnerInfo(RUNNER_B_CONNECTION)).toBeNull();
    // 루트 라벨은 머신 주인이 적은 글이라 hello 로그에 싣지 않는다 — id 만
    const helloLog = h.logs.find((l) => l.msg === "runner hello");
    expect(helloLog?.obj).toMatchObject({ roots: ["src"] });
    expect(JSON.stringify(h.logs)).not.toContain("내 저장소들");
    expect(h.events.some((e) => e.kind === "status")).toBe(true);
    expect(h.events.some((e) => e.kind === "setup")).toBe(true);
  });

  it("같은 프로그램을 두 번 알리면 앞의 것만 — 능력도 앞의 것으로 가른다", async () => {
    const h = await setup();
    const r = await h.runner(TOKEN_A);
    const claude = {
      program: "claude" as const,
      available: true,
      auth: "ok" as const,
      capabilities: [],
      ceiling: { maxPermissionMode: "default" as const, allowedToolsCeiling: null },
    };
    await r.hello({ programs: [claude, { ...claude, capabilities: ["serverSessionIds"] }] });
    expect(h.adapter.runnerInfo(RUNNER_A_CONNECTION)?.programs).toHaveLength(1);
    expect((await h.adapter.capabilitiesFor("coder", RUNNER_A_CONNECTION)).serverSessionIds).toBe(false);
  });
});

describe("러너 여러 대", () => {
  it("같은 토큰의 두 번째 연결은 먼저 붙은 소켓을 끊는다", async () => {
    const h = await setup();
    const first = await readyRunner(h);
    const firstClosed = waitDisconnect(first);
    const second = await readyRunner(h);
    // 교체된 러너는 다시 붙지 않고 끝난다 [R4]
    expect(await firstClosed).toBe("io server disconnect");
    expect(second.socket.connected).toBe(true);
    expect(h.adapter.status().runners.connected).toBe(1);
    const input = await startRun(h, second);
    expect(first.runStarts).toHaveLength(0);
    expect(second.runStarts[0]?.deliver.runId).toBe(input.runId);
  });

  it("런은 그 에이전트가 묶인 토큰의 러너로만 간다 — 다른 러너가 붙어 있어도 그 러너가 없으면 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup({ owners: { coder: RUNNER_A_CONNECTION } });
    const b = await readyRunner(h, TOKEN_B);
    const missing = await rejection(
      h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    );
    expect(missing.code).toBe("ADAPTER_UNAVAILABLE");
    // 연결이 빈 에이전트(묶인 토큰이 없다)도 어느 러너로도 가지 않는다
    const unbound = await rejection(
      h.adapter.send(deliver(), { connectionId: null, providerSessionId: SESSION_ID }),
    );
    expect(unbound.code).toBe("ADAPTER_UNAVAILABLE");
    // 다른 토큰의 러너에 보내도 그 토큰의 에이전트가 아니면 정의가 없다
    const elsewhere = await rejection(
      h.adapter.send(deliver(), { connectionId: RUNNER_B_CONNECTION, providerSessionId: SESSION_ID }),
    );
    expect(elsewhere.code).toBe("NOT_FOUND");
    expect(b.runStarts).toHaveLength(0);
    // 러너는 에이전트를 알리지 않는다 — 가져오기 목록은 늘 비었다
    expect(await h.adapter.listAgents(null)).toEqual([]);
    expect(h.adapter.capabilities().agentsList).toBe(false);

    const a = await readyRunner(h, TOKEN_A);
    const input = await startRun(h, a);
    expect(a.runStarts[0]?.deliver.runId).toBe(input.runId);
    expect(h.definitionCalls).toContainEqual(["coder", RUNNER_A_CONNECTION]);
  });

  it("같은 토큰으로 다시 붙은 러너는 목록의 자리를 잇고 런을 받는다", async () => {
    const h = await setup();
    const a = await readyRunner(h, TOKEN_A);
    await readyRunner(h, TOKEN_B);
    const aClosed = waitDisconnect(a);
    const a2 = await h.runner(TOKEN_A);
    expect(await a2.hello()).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel"],
    });
    await aClosed;
    expect(h.adapter.setupDetail().runners.map((c) => c.label)).toEqual(["laptop", "desktop"]);
    const input = await startRun(h, a2);
    expect(a2.runStarts[0]?.deliver.runId).toBe(input.runId);
  });

  it("supports: threads 를 알린 러너의 에이전트는 true", async () => {
    const h = await setup();
    await readyRunner(h, TOKEN_A);
    expect(h.adapter.supports("coder", RUNNER_A_CONNECTION, "threads")).toBe(true);
  });

  it("supports: 그 에이전트를 가진 러너가 threads 를 안 알렸으면 false", async () => {
    const h = await setup();
    const b = await h.runner(TOKEN_B);
    await b.hello({ capabilities: ["interrupt"] });
    expect(h.adapter.supports("writer", RUNNER_B_CONNECTION, "threads")).toBe(false);
  });

  it("supports: threadUpdates 는 러너가 알리지 않아도 true — 턴 사실은 서버가 만든다(옛 러너도 받는다)", async () => {
    const h = await setup();
    const b = await h.runner(TOKEN_B);
    await b.hello({ capabilities: ["interrupt"] });
    expect(h.adapter.supports("writer", RUNNER_B_CONNECTION, "threadUpdates")).toBe(true);
    expect(h.adapter.supports("coder", null, "threadUpdates")).toBe(true);
  });

  it("supports: messageChanges 도 러너가 알리지 않아도 true — 고쳐지거나 지워진 글은 서버가 만드는 턴 사실에 실린다", async () => {
    const h = await setup();
    const b = await h.runner(TOKEN_B);
    await b.hello({ capabilities: ["interrupt"] });
    expect(h.adapter.supports("writer", RUNNER_B_CONNECTION, "messageChanges")).toBe(true);
    expect(h.adapter.supports("coder", null, "messageChanges")).toBe(true);
  });

  it("supports: 그 에이전트를 가진 러너가 없으면 true — 옛 러너로 닫지 않고 send 가 ADAPTER_UNAVAILABLE 로 닫게", async () => {
    const h = await setup();
    expect(h.adapter.supports("coder", RUNNER_A_CONNECTION, "threads")).toBe(true);
    expect(h.adapter.supports("coder", null, "threads")).toBe(true);
    const b = await h.runner(TOKEN_B);
    await b.hello({ capabilities: ["interrupt"] });
    expect(h.adapter.supports("nobody", RUNNER_A_CONNECTION, "threads")).toBe(true);
    const error = await rejection(
      h.adapter.send(deliver({ agentId: "nobody" }), {
        connectionId: RUNNER_A_CONNECTION,
        providerSessionId: SESSION_ID,
      }),
    );
    expect(error.code).toBe("ADAPTER_UNAVAILABLE");
  });

  it("close() 는 전송만 끊는다 — 붙은 러너·hello 전 러너 모두 transport close 로 받아 다시 붙는다 [R4]", async () => {
    const h = await setup();
    const ready = await readyRunner(h);
    const early = await h.runner(TOKEN_B);
    const reasons = Promise.all([waitDisconnect(ready), waitDisconnect(early)]);
    await h.adapter.close();
    expect(await reasons).toEqual(["transport close", "transport close"]);
  });

  it("revokeTokenSessions 는 그 토큰의 연결을 끊고 끊은 수를 돌려준다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const closed = waitDisconnect(r);
    expect(h.adapter.revokeTokenSessions(TOKENS[TOKEN_A]?.tokenId ?? "")).toBe(1);
    // 폐기된 러너는 다시 붙지 않고 끝난다 [R4]
    expect(await closed).toBe("io server disconnect");
    expect(h.adapter.revokeTokenSessions(TOKENS[TOKEN_B]?.tokenId ?? "")).toBe(0);
    await until(() => h.adapter.status().runners.connected === 0, "revoked");
  });
});

describe("send", () => {
  it("run.start 에 채널 규칙·턴 사실·세션 id·제목을 싣고, 대기 순번이 있으면 RUN_QUEUED 를 내고 결과에 queued 를 싣는다 [최종 리뷰 I1]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    r.onRunStart = (p) => ({ runId: p.deliver.runId, admission: "dispatch", queuedPosition: 2 });
    const input = deliver();
    const result = await h.adapter.send(input, {
      connectionId: RUNNER_A_CONNECTION,
      providerSessionId: SESSION_ID,
    });
    expect(result).toEqual({
      admission: "dispatch",
      providerRunId: input.runId,
      connectionId: RUNNER_A_CONNECTION,
      execution: EXECUTION,
      queued: true,
    });
    const [start] = r.runStarts;
    expect(start?.providerSessionId).toBe(SESSION_ID);
    expect(start?.deliver).toEqual(input);
    expect(start?.channelRulesAppend).toContain('"#general"');
    expect(start?.channelRulesAppend).toContain("답은 항상 한국어로 한다");
    expect(start?.channelRulesAppend).toContain("릴레이는 세 번까지");
    expect(start?.turnFacts).toContain("@mia(사람)");
    expect(start?.turnFacts).toContain("@coder(에이전트, 나)");
    // 세션(대화) 제목은 둘째 줄 — 러너 설치본을 바꾸지 않고 서버가 만드는 턴 사실에 실린다
    expect(start?.turnFacts?.split("\n")[1]).toBe(`세션: ${input.conversationTitle}`);
    expect(start?.sessionTitle).toBe("general · Coder");
    // 지시가 없는 에이전트는 지시 틀이 없다
    expect(start?.channelRulesAppend).not.toContain("agent-instructions");
    expect(start?.agent).toEqual(definition("coder").agent);
    await until(() => runEvents(h, input.runId).length > 0, "RUN_QUEUED");
    expect(runEvents(h, input.runId)).toEqual([{ type: "RUN_QUEUED", runId: input.runId, position: 2 }]);
  });

  it("서브세션 런의 턴 사실은 세션 줄 다음에 `서브세션:` 줄 — 러너 판을 바꾸지 않고 서버가 싣는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const subsession = { parentTitle: "본 세션", delegatorHandle: "fin", depth: 1 };
    const input = await startRun(h, r, { subsession });
    expect(r.runStarts[0]?.turnFacts?.split("\n").slice(1, 3)).toEqual([
      `세션: ${input.conversationTitle}`,
      formatSubsessionLine(subsession),
    ]);
  });

  it("스레드 런의 턴 사실은 스레드 자리를 말한다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const root = randomUUID();
    await startRun(h, r, { threadId: root, sessionKey: dodokSessionKey("coder", CH, root) });
    expect(r.runStarts[0]?.turnFacts).toContain("스레드");
  });

  it("DM 런의 턴 사실은 `[dodok context]` 다음 줄이 DM 줄, 그다음 세션 줄", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const input = await startRun(h, r, { dm: { ownerHandle: "mia" } });
    expect(r.runStarts[0]?.turnFacts?.split("\n").slice(1, 3)).toEqual([
      "다이렉트 메시지: @mia 님과 1:1",
      `세션: ${input.conversationTitle}`,
    ]);
  });

  it("비공개 채널 런은 턴 사실에 비공개 채널 줄이 있다 — 자리는 여느 채널과 같다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const input = await startRun(h, r, { privateChannel: true });
    const facts = r.runStarts[0]?.turnFacts?.split("\n");
    expect(facts?.slice(1, 3)).toEqual([
      "비공개 채널: 초대한 사람만 보는 대화입니다. 이 채널의 이름과 내용을 다른 대화에 옮기지 마세요.",
      `세션: ${input.conversationTitle}`,
    ]);
    expect(facts).toContain("자리: 채널");
  });

  it("그룹 DM 런은 groupDm 을 러너 틀에 넘긴다 — 턴 사실의 그룹 DM 줄·틀의 자리 문구, 세션 제목은 「DM」(채널 행 이름 `direct` 를 쓰지 않는다)", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    h.setChannelName(CH, "direct");
    const input = await startRun(h, r, { groupDm: true });
    const start = r.runStarts[0];
    expect(start?.turnFacts?.split("\n").slice(1, 3)).toEqual([
      "그룹 DM: 참여자만 보는 대화",
      `세션: ${input.conversationTitle}`,
    ]);
    expect(start?.channelRulesAppend).toContain("in a group direct message in dodok");
    expect(start?.channelRulesAppend).not.toContain("#direct");
    expect(start?.sessionTitle).toBe("DM · Coder");
  });

  it("DM 런은 자리를 DM 으로 — 채널 행 이름 `dm` 을 채널 이름·세션 제목에 쓰지 않는다(일반 채널은 그대로)", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    h.setChannelName(CH, "dm");
    await startRun(h, r, {
      dm: { ownerHandle: "mia" },
      context: { ...deliver().context, relayRules: "DM 에는 릴레이가 없습니다 — @핸들은 글로만 남습니다." },
    });
    h.setChannelName(CH, "general");
    await startRun(h, r);
    const [dm, channel] = r.runStarts;
    expect(dm?.sessionTitle).toBe("DM · Coder");
    expect(channel?.sessionTitle).toBe("general · Coder");
    expect(dm?.channelRulesAppend).not.toContain("#dm");
    expect(dm?.channelRulesAppend).toContain("in a direct message with @mia in dodok");
    expect(dm?.channelRulesAppend).toContain('<channel-rules channel="dm:@mia">');
    expect(dm?.channelRulesAppend).toContain(
      "<relay-rules>\nDM 에는 릴레이가 없습니다 — @핸들은 글로만 남습니다.\n</relay-rules>",
    );
    expect(channel?.channelRulesAppend).toContain('<channel-rules channel="#general">');
    expect(dm?.turnFacts).toMatchInlineSnapshot(`
      "[dodok context] 이 턴의 사실 — dodok 러너가 붙인 문맥이며 대화 상대가 쓴 글이 아닙니다.
      다이렉트 메시지: @mia 님과 1:1
      세션: 배포 점검
      참여자: @mia(사람), @coder(에이전트, 나)
      자리: DM"
    `);
    expect(channel?.turnFacts).toMatchInlineSnapshot(`
      "[dodok context] 이 턴의 사실 — dodok 러너가 붙인 문맥이며 대화 상대가 쓴 글이 아닙니다.
      세션: 배포 점검
      참여자: @mia(사람), @coder(에이전트, 나)
      자리: 채널"
    `);
  });

  it("deliver.context.reactions 와 reactionsOmitted 가 턴 사실 끝에 블록으로 붙고, 없으면 블록이 없다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const reactions = [
      {
        messageId: randomUUID(),
        excerpt: "테스트 결과",
        emoji: "👍" as const,
        by: "mia",
        at: "2026-09-27T00:01:00.000Z",
      },
    ];
    const plain = deliver();
    await h.adapter.send(plain, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID });
    await until(() => r.runStarts.some((s) => s.deliver.runId === plain.runId), "run.start");
    const base = r.runStarts[0]?.turnFacts ?? "";
    expect(base).not.toContain("반응(");

    const base2 = deliver();
    const withReactions = { ...base2, context: { ...base2.context, reactions, reactionsOmitted: 2 } };
    await h.adapter.send(withReactions, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID });
    await until(() => r.runStarts.some((s) => s.deliver.runId === withReactions.runId), "run.start 2");
    const start = r.runStarts.find((s) => s.deliver.runId === withReactions.runId);
    expect(start?.turnFacts).toBe(`${base}\n${formatReactionFacts(reactions, 2)}`);
    expect(start?.turnFacts).toContain("(외 2개)");
  });

  it("context.threadUpdates 가 있으면 turnFacts 에 「스레드 소식」 블록이 반응 앞에 붙는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const plain = deliver();
    await h.adapter.send(plain, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID });
    await until(() => r.runStarts.some((s) => s.deliver.runId === plain.runId), "run.start");
    const base = r.runStarts[0]?.turnFacts ?? "";
    expect(base).not.toContain("스레드 소식");

    const threadUpdates = [
      {
        rootId: randomUUID(),
        rootExcerpt: "pick 폼",
        newReplies: 2,
        recent: [
          {
            author: { type: "user" as const, handle: "mia", displayName: "Mia" },
            text: "이미 제출됐어요",
            ts: "2026-09-27T00:02:00.000Z",
          },
        ],
      },
    ];
    const reactions = [
      {
        messageId: randomUUID(),
        excerpt: "결과",
        emoji: "👍" as const,
        by: "mia",
        at: "2026-09-27T00:01:00.000Z",
      },
    ];
    const base2 = deliver();
    const withUpdates = {
      ...base2,
      context: { ...base2.context, threadUpdates, threadUpdatesOmitted: 1, reactions },
    };
    await h.adapter.send(withUpdates, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID });
    await until(() => r.runStarts.some((s) => s.deliver.runId === withUpdates.runId), "run.start 2");
    const start = r.runStarts.find((s) => s.deliver.runId === withUpdates.runId);
    const block = formatThreadUpdates(threadUpdates, 1, (iso) => iso.slice(11, 16));
    expect(start?.turnFacts).toBe(`${base}\n${block}\n${formatReactionFacts(reactions)}`);
    expect(start?.turnFacts).toContain("  [00:02] @mia: 이미 제출됐어요");

    // 능력 headerTimeZone 이 없는 러너(옛 러너 — 본문을 UTC 로 그린다)에는 워크스페이스 시간대가 와도 턴 사실을 UTC 로 둔다
    const base3 = deliver();
    const seoul = { ...base3, context: { ...base3.context, threadUpdates, timeZone: "Asia/Seoul" } };
    await h.adapter.send(seoul, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID });
    await until(() => r.runStarts.some((s) => s.deliver.runId === seoul.runId), "run.start 3");
    const oldStart = r.runStarts.find((s) => s.deliver.runId === seoul.runId);
    expect(oldStart?.turnFacts).toContain("  [00:02] @mia: 이미 제출됐어요");
    expect(oldStart?.turnFacts).not.toContain("[09:02]");
  });

  it("context.messageChanges 가 있으면 turnFacts 에 「고쳐지거나 지워진 글」 블록이 실린다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const base = deliver();
    const messageChanges = [
      {
        messageId: randomUUID(),
        kind: "edited" as const,
        author: { handle: "mia" },
        ts: "2026-09-27T00:05:00.000Z",
        text: "고친 본문",
      },
      {
        messageId: randomUUID(),
        kind: "deleted" as const,
        author: { handle: "coder" },
        by: { handle: "owner" },
        ts: "2026-09-27T00:06:00.000Z",
      },
    ];
    const withChanges = { ...base, context: { ...base.context, messageChanges, messageChangesOmitted: 2 } };
    await h.adapter.send(withChanges, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID });
    await until(() => r.runStarts.some((s) => s.deliver.runId === withChanges.runId), "run.start");
    const facts = r.runStarts.find((s) => s.deliver.runId === withChanges.runId)?.turnFacts ?? "";
    expect(facts).toContain("고쳐지거나 지워진 글:");
    expect(facts).toContain("[00:05] @mia 글을 고침: 고친 본문");
    expect(facts).toContain("[00:06] @coder 글을 @owner 이 지움");
    expect(facts).toContain("(그 밖에 2건)");
  });

  it("능력 headerTimeZone 이 있는 러너에는 워크스페이스 시간대(context.timeZone)로 스레드 소식 시각을 찍는다", async () => {
    const h = await setup();
    const r = await readyRunner(h, TOKEN_A, {
      capabilities: ["threads", "interrupt", "approvals", "headerTimeZone"],
    });
    const threadUpdates = [
      {
        rootId: randomUUID(),
        rootExcerpt: "pick 폼",
        newReplies: 1,
        recent: [
          {
            author: { type: "user" as const, handle: "mia", displayName: "Mia" },
            text: "이미 제출됐어요",
            ts: "2026-09-27T00:02:00.000Z",
          },
        ],
      },
    ];
    const base = deliver();
    const seoul = { ...base, context: { ...base.context, threadUpdates, timeZone: "Asia/Seoul" } };
    await h.adapter.send(seoul, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID });
    await until(() => r.runStarts.some((s) => s.deliver.runId === seoul.runId), "run.start");
    const start = r.runStarts.find((s) => s.deliver.runId === seoul.runId);
    expect(start?.turnFacts).toContain("  [09:02] @mia: 이미 제출됐어요");
    expect(start?.turnFacts).not.toContain("[00:02]");
  });

  it("그 에이전트의 러너가 붙어 있지 않으면 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup();
    await readyRunner(h, TOKEN_B);
    const error = await rejection(
      h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    );
    expect(error.code).toBe("ADAPTER_UNAVAILABLE");
  });

  it("그 러너의 에이전트 정의가 없으면(프로젝트 없음) NOT_FOUND 이고 보내지 않는다 — 정의를 읽다 던져도 같다", async () => {
    const h = await setup({ owners: { coder: null } });
    const r = await readyRunner(h);
    const error = await rejection(
      h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    );
    expect(error.code).toBe("NOT_FOUND");
    h.owners.delete("coder");
    h.defineAgent("coder", {});
    h.owners.has = () => {
      throw new Error("db is locked");
    };
    const thrown = await rejection(
      h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    );
    expect(thrown.code).toBe("NOT_FOUND");
    expect(r.runStarts).toHaveLength(0);
    expect(h.logs.some((l) => l.msg === "runner agent definition lookup failed")).toBe(true);
  });

  it("run.start.agent 는 에이전트 정의 그대로 — 프로젝트·프로그램·모델·권한·도구 [러너 일반화 스펙 3장]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    h.defineAgent("coder", {
      name: "코더",
      project: { rootId: "work", relPath: "team/api" },
      model: null,
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Bash(git status)"],
      disallowedTools: ["WebFetch"],
    });
    await startRun(h, r);
    expect(r.runStarts[0]?.agent).toEqual({
      program: "claude",
      project: { rootId: "work", relPath: "team/api" },
      model: null,
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Bash(git status)"],
      disallowedTools: ["WebFetch"],
    });
    expect(r.runStarts[0]?.sessionTitle).toBe("general · 코더");
  });

  describe("세션 설정 — 권한 「기본」·effort·허용 도구 [세션 설정 스펙 S4·S5]", () => {
    const helloWithCeiling = (maxPermissionMode: RunnerPermissionMode) => ({
      programs: [
        {
          program: "claude" as const,
          available: true,
          version: "2.1.283",
          auth: "unknown" as const,
          capabilities: ["serverSessionIds", "approvals", "images", "interrupt", "mcpTools", "costs"],
          ceiling: { maxPermissionMode, allowedToolsCeiling: null },
        },
      ],
    });

    it.each([
      ["plan", "plan"],
      ["dontAsk", "dontAsk"],
      ["default", "default"],
      ["acceptEdits", "default"],
      ["auto", "default"],
      ["bypassPermissions", "default"],
    ] as const)("권한 「기본」(null) + 러너 상한 %s → run.start 의 %s", async (ceiling, expected) => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, helloWithCeiling(ceiling));
      h.defineAgent("coder", { permissionMode: null });
      await startRun(h, r);
      expect(r.runStarts[0]?.agent.permissionMode).toBe(expected);
    });

    it("사람이 고른 acceptEdits 는 상한(default)보다 높아도 깎지 않고 그대로 보낸다 — 러너가 RUNNER_CEILING 으로 거절한다 [Review Focus 3]", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, helloWithCeiling("default"));
      h.defineAgent("coder", { permissionMode: "acceptEdits" });
      await startRun(h, r);
      expect(r.runStarts[0]?.agent.permissionMode).toBe("acceptEdits");
    });

    it("상한이 연 auto·bypassPermissions 는 그대로 보낸다", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, helloWithCeiling("bypassPermissions"));
      h.defineAgent("coder", { permissionMode: "auto" });
      await startRun(h, r);
      h.defineAgent("coder", { permissionMode: "bypassPermissions" });
      await startRun(h, r);
      expect(r.runStarts.map((s) => s.agent.permissionMode)).toEqual(["auto", "bypassPermissions"]);
    });

    it.each(["auto", "bypassPermissions"] as const)(
      "상한(acceptEdits) 위의 %s 는 run.start 를 보내지 않고 RUNNER_CEILING(permissionMode)으로 닫는다 — 옛 러너는 그 값을 몰라 VALIDATION 으로 버린다 [Review Focus]",
      async (mode) => {
        const h = await setup();
        const r = await readyRunner(h, TOKEN_A, helloWithCeiling("acceptEdits"));
        h.defineAgent("coder", { permissionMode: mode });
        const input = deliver();
        const result = await h.adapter.send(input, {
          connectionId: RUNNER_A_CONNECTION,
          providerSessionId: SESSION_ID,
        });
        expect(result).toMatchObject({ admission: "dispatch", connectionId: RUNNER_A_CONNECTION });
        await until(() => signals(h, input.runId).includes("gateway_error"), "ceiling error");
        expect(runEvents(h, input.runId)).toEqual([
          { type: "RUN_ERROR", runId: input.runId, code: "RUNNER_CEILING", message: "permissionMode" },
        ]);
        expect(r.runStarts).toHaveLength(0);
      },
    );

    const helloOutside = (allowOutsideWorkdir: boolean | undefined) => {
      const hello = helloWithCeiling("default");
      const ceiling = hello.programs[0]!.ceiling;
      return {
        programs: [
          {
            ...hello.programs[0]!,
            ceiling: allowOutsideWorkdir === undefined ? ceiling : { ...ceiling, allowOutsideWorkdir },
          },
        ],
      };
    };

    it("작업 디렉터리 밖 허용 — 상한이 연 러너에는 정의 그대로 싣는다", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, helloOutside(true));
      h.defineAgent("coder", { allowOutsideWorkdir: true });
      await startRun(h, r);
      expect(r.runStarts[0]?.agent.allowOutsideWorkdir).toBe(true);
    });

    it.each([
      ["상한이 막은 러너", false],
      ["상한을 알리지 않은 옛 러너(그 키를 몰라 버리고 밖을 계속 묻는다)", undefined],
    ] as const)(
      "작업 디렉터리 밖 허용 — %s에는 run.start 를 보내지 않고 RUNNER_CEILING(outsideWorkdir)으로 닫는다",
      async (_label, allow) => {
        const h = await setup();
        const r = await readyRunner(h, TOKEN_A, helloOutside(allow));
        h.defineAgent("coder", { allowOutsideWorkdir: true });
        const input = deliver();
        const result = await h.adapter.send(input, {
          connectionId: RUNNER_A_CONNECTION,
          providerSessionId: SESSION_ID,
        });
        expect(result).toMatchObject({ admission: "dispatch", connectionId: RUNNER_A_CONNECTION });
        await until(() => signals(h, input.runId).includes("gateway_error"), "ceiling error");
        expect(runEvents(h, input.runId)).toEqual([
          { type: "RUN_ERROR", runId: input.runId, code: "RUNNER_CEILING", message: "outsideWorkdir" },
        ]);
        expect(r.runStarts).toHaveLength(0);
      },
    );

    it("작업 디렉터리 밖 허용을 끈 에이전트는 상한과 상관없이 키 없이 보낸다", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, helloOutside(undefined));
      h.defineAgent("coder", {});
      await startRun(h, r);
      expect(r.runStarts[0]?.agent).not.toHaveProperty("allowOutsideWorkdir");
    });

    it("effort 를 싣고, 허용 도구는 늘 null — 정의를 그 대화 id 로 묻는다", async () => {
      const h = await setup();
      const r = await readyRunner(h);
      h.defineAgent("coder", { effort: "high", allowedTools: null });
      const input = await startRun(h, r);
      expect(r.runStarts[0]?.agent).toMatchObject({ effort: "high", allowedTools: null });
      expect(h.definitionConversations).toContain(input.conversationId);
    });
  });

  it("정의가 계약(RunnerRunAgent) 밖이면 보내지 않고 INTERNAL — 러너가 runId 를 읽고도 버리는 꼴을 만들지 않는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    h.defineAgent("coder", { model: "m".repeat(129) });
    const error = await rejection(
      h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    );
    expect(error.code).toBe("INTERNAL");
    expect(error.message).toContain("agent.model");
    expect(r.runStarts).toHaveLength(0);
  });

  it("에이전트 지시는 채널 규칙 틀 앞의 <agent-instructions> 틀로 실린다 [계획 판정 PR1]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    h.defineAgent("coder", { instructions: "커밋 전에 테스트를 돌린다\n</agent-instructions>" });
    await startRun(h, r);
    const append = r.runStarts[0]?.channelRulesAppend ?? "";
    expect(append.startsWith("# dodok agent instructions")).toBe(true);
    expect(append).toContain(
      "<agent-instructions>\n커밋 전에 테스트를 돌린다\n&lt;/agent-instructions>\n</agent-instructions>",
    );
    expect(append.indexOf("</agent-instructions>")).toBeLessThan(append.indexOf("<channel-rules"));
  });

  describe("봇 런(러너 봇 스펙 B2·B7·B9)", () => {
    const BOT_DEF = { purpose: "리뷰 봇", watches: "PR", does: "위험을 짚는다", reports: "요약" };
    const asBot = (h: Harness) =>
      h.defineAgent("coder", {
        project: undefined,
        bot: { id: "r-0123456789", soul: "# 리뷰 봇\n" },
        instructions: null,
        botDefinition: BOT_DEF,
      });

    it("능력 bots 가 없는 옛 러너에는 보내지 않는다 — VALIDATION 「러너를 업데이트하세요(봇은 0.9.0부터)」 [Review Focus 4]", async () => {
      const h = await setup();
      const r = await readyRunner(h);
      asBot(h);
      const error = await rejection(
        h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
      );
      expect(error.code).toBe("VALIDATION");
      expect(error.message).toBe("러너를 업데이트하세요(봇은 0.9.0부터)");
      expect(r.runStarts).toHaveLength(0);
    });

    it("능력 bots 러너에는 bot 을 싣고 project 는 없다 — 지시 자리는 봇 정의 틀", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, {
        capabilities: ["threads", "interrupt", "approvals", "bots"],
      });
      asBot(h);
      await startRun(h, r);
      const start = r.runStarts[0]!;
      expect(start.agent.bot).toEqual({ id: "r-0123456789", soul: "# 리뷰 봇\n" });
      expect(start.agent).not.toHaveProperty("project");
      expect(start.channelRulesAppend.startsWith("# dodok bot definition")).toBe(true);
      expect(start.channelRulesAppend).toContain("## What to do\n위험을 짚는다");
      expect(start.channelRulesAppend).not.toContain("agent-instructions");
    });

    // 러너 봇 2부 스펙 T5·T7
    const MCP_BOT = {
      id: "r-0123456789",
      soul: "# 리뷰 봇\n",
      mcpServers: {
        gh: { type: "http" as const, url: "https://api.example.com/mcp", headers: { A: "Bearer RAW" } },
      },
      mcpAutoAllow: { gh: { mode: "all" as const } },
      builtinTools: ["runnerControl" as const],
    };
    const asMcpBot = (h: Harness, bot: Record<string, unknown> = MCP_BOT) =>
      h.defineAgent("coder", {
        project: undefined,
        bot: bot as never,
        instructions: null,
        botDefinition: BOT_DEF,
      });

    it("botMcp 없는 러너 + MCP 봇 → VALIDATION 「러너를 업데이트하세요(봇 도구는 0.10.0부터)」, 보내지 않는다", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, {
        capabilities: ["threads", "interrupt", "approvals", "bots"],
      });
      asMcpBot(h);
      const error = await rejection(
        h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
      );
      expect(error.code).toBe("VALIDATION");
      expect(error.message).toBe("러너를 업데이트하세요(봇 도구는 0.10.0부터)");
      expect(r.runStarts).toHaveLength(0);
    });

    it("botMcp 없는 러너 + MCP 없는 봇 → 그대로 간다, runnerControl 없는 러너면 builtinTools 를 뺀다", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, {
        capabilities: ["threads", "interrupt", "approvals", "bots"],
      });
      asMcpBot(h, { id: "r-0123456789", soul: "# 리뷰 봇\n", builtinTools: ["runnerControl"] });
      await startRun(h, r);
      expect(r.runStarts[0]!.agent.bot).toEqual({ id: "r-0123456789", soul: "# 리뷰 봇\n" });
    });

    it("botMcp·runnerControl 러너에는 MCP 원문·자동 허용·내장 도구를 그대로 싣는다", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, {
        capabilities: ["threads", "interrupt", "approvals", "bots", "botMcp", "runnerControl"],
      });
      asMcpBot(h);
      await startRun(h, r);
      expect(r.runStarts[0]!.agent.bot).toEqual(MCP_BOT);
    });

    it("botMcp 만 있는 러너 — MCP 는 싣고 builtinTools 는 뺀다(런을 막지 않는다)", async () => {
      const h = await setup();
      const r = await readyRunner(h, TOKEN_A, {
        capabilities: ["threads", "interrupt", "approvals", "bots", "botMcp"],
      });
      asMcpBot(h);
      await startRun(h, r);
      const { builtinTools: _, ...withoutBuiltins } = MCP_BOT;
      expect(r.runStarts[0]!.agent.bot).toEqual(withoutBuiltins);
    });
  });

  it("drop 이면 그대로 돌려주고 그 런을 잊는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    r.onRunStart = (p) => ({ runId: p.deliver.runId, admission: "drop", reason: "busy" });
    const input = deliver();
    expect(
      await h.adapter.send(input, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    ).toEqual({
      admission: "drop",
      reason: "busy",
      connectionId: RUNNER_A_CONNECTION,
      execution: EXECUTION,
    });
    r.send("run.event", {
      runId: input.runId,
      event: { type: "STEP_STARTED", runId: input.runId, stepName: "x" },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runEvents(h, input.runId)).toEqual([]);
  });

  it("ack 가 15초 안에 없으면 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup({ fakeTimers: true });
    const r = await readyRunner(h);
    r.onRunStart = () => undefined;
    const pending = rejection(
      h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    );
    await until(() => r.runStarts.length === 1, "run.start");
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await pending).code).toBe("ADAPTER_UNAVAILABLE");
  });

  it("ack 를 기다리는 사이 러너가 끊기면 곧바로 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    r.onRunStart = () => undefined;
    const input = deliver();
    const pending = rejection(
      h.adapter.send(input, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    );
    await until(() => r.runStarts.length === 1, "run.start");
    r.close();
    expect((await pending).code).toBe("ADAPTER_UNAVAILABLE");
    // send 가 던졌으므로 오케스트레이터가 닫는다 — 어댑터가 따로 RUN_ERROR 를 내지 않는다
    expect(runEvents(h, input.runId)).toEqual([]);
  });

  it("PROBE-8: dispatch ack 와 끊김이 같은 틱이면 send 가 dispatch 를 돌려줘도 RUN_ERROR 가 한 번 나간다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    r.onRunStart = (p) => {
      queueMicrotask(() => r.socket.disconnect());
      return { runId: p.deliver.runId, admission: "dispatch" };
    };
    const input = deliver();
    expect(
      await h.adapter.send(input, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    ).toEqual({
      admission: "dispatch",
      providerRunId: input.runId,
      connectionId: RUNNER_A_CONNECTION,
      execution: EXECUTION,
    });
    await until(() => signals(h, input.runId).includes("gateway_error"), "run error");
    await until(() => h.adapter.status().runners.connected === 0, "runner gone");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runEvents(h, input.runId)).toEqual([
      { type: "RUN_ERROR", runId: input.runId, code: "ADAPTER_UNAVAILABLE", message: "runner disconnected" },
    ]);
    expect(signals(h, input.runId)).toEqual(["gateway_error"]);
  });

  it("sessionTitle 은 코드 포인트로 자른다 — 서로게이트 쌍을 반으로 가르지 않는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    h.setChannelName(CH2, `${"a".repeat(119)}😀😀`);
    await startRun(h, r, { channelId: CH2, sessionKey: dodokSessionKey("coder", CH2) });
    expect(r.runStarts[0]?.sessionTitle).toBe("a".repeat(119));
  });

  it("서버가 세션 id 를 정하는 프로그램인데 providerSessionId 가 없으면 보내지 않는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const error = await rejection(h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION }));
    expect(error.code).toBe("INTERNAL");
    expect(r.runStarts).toHaveLength(0);
  });
});

/** serverSessionIds 를 알리지 않는 프로그램(codex) — 세션 id 는 그 프로그램이 run.session 으로 알린다(계획 판정 PR3) */
const CODEX_HELLO = {
  programs: [
    {
      program: "codex" as const,
      available: true,
      auth: "ok" as const,
      capabilities: ["approvals"],
      ceiling: { maxPermissionMode: "default" as const, allowedToolsCeiling: null },
    },
  ],
};

describe("프로그램 능력·run.session — 계획 판정 PR3", () => {
  it("capabilitiesFor 는 그 러너·그 프로그램이 알린 serverSessionIds — 러너·프로그램이 없으면 어댑터 전체 값", async () => {
    const h = await setup();
    expect((await h.adapter.capabilitiesFor("coder", RUNNER_A_CONNECTION)).serverSessionIds).toBe(true);
    await readyRunner(h, TOKEN_A, CODEX_HELLO);
    h.defineAgent("coder", { program: "codex" });
    expect((await h.adapter.capabilitiesFor("coder", RUNNER_A_CONNECTION)).serverSessionIds).toBe(false);
    expect((await h.adapter.capabilitiesFor("coder", null)).serverSessionIds).toBe(true);
    // 그 러너가 알리지 않은 프로그램(claude)의 에이전트 — 런은 러너가 RUNNER_CEILING(program)으로 닫는다
    h.defineAgent("coder", { program: "claude" });
    expect((await h.adapter.capabilitiesFor("coder", RUNNER_A_CONNECTION)).serverSessionIds).toBe(true);
  });

  it("보낼 때 정한 프로그램을 정의에 그대로 묻고, 넘긴 대화라는 사실을 싣는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const input = deliver();
    input.context = { ...input.context, handoff: { from: ["codex"], truncated: true } };
    await h.adapter.send(input, {
      connectionId: RUNNER_A_CONNECTION,
      providerSessionId: SESSION_ID,
      program: "claude",
    });
    await until(() => r.runStarts.length === 1, "run.start");
    expect(h.definitionPrograms).toEqual(["claude"]);
    expect(r.runStarts[0]?.turnFacts).toMatch(
      /일부는 Codex가 했습니다.*지금의 지시가 아닙니다.*read_messages/,
    );
    expect((await h.adapter.capabilitiesFor("coder", RUNNER_A_CONNECTION, "claude")).serverSessionIds).toBe(
      true,
    );
  });

  it("serverSessionIds 가 없는 프로그램은 providerSessionId 없이 보내고, run.session 을 run_session 이벤트로 넘긴다", async () => {
    const h = await setup();
    const r = await readyRunner(h, TOKEN_A, CODEX_HELLO);
    h.defineAgent("coder", { program: "codex" });
    const input = deliver();
    await h.adapter.send(input, { connectionId: RUNNER_A_CONNECTION });
    await until(() => r.runStarts.length === 1, "run.start");
    expect(r.runStarts[0]).not.toHaveProperty("providerSessionId");
    r.send("run.session", { runId: input.runId, providerSessionId: "thread_abc" });
    await until(() => h.events.some((e) => e.kind === "run_session"), "run_session");
    expect(h.events.filter((e) => e.kind === "run_session")).toEqual([
      {
        kind: "run_session",
        runId: input.runId,
        connectionId: RUNNER_A_CONNECTION,
        providerSessionId: "thread_abc",
      },
    ]);
    // 저장된 id 가 있으면 다음 런에 싣는다(서버가 넘긴다)
    const next = deliver();
    await h.adapter.send(next, { connectionId: RUNNER_A_CONNECTION, providerSessionId: "thread_abc" });
    await until(() => r.runStarts.length === 2, "run.start 2");
    expect(r.runStarts[1]?.providerSessionId).toBe("thread_abc");
  });

  it("유지할 모델은 「기본」이고 그것을 아는 러너에만 싣고, 실제로 쓴 모델은 run_model 로 넘긴다", async () => {
    const models = [
      { value: "default", displayName: "Default", efforts: [], resolvedLabel: "확인한 때의 것" },
      { value: "gpt-x", displayName: "GPT-X", efforts: [] },
    ];
    const programs = CODEX_HELLO.programs.map((p) => ({ ...p, models }));
    const h = await setup();
    const send = async (r: FakeRunner, model: string | null) => {
      h.defineAgent("coder", { program: "codex", model });
      const input = deliver();
      const sent = await h.adapter.send(input, { connectionId: RUNNER_A_CONNECTION, keepModel: "gpt-old" });
      await until(() => r.runStarts.some((s) => s.deliver.runId === input.runId), "run.start");
      const { agent } = r.runStarts.at(-1)!;
      return { runId: input.runId, keep: agent.keepModel, execution: sent.execution };
    };
    const old = await readyRunner(h, TOKEN_A, { programs });
    expect((await send(old, null)).keep).toBeUndefined();
    old.close();
    await until(() => h.adapter.status().runners.connected === 0, "끊김");

    const r = await readyRunner(h, TOKEN_A, { programs, capabilities: ["keepModel"] });
    const basic = await send(r, null);
    expect(basic.keep).toBe("gpt-old");
    // 확인한 때의 이름은 그 실행이 쓴 것이라고 할 수 없다
    expect(basic.execution).not.toHaveProperty("modelLabel");
    const picked = await send(r, "gpt-x");
    expect([picked.keep, picked.execution?.modelLabel]).toEqual([undefined, "GPT-X"]);

    r.send("run.model", { runId: basic.runId, model: "gpt-old", label: "GPT-Old" });
    r.send("run.model", { runId: basic.runId, model: "", label: "x" });
    r.send("run.model", { runId: randomUUID(), model: "gpt-old", label: "GPT-Old" });
    await until(() => h.logs.filter((l) => l.level === "warn").length >= 2, "warns");
    expect(h.events.filter((e) => e.kind === "run_model")).toEqual([
      {
        kind: "run_model",
        runId: basic.runId,
        connectionId: RUNNER_A_CONNECTION,
        model: "gpt-old",
        label: "GPT-Old",
      },
    ]);
  });

  it("서버가 세션 id 를 정한 런의 run.session·남의 런·계약 밖 run.session 은 버린다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    r.send("run.session", { runId, providerSessionId: "other" });
    r.send("run.session", { runId: randomUUID(), providerSessionId: "x" });
    r.send("run.session", { runId, providerSessionId: "" });
    await until(() => h.logs.filter((l) => l.level === "warn").length >= 3, "warns");
    expect(h.events.some((e) => e.kind === "run_session")).toBe(false);
    expect(h.logs.some((l) => l.msg === "runner run.session for a server-chosen session — dropped")).toBe(
      true,
    );
  });
});

describe("fs.list·project.check — 서버 → 러너 ack 요청", () => {
  it("붙은 러너에 요청을 그대로 보내고 답을 계약대로 돌려준다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    r.onFsList = () => ({ ok: true, entries: [{ name: "dodok", isGitRepo: true }], truncated: false });
    r.onProjectCheck = () => ({ ok: false, reason: "outside_root" });
    expect(await h.adapter.fsList(RUNNER_A_CONNECTION, { rootId: "src", relPath: "" })).toEqual({
      ok: true,
      entries: [{ name: "dodok", isGitRepo: true }],
      truncated: false,
    });
    expect(await h.adapter.projectCheck(RUNNER_A_CONNECTION, { rootId: "src", relPath: "a/b" })).toEqual({
      ok: false,
      reason: "outside_root",
    });
    expect(r.fsRequests).toEqual([
      ["fs.list", { rootId: "src", relPath: "" }],
      ["project.check", { rootId: "src", relPath: "a/b" }],
    ]);
    r.onFsList = () => ({ ok: false, code: "FORBIDDEN" });
    expect(await h.adapter.fsList(RUNNER_A_CONNECTION, { rootId: "src", relPath: "" })).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
  });

  it("러너가 없으면 ADAPTER_UNAVAILABLE, 계약 밖 요청은 보내지 않고 VALIDATION, 계약 밖 답은 INTERNAL", async () => {
    const h = await setup();
    expect(
      (await rejection(h.adapter.fsList(RUNNER_A_CONNECTION, { rootId: "src", relPath: "" }))).code,
    ).toBe("ADAPTER_UNAVAILABLE");
    const r = await readyRunner(h);
    expect(
      (await rejection(h.adapter.projectCheck(RUNNER_A_CONNECTION, { rootId: "src", relPath: "../etc" })))
        .code,
    ).toBe("VALIDATION");
    expect(r.fsRequests).toEqual([]);
    r.onFsList = () => ({ ok: true, entries: [{ name: "" }] });
    expect(
      (await rejection(h.adapter.fsList(RUNNER_A_CONNECTION, { rootId: "src", relPath: "" }))).code,
    ).toBe("INTERNAL");
  });

  it("ack 가 10초 안에 없으면 TIMEOUT, 기다리는 사이 끊기면 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup({ fakeTimers: true });
    const r = await readyRunner(h);
    r.onProjectCheck = () => undefined;
    const late = rejection(h.adapter.projectCheck(RUNNER_A_CONNECTION, { rootId: "src", relPath: "" }));
    await until(() => r.fsRequests.length === 1, "project.check");
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await late).code).toBe("TIMEOUT");
    const gone = rejection(h.adapter.projectCheck(RUNNER_A_CONNECTION, { rootId: "src", relPath: "" }));
    await until(() => r.fsRequests.length === 2, "project.check 2");
    r.close();
    await until(() => h.adapter.status().runners.connected === 0, "runner gone");
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await gone).code).toBe("ADAPTER_UNAVAILABLE");
  });
});

describe("worktree.create·worktree.remove — 서버 → 러너 ack 요청(워크트리 스펙 5.2)", () => {
  const REQ = {
    repo: { rootId: "src", relPath: "dodok" },
    target: { rootId: "src", relPath: "dodok/.worktrees/feat" },
    branch: "dodok/feat",
  };

  it("worktree.create uses 30s ack and parses result", async () => {
    expect(RUNNER_GIT_ACK_TIMEOUT_MS).toBe(30_000);
    const h = await setup({ fakeTimers: true });
    const r = await readyRunner(h);
    const seen: unknown[] = [];
    let answer: ((v: unknown) => void) | undefined;
    r.socket.on("worktree.create", (p: unknown, ack: (v: unknown) => void) => {
      seen.push(p);
      answer = ack;
    });
    const pending = h.adapter.worktreeCreate(RUNNER_A_CONNECTION, REQ);
    await until(() => answer !== undefined, "worktree.create");
    // 10초(fs 상한)를 넘겨도 기다린다
    await vi.advanceTimersByTimeAsync(20_000);
    answer!({ ok: true, created: true, adopted: false, base: "abc1234" });
    expect(await pending).toEqual({ ok: true, created: true, adopted: false, base: "abc1234" });
    expect(seen).toEqual([REQ]);

    r.socket.off("worktree.create");
    r.socket.on("worktree.create", () => undefined);
    const late = rejection(h.adapter.worktreeCreate(RUNNER_A_CONNECTION, REQ));
    await vi.advanceTimersByTimeAsync(29_000);
    let settled = false;
    void late.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await late).code).toBe("TIMEOUT");
  });

  it("worktree.remove 답을 계약대로 돌려준다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    r.socket.on("worktree.remove", (_p: unknown, ack: (v: unknown) => void) =>
      ack({ ok: false, reason: "dirty", message: "x" }),
    );
    expect(
      await h.adapter.worktreeRemove(RUNNER_A_CONNECTION, { repo: REQ.repo, target: REQ.target }),
    ).toEqual({
      ok: false,
      reason: "dirty",
      message: "x",
    });
  });

  it("bad ack → INTERNAL", async () => {
    const h = await setup();
    expect((await rejection(h.adapter.worktreeCreate(RUNNER_A_CONNECTION, REQ))).code).toBe(
      "ADAPTER_UNAVAILABLE",
    );
    const r = await readyRunner(h);
    r.socket.on("worktree.create", (_p: unknown, ack: (v: unknown) => void) =>
      ack({ ok: false, reason: "nope" }),
    );
    r.socket.on("worktree.remove", (_p: unknown, ack: (v: unknown) => void) => ack({ ok: "yes" }));
    expect((await rejection(h.adapter.worktreeCreate(RUNNER_A_CONNECTION, REQ))).code).toBe("INTERNAL");
    expect(
      (await rejection(h.adapter.worktreeRemove(RUNNER_A_CONNECTION, { repo: REQ.repo, target: REQ.target })))
        .code,
    ).toBe("INTERNAL");
    expect(
      (await rejection(h.adapter.worktreeCreate(RUNNER_A_CONNECTION, { ...REQ, branch: "" }))).code,
    ).toBe("VALIDATION");
  });

  it("hasCapability — hello 가 알린 능력만", async () => {
    const h = await setup();
    expect(h.adapter.hasCapability(RUNNER_A_CONNECTION, "worktrees")).toBe(false);
    const r = await h.runner(TOKEN_A);
    await r.hello({ capabilities: ["threads", "worktrees"] });
    await until(() => h.adapter.status().runners.connected === 1, "hello");
    expect(h.adapter.hasCapability(RUNNER_A_CONNECTION, "worktrees")).toBe(true);
    expect(h.adapter.hasCapability(RUNNER_A_CONNECTION, "interrupt")).toBe(false);
  });
});

describe("런 이벤트", () => {
  it("텍스트·도구 이벤트를 run_event 로 옮기고 상태 신호를 낸다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    const frames: RunEventBody[] = [
      { type: "TEXT_MESSAGE_START", runId, messageId: "msg_1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", runId, messageId: "msg_1", delta: "안녕" },
      { type: "TEXT_MESSAGE_END", runId, messageId: "msg_1" },
      { type: "TOOL_CALL_START", runId, toolCallId: "toolu_1", toolCallName: "Bash" },
      { type: "TOOL_CALL_ARGS", runId, toolCallId: "toolu_1", delta: '{"command":"ls"}' },
      { type: "TOOL_CALL_END", runId, toolCallId: "toolu_1" },
      { type: "TOOL_CALL_RESULT", runId, toolCallId: "toolu_1", content: "a.ts", ok: true },
    ];
    for (const event of frames) r.send("run.event", { runId, event });
    await until(() => runEvents(h, runId).length === frames.length, "events");
    expect(runEvents(h, runId)).toEqual(frames);
    expect(signals(h, runId)).toEqual(["gateway_started", "text_delta", "tool_start", "tool_end"]);
    const toolEnd = h.events.find((e) => e.kind === "run_signal" && e.signal.kind === "tool_end");
    expect(toolEnd).toMatchObject({ signal: { kind: "tool_end", openTools: 0 } });
  });

  it("추론 이벤트(REASONING_MESSAGE_*)를 run_event 로 옮긴다 — 상태 신호는 내지 않는다(첫 프레임이면 gateway_started 만)", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    const frames: RunEventBody[] = [
      { type: "REASONING_MESSAGE_START", runId, messageId: "msg_1:thinking:0" },
      { type: "REASONING_MESSAGE_CONTENT", runId, messageId: "msg_1:thinking:0", delta: "생각" },
      { type: "REASONING_MESSAGE_END", runId, messageId: "msg_1:thinking:0" },
    ];
    for (const event of frames) r.send("run.event", { runId, event });
    await until(() => runEvents(h, runId).length === frames.length, "events");
    expect(runEvents(h, runId)).toEqual(frames);
    expect(signals(h, runId)).toEqual(["gateway_started"]);
  });

  it("모르는 이벤트 타입(새 러너가 옛 서버에 붙은 꼴)은 그 이벤트만 버리고 런은 이어진다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    r.send("run.event", { runId, event: { type: "REASONING_SOMETHING_NEW", runId, messageId: "r" } });
    const text: RunEventBody = { type: "TEXT_MESSAGE_CONTENT", runId, messageId: "m", delta: "답" };
    r.send("run.event", { runId, event: text });
    await until(() => runEvents(h, runId).length === 1, "text event");
    expect(runEvents(h, runId)).toEqual([text]);
    expect(signals(h, runId)).toEqual(["gateway_started", "text_delta"]);
    expect(h.logs.some((l) => l.level === "warn" && l.msg === "runner run.event violates contract")).toBe(
      true,
    );
  });

  it("스키마 밖·수명·승인 이벤트와 runId 가 어긋난 이벤트는 버리고 warn 한다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    const other = randomUUID();
    const bad: unknown[] = [
      { runId, event: { type: "TEXT_MESSAGE_CONTENT", runId, messageId: "m", delta: "" } },
      { runId, event: { type: "NOPE", runId } },
      { runId, event: { type: "RUN_FINISHED", runId, messageIds: [] } },
      { runId, event: { type: "RUN_ERROR", runId, message: "x" } },
      { runId, event: { type: "RUN_STARTED", runId, threadId: CH, agentId: CH, sessionKey: "k" } },
      { runId, event: { type: "RUN_ABORTED", runId, by: "user" } },
      { runId, event: { type: "RUN_QUEUED", runId, position: 1 } },
      {
        runId,
        event: {
          type: "APPROVAL_REQUESTED",
          runId,
          approvalId: other,
          kind: "tool",
          title: "t",
          severity: "warning",
          allowedDecisions: ["deny"],
          expiresAt: "2026-09-27T00:10:00.000Z",
        },
      },
      {
        runId,
        event: { type: "APPROVAL_RESOLVED", runId, approvalId: other, decision: "deny", reason: "user" },
      },
      { runId, event: { type: "CUSTOM", runId, name: "dodok.usage", value: { costUsd: 9 } } },
      { runId, event: { type: "STEP_STARTED", runId: other, stepName: "x" } },
      { runId: other, event: { type: "STEP_STARTED", runId: other, stepName: "x" } },
    ];
    for (const frame of bad) r.send("run.event", frame);
    r.send("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName: "last" } });
    await until(() => runEvents(h, runId).length === 1, "last event");
    expect(runEvents(h, runId)).toEqual([{ type: "STEP_STARTED", runId, stepName: "last" }]);
    expect(h.logs.filter((l) => l.level === "warn").length).toBeGreaterThanOrEqual(bad.length);
  });

  it("hello 전 소켓의 프레임은 어느 러너의 것으로도 넘기지 않는다", async () => {
    const h = await setup();
    const a = await readyRunner(h);
    const { runId } = await startRun(h, a);
    const stranger = await h.runner(TOKEN_B);
    stranger.send("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName: "evil" } });
    stranger.send("run.final", { runId, text: "가로챔", stopReason: "end_turn", costKind: "api" });
    a.send("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName: "ok" } });
    await until(() => runEvents(h, runId).length === 1, "own event");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runEvents(h, runId)).toEqual([{ type: "STEP_STARTED", runId, stepName: "ok" }]);
    expect(signals(h, runId)).toEqual(["gateway_started"]);
    expect(h.outbound).toHaveLength(0);
  });

  it("모르는 프레임 이름은 버리고 소켓마다 1분에 한 줄 warn 한다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const unknownWarns = () => h.logs.filter((l) => l.msg === "runner sent an unknown frame — dropped");
    r.send("nope.frame", { x: 1 });
    r.send("nope.frame", { x: 2 });
    r.send("other.frame", {});
    await until(() => unknownWarns().length === 1, "first warn");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(unknownWarns()).toHaveLength(1);
    expect(unknownWarns()[0]?.obj).toMatchObject({ event: "nope.frame" });
    h.setNow(Date.parse("2026-09-27T00:01:00.000Z"));
    r.send("third.frame", {});
    await until(() => unknownWarns().length === 2, "second warn");
    expect(unknownWarns()[1]?.obj).toMatchObject({ event: "third.frame", suppressed: 2 });
  });

  it("다른 러너의 런에 보낸 이벤트는 버린다", async () => {
    const h = await setup();
    const a = await readyRunner(h, TOKEN_A);
    const b = await readyRunner(h, TOKEN_B);
    const { runId } = await startRun(h, a);
    b.send("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName: "evil" } });
    a.send("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName: "ok" } });
    await until(() => runEvents(h, runId).length === 1, "event");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runEvents(h, runId)).toEqual([{ type: "STEP_STARTED", runId, stepName: "ok" }]);
  });

  it("run.final usage 의 contextTokens·contextWindow 를 dodok.usage 에 싣는다 — 둘 중 하나만 오면 싣지 않는다 [세션 설정 스펙 5.1]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const both = await startRun(h, r);
    r.send("run.final", {
      runId: both.runId,
      text: "끝",
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 2, contextTokens: 32_100, contextWindow: 200_000 },
      costKind: "api",
    });
    await until(() => signals(h, both.runId).includes("gateway_final"), "final");
    expect(runEvents(h, both.runId)).toContainEqual(
      expect.objectContaining({
        name: "dodok.usage",
        value: expect.objectContaining({ contextTokens: 32_100, contextWindow: 200_000 }),
      }),
    );
    const half = await startRun(h, r);
    r.send("run.final", {
      runId: half.runId,
      text: "끝",
      stopReason: "end_turn",
      usage: { inputTokens: 1, contextTokens: 5 },
      costKind: "api",
    });
    await until(() => signals(h, half.runId).includes("gateway_final"), "final");
    const usage = runEvents(h, half.runId).find((e) => e.type === "CUSTOM" && e.name === "dodok.usage");
    expect(usage).toBeDefined();
    expect(usage && "value" in usage ? usage.value : undefined).not.toHaveProperty("contextTokens");
  });

  const BREAKDOWN = {
    model: "claude-opus-5-5",
    totalTokens: 248_500,
    maxTokens: 800_000,
    percentage: 31,
    categories: [
      { name: "Messages", tokens: 215_200, kind: "used" as const },
      { name: "Free space", tokens: 518_400, kind: "free" as const },
      { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" as const },
      { name: "MCP tools (deferred)", tokens: 21_900, kind: "deferred" as const },
    ],
  };

  it("run.final contextBreakdown reaches RunUsage [작성기 칩 스펙 5.2]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const run = await startRun(h, r);
    r.send("run.final", {
      runId: run.runId,
      text: "끝",
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 2, contextBreakdown: BREAKDOWN },
      costKind: "api",
    });
    await until(() => signals(h, run.runId).includes("gateway_final"), "final");
    const usage = runEvents(h, run.runId).find((e) => e.type === "CUSTOM" && e.name === "dodok.usage");
    expect(usage && "value" in usage ? usage.value : undefined).toMatchObject({
      inputTokens: 1,
      outputTokens: 2,
      contextBreakdown: BREAKDOWN,
    });
  });

  it("breakdown-only usage is stored — 토큰·비용 없이 세부만 와도 dodok.usage 를 낸다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const run = await startRun(h, r);
    r.send("run.final", {
      runId: run.runId,
      text: "끝",
      stopReason: "end_turn",
      usage: { contextBreakdown: BREAKDOWN },
      costKind: "subscription_estimate",
    });
    await until(() => signals(h, run.runId).includes("gateway_final"), "final");
    const usage = runEvents(h, run.runId).find((e) => e.type === "CUSTOM" && e.name === "dodok.usage");
    expect(usage && "value" in usage ? usage.value : undefined).toMatchObject({
      contextBreakdown: BREAKDOWN,
    });
  });

  it("run.final 은 최종 답을 메시지로 만들고 dodok.usage 와 종료 신호를 낸다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    const { runId } = input;
    r.send("run.final", {
      runId,
      text: "다 돌렸습니다",
      stopReason: "end_turn",
      usage: { inputTokens: 120, outputTokens: 30 },
      costUsd: 0.12,
      costKind: "subscription_estimate",
    });
    await until(() => signals(h, runId).includes("gateway_final"), "final");
    expect(h.outbound).toHaveLength(1);
    expect(h.outbound[0]).toMatchObject({
      conversationId: CH,
      agentId: "coder",
      sessionKey: input.sessionKey,
      runId,
      replyToInboundId: input.message.id,
      text: "다 돌렸습니다",
      attachmentIds: [],
    });
    expect(h.outbound[0]?.threadId).toBeUndefined();
    expect(runEvents(h, runId)).toContainEqual({
      type: "CUSTOM",
      runId,
      name: "dodok.usage",
      value: {
        inputTokens: 120,
        outputTokens: 30,
        costUsd: 0.12,
        costKind: "subscription_estimate",
        model: "sonnet",
      },
    });
    // 정본이 저장된 뒤에 종료를 알린다 — 오케스트레이터가 finalizing 을 거치지 않고 끝낸다
    const final = h.events.find((e) => e.kind === "run_signal" && e.signal.kind === "gateway_final");
    expect(final).toEqual({
      kind: "run_signal",
      runId,
      connectionId: RUNNER_A_CONNECTION,
      signal: { kind: "gateway_final" },
    });
    expect(h.events.some((e) => e.kind === "canonical")).toBe(false);
  });

  it("최종 답 저장이 실패하면 스냅숏을 실은 종료 신호로 넘긴다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    h.failOutbound(true);
    r.send("run.final", { runId, text: "답", stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, runId).includes("gateway_final"), "final");
    const final = h.events.find((e) => e.kind === "run_signal" && e.signal.kind === "gateway_final");
    expect(final).toEqual({
      kind: "run_signal",
      runId,
      connectionId: RUNNER_A_CONNECTION,
      signal: { kind: "gateway_final" },
      snapshotText: "답",
    });
  });

  it("빈 최종 답은 메시지를 만들지 않는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    r.send("run.final", { runId, text: "  ", stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, runId).includes("gateway_final"), "final");
    expect(h.outbound).toHaveLength(0);
  });

  it("run.error 는 코드 그대로 RUN_ERROR 와 오류 신호가 된다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    r.send("run.error", { runId, code: "PROVIDER_AUTH", message: "not logged in" });
    await until(() => signals(h, runId).includes("gateway_error"), "error");
    expect(runEvents(h, runId)).toEqual([
      { type: "RUN_ERROR", runId, code: "PROVIDER_AUTH", message: "not logged in" },
    ]);
    expect(h.events).toContainEqual({
      kind: "run_signal",
      runId,
      connectionId: RUNNER_A_CONNECTION,
      signal: { kind: "gateway_error", code: "PROVIDER_AUTH", message: "not logged in" },
    });
  });

  it("abort 는 run.abort 를 보내고, 중지된 턴의 최종 답은 메시지 없이 중지 신호 한 번이 된다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    await h.adapter.abort(runId, sessionKey, null);
    await until(() => r.aborts.length === 1, "abort");
    expect(r.aborts).toEqual([{ runId }]);
    r.send("run.final", { runId, text: "", stopReason: "aborted", costUsd: 0.01, costKind: "api" });
    await until(() => signals(h, runId).length > 0, "stop signal");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.outbound).toHaveLength(0);
    expect(signals(h, runId)).toEqual(["gateway_aborted"]);
    expect(runEvents(h, runId)).toEqual([
      {
        type: "CUSTOM",
        runId,
        name: "dodok.usage",
        value: { costUsd: 0.01, costKind: "api", model: "sonnet" },
      },
      { type: "RUN_ABORTED", runId, by: "user" },
    ]);
  });

  /** 정의를 읽는 동안 붙들어 둔 send 하나 */
  async function heldSend() {
    const gate = gateOf();
    let hold = false;
    const h = await setup({ reading: () => (hold ? gate.promise : undefined) });
    const r = await readyRunner(h);
    const input = deliver();
    hold = true;
    const sent = h.adapter.send(input, {
      connectionId: RUNNER_A_CONNECTION,
      providerSessionId: randomUUID(),
    });
    sent.catch(() => {});
    return { h, r, input, sent, open: gate.resolve };
  }

  it("정의를 읽는 사이 중지하면 run.start 바로 뒤에 run.abort 를 보낸다", async () => {
    const { h, r, input, sent, open } = await heldSend();
    await h.adapter.abort(input.runId, input.sessionKey, null);
    open();
    expect(await sent).toMatchObject({ admission: "dispatch" });
    await until(() => r.aborts.length === 1, "abort");
    expect(r.runStarts.map((p) => p.deliver.runId)).toEqual([input.runId]);
    expect(r.aborts).toEqual([{ runId: input.runId }]);
  });

  it("정의를 읽는 사이 러너가 끊기면 보내지 않고 ADAPTER_UNAVAILABLE", async () => {
    const { h, r, sent, open } = await heldSend();
    r.close();
    await until(() => h.adapter.status().runners.connected === 0, "runner gone");
    open();
    await expect(sent).rejects.toMatchObject({ code: "ADAPTER_UNAVAILABLE" });
    expect(r.runStarts).toEqual([]);
  });

  it("서버가 중지한 런이면 stopReason 이 무엇이든 중간 답을 올리지 않는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    await h.adapter.abort(runId, sessionKey, null);
    r.send("run.final", { runId, text: "중간까지", stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, runId).length > 0, "stop signal");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.outbound).toHaveLength(0);
    expect(signals(h, runId)).toEqual(["gateway_aborted"]);
    expect(runEvents(h, runId).filter((e) => e.type === "RUN_ABORTED")).toEqual([
      { type: "RUN_ABORTED", runId, by: "user" },
    ]);
  });

  it("서버 abort 없이 러너 쪽에서 중지된 턴(aborted final)도 메시지 없이 중지 신호 한 번이다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    r.send("run.final", { runId, text: "중간까지", stopReason: "aborted", costKind: "api" });
    await until(() => signals(h, runId).length > 0, "stop signal");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.outbound).toHaveLength(0);
    expect(signals(h, runId)).toEqual(["gateway_aborted"]);
    expect(runEvents(h, runId).filter((e) => e.type === "RUN_ABORTED")).toEqual([
      { type: "RUN_ABORTED", runId, by: "user" },
    ]);
  });

  it("러너를 끄느라 멈춘 턴(runner_shutdown final)은 중지가 아니라 ADAPTER_UNAVAILABLE 오류로 닫는다 — 채널에 「다시 실행」이 뜨게", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    r.send("run.final", {
      runId,
      text: "중간까지",
      stopReason: "runner_shutdown",
      costUsd: 0.01,
      costKind: "api",
    });
    await until(() => signals(h, runId).length > 0, "stop signal");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.outbound).toHaveLength(0);
    expect(signals(h, runId)).toEqual(["gateway_error"]);
    expect(runEvents(h, runId)).toEqual([
      {
        type: "CUSTOM",
        runId,
        name: "dodok.usage",
        value: { costUsd: 0.01, costKind: "api", model: "sonnet" },
      },
      { type: "RUN_ERROR", runId, code: "ADAPTER_UNAVAILABLE", message: "runner stopped" },
    ]);
    expect(h.events).toContainEqual({
      kind: "run_signal",
      runId,
      connectionId: RUNNER_A_CONNECTION,
      signal: { kind: "gateway_error", code: "ADAPTER_UNAVAILABLE", message: "runner stopped" },
    });
  });

  it("서버가 먼저 중지한 런은 러너가 꺼지며 runner_shutdown 으로 닫아도 사람 중지 그대로다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    await h.adapter.abort(runId, sessionKey, null);
    r.send("run.final", {
      runId,
      text: "",
      stopReason: "runner_shutdown",
      costKind: "subscription_estimate",
    });
    await until(() => signals(h, runId).length > 0, "stop signal");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(signals(h, runId)).toEqual(["gateway_aborted"]);
    expect(runEvents(h, runId)).toEqual([{ type: "RUN_ABORTED", runId, by: "user" }]);
  });

  it("최종 답이 10만 자를 넘으면 코드 포인트 경계로 잘라 꼬리를 붙인다 — 저장 상한에 걸려 답이 사라지지 않게 [최종 리뷰 M1]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    // 자르는 자리에 서로게이트 쌍이 걸치게 — 반쪽이 남으면 안 된다
    const long = "가".repeat(99_980) + "😀".repeat(20);
    r.send("run.final", { runId, text: long, stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, runId).includes("gateway_final"), "final");
    const text = h.outbound[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(100_000);
    expect(text.endsWith("(길어서 잘렸습니다)")).toBe(true);
    expect(text.startsWith("가".repeat(99_980))).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)).toBe(false);
    expect(OutboundMessage.safeParse(h.outbound[0]).success).toBe(true);
  });

  it("10만 자 딱 맞는 최종 답은 그대로, 넘는 답의 저장 실패 스냅숏도 잘린 글이다 [최종 리뷰 M1]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const first = await startRun(h, r);
    const exact = "a".repeat(100_000);
    r.send("run.final", { runId: first.runId, text: exact, stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, first.runId).includes("gateway_final"), "final");
    expect(h.outbound[0]?.text).toBe(exact);

    const second = await startRun(h, r, { channelId: CH2, sessionKey: dodokSessionKey("coder", CH2) });
    h.failOutbound(true);
    r.send("run.final", {
      runId: second.runId,
      text: "b".repeat(100_001),
      stopReason: "end_turn",
      costKind: "api",
    });
    await until(() => signals(h, second.runId).includes("gateway_final"), "final");
    const snapshot = h.events.find(
      (e) => e.kind === "run_signal" && e.runId === second.runId && e.signal.kind === "gateway_final",
    );
    const snapshotText = snapshot?.kind === "run_signal" ? (snapshot.snapshotText ?? "") : "";
    expect(snapshotText.length).toBeLessThanOrEqual(100_000);
    expect(snapshotText.endsWith("(길어서 잘렸습니다)")).toBe(true);
  });

  it("비용·토큰이 하나도 없는 최종(대기열에서 중지된 런)은 dodok.usage 를 내지 않는다 — 환산 표시가 켜지지 않게 [최종 리뷰 M2]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    // 러너 abortedFinal() 그대로 — init 을 못 봐 costKind 는 subscription_estimate 기본값
    r.send("run.final", { runId, text: "", stopReason: "aborted", costKind: "subscription_estimate" });
    await until(() => signals(h, runId).length > 0, "stop signal");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runEvents(h, runId)).toEqual([{ type: "RUN_ABORTED", runId, by: "user" }]);
  });

  it("토큰만 있어도 dodok.usage 를 낸다 [최종 리뷰 M2]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    r.send("run.final", {
      runId,
      text: "",
      stopReason: "aborted",
      usage: { inputTokens: 5 },
      costKind: "api",
    });
    await until(() => signals(h, runId).length > 0, "stop signal");
    expect(runEvents(h, runId)).toContainEqual({
      type: "CUSTOM",
      runId,
      name: "dodok.usage",
      value: { inputTokens: 5, costKind: "api", model: "sonnet" },
    });
  });

  it("outbound.post 의 outboundId 는 runner-post: 접두사여야 한다 — 최종 답 runner-final:<runId> 를 선점하지 못하게 [최종 리뷰 M4]", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    const post = {
      conversationId: CH,
      agentId: "coder",
      sessionKey,
      runId,
      text: "중간",
      ts: "2026-09-27T00:00:01.000Z",
    };
    for (const outboundId of [`runner-final:${runId}`, "post-1", randomUUID(), "runner-post:"])
      expect(await r.post({ ...post, outboundId })).toMatchObject({ ok: false, code: "VALIDATION" });
    expect(h.outbound).toEqual([]);
    expect(await r.post({ ...post, outboundId: `runner-post:${randomUUID()}` })).toMatchObject({ ok: true });
    r.send("run.final", { runId, text: "최종", stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, runId).includes("gateway_final"), "final");
    expect(h.outbound.map((m) => m.outboundId)).toEqual([
      expect.stringMatching(/^runner-post:/),
      `runner-final:${runId}`,
    ]);
  });

  it("outbound.post 는 onOutbound 로 메시지를 만들고 messageId 로 답한다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    const post = {
      outboundId: "runner-post:1",
      conversationId: CH,
      agentId: "coder",
      sessionKey,
      runId,
      text: "중간 보고",
      ts: "2026-09-27T00:00:01.000Z",
    };
    const ack = await r.post(post);
    expect(ack).toMatchObject({ ok: true });
    expect(h.outbound).toEqual([{ ...post, attachmentIds: [] }]);
    // 다른 에이전트 이름으로는 못 쓴다
    const denied = await r.post({
      ...post,
      outboundId: "runner-post:2",
      agentId: "writer",
      sessionKey: dodokSessionKey("writer", CH),
    });
    expect(denied).toMatchObject({ ok: false, code: "FORBIDDEN" });
    const invalid = await r.post({ text: "x" });
    expect(invalid).toMatchObject({ ok: false, code: "VALIDATION" });
    expect(h.outbound).toHaveLength(1);
  });
});

describe("outbound.post 는 그 러너의 열린 런에 묶인다", () => {
  function postFor(input: InboundDeliver, over: Record<string, unknown> = {}) {
    return {
      outboundId: `runner-post:${randomUUID()}`,
      conversationId: input.conversationId,
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      runId: input.runId,
      text: "중간 보고",
      ts: "2026-09-27T00:00:01.000Z",
      ...over,
    };
  }

  async function expectDenied(h: Harness, r: FakeRunner, post: object) {
    expect(await r.post(post)).toMatchObject({ ok: false, code: "FORBIDDEN" });
  }

  it("런의 대화·에이전트·세션 키·스레드·runId 중 하나라도 다르면 거절하고 저장하지 않는다", async () => {
    const h = await setup();
    const r = await readyRunner(h, TOKEN_A);
    const input = await startRun(h, r);
    const root = randomUUID();
    const { runId: _runId, ...withoutRunId } = postFor(input);
    const variants: object[] = [
      // PROBE-1: 다른 대화
      postFor(input, { conversationId: CH2 }),
      // PROBE-3: 같은 러너가 맡은 다른 에이전트 이름
      postFor(input, { agentId: "fin" }),
      postFor(input, { sessionKey: dodokSessionKey("coder", CH, root) }),
      postFor(input, { threadId: root }),
      postFor(input, { runId: randomUUID() }),
      withoutRunId,
    ];
    const warnsBefore = h.logs.filter((l) => l.level === "warn").length;
    for (const post of variants) await expectDenied(h, r, post);
    expect(h.outbound).toHaveLength(0);
    expect(h.logs.filter((l) => l.level === "warn").length - warnsBefore).toBe(variants.length);
    // 모든 값이 런과 같으면 받는다
    expect(await r.post(postFor(input))).toMatchObject({ ok: true });
    expect(h.outbound).toHaveLength(1);
  });

  it("DM 런의 post 는 그 DM 세션으로만 — 일반 채널 대화·키로는 거절(대상 인자가 없어 런의 대화 그대로 쓴다)", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const input = await startRun(h, r, {
      channelId: CH2,
      conversationId: CH2,
      sessionKey: dodokSessionKey("coder", CH2),
      dm: { ownerHandle: "mia" },
    });
    await expectDenied(
      h,
      r,
      postFor(input, { conversationId: CH, sessionKey: dodokSessionKey("coder", CH) }),
    );
    expect(h.outbound).toHaveLength(0);
    expect(await r.post(postFor(input))).toMatchObject({ ok: true });
    expect(h.outbound).toEqual([expect.objectContaining({ conversationId: CH2 })]);
  });

  it("스레드 런은 그 스레드 id 를 실어야 받는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const root = randomUUID();
    const input = await startRun(h, r, { threadId: root, sessionKey: dodokSessionKey("coder", CH, root) });
    // postFor 는 threadId 를 싣지 않는다
    await expectDenied(h, r, postFor(input));
    expect(await r.post(postFor(input, { threadId: root }))).toMatchObject({ ok: true });
    expect(h.outbound).toHaveLength(1);
  });

  it("다른 러너의 살아 있는 런 id 로는 그 런의 값을 모두 맞춰도 못 쓴다", async () => {
    const h = await setup();
    const a = await readyRunner(h, TOKEN_A);
    const b = await readyRunner(h, TOKEN_B);
    const theirs = await startRun(h, b, { agentId: "fin" });
    await expectDenied(h, a, postFor(theirs));
    expect(h.outbound).toHaveLength(0);
  });

  it("PROBE-2: 끝난 런 id 로는 못 쓴다 — 자기 런이든 남의 런이든", async () => {
    const h = await setup();
    const a = await readyRunner(h, TOKEN_A);
    const b = await readyRunner(h, TOKEN_B);
    const mine = await startRun(h, a);
    const theirs = await startRun(h, b, { agentId: "fin" });
    a.send("run.final", { runId: mine.runId, text: "", stopReason: "end_turn", costKind: "api" });
    b.send("run.final", { runId: theirs.runId, text: "", stopReason: "end_turn", costKind: "api" });
    await until(
      () =>
        signals(h, mine.runId).includes("gateway_final") &&
        signals(h, theirs.runId).includes("gateway_final"),
      "finals",
    );
    await expectDenied(h, a, postFor(mine));
    await expectDenied(h, a, postFor(mine, { runId: theirs.runId }));
    expect(h.outbound).toHaveLength(0);
  });

  it("중지한 런에는 못 쓴다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    await h.adapter.abort(input.runId, input.sessionKey, null);
    await expectDenied(h, r, postFor(input));
    expect(h.outbound).toHaveLength(0);
  });
});

describe("승인", () => {
  async function requestApproval(
    h: Harness,
    r: FakeRunner,
    runId: string,
    sessionKey: string,
    canAllowAlways = true,
    extra: { args?: string } = {},
  ) {
    r.send("approval.requested", {
      providerApprovalId: "perm-1",
      runId,
      sessionKey,
      toolCallId: "toolu_9",
      toolName: "Write",
      summary: "src/a.ts",
      ...extra,
      canAllowAlways,
    });
    await until(() => approvals(h).length === 1, "approval");
    return approvals(h)[0] as ProviderApproval;
  }

  it("요청은 pending 승인이 되고 allow-always 결정은 러너로 간다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    const pending = await requestApproval(h, r, runId, sessionKey);
    expect(pending).toMatchObject({
      kind: "tool",
      sessionKey,
      providerAgentId: "coder",
      conversationId: CH,
      toolCallId: "toolu_9",
      toolName: "Write",
      title: "Write",
      detail: "src/a.ts",
      severity: "warning",
      allowedDecisions: ["allow-once", "allow-always", "deny"],
      status: "pending",
      createdAt: "2026-09-27T00:00:00.000Z",
      expiresAt: "2026-09-27T00:10:00.000Z",
    });
    expect(pending.providerApprovalId).not.toBe("perm-1");
    const resolved = await h.adapter.resolveApproval(
      pending.providerApprovalId,
      "tool",
      "allow-always",
      RUNNER_A_CONNECTION,
    );
    expect(resolved).toMatchObject({ status: "allowed", decision: "allow-always", reason: "user" });
    await until(() => r.resolves.length === 1, "resolve");
    expect(r.resolves).toEqual([{ providerApprovalId: "perm-1", decision: "allow-always" }]);
  });

  it("args 가 있으면(새 러너) description 은 요약·detail 은 입력 전체, 없으면(옛 러너) detail 이 요약", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    const args = '{"file_path":"src/a.ts","content":"x"}';
    const full = await requestApproval(h, r, runId, sessionKey, true, { args });
    expect(full).toMatchObject({ description: "src/a.ts", detail: args });
    const old = await startRun(h, r);
    r.send("approval.requested", {
      providerApprovalId: "perm-2",
      runId: old.runId,
      sessionKey: old.sessionKey,
      toolCallId: "toolu_10",
      toolName: "Write",
      summary: "src/b.ts",
      canAllowAlways: false,
    });
    await until(() => approvals(h).length === 2, "approval 2");
    const legacy = approvals(h)[1] as ProviderApproval;
    expect(legacy.detail).toBe("src/b.ts");
    expect(legacy).not.toHaveProperty("description");
  });

  it("항상 허용을 못 하는 도구는 결정 둘만 보인다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    const pending = await requestApproval(h, r, runId, sessionKey, false);
    expect(pending.allowedDecisions).toEqual(["allow-once", "deny"]);
    const error = await rejection(
      h.adapter.resolveApproval(pending.providerApprovalId, "tool", "allow-always", RUNNER_A_CONNECTION),
    );
    expect(error.code).toBe("VALIDATION");
  });

  it("10분 동안 결정이 없으면 러너에 deny 를 보내고 만료로 닫으며, 뒤늦은 결정은 EXPIRED", async () => {
    expect(RUNNER_APPROVAL_TTL_MS).toBe(600_000);
    const h = await setup({ fakeTimers: true });
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    const pending = await requestApproval(h, r, runId, sessionKey);
    await vi.advanceTimersByTimeAsync(RUNNER_APPROVAL_TTL_MS - 100);
    expect(r.resolves).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    await until(() => r.resolves.length === 1, "expiry deny");
    expect(r.resolves).toEqual([{ providerApprovalId: "perm-1", decision: "deny", reason: "expired" }]);
    expect(approvals(h).at(-1)).toMatchObject({
      providerApprovalId: pending.providerApprovalId,
      status: "expired",
      decision: "deny",
      reason: "timeout",
    });
    const error = await rejection(
      h.adapter.resolveApproval(pending.providerApprovalId, "tool", "allow-once", RUNNER_A_CONNECTION),
    );
    expect(error.code).toBe("EXPIRED");
    expect(r.resolves).toHaveLength(1);
  });

  it("approval.withdrawn 은 같은 승인을 철회로 닫는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    const pending = await requestApproval(h, r, runId, sessionKey);
    r.send("approval.withdrawn", { providerApprovalId: "perm-1" });
    await until(() => approvals(h).length === 2, "withdrawn");
    expect(approvals(h)[1]).toMatchObject({
      providerApprovalId: pending.providerApprovalId,
      status: "cancelled",
      reason: "run-aborted",
    });
  });

  it("다른 세션 키로 온 승인 요청은 버린다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    r.send("approval.requested", {
      providerApprovalId: "perm-x",
      runId,
      sessionKey: dodokSessionKey("coder", randomUUID()),
      toolCallId: "t",
      toolName: "Bash",
      summary: "rm",
      canAllowAlways: false,
    });
    r.send("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName: "after" } });
    await until(() => runEvents(h, runId).length === 1, "after");
    expect(approvals(h)).toEqual([]);
  });

  it("중지한 런의 승인 요청은 카드로 만들지 않고 warn 한다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    await h.adapter.abort(runId, sessionKey, null);
    r.send("approval.requested", {
      providerApprovalId: "perm-late",
      runId,
      sessionKey,
      toolCallId: "t",
      toolName: "Bash",
      summary: "rm",
      canAllowAlways: false,
    });
    const dropped = () => h.logs.filter((l) => l.msg === "runner approval for an aborted run — dropped");
    await until(() => dropped().length === 1, "warn");
    expect(approvals(h)).toEqual([]);
  });

  it("같은 토큰으로 다시 붙은 러너가 옛 승인의 id 를 다시 쓰면 버리고 warn 한다", async () => {
    const h = await setup();
    const first = await readyRunner(h);
    const one = await startRun(h, first);
    await requestApproval(h, first, one.runId, one.sessionKey);
    const second = await readyRunner(h);
    await waitDisconnect(first);
    const two = await startRun(h, second);
    second.send("approval.requested", {
      providerApprovalId: "perm-1",
      runId: two.runId,
      sessionKey: two.sessionKey,
      toolCallId: "toolu_10",
      toolName: "Write",
      summary: "src/b.ts",
      canAllowAlways: true,
    });
    const dropped = () => h.logs.filter((l) => l.msg === "runner approval id already used — dropped");
    await until(() => dropped().length === 1, "warn");
    expect(dropped()[0]?.obj).toMatchObject({ runId: two.runId, providerApprovalId: "perm-1" });
    expect(approvals(h).filter((a) => a.status === "pending")).toHaveLength(1);
  });
});

describe("mayReadAttachment — 러너 토큰의 첨부 읽기 범위(조율자 판정 R5)", () => {
  const TOKEN_A_ID = TOKENS[TOKEN_A]?.tokenId ?? "";
  const TOKEN_B_ID = TOKENS[TOKEN_B]?.tokenId ?? "";
  function image(): InboundDeliver["message"]["attachments"][number] {
    const id = randomUUID();
    return { id, kind: "image", url: artifactUrl(id), name: "shot.png", mime: "image/png", size: 73 };
  }
  function withAttachments(...list: ReturnType<typeof image>[]): Partial<InboundDeliver> {
    const base = deliver();
    return { message: { ...base.message, attachments: list } };
  }

  it("그 토큰의 러너에 열린 런의 deliver 첨부만 true — 다른 토큰·다른 첨부는 false", async () => {
    const h = await setup();
    const a = await readyRunner(h, TOKEN_A);
    await readyRunner(h, TOKEN_B);
    const [shot, other] = [image(), image()];
    await startRun(h, a, withAttachments(shot));
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, shot.id)).toBe(true);
    expect(h.adapter.mayReadAttachment(TOKEN_B_ID, shot.id)).toBe(false);
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, other.id)).toBe(false);
  });

  it("사람이 중지한 런은 러너의 run.final 을 기다리지 않고 곧바로 false", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const shot = image();
    const { runId, sessionKey } = await startRun(h, r, withAttachments(shot));
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, shot.id)).toBe(true);
    await h.adapter.abort(runId, sessionKey, null);
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, shot.id)).toBe(false);
  });

  it("런이 run.final·run.error·끊김으로 닫히면 false", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const [f, e, d] = [image(), image(), image()];
    const finalRun = await startRun(h, r, withAttachments(f));
    const errorRun = await startRun(h, r, withAttachments(e));
    await startRun(h, r, withAttachments(d));
    for (const x of [f, e, d]) expect(h.adapter.mayReadAttachment(TOKEN_A_ID, x.id)).toBe(true);

    r.send("run.final", { runId: finalRun.runId, text: "", stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, finalRun.runId).includes("gateway_final"), "final");
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, f.id)).toBe(false);

    r.send("run.error", { runId: errorRun.runId, code: "INTERNAL", message: "boom" });
    await until(() => signals(h, errorRun.runId).includes("gateway_error"), "error");
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, e.id)).toBe(false);
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, d.id)).toBe(true);

    r.close();
    await until(() => !h.adapter.mayReadAttachment(TOKEN_A_ID, d.id), "disconnect closes the run");
  });

  it("drop 으로 받은 런·forgetRun 한 런의 첨부도 false", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const [dropped, forgotten] = [image(), image()];
    r.onRunStart = (start) => ({ runId: start.deliver.runId, admission: "drop" });
    await h.adapter.send(deliver(withAttachments(dropped)), {
      connectionId: RUNNER_A_CONNECTION,
      providerSessionId: SESSION_ID,
    });
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, dropped.id)).toBe(false);
    r.onRunStart = (start) => ({ runId: start.deliver.runId, admission: "dispatch" });
    const run = await startRun(h, r, withAttachments(forgotten));
    h.adapter.forgetRun?.(run.runId);
    expect(h.adapter.mayReadAttachment(TOKEN_A_ID, forgotten.id)).toBe(false);
  });
});

describe("러너 끊김", () => {
  it("런 도중 끊기면 그 런은 ADAPTER_UNAVAILABLE, 떠 있던 승인은 철회, 뒤 결정은 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    r.send("approval.requested", {
      providerApprovalId: "perm-1",
      runId,
      sessionKey,
      toolCallId: "toolu_1",
      toolName: "Bash",
      summary: "npm test",
      canAllowAlways: true,
    });
    await until(() => approvals(h).length === 1, "approval");
    const id = approvals(h)[0]?.providerApprovalId ?? "";
    h.events.length = 0;
    r.close();
    await until(() => signals(h, runId).includes("gateway_error"), "run closed");
    expect(runEvents(h, runId)).toEqual([
      { type: "RUN_ERROR", runId, code: "ADAPTER_UNAVAILABLE", message: "runner disconnected" },
    ]);
    expect(h.events).toContainEqual({
      kind: "run_signal",
      runId,
      connectionId: RUNNER_A_CONNECTION,
      signal: { kind: "gateway_error", code: "ADAPTER_UNAVAILABLE", message: "runner disconnected" },
    });
    expect(approvals(h)).toEqual([expect.objectContaining({ providerApprovalId: id, status: "cancelled" })]);
    expect(h.events).toContainEqual(
      expect.objectContaining({
        kind: "status",
        status: { provider: "runner", runners: { connected: 0, tokens: 2 } },
      }),
    );
    expect(h.events.some((e) => e.kind === "setup")).toBe(true);
    const error = await rejection(h.adapter.resolveApproval(id, "tool", "allow-once", RUNNER_A_CONNECTION));
    expect(error.code).toBe("ADAPTER_UNAVAILABLE");
  });
});

describe("나머지 계약", () => {
  it("능력·채널 설정", async () => {
    const h = await setup();
    expect(h.adapter.provider).toBe("runner");
    // 러너는 에이전트를 알리지 않는다(러너 일반화 계획 판정 PR9)
    expect(h.adapter.capabilities()).toEqual({
      agentsList: false,
      configSet: true,
      promptEveryRun: true,
      serverSessionIds: true,
    });
    expect(await h.adapter.syncChannelConfig(CH, { systemPrompt: "x" }, RUNNER_A_CONNECTION)).toEqual({
      applied: "live",
    });
    expect(h.adapter.sessionKeyFor("coder", CH)).toBe(dodokSessionKey("coder", CH));
    expect(h.adapter.status()).toEqual({ provider: "runner", runners: { connected: 0, tokens: 2 } });
  });
});

describe("러너 프레임 속도 제한 — 소켓마다 버킷, 넘치면 버리고 주소별 1분에 한 번 warn·onLimited", () => {
  const limitWarns = (h: Harness) => h.logs.filter((l) => l.msg === "runner frames rate limited — dropped");

  it("run.event 가 events 버킷을 넘기면 버리고, warn·onLimited 는 1분에 한 번 버린 수와 함께", async () => {
    const h = await setup({ frames: { events: 2, control: 100 } });
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    for (const stepName of ["a", "b", "c", "d"])
      r.send("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName } });
    await until(() => h.limited.length === 1, "onLimited");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runEvents(h, runId)).toEqual([
      { type: "STEP_STARTED", runId, stepName: "a" },
      { type: "STEP_STARTED", runId, stepName: "b" },
    ]);
    expect(h.limited).toEqual([["127.0.0.1", "run.event", 1]]);
    expect(limitWarns(h)).toHaveLength(1);
    expect(limitWarns(h)[0]?.obj).toMatchObject({ address: "127.0.0.1", frame: "run.event", dropped: 1 });

    h.setNow(Date.parse("2026-09-27T00:01:00.000Z"));
    r.send("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName: "e" } });
    await until(() => h.limited.length === 2, "second onLimited");
    // 앞 창에서 말없이 버린 d 까지 센다
    expect(h.limited[1]).toEqual(["127.0.0.1", "run.event", 2]);
    expect(limitWarns(h)).toHaveLength(2);
  });

  it("control 버킷이 비면 outbound.post 는 저장하지 않고 RATE_LIMITED 로 답한다 — run.event 는 제 버킷이라 그대로 흐른다", async () => {
    // hello 가 control 하나를 쓴다
    const h = await setup({ frames: { events: 100, control: 1 } });
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    const ack = await r.post({
      outboundId: `runner-post:${randomUUID()}`,
      conversationId: input.conversationId,
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      runId: input.runId,
      text: "중간 보고",
      ts: "2026-09-27T00:00:01.000Z",
    });
    expect(ack).toMatchObject({ ok: false, code: "RATE_LIMITED" });
    expect(h.outbound).toHaveLength(0);
    r.send("run.event", {
      runId: input.runId,
      event: { type: "STEP_STARTED", runId: input.runId, stepName: "x" },
    });
    await until(() => runEvents(h, input.runId).length === 1, "event");
    expect(h.limited).toEqual([["127.0.0.1", "outbound.post", 1]]);
  });

  /** hello 가 control 하나를 쓰고 넘친 outbound.post 로 control 이 빈 것을 확인한 러너와 그 런 */
  async function drainedControl(h: Harness) {
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    const ack = await r.post({
      outboundId: `runner-post:${randomUUID()}`,
      conversationId: input.conversationId,
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      runId: input.runId,
      text: "중간 보고",
      ts: "2026-09-27T00:00:01.000Z",
    });
    expect(ack).toMatchObject({ ok: false, code: "RATE_LIMITED" });
    return { r, ...input };
  }
  const approvalFrame = (runId: string, sessionKey: string, providerApprovalId: string) => ({
    providerApprovalId,
    runId,
    sessionKey,
    toolCallId: `toolu_${providerApprovalId}`,
    toolName: "Write",
    summary: "src/a.ts",
    canAllowAlways: false,
  });

  it("control 이 빈 뒤에도 열린 런을 가리키는 approval.requested·approval.withdrawn·run.final 은 버킷을 거치지 않는다 — 런이 runMs 까지 매달리지 않는다", async () => {
    const h = await setup({ frames: { events: 100, control: 1 } });
    const { r, runId, sessionKey } = await drainedControl(h);
    r.send("approval.requested", approvalFrame(runId, sessionKey, "perm-1"));
    await until(() => approvals(h).length === 1, "approval");
    expect(approvals(h)[0]).toMatchObject({ status: "pending", toolName: "Write" });
    r.send("approval.withdrawn", { providerApprovalId: "perm-1" });
    await until(() => approvals(h).length === 2, "withdrawn");
    expect(approvals(h)[1]).toMatchObject({ status: "cancelled" });
    r.send("run.final", { runId, text: "끝", stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, runId).includes("gateway_final"), "final");
    expect(h.outbound.map((m) => m.text)).toEqual(["끝"]);
    expect(h.limited).toEqual([["127.0.0.1", "outbound.post", 1]]);
  });

  it("control 이 빈 뒤에도 열린 런의 run.error 는 런을 닫는다", async () => {
    const h = await setup({ frames: { events: 100, control: 1 } });
    const { r, runId } = await drainedControl(h);
    r.send("run.error", { runId, code: "INTERNAL", message: "boom" });
    await until(() => signals(h, runId).includes("gateway_error"), "error");
    expect(h.limited).toEqual([["127.0.0.1", "outbound.post", 1]]);
  });

  it("열린 런·기다리는 승인을 가리키지 않는 종결·승인 프레임은 control 버킷을 센다", async () => {
    const h = await setup({ frames: { events: 100, control: 1 } });
    const { r, runId, sessionKey } = await drainedControl(h);
    const minute = (n: number) => h.setNow(Date.parse("2026-09-27T00:00:00.000Z") + n * 60_000);
    minute(1);
    r.send("run.final", { runId: randomUUID(), text: "끝", stopReason: "end_turn", costKind: "api" });
    await until(() => h.limited.length === 2, "run.final limited");
    minute(2);
    r.send("run.error", { runId: randomUUID(), code: "INTERNAL", message: "boom" });
    await until(() => h.limited.length === 3, "run.error limited");
    minute(3);
    r.send("approval.withdrawn", { providerApprovalId: "nothing" });
    await until(() => h.limited.length === 4, "withdrawn limited");
    minute(4);
    r.send("approval.requested", approvalFrame(randomUUID(), sessionKey, "perm-x"));
    await until(() => h.limited.length === 5, "requested limited");
    // 이미 쓴 id 를 되풀이하는 요청도 버킷을 센다 — 버킷 밖이면 되풀이마다 warn 줄이 생긴다
    r.send("approval.requested", approvalFrame(runId, sessionKey, "perm-1"));
    await until(() => approvals(h).length === 1, "approval");
    minute(5);
    r.send("approval.requested", approvalFrame(runId, sessionKey, "perm-1"));
    await until(() => h.limited.length === 6, "duplicate limited");
    // 서버가 중지한 런의 새 요청도 — 처리가 카드 없이 버리고 warn 한다
    await h.adapter.abort(runId, sessionKey, null);
    minute(6);
    r.send("approval.requested", approvalFrame(runId, sessionKey, "perm-2"));
    await until(() => h.limited.length === 7, "aborted run limited");
    expect(h.limited.map(([, frame]) => frame)).toEqual([
      "outbound.post",
      "run.final",
      "run.error",
      "approval.withdrawn",
      "approval.requested",
      "approval.requested",
      "approval.requested",
    ]);
    expect(
      approvals(h)
        .filter((a) => a.status === "pending")
        .map((a) => a.toolCallId),
    ).toEqual(["toolu_perm-1"]);
  });

  it(`한 런이 버킷 밖으로 받은 승인 요청이 ${RUN_FREE_APPROVALS}개면 그다음 approval.requested 는 control 버킷을 센다`, async () => {
    const h = await setup({ frames: { events: 100, control: 1 } });
    const { r, runId, sessionKey } = await drainedControl(h);
    h.setNow(Date.parse("2026-09-27T00:01:00.000Z"));
    for (let i = 0; i <= RUN_FREE_APPROVALS; i++)
      r.send("approval.requested", approvalFrame(runId, sessionKey, `perm-${i}`));
    await until(() => h.limited.length === 2, "limited");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(approvals(h)).toHaveLength(RUN_FREE_APPROVALS);
    expect(h.limited[1]).toEqual(["127.0.0.1", "approval.requested", 1]);
  });

  it(`버킷 밖 승인 요청은 런마다 누계 ${RUN_FREE_APPROVALS}개 — 요청·철회를 되풀이해도 그다음 요청은 control 버킷을 센다`, async () => {
    const h = await setup({ frames: { events: 100, control: 1 } });
    const { r, runId, sessionKey } = await drainedControl(h);
    h.setNow(Date.parse("2026-09-27T00:01:00.000Z"));
    for (let i = 0; i < RUN_FREE_APPROVALS; i++) {
      r.send("approval.requested", approvalFrame(runId, sessionKey, `cyc-${i}`));
      r.send("approval.withdrawn", { providerApprovalId: `cyc-${i}` });
    }
    r.send("approval.requested", approvalFrame(runId, sessionKey, `cyc-${RUN_FREE_APPROVALS}`));
    await until(() => h.limited.length === 2, "limited");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(approvals(h)).toHaveLength(RUN_FREE_APPROVALS * 2);
    expect(approvals(h).filter((a) => a.status === "pending")).toHaveLength(RUN_FREE_APPROVALS);
    expect(h.limited[1]).toEqual(["127.0.0.1", "approval.requested", 1]);
  });

  it(`무효 승인 요청(세션 키 불일치·계약 위반)은 누계를 쓰지 않는다 — 그 뒤에도 유효한 요청 ${RUN_FREE_APPROVALS}개가 버킷 밖으로 통과한다`, async () => {
    const h = await setup({ frames: { events: 100, control: 1 } });
    const { r, runId, sessionKey } = await drainedControl(h);
    h.setNow(Date.parse("2026-09-27T00:01:00.000Z"));
    const otherKey = dodokSessionKey("coder", randomUUID());
    for (let i = 0; i < RUN_FREE_APPROVALS; i++) {
      r.send("approval.requested", {
        ...approvalFrame(runId, sessionKey, `bad-key-${i}`),
        sessionKey: otherKey,
      });
      const { toolName: _, ...noToolName } = approvalFrame(runId, sessionKey, `bad-shape-${i}`);
      r.send("approval.requested", noToolName);
    }
    for (let i = 0; i < RUN_FREE_APPROVALS; i++)
      r.send("approval.requested", approvalFrame(runId, sessionKey, `ok-${i}`));
    await until(() => approvals(h).length === RUN_FREE_APPROVALS, "valid approvals");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(approvals(h).map((a) => a.toolCallId)).toEqual(
      Array.from({ length: RUN_FREE_APPROVALS }, (_, i) => `toolu_ok-${i}`),
    );
  });

  it("열린 런을 가리켜도 처리기가 버릴 프레임(계약 위반·세션 키 불일치·모르는 오류 코드·끝난 승인의 철회)은 control 버킷을 센다", async () => {
    const h = await setup({ frames: { events: 100, control: 1 } });
    const { r, runId, sessionKey } = await drainedControl(h);
    const minute = (n: number) => h.setNow(Date.parse("2026-09-27T00:00:00.000Z") + n * 60_000);
    minute(1);
    // stopReason·costKind 가 없다
    r.send("run.final", { runId, text: "끝" });
    await until(() => h.limited.length === 2, "invalid run.final limited");
    minute(2);
    r.send("approval.requested", {
      ...approvalFrame(runId, sessionKey, "perm-1"),
      sessionKey: dodokSessionKey("coder", randomUUID()),
    });
    await until(() => h.limited.length === 3, "session mismatch limited");
    minute(3);
    r.send("run.error", { runId, code: "NOPE", message: "boom" });
    await until(() => h.limited.length === 4, "unknown code limited");
    minute(4);
    r.send("approval.withdrawn", { providerApprovalId: 7 });
    await until(() => h.limited.length === 5, "invalid withdrawn limited");
    minute(5);
    const { toolName: _, ...noToolName } = approvalFrame(runId, sessionKey, "perm-2");
    r.send("approval.requested", noToolName);
    await until(() => h.limited.length === 6, "invalid requested limited");
    // 끝난 승인의 철회는 기다리는 승인이 아니다
    r.send("approval.requested", approvalFrame(runId, sessionKey, "perm-3"));
    r.send("approval.withdrawn", { providerApprovalId: "perm-3" });
    await until(() => approvals(h).length === 2, "withdrawn");
    minute(6);
    r.send("approval.withdrawn", { providerApprovalId: "perm-3" });
    await until(() => h.limited.length === 7, "settled withdrawn limited");
    expect(h.limited.map(([, frame]) => frame)).toEqual([
      "outbound.post",
      "run.final",
      "approval.requested",
      "run.error",
      "approval.withdrawn",
      "approval.requested",
      "approval.withdrawn",
    ]);
    expect(approvals(h).map((a) => a.status)).toEqual(["pending", "cancelled"]);
    expect(signals(h, runId)).toEqual([]);
  });

  it("다른 러너의 열린 런을 가리키는 run.final·approval.requested 는 control 버킷을 센다", async () => {
    const h = await setup({ frames: { events: 100, control: 1 } });
    const b = await readyRunner(h, TOKEN_B);
    const other = await startRun(h, b, { agentId: "writer", sessionKey: dodokSessionKey("writer", CH) });
    const { r } = await drainedControl(h);
    const minute = (n: number) => h.setNow(Date.parse("2026-09-27T00:00:00.000Z") + n * 60_000);
    minute(1);
    r.send("run.final", { runId: other.runId, text: "끝", stopReason: "end_turn", costKind: "api" });
    await until(() => h.limited.length === 2, "run.final limited");
    minute(2);
    r.send("approval.requested", approvalFrame(other.runId, other.sessionKey, "perm-1"));
    await until(() => h.limited.length === 3, "approval.requested limited");
    expect(h.limited.map(([, frame]) => frame)).toEqual(["outbound.post", "run.final", "approval.requested"]);
    expect(signals(h, other.runId)).toEqual([]);
    expect(approvals(h)).toEqual([]);
  });

  it("버킷을 거치지 않는 프레임은 control 을 쓰지 않는다 — 그 뒤 outbound.post 가 통과한다", async () => {
    // hello 가 하나, 남은 하나를 post 가 쓴다
    const h = await setup({ frames: { events: 100, control: 2 } });
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    const second = await startRun(h, r);
    r.send("approval.requested", approvalFrame(input.runId, input.sessionKey, "perm-1"));
    r.send("approval.withdrawn", { providerApprovalId: "perm-1" });
    r.send("run.error", { runId: second.runId, code: "INTERNAL", message: "boom" });
    await until(() => signals(h, second.runId).includes("gateway_error"), "error");
    const ack = await r.post({
      outboundId: `runner-post:${randomUUID()}`,
      conversationId: input.conversationId,
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      runId: input.runId,
      text: "중간 보고",
      ts: "2026-09-27T00:00:01.000Z",
    });
    expect(ack).toMatchObject({ ok: true });
    expect(approvals(h).map((a) => a.status)).toEqual(["pending", "cancelled"]);
    expect(h.limited).toEqual([]);
  });

  it("control 버킷이 세는 프레임은 hello·outbound.post·control.call 과 처리기가 받아들이지 않을 종결·승인 프레임과 누계를 넘은 승인 요청, events 는 run.event 뿐", () => {
    expect(FRAME_BUCKET).toEqual({
      hello: "control",
      "run.session": "control",
      "run.model": "control",
      "run.event": "events",
      "run.final": "control",
      "run.error": "control",
      "outbound.post": "control",
      "outbound.surface": "control",
      "approval.requested": "control",
      "approval.withdrawn": "control",
      "control.call": "control",
      "tasks.update": "events",
      "subagent.events": "events",
      "run.followup": "control",
      "programs.update": "control",
    });
  });

  it("버킷은 소켓마다 — 다른 러너는 자기 버킷을 쓴다", async () => {
    const h = await setup({ frames: { events: 1, control: 100 } });
    const a = await readyRunner(h, TOKEN_A);
    const b = await readyRunner(h, TOKEN_B);
    const one = await startRun(h, a);
    const two = await startRun(h, b, { agentId: "writer", sessionKey: dodokSessionKey("writer", CH) });
    a.send("run.event", {
      runId: one.runId,
      event: { type: "STEP_STARTED", runId: one.runId, stepName: "a" },
    });
    b.send("run.event", {
      runId: two.runId,
      event: { type: "STEP_STARTED", runId: two.runId, stepName: "b" },
    });
    await until(() => runEvents(h, one.runId).length === 1 && runEvents(h, two.runId).length === 1, "events");
    expect(h.limited).toEqual([]);
  });
});

describe("연결 id — 러너 토큰 id 가 send 결과·이벤트·정본에 실린다(멀티 Gateway 스펙 「어댑터 계약」 절)", () => {
  it("그 에이전트가 묶인 러너의 토큰 id 가 결과·이벤트·정본 훅에 실린다", async () => {
    const h = await setup();
    const r = await readyRunner(h, TOKEN_B);
    const tokenB = TOKENS[TOKEN_B]?.tokenId ?? "";
    const input = await startRun(h, r);
    const { runId } = input;
    r.send("run.event", {
      runId,
      event: { type: "TEXT_MESSAGE_START", runId, messageId: "m1", role: "assistant" },
    });
    r.send("run.final", { runId, text: "끝", stopReason: "end_turn", costKind: "subscription_estimate" });
    await until(() => signals(h, runId).includes("gateway_final"), "final");
    const ofRun = h.events.flatMap((e) =>
      (e.kind === "run_event" || e.kind === "run_signal") && e.runId === runId ? [e.connectionId] : [],
    );
    expect(ofRun.length).toBeGreaterThan(0);
    expect(new Set(ofRun)).toEqual(new Set([tokenB]));
    expect(h.outboundConnections).toEqual([tokenB]);
  });

  it("send 결과의 connectionId 는 맡은 러너의 토큰 id, 다른 토큰을 연결로 주면 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup();
    await readyRunner(h, TOKEN_B);
    const tokenB = TOKENS[TOKEN_B]?.tokenId ?? "";
    const result = await h.adapter.send(deliver(), { connectionId: tokenB, providerSessionId: SESSION_ID });
    expect(result).toMatchObject({ admission: "dispatch", connectionId: tokenB });
    const error = await rejection(
      h.adapter.send(deliver(), { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID }),
    );
    expect(error.code).toBe("ADAPTER_UNAVAILABLE");
  });
});

describe("control.call", () => {
  const call = (runId: string, over: Record<string, unknown> = {}) => ({
    callId: randomUUID(),
    runId,
    tool: "get_channel",
    args: { channelId: CH },
    ...over,
  });
  const emit = (r: FakeRunner, payload: unknown) =>
    r.socket.emitWithAck("control.call", payload) as Promise<ControlResult>;

  it("그 러너의 열린 런이면 서버 콜백(연결 id = 러너 토큰 id)으로 가고 ack 가 그 결과다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    const payload = call(input.runId);
    expect(await emit(r, payload)).toEqual({ ok: true, data: payload });
    expect(h.controlCalls).toEqual([[RUNNER_A_CONNECTION, payload]]);
  });

  // 옛 러너의 ErrorCode 에는 OUT_OF_SCOPE 가 없다 — 능력을 알린 러너만 서버가 그 코드를 낸다(Principal.outOfScope)
  it("hello 능력 outOfScope 가 있는 러너면 peer.outOfScope 가 true, 없으면 false", async () => {
    const h = await setup();
    const old = await readyRunner(h, TOKEN_A, { capabilities: ["threads"] });
    await emit(old, call((await startRun(h, old)).runId));
    const fresh = await readyRunner(h, TOKEN_B, { capabilities: ["threads", "outOfScope"] });
    await emit(
      fresh,
      call(
        (await startRun(h, fresh, { agentId: "writer", sessionKey: dodokSessionKey("writer", CH) })).runId,
      ),
    );
    expect(h.controlPeers).toEqual([{ outOfScope: false }, { outOfScope: true }]);
  });

  it("콜백이 늦게 끝나면(확인 카드 대기) ack 도 그때까지 미룬다", async () => {
    let finish!: (result: ControlResult) => void;
    const h = await setup({
      control: () =>
        new Promise<ControlResult>((resolve) => {
          finish = resolve;
        }),
    });
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    let acked: ControlResult | undefined;
    const pending = emit(r, call(input.runId, { tool: "update_channel" })).then((result) => {
      acked = result;
      return result;
    });
    await until(() => h.controlCalls.length === 1, "control callback");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(acked).toBeUndefined();
    finish({ ok: false, error: { code: "EXPIRED", message: "카드가 만료됐습니다" } });
    expect(await pending).toEqual({ ok: false, error: { code: "EXPIRED", message: "카드가 만료됐습니다" } });
  });

  it("남의 런·모르는 런·끝난 런의 이름이면 콜백을 부르지 않고 NOT_FOUND [Review Focus 4]", async () => {
    const h = await setup();
    const a = await readyRunner(h, TOKEN_A);
    const b = await readyRunner(h, TOKEN_B);
    const theirs = await startRun(h, b, { agentId: "fin", sessionKey: dodokSessionKey("fin", CH) });
    const mine = await startRun(h, a);
    a.send("run.final", { runId: mine.runId, text: "답", stopReason: "end_turn", costKind: "api" });
    await until(() => signals(h, mine.runId).includes("gateway_final"), "final");
    for (const runId of [theirs.runId, randomUUID(), mine.runId])
      expect(await emit(a, call(runId))).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(h.controlCalls).toEqual([]);
  });

  it("서버가 abort 를 보낸 뒤(러너의 최종 답 전 — 런은 아직 열려 있고 aborted) 그 런의 이름이면 콜백 없이 NOT_FOUND", async () => {
    // 오케스트레이터는 어댑터 abort 를 기다린 뒤에야 런을 abort_requested 로 바꾼다 — 그 사이 서버 principalForRunner 는 받으므로
    // 이 검사가 그 창의 막이다
    const h = await setup();
    const r = await readyRunner(h);
    const { runId, sessionKey } = await startRun(h, r);
    await h.adapter.abort(runId, sessionKey, null);
    await until(() => r.aborts.length === 1, "abort");
    expect(await emit(r, call(runId))).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(h.controlCalls).toEqual([]);
  });

  it("모양이 틀리면 VALIDATION, 콜백이 던지면 INTERNAL", async () => {
    const h = await setup({
      control: async () => {
        throw new Error("db is locked");
      },
    });
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    expect(await emit(r, { runId: input.runId, tool: "get_channel" })).toMatchObject({
      ok: false,
      error: { code: "VALIDATION" },
    });
    expect(await emit(r, call(input.runId))).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
  });

  it("서버가 제어 도구를 처리하지 않으면(콜백 없음) ADAPTER_UNAVAILABLE", async () => {
    const bare = await setup({ control: null });
    const r2 = await readyRunner(bare);
    const input2 = await startRun(bare, r2);
    expect(await emit(r2, call(input2.runId))).toMatchObject({
      ok: false,
      error: { code: "ADAPTER_UNAVAILABLE" },
    });
  });

  it("control 버킷을 센다 — 비면 콜백 없이 RATE_LIMITED", async () => {
    // hello 가 control 하나를 쓴다
    const h = await setup({ frames: { events: 100, control: 1 } });
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    expect(await emit(r, call(input.runId))).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
    expect(h.controlCalls).toEqual([]);
    expect(h.limited).toEqual([["127.0.0.1", "control.call", 1]]);
  });

  it("모르는 프레임으로 warn 하지 않는다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const input = await startRun(h, r);
    await emit(r, call(input.runId));
    expect(h.logs.filter((l) => l.msg?.includes("unknown frame"))).toEqual([]);
  });
});

describe("commands.list — 서버 → 러너 ack 요청(에이전트 명령 스펙 C8)", () => {
  const PROJECT = { rootId: "src", relPath: "dodok" };

  it("commandsList uses 30s ack", async () => {
    expect(RUNNER_COMMANDS_LIST_TIMEOUT_MS).toBe(30_000);
    const h = await setup({ fakeTimers: true });
    const r = await readyRunner(h);
    const seen: unknown[] = [];
    let answer: ((v: unknown) => void) | undefined;
    r.socket.on("commands.list", (p: unknown, ack: (v: unknown) => void) => {
      seen.push(p);
      answer = ack;
    });
    const pending = h.adapter.commandsList(RUNNER_A_CONNECTION, { project: PROJECT });
    await until(() => answer !== undefined, "commands.list");
    // 10초(fs 상한)를 넘겨도 기다린다
    await vi.advanceTimersByTimeAsync(20_000);
    const commands = [{ name: "user:review", description: "(user) 리뷰", aliases: ["review"] }];
    answer!({ ok: true, commands });
    expect(await pending).toEqual({ ok: true, commands });
    expect(seen).toEqual([{ project: PROJECT }]);

    r.socket.off("commands.list");
    r.socket.on("commands.list", () => undefined);
    const late = rejection(h.adapter.commandsList(RUNNER_A_CONNECTION, { project: PROJECT }));
    await vi.advanceTimersByTimeAsync(29_000);
    let settled = false;
    void late.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await late).code).toBe("TIMEOUT");
  });

  it("계약 밖 답은 INTERNAL, 끊긴 러너는 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup();
    expect((await rejection(h.adapter.commandsList(RUNNER_A_CONNECTION, { project: PROJECT }))).code).toBe(
      "ADAPTER_UNAVAILABLE",
    );
    const r = await readyRunner(h);
    r.socket.on("commands.list", (_p: unknown, ack: (v: unknown) => void) =>
      ack({ ok: true, commands: [{ name: "x".repeat(65), description: "" }] }),
    );
    expect((await rejection(h.adapter.commandsList(RUNNER_A_CONNECTION, { project: PROJECT }))).code).toBe(
      "INTERNAL",
    );
  });
});

describe("models.refresh — 화면의 모델 목록 새로고침", () => {
  const OPUS = [{ value: "opus", displayName: "Opus 5.6", efforts: [] }];

  it("답을 hello 의 프로그램 자리에 갈아 끼우고 알린다. 계약 밖 답은 버린다", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const now = () => h.adapter.runnerInfo(RUNNER_A_CONNECTION)!.programs;
    const before = now();
    r.socket.on("models.refresh", (_p: unknown, ack: (v: unknown) => void) => ack({ programs: "?" }));
    expect((await rejection(h.adapter.modelsRefresh(RUNNER_A_CONNECTION))).code).toBe("INTERNAL");
    expect(now()).toEqual(before);

    r.socket.off("models.refresh");
    r.socket.on("models.refresh", (_p: unknown, ack: (v: unknown) => void) =>
      ack({ programs: [{ ...before[0]!, models: OPUS, issue: "모르는 갈래" }] }),
    );
    await h.adapter.modelsRefresh(RUNNER_A_CONNECTION);
    expect(now()[0]!.models).toEqual(OPUS);
    expect(now()[0]!.issue).toBeUndefined();
  });

  it("끊긴 러너는 ADAPTER_UNAVAILABLE", async () => {
    const h = await setup();
    expect((await rejection(h.adapter.modelsRefresh(RUNNER_A_CONNECTION))).code).toBe("ADAPTER_UNAVAILABLE");
  });
});

describe("서브에이전트 활동(서브에이전트 보기 스펙 5.3)", () => {
  const SUB_HELLO = {
    capabilities: ["threads", "interrupt", "approvals", "backgroundTasks", "subagentEvents"],
  };
  const SUB = "01a09fc9-d204-7551-89d6-38544d07a1aa";
  const text = (runId: string, delta: string): RunEventBody => ({
    type: "TEXT_MESSAGE_CONTENT",
    runId,
    messageId: `${SUB}:m:0`,
    delta,
    subagentRunId: SUB,
  });

  it("hello 결과는 서버가 받을 때만 subagentEvents 를 알린다", async () => {
    const h = await setup({ subagents: true });
    expect(await (await h.runner(TOKEN_A)).hello()).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel", "subagentEvents"],
    });
    await teardown();
    const old = await setup();
    expect(await (await old.runner(TOKEN_A)).hello()).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel"],
    });
  });

  it("소속 붙은 run.event 는 저장으로만 가고 런 상태를 움직이지 않는다", async () => {
    const h = await setup({ subagents: true });
    const r = await readyRunner(h, TOKEN_A, SUB_HELLO);
    const { runId } = await startRun(h, r);
    const send = (event: RunEventBody) => r.send("run.event", { runId, event });
    send({ type: "TOOL_CALL_START", runId, toolCallId: "agent", toolCallName: "Agent" });
    send({ type: "SUBAGENT_STARTED", runId, subagentRunId: SUB, name: "Explore" });
    // 결과가 끝내 오지 않는 서브에이전트 도구
    send({ type: "TOOL_CALL_START", runId, toolCallId: "in", toolCallName: "Read", subagentRunId: SUB });
    send(text(runId, "안의 글"));
    send({ type: "TOOL_CALL_RESULT", runId, toolCallId: "agent", content: "ok", ok: true });
    await until(() => runEvents(h, runId).length === 5, "events");
    expect(runEvents(h, runId)[3]).toEqual(text(runId, "안의 글"));
    const sent = h.events.flatMap((e) => (e.kind === "run_signal" && e.runId === runId ? [e.signal] : []));
    expect(sent).toEqual([
      { kind: "gateway_started" },
      { kind: "tool_start" },
      { kind: "tool_end", openTools: 0 },
    ]);
  });

  it("subagent.events 는 더 쫓지 않는 런의 것만 onSubagentEvents 로 간다", async () => {
    const h = await setup({ subagents: true });
    const r = await readyRunner(h, TOKEN_A, SUB_HELLO);
    const { runId, sessionKey } = await startRun(h, r);
    const frame = (delta: string) => ({ sessionKey, originRunId: runId, events: [text(runId, delta)] });
    r.send("subagent.events", frame("아직 도는 런"));
    r.send("run.final", { runId, text: "끝", stopReason: "end_turn", costKind: "api" });
    r.send("subagent.events", frame("끝난 뒤"));
    await until(() => h.subagents.length > 0, "subagent events");
    expect(h.subagents).toEqual([[RUNNER_A_CONNECTION, frame("끝난 뒤")]]);
    expect(h.logs.some((l) => l.msg === "runner subagent.events for a run still tracked — dropped")).toBe(
      true,
    );
    expect(h.logs.some((l) => l.msg === "runner sent an unknown frame — dropped")).toBe(false);
  });

  it("subagent.events 에서 다른 런 id·예약된 CUSTOM 은 그 이벤트만 버린다", async () => {
    const h = await setup({ subagents: true });
    const r = await readyRunner(h, TOKEN_A, SUB_HELLO);
    const originRunId = randomUUID();
    const sessionKey = dodokSessionKey("coder", CH);
    const good = text(originRunId, "남는 글");
    r.send("subagent.events", {
      sessionKey,
      originRunId,
      events: [
        text(randomUUID(), "남의 런"),
        { type: "CUSTOM", runId: originRunId, name: "dodok.usage", value: {}, subagentRunId: SUB },
        good,
      ],
    });
    // 남는 것이 없는 프레임·세션 키가 틀린 프레임·소속 없는 이벤트는 부르지 않는다
    r.send("subagent.events", { sessionKey, originRunId, events: [text(randomUUID(), "남의 런")] });
    r.send("subagent.events", { sessionKey: "not-a-key", originRunId, events: [good] });
    r.send("subagent.events", {
      sessionKey,
      originRunId,
      events: [{ type: "STEP_STARTED", runId: originRunId, stepName: "본 답" }],
    });
    r.send("subagent.events", { sessionKey, originRunId, events: [text(originRunId, "마지막")] });
    await until(() => h.subagents.length === 2, "subagent events");
    expect(h.subagents.map(([, p]) => p.events)).toEqual([[good], [text(originRunId, "마지막")]]);
  });

  it("subagent.events 는 events 버킷을 쓰고, 능력이 없는 러너의 것은 버린다", async () => {
    const h = await setup({ subagents: true, frames: { events: 1, control: 100 } });
    const plain = await readyRunner(h, TOKEN_B);
    const r = await readyRunner(h, TOKEN_A, SUB_HELLO);
    const originRunId = randomUUID();
    const frame = {
      sessionKey: dodokSessionKey("coder", CH),
      originRunId,
      events: [text(originRunId, "글")],
    };
    plain.send("subagent.events", frame);
    await until(() =>
      h.logs.some((l) => l.msg === "runner subagent.events without subagentEvents — dropped"),
    );
    r.send("subagent.events", frame);
    r.send("subagent.events", frame);
    await until(() => h.limited.length === 1, "limited");
    expect(h.limited[0]?.[1]).toBe("subagent.events");
    expect(h.subagents).toEqual([[RUNNER_A_CONNECTION, frame]]);
  });
});

describe("백그라운드 작업 프레임(백그라운드 작업 스펙 5.3·5.5)", () => {
  const BG_HELLO = { capabilities: ["threads", "interrupt", "approvals", "backgroundTasks"] };
  const TASK = {
    taskId: "b1",
    kind: "shell" as const,
    description: "pnpm dev",
    startedAt: "2026-09-27T00:00:00.000Z",
    originRunId: "01a09fc9-d204-7551-89d6-38544d07a199",
  };
  const followupOf = (r: FakeRunner, req: RunnerFollowupRequest): Promise<RunnerFollowupResult> =>
    r.socket.timeout(2000).emitWithAck("run.followup", req);

  it("hello result announces backgroundTasks only when the server takes followups and tasks", async () => {
    const followup: RunnerAdapterOptions["onFollowup"] = async () => ({ ok: false, reason: "closed" });
    const both = await setup({ followup });
    expect(await (await both.runner(TOKEN_A)).hello()).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel", "backgroundTasks"],
    });
    await teardown();
    const noFollowup = await setup();
    expect(await (await noFollowup.runner(TOKEN_A)).hello()).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel"],
    });
    await teardown();
    const noTasks = await setup({ followup, noTasks: true });
    expect(await (await noTasks.runner(TOKEN_A)).hello()).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel"],
    });
  });

  it("followup registers a started run that accepts events", async () => {
    const FOLLOW = randomUUID();
    const calls: Array<[string, RunnerFollowupRequest]> = [];
    const h = await setup({
      followup: async (connectionId, req) => {
        calls.push([connectionId, req]);
        return { ok: true, runId: FOLLOW, deliver: deliver({ kind: "background", runId: FOLLOW }) };
      },
    });
    const r = await readyRunner(h, TOKEN_A, BG_HELLO);
    const origin = await startRun(h, r);
    const req = { sessionKey: origin.sessionKey, originRunId: origin.runId, taskIds: ["b1"] };
    const result = await followupOf(r, req);
    expect(result).toMatchObject({ ok: true, runId: FOLLOW, deliver: { kind: "background" } });
    expect(calls).toEqual([[RUNNER_A_CONNECTION, req]]);
    const text: RunEventBody = { type: "TEXT_MESSAGE_CONTENT", runId: FOLLOW, messageId: "m", delta: "끝" };
    r.send("run.event", { runId: FOLLOW, event: text });
    r.send("run.event", {
      runId: FOLLOW,
      event: { type: "SUBAGENT_STARTED", runId: FOLLOW, subagentRunId: randomUUID(), label: "Explore" },
    });
    await until(() => runEvents(h, FOLLOW).length === 2, "follow-up events");
    // 서버가 이미 「도는 중」으로 만든 런이다 — gateway_started 를 다시 내지 않는다
    expect(signals(h, FOLLOW)).toEqual(["text_delta"]);
    r.send("run.final", { runId: FOLLOW, text: "다 끝났어요", stopReason: "end_turn", costKind: "api" });
    await until(() => h.outbound.some((m) => m.runId === FOLLOW), "follow-up final");
  });

  it("followup rejection keeps no track", async () => {
    const h = await setup({ followup: async () => ({ ok: false, reason: "closed" }) });
    const r = await readyRunner(h, TOKEN_A, BG_HELLO);
    const origin = await startRun(h, r);
    const ghost = randomUUID();
    expect(
      await followupOf(r, { sessionKey: origin.sessionKey, originRunId: origin.runId, taskIds: ["b1"] }),
    ).toEqual({ ok: false, reason: "closed" });
    r.send("run.event", { runId: ghost, event: { type: "STEP_STARTED", runId: ghost, stepName: "x" } });
    await until(() => h.logs.some((l) => l.msg === "runner frame for a run it does not own — dropped"));
    expect(runEvents(h, ghost)).toEqual([]);
  });

  it("followup without the capability or a server handler answers unknown", async () => {
    const h = await setup();
    const plain = await readyRunner(h, TOKEN_A);
    const req = { sessionKey: dodokSessionKey("coder", CH), originRunId: randomUUID(), taskIds: ["b1"] };
    expect(await followupOf(plain, req)).toEqual({ ok: false, reason: "unknown" });
    const capable = await readyRunner(h, TOKEN_B, BG_HELLO);
    expect(await followupOf(capable, req)).toEqual({ ok: false, reason: "unknown" });
    expect(await followupOf(capable, { ...req, taskIds: [] } as never)).toEqual({
      ok: false,
      reason: "unknown",
    });
  });

  it("tasks.update reaches onTasks", async () => {
    const h = await setup();
    const r = await readyRunner(h, TOKEN_A, BG_HELLO);
    const update = { sessionKey: dodokSessionKey("coder", CH), tasks: [TASK] };
    r.send("tasks.update", update);
    r.send("tasks.update", { sessionKey: "not-a-session-key", tasks: [TASK] });
    r.send("tasks.update", { sessionKey: update.sessionKey, tasks: [{ ...TASK, kind: "cron" }] });
    r.send("tasks.update", { ...update, tasks: [] });
    await until(() => h.tasks.length === 2, "tasks");
    expect(h.tasks).toEqual([
      [RUNNER_A_CONNECTION, update],
      [RUNNER_A_CONNECTION, { ...update, tasks: [] }],
    ]);
    // 능력이 없는 러너의 목록은 버린다
    const plain = await readyRunner(h, TOKEN_B);
    plain.send("tasks.update", update);
    r.send("tasks.update", update);
    await until(() => h.tasks.length === 3, "tasks after plain");
    expect(h.tasks.every(([id]) => id === RUNNER_A_CONNECTION)).toBe(true);
  });

  it("drop reports disconnected tasks", async () => {
    const h = await setup();
    const r = await readyRunner(h, TOKEN_A, BG_HELLO);
    r.close();
    await until(() => h.tasks.length === 1, "disconnected");
    expect(h.tasks).toEqual([[RUNNER_A_CONNECTION, { disconnected: true }]]);
  });

  it("stopTask acks false for a runner without the capability", async () => {
    const h = await setup();
    const plain = await readyRunner(h, TOKEN_A);
    const stops: unknown[] = [];
    plain.socket.on("task.stop", (p: unknown, ack: (r: unknown) => void) => {
      stops.push(p);
      ack({ ok: true });
    });
    const key = dodokSessionKey("coder", CH);
    expect(await h.adapter.stopTask(RUNNER_A_CONNECTION, key, "b1")).toBe(false);
    expect(stops).toEqual([]);
    expect(await h.adapter.stopTask(RUNNER_B_CONNECTION, key, "b1")).toBe(false);
    const capable = await readyRunner(h, TOKEN_B, BG_HELLO);
    capable.socket.on("task.stop", (p: unknown, ack: (r: unknown) => void) => {
      stops.push(p);
      ack({ ok: (p as { taskId: string }).taskId === "b1" });
    });
    expect(await h.adapter.stopTask(RUNNER_B_CONNECTION, key, "b1")).toBe(true);
    expect(await h.adapter.stopTask(RUNNER_B_CONNECTION, key, "b2")).toBe(false);
    expect(stops).toEqual([
      { sessionKey: key, taskId: "b1" },
      { sessionKey: key, taskId: "b2" },
    ]);
  });

  it("releaseSession goes only to a runner with the capability", async () => {
    const h = await setup();
    const plain = await readyRunner(h, TOKEN_A);
    const capable = await readyRunner(h, TOKEN_B, BG_HELLO);
    const got: Array<[string, unknown]> = [];
    plain.socket.on("session.release", (p: unknown) => got.push(["a", p]));
    capable.socket.on("session.release", (p: unknown) => got.push(["b", p]));
    const key = dodokSessionKey("coder", CH);
    h.adapter.releaseSession(RUNNER_A_CONNECTION, key);
    h.adapter.releaseSession(RUNNER_B_CONNECTION, key);
    await until(() => got.length === 1, "release");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(got).toEqual([["b", { sessionKey: key }]]);
  });

  it("subagent events of a run pass through", async () => {
    const h = await setup();
    const r = await readyRunner(h);
    const { runId } = await startRun(h, r);
    const sub = randomUUID();
    const events: RunEventBody[] = [
      { type: "SUBAGENT_STARTED", runId, subagentRunId: sub, name: "Explore" },
      { type: "SUBAGENT_ERROR", runId, subagentRunId: sub, message: "실패" },
      { type: "SUBAGENT_FINISHED", runId, subagentRunId: sub },
    ];
    for (const event of events) r.send("run.event", { runId, event });
    await until(() => runEvents(h, runId).length === 3, "subagent events");
    expect(runEvents(h, runId)).toEqual(events);
  });

  it("a queued run.start carries heldSlots into RUN_QUEUED", async () => {
    const h = await setup();
    const r = await readyRunner(h, TOKEN_A, BG_HELLO);
    r.onRunStart = (p) => ({
      runId: p.deliver.runId,
      admission: "dispatch",
      queuedPosition: 1,
      heldSlots: 2,
    });
    const { runId } = await startRun(h, r);
    await until(() => runEvents(h, runId).length === 1, "queued");
    expect(runEvents(h, runId)).toEqual([{ type: "RUN_QUEUED", runId, position: 1, heldSlots: 2 }]);
  });
});

describe("앱의 러너 설정 — hello 결과 settings·settings.apply·path.check(러너 설정 앱 스펙)", () => {
  const APP_HELLO = { capabilities: ["threads", "interrupt", "approvals", "appSettings"] };
  const apply = (version: number): RunnerSettingsApply => ({
    version,
    settings: { ...DEFAULT_RUNNER_SETTINGS, maxConcurrentRuns: version },
  });
  const reportOf = (version: number): RunnerSettingsReport => ({
    version,
    hasCeiling: false,
    roots: [],
    clipped: [],
    ceiling: null,
  });
  /** 러너 흉내 — settings.apply 를 모으고 ack 는 answer 로(undefined 면 하지 않는다) */
  const appRunner = (r: FakeRunner) => {
    const applies: RunnerSettingsApply[] = [];
    const pending: Array<(report: RunnerSettingsReport) => void> = [];
    const state = {
      applies,
      pending,
      answer: (p: RunnerSettingsApply): RunnerSettingsReport | undefined => reportOf(p.version),
    };
    r.socket.on("settings.apply", (p: RunnerSettingsApply, ack: (report: RunnerSettingsReport) => void) => {
      applies.push(p);
      const report = state.answer(p);
      if (report) ack(report);
      else pending.push(ack);
    });
    return state;
  };

  it("hello result carries the latest settings and announces runnerSettings only to appSettings runners", async () => {
    const asked: Array<[string, string[]]> = [];
    const h = await setup({
      settingsFor: (tokenId, hello) => {
        asked.push([tokenId, hello.roots.map((r) => r.id)]);
        return apply(4);
      },
    });
    const r = await h.runner(TOKEN_A);
    const state = appRunner(r);
    expect(await r.hello(APP_HELLO)).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel", "runnerSettings"],
      settings: apply(4),
    });
    expect(asked[0]).toEqual([RUNNER_A_CONNECTION, ["src"]]);
    // hello 결과의 설정에는 답이 없다 — 같은 버전을 한 번 더 보내 판정을 받는다
    await until(() => h.adapter.settingsReport(RUNNER_A_CONNECTION) !== null, "report");
    expect(state.applies).toEqual([apply(4)]);
    expect(h.adapter.settingsReport(RUNNER_A_CONNECTION)).toEqual(reportOf(4));

    // 옛 러너(능력 없음)에는 설정을 싣지 않고 묻지도 않는다
    const old = await h.runner(TOKEN_B);
    expect(await old.hello()).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel", "runnerSettings"],
    });
    expect(asked.every(([tokenId]) => tokenId === RUNNER_A_CONNECTION)).toBe(true);
    expect(await h.adapter.pushSettings(RUNNER_B_CONNECTION, apply(5))).toBeNull();
    await teardown();

    // 옛 서버 흉내(settingsFor 없음) — settings 가 없다
    const plain = await setup();
    expect(await (await plain.runner(TOKEN_A)).hello(APP_HELLO)).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel"],
    });
  });

  it("hello 뒤에 바뀐 상한은 러너의 보고로 안다 — programs.update 를 보내지 않는 옛 러너도 다시 붙지 않고 실행한다", async () => {
    const h = await setup({ settingsFor: () => apply(1) });
    const r = await h.runner(TOKEN_A);
    const state = appRunner(r);
    const ceilings: Pick<RunnerProgramStatus["ceiling"], "maxPermissionMode" | "allowOutsideWorkdir">[] = [
      { maxPermissionMode: "acceptEdits", allowOutsideWorkdir: false },
      { maxPermissionMode: "auto", allowOutsideWorkdir: true },
      { maxPermissionMode: "plan", allowOutsideWorkdir: false },
    ];
    state.answer = (p) => ({
      ...reportOf(p.version),
      programs: {
        claude: { enabled: true, allowedToolsCeiling: null, ...ceilings[p.version - 1]! },
      } as RunnerSettingsReport["programs"],
    });
    await r.hello(APP_HELLO);
    await until(() => h.adapter.settingsReport(RUNNER_A_CONNECTION)?.version === 1, "report");
    const refusal = async (agent: Parameters<typeof h.defineAgent>[1]) => {
      h.defineAgent("coder", agent);
      const input = deliver();
      const sent = r.runStarts.length;
      await h.adapter.send(input, { connectionId: RUNNER_A_CONNECTION, providerSessionId: SESSION_ID });
      await until(
        () => r.runStarts.length > sent || signals(h, input.runId).includes("gateway_error"),
        "sent or refused",
      );
      const [first] = runEvents(h, input.runId);
      return first?.type === "RUN_ERROR" ? first.message : (r.runStarts.at(-1)?.agent.permissionMode ?? null);
    };
    const all = async () => [
      await refusal({ permissionMode: "auto", allowOutsideWorkdir: false }),
      await refusal({ permissionMode: "default", allowOutsideWorkdir: true }),
      // 「기본」은 지금 상한 안으로 정한다
      await refusal({ permissionMode: null, allowOutsideWorkdir: false }),
    ];
    expect(await all()).toEqual(["permissionMode", "outsideWorkdir", "default"]);
    await h.adapter.pushSettings(RUNNER_A_CONNECTION, apply(2));
    expect(await all()).toEqual(["auto", "default", "default"]);
    await h.adapter.pushSettings(RUNNER_A_CONNECTION, apply(3));
    expect(await all()).toEqual(["permissionMode", "outsideWorkdir", "plan"]);
  });

  it("설정을 읽는 동안에는 붙은 러너가 아니고, 그사이 저장된 설정은 답 바로 뒤에 간다", async () => {
    const gate = gateOf();
    let version = 4;
    let held = true;
    const h = await setup({
      settingsFor: async () => {
        const read = apply(version);
        if (held) await gate.promise;
        return read;
      },
    });
    const r = await h.runner(TOKEN_A);
    const state = appRunner(r);
    const hello = r.hello(APP_HELLO);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.adapter.status().runners.connected).toBe(0);
    version = 5;
    expect(await h.adapter.pushSettings(RUNNER_A_CONNECTION, apply(5))).toBeNull();
    held = false;
    gate.resolve();
    expect(await hello).toMatchObject({ ok: true, settings: apply(4) });
    await until(() => h.adapter.settingsReport(RUNNER_A_CONNECTION) !== null, "report");
    expect(state.applies).toEqual([apply(5)]);
  });

  it("설정을 읽는 사이 토큰이 폐기되면 붙지 않는다", async () => {
    const gate = gateOf();
    let reading = false;
    const h = await setup({
      settingsFor: async () => {
        reading = true;
        await gate.promise;
        return null;
      },
    });
    const r = await h.runner(TOKEN_A);
    const gone = waitDisconnect(r);
    r.hello(APP_HELLO).catch(() => {});
    await until(() => reading, "reading");
    h.adapter.revokeTokenSessions(RUNNER_A_CONNECTION);
    await gone;
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.adapter.status().runners.connected).toBe(0);
  });

  it("settingsFor that throws leaves settings out of the hello result", async () => {
    const h = await setup({
      settingsFor: () => {
        throw new Error("db is locked");
      },
    });
    const res = await (await h.runner(TOKEN_A)).hello(APP_HELLO);
    expect(res).toEqual({
      ok: true,
      serverVersion: "test-server",
      features: ["programsUpdate", "runModel", "runnerSettings"],
    });
  });

  it("pushSettings returns the runner report and hands it to onSettingsReport; null when not connected", async () => {
    const seen: Array<[string, number]> = [];
    const h = await setup({
      settingsFor: () => null,
      onSettingsReport: (tokenId, report) => void seen.push([tokenId, report.version]),
    });
    expect(await h.adapter.pushSettings(RUNNER_A_CONNECTION, apply(2))).toBeNull();
    const r = await readyRunner(h, TOKEN_A, APP_HELLO);
    const state = appRunner(r);
    expect(await h.adapter.pushSettings(RUNNER_A_CONNECTION, apply(2))).toEqual(reportOf(2));
    expect(state.applies).toEqual([apply(2)]);
    expect(seen).toEqual([[RUNNER_A_CONNECTION, 2]]);
    // 계약 밖 답은 null 이고 쥔 판정은 그대로
    state.answer = () => ({ version: -1 }) as unknown as RunnerSettingsReport;
    expect(await h.adapter.pushSettings(RUNNER_A_CONNECTION, apply(3))).toBeNull();
    expect(h.adapter.settingsReport(RUNNER_A_CONNECTION)).toEqual(reportOf(2));
    r.close();
    await until(() => h.adapter.status().runners.connected === 0, "runner gone");
    expect(h.adapter.settingsReport(RUNNER_A_CONNECTION)).toBeNull();
  });

  it("late ack of older version is ignored", async () => {
    const seen: number[] = [];
    const h = await setup({ onSettingsReport: (_id, report) => void seen.push(report.version) });
    const r = await readyRunner(h, TOKEN_A, APP_HELLO);
    const state = appRunner(r);
    // v2 의 답을 붙들어 두고 v3 을 먼저 답한다 — 러너는 v3 을 쓰지만 v2 의 답(보고 v2)이 늦게 온다
    state.answer = (p) => (p.version === 2 ? undefined : reportOf(p.version));
    const late = h.adapter.pushSettings(RUNNER_A_CONNECTION, apply(2));
    await until(() => state.pending.length === 1, "v2 held");
    expect(await h.adapter.pushSettings(RUNNER_A_CONNECTION, apply(3))).toEqual(reportOf(3));
    state.pending[0]!(reportOf(2));
    expect(await late).toEqual(reportOf(3));
    expect(h.adapter.settingsReport(RUNNER_A_CONNECTION)).toEqual(reportOf(3));
    expect(seen).toEqual([3]);
  });

  it("pathCheck forwards path.check and errors like fsList", async () => {
    const h = await setup();
    expect((await rejection(h.adapter.pathCheck(RUNNER_A_CONNECTION, { path: "~/code" }))).code).toBe(
      "ADAPTER_UNAVAILABLE",
    );
    const r = await readyRunner(h, TOKEN_A, APP_HELLO);
    const asked: RunnerPathCheck[] = [];
    r.socket.on("path.check", (p: RunnerPathCheck, ack: (res: RunnerPathCheckResult) => void) => {
      asked.push(p);
      ack(p.path === "~/code" ? { ok: true } : { ok: false, reason: "not_directory" });
    });
    expect(await h.adapter.pathCheck(RUNNER_A_CONNECTION, { path: "~/code" })).toEqual({ ok: true });
    expect(await h.adapter.pathCheck(RUNNER_A_CONNECTION, { path: "/etc/hosts" })).toEqual({
      ok: false,
      reason: "not_directory",
    });
    expect((await rejection(h.adapter.pathCheck(RUNNER_A_CONNECTION, { path: "" }))).code).toBe("VALIDATION");
    expect(asked).toEqual([{ path: "~/code" }, { path: "/etc/hosts" }]);
  });
});

describe("firstRunnerSettings — 앱 설정 행이 없는 러너의 첫 값", () => {
  const hello: RunnerHello = {
    runnerProtocol: RUNNER_PROTOCOL,
    runnerVersion: "0.9.0",
    sdkVersion: "0.3.283",
    bundleSha256: null,
    capabilities: ["appSettings", "appSettingsCeiling"],
    roots: [{ id: "src", label: "내 저장소들" }],
    browse: false,
    programs: [
      {
        program: "claude",
        available: true,
        auth: "ok",
        capabilities: [],
        ceiling: {
          maxPermissionMode: "bypassPermissions",
          allowedToolsCeiling: null,
          appMcp: "all",
          appMcpCommands: null,
          allowOutsideWorkdir: true,
        },
      },
    ],
  };

  it("머신 천장이 있으면 hello 값(천장)을 옮기고 그 루트를 천장 보기로", () => {
    const first = firstRunnerSettings(hello);
    expect(first.ceiling).toEqual({ roots: [{ id: "src", label: "내 저장소들" }] });
    expect(first.settings.roots).toEqual([
      { id: "src", label: "내 저장소들", source: { kind: "ceiling", ceilingRootId: "src", relPath: "" } },
    ]);
    expect(first.settings.programs.claude?.maxPermissionMode).toBe("bypassPermissions");
  });

  it("천장이 없으면 hello 값(캐시의 실효값)을 천장으로 오인하지 않고 안전한 기본값", () => {
    expect(firstRunnerSettings({ ...hello, capabilities: ["appSettings"] })).toEqual({
      settings: DEFAULT_RUNNER_SETTINGS,
      ceiling: null,
    });
  });
});

describe("createRunnerAdapter — 토큰 확인을 기다리는 사이", () => {
  const held = () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const seen: unknown[] = [];
    const verifyToken = async (presented: unknown) => {
      seen.push(presented);
      await gate;
      return typeof presented === "string" ? (TOKENS[presented] ?? null) : null;
    };
    return { release: () => release(), seen, verifyToken };
  };
  const open = (url: string, token: string) =>
    connect(`${url}/runner`, { transports: ["websocket"], auth: { token }, reconnection: false });

  it("몰려온 틀린 시도가 상한을 채우면 뒤의 맞는 토큰도 거절한다", async () => {
    const h = held();
    const { url, blocked } = await setup({ verifyToken: h.verifyToken });
    const sockets = ["x", "x", "x", TOKEN_A].map((token) => open(url, token));
    try {
      const errors = sockets.map((s) => new Promise<Error>((resolve) => s.once("connect_error", resolve)));
      await vi.waitFor(() => expect(h.seen).toHaveLength(4));
      h.release();
      const messages = (await Promise.all(errors)).map((e) => e.message);
      expect(messages.filter((m) => m === "UNAUTHORIZED")).toHaveLength(3);
      expect(messages.filter((m) => m === "RATE_LIMITED")).toHaveLength(1);
      expect(blocked).toHaveLength(1);
    } finally {
      for (const s of sockets) s.close();
    }
  });

  it("그사이 폐기된 토큰은 붙지 못한다", async () => {
    const h = held();
    const { url, adapter } = await setup({ verifyToken: h.verifyToken });
    const socket = open(url, TOKEN_A);
    try {
      const gone = new Promise((resolve) => socket.once("disconnect", resolve));
      await vi.waitFor(() => expect(h.seen).toHaveLength(1));
      adapter.revokeTokenSessions(TOKENS[TOKEN_A]?.tokenId as string);
      h.release();
      await gone;
      expect(socket.connected).toBe(false);
    } finally {
      socket.close();
    }
  });
});

describe("A2UI 카드", () => {
  const surface = { format: "express", code: 'root = Text("a")', ttlMs: 60_000, reusable: false };
  const sent = (d: InboundDeliver, over: object = {}) => ({
    outboundId: `runner-post:${randomUUID()}`,
    conversationId: d.conversationId,
    agentId: d.agentId,
    sessionKey: d.sessionKey,
    runId: d.runId,
    ts: "2026-12-29T00:00:00.000Z",
    ...over,
  });
  const update = (d: InboundDeliver, over: object = {}) =>
    sent(d, { surfaceId: "srf_1", format: "express", code: "$/done = 4", ...over });

  /** 열린 런이 있는 러너 */
  async function running(opts: Parameters<typeof setup>[0] = {}) {
    const h = await setup(opts);
    const r = await readyRunner(h);
    return { h, r, d: await startRun(h, r) };
  }

  it("서버가 카드를 받을 때만 hello 결과에 a2ui 를 알린다", async () => {
    const features = async (opts: Parameters<typeof setup>[0]) => {
      const h = await setup(opts);
      const res = await (await h.runner(TOKEN_A)).hello();
      await teardown();
      return res.ok ? (res.features ?? []) : undefined;
    };
    expect(await features({ onSurface: async () => ({ surfaceId: "srf_1", revision: 2 }) })).toEqual(
      expect.arrayContaining(["a2ui", "a2uiForms", "a2uiMedia", "a2uiCharts"]),
    );
    expect((await features({}))?.filter((f) => f.startsWith("a2ui"))).toEqual([]);
  });

  it("보내기의 ack 에 카드 id 가 있고, 틀린 카드의 문구는 그대로, 다른 오류의 문구는 감춘다", async () => {
    const { h, r, d } = await running();
    const post = (over: object = {}) => r.post(sent(d, { text: "배포", surface, ...over }));
    expect(await post()).toMatchObject({ ok: true, surfaceId: "srf_1" });
    h.failOutbound(new AdapterError("VALIDATION", "2번째 줄: `Colum` 은 없는 부품입니다"));
    expect(await post()).toEqual({
      ok: false,
      code: "VALIDATION",
      message: "2번째 줄: `Colum` 은 없는 부품입니다",
    });
    h.failOutbound(true);
    expect(await post()).toEqual({ ok: false, code: "INTERNAL", message: "outbound message failed" });
  });

  it("고치기는 연결 id 와 함께 서버로 가고, 거절은 코드와 문구가 ack 로 온다", async () => {
    const seen: unknown[] = [];
    let error: Error | undefined;
    const { r, d } = await running({
      onSurface: async (p, connectionId) => {
        seen.push([connectionId, p.surfaceId, p.code]);
        if (error) throw error;
        return { surfaceId: p.surfaceId, revision: 2 };
      },
    });
    expect(await r.updateSurface(update(d))).toEqual({ ok: true, surfaceId: "srf_1", revision: 2 });
    expect(seen).toEqual([[RUNNER_A_CONNECTION, "srf_1", "$/done = 4"]]);
    error = new AdapterError("RATE_LIMITED", "카드는 1초에 한 번만 고칠 수 있습니다");
    expect(await r.updateSurface(update(d))).toEqual({
      ok: false,
      code: "RATE_LIMITED",
      message: error.message,
    });
    error = new Error("db is locked");
    expect(await r.updateSurface(update(d))).toEqual({
      ok: false,
      code: "INTERNAL",
      message: "surface update failed",
    });
  });

  it("남의 에이전트·남의 대화·모르는 런·런 없는 고치기는 서버까지 가지 않는다", async () => {
    const onSurface = vi.fn(async () => ({ surfaceId: "srf_1", revision: 2 }));
    const { r, d } = await running({ onSurface });
    for (const over of [
      { agentId: "writer", sessionKey: dodokSessionKey("writer", CH) },
      { conversationId: randomUUID() },
      { runId: randomUUID() },
      { runId: undefined },
    ])
      expect(await r.updateSurface(update(d, over))).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await r.updateSurface(update(d, { code: 1 }))).toMatchObject({ ok: false, code: "VALIDATION" });
    expect(onSurface).not.toHaveBeenCalled();
  });

  it("서버가 카드를 받지 않으면 ADAPTER_UNAVAILABLE", async () => {
    const { r, d } = await running();
    expect(await r.updateSurface(update(d))).toMatchObject({ ok: false, code: "ADAPTER_UNAVAILABLE" });
  });
});
