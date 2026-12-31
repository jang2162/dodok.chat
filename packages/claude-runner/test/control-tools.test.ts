import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import {
  CONTROL_CALL_TIMEOUT_MS,
  CONTROL_RESULT_UNKNOWN_MESSAGE,
  AGENT_BOARD_TOOLS,
  CONTROL_TOOLS,
  RUNNER_CONTROL_TOOLS,
  type RunnerControlCall,
} from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { createRunBridge } from "../src/connection";
import {
  CONTROL_TOOL_FULL_NAMES,
  type ControlCallOutcome,
  createControlTools,
  RUNNER_CONTROL_TOOL_FULL_NAMES,
} from "../src/control-tools";
import { createDodokMcpServer } from "../src/post-tool";
import {
  buildQueryOptions,
  RUNNER_DISALLOWED_TOOLS,
  runOnce,
  type RunContext,
} from "../src/drivers/claude/run";
import type { SdkMcpServer, SdkMcpTool } from "../src/drivers/claude/sdk";
import { createRunSink } from "../src/sink";
import { createFakeBridge, type FakeBridge } from "./helpers/fake-bridge";
import { createFakeSdk, script, type FakeSdk } from "./helpers/fake-query";
import { AGENT, RUN_ID, runSpec } from "./helpers/fixtures";

const RUN_2 = "0192f000-0000-7000-8000-00000000a002";
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

const call = (t: SdkMcpTool, args: unknown) =>
  (t.handler as (a: unknown, extra: unknown) => Promise<ToolResult>)(args, {});

function toolsOf(outcome: (c: RunnerControlCall) => ControlCallOutcome = () => ({ ok: true, data: null })) {
  const bridge = createFakeBridge({ control: outcome });
  const tools = createControlTools({ runId: RUN_ID, call: (c) => bridge.control(c), newId: () => "call-1" });
  return { bridge, tools, find: (name: string) => tools.find((t) => t.name === name)! };
}

function harness(fake: FakeSdk, bridge: FakeBridge): RunContext {
  return {
    sdk: fake,
    sink: createRunSink({
      workdir: AGENT.workdir,
      bridge,
      emit: { event: () => {}, final: () => {}, error: () => {}, session: () => {} },
    }),
    baseEnv: { PATH: "/usr/bin" },
    costs: new Map(),
    compacted: new Set(),
    signal: new AbortController().signal,
    closeGraceMs: 30,
  };
}

describe("제어 도구 — dodok MCP 서버에 CONTROL_TOOLS 전부", () => {
  it("모델에게는 mcp__dodok__<tool> 로 전부 노출되고 입력 모양은 shared 스키마 그대로", () => {
    const fake = createFakeSdk();
    const { tools } = toolsOf();
    createDodokMcpServer({ sdk: fake, post: async () => ({ messageId: "m" }), tools });
    const names = fake.servers[0]!.map((t) => t.name);
    expect(names).toEqual(["post", ...CONTROL_TOOLS.map((t) => t.name)]);
    expect(CONTROL_TOOL_FULL_NAMES).toEqual(CONTROL_TOOLS.map((t) => `mcp__dodok__${t.name}`));
    expect(names).toContain("list_conversations");
    expect(names).toContain("open_subsessions");
    expect(names).toContain("close_subsession");
    for (const tool of CONTROL_TOOLS) {
      const found = tools.find((t) => t.name === tool.name)!;
      expect(found.description).toBe(tool.description);
      expect(Object.keys(found.inputSchema as object)).toEqual(Object.keys(tool.input.shape));
    }
  });

  it("현황판을 아는 서버에서만 현황판 도구와 open_subsessions 의 항목 칸이 보인다", () => {
    const make = (board: boolean) =>
      createControlTools({ runId: RUN_ID, call: async () => ({ ok: true, data: null }), board });
    const target = (tools: SdkMcpTool[]) =>
      (
        tools.find((t) => t.name === "open_subsessions")!.inputSchema as unknown as {
          targets: { element: { shape: object } };
        }
      ).targets.element.shape;
    expect(make(false).map((t) => t.name)).toEqual(CONTROL_TOOLS.map((t) => t.name));
    expect(target(make(false))).not.toHaveProperty("boardItemId");
    expect(make(true).map((t) => t.name)).toEqual(
      [...CONTROL_TOOLS, ...AGENT_BOARD_TOOLS].map((t) => t.name),
    );
    expect(target(make(true))).toHaveProperty("boardItemId");
  });

  // 진짜 SDK 의 MCP 서버에 프로토콜로 부른다 — 처리기를 바로 부르면 SDK 의 입력 검사를 지나지 않는다
  it("기본값이 있는 칸을 빼도 부를 수 있다. 기본값은 서버가 채운다", async () => {
    const bridge = createFakeBridge({ control: () => ({ ok: true, data: {} }) });
    const tools = createControlTools({ runId: RUN_ID, call: (c) => bridge.control(c), board: true });
    const waits = new Map<number, (m: { result: unknown }) => void>();
    const transport = {
      start: async () => {},
      close: async () => {},
      send: async (m: { id: number; result: unknown }) => waits.get(m.id)?.(m),
      onmessage: undefined as undefined | ((m: unknown) => void),
    };
    await createSdkMcpServer({ name: "dodok", tools }).instance.connect(transport as never);
    const ask = async (id: number, method: string, params: unknown) =>
      new Promise<{ result: unknown }>((resolve) => {
        waits.set(id, resolve);
        transport.onmessage!({ jsonrpc: "2.0", id, method, params });
      });
    const info = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
    await ask(1, "initialize", info);
    const id = "019a0000-0000-7000-8000-000000000001";
    for (const [n, name, args] of [
      [2, "read_messages", { conversationId: id }],
      [3, "list_conversations", { channelId: id }],
      [4, "list_board_items", {}],
    ] as const) {
      const { result } = await ask(n, "tools/call", { name, arguments: args });
      expect(result).not.toHaveProperty("isError", true);
      expect(bridge.controls.at(-1)).toMatchObject({ tool: name, args });
    }
    // SDK 는 모르는 칸을 말없이 버린다 — 비공개로 부탁한 채널이 공개로 만들어지지 않게 그대로 가는지 본다
    const args = { name: "급여", visibility: "private" };
    await ask(5, "tools/call", { name: "create_channel", arguments: args });
    expect(bridge.controls.at(-1)).toMatchObject({ tool: "create_channel", args });
    // 앱에서 복사한 ID 를 그대로 넣은 것. 어긋난 접두어의 까닭은 모델에게 닿는다
    await ask(6, "tools/call", { name: "get_channel", arguments: { channelId: `channel:${id}` } });
    expect(bridge.controls.at(-1)).toMatchObject({ tool: "get_channel", args: { channelId: id } });
    const sent = bridge.controls.length;
    const wrong = await ask(7, "tools/call", {
      name: "get_channel",
      arguments: { channelId: `session:${id}` },
    });
    expect(JSON.stringify(wrong)).toContain("채널 ID(channel:<ID>)가 필요합니다");
    expect(bridge.controls).toHaveLength(sent);
  });

  it("호출하면 control.call {callId, runId, tool, args} — 성공은 data 의 JSON", async () => {
    const { bridge, find } = toolsOf(() => ({ ok: true, data: { channels: [{ name: "dev" }] } }));
    const out = await call(find("list_channels"), { archived: true });
    expect(bridge.controls).toEqual([
      { callId: "call-1", runId: RUN_ID, tool: "list_channels", args: { archived: true } },
    ]);
    expect(out).toEqual({
      content: [{ type: "text", text: JSON.stringify({ channels: [{ name: "dev" }] }) }],
    });
  });

  it("서버가 ok:false 면 isError + 그 코드·문구(던지지 않는다)", async () => {
    const { find } = toolsOf(() => ({
      ok: false,
      error: { code: "FORBIDDEN", message: "이 일은 admin 이상만 할 수 있습니다(요청한 사람: @mia, member)" },
    }));
    const out = await call(find("set_channel_prompt"), { channelId: RUN_ID, prompt: "x" });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content[0]!.text)).toEqual({
      code: "FORBIDDEN",
      message: "이 일은 admin 이상만 할 수 있습니다(요청한 사람: @mia, member)",
    });
  });

  it("답을 못 받은 호출은 실패가 아니라 「결과를 모른다」", async () => {
    const { find } = toolsOf(() => ({ unknown: true }));
    const out = await call(find("update_channel"), { channelId: RUN_ID, name: "ops" });
    expect(out).toEqual({ isError: true, content: [{ type: "text", text: CONTROL_RESULT_UNKNOWN_MESSAGE }] });
  });

  it("막는 도구 목록에 제어 도구가 없고, 허용 목록에는 전부 있다 — 쓰기는 서버 확인 카드가 묻는다", () => {
    for (const name of CONTROL_TOOL_FULL_NAMES) expect(RUNNER_DISALLOWED_TOOLS).not.toContain(name);
    const o = buildQueryOptions(runSpec(), {
      baseEnv: {},
      mcpServer: {} as SdkMcpServer,
      resume: false,
    });
    for (const name of CONTROL_TOOL_FULL_NAMES) {
      expect(o.allowedTools).toContain(name);
      expect(o.disallowedTools).not.toContain(name);
    }
  });
});

describe("runOnce — 제어 도구는 지금 런의 runId 를 싣는다", () => {
  it("같은 세션의 다음 런이 그 사이에 열렸어도 앞 런의 호출은 앞 런의 runId(Review Focus 4)", async () => {
    const fake = createFakeSdk();
    const bridge = createFakeBridge();
    // 첫 런은 잠깐 쉬었다가 도구를 부른다 — 그 사이 같은 세션의 둘째 런이 시작해 도구를 부르고 끝난다
    fake.script(
      script.init(),
      { sleep: 60 },
      { callTool: { name: "get_channel", input: { channelId: RUN_ID } } },
      ...script.textTurn("msg_1", ["끝"]),
    );
    fake.script(
      script.init(),
      { callTool: { name: "get_run", input: { runId: RUN_ID } } },
      ...script.textTurn("msg_2", ["끝"]),
    );
    const first = runOnce(runSpec(), harness(fake, bridge));
    await new Promise((r) => setTimeout(r, 10));
    await runOnce(runSpec({ runId: RUN_2 }), harness(fake, bridge));
    await first;
    expect(bridge.controls.map((c) => [c.tool, c.runId])).toEqual([
      ["get_run", RUN_2],
      ["get_channel", RUN_ID],
    ]);
    expect(fake.calls[0]!.toolResults).toEqual([{ content: [{ type: "text", text: "null" }] }]);
  });
});

describe("createRunBridge.control — 끊김·시간 초과는 「결과를 모른다」", () => {
  const http = {
    upload: async () => {
      throw new Error("not used");
    },
    download: async () => {
      throw new Error("not used");
    },
  };
  const controlCall: RunnerControlCall = { callId: "c1", runId: RUN_ID, tool: "list_channels", args: {} };

  function fakeSocket(reply: () => Promise<unknown>) {
    const timeouts: number[] = [];
    const sent: Array<[string, unknown]> = [];
    const socket = {
      emit: () => true,
      timeout: (ms: number) => {
        timeouts.push(ms);
        return {
          emitWithAck: async (event: string, payload: unknown) => {
            sent.push([event, payload]);
            return reply();
          },
        };
      },
    };
    return { socket: socket as never, timeouts, sent };
  }

  it("ack 를 shared CONTROL_CALL_TIMEOUT_MS(카드 기한 + 여유)까지 기다린다 — 짧은 기본값이 없다", async () => {
    const f = fakeSocket(async () => ({ ok: true, data: [] }));
    const bridge = createRunBridge({ socket: f.socket, live: () => true, http, decisions: new Map() });
    expect(await bridge.control(controlCall)).toEqual({ ok: true, data: [] });
    expect(f.sent).toEqual([["control.call", controlCall]]);
    expect(f.timeouts).toEqual([CONTROL_CALL_TIMEOUT_MS]);
  });

  it("보내기 전에 끊겨 있었으면 ADAPTER_UNAVAILABLE — 서버에 닿지 않았으니 실패로 알린다", async () => {
    const f = fakeSocket(async () => ({ ok: true, data: [] }));
    const bridge = createRunBridge({ socket: f.socket, live: () => false, http, decisions: new Map() });
    expect(await bridge.control(controlCall)).toMatchObject({
      ok: false,
      error: { code: "ADAPTER_UNAVAILABLE" },
    });
    expect(f.sent).toEqual([]);
  });

  it("보낸 뒤 끊김(socket.io-client 의 거절)·시간 초과면 unknown", async () => {
    for (const message of ["socket has been disconnected", "operation has timed out"]) {
      const f = fakeSocket(async () => {
        throw new Error(message);
      });
      const bridge = createRunBridge({ socket: f.socket, live: () => true, http, decisions: new Map() });
      expect(await bridge.control(controlCall)).toEqual({ unknown: true });
    }
  });

  it("계약과 다른 ack 는 INTERNAL", async () => {
    const f = fakeSocket(async () => ({ ok: "yes" }));
    const bridge = createRunBridge({ socket: f.socket, live: () => true, http, decisions: new Map() });
    expect(await bridge.control(controlCall)).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
  });
});

describe("러너 제어 도구(러너 봇 2부 스펙 T7) — runnerControl 일 때만, 같은 control.call 길", () => {
  it("runnerControl 이면 CONTROL_TOOLS 뒤에 RUNNER_CONTROL_TOOLS, 아니면 CONTROL_TOOLS 만", () => {
    const off = createControlTools({ runId: RUN_ID, call: async () => ({ ok: true, data: null }) });
    expect(off.map((t) => t.name)).toEqual(CONTROL_TOOLS.map((t) => t.name));
    const on = createControlTools({
      runId: RUN_ID,
      call: async () => ({ ok: true, data: null }),
      runnerControl: true,
    });
    expect(on.map((t) => t.name)).toEqual([...CONTROL_TOOLS, ...RUNNER_CONTROL_TOOLS].map((t) => t.name));
    expect(RUNNER_CONTROL_TOOL_FULL_NAMES).toEqual(RUNNER_CONTROL_TOOLS.map((t) => `mcp__dodok__${t.name}`));
  });

  it("러너 제어 도구도 control.call 로 서버에 묻고 ack 를 결과로 — 대상 러너 id 를 싣지 않는다", async () => {
    const calls: RunnerControlCall[] = [];
    const tools = createControlTools({
      runId: RUN_ID,
      call: async (c) => {
        calls.push(c);
        return { ok: true, data: { message: "예약됨" } };
      },
      newId: () => "call-9",
      runnerControl: true,
    });
    const update = tools.find((t) => t.name === "request_runner_update")!;
    expect(await call(update, {})).toEqual({ content: [{ type: "text", text: '{"message":"예약됨"}' }] });
    expect(calls).toEqual([{ callId: "call-9", runId: RUN_ID, tool: "request_runner_update", args: {} }]);
  });
});
