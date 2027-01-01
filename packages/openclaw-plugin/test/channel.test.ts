// channel.ts 는 SDK 를 import 한다 — 여기서는 핀 SDK(openclaw)의 실제 route 빌더를 그대로 부른다
import {
  BRIDGE_PROTOCOL,
  BridgeHello,
  CONVERSATION_ONLY_REASON,
  type InboundDeliver,
  parseDodokSessionKey,
  OutboundMessage,
} from "@dodok/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeClient } from "../src/bridge-client";
import {
  CHAT_KINDS_LIMIT,
  getConversationChatType,
  registerBridge,
  releaseBridge,
  setConversationChatType,
} from "../src/bridge-registry";
import { resolveStableChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  continuingSession,
  dispatchInbound,
  DODOK_BRIDGE_CAPABILITIES,
  pluginHello,
  DODOK_COMMAND_INGRESS,
  dodokChannelPlugin,
  dodokIngressConversation,
  inboundTurnParts,
  rememberSessionGeneration,
  routeInboundConversation,
} from "../src/channel";
import { setDodokRuntime } from "../src/runtime";
import { sessionGenerations } from "../src/session-continuity";
import { THREAD_ONLY_REASON } from "../src/outbound";

const CH = "01a09fc9-d204-7551-89d6-38544d07a102";
const OTHER_CH = "01a09fc9-d204-7551-89d6-38544d07a1cc";
const ROOT = "01a09fc9-d204-7551-89d6-38544d07a1aa";
const CHANNEL_KEY = `agent:main:dodok:channel:${CH}`;
const THREAD_KEY = `${CHANNEL_KEY}:thread:${ROOT}`;

type Plugin = {
  messaging: {
    normalizeTarget: (raw: string) => string | undefined;
    resolveOutboundSessionRoute: (
      params: Record<string, unknown>,
    ) => { sessionKey: string; chatType: string; peer: { kind: string; id: string } } | null;
  };
  threading: { matchesToolContextTarget: (p: Record<string, unknown>) => boolean };
  actions: { handleAction: (ctx: Record<string, unknown>) => Promise<unknown> };
  outbound: Record<
    "sendText" | "sendMedia",
    (ctx: Record<string, unknown>) => Promise<{ messageId: string }>
  >;
};
const plugin = dodokChannelPlugin as unknown as Plugin;

let sent: OutboundMessage[];
let bridge: BridgeClient;

beforeEach(() => {
  sent = [];
  bridge = {
    sendOutbound: async (message: OutboundMessage) => {
      sent.push(message);
      return { messageId: `m${sent.length}` };
    },
  } as unknown as BridgeClient;
  registerBridge("default", bridge);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  releaseBridge("default", bridge);
  vi.restoreAllMocks();
});

describe("resolveOutboundSessionRoute — 스레드 인식(ADR 0006 「아웃바운드와 delivery-mirror 누수」 절)", () => {
  const route = (params: Record<string, unknown>) =>
    plugin.messaging.resolveOutboundSessionRoute({
      cfg: {},
      agentId: "main",
      accountId: "default",
      target: `session:${CH}`,
      ...params,
    });

  it("스레드 세션의 같은 채널 전송은 스레드 세션 키로 — mirror 가 채널 전사에 새지 않는다", () => {
    expect(route({ currentSessionKey: THREAD_KEY })?.sessionKey).toBe(THREAD_KEY);
  });

  it("channel: 은 채널이라 대화의 전사와 다른 자리다 — 옛 채널은 「이전 대화」와 id 가 같다", () => {
    for (const target of [`channel:${CH}`, `channel:${CH}/daily`]) {
      const at = route({ target, currentSessionKey: "agent:main:cron:j:run:r" });
      expect(at).toMatchObject({ sessionKey: `agent:main:dodok:channel:new-${CH}`, to: target });
      expect(parseDodokSessionKey(at!.sessionKey)).toBeUndefined();
    }
  });

  it("옛 문맥의 channel:<세션 ID> 는 그 세션 안이거나 스레드가 있으면 세션이다", () => {
    const target = `channel:${CH}`;
    expect(route({ target, currentSessionKey: CHANNEL_KEY })?.sessionKey).toBe(CHANNEL_KEY);
    expect(route({ target, currentSessionKey: THREAD_KEY })?.sessionKey).toBe(THREAD_KEY);
    expect(route({ target, threadId: ROOT })?.sessionKey).toBe(THREAD_KEY);
  });

  it("같은 대화면 접두어가 달라도 코어에 같은 곳이라고 답한다", () => {
    const same = (target: string, current: string) =>
      plugin.threading.matchesToolContextTarget({ target, toolContext: { currentChannelId: current } });
    expect(same(CH, `channel:${CH}`)).toBe(true);
    expect(same(`session:${CH}`, `channel:${CH}`)).toBe(true);
    expect(same(`session:${OTHER_CH}`, `channel:${CH}`)).toBe(false);
    expect(same("general", "general")).toBe(false);
  });

  it("threadId 가 먼저다 — 세션 문맥이 없는 코어 전송도 스레드로", () => {
    expect(route({ threadId: ROOT.toUpperCase() })?.sessionKey).toBe(THREAD_KEY);
  });

  it("스레드 세션에 다른 threadId 가 오면 그 다른 스레드 키 — precedence 가 threadId 먼저임을 고정한다", () => {
    const otherRoot = "01a09fc9-d204-7551-89d6-38544d07a1bb";
    expect(route({ currentSessionKey: THREAD_KEY, threadId: otherRoot })?.sessionKey).toBe(
      `${CHANNEL_KEY}:thread:${otherRoot}`,
    );
  });

  it("replyToId(인바운드 메시지 id)로는 스레드를 만들지 않는다 — 기본 precedence 를 쓰지 않는다", () => {
    expect(route({ currentSessionKey: THREAD_KEY, replyToId: OTHER_CH })?.sessionKey).toBe(THREAD_KEY);
    expect(route({ replyToId: OTHER_CH })?.sessionKey).toBe(CHANNEL_KEY);
  });

  it("채널 세션은 threadId 인자가 있어도 채널 키 — handleAction 이 그 인자를 쓰지 않는 것과 맞춘다", () => {
    expect(route({ currentSessionKey: CHANNEL_KEY, threadId: ROOT })?.sessionKey).toBe(CHANNEL_KEY);
    expect(route({ currentSessionKey: CHANNEL_KEY })?.sessionKey).toBe(CHANNEL_KEY);
  });

  it("다른 채널 대상이면 그 채널 키 — 스레드를 끌고 가지 않는다", () => {
    expect(route({ currentSessionKey: THREAD_KEY, target: `session:${OTHER_CH}` })?.sessionKey).toBe(
      `agent:main:dodok:channel:${OTHER_CH}`,
    );
  });

  it("dodok 대상이 아니면 null", () => {
    expect(route({ target: "channel:general" })).toBeNull();
  });
  it("인바운드가 direct 로 넘긴 대화는 chatType 만 direct — peer 는 channel, 키는 그대로(main 으로 가지 않는다)", () => {
    const DM = "01a09fc9-d204-7551-89d6-38544d07a1dd";
    expect(route({ target: `channel:${DM}` })).toMatchObject({ chatType: "channel" });
    setConversationChatType(DM, "direct");
    const r = route({ target: `channel:${DM}`, currentSessionKey: `agent:main:dodok:channel:${DM}` });
    expect(r).toMatchObject({
      chatType: "direct",
      peer: { kind: "channel", id: DM },
      sessionKey: `agent:main:dodok:channel:${DM}`,
    });
    // 다음 인바운드가 channel 이면(주인이 바뀌었다) 되돌린다
    setConversationChatType(DM, "channel");
    expect(route({ target: `channel:${DM}` })).toMatchObject({ chatType: "channel" });
    expect(route({})).toMatchObject({ chatType: "channel" });
  });

  it("상한으로 맵에서 밀려난 direct 대화는 channel 로 떨어진다 — 세션 키·peer 는 그대로", () => {
    const DM = "01a09fc9-d204-7551-89d6-38544d07a1ee";
    const key = `agent:main:dodok:channel:${DM}`;
    setConversationChatType(DM, "direct");
    expect(route({ target: `channel:${DM}`, currentSessionKey: key })).toMatchObject({ chatType: "direct" });
    for (let n = 0; n < CHAT_KINDS_LIMIT; n++) setConversationChatType(`filler-${n}`, "channel");
    expect(route({ target: `channel:${DM}`, currentSessionKey: key })).toMatchObject({
      chatType: "channel",
      peer: { kind: "channel", id: DM },
      sessionKey: key,
    });
  });
});

describe("routeInboundConversation — dispatchInbound 가 ingress 에 넘기는 대화와 아웃바운드가 쓸 kind", () => {
  const facts = (kind: "channel" | "direct", conversationId: string) => ({
    conversationId,
    conversation: { kind, id: conversationId, label: conversationId },
  });

  it("direct facts 면 ingress 가 direct·allowFrom 을 받고, 그 대화의 kind 가 direct 로 적힌다", () => {
    const DM = "01a09fc9-d204-7551-89d6-38544d07a1f1";
    expect(routeInboundConversation(facts("direct", DM))).toEqual({
      conversation: { kind: "direct", id: DM },
      allowFrom: ["*"],
    });
    expect(getConversationChatType(DM)).toBe("direct");
  });

  it("channel facts 면 ingress 는 channel, 적힌 kind 도 channel 로 되돌린다", () => {
    const DM = "01a09fc9-d204-7551-89d6-38544d07a1f2";
    setConversationChatType(DM, "direct");
    expect(routeInboundConversation(facts("channel", DM))).toEqual({
      conversation: { kind: "channel", id: DM },
    });
    expect(getConversationChatType(DM)).toBe("channel");
  });
});

describe("dodokIngressConversation — direct 는 allowFrom 와일드카드를 함께(없으면 핀 SDK 가 drop)", () => {
  const ingress = (kind: "channel" | "direct", command = false) =>
    resolveStableChannelMessageIngress({
      channelId: "dodok",
      accountId: "default",
      cfg: {},
      identity: { key: "sender", entryIdPrefix: "dodok-entry" },
      subject: { stableId: "user:mia" },
      ...dodokIngressConversation({ kind, id: "c1" }),
      dmPolicy: "open",
      groupPolicy: "open",
      ...(command ? { command: { ...DODOK_COMMAND_INGRESS } } : {}),
    });

  it("channel 은 allowFrom 없이, direct 는 allowFrom ['*']", () => {
    expect(dodokIngressConversation({ kind: "channel", id: "c1" })).toEqual({
      conversation: { kind: "channel", id: "c1" },
    });
    expect(dodokIngressConversation({ kind: "direct", id: "c1" })).toEqual({
      conversation: { kind: "direct", id: "c1" },
      allowFrom: ["*"],
    });
  });

  it("핀 SDK — 둘 다 dispatch, 명령 갈래도 둘 다 authorized", async () => {
    for (const kind of ["channel", "direct"] as const) {
      expect((await ingress(kind)).ingress.admission).toBe("dispatch");
      expect((await ingress(kind, true)).commandAccess).toMatchObject({ requested: true, authorized: true });
    }
  });
});

describe("handleAction — 스레드 세션", () => {
  const act = (params: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    plugin.actions.handleAction({
      channel: "dodok",
      action: "send",
      cfg: {},
      accountId: "default",
      agentId: "main",
      sessionKey: THREAD_KEY,
      params,
      ...extra,
    });

  it("세션 키에서 스레드를 풀어 OutboundMessage.threadId 에 싣는다", async () => {
    await act({ to: `channel:${CH}`, message: "스레드 답" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      conversationId: CH,
      threadId: ROOT,
      sessionKey: THREAD_KEY,
      text: "스레드 답",
    });
  });

  it.each([
    ["다른 채널", { to: `channel:${OTHER_CH}`, message: "x" }, CONVERSATION_ONLY_REASON],
    ["최상위를 뜻하는 threadId", { to: `channel:${CH}`, message: "x", threadId: "top" }, THREAD_ONLY_REASON],
  ])("%s — 고정 사유 ToolInputError, 전송 없음", async (_label, params, reason) => {
    await expect(act(params)).rejects.toMatchObject({ name: "ToolInputError", message: reason });
    expect(sent).toHaveLength(0);
  });

  it("[Review Focus 4] 채널 세션도 다른 대화(같은 채널의 다른 세션) 대상이면 고정 사유 ToolInputError, 전송 없음", async () => {
    await expect(
      act({ to: `channel:${OTHER_CH}`, message: "x" }, { sessionKey: CHANNEL_KEY }),
    ).rejects.toMatchObject({ name: "ToolInputError", message: CONVERSATION_ONLY_REASON });
    expect(sent).toHaveLength(0);
  });

  it("toolContext.currentThreadTs 는 대조만 — 다르면 warn 하고 세션 키대로 보낸다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await act({ message: "x" }, { toolContext: { currentThreadTs: OTHER_CH } });
    expect(sent[0]?.threadId).toBe(ROOT);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("dodok:tool-send-thread-mismatch"));
  });

  it("toolContext.currentThreadTs 가 같으면(대소문자 무시) warn 하지 않는다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await act({ message: "x" }, { toolContext: { currentThreadTs: ROOT.toUpperCase() } });
    expect(warn).not.toHaveBeenCalled();
  });

  it("채널 세션 전송에는 threadId 가 없다", async () => {
    await act({ message: "x" }, { sessionKey: CHANNEL_KEY });
    expect(sent[0]).not.toHaveProperty("threadId");
    expect(sent[0]).not.toHaveProperty("unprompted");
  });
});

describe("sendText·sendMedia — 코어가 먼저 보내는 글(자동화의 결과, 늦은 답장)", () => {
  const CRON_KEY = "agent:main:cron:0192f000-0000-7000-8000-00000000c001:run:r1";
  const send = (over: Record<string, unknown> = {}) =>
    plugin.outbound.sendText({
      cfg: {},
      to: `session:${CH}`,
      text: "결과",
      accountId: "default",
      sessionKey: CRON_KEY,
      ...over,
    });

  it("자동화의 실행 — 세션 키의 에이전트가 그 대화의 자기 세션으로 보낸다", async () => {
    await send();
    expect(sent[0]).toMatchObject({
      conversationId: CH,
      agentId: "main",
      sessionKey: CHANNEL_KEY,
      unprompted: "proactive",
    });
    expect(sent[0]).not.toHaveProperty("threadId");
    expect(sent[0]).not.toHaveProperty("runId");
  });

  it("세션으로 적으면 그 세션 — 스레드를 정한 옛 channel:<세션 ID> 도", async () => {
    await send({ to: CH });
    await send({ to: `channel:${CH}`, threadId: ROOT });
    expect(sent.map((m) => [m.conversationId, m.channelPost])).toEqual([
      [CH, undefined],
      [CH, undefined],
    ]);
  });

  it("channel: 이면 어느 작업의 어느 실행인지 싣는다 — 이름은 코어가 줄 때만", async () => {
    const jobId = CRON_KEY.split(":")[3];
    const deps = (getJob: unknown) => ({ cron: { getJob } });
    await send({ to: `channel:${CH}`, deps: deps(async (id: string) => ({ name: `작업 ${id === jobId}` })) });
    await send({ to: `channel:${CH}/daily`, deps: deps(() => ({ name: "가".repeat(300) })) });
    await send({
      to: `channel:${CH}`,
      deps: deps(() => {
        throw new Error("x");
      }),
    });
    await send({ to: `channel:${CH}` });
    expect(sent.map((m) => m.channelPost)).toEqual([
      { daily: false, jobId, runId: "r1", jobName: "작업 true" },
      { daily: true, jobId, runId: "r1", jobName: "가".repeat(200) },
      { daily: false, jobId, runId: "r1" },
      { daily: false, jobId, runId: "r1" },
    ]);
    for (const m of sent) {
      expect(m).toMatchObject({ conversationId: CH, unprompted: "proactive" });
      expect(() => OutboundMessage.parse(m)).not.toThrow();
    }
  });

  it("기간을 적으면 그 기간을 싣는다 — /1d 는 옛 서버도 아는 daily 로", async () => {
    for (const s of ["2w", "10D", "3mo", "1d"]) await send({ to: `channel:${CH}/${s}` });
    expect(sent.map((m) => [m.channelPost?.daily, m.channelPost?.period])).toEqual([
      [false, { every: 2, unit: "week" }],
      [false, { every: 10, unit: "day" }],
      [false, { every: 3, unit: "month" }],
      [true, undefined],
    ]);
  });

  it("첫 줄의 지시는 떼어 따로 싣는다 — 세션으로 보내는 작업은 줄만 떼고, 늦은 답장은 그대로 둔다", async () => {
    const text = "[[dodok session: AI 뉴스]]\n본문";
    await send({ to: `channel:${CH}`, text });
    await send({ text });
    await send({ text, to: `channel:${CH}`, sessionKey: CHANNEL_KEY });
    expect(sent.map((m) => [m.text, m.channelPost?.session, m.unprompted])).toEqual([
      ["본문", "AI 뉴스", "proactive"],
      ["본문", undefined, "proactive"],
      [text, undefined, "late"],
    ]);
    await expect(send({ to: `channel:${CH}`, text: "[[dodok session: 만]]" })).rejects.toThrow(
      "보낼 글이 없",
    );
    expect(sent).toHaveLength(3);
  });

  it("모르는 꼴은 짐작하지 않고 쓸 수 있는 셋을 적는다", async () => {
    for (const to of [`channel:${CH}/weekly`, `session:${CH}/daily`, "general"])
      await expect(send({ to })).rejects.toThrow("channel:<채널 ID>/daily");
    expect(sent).toEqual([]);
  });

  it("그 대화 세션의 늦은 답장 — 스레드 세션이면 코어가 스레드를 안 줘도 그 스레드로", async () => {
    await send({ sessionKey: CHANNEL_KEY });
    await send({ sessionKey: THREAD_KEY });
    expect(sent.map((m) => [m.sessionKey, m.threadId, m.unprompted])).toEqual([
      [CHANNEL_KEY, undefined, "late"],
      [THREAD_KEY, ROOT, "late"],
    ]);
  });

  it.each(["agent:main:main", "agent:main:telegram:direct:1", "agent:main:subagent:x"])(
    "자동화도 dodok 대화도 아닌 세션(%s)은 거절한다 — 다른 메신저의 사람이 글을 넣는 길이 된다",
    async (sessionKey) => {
      await expect(send({ sessionKey })).rejects.toThrow("cron");
      expect(sent).toEqual([]);
    },
  );

  it("ctx.threadId 를 OutboundMessage.threadId 로 — 스레드 런의 오류 알림이 채널 최상위로 가지 않는다", async () => {
    await send({ threadId: ROOT });
    expect(sent[0]).toMatchObject({ threadId: ROOT, sessionKey: THREAD_KEY });
    await expect(send({ threadId: 17 })).rejects.toThrow("threadId");
    expect(sent).toHaveLength(1);
  });

  it.each([undefined, null, "", "main", "global"])(
    "세션 키가 %s 이면 누가 보내는지 모른다 — 지어내지 않고 까닭을 말한다",
    async (sessionKey) => {
      await expect(send({ sessionKey })).rejects.toThrow("어느 에이전트의 글인지");
      expect(sent).toEqual([]);
    },
  );

  it("dodok 대화에서 돈 실행은 그 대화에만 보낸다", async () => {
    await expect(send({ sessionKey: CHANNEL_KEY, to: `channel:${OTHER_CH}` })).rejects.toThrow(
      CONVERSATION_ONLY_REASON,
    );
    await expect(send({ sessionKey: THREAD_KEY, threadId: OTHER_CH })).rejects.toThrow(THREAD_ONLY_REASON);
    expect(sent).toEqual([]);
  });

  it("실패해서 코어가 다시 보내면 같은 outboundId — 서버가 이미 저장했으면 두 번 저장하지 않는다", async () => {
    const ids: string[] = [];
    let fail = true;
    bridge.sendOutbound = async (message: OutboundMessage) => {
      ids.push(message.outboundId);
      if (fail) throw new Error("timeout");
      return { messageId: "m" };
    };
    await expect(send({ text: "다시" })).rejects.toThrow("timeout");
    await expect(send({ text: "다른 글" })).rejects.toThrow("timeout");
    fail = false;
    await send({ text: "다시" });
    // 보낸 뒤의 같은 글은 새 글이다
    await send({ text: "다시" });
    expect(ids[2]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
  });

  it("첨부를 못 올려도 글은 보내고, 빠진 까닭을 글에 적는다", async () => {
    await plugin.outbound.sendMedia({
      cfg: {
        channels: { dodok: { accounts: { default: { bridgeUrl: "ws://127.0.0.1:1/bridge", token: "t" } } } },
      },
      to: `session:${CH}`,
      text: "그림",
      accountId: "default",
      sessionKey: CRON_KEY,
      mediaUrl: "/no/such/pic.png",
    });
    expect(sent[0]).toMatchObject({ agentId: "main", sessionKey: CHANNEL_KEY, attachmentIds: [] });
    expect(sent[0]?.text).toMatch(/^그림\n[\s\S]*pic\.png/);
  });
});

describe("hello capabilities", () => {
  it("스레드와 제어 도구를 안다고 알린다 — control 이 없으면 서버가 control.call 을 거절한다", () => {
    expect(DODOK_BRIDGE_CAPABILITIES).toEqual([
      "run_id_in_outbound",
      "config.set",
      "threads",
      "control",
      "commands",
      "remoteUpdate",
      "threadUpdates",
      "outOfScope",
      "npmUpdate",
      "messageChanges",
      "documents",
      "boardSelfAdd",
      "a2ui",
      "launchdUpdate",
      "updateGuard",
    ]);
  });

  it("hello 는 빌드된 브리지 프로토콜과 npm 갈래 능력을 싣는다(플러그인 npm 배포 D3·D6)", () => {
    const hello = pluginHello({ gatewayVersion: "2026.11.10", remoteUpdate: true });
    expect(hello).toMatchObject({
      pluginId: "dodok",
      protocol: BRIDGE_PROTOCOL,
      gatewayVersion: "2026.11.10",
      remoteUpdate: true,
    });
    expect(hello.capabilities).toContain("npmUpdate");
    expect(BridgeHello.parse(hello).protocol).toBe(1);
    expect(hello).not.toHaveProperty("lastUpdate");
  });

  it("hello capabilities include commands", () => {
    expect(DODOK_BRIDGE_CAPABILITIES).toContain("commands");
  });
});

describe("명령 갈래(에이전트 명령 스펙 5.4·C12)", () => {
  const delivery = (over: Partial<InboundDeliver> = {}): InboundDeliver =>
    ({
      deliveryId: "0192f000-0000-7000-8000-00000000d001",
      kind: "message",
      channelId: "0192f000-0000-7000-8000-00000000c001",
      conversationId: "0192f000-0000-7000-8000-00000000c001",
      conversationTitle: "대화",
      agentId: "dev",
      sessionKey: "agent:dev:dodok:channel:0192f000-0000-7000-8000-00000000c001",
      runId: "0192f000-0000-7000-8000-00000000a001",
      message: {
        id: "0192f000-0000-7000-8000-00000000b001",
        author: { type: "user", handle: "mia", displayName: "Mia" },
        text: "@dev /status",
        attachments: [],
        ts: "2026-11-21T00:00:00.000Z",
      },
      context: { recentMessages: [], participants: [], relayRules: "" },
      options: {},
      ...over,
    }) as InboundDeliver;
  const opts = {
    body: "[머리말]\n@dev /status",
    rawBody: "@dev /status",
    systemPrompt: "채널",
    promptContext: ["대화"],
  };

  it("command delivery enables command interpretation with raw body", () => {
    const parts = inboundTurnParts(delivery({ command: { name: "think", args: "high" } }), opts);
    expect(parts.message).toEqual({
      body: "/think high",
      bodyForAgent: "/think high",
      rawBody: "/think high",
      commandBody: "/think high",
    });
    // 해석을 켠다 — 머리말·대화 동봉 없음
    expect(parts.extra).toEqual({ GroupSystemPrompt: "채널" });
    expect(parts.extra).not.toHaveProperty("CommandInterpretationSuppressed");
    expect(parts.ingressCommand).toEqual(DODOK_COMMAND_INGRESS);
  });

  it("plain delivery keeps CommandInterpretationSuppressed", () => {
    const parts = inboundTurnParts(delivery(), opts);
    expect(parts.extra).toEqual({
      CommandInterpretationSuppressed: true,
      GroupSystemPrompt: "채널",
      ChannelPromptContext: ["대화"],
    });
    expect(parts.message).toEqual({
      body: opts.body,
      bodyForAgent: opts.body,
      rawBody: opts.rawBody,
      commandBody: opts.rawBody,
    });
    expect(parts.ingressCommand).toBeUndefined();
  });

  it('plain text "/model x" stays suppressed', () => {
    const plain = { body: "/model x", rawBody: "/model x" };
    const parts = inboundTurnParts(delivery({ message: { ...delivery().message, text: "/model x" } }), plain);
    expect(parts.extra.CommandInterpretationSuppressed).toBe(true);
    expect(parts.ingressCommand).toBeUndefined();
  });

  it("blocked openclaw command rejected", () => {
    expect(() => inboundTurnParts(delivery({ command: { name: "restart", args: "" } }), opts)).toThrow(
      /blocked command/,
    );
    expect(() => inboundTurnParts(delivery({ command: { name: "model", args: "opus -g" } }), opts)).toThrow();
    expect(() => inboundTurnParts(delivery({ command: { name: "new", args: "" } }), opts)).toThrow();
  });

  it("인자에 다른 `/` 지시어를 끼운 명령은 막는다 — Gateway 가 본문 어디서든 지시어를 뽑는다", () => {
    for (const command of [
      { name: "think", args: "high /elevated full" },
      { name: "verbose", args: "on /model x -g" },
      { name: "skill", args: "x\n/exec host=gateway" },
    ]) {
      expect(() => inboundTurnParts(delivery({ command }), opts)).toThrow(/다른 `\/` 명령/);
    }
    expect(
      inboundTurnParts(delivery({ command: { name: "skill", args: "review src/a.ts" } }), opts).message.body,
    ).toBe("/skill review src/a.ts");
  });

  it("핀 SDK 의 ingress — 명령 게이트를 주면 허가, 안 주면 게이트가 없다", async () => {
    const base = {
      channelId: "dodok",
      accountId: "default",
      cfg: {},
      identity: { key: "sender", entryIdPrefix: "dodok-entry" },
      subject: { stableId: "user:mia" },
      conversation: { kind: "channel" as const, id: "c1" },
      dmPolicy: "open" as const,
      groupPolicy: "open" as const,
    };
    const withCommand = await resolveStableChannelMessageIngress({
      ...base,
      command: { ...DODOK_COMMAND_INGRESS },
    });
    expect(withCommand.commandAccess).toMatchObject({ requested: true, authorized: true });
    const plain = await resolveStableChannelMessageIngress(base);
    expect(plain.commandAccess.authorized).toBe(false);
  });
});

describe("이어 감 판정 — 런 시작 때 적은 세대와 다음 전달(session-continuity.ts)", () => {
  const cfg = {} as Parameters<typeof continuingSession>[1];
  const logger = { warn: vi.fn() };
  const key = CHANNEL_KEY;
  const delivery = (deliveredUpTo?: string): InboundDeliver =>
    ({
      deliveryId: "0192f000-0000-7000-8000-00000000d002",
      kind: "message",
      channelId: CH,
      conversationId: CH,
      conversationTitle: "대화",
      agentId: "main",
      sessionKey: key,
      runId: "0192f000-0000-7000-8000-00000000a002",
      message: {
        id: "0192f000-0000-7000-8000-00000000b002",
        author: { type: "user", handle: "mia", displayName: "Mia" },
        text: "@main 안녕",
        attachments: [],
        ts: "2026-11-27T00:05:00.000Z",
      },
      context: {
        recentMessages: [],
        participants: [],
        relayRules: "",
        ...(deliveredUpTo ? { deliveredUpTo } : {}),
      },
      options: {},
    }) as InboundDeliver;
  let current:
    | { sessionId: string; lifecycleRevision?: string; updatedAt: number; compactionCount?: number }
    | undefined;
  const read = vi.fn(async () => current);
  beforeEach(() => {
    sessionGenerations.forget(key);
    current = { sessionId: "s1", lifecycleRevision: "r1", updatedAt: Date.now(), compactionCount: 0 };
    read.mockClear();
    logger.warn.mockClear();
  });

  it("런 시작 때 적은 세대가 지금 항목과 같고 서버 커서가 있으면 이어 간다 — 판정은 기억을 지운다", async () => {
    await rememberSessionGeneration("main", key, logger, read);
    expect(await continuingSession(delivery("2026-11-27T00:00:00.000Z"), cfg, logger, read)).toBe(true);
    // 이 전달의 런이 시작되지 않았으면(drop·오류) 다음 전달은 전부 싣는다
    expect(await continuingSession(delivery("2026-11-27T00:00:00.000Z"), cfg, logger, read)).toBe(false);
  });

  it("서버 커서가 없으면(옛 서버·새 세션) 세션을 읽지 않고 전부", async () => {
    await rememberSessionGeneration("main", key, logger, read);
    read.mockClear();
    expect(await continuingSession(delivery(), cfg, logger, read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("런 시작 뒤 OpenClaw /new·control UI 리셋 — 같은 sessionId·새 lifecycleRevision·compactionCount 0 이면 전부", async () => {
    await rememberSessionGeneration("main", key, logger, read);
    current = { sessionId: "s1", lifecycleRevision: "r2", updatedAt: Date.now(), compactionCount: 0 };
    expect(await continuingSession(delivery("2026-11-27T00:00:00.000Z"), cfg, logger, read)).toBe(false);
  });

  it("인바운드로 생긴 세션(lifecycleRevision 없음)을 처음 리셋하면(값이 생김) 전부, 리셋 전에는 이어 간다", async () => {
    current = { sessionId: "s1", updatedAt: Date.now(), compactionCount: 0 };
    await rememberSessionGeneration("main", key, logger, read);
    expect(await continuingSession(delivery("2026-11-27T00:00:00.000Z"), cfg, logger, read)).toBe(true);
    await rememberSessionGeneration("main", key, logger, read);
    current = { sessionId: "s1", lifecycleRevision: "r9", updatedAt: Date.now(), compactionCount: 0 };
    expect(await continuingSession(delivery("2026-11-27T00:00:00.000Z"), cfg, logger, read)).toBe(false);
  });

  it("세션을 못 읽으면 전부 — 경고 한 줄", async () => {
    await rememberSessionGeneration("main", key, logger, read);
    const failing = vi.fn(async () => {
      throw new Error("store busy");
    });
    expect(await continuingSession(delivery("2026-11-27T00:00:00.000Z"), cfg, logger, failing)).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe("런 시작 ack — OpenClaw 판마다 부르는 이름이 다르다", () => {
  const RUN = "0192f000-0000-7000-8000-00000000a003";
  const delivery = {
    deliveryId: "0192f000-0000-7000-8000-00000000d003",
    kind: "message",
    channelId: CH,
    conversationId: CH,
    conversationTitle: "대화",
    agentId: "main",
    sessionKey: CHANNEL_KEY,
    runId: RUN,
    message: {
      id: "0192f000-0000-7000-8000-00000000b003",
      author: { type: "user", handle: "mia", displayName: "Mia" },
      text: "@main 안녕",
      attachments: [],
      ts: "2026-12-31T00:05:00.000Z",
    },
    context: { recentMessages: [], participants: [], relayRules: "" },
    options: {},
  } as InboundDeliver;
  type ReplyOptions = {
    onAgentRunStart?: (runId: string) => unknown;
    onPreparedAgentRunStart?: (start: { runId: string; transcriptStart: null }) => unknown;
  };
  const legacy = (o: ReplyOptions) => o.onAgentRunStart?.(RUN);
  const prepared = (o: ReplyOptions) => o.onPreparedAgentRunStart?.({ runId: RUN, transcriptStart: null });

  /** 런을 시작만 하고 끝내지 않는 호스트 — ack 가 런 시작에서 오지 않으면 `pending` 이다 */
  async function ackFrom(start: (options: ReplyOptions) => unknown) {
    const info = vi.fn();
    const returned: unknown[] = [];
    const getSessionEntryAsync = vi.fn(async () => ({ sessionId: "s1", updatedAt: Date.now() }));
    setDodokRuntime({
      config: { current: () => ({}) },
      agent: { session: { getSessionEntryAsync } },
      channel: {},
    } as unknown as Parameters<typeof setDodokRuntime>[0]);
    sessionGenerations.forget(CHANNEL_KEY);
    const ack = dispatchInbound({
      delivery,
      account: {
        accountId: "default",
        bridgeUrl: "ws://127.0.0.1:1/bridge",
        token: "t",
      } as Parameters<typeof dispatchInbound>[0]["account"],
      channelRuntime: {
        inbound: {
          buildContext: () => ({}),
          dispatch: ({ replyOptions }: { replyOptions: ReplyOptions }) => {
            returned.push(start(replyOptions));
            return new Promise(() => undefined);
          },
        },
      } as unknown as Parameters<typeof dispatchInbound>[0]["channelRuntime"],
      bridge,
      logger: { info, warn: vi.fn(), error: vi.fn() },
    });
    const result = await Promise.race([
      ack,
      new Promise((resolve) => setTimeout(() => resolve("pending"), 200)),
    ]);
    await vi.waitFor(() => expect(returned).toHaveLength(1));
    return {
      result,
      returned: returned[0],
      starts: info.mock.calls.filter(([line]) => String(line).startsWith("dodok:run-start")).length,
      reads: getSessionEntryAsync.mock.calls.length,
      remembered: sessionGenerations.get(CHANNEL_KEY)?.sessionId,
    };
  }
  const acked = {
    result: { admission: "dispatch", providerRunId: RUN },
    returned: undefined,
    starts: 1,
    reads: 1,
    remembered: "s1",
  };

  it("옛 이름만 아는 판(2026.9.4)", async () => {
    expect(await ackFrom(legacy)).toEqual(acked);
  });

  it("새 이름만 아는 판(2027년 1월 첫 정식판부터)", async () => {
    expect(await ackFrom(prepared)).toEqual(acked);
  });

  it("새 이름이 있으면 그것만 부르는 판(2026.12.x) — 없어질 이름을 쓴다는 경고가 나지 않는다", async () => {
    const host = vi.fn((o: ReplyOptions) => (o.onPreparedAgentRunStart ? prepared(o) : legacy(o)));
    expect(await ackFrom(host)).toEqual(acked);
    expect(host.mock.calls[0]?.[0].onPreparedAgentRunStart).toBeTypeOf("function");
  });

  it("둘 다 불려도 런 시작은 한 번이다 — 어느 쪽이 먼저든", async () => {
    expect(await ackFrom((o) => (prepared(o), legacy(o)))).toEqual(acked);
    expect(await ackFrom((o) => (legacy(o), prepared(o)))).toEqual(acked);
  });
});
