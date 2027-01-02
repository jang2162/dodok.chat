import { isClosed, watchQueries, peekSql } from "./helpers/db";
import { FakeAdapter, type FakeGatewayState } from "@dodok/openclaw-adapter/fake";
import { type AdapterStatus, BRIDGE_PROTOCOL, WIRE_PROTOCOL } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { io as connectSocket, type Socket } from "socket.io-client";
import { v7 as uuid } from "uuid";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { type App, createApp, watchGatewayReconnecting } from "../src/app";
import { createLatestRunnerVersion } from "../src/modules/runners/latest";
import { agentSessions, agents } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { createUserMessage, listMessages } from "../src/modules/messages/service";
import { getRun, insertRun, listRunEvents, updateRun } from "../src/modules/runs/store";
import { getDelegation, insertDelegation } from "../src/modules/delegations/store";
import { createAgentMessage } from "../src/modules/messages/service";
import { ensureSession } from "../src/modules/sessions/service";
import { ServerBus } from "../src/realtime/bus";
import { sessionRecoverTargets } from "../src/wiring";
import { getAutomation, insertAutomation } from "../src/modules/automations/store";
import { bootTestApp, login, testConfig, openForTest } from "./helpers/app";
import { testEnv } from "./helpers/env";
import { FAKE_GATEWAY_ID, fakeGatewayStatus } from "./helpers/gateways";
import { connectWire, openWire, type WireClient, waitFor } from "./helpers/wire";
import { openclawOf, soleGateway } from "./helpers/openclaw";
import { channelConversation, seedAgentSession } from "./helpers/seed";

type Method = "GET" | "POST" | "PATCH";

/** 앱당 login 은 한 번만 — /auth/local 은 5회/분 레이트리밋 */
async function authed(app: App) {
  const session = await login(app);
  const api = (method: Method, url: string, payload?: object) =>
    app.fastify.inject({
      method,
      url: `/api/v1${url}`,
      headers: session.headers,
      ...(payload === undefined ? {} : { payload }),
    });
  return { token: session.cookie, api };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "dodok-wiring-"));
}

/** 로그를 줄 단위로 모은다 — warn 단언용 */
function captureLogger() {
  const lines: Array<{ level: number; msg?: string } & Record<string, unknown>> = [];
  const logger = pino({ level: "debug" }, { write: (line: string) => void lines.push(JSON.parse(line)) });
  return { logger, lines };
}

async function seedAgentChannel(app: App, name: string, agentId?: string, gatewayId = FAKE_GATEWAY_ID) {
  const agent =
    agentId === undefined
      ? await createAgent(app.db, {
          gatewayId,
          workspaceId: app.workspaceId,
          providerAgentId: "dev",
          handle: "dev",
          name: "Dev",
        })
      : { id: agentId };
  const channel = await createChannel(app.db, {
    workspaceId: app.workspaceId,
    createdBy: app.ownerUserId,
    name,
  });
  await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
  return { agentId: agent.id, channelId: channel.id };
}

/** threadRootId 를 주면 그 스레드의 답글로 스레드 런 */
async function startRun(app: App, channelId: string, agentId: string, threadRootId?: string) {
  const message = await createUserMessage(app.db, app.bus, {
    conversationId: await channelConversation(app.db, channelId),
    authorId: app.ownerUserId,
    bodyMd: "@dev 안녕",
    clientMsgId: uuid(),
    threadRootId,
  });
  return app.orchestrator.enqueueRun(
    {
      agentId,
      channelId,
      conversationId: await channelConversation(app.db, channelId),
      triggerKind: "mention",
      rootMessageId: message.id,
      relayDepth: 0,
      ...(threadRootId === undefined ? {} : { threadRootId }),
    },
    { message },
  );
}

describe("부팅 정리 — 파일 DB 로 두 번 부팅", () => {
  it("첫 부팅에서 끝나지 않은 런을 두 번째 부팅의 recoverOnBoot 가 SERVER_RESTART 로 닫고, 그 뒤에 adapter.connect() 를 부른다", async () => {
    const base = tempDir();
    const DODOK_DB_PATH = join(base, "dodok.sqlite");
    try {
      const firstAdapter = new FakeAdapter();
      const first = await bootTestApp({ DODOK_DB_PATH }, { adapters: [firstAdapter] });
      const { agentId, channelId } = await seedAgentChannel(first, "restart");
      const run = await startRun(first, channelId, agentId);
      await vi.waitFor(() => expect(firstAdapter.calls.send).toHaveLength(1));
      firstAdapter.emit({ kind: "run_signal", runId: run.id, signal: { kind: "gateway_started" } });
      await first.db.idle();
      expect((await getRun(first.db, run.id))?.status).toBe("streaming");
      await first.close(); // 런을 끝내지 않고 닫는다

      const secondAdapter = new FakeAdapter();
      let statusAtConnect: string | undefined;
      vi.spyOn(secondAdapter, "connect").mockImplementation(async () => {
        // createApp 이 끝나기 전이라 app.db 가 없다 — 같은 DB 를 따로 열어 본다
        const [row] = await peekSql<{ status: string }>(
          DODOK_DB_PATH,
          "SELECT status FROM runs WHERE id = $1",
          [run.id],
        );
        statusAtConnect = row?.status;
      });
      const second = await bootTestApp({ DODOK_DB_PATH }, { adapters: [secondAdapter] });
      try {
        expect(secondAdapter.connect).toHaveBeenCalledTimes(1);
        expect(statusAtConnect).toBe("error");
        expect(await getRun(second.db, run.id)).toMatchObject({
          status: "error",
          error: { code: "SERVER_RESTART" },
          endedAt: expect.any(String),
        });
        expect((await listRunEvents(second.db, run.id, 0)).map((e) => e.type).slice(-2)).toEqual([
          "STATE_SNAPSHOT",
          "RUN_ERROR",
        ]);
        expect(await second.db.section(() => second.orchestrator.activeRuns(channelId))).toEqual([]);
        // 어댑터 연결 전 정리 — Gateway abort·forgetRun 을 부르지 않는다
        expect(secondAdapter.calls.abort).toEqual([]);
        expect(secondAdapter.calls.forget).toEqual([]);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("delegations recover on boot after runs are closed — one wake per open delegation", async () => {
    const base = tempDir();
    const DODOK_DB_PATH = join(base, "dodok.sqlite");
    try {
      const first = await bootTestApp({ DODOK_DB_PATH }, { adapters: [new FakeAdapter()] });
      const { agentId: devId, channelId } = await seedAgentChannel(first, "gather");
      // 둘째 위임은 다른 채널에 — 첫 대화의 런 종료 재평가가 건드리지 않게
      const { channelId: otherChannelId } = await seedAgentChannel(first, "gather-2", devId);
      const fin = await createAgent(first.db, {
        gatewayId: FAKE_GATEWAY_ID,
        workspaceId: first.workspaceId,
        providerAgentId: "fin",
        handle: "fin",
        name: "Fin",
      });
      for (const c of [channelId, otherChannelId]) {
        await addMember(first.db, c, { memberType: "agent", memberId: fin.id }, first.logger);
      }
      const delegation = async (at: string, memberStatus: "streaming" | "done") => {
        const conversationId = await channelConversation(first.db, at);
        const runOf = async (agentId: string, triggerKind: "mention" | "relay", relayDepth: number) =>
          insertRun(first.db, {
            channelId: at,
            conversationId,
            agentId,
            triggerKind,
            rootMessageId: uuid(),
            relayDepth,
            sessionKey: `k:${uuid()}`,
            createdAt: new Date(),
          });
        const ra = await runOf(devId, "mention", 0);
        await updateRun(first.db, ra.id, { status: "done", endedAt: new Date() });
        const m = await createAgentMessage(first.db, first.bus, {
          conversationId,
          agentId: devId,
          runId: ra.id,
          externalId: `out-${uuid()}`,
          bodyMd: "@fin 맡김",
        });
        const rb = await runOf(fin.id, "relay", 1);
        await updateRun(first.db, rb.id, {
          status: memberStatus,
          ...(memberStatus === "done" ? { endedAt: new Date() } : {}),
        });
        await insertDelegation(
          first.db,
          {
            id: m.id,
            channelId: at,
            conversationId,
            threadRootId: null,
            delegatorAgentId: devId,
            delegatorRunId: ra.id,
            deadlineAt: new Date(Date.now() + 3_600_000),
            createdAt: new Date(),
          },
          [{ position: 0, agentId: fin.id, runId: rb.id, blockedReason: null }],
        );
        return m.id;
      };
      // 구성원이 도는 채 꺼진 위임(부팅 정리가 닫는다)과, 구성원은 끝났는데 재평가 전에 꺼진 위임(recoverOnBoot 만 깨운다)
      const open = await delegation(channelId, "streaming");
      const settled = await delegation(otherChannelId, "done");
      await first.close();

      const second = await bootTestApp({ DODOK_DB_PATH }, { adapters: [new FakeAdapter()] });
      try {
        await vi.waitFor(async () => {
          expect((await getDelegation(second.db, open))?.wakeRunId).toEqual(expect.any(String));
          expect((await getDelegation(second.db, settled))?.wakeRunId).toEqual(expect.any(String));
        });
        for (const id of [open, settled]) {
          const d = await getDelegation(second.db, id);
          expect(d?.status).toBe("summarizing");
          expect(await getRun(second.db, d?.wakeRunId ?? "")).toMatchObject({
            agentId: devId,
            triggerKind: "gather",
            triggerMessageId: id,
          });
        }
        expect((await getDelegation(second.db, open))?.resultText).toContain("- @fin · 실패");
      } finally {
        await second.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("[Review Focus 1] 자동화 틱은 부팅 때 recoverOnBoot·adapter.connect 뒤에 한 번 돈다 — 재부팅을 연달아 해도 한 번만 게시, 그 멘션 런은 살아 있다", async () => {
    const base = tempDir();
    const DODOK_DB_PATH = join(base, "dodok.sqlite");
    const hourly = { automationTickMs: 3_600_000 };
    try {
      const first = await bootTestApp({ DODOK_DB_PATH }, { adapters: [new FakeAdapter()], ...hourly });
      const { channelId } = await seedAgentChannel(first, "auto-boot");
      const now = new Date();
      const automation = await insertAutomation(first.db, {
        id: uuid(),
        workspaceId: first.workspaceId,
        name: "부팅 점검",
        channelId,
        kind: "schedule",
        bodyMd: "@dev 점검해 줘",
        enabled: true,
        scheduleJson: { repeat: "daily", time: "09:00" },
        // 5분 놓친 회차 — 10분 안이라 한 번 게시
        nextRunAt: new Date(now.getTime() - 5 * 60_000),
        createdBy: first.ownerUserId,
        createdAt: now,
        updatedAt: now,
      });
      await first.close();

      const posted = async (app: App) =>
        (await listMessages(app.db, channelId, { limit: 200 })).messages.filter(
          (m) => m.authorType === "automation" && m.authorId === automation.id,
        );
      const secondAdapter = new FakeAdapter();
      let postedAtConnect: number | undefined;
      vi.spyOn(secondAdapter, "connect").mockImplementation(async () => {
        const [row] = await peekSql<{ n: number }>(
          DODOK_DB_PATH,
          "SELECT count(*) AS n FROM messages WHERE author_type = 'automation'",
        );
        postedAtConnect = row?.n;
      });
      const second = await bootTestApp({ DODOK_DB_PATH }, { adapters: [secondAdapter], ...hourly });
      let runId: string | undefined;
      try {
        expect(postedAtConnect).toBe(0);
        await vi.waitFor(async () => expect(await posted(second)).toHaveLength(1));
        await vi.waitFor(() => expect(secondAdapter.calls.send).toHaveLength(1));
        runId = secondAdapter.calls.send[0]?.runId;
        // 부팅 틱이 recoverOnBoot 뒤라 그 런은 이 부팅이 닫지 않는다
        expect(await getRun(second.db, runId as string)).toMatchObject({
          status: "queued",
          triggerMessageId: (await posted(second))[0]?.id,
        });
      } finally {
        await second.close();
      }

      const third = await bootTestApp({ DODOK_DB_PATH }, { adapters: [new FakeAdapter()], ...hourly });
      await third.close(); // 닫기는 진행 중인 틱을 기다린다
      const reopened = await bootTestApp({ DODOK_DB_PATH }, { adapters: [new FakeAdapter()], ...hourly });
      try {
        expect(await posted(reopened)).toHaveLength(1);
        expect(await getAutomation(reopened.db, reopened.workspaceId, automation.id)).toMatchObject({
          lastStatus: "ok",
          nextRunAt: expect.any(Date),
        });
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("자동화 틱은 AppDeps.automationTickMs 마다 다시 돈다 — 부팅 뒤 기한이 된 예약도 게시된다", async () => {
    const app = await bootTestApp({}, { automationTickMs: 20 });
    try {
      const { channelId } = await seedAgentChannel(app, "auto-interval");
      const now = new Date();
      const automation = await insertAutomation(app.db, {
        id: uuid(),
        workspaceId: app.workspaceId,
        name: "주기 점검",
        channelId,
        kind: "schedule",
        bodyMd: "점검",
        enabled: true,
        scheduleJson: { repeat: "hourly", minute: 0 },
        nextRunAt: new Date(now.getTime() - 1000),
        createdBy: app.ownerUserId,
        createdAt: now,
        updatedAt: now,
      });
      await vi.waitFor(async () =>
        expect((await getAutomation(app.db, app.workspaceId, automation.id))?.lastStatus).toBe("ok"),
      );
      expect(
        (await listMessages(app.db, channelId, { limit: 10 })).messages.filter(
          (m) => m.authorType === "automation",
        ),
      ).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("닫은 앱은 자동화 틱을 멈춘다 — 주기 타이머가 남으면 닫힌 DB 로 틱이 돌아 「automation tick failed」 가 찍힌다", async () => {
    const { logger, lines } = captureLogger();
    const app = await bootTestApp({}, { automationTickMs: 20, logger });
    await app.close();
    const closedAt = lines.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(lines.slice(closedAt).filter((line) => line.msg === "automation tick failed")).toEqual([]);
  });

  it("sessionRecoverTargets 는 agent_sessions 를 { sessionKey, agentId: providerAgentId, cursor? } 로 돌려준다", async () => {
    const app = await bootTestApp();
    try {
      const { agentId, channelId } = await seedAgentChannel(app, "recover");
      const other = await createAgent(app.db, {
        gatewayId: FAKE_GATEWAY_ID,
        workspaceId: app.workspaceId,
        providerAgentId: "fin-provider",
        handle: "fin",
        name: "Fin",
      });
      await addMember(app.db, channelId, { memberType: "agent", memberId: other.id }, app.logger);
      expect((await sessionRecoverTargets(app.db)).size).toBe(0);

      await ensureSession(app.db, openclawOf(app), {
        conversationId: await channelConversation(app.db, channelId),
        agentId,
      });
      await ensureSession(app.db, openclawOf(app), {
        conversationId: await channelConversation(app.db, channelId),
        agentId: other.id,
      });
      await app.db
        .update(agentSessions)
        .set({ historyCursor: "cursor-1" })
        .where(eq(agentSessions.agentId, other.id));

      // gateway_id 가 빈 OpenClaw 에이전트는 .env 의 Gateway 하나(연결 env)로 모인다
      const targets = await sessionRecoverTargets(app.db);
      expect([...targets.keys()]).toEqual([FAKE_GATEWAY_ID]);
      expect(targets.get(FAKE_GATEWAY_ID)).toEqual(
        expect.arrayContaining([
          {
            sessionKey: `agent:dev:dodok:channel:${await channelConversation(app.db, channelId)}`,
            agentId: "dev",
          },
          {
            sessionKey: `agent:fin-provider:dodok:channel:${await channelConversation(app.db, channelId)}`,
            agentId: "fin-provider",
            cursor: "cursor-1",
          },
        ]),
      );
      expect(targets.get(FAKE_GATEWAY_ID)).toHaveLength(2);

      // OpenClaw 가 아닌 에이전트의 세션은 Gateway 에 없다 — 복구 대상이 아니다
      await app.db
        .update(agents)
        .set({ provider: "runner", program: "claude" })
        .where(eq(agents.id, other.id));
      expect(await sessionRecoverTargets(app.db)).toEqual(
        new Map([
          [
            FAKE_GATEWAY_ID,
            [
              {
                sessionKey: `agent:dev:dodok:channel:${await channelConversation(app.db, channelId)}`,
                agentId: "dev",
              },
            ],
          ],
        ]),
      );
    } finally {
      await app.close();
    }
  });
});

describe("REST·wire 배선 (FakeAdapter)", () => {
  let app: App;
  let adapter: FakeAdapter;
  let token: string;
  let api: Awaited<ReturnType<typeof authed>>["api"];
  let dev: string;
  const sockets: WireClient[] = [];

  beforeAll(async () => {
    adapter = new FakeAdapter();
    app = await bootTestApp({}, { adapters: [adapter] });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    ({ token, api } = await authed(app));
    dev = (
      await createAgent(app.db, {
        gatewayId: FAKE_GATEWAY_ID,
        workspaceId: app.workspaceId,
        providerAgentId: "dev",
        handle: "dev",
        name: "Dev",
      })
    ).id;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    adapter.setGatewayState({ gateway: "connected", bridge: "connected" });
    adapter.setCapabilities({
      agentsList: true,
      configSet: true,
      promptEveryRun: false,
      serverSessionIds: false,
    });
    for (const socket of sockets.splice(0)) socket.close();
  });
  afterAll(async () => {
    await app.close();
  });

  it("App 은 주입한 어댑터(레지스트리)와 서비스(orchestrator·router·runs)를 노출한다", () => {
    expect(app.registry.all()).toEqual([adapter]);
    expect(app.registry.forProvider("openclaw")).toBe(adapter);
    expect(app.orchestrator).toBe(app.services.orchestrator);
    expect(app.services.router.routeMessage).toEqual(expect.any(Function));
    expect(app.services.runs.activeRuns).toEqual(expect.any(Function));
    expect(app.services.runs.pendingApprovals).toEqual(expect.any(Function));
    expect(app.services.approvals.ingest).toEqual(expect.any(Function));
  });

  it("PATCH /channels/:id { prompt } 는 앱의 어댑터 syncChannelConfig 를 부른다", async () => {
    const { channelId } = await seedAgentChannel(app, "sync", dev);
    const before = adapter.calls.syncChannelConfig.length;
    const res = await api("PATCH", `/channels/${channelId}`, { prompt: "짧게" });
    expect(res.statusCode).toBe(200);
    expect(adapter.calls.syncChannelConfig.slice(before)).toEqual([
      { channelId, config: { systemPrompt: "짧게" } },
    ]);
  });

  it("GET /adapter/status 는 어댑터마다 AdapterStatus 와 provider 별 capabilities, 인증이 필요하다", async () => {
    adapter.setGatewayState({ gateway: "reconnecting" });
    adapter.setCapabilities({
      agentsList: true,
      configSet: true,
      promptEveryRun: false,
      serverSessionIds: false,
    });
    const res = await api("GET", "/adapter/status");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      statuses: [{ provider: "openclaw", gateways: [fakeGatewayStatus({ gateway: "reconnecting" })] }],
      capabilities: {
        openclaw: {
          agentsList: true,
          configSet: true,
          promptEveryRun: false,
          serverSessionIds: false,
        },
      },
    });
    const anonymous = await app.fastify.inject({ method: "GET", url: "/api/v1/adapter/status" });
    expect(anonymous.statusCode).toBe(401);
  });

  it("어댑터 status 이벤트 → bus adapter.status → wire adapter.status", async () => {
    const socket = await connectWire(app, token);
    sockets.push(socket);
    const status: AdapterStatus = {
      provider: "openclaw",
      gateways: [fakeGatewayStatus({ gateway: "reconnecting", bridge: "down" })],
    };
    const received = waitFor(socket, "adapter.status");
    adapter.emit({ kind: "status", status, capabilities: adapter.capabilities() });
    await app.db.idle();
    expect(await received).toEqual(status);
  });

  it("/healthz 는 매번 DB 에 select 를 돌리고, 실패하면 503 db: error", async () => {
    const get = vi.spyOn(app.db.pg.pool, "query") as unknown as MockInstance<() => Promise<unknown>>;
    const ok = await app.fastify.inject({ method: "GET", url: "/healthz" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true, db: "ok" });
    expect(get).toHaveBeenCalledTimes(1);

    get.mockRejectedValueOnce(new Error("connection lost"));
    const broken = await app.fastify.inject({ method: "GET", url: "/healthz" });
    expect(broken.statusCode).toBe(503);
    expect(broken.json()).toMatchObject({ ok: false, db: "error" });
  });
});

describe("종료·실패 정리", () => {
  it("close() 뒤에는 상태 만료 타이머가 닫힌 DB 를 건드리지 않는다", async () => {
    // 틱 하나가 도는 시간보다 넉넉히 길게 — 짧으면 바쁜 기계에서 줄이 비지 않아 close() 가 상한에 걸리고, 남은 틱이 뒤의 시험으로 샌다
    const every = 250;
    const app = await bootTestApp({}, { statusExpiryIntervalMs: every });
    const errors = vi.spyOn(app.logger, "error");
    await app.close();
    expect(isClosed(app.db)).toBe(true);
    const seen = watchQueries();
    await new Promise((resolve) => setTimeout(resolve, every * 3));
    seen.restore();
    expect(seen.texts).toEqual([]);
    expect(errors).not.toHaveBeenCalledWith(expect.anything(), "status expiry failed");
  });

  it("close() 순서 — 새 wire 연결 거부 → orchestrator.stop → adapter.close → io.close → fastify.close → DB 닫기, 두 번 불러도 한 번만", async () => {
    const adapter = new FakeAdapter();
    const app = await bootTestApp({}, { adapters: [adapter] });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const { cookie: token } = await login(app);
    const existing = await connectWire(app, token);
    const late: WireClient[] = [];
    try {
      let releaseAdapter: () => void = () => undefined;
      const stop = vi.spyOn(app.orchestrator, "stop");
      const adapterClose = vi
        .spyOn(adapter, "close")
        .mockImplementation(() => new Promise<void>((resolve) => (releaseAdapter = resolve)));
      const ioClose = vi.spyOn(app.io, "close");
      const fastifyClose = vi.spyOn(app.fastify, "close");
      const dbClose = vi.spyOn(app.db.pg, "close");

      const closing = app.close();
      expect(app.close()).toBe(closing);
      await vi.waitFor(() => expect(adapterClose).toHaveBeenCalled());

      // 어댑터를 닫는 중 — 새 wire 연결은 거부, 기존 연결은 아직 살아 있다
      const socket = openWire(app, { protocol: WIRE_PROTOCOL }, { cookie: token });
      late.push(socket);
      const refused = await new Promise<Error & { data?: unknown }>((resolve, reject) => {
        socket.once("connect", () => reject(new Error("종료 중인데 접속됐다")));
        socket.once("connect_error", (err) => resolve(err as Error & { data?: unknown }));
      });
      expect(refused.data).toEqual({ code: "ADAPTER_UNAVAILABLE", message: "server shutting down" });
      expect(existing.connected).toBe(true);
      expect(ioClose).not.toHaveBeenCalled();

      releaseAdapter();
      await closing;
      await app.close();

      const order = [stop, adapterClose, ioClose, fastifyClose, dbClose].map(
        (spy) => spy.mock.invocationCallOrder,
      );
      expect(order.map((calls) => calls.length)).toEqual([1, 1, 1, 1, 1]);
      const firsts = order.map((calls) => calls[0] ?? 0);
      expect(firsts).toEqual([...firsts].sort((a, b) => a - b));
      expect(isClosed(app.db)).toBe(true);
    } finally {
      existing.close();
      for (const socket of late) socket.close();
      await app.close();
    }
  });

  it("close() 는 10초 상한(테스트는 closeTimeoutMs)을 넘기면 warn 을 남기고 끝난다", async () => {
    const adapter = new FakeAdapter();
    const { logger, lines } = captureLogger();
    const app = await bootTestApp({}, { adapters: [adapter], logger, closeTimeoutMs: 50 });
    let releaseAdapter: () => void = () => undefined;
    const closing = vi
      .spyOn(adapter, "close")
      .mockImplementation(() => new Promise<void>((resolve) => (releaseAdapter = resolve)));

    await app.close();
    expect(lines).toContainEqual(
      expect.objectContaining({ level: 40, msg: "app close timed out", timeoutMs: 50 }),
    );
    expect(isClosed(app.db)).toBe(false);

    // 상한 뒤에도 남은 단계는 이어서 끝난다
    // 상한(50ms)이 어댑터를 닫는 단계보다 먼저 올 수 있다 — 그 단계가 시작된 뒤에 놓아준다
    await vi.waitFor(() => expect(closing).toHaveBeenCalled(), { timeout: 5000 });
    releaseAdapter();
    // 기계가 바쁘면 남은 단계가 기본 1초를 넘긴다(태스크 4 리뷰 5장) — 성질은 「끝난다」뿐이다
    await vi.waitFor(() => expect(isClosed(app.db)).toBe(true), { timeout: 5000 });
  });

  it("createApp 도중 실패하면 만든 것(어댑터·DB)을 닫고 그 오류를 다시 던진다", async () => {
    const adapter = new FakeAdapter();
    vi.spyOn(adapter, "onEvent").mockImplementation(() => {
      throw new Error("subscribe boom");
    });
    const adapterClose = vi.spyOn(adapter, "close");
    const adapterConnect = vi.spyOn(adapter, "connect");
    const DODOK_DB_PATH = "boot-fail";
    await expect(bootTestApp({ DODOK_DB_PATH }, { adapters: [adapter] })).rejects.toThrow("subscribe boom");
    expect(adapterClose).toHaveBeenCalledTimes(1);
    expect(adapterConnect).not.toHaveBeenCalled();
    // 서버의 연결이 남지 않는다
    await vi.waitFor(async () =>
      expect(
        await peekSql(
          DODOK_DB_PATH,
          "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
        ),
      ).toEqual([]),
    );
  });

  it("TRUST_PROXY 가 연결 주소(프록시)면 레이트리밋 키가 X-Forwarded-For 를 따른다(기본 false 는 연결 주소)", async () => {
    const off = await bootTestApp();
    // inject 의 연결 주소가 127.0.0.1 — 그 주소를 프록시로 믿는다
    const on = await bootTestApp({ TRUST_PROXY: "127.0.0.1" });
    const local = (app: App, ip: string) =>
      app.fastify.inject({
        method: "POST",
        url: "/api/v1/auth/local",
        headers: { "x-forwarded-for": ip },
        payload: { email: "nobody@example.com", password: "wrong-wrong-wrong" },
      });
    try {
      for (const app of [off, on]) {
        for (let i = 0; i < 5; i++) expect((await local(app, "203.0.113.7")).statusCode).toBe(401);
      }
      // 프록시를 믿지 않으면 헤더가 달라도 같은 클라이언트(inject 주소)다
      expect((await local(off, "203.0.113.8")).statusCode).toBe(429);
      expect((await local(on, "203.0.113.8")).statusCode).toBe(401);
      expect((await local(on, "203.0.113.7")).statusCode).toBe(429);
    } finally {
      await off.close();
      await on.close();
    }
  });
});

describe("watchGatewayReconnecting", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Gateway 가 60초 넘게 reconnecting 이면 그 이름을 넣은 system.notice warn 을 한 번 보내고, 벗어났다 돌아오면 다시 잰다", async () => {
    const adapter = new FakeAdapter();
    adapter.upsertGateway({ id: FAKE_GATEWAY_ID, name: "집", url: "ws://a", token: "t", enabled: true });
    const bus = new ServerBus();
    const notices: unknown[] = [];
    bus.on("system.notice", (n) => notices.push(n));
    const logger = { warn: vi.fn() };
    const status = (gateway: FakeGatewayState["gateway"], bridge: FakeGatewayState["bridge"] = "down") => {
      adapter.setGatewayState({ gateway, bridge });
      adapter.emitStatus();
    };
    const notice = { level: "warn", message: "OpenClaw Gateway ‘집’에 연결하지 못하고 있습니다" };

    adapter.setGatewayState({ gateway: "down", bridge: "down" });
    const watch = watchGatewayReconnecting(adapter, bus, logger);
    status("reconnecting");
    await vi.advanceTimersByTimeAsync(59_999);
    status("reconnecting", "connected"); // 브리지만 바뀌어도 다시 재지 않는다
    expect(notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(notices).toEqual([notice]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(notices).toHaveLength(1);

    status("connected");
    status("reconnecting");
    await vi.advanceTimersByTimeAsync(30_000);
    status("down"); // 60초 전에 벗어나면 알리지 않는다
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notices).toHaveLength(1);

    status("reconnecting");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notices).toHaveLength(2);

    status("connected");
    status("reconnecting");
    watch.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    status("reconnecting");
    expect(vi.getTimerCount()).toBe(0);
    expect(notices).toHaveLength(2);

    // 시작할 때 이미 reconnecting 이면 그때부터 잰다
    const again = watchGatewayReconnecting(adapter, bus, logger);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notices).toHaveLength(3);
    again.close();
  });
});

describe("실제 어댑터(createOpenClawAdapter) 부팅", () => {
  const sockets: Socket[] = [];
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });

  it("deps.adapter 없이 부팅하면 실제 어댑터를 만들고, Gateway 접속 실패는 부팅을 막지 않으며, 정본 훅·브리지 토큰이 배선되고, close() 는 플러그인에 shutdown 을 알리고 5초 안에 끝난다", async () => {
    const base = tempDir();
    const { logger } = captureLogger();
    const app = await createApp(
      await testConfig({
        ...testEnv,
        DODOK_DATA_DIR: base,
        DODOK_ATTACHMENTS_DIR: join(base, "attachments"),
      }),
      { logger, latestRunner: createLatestRunnerVersion({ fixed: null }) },
    );
    openForTest(app);
    try {
      expect(openclawOf(app)).not.toBeInstanceOf(FakeAdapter);
      await app.fastify.listen({ host: "127.0.0.1", port: 0 });
      const health = await app.fastify.inject({ method: "GET", url: "/healthz" });
      expect(health.statusCode).toBe(200);
      // Gateway 0개로 떴다 — 연결 페이지 「Gateway 추가」(REST)로 붙인다. 닫힌 포트라 어떤 Gateway 에도 닿지 않는다
      const { headers } = await login(app);
      const added = await app.fastify.inject({
        method: "POST",
        url: "/api/v1/gateways",
        headers,
        payload: { name: "닫힌 포트", url: "ws://127.0.0.1:1", token: "t" },
      });
      expect(added.statusCode).toBe(201);
      const gatewayId = (added.json() as { id: string }).id;
      // 디바이스 아이덴티티는 Gateway 마다 DODOK_DATA_DIR/orgs/<조직>/gateways/<Gateway id>/(멀티 Gateway 스펙 「디바이스 아이덴티티」 절)
      const deviceIdentityPath = join(base, "orgs", app.workspaceId, "gateways", gatewayId, "device.json");
      const issued = await app.fastify.inject({
        method: "POST",
        url: `/api/v1/gateways/${gatewayId}/bridge-tokens`,
        headers,
        payload: { label: "real" },
      });
      const bridgeToken = (issued.json() as { token: string }).token;
      expect(["down", "reconnecting"]).toContain(soleGateway(openclawOf(app)).gateway);
      // 부팅 뒤 connect() 가 접속 루프를 돌렸다 — DODOK_DATA_DIR(임시 디렉터리) 아래 디바이스 아이덴티티를 쓰고, 거부되면 reconnecting
      await vi.waitFor(() => expect(existsSync(deviceIdentityPath)).toBe(true));
      await vi.waitFor(() => expect(soleGateway(openclawOf(app)).gateway).toBe("reconnecting"), {
        timeout: 3_000,
      });

      const { agentId, channelId } = await seedAgentChannel(app, "real", undefined, gatewayId);
      // 런 없는 정본은 서버가 만든 세션의 키로만 받는다 — dev 가 이 채널 세션에서 불린 적이 있다
      await seedAgentSession(app.db, {
        conversationId: await channelConversation(app.db, channelId),
        agentId,
      });
      const plugin = connectSocket(`${app.url}/bridge`, {
        transports: ["websocket"],
        auth: { token: bridgeToken },
        reconnection: false,
        forceNew: true,
      });
      sockets.push(plugin);
      await new Promise<void>((resolve, reject) => {
        plugin.once("connect", () => resolve());
        plugin.once("connect_error", reject);
      });
      const hello = await plugin.emitWithAck("hello", {
        pluginId: "dodok",
        version: "0.0.0",
        sdkVersion: "2026.9.4",
        capabilities: [],
      });
      expect(hello).toEqual({
        ok: true,
        data: {
          serverVersion: `${packageJson.version} (dev)`,
          protocol: BRIDGE_PROTOCOL,
          features: [
            "documents",
            "board",
            "boardSelfAdd",
            "a2ui",
            "a2uiForms",
            "a2uiMedia",
            "a2uiCharts",
            "attachmentRead",
            "channelPost",
            "channelPostPeriod",
          ],
        },
      });
      await vi.waitFor(() => expect(soleGateway(openclawOf(app)).bridge).toBe("connected"));

      // 브리지 정본 → orchestrator.onCanonical → 에이전트 메시지 저장, 그 id 로 ack
      const ack = (await plugin.emitWithAck("outbound.message", {
        outboundId: "out-real-1",
        conversationId: await channelConversation(app.db, channelId),
        agentId: "dev",
        sessionKey: `agent:dev:dodok:channel:${await channelConversation(app.db, channelId)}`,
        text: "정본",
        attachmentIds: [],
        ts: new Date().toISOString(),
      })) as { ok: boolean; data?: { messageId: string } };
      expect(ack.ok).toBe(true);
      const stored = (await listMessages(app.db, channelId, { limit: 10 })).messages;
      expect(stored).toEqual([
        expect.objectContaining({ id: ack.data?.messageId, authorId: agentId, bodyMd: "정본" }),
      ]);
      // 다른 채널 세션이 보관한 채널에 쓰는 새 글 — 대화 밖 전송 거절(FORBIDDEN)의 오류 코드가 플러그인 ack 까지 간다
      const archived = (await seedAgentChannel(app, "archived", agentId, gatewayId)).channelId;
      const archivedRes = await app.fastify.inject({
        method: "POST",
        url: `/api/v1/channels/${archived}/archive`,
        headers,
      });
      expect(archivedRes.statusCode).toBe(200);
      const refused = await plugin.emitWithAck("outbound.message", {
        outboundId: "out-real-archived",
        conversationId: await channelConversation(app.db, archived),
        agentId: "dev",
        sessionKey: `agent:dev:dodok:channel:${await channelConversation(app.db, channelId)}`,
        text: "보관한 채널에",
        attachmentIds: [],
        ts: new Date().toISOString(),
      });
      expect(refused).toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN", message: "이 대화에만 보낼 수 있습니다" },
      });
      expect((await listMessages(app.db, archived, { limit: 10 })).messages).toEqual([]);

      const notice = new Promise((resolve) => plugin.once("system.notice", resolve));
      const started = performance.now();
      await app.close();
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(await notice).toEqual({ reason: "shutdown", message: "server shutting down" });
      expect(soleGateway(openclawOf(app)).gateway).toBe("down");
      expect(isClosed(app.db)).toBe(true);
    } finally {
      await app.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
