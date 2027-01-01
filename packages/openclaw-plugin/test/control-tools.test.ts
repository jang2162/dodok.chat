import { readFileSync } from "node:fs";
import {
  type BridgeControlCall,
  CONTROL_RESULT_UNKNOWN_MESSAGE,
  AGENT_BOARD_TOOLS,
  AGENT_SURFACE_TOOLS,
  surfaceToolsFor,
  CONTROL_TOOLS,
  type ControlResult,
  type ControlUnknownResult,
  controlToolJsonSchema,
  opensConfirmCard,
} from "@dodok/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BridgeClient, BridgeRequestError } from "../src/bridge-client";
import { registerBridge, releaseBridge, setCorrelation } from "../src/bridge-registry";
import {
  automationTargets,
  CONTROL_PLUGIN_TOOL_NAMES,
  CONTROL_TOOL_PREFIX,
  type ControlAgentTool,
  createControlToolFactory,
} from "../src/control-tools";
// 진입점은 SDK(channel-core)를 불러 무겁다 — 테스트 제한시간 밖에서 불러 둔다
import entry from "../src/index";

const CH = "01a09fc9-d204-7551-89d6-38544d07a102";
const ROOT = "01a09fc9-d204-7551-89d6-38544d07a1aa";
const RUN_1 = "01a09fc9-d204-7551-89d6-38544d07a301";
const RUN_2 = "01a09fc9-d204-7551-89d6-38544d07a302";
// 다른 테스트 파일과 레지스트리(globalThis)를 나눠 쓰므로 이 파일만의 에이전트 id 로 세션 키를 만든다
const CHANNEL_KEY = `agent:ctl:dodok:channel:${CH}`;
const THREAD_KEY = `${CHANNEL_KEY}:thread:${ROOT}`;

let sent: BridgeControlCall[];
let reply: () => Promise<ControlResult | ControlUnknownResult>;
let bridge: BridgeClient;

beforeEach(() => {
  sent = [];
  reply = async () => ({ ok: true, data: { channels: [] } });
  bridge = {
    sendControl: async (call: BridgeControlCall) => {
      sent.push(call);
      return reply();
    },
  } as unknown as BridgeClient;
  registerBridge("default", bridge);
});

afterEach(() => {
  releaseBridge("default", bridge);
});

const factory = createControlToolFactory({ newId: () => "call-1" });
const toolOf = (tools: ControlAgentTool[] | null, name: string) =>
  tools!.find((t) => t.name === CONTROL_TOOL_PREFIX + name)!;

describe("제어 도구 팩토리 — dodok 세션에서만", () => {
  it("dodok 세션 키가 아니면(다른 채널·세션 문맥 없음) 도구를 내지 않는다", () => {
    expect(factory({})).toBeNull();
    expect(factory({ sessionKey: "agent:main:telegram:group:123" })).toBeNull();
    expect(factory({ sessionKey: "agent:main:main" })).toBeNull();
  });

  it("dodok 채널·스레드 세션이면 CONTROL_TOOLS 전부 — 이름은 dodok_ 접두, 설명·JSON Schema 는 shared 그대로", () => {
    for (const sessionKey of [CHANNEL_KEY, THREAD_KEY]) {
      const tools = factory({ sessionKey })!;
      expect(tools.map((t) => t.name)).toEqual(CONTROL_TOOLS.map((t) => `dodok_${t.name}`));
      for (const tool of CONTROL_TOOLS) {
        const found = toolOf(tools, tool.name);
        expect(found.description).toBe(tool.description);
        expect(found.parameters).toEqual(controlToolJsonSchema(tool));
        expect(found.label).toBeTruthy();
      }
    }
    expect(CONTROL_PLUGIN_TOOL_NAMES).toEqual([
      ...CONTROL_TOOLS.map((t) => `dodok_${t.name}`),
      "dodok_publish_document",
      "dodok_read_document",
      ...AGENT_BOARD_TOOLS.map((t) => `dodok_${t.name}`),
      "dodok_show_ui",
      "dodok_update_ui",
      "dodok_read_attachment",
    ]);
    // 세션 대화 id 를 얻는 길 — read_messages 가 conversationId 를 요구한다
    expect(CONTROL_PLUGIN_TOOL_NAMES).toContain("dodok_list_conversations");
  });

  it("자동화의 받는 곳을 적는 법은 그 서버에서만, 세션 목록의 설명에만 붙는다", () => {
    const make = (features: string[]) =>
      createControlToolFactory({
        getBridge: () => ({ supports: (f: string) => features.includes(f) }) as never,
      })({ sessionKey: CHANNEL_KEY })!;
    const [old, now] = [make([]), make(["channelPost"])];
    const changed = now.filter((t, i) => t.description !== old[i]!.description);
    expect(changed.map((t) => t.name)).toEqual(["dodok_list_conversations"]);
    expect(changed[0]!.description).toContain("One run posts to one session");
    expect(changed[0]!.description).not.toContain("/2w");
    const newest = make(["channelPost", "channelPostPeriod"]);
    expect(toolOf(newest, "list_conversations").description).toContain("/10d, /2w or /3mo");
    expect(automationTargets(true).length).toBeLessThan(530);
  });

  it("현황판을 아는 서버에서만 현황판 도구와 open_subsessions 의 항목 칸이 보인다", () => {
    const make = (features: string[]) =>
      createControlToolFactory({
        getBridge: () => ({ supports: (f: string) => features.includes(f) }) as never,
      })({ sessionKey: CHANNEL_KEY })!;
    const target = (tools: ControlAgentTool[]) =>
      JSON.stringify(toolOf(tools, "open_subsessions").parameters).includes("boardItemId");
    const names = (tools: ControlAgentTool[]) => tools.map((t) => t.name);
    const board = AGENT_BOARD_TOOLS.map((t) => `dodok_${t.name}`);
    expect(names(make(["documents"]))).not.toEqual(expect.arrayContaining([board[0]]));
    expect(target(make(["documents"]))).toBe(false);
    expect(names(make(["board"]))).toEqual(expect.arrayContaining(board));
    expect(target(make(["board"]))).toBe(true);
    // 채널을 받지 않는다 — 다른 채널의 현황판을 부를 길이 없다
    for (const name of board)
      expect(make(["board"]).find((t) => t.name === name)!.parameters).not.toHaveProperty(
        "properties.channelId",
      );
  });

  it("확인 카드를 띄우는 도구만 직접 부르게 한다 — Code Mode 안에서 부르면 카드가 떠 있는 채로 실행이 끝날 수 있다", () => {
    bridge.supports = () => true;
    bridge.updateSurface = async () => ({ surfaceId: "s", revision: 1 });
    const tools = factory({ sessionKey: CHANNEL_KEY })!;
    const direct = tools.filter((t) => t.catalogMode === "direct-only").map((t) => t.name);
    expect(direct).toEqual(
      [...CONTROL_TOOLS, ...AGENT_BOARD_TOOLS].filter(opensConfirmCard).map((t) => `dodok_${t.name}`),
    );
    expect(direct).toContain("dodok_add_channel_agent");
    expect(direct).toContain("dodok_create_board_items");
    for (const name of ["read_messages", "open_subsessions", "show_ui", "publish_document"])
      expect(toolOf(tools, name)).not.toHaveProperty("catalogMode");
  });

  it("매니페스트 contracts.tools 가 도구 이름과 같다 — 선언하지 않은 이름은 Gateway 가 등록을 거절한다", () => {
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    expect(manifest.contracts.tools).toEqual([...CONTROL_PLUGIN_TOOL_NAMES]);
  });
});

describe("플러그인 진입점 — registerTool", () => {
  it("full·tool-discovery 등록에서 팩토리를 매니페스트와 같은 names 로 등록한다", () => {
    for (const registrationMode of ["full", "tool-discovery"]) {
      const registered: Array<{ tool: unknown; opts: unknown }> = [];
      entry.register({
        registrationMode,
        runtime: {},
        registerChannel: () => undefined,
        registerTool: (tool: unknown, opts: unknown) => void registered.push({ tool, opts }),
      } as never);
      expect(registered).toHaveLength(1);
      expect(registered[0]!.opts).toEqual({ names: [...CONTROL_PLUGIN_TOOL_NAMES] });
      const make = registered[0]!.tool as (ctx: { sessionKey?: string }) => ControlAgentTool[] | null;
      // 연결이 문서를 알리지 않았다(옛 서버) — 이름은 등록돼 있어도 도구는 나오지 않는다
      expect(make({ sessionKey: CHANNEL_KEY })?.map((t) => t.name)).toEqual(
        CONTROL_TOOLS.map((t) => `dodok_${t.name}`),
      );
      expect(make({ sessionKey: "agent:main:main" })).toBeNull();
    }
  });
});

describe("제어 도구 실행 — control.call", () => {
  it("control.call {callId, sessionKey, runId: 그 세션 상관관계의 runId, tool: 접두 없는 이름, args} (Review Focus 4)", async () => {
    setCorrelation(THREAD_KEY, { runId: RUN_1, replyToInboundId: ROOT });
    const tool = toolOf(factory({ sessionKey: THREAD_KEY }), "get_channel");
    const out = await tool.execute("tc1", { channelId: CH });
    expect(sent).toEqual([
      {
        callId: "call-1",
        sessionKey: THREAD_KEY,
        runId: RUN_1,
        tool: "get_channel",
        args: { channelId: CH },
      },
    ]);
    expect(out).toEqual({
      content: [{ type: "text", text: JSON.stringify({ channels: [] }) }],
      details: { ok: true, channels: [] },
    });
  });

  it("객체가 아닌 params(배열·null·원시값)는 args {} 로 보낸다 — 서버 Zod 가 그 도구의 필드로 거른다", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1, replyToInboundId: ROOT });
    const tool = toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels");
    for (const params of [[1], null, "x", 7]) await tool.execute("tc1", params as never);
    expect(sent.map((call) => call.args)).toEqual([{}, {}, {}, {}]);
  });

  const callWith = async (tool: ControlAgentTool, hostRunId: string | undefined, id = "tc1") => {
    await tool.prepareBeforeToolCallParams(
      {},
      { toolCallId: id, hookContext: hostRunId === undefined ? undefined : { runId: hostRunId } },
    );
    return tool.execute(id, {});
  };

  it("같은 OpenClaw 런이면 보낸다 — runId 는 실행할 때의 상관관계(providerRunId 가 있으면 그것과 대조)", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1, providerRunId: "host-1" });
    const tool = toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels");
    setCorrelation(CHANNEL_KEY, { runId: RUN_2, providerRunId: "host-2" });
    await callWith(tool, "host-2");
    expect(sent.map((c) => c.runId)).toEqual([RUN_2]);
  });

  it("providerRunId 가 없으면 runId 와 대조한다", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1 });
    const tool = toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels");
    await callWith(tool, RUN_1);
    expect(sent).toHaveLength(1);
  });

  it("다른 OpenClaw 런의 늦은 호출은 보내지 않고 EXPIRED — 서버가 닫은 런이 같은 세션 다음 런의 권한을 빌리지 못하게(t5 리뷰 R1)", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1, providerRunId: "host-1" });
    const tool = toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels");
    setCorrelation(CHANNEL_KEY, { runId: RUN_2, providerRunId: "host-2" });
    const out = await callWith(tool, "host-1");
    expect(sent).toEqual([]);
    expect(out.details).toMatchObject({ ok: false, code: "EXPIRED" });
    expect(JSON.parse(out.content[0]!.text)).toMatchObject({
      message: "이 실행은 dodok에서 이미 끝났습니다",
    });
  });

  it("hookContext.runId 가 없으면 대조하지 않고 보낸다(호환)", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1, providerRunId: "host-1" });
    const tool = toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels");
    await callWith(tool, undefined);
    await tool.execute("never-prepared", {});
    expect(sent).toHaveLength(2);
  });

  it("훅이 잡은 런 id 는 한 호출에만 쓰인다 — 다음 호출(같은 toolCallId)로 새지 않는다", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1, providerRunId: "host-1" });
    const tool = toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels");
    await callWith(tool, "host-old");
    expect(sent).toEqual([]);
    await tool.execute("tc1", {});
    expect(sent).toHaveLength(1);
  });

  it("상관관계가 없으면(dodok 인바운드 없이 돈 런) 보내지 않고 오류 결과", async () => {
    const key = `agent:ctl-none:dodok:channel:${CH}`;
    const out = await toolOf(factory({ sessionKey: key }), "list_channels").execute("tc1", {});
    expect(sent).toEqual([]);
    expect(out.details).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(JSON.parse(out.content[0]!.text)).toMatchObject({ code: "NOT_FOUND" });
  });

  it("브리지가 없으면(globalThis 레지스트리에 없음) 오류 결과 — 던지지 않는다", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1 });
    releaseBridge("default", bridge);
    const out = await toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels").execute("tc1", {});
    expect(out.details).toMatchObject({ ok: false, code: "ADAPTER_UNAVAILABLE" });
  });

  it("계정은 도구 문맥의 agentAccountId — 그 계정의 브리지로 보낸다", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1 });
    const other: BridgeControlCall[] = [];
    const office = {
      sendControl: async (call: BridgeControlCall) => {
        other.push(call);
        return { ok: true as const, data: null };
      },
    } as unknown as BridgeClient;
    registerBridge("office", office);
    try {
      await toolOf(factory({ sessionKey: CHANNEL_KEY, agentAccountId: "office" }), "list_channels").execute(
        "tc1",
        {},
      );
    } finally {
      releaseBridge("office", office);
    }
    expect(other).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("서버가 ok:false 면 그 코드·문구, details.ok false(Gateway 가 오류로 본다)", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1 });
    reply = async () => ({ ok: false, error: { code: "FORBIDDEN", message: "@mia 가 거절했습니다" } });
    const out = await toolOf(factory({ sessionKey: CHANNEL_KEY }), "set_channel_prompt").execute("tc1", {
      channelId: CH,
      prompt: "규칙",
    });
    expect(out).toEqual({
      content: [
        { type: "text", text: JSON.stringify({ code: "FORBIDDEN", message: "@mia 가 거절했습니다" }) },
      ],
      details: { ok: false, code: "FORBIDDEN", message: "@mia 가 거절했습니다" },
    });
  });

  it("답을 못 받은 호출(끊김·시간 초과)은 「결과를 모른다」 — 실패 코드가 아니다(태스크 4 리뷰 L2)", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1 });
    reply = async () => ({ unknown: true });
    const out = await toolOf(factory({ sessionKey: CHANNEL_KEY }), "update_channel").execute("tc1", {
      channelId: CH,
      name: "ops",
    });
    expect(out).toEqual({
      content: [{ type: "text", text: CONTROL_RESULT_UNKNOWN_MESSAGE }],
      details: { ok: false, unknown: true, message: CONTROL_RESULT_UNKNOWN_MESSAGE },
    });
  });

  it("런이 이미 멈췄으면(signal aborted) 보내지 않는다 — 늦은 호출이 다음 인바운드의 runId 를 집지 않게", async () => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_2 });
    const controller = new AbortController();
    controller.abort();
    const out = await toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels").execute(
      "tc1",
      {},
      controller.signal,
    );
    expect(sent).toEqual([]);
    expect(out.details).toMatchObject({ ok: false, code: "EXPIRED" });
  });
});

describe("Code Mode — 프로그램은 content 가 아니라 details 를 받는다", () => {
  const resultOf = async (data: unknown) => {
    setCorrelation(CHANNEL_KEY, { runId: RUN_1 });
    reply = async () => ({ ok: true, data });
    const out = await toolOf(factory({ sessionKey: CHANNEL_KEY }), "list_channels").execute("tc1", {});
    return { shown: JSON.parse(out.content[0]!.text) as unknown, details: out.details };
  };

  it("모델이 보는 글과 같은 칸 이름으로 읽힌다 — 현황판 항목의 status 도 그대로", async () => {
    const item = { id: "b1", title: "할 일", status: "blocked" };
    expect(await resultOf(item)).toEqual({ shown: item, details: { ok: true, ...item } });
  });

  // OpenClaw 는 details 의 이 이름들을 도구의 실패나 보낼 파일로 읽는다(설치본 dist/tool-result-error-*.mjs)
  it.each(["ok", "success", "error", "exitCode", "timedOut", "media", "messageDelivery"])(
    "결과에 %s 칸이 있으면 data 로 싸고, 모델이 보는 글도 같은 모양이다",
    async (key) => {
      const data = { id: "r1", [key]: false };
      const wrapped = { ok: true, data };
      expect(await resultOf(data)).toEqual({ shown: wrapped, details: wrapped });
    },
  );

  it("객체가 아닌 결과도 읽힌다", async () => {
    expect(await resultOf([1])).toEqual({ shown: { ok: true, data: [1] }, details: { ok: true, data: [1] } });
    expect(await resultOf(null)).toEqual({ shown: null, details: { ok: true } });
  });
});

describe("카드 도구 — show_ui, update_ui", () => {
  const cards = (over: object = {}) => {
    const sentCards: unknown[] = [];
    const given = {
      supports: (f: string) => f === "a2ui",
      sendOutbound: async (m: unknown) => (sentCards.push(m), { messageId: "m", surfaceId: "srf_1" }),
      updateSurface: async (u: unknown) => (sentCards.push(u), { surfaceId: "srf_1", revision: 2 }),
      ...over,
    } as unknown as BridgeClient;
    const make = createControlToolFactory({ newId: () => "c1", getBridge: () => given });
    return { sentCards, tools: make({ sessionKey: THREAD_KEY }) };
  };

  it("서버가 a2ui 를 알리고 연결이 고치기를 보낼 줄 알 때만 낸다", () => {
    const names = (over: object) => cards(over).tools!.map((t) => t.name);
    expect(names({})).toEqual(expect.arrayContaining(["dodok_show_ui", "dodok_update_ui"]));
    for (const over of [{ supports: () => false }, { supports: undefined }, { updateSurface: undefined }])
      expect(names(over)).not.toContain("dodok_show_ui");
    const { description, parameters } = toolOf(cards().tools, "show_ui");
    expect(description).toBe(AGENT_SURFACE_TOOLS[0].description);
    expect(parameters).toEqual(controlToolJsonSchema(AGENT_SURFACE_TOOLS[0] as never));
  });

  it("폼의 설명은 서버가 a2uiForms 도 알릴 때만 싣는다", () => {
    const forms = cards({ supports: (f: string) => f === "a2ui" || f === "a2uiForms" });
    expect(toolOf(forms.tools, "show_ui").description).toBe(surfaceToolsFor({ forms: true })[0]?.description);
    expect(toolOf(forms.tools, "show_ui").description).toContain("ChoicePicker(");
  });

  const all = { supports: () => true };
  it("표, 이미지, 파일과 차트의 설명은 서버가 저마다 알릴 때만 싣는다", () => {
    const media = cards({ supports: (f: string) => f === "a2ui" || f === "a2uiMedia" });
    expect(toolOf(media.tools, "show_ui").description).toBe(
      surfaceToolsFor({ forms: false, media: true })[0]?.description,
    );
    const given = toolOf(cards(all).tools, "show_ui");
    expect(given.description).toContain("Chart(");
    expect(given.parameters["properties"]).toHaveProperty("files");
    expect(toolOf(cards().tools, "show_ui").parameters["properties"]).not.toHaveProperty("files");
  });

  it("files 는 문서와 같은 작업 폴더 로더로 읽어 첨부로 싣고, 하나라도 못 읽으면 보내지 않는다", async () => {
    setCorrelation(THREAD_KEY, { runId: RUN_1 });
    const uploads: object[] = [];
    const sentCards: unknown[] = [];
    const bridge = {
      ...all,
      updateSurface: async () => undefined,
      sendOutbound: async (m: unknown) => (sentCards.push(m), { messageId: "m", surfaceId: "srf_1" }),
      uploadFile: async (f: { name: string; bytes: Uint8Array }) => {
        uploads.push({ ...f, bytes: Buffer.from(f.bytes).toString() });
        return { id: RUN_2 };
      },
    } as unknown as BridgeClient;
    const loads: unknown[] = [];
    const make = createControlToolFactory({
      getBridge: () => bridge,
      loadFile: async (path, root) => {
        loads.push([path, root]);
        if (path !== "out/cost.csv")
          throw Object.assign(new Error(`${root}/x`), { code: "path-not-allowed" });
        return { buffer: Buffer.from("a,b"), contentType: "text/csv" };
      },
    });
    const call = (files: string[]) =>
      toolOf(make({ sessionKey: THREAD_KEY, workspaceDir: "/ws" }), "show_ui").execute("t", {
        text: "비용",
        ui: 'root = File("artifact://cost.csv")',
        files,
      });
    expect((await call(["out/cost.csv"])).details).toMatchObject({ ok: true });
    expect(loads).toEqual([["out/cost.csv", "/ws"]]);
    expect(uploads).toEqual([{ conversationId: CH, name: "cost.csv", mime: "text/csv", bytes: "a,b" }]);
    expect(sentCards).toMatchObject([{ attachmentIds: [RUN_2] }]);
    // 주소는 로더에 닿기 전에, 폴더 밖은 로더가 거절한다. 문구에 호스트 경로가 없다
    for (const bad of ["../secret.txt", "https://x.example/a.png", "file:///etc/passwd"]) {
      const out = await call([bad]);
      expect(out.details).toMatchObject({ ok: false, code: "VALIDATION" });
      expect(out.content[0]!.text).toContain("허용되지 않은 경로");
      expect(out.content[0]!.text).not.toContain("/ws");
      setCorrelation(THREAD_KEY, { runId: RUN_1 });
    }
    expect(loads).toHaveLength(2);
    expect(sentCards).toHaveLength(1);
  });

  it("그 세션의 스레드와 실행으로 보내고 고친다", async () => {
    setCorrelation(THREAD_KEY, { runId: RUN_1, replyToInboundId: RUN_2 });
    const { sentCards, tools } = cards();
    const shown = await toolOf(tools, "show_ui").execute("t1", { text: "배포", ui: 'root = Text("a")' });
    expect(shown).toEqual({
      content: [{ type: "text", text: '{"messageId":"m","surfaceId":"srf_1"}' }],
      details: { ok: true, messageId: "m", surfaceId: "srf_1" },
    });
    await toolOf(tools, "update_ui").execute("t2", { surfaceId: "srf_1", ui: "$/a = 1" });
    const at = { conversationId: CH, agentId: "ctl", sessionKey: THREAD_KEY, threadId: ROOT, runId: RUN_1 };
    expect(sentCards).toEqual([
      expect.objectContaining({
        ...at,
        text: "배포",
        replyToInboundId: RUN_2,
        surface: { format: "express", code: 'root = Text("a")', ttlMs: 1_800_000, reusable: false },
      }),
      expect.objectContaining({ ...at, surfaceId: "srf_1", format: "express", code: "$/a = 1" }),
    ]);
  });

  it("거절 문구가 도구 결과로 오고, 세 번 틀리면 도구를 다시 받아도 더 보내지 않는다", async () => {
    setCorrelation(THREAD_KEY, { runId: RUN_1 });
    let calls = 0;
    const given = {
      supports: () => true,
      updateSurface: async () => undefined,
      sendOutbound: async () => {
        calls++;
        throw new BridgeRequestError({ code: "VALIDATION", message: "`Colum` 은 없는 부품입니다" });
      },
    } as unknown as BridgeClient;
    const make = createControlToolFactory({ getBridge: () => given });
    const call = () =>
      toolOf(make({ sessionKey: THREAD_KEY }), "show_ui").execute("t", { text: "a", ui: "root = Colum([])" });
    expect(await call()).toEqual({
      content: [{ type: "text", text: "VALIDATION: `Colum` 은 없는 부품입니다" }],
      details: { ok: false, code: "VALIDATION", message: "VALIDATION: `Colum` 은 없는 부품입니다" },
    });
    for (let i = 0; i < 3; i++) await call();
    expect((await call()).content[0]!.text).toContain("보통 글로 답하세요");
    expect(calls).toBe(3);
  });
});
