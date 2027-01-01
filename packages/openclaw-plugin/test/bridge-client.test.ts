import {
  BRIDGE_PROTOCOL,
  type BridgeControlCall,
  type BridgeHello,
  CONTROL_CALL_TIMEOUT_MS,
  type OutboundMessage,
} from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { createBridgeClient, type BridgeClientOptions } from "../src/bridge-client";

const CH = "01a09fc9-d204-7551-89d6-38544d07a102";

const hello: BridgeHello = {
  pluginId: "dodok",
  version: "0.0.0",
  sdkVersion: "2026.9.4",
  capabilities: ["run_id_in_outbound"],
};

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

function outbound(outboundId: string): OutboundMessage {
  return {
    outboundId,
    conversationId: CH,
    agentId: "main",
    sessionKey: `agent:main:dodok:channel:${CH}`,
    text: outboundId,
    attachmentIds: [],
    ts: "2026-09-15T01:02:03.000Z",
  };
}

type Respond = (event: string, payload: unknown) => Promise<unknown>;

/** socket.io-client Socket 중 브리지 클라이언트가 쓰는 만큼만 흉내 낸다 — 실제 소켓 없이 연결·끊김·ack 를 스크립트로 준다 */
class FakeSocket {
  connected = false;
  connects = 0;
  disconnects = 0;
  readonly emitted: Array<{ event: string; payload: unknown }> = [];
  /** emitWithAck 마다 건 ack 제한시간 */
  readonly timeouts: Array<{ event: string; ms: number }> = [];
  readonly #handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(readonly respond: Respond) {}

  on(event: string, handler: (...args: unknown[]) => void): this {
    this.#handlers.set(event, [...(this.#handlers.get(event) ?? []), handler]);
    return this;
  }

  connect(): this {
    if (this.connected) return this;
    this.connected = true;
    this.connects += 1;
    setTimeout(() => this.#fire("connect"), 0);
    return this;
  }

  /** 실제 클라이언트처럼 연결돼 있을 때만 disconnect 이벤트를 동기로 낸다 */
  disconnect(): this {
    if (!this.connected) return this;
    this.connected = false;
    this.disconnects += 1;
    this.#fire("disconnect", "io client disconnect");
    return this;
  }

  timeout(ms: number) {
    return {
      emitWithAck: (event: string, payload: unknown) => {
        this.timeouts.push({ event, ms });
        this.emitted.push({ event, payload });
        return this.respond(event, payload);
      },
    };
  }

  emit(event: string, payload: unknown): boolean {
    this.emitted.push({ event, payload });
    return true;
  }

  outboundIds(): string[] {
    return this.emitted
      .filter((entry) => entry.event === "outbound.message")
      .map((entry) => (entry.payload as OutboundMessage).outboundId);
  }

  /** 서버가 보낸 프레임을 흉내 낸다 */
  serverEmit(event: string, ...args: unknown[]): void {
    this.#fire(event, ...args);
  }

  #fire(event: string, ...args: unknown[]): void {
    for (const handler of this.#handlers.get(event) ?? []) handler(...args);
  }
}

function clientWith(socket: FakeSocket) {
  return createBridgeClient({
    url: "ws://bridge.test/bridge",
    token: "t0k",
    hello,
    handlers: { onInbound: async () => ({ admission: "dispatch" }) },
    logger: silent,
    backoff: { baseMs: 1, maxMs: 1, jitter: 0 },
    connectSocket: (() => socket) as unknown as BridgeClientOptions["connectSocket"],
  });
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i += 1) await new Promise((r) => setTimeout(r, 5));
  if (!done()) throw new Error("until: 시간 초과");
}

const helloOk = { ok: true, data: { serverVersion: "test", protocol: BRIDGE_PROTOCOL } };

describe("createBridgeClient 큐 flush (가짜 소켓)", () => {
  it("head 의 ack 가 타임아웃이면 끊고 재연결해 같은 head 부터 다시 보내고, 다음 항목도 보낸다", async () => {
    let outboundAttempts = 0;
    const socket = new FakeSocket(async (event, payload) => {
      if (event === "hello") return helloOk;
      if (event !== "outbound.message") throw new Error(`unexpected ${event}`);
      outboundAttempts += 1;
      if (outboundAttempts === 1) throw new Error("operation has timed out");
      return { ok: true, data: { messageId: `m-${(payload as OutboundMessage).outboundId}` } };
    });
    const client = clientWith(socket);

    // 연결 전이라 둘 다 큐에 쌓인다
    const first = client.sendOutbound(outbound("o-1"));
    const second = client.sendOutbound(outbound("o-2"));
    client.start();

    await expect(first).resolves.toEqual({ messageId: "m-o-1" });
    await expect(second).resolves.toEqual({ messageId: "m-o-2" });
    expect(socket.outboundIds()).toEqual(["o-1", "o-1", "o-2"]);
    expect(socket.disconnects).toBe(1);
    expect(socket.connects).toBe(2);
    expect(client.state).toBe("ready");
    expect(client.queueDepth).toBe(0);
    await client.stop();
  });

  it("기간을 모르는 서버에는 기간의 글을 보내지 않는다 — 줄에 서 있는 사이 서버가 바뀌어도. 다른 글은 나간다", async () => {
    let features = ["channelPost", "channelPostPeriod"];
    const socket = new FakeSocket(async (event, payload) =>
      event === "hello"
        ? { ok: true, data: { ...helloOk.data, features } }
        : { ok: true, data: { messageId: `m-${(payload as OutboundMessage).outboundId}` } },
    );
    const client = clientWith(socket);
    const post = { daily: false, jobId: "j" };
    const weekly = (id: string) => ({
      ...outbound(id),
      unprompted: "proactive" as const,
      channelPost: { ...post, period: { every: 2, unit: "week" as const } },
    });
    client.start();
    await until(() => client.state === "ready");
    await expect(client.sendOutbound(weekly("o-1"))).resolves.toEqual({ messageId: "m-o-1" });
    // 서버를 0.18.0 으로 되돌렸다
    features = ["channelPost"];
    socket.disconnect();
    const queued = client.sendOutbound(weekly("o-2"));
    const daily = client.sendOutbound({
      ...outbound("o-3"),
      unprompted: "proactive",
      channelPost: { ...post, daily: true },
    });
    await expect(queued).rejects.toThrow("0.19.0 이상으로 업데이트");
    await expect(daily).resolves.toEqual({ messageId: "m-o-3" });
    expect(socket.outboundIds()).toEqual(["o-1", "o-3"]);
    await client.stop();
  });

  it("ack 가 오류(ok:false)면 그 항목만 reject 하고 연결을 유지한 채 다음 항목을 보낸다", async () => {
    const socket = new FakeSocket(async (event, payload) => {
      if (event === "hello") return helloOk;
      const { outboundId } = payload as OutboundMessage;
      if (outboundId === "o-1") return { ok: false, error: { code: "INTERNAL", message: "store failed" } };
      return { ok: true, data: { messageId: `m-${outboundId}` } };
    });
    const client = clientWith(socket);

    const first = client.sendOutbound(outbound("o-1"));
    const second = client.sendOutbound(outbound("o-2"));
    client.start();

    await expect(first).rejects.toThrow("INTERNAL: store failed");
    await expect(second).resolves.toEqual({ messageId: "m-o-2" });
    expect(socket.outboundIds()).toEqual(["o-1", "o-2"]);
    expect(socket.disconnects).toBe(0);
    await client.stop();
  });

  it("끊긴 동안 보낸 카드와 그 수정은 보낸 순서대로 닿고, 거절은 그 수정만 reject 한다", async () => {
    const socket = new FakeSocket(async (event, payload) => {
      if (event === "hello") return helloOk;
      if (event === "outbound.message") return { ok: true, data: { messageId: "m", surfaceId: "srf_1" } };
      const { code } = payload as { code: string };
      return code === "$/a = 2"
        ? { ok: false, error: { code: "VALIDATION", message: "틀림" } }
        : { ok: true, data: { surfaceId: "srf_1", revision: 2 } };
    });
    const client = clientWith(socket);
    const { text: _, attachmentIds: __, ...at } = outbound("o-1");
    const update = (outboundId: string, code: string) =>
      client.updateSurface({ ...at, outboundId, surfaceId: "srf_1", format: "express", code });
    const sent = [client.sendOutbound(outbound("o-1")), update("u-1", "$/a = 1")];
    const bad = update("u-2", "$/a = 2");
    client.start();
    await expect(Promise.all(sent)).resolves.toEqual([
      { messageId: "m", surfaceId: "srf_1" },
      { surfaceId: "srf_1", revision: 2 },
    ]);
    await expect(bad).rejects.toThrow("VALIDATION: 틀림");
    expect(
      socket.emitted.map((e) => (e.payload as { outboundId?: string }).outboundId).filter(Boolean),
    ).toEqual(["o-1", "u-1", "u-2"]);
    await client.stop();
  });
});

describe("createBridgeClient sendControl — 제어 도구 호출", () => {
  const SESSION = `agent:main:dodok:channel:${CH}`;
  const call: BridgeControlCall = {
    callId: "c1",
    sessionKey: SESSION,
    runId: "01a09fc9-d204-7551-89d6-38544d07a301",
    tool: "list_channels",
    args: {},
  };

  async function ready(respond: Respond) {
    let readyNow!: () => void;
    const isReady = new Promise<void>((resolve) => (readyNow = resolve));
    const socket = new FakeSocket(respond);
    const client = createBridgeClient({
      url: "ws://bridge.test/bridge",
      token: "t0k",
      hello,
      handlers: { onInbound: async () => ({ admission: "dispatch" }), onReady: () => readyNow() },
      logger: silent,
      backoff: { baseMs: 1, maxMs: 1, jitter: 0 },
      connectSocket: (() => socket) as unknown as BridgeClientOptions["connectSocket"],
    });
    client.start();
    await isReady;
    return { socket, client };
  }

  it("ready 면 control.call 을 보내고 ack 를 shared CONTROL_CALL_TIMEOUT_MS 까지 기다린다 — 짧은 기본값이 없다", async () => {
    const { socket, client } = await ready(async (event) =>
      event === "hello" ? helloOk : { ok: true, data: [{ name: "dev" }] },
    );
    expect(await client.sendControl(call)).toEqual({ ok: true, data: [{ name: "dev" }] });
    expect(socket.emitted.filter((e) => e.event === "control.call")).toEqual([
      { event: "control.call", payload: call },
    ]);
    expect(socket.timeouts.find((t) => t.event === "control.call")?.ms).toBe(CONTROL_CALL_TIMEOUT_MS);
    await client.stop();
  });

  it("ready 가 아니면 보내지도 큐에 넣지도 않고 ADAPTER_UNAVAILABLE — 다시 붙은 연결로 늦게 나가지 않는다", async () => {
    const socket = new FakeSocket(async (event) => (event === "hello" ? helloOk : { ok: true, data: null }));
    const client = clientWith(socket);
    expect(await client.sendControl(call)).toMatchObject({
      ok: false,
      error: { code: "ADAPTER_UNAVAILABLE" },
    });
    client.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(socket.emitted.map((e) => e.event)).not.toContain("control.call");
    await client.stop();
  });

  it("보낸 뒤 끊김·시간 초과(socket.io-client 의 거절)는 unknown — 서버가 받았을 수 있다", async () => {
    for (const message of ["socket has been disconnected", "operation has timed out"]) {
      const { client } = await ready(async (event) => {
        if (event === "hello") return helloOk;
        throw new Error(message);
      });
      expect(await client.sendControl(call)).toEqual({ unknown: true });
      await client.stop();
    }
  });

  it("서버가 ok:false 면 그대로, 계약과 다른 ack 는 INTERNAL", async () => {
    const { client } = await ready(async (event) =>
      event === "hello"
        ? helloOk
        : { ok: false, error: { code: "NOT_FOUND", message: "열린 런이 없습니다" } },
    );
    expect(await client.sendControl(call)).toEqual({
      ok: false,
      error: { code: "NOT_FOUND", message: "열린 런이 없습니다" },
    });
    await client.stop();
    const bad = await ready(async (event) => (event === "hello" ? helloOk : { ok: "yes" }));
    expect(await bad.client.sendControl(call)).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    await bad.client.stop();
  });
});

describe("plugin.update(원격 업데이트 스펙 U5)", () => {
  function updateClient(onPluginUpdate?: BridgeClientOptions["handlers"]["onPluginUpdate"]) {
    const socket = new FakeSocket(async () => helloOk);
    const client = createBridgeClient({
      url: "ws://bridge.test/bridge",
      token: "t0k",
      hello,
      handlers: {
        onInbound: async () => ({ admission: "dispatch" }),
        ...(onPluginUpdate ? { onPluginUpdate } : {}),
      },
      logger: silent,
      backoff: { baseMs: 1, maxMs: 1, jitter: 0 },
      connectSocket: (() => socket) as unknown as BridgeClientOptions["connectSocket"],
    });
    return { socket, client };
  }
  it("실패 결과는 붙어 있을 때만 보낸다 — 못 보냈으면 false(부르는 쪽이 다시 한다)", async () => {
    const { socket, client } = updateClient();
    const outcome = { ok: false, message: "내리지 못함", at: "2026-12-29T00:00:00.000Z" };
    expect(client.sendUpdateResult(outcome)).toBe(false);
    client.start();
    await until(() => client.state === "ready");
    expect(client.sendUpdateResult(outcome)).toBe(true);
    expect(socket.emitted.filter((e) => e.event === "plugin.update.result")).toEqual([
      { event: "plugin.update.result", payload: outcome },
    ]);
    await client.stop();
  });

  it("hello 를 함수로 주면 붙을 때마다 새로 만든다 — 다시 붙은 hello 가 그사이의 lastUpdate 를 싣는다", async () => {
    const socket = new FakeSocket(async () => helloOk);
    let version = 0;
    const client = createBridgeClient({
      url: "ws://bridge.test/bridge",
      token: "t0k",
      hello: () => ({ ...hello, version: `0.0.${++version}` }),
      handlers: { onInbound: async () => ({ admission: "dispatch" }) },
      logger: silent,
      backoff: { baseMs: 1, maxMs: 1, jitter: 0 },
      connectSocket: (() => socket) as unknown as BridgeClientOptions["connectSocket"],
    });
    client.start();
    await until(() => client.state === "ready");
    socket.disconnect();
    await until(() => client.state === "ready");
    expect(
      socket.emitted.filter((e) => e.event === "hello").map((e) => (e.payload as BridgeHello).version),
    ).toEqual(["0.0.1", "0.0.2"]);
    await client.stop();
  });

  const ask = (socket: FakeSocket, payload: unknown) =>
    new Promise<unknown>((resolve) => socket.serverEmit("plugin.update", payload, resolve));

  it("sha256 을 검증해 처리기에 넘기고 그 답을 ack 봉투로", async () => {
    const seen: unknown[] = [];
    const { socket } = updateClient(async (p) => (seen.push(p), { ok: false, reason: "disabled" }));
    const sha256 = "b".repeat(64);
    expect(await ask(socket, { sha256 })).toEqual({ ok: true, data: { ok: false, reason: "disabled" } });
    expect(seen).toEqual([{ sha256 }]);
  });

  it("npm 갈래(판·무결성)도 검증해 넘기고, 무결성이 sha512 가 아니면 VALIDATION", async () => {
    const seen: unknown[] = [];
    const { socket } = updateClient(async (p) => (seen.push(p), { ok: true }));
    const npm = { version: "0.2.0", integrity: "sha512-AAAA" };
    expect(await ask(socket, { npm })).toEqual({ ok: true, data: { ok: true } });
    expect(seen).toEqual([{ npm }]);
    expect(await ask(socket, { npm: { ...npm, integrity: "sha1-AAAA" } })).toMatchObject({
      ok: false,
      error: { code: "VALIDATION" },
    });
    expect(seen).toHaveLength(1);
  });

  it("sha256 이 아니면 처리기를 부르지 않고 VALIDATION", async () => {
    let called = 0;
    const { socket } = updateClient(async () => (called++, { ok: true }));
    expect(await ask(socket, { sha256: "../../x" })).toMatchObject({
      ok: false,
      error: { code: "VALIDATION" },
    });
    expect(called).toBe(0);
  });

  it("처리기가 없으면 ADAPTER_UNAVAILABLE", async () => {
    const { socket } = updateClient();
    expect(await ask(socket, { sha256: "c".repeat(64) })).toMatchObject({
      ok: false,
      error: { code: "ADAPTER_UNAVAILABLE" },
    });
  });
});
