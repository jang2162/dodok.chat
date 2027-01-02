/**
 * 레이트리밋 통합(운영 보강 스펙 4장) — 가짜 Gateway·플러그인 위 실제 앱. 시계는 AppDeps.limitClock 으로 주입해 창·버킷을 넘긴다.
 * 숫자는 LIMITS 그대로 쓰되, 수백 번을 되풀이해야 하는 REST·업로드·Better Auth 는 AppDeps.limits 로 줄인다.
 */
import { sendTarget } from "../helpers/seed";
import {
  BRIDGE_ATTACHMENTS_PATH,
  IssueRunnerTokenResult,
  type OpsEventKind,
  RUNNER_NAMESPACE,
  RUNNER_PROTOCOL,
  WIRE_PROTOCOL,
} from "@dodok/shared";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { io } from "socket.io-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages, opsEvents, runs } from "../../src/db/schema";
import { LIMITS } from "../../src/modules/ops/limits";
import { bootLiveApp, type LiveApp, type LiveAppOptions } from "../helpers/live-app";
import { makePng } from "../helpers/png";
import { openChannelWire, rest, setupRelayChannel } from "../helpers/scenario-steps";
import { connectWire, openWire, type WireClient } from "../helpers/wire";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const RELAY_POLICY = { maxRelayTurns: 2, allowPairs: "all" as const };

describe("레이트리밋 통합", () => {
  const sockets: WireClient[] = [];
  let live: LiveApp | undefined;
  const clock = { t: Date.parse("2026-09-25T03:00:00.000Z"), now: () => clock.t };

  async function boot(deps: LiveAppOptions["deps"] = {}, env?: Record<string, string>): Promise<LiveApp> {
    clock.t = Date.parse("2026-09-25T03:00:00.000Z");
    live = await bootLiveApp({
      deps: { limitClock: clock.now, ...deps },
      ...(env === undefined ? {} : { env }),
    });
    return live;
  }

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await live?.close();
    live = undefined;
  });

  const opsRows = async (l: LiveApp, kind: OpsEventKind) =>
    l.app.db.select().from(opsEvents).where(eq(opsEvents.kind, kind));

  it("message.send 11번 연속 — 11번째는 저장·라우팅 전에 RATE_LIMITED, 1분 뒤 같은 clientMsgId 는 한 번만 저장된다", async () => {
    const l = await boot();
    const { channel } = await setupRelayChannel(l, RELAY_POLICY);
    const { socket } = await openChannelWire(l, channel.id, sockets);
    const ids = Array.from({ length: 11 }, () => randomUUID());
    const send = async (clientMsgId: string) =>
      socket.emitWithAck("message.send", {
        channelId: channel.id,
        ...(await sendTarget(l.app.db, channel.id)),
        clientMsgId,
        bodyMd: "@dev 안녕",
      });

    const acks = [];
    for (const id of ids) acks.push(await send(id));
    expect(acks.slice(0, 10).every((a) => a.ok)).toBe(true);
    expect(acks[10]).toEqual({ ok: false, error: { code: "RATE_LIMITED", message: "too many requests" } });

    const userMessages = async () =>
      l.app.db
        .select({ id: messages.id, clientMsgId: messages.clientMsgId })
        .from(messages)
        .where(and(eq(messages.channelId, channel.id), eq(messages.authorType, "user")));
    const channelRuns = async () => l.app.db.select().from(runs).where(eq(runs.channelId, channel.id));
    expect(await userMessages()).toHaveLength(10);
    await vi.waitFor(async () => expect(await channelRuns()).toHaveLength(10), { timeout: 5_000 });
    const saved = new Set((await userMessages()).map((m) => m.id));
    expect(
      (await channelRuns()).every((r) => r.triggerMessageId !== null && saved.has(r.triggerMessageId)),
    ).toBe(true);

    // 「다시 보내기」(Review Focus 4) — 1분 뒤 막혔던 id 는 한 번 저장·라우팅되고, 이미 저장된 id 는 런을 다시 띄우지 않는다
    clock.t += 60_000;
    expect((await send(ids[10] as string)).ok).toBe(true);
    expect((await send(ids[10] as string)).ok).toBe(true);
    expect((await send(ids[0] as string)).ok).toBe(true);
    expect(await userMessages()).toHaveLength(11);
    await vi.waitFor(async () => expect(await channelRuns()).toHaveLength(11), { timeout: 5_000 });
    await new Promise((done) => setTimeout(done, 100));
    expect(await channelRuns()).toHaveLength(11);

    const rows = await opsRows(l, "ratelimit");
    expect(rows.map((r) => [r.key, r.severity, r.count])).toEqual([["wire:message.send", "info", 1]]);
    expect(rows[0]?.detail).toEqual({ ipPrefix: "127.0.0.0/24" });
  });

  it("ack 없는 typing 은 버킷을 넘으면 조용히 버린다", async () => {
    const l = await boot();
    const { channel } = await setupRelayChannel(l, RELAY_POLICY);
    const sender = await openChannelWire(l, channel.id, sockets);
    const watcher = await openChannelWire(l, channel.id, sockets);
    let typed = 0;
    watcher.socket.on("typing", () => (typed += 1));
    for (let i = 0; i < LIMITS.wire.chatter.burst + 5; i++)
      sender.socket.emit("typing", { channelId: channel.id, conversationId: channel.id });
    // 같은 연결의 ack 왕복 — 그 앞의 typing 은 모두 처리됐다
    await sender.socket.emitWithAck("channel.unsubscribe", { channelId: randomUUID() });
    await watcher.socket.emitWithAck("channel.unsubscribe", { channelId: randomUUID() });
    expect(typed).toBe(LIMITS.wire.chatter.burst);
    expect((await opsRows(l, "ratelimit")).map((r) => r.key)).toEqual(["wire:typing"]);
  });

  it("브리지 — 틀린 토큰 10번이면 정상 토큰도 60초 거절, 같은 주소의 /bridge/attachments 는 429, 60초 뒤 저절로 통과", async () => {
    const l = await boot();
    // 없는 첨부 — 인증을 지나면 404, 틀리면 401, 막히면 429 로 셋이 갈린다
    const attachment = { id: randomUUID() };

    for (let i = 0; i < 5; i++) await expect(l.plugin.reconnect({ token: "wrong" })).rejects.toThrow();
    // 첨부 HTTP 실패도 같은 카운터에 쌓인다
    for (let i = 0; i < 5; i++)
      expect((await l.plugin.downloadAttachment(attachment.id, { token: "wrong" })).status).toBe(401);

    await expect(l.plugin.reconnect({ token: l.bridgeToken })).rejects.toThrow(/UNAUTHORIZED/);
    const blockedHttp = await l.plugin.downloadAttachment(attachment.id, { token: l.bridgeToken });
    expect(blockedHttp.status).toBe(429);
    expect(JSON.parse(blockedHttp.bytes.toString())).toMatchObject({ code: "RATE_LIMITED" });

    const blocked = await opsRows(l, "bridge_auth_blocked");
    expect(blocked.map((r) => [r.key, r.severity, r.count])).toEqual([["bridge:bridge", "warn", 1]]);
    expect(blocked[0]?.detail).toEqual({ ipPrefix: "127.0.0.0/24", path: "bridge" });

    clock.t += 59_999;
    await expect(l.plugin.reconnect({ token: l.bridgeToken })).rejects.toThrow(/UNAUTHORIZED/);
    clock.t += 1;
    await l.plugin.reconnect({ token: l.bridgeToken });
    expect((await l.plugin.downloadAttachment(attachment.id)).status).toBe(404);
  });

  it("웹훅 실패는 브리지를 막지 않는다 — 같은 주소에서 모르는 웹훅 토큰 10번(웹훅만 429) 뒤에도 핸드셰이크·/bridge/attachments 는 통과", async () => {
    const l = await boot();
    const attachment = { id: randomUUID() };
    // 플러그인과 같은 주소(127.0.0.1)에서 보낸다
    const hook = async (token: string) =>
      (await fetch(`${l.app.url}/hooks/${token}`, { method: "POST" })).status;

    for (let i = 0; i < LIMITS.bridgeFail.maxFailures; i++) expect(await hook(`whk_unknown${i}`)).toBe(404);
    expect(await hook("whk_unknown")).toBe(429);
    expect((await opsRows(l, "bridge_auth_blocked")).map((r) => r.detail)).toEqual([
      { ipPrefix: "127.0.0.0/24", path: "webhook" },
    ]);

    await l.plugin.reconnect({ token: l.bridgeToken });
    expect((await l.plugin.downloadAttachment(attachment.id)).status).toBe(404);
  });

  it("막힘 사건은 경로마다 한 줄 — 웹훅 막힘 뒤의 브리지 막힘이 웹훅 줄을 덮지 않고 key bridge:<path> 로 갈린다", async () => {
    const l = await boot();
    const hook = async (token: string) =>
      (await fetch(`${l.app.url}/hooks/${token}`, { method: "POST" })).status;
    for (let i = 0; i <= LIMITS.bridgeFail.maxFailures; i++) await hook(`whk_unknown${i}`);
    for (let i = 0; i < LIMITS.bridgeFail.maxFailures; i++)
      await expect(l.plugin.reconnect({ token: "wrong" })).rejects.toThrow();
    await expect(l.plugin.reconnect({ token: l.bridgeToken })).rejects.toThrow(/UNAUTHORIZED/);

    const rows = (await opsRows(l, "bridge_auth_blocked")).map((r) => [r.key, r.count, r.detail]);
    expect(rows.sort()).toEqual([
      ["bridge:bridge", 1, { ipPrefix: "127.0.0.0/24", path: "bridge" }],
      ["bridge:webhook", 1, { ipPrefix: "127.0.0.0/24", path: "webhook" }],
    ]);
  });

  it("브리지 — TRUST_PROXY 면 핸드셰이크와 /bridge/attachments 가 같은 X-Forwarded-For 주소(프록시가 덧붙인 오른쪽 값)로 센다", async () => {
    const l = await boot({}, { TRUST_PROXY: "127.0.0.1" });
    const attachment = { id: randomUUID() };
    const handshake = (xff: string, token: string) =>
      new Promise<"connected" | "rejected">((resolve) => {
        const socket = io(`${l.app.url}/bridge`, {
          auth: { token },
          transports: ["websocket"],
          extraHeaders: { "x-forwarded-for": xff },
          reconnection: false,
          forceNew: true,
        });
        socket.once("connect", () => {
          socket.close();
          resolve("connected");
        });
        socket.once("connect_error", () => {
          socket.close();
          resolve("rejected");
        });
      });
    const download = async (xff: string, token: string) =>
      (
        await fetch(`${l.app.url}${BRIDGE_ATTACHMENTS_PATH}/${attachment.id}`, {
          headers: { authorization: `Bearer ${token}`, "x-forwarded-for": xff },
        })
      ).status;

    // 클라이언트가 꾸민 왼쪽 값은 매번 다르다 — 프록시가 덧붙인 오른쪽 값으로 센다
    for (let i = 0; i < 5; i++)
      expect(await handshake(`10.9.9.${i}, 198.51.100.7`, "wrong")).toBe("rejected");
    for (let i = 0; i < 5; i++) expect(await download(`10.8.8.${i}, 198.51.100.7`, "wrong")).toBe(401);

    expect(await download("1.2.3.4, 198.51.100.7", l.bridgeToken)).toBe(429);
    expect(await handshake("198.51.100.7", l.bridgeToken)).toBe("rejected");
    // 오른쪽 값이 다르면 왼쪽에 막힌 주소를 꾸며 넣어도 막히지 않는다
    expect(await download("198.51.100.7, 198.51.100.9", l.bridgeToken)).toBe(404);
    // 다른 주소·프록시 소켓 주소(127.0.0.1)는 막히지 않았다
    expect(await download("198.51.100.8", l.bridgeToken)).toBe(404);
    expect((await l.plugin.downloadAttachment(attachment.id)).status).toBe(404);
    expect((await opsRows(l, "bridge_auth_blocked")).map((r) => r.detail)).toEqual([
      { ipPrefix: "198.51.100.0/24", path: "bridge" },
    ]);
  });

  it("REST — 사용자당 분당 상한을 넘으면 429 RATE_LIMITED, 수백 번 걸려도 사건은 라우트 패턴당 한 줄", async () => {
    const l = await boot({ limits: { restPerMin: 20 } });
    const { channel } = await setupRelayChannel(l, RELAY_POLICY); // REST 6번
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) statuses.push((await rest(l, "GET", `/channels/${channel.id}`)).status);
    expect(statuses.every((s) => s === 200)).toBe(true);
    const limited = await rest(l, "GET", `/channels/${channel.id}`);
    expect(limited).toEqual({ status: 429, body: { code: "RATE_LIMITED", message: "요청이 너무 많습니다" } });
    for (let i = 0; i < 300; i++) await rest(l, "GET", `/channels/${randomUUID()}`);
    await rest(l, "GET", "/channels");

    const rows = await opsRows(l, "ratelimit");
    expect(rows.map((r) => [r.key, r.count]).sort()).toEqual([
      ["rest:/api/v1/channels", 1],
      ["rest:/api/v1/channels/:id", 301],
    ]);
    expect(JSON.stringify(rows)).not.toContain(channel.id);
    expect(rows.map((r) => r.detail)).toEqual([{ ipPrefix: "127.0.0.0/24" }, { ipPrefix: "127.0.0.0/24" }]);

    clock.t += 60_000;
    expect((await rest(l, "GET", `/channels/${channel.id}`)).status).toBe(200);
  });

  it("첨부 업로드 — REST 상한 위에 분당 업로드 상한이 한 번 더 걸린다", async () => {
    const l = await boot({ limits: { uploadPerMin: 2 } });
    const { channel } = await setupRelayChannel(l, RELAY_POLICY);
    const upload = () =>
      l.app.fastify.inject({
        method: "POST",
        url: `/api/v1/attachments?channelId=${channel.id}`,
        headers: { ...l.auth.headers, "content-type": "image/png" },
        payload: makePng(4, 4),
      });
    expect([(await upload()).statusCode, (await upload()).statusCode]).toEqual([200, 200]);
    const limited = await upload();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: "RATE_LIMITED" });
    // 업로드가 아닌 REST 는 그대로 통과한다
    expect((await rest(l, "GET", `/channels/${channel.id}`)).status).toBe(200);
    expect((await opsRows(l, "ratelimit")).map((r) => r.key)).toEqual(["rest:/api/v1/attachments"]);
  });

  it("로그인 /api/auth/sign-in — 틀린 비밀번호가 쌓여 막히면 429 와 사건 한 줄", async () => {
    const l = await boot();
    const attempt = () =>
      l.app.fastify.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        payload: { login: "owner", password: "wrong-wrong-wrong" },
      });
    let limited = await attempt();
    for (let i = 0; i < 20 && limited.statusCode === 401; i++) limited = await attempt();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toMatch(/^\d+$/);
    expect((await opsRows(l, "ratelimit")).map((r) => [r.key, r.count])).toEqual([
      ["rest:/api/auth/sign-in", 1],
    ]);
  });

  it("로컬 로그인 /api/v1/auth/local — LIMITS.localLoginPerMin 을 넘으면 429 와 사건 한 줄", async () => {
    const l = await boot({ limits: { localLoginPerMin: 1 } });
    const attempt = () =>
      l.app.fastify.inject({
        method: "POST",
        url: "/api/v1/auth/local",
        payload: { email: "nobody@example.com", password: "wrong-wrong-wrong" },
      });
    expect((await attempt()).statusCode).toBe(401);
    const limited = await attempt();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: "RATE_LIMITED" });
    const rows = await opsRows(l, "ratelimit");
    expect(rows.map((r) => [r.key, r.count])).toEqual([["rest:/api/v1/auth/local", 1]]);
    expect(rows[0]?.detail).toEqual({ ipPrefix: "127.0.0.0/24" });
  });

  it("같은 사용자의 wire 소켓 21번째는 핸드셰이크에서 RATE_LIMITED 로 거절된다", async () => {
    const l = await boot();
    for (let i = 0; i < LIMITS.socketsPerUser; i++) sockets.push(await connectWire(l.app, l.auth.cookie));
    const extra = openWire(l.app, { protocol: WIRE_PROTOCOL }, { cookie: l.auth.cookie });
    sockets.push(extra);
    const error = await new Promise<Error & { data?: unknown }>((resolve) =>
      extra.once("connect_error", resolve),
    );
    expect(error.data).toEqual({ code: "RATE_LIMITED", message: "too many connections" });
    expect((await opsRows(l, "ratelimit")).map((r) => r.key)).toEqual(["wire:connect"]);

    // 하나를 닫으면 다시 들어온다
    sockets.shift()?.close();
    await vi.waitFor(async () => {
      const again = await connectWire(l.app, l.auth.cookie);
      sockets.push(again);
    });
  });

  it("wire — TRUST_PROXY 면 소켓 상한 사건의 주소가 프록시가 덧붙인 X-Forwarded-For 의 오른쪽 값이다", async () => {
    const l = await boot({}, { TRUST_PROXY: "127.0.0.1" });
    for (let i = 0; i < LIMITS.socketsPerUser; i++) sockets.push(await connectWire(l.app, l.auth.cookie));
    const extra = io(l.app.url, {
      auth: { protocol: WIRE_PROTOCOL },
      transports: ["websocket"],
      extraHeaders: { cookie: l.auth.cookie, "x-forwarded-for": "10.9.9.9, 198.51.100.7" },
      reconnection: false,
      forceNew: true,
    });
    sockets.push(extra);
    const error = await new Promise<Error & { data?: unknown }>((resolve) =>
      extra.once("connect_error", resolve),
    );
    expect(error.data).toMatchObject({ code: "RATE_LIMITED" });
    expect((await opsRows(l, "ratelimit")).map((r) => [r.key, r.detail])).toEqual([
      ["wire:connect", { ipPrefix: "198.51.100.0/24" }],
    ]);
  });

  it("러너 — TRUST_PROXY 면 틀린 토큰 실패를 프록시가 덧붙인 X-Forwarded-For 의 오른쪽 값으로 센다", async () => {
    const l = await boot({}, { TRUST_PROXY: "127.0.0.1" });
    const issued = IssueRunnerTokenResult.parse(
      (await rest(l, "POST", "/setup/runner-tokens", { label: "xff" })).body,
    );
    const handshake = (xff: string, token: string) =>
      new Promise<"connected" | "rejected">((resolve) => {
        const socket = io(`${l.app.url}${RUNNER_NAMESPACE}`, {
          auth: { token },
          transports: ["websocket"],
          extraHeaders: { "x-forwarded-for": xff },
          reconnection: false,
          forceNew: true,
        });
        socket.once("connect", () => {
          socket.close();
          resolve("connected");
        });
        socket.once("connect_error", () => {
          socket.close();
          resolve("rejected");
        });
      });

    // 왼쪽(클라이언트가 꾸민 값)은 매번 다르다 — 오른쪽 값 하나로 쌓여 막힌다
    for (let i = 0; i < LIMITS.bridgeFail.maxFailures; i++)
      expect(await handshake(`10.9.9.${i}, 198.51.100.7`, "drn_wrong")).toBe("rejected");
    expect(await handshake("1.2.3.4, 198.51.100.7", issued.token)).toBe("rejected");
    // 오른쪽 값이 다르면 막힌 주소를 왼쪽에 꾸며 넣어도 통과
    expect(await handshake("198.51.100.7, 198.51.100.9", issued.token)).toBe("connected");
    expect((await opsRows(l, "bridge_auth_blocked")).map((r) => r.detail)).toEqual([
      { ipPrefix: "198.51.100.0/24", path: "runner" },
    ]);
  });

  it("/healthz 본문 키는 정확히 ok·db 다", async () => {
    const l = await boot();
    const res = await l.app.fastify.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json()).sort()).toEqual(["db", "ok"]);
  });

  it("러너 run.event 가 버킷을 넘기면 버리고 ratelimit 사건(runner:run.event)은 주소별 1분에 한 번 — 버린 수를 detail.dropped 에", async () => {
    const l = await boot({
      limits: { runner: { events: { perMin: 60, burst: 2 }, control: LIMITS.runner.control } },
    });
    const issued = IssueRunnerTokenResult.parse(
      (await rest(l, "POST", "/setup/runner-tokens", { label: "flood" })).body,
    );
    const socket = io(`${l.app.url}${RUNNER_NAMESPACE}`, {
      auth: { token: issued.token },
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("connect_error", reject);
      });
      const hello = await socket.emitWithAck("hello", {
        runnerProtocol: RUNNER_PROTOCOL,
        runnerVersion: "0.0.0",
        sdkVersion: "0.0.0",
        bundleSha256: null,
        capabilities: [],
        roots: [],
        browse: false,
        programs: [],
      });
      expect(hello).toMatchObject({ ok: true });
      const runId = randomUUID();
      const frame = () =>
        socket.emit("run.event", { runId, event: { type: "STEP_STARTED", runId, stepName: "x" } });
      for (let i = 0; i < 4; i++) frame();
      const row = async () => (await opsRows(l, "ratelimit")).find((r) => r.key === "runner:run.event");
      await vi.waitFor(async () =>
        expect(await row()).toMatchObject({ count: 1, severity: "info", detail: { dropped: 1 } }),
      );
      expect((await row())?.detail).toHaveProperty("ipPrefix");
      // 넷째는 같은 창이라 사건을 새로 쓰지 않는다
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await row())?.count).toBe(1);

      clock.t += 60_000; // 창이 지나고 버킷도 찬다(분당 60 — 60초면 가득)
      for (let i = 0; i < 3; i++) frame();
      await vi.waitFor(async () => expect(await row()).toMatchObject({ count: 2, detail: { dropped: 2 } }));
    } finally {
      socket.close();
    }
  });
});
