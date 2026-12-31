/**
 * Gateway API(멀티 Gateway 스펙 「Gateway API」 절·계획 판정 PG6·PG7·PG9) — `.env` 없이 Gateway 0개로 뜨고, 연결 페이지 API 로 추가·수정·삭제하면
 * 재시작 없이 어댑터가 따라온다. 공유 토큰 원문은 응답·목록·로그·설정 상태 어디에도 없다. 브리지 토큰은 Gateway 아래.
 */
import { DEFAULT_ORG_ID } from "../src/default-org";
import { one } from "../src/db/client";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  PLUGIN_UPDATE_DEADLINE_MS,
  DeleteGatewayResult,
  type GatewayInstall,
  GatewaySummary,
  UpdatesResponse,
  IssueBridgeTokenResult,
  type BridgeTokenRecord,
  SetupStatus,
  type PluginNpmRelease,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { io as connectIo } from "socket.io-client";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasGateways, type OpenClawGateways } from "../src/adapters/types";
import { type App, createApp } from "../src/app";
import { agents, bridgeTokens, gateways } from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { createLatestRunnerVersion } from "../src/modules/runners/latest";
import { createLatestPluginRelease } from "../src/modules/setup/plugin-latest";
import {
  approveGateway,
  createGateway,
  gatewayConfig,
  getGatewayRow,
  toGatewaySummary,
  updateGateway,
} from "../src/modules/gateways/service";
import { type FakeGateway, startFakeGateway } from "./fakes/fake-gateway";
import { type FakePlugin, startFakePlugin } from "./fakes/fake-plugin";
import {
  bootTestApp,
  login,
  noExternalPush,
  plentyOfDisk,
  userWithRole,
  testConfig,
  openForTest,
} from "./helpers/app";
import { newTestDb, inOrg } from "./helpers/db";
import { testEnv } from "./helpers/env";
import { openclawOf, openclawStatus } from "./helpers/openclaw";
import { seedChannelWithAgent, seedWorkspace } from "./helpers/seed";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { insertRun, updateRun } from "../src/modules/runs/store";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const SHARED_TOKEN = "gateway-shared-secret-0123456789";

function captureLogger() {
  const lines: string[] = [];
  const logger = pino({ level: "debug" }, { write: (line: string) => void lines.push(line) });
  return { logger, lines };
}

/** 브리지 핸드셰이크만 해 보고 connect_error 메시지(붙으면 "connected")를 돌려준다 */
function tryBridge(url: string, token: string): Promise<string> {
  const socket = connectIo(`${url}/bridge`, {
    auth: { token },
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
  });
  return new Promise((resolve) => {
    socket.once("connect", () => {
      socket.close();
      resolve("connected");
    });
    socket.once("connect_error", (error) => {
      socket.close();
      resolve(error.message);
    });
  });
}

function gatewaysOf(app: App): OpenClawGateways {
  const adapter = openclawOf(app);
  if (!hasGateways(adapter)) throw new Error("OpenClaw adapter does not manage gateways");
  return adapter;
}

type Live = { app: App; dir: string; lines: string[]; headers: { authorization: string } };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const run of cleanups.splice(0).reverse()) await run();
});

/** 실제 OpenClaw 어댑터로 .env 의 OpenClaw 변수 없이 띄운다 — testEnv 에 그 변수가 없다 */
async function bootReal(): Promise<Live> {
  const dir = mkdtempSync(join(tmpdir(), "dodok-gateways-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const { logger, lines } = captureLogger();
  const app = await createApp(
    await testConfig({ ...testEnv, DODOK_DATA_DIR: dir, DODOK_ATTACHMENTS_DIR: join(dir, "attachments") }),
    {
      logger,
      pushSend: noExternalPush,
      statfs: plentyOfDisk,
      gatewayBackoff: { initialMs: 50, maxMs: 200 },
      latestRunner: createLatestRunnerVersion({ fixed: null }),
    },
  );
  openForTest(app);
  cleanups.push(() => app.close());
  await app.fastify.listen({ host: "127.0.0.1", port: 0 });
  return { app, dir, lines, headers: (await login(app)).headers };
}

async function fakeGateway(): Promise<FakeGateway> {
  const gateway = await startFakeGateway();
  cleanups.push(() => gateway.close());
  return gateway;
}

async function plugin(app: App, token: string): Promise<FakePlugin> {
  const p = await startFakePlugin({ bridgeUrl: app.url, token });
  cleanups.push(() => p.close());
  return p;
}

const api = (
  live: Pick<Live, "app" | "headers">,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: object,
) =>
  live.app.fastify.inject({
    method,
    url: `/api/v1${url}`,
    headers: live.headers,
    ...(payload === undefined ? {} : { payload }),
  });

const setupStatus = async (live: Live) => SetupStatus.parse((await api(live, "GET", "/setup/status")).json());

describe("Gateway 0개 — .env 에 OpenClaw 변수 없이 뜬다(Review Focus 5)", () => {
  it("목록·설정 상태·어댑터 상태의 Gateway 가 비고, 어떤 토큰으로도 브리지에 붙지 못한다", async () => {
    const live = await bootReal();
    expect((await api(live, "GET", "/gateways")).json()).toEqual([]);
    expect((await setupStatus(live)).gateways).toEqual([]);
    expect(openclawStatus(openclawOf(live.app))).toEqual({ provider: "openclaw", gateways: [] });
    expect(await tryBridge(live.app.url, `dbt_${"A".repeat(43)}`)).toBe("UNAUTHORIZED");
    expect(live.lines.some((l) => l.includes("no OpenClaw gateway configured"))).toBe(true);
  });
});

describe("Gateway 추가·브리지 토큰·삭제 — 실제 어댑터 + 가짜 Gateway·플러그인", () => {
  it("추가하면 재시작 없이 붙고, 응답·목록·설정 상태·로그 어디에도 공유 토큰 원문이 없다", async () => {
    const live = await bootReal();
    const gw = await fakeGateway();
    const res = await api(live, "POST", "/gateways", { name: " 사무실 ", url: gw.url, token: gw.token });
    expect(res.statusCode).toBe(201);
    const summary = GatewaySummary.parse(res.json());
    expect(summary).toMatchObject({
      name: "사무실",
      url: gw.url,
      enabled: true,
      tokenSet: true,
      // 만든 owner 가 주인이고, owner 가 만든 것이라 만들 때 승인된다
      ownerUserId: live.app.ownerUserId,
      approved: true,
    });
    expect(res.json()).not.toHaveProperty("token");

    await vi.waitFor(() =>
      expect(gatewaysOf(live.app).gatewaySetupDetails()).toEqual([
        expect.objectContaining({ id: summary.id, gateway: expect.objectContaining({ state: "connected" }) }),
      ]),
    );
    const list = await api(live, "GET", "/gateways");
    expect(list.json()).toEqual([summary]);
    const status = await api(live, "GET", "/setup/status");
    expect(SetupStatus.parse(status.json()).gateways.map((g) => [g.id, g.gateway.state])).toEqual([
      [summary.id, "connected"],
    ]);
    for (const body of [res.body, list.body, status.body, live.lines.join("\n")]) {
      expect(body).not.toContain(gw.token);
    }
    // 디바이스 아이덴티티는 그 Gateway 의 디렉터리에(멀티 Gateway 스펙 「디바이스 아이덴티티」 절)
    expect(existsSync(join(live.dir, "orgs", DEFAULT_ORG_ID, "gateways", summary.id, "device.json"))).toBe(
      true,
    );
  });

  it("이름 겹침 409(이름 칸), http(s) 주소·빈 이름·33자 이름·빈 토큰 400, 없는 id 404", async () => {
    const live = await bootReal();
    const first = await api(live, "POST", "/gateways", {
      name: "집",
      url: "ws://127.0.0.1:1",
      token: SHARED_TOKEN,
    });
    expect(first.statusCode).toBe(201);
    const dup = await api(live, "POST", "/gateways", { name: "집", url: "ws://127.0.0.1:2", token: "t" });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ code: "CONFLICT", details: { field: "name" } });
    for (const body of [
      { name: "a", url: "http://gw.example", token: "t" },
      { name: "a", url: "https://gw.example", token: "t" },
      { name: "", url: "ws://gw", token: "t" },
      { name: "x".repeat(33), url: "ws://gw", token: "t" },
      { name: "a", url: "ws://gw", token: "" },
      { name: "a", url: "ws://gw", token: "   " },
      { name: "a", url: "wss://bob:pw@gw.example", token: "t" },
      { name: "a", url: "wss:/bob:pw@gw.example", token: "t" },
    ]) {
      const res = await api(live, "POST", "/gateways", body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json()).toMatchObject({ code: "VALIDATION" });
    }
    expect((await api(live, "GET", "/gateways")).json()).toHaveLength(1);
    const id = (first.json() as { id: string }).id;
    const second = await api(live, "POST", "/gateways", {
      name: "사무실",
      url: "ws://127.0.0.1:2",
      token: "t",
    });
    const renamed = await api(live, "PATCH", `/gateways/${(second.json() as { id: string }).id}`, {
      name: "집",
    });
    expect(renamed.statusCode).toBe(409);
    expect((await api(live, "PATCH", `/gateways/${id}`, { url: "http://gw" })).statusCode).toBe(400);
    for (const [method, url] of [
      ["PATCH", `/gateways/${uuid()}`],
      ["DELETE", `/gateways/${uuid()}`],
      ["GET", `/gateways/${uuid()}/bridge-tokens`],
      ["POST", `/gateways/${uuid()}/bridge-tokens`],
    ] as const) {
      const res = await api(
        live,
        method,
        url,
        method === "GET" || method === "DELETE" ? undefined : { label: "x" },
      );
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it("브리지 토큰은 그 Gateway 아래 — 원문은 발급 응답 한 번, 그 토큰으로 붙은 플러그인은 그 Gateway 의 것, 다른 Gateway 목록에는 없다", async () => {
    const live = await bootReal();
    const [gwA, gwB] = [await fakeGateway(), await fakeGateway()];
    const a = GatewaySummary.parse(
      (await api(live, "POST", "/gateways", { name: "사무실", url: gwA.url, token: gwA.token })).json(),
    );
    const b = GatewaySummary.parse(
      (await api(live, "POST", "/gateways", { name: "집", url: gwB.url, token: gwB.token })).json(),
    );
    const issuedRes = await api(live, "POST", `/gateways/${a.id}/bridge-tokens`, {
      label: " 사무실 플러그인 ",
    });
    expect(issuedRes.statusCode).toBe(201);
    expect(issuedRes.headers["cache-control"]).toBe("no-store");
    const issued = IssueBridgeTokenResult.parse(issuedRes.json());
    expect(issued.record.label).toBe("사무실 플러그인");
    expect(issued.pluginConfig).toEqual({
      channels: {
        dodok: { accounts: { default: { bridgeUrl: "ws://localhost:5173/bridge", token: issued.token } } },
      },
    });

    await plugin(live.app, issued.token);
    await vi.waitFor(async () => {
      const status = await setupStatus(live);
      expect(status.gateways.map((g) => [g.id, g.bridge.plugin?.tokenId ?? null])).toEqual([
        [a.id, issued.record.id],
        [b.id, null],
      ]);
    });
    const tokensOf = async (id: string) =>
      ((await api(live, "GET", `/gateways/${id}/bridge-tokens`)).json() as { tokens: BridgeTokenRecord[] })
        .tokens;
    expect((await tokensOf(a.id)).map((t) => [t.id, t.connected])).toEqual([[issued.record.id, true]]);
    expect(await tokensOf(b.id)).toEqual([]);
    // 다른 Gateway 경로로는 폐기할 수 없다
    expect(
      (await api(live, "DELETE", `/gateways/${b.id}/bridge-tokens/${issued.record.id}`)).statusCode,
    ).toBe(404);
    const listed = await api(live, "GET", `/gateways/${a.id}/bridge-tokens`);
    expect(listed.body).not.toContain(issued.token.slice(4));
    expect(live.lines.join("\n")).not.toContain(issued.token.slice(4));
  });

  it("삭제 — 그 Gateway 의 토큰 행이 지워지고(폐기된 것도) 에이전트는 남아 연결만 비고, 그 플러그인은 다시 붙지 못하고 디바이스 디렉터리가 없어진다. 다른 Gateway 는 그대로", async () => {
    const live = await bootReal();
    const [gwA, gwB] = [await fakeGateway(), await fakeGateway()];
    const a = GatewaySummary.parse(
      (await api(live, "POST", "/gateways", { name: "사무실", url: gwA.url, token: gwA.token })).json(),
    );
    const b = GatewaySummary.parse(
      (await api(live, "POST", "/gateways", { name: "집", url: gwB.url, token: gwB.token })).json(),
    );
    const issue = async (id: string, label: string) =>
      IssueBridgeTokenResult.parse(
        (await api(live, "POST", `/gateways/${id}/bridge-tokens`, { label })).json(),
      );
    const [tokenA, revokedA, tokenB] = [
      await issue(a.id, "a"),
      await issue(a.id, "old"),
      await issue(b.id, "b"),
    ];
    await api(live, "DELETE", `/gateways/${a.id}/bridge-tokens/${revokedA.record.id}`);
    const agent = async (handle: string, gatewayId: string) =>
      createAgent(live.app.db, {
        workspaceId: live.app.workspaceId,
        providerAgentId: "main",
        handle,
        name: handle,
        gatewayId,
      });
    const [office, home] = [await agent("main-office", a.id), await agent("main-home", b.id)];
    const pluginA = await plugin(live.app, tokenA.token);
    await plugin(live.app, tokenB.token);
    await vi.waitFor(() =>
      expect(existsSync(join(live.dir, "orgs", DEFAULT_ORG_ID, "gateways", a.id, "device.json"))).toBe(true),
    );
    await vi.waitFor(async () =>
      expect((await setupStatus(live)).gateways.map((g) => g.bridge.state)).toEqual([
        "connected",
        "connected",
      ]),
    );

    const res = await api(live, "DELETE", `/gateways/${a.id}`);
    expect(res.statusCode).toBe(200);
    expect(DeleteGatewayResult.parse(res.json())).toEqual({ unboundAgents: 1, deletedTokens: 2 });

    const db = live.app.db;
    expect(await db.select().from(gateways).where(eq(gateways.id, a.id))).toEqual([]);
    expect(await db.select({ id: bridgeTokens.id }).from(bridgeTokens)).toEqual([{ id: tokenB.record.id }]);
    const byId = new Map(
      (await db.select({ id: agents.id, g: agents.gatewayId }).from(agents)).map((r) => [r.id, r.g]),
    );
    expect(byId.get(office.id)).toBeNull();
    expect(byId.get(home.id)).toBe(b.id);
    expect(existsSync(join(live.dir, "orgs", DEFAULT_ORG_ID, "gateways", a.id))).toBe(false);
    // 그 Gateway 의 토큰 행이 없어 다시 붙지 못한다(끊기 자체는 어댑터 테스트 multi-gateway 가 본다)
    expect(await tryBridge(live.app.url, tokenA.token)).toBe("UNAUTHORIZED");
    await expect(pluginA.reconnect()).rejects.toThrow(/UNAUTHORIZED/);
    const status = await setupStatus(live);
    expect(status.gateways.map((g) => [g.id, g.bridge.state])).toEqual([[b.id, "connected"]]);
  });
});

describe("Gateway 수정·부팅 — 어댑터에 넘기는 값(FakeAdapter)", () => {
  async function bootFake(overrides: Record<string, string> = {}) {
    const adapter = new FakeAdapter();
    const app = await bootTestApp(overrides, { adapters: [adapter] }, { gateway: false });
    cleanups.push(() => app.close());
    return { app, adapter, headers: (await login(app)).headers };
  }

  it("추가는 어댑터에 그 설정(공유 토큰 포함)을 한 번 넣는다", async () => {
    const live = await bootFake();
    const res = await api(live, "POST", "/gateways", {
      name: "사무실",
      url: "ws://gw:1",
      token: SHARED_TOKEN,
    });
    const { id } = GatewaySummary.parse(res.json());
    expect(live.adapter.calls.upsertGateway).toEqual([
      { id, name: "사무실", url: "ws://gw:1", token: SHARED_TOKEN, enabled: true },
    ]);
  });

  it("목록에서 지우기(비활성 항목 숨김 스펙 4.3) — 폐기한 브리지 토큰만, 그 Gateway 목록에서 빠지고 다른 Gateway 경로·member 는 막힌다 [Review Focus 5]", async () => {
    const live = await bootFake();
    const gatewayOf = async (name: string) =>
      GatewaySummary.parse(
        (await api(live, "POST", "/gateways", { name, url: `ws://${name}:1`, token: "t" })).json(),
      );
    const a = await gatewayOf("hide-a");
    const b = await gatewayOf("hide-b");
    const issue = async () =>
      IssueBridgeTokenResult.parse(
        (await api(live, "POST", `/gateways/${a.id}/bridge-tokens`, { label: "x" })).json(),
      ).record.id;
    const [kept, gone, gone2] = [await issue(), await issue(), await issue()];
    const hide = (gatewayId: string, tokenId: string) =>
      api(live, "POST", `/gateways/${gatewayId}/bridge-tokens/${tokenId}/hide`);
    expect((await hide(a.id, kept)).statusCode).toBe(409);
    for (const id of [gone, gone2]) await api(live, "DELETE", `/gateways/${a.id}/bridge-tokens/${id}`);
    expect((await hide(b.id, gone)).statusCode).toBe(404);
    const member = { authorization: `Bearer ${(await userWithRole(live.app, "mo", "member")).token}` };
    expect(
      (await api({ app: live.app, headers: member }, "POST", `/gateways/${a.id}/bridge-tokens/${gone}/hide`))
        .statusCode,
    ).toBe(403);
    expect(
      (await api({ app: live.app, headers: member }, "POST", `/gateways/${a.id}/bridge-tokens/hide-inactive`))
        .statusCode,
    ).toBe(403);
    const ok = await hide(a.id, gone);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    const ids = async () =>
      (
        (await api(live, "GET", `/gateways/${a.id}/bridge-tokens`)).json() as { tokens: BridgeTokenRecord[] }
      ).tokens.map((t) => t.id);
    expect((await ids()).sort()).toEqual([kept, gone2].sort());
    expect((await api(live, "POST", `/gateways/${b.id}/bridge-tokens/hide-inactive`)).json()).toEqual({
      hidden: 0,
    });
    expect((await api(live, "POST", `/gateways/${a.id}/bridge-tokens/hide-inactive`)).json()).toEqual({
      hidden: 1,
    });
    expect(await ids()).toEqual([kept]);
  });

  // FakeAdapter 는 upsertGateway 에 setup 이벤트를 내지 않는다 — 알림은 라우트가 낸 것뿐이다
  it("추가하면 setup.status 를 한 번 알리고, 그 상태에 새 Gateway 가 있다", async () => {
    const live = await bootFake();
    const statuses: SetupStatus[] = [];
    live.app.bus.on("setup.status", ({ status }) => statuses.push(status));
    const res = await api(live, "POST", "/gateways", {
      name: "사무실",
      url: "ws://gw:1",
      token: SHARED_TOKEN,
    });
    const { id } = GatewaySummary.parse(res.json());
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.gateways.map((g) => g.id)).toEqual([id]);
    expect(JSON.stringify(statuses)).not.toContain(SHARED_TOKEN);
  });

  it("이름만 바꾸면 이름만 바뀐 설정으로 넣고(어댑터는 다시 붙지 않는다 — 태스크 2), 빈 토큰은 「바꾸지 않음」, 바뀐 것이 없으면 넣지 않는다", async () => {
    const live = await bootFake();
    const { id } = GatewaySummary.parse(
      (
        await api(live, "POST", "/gateways", { name: "사무실", url: "ws://gw:1", token: SHARED_TOKEN })
      ).json(),
    );
    live.adapter.calls.upsertGateway.length = 0;
    const tokenRow = async () =>
      (await one(live.app.db.select({ t: gateways.token }).from(gateways).where(eq(gateways.id, id))))?.t;

    const renamed = await api(live, "PATCH", `/gateways/${id}`, { name: "본사", token: "" });
    expect(renamed.statusCode).toBe(200);
    expect(GatewaySummary.parse(renamed.json())).toMatchObject({ id, name: "본사", url: "ws://gw:1" });
    expect(renamed.body).not.toContain(SHARED_TOKEN);
    expect(live.adapter.calls.upsertGateway).toEqual([
      { id, name: "본사", url: "ws://gw:1", token: SHARED_TOKEN, enabled: true },
    ]);
    expect(await tokenRow()).toBe(SHARED_TOKEN);

    // 공백만 든 토큰도 「바꾸지 않음」
    await api(live, "PATCH", `/gateways/${id}`, { token: "   " });
    expect(await tokenRow()).toBe(SHARED_TOKEN);

    // 같은 값·빈 토큰뿐이면 아무것도 넣지 않는다
    await api(live, "PATCH", `/gateways/${id}`, { name: "본사", token: "" });
    await api(live, "PATCH", `/gateways/${id}`, {});
    expect(live.adapter.calls.upsertGateway).toHaveLength(1);

    await api(live, "PATCH", `/gateways/${id}`, { url: "wss://gw:2", token: "rotated" });
    await api(live, "PATCH", `/gateways/${id}`, { enabled: false });
    expect(live.adapter.calls.upsertGateway.slice(1)).toEqual([
      { id, name: "본사", url: "wss://gw:2", token: "rotated", enabled: true },
      { id, name: "본사", url: "wss://gw:2", token: "rotated", enabled: false },
    ]);
    expect(await tokenRow()).toBe("rotated");
  });

  it("이름이 바뀌면 agents.changed 를 한 번 보낸다 — 주소·켜기만 바뀌거나 같은 이름이면 보내지 않는다", async () => {
    const live = await bootFake();
    const { id } = GatewaySummary.parse(
      (await api(live, "POST", "/gateways", { name: "사무실", url: "ws://gw:1", token: "t" })).json(),
    );
    let agentsChanged = 0;
    live.app.bus.on("agents.changed", () => void agentsChanged++);
    await api(live, "PATCH", `/gateways/${id}`, { name: "본사" });
    expect(agentsChanged).toBe(1);
    await api(live, "PATCH", `/gateways/${id}`, { name: "본사" });
    await api(live, "PATCH", `/gateways/${id}`, { url: "ws://gw:2", enabled: false });
    expect(agentsChanged).toBe(1);
  });

  it("삭제는 어댑터의 removeGateway 를 부른다", async () => {
    const live = await bootFake();
    const { id } = GatewaySummary.parse(
      (await api(live, "POST", "/gateways", { name: "사무실", url: "ws://gw:1", token: "t" })).json(),
    );
    expect((await api(live, "DELETE", `/gateways/${id}`)).json()).toEqual({
      unboundAgents: 0,
      deletedTokens: 0,
    });
    expect(live.adapter.calls.removeGateway).toEqual([id]);
  });

  it("부팅 때 DB 의 Gateway 를 더한 차례로 모두 넣는다 — 꺼진 것은 enabled: false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dodok-gateways-boot-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const DODOK_DB_PATH = join(dir, "db.sqlite");
    const first = await bootFake({ DODOK_DB_PATH });
    const t = (n: number) => new Date(Date.UTC(2026, 9, 4, 0, 0, n));
    const bootOwner = { userId: first.app.ownerUserId, role: "owner" } as const;
    const rows = [
      await createGateway(
        first.app.db,
        first.app.workspaceId,
        { name: "사무실", url: "ws://a:1", token: "ta" },
        bootOwner,
        t(1),
      ),
      await createGateway(
        first.app.db,
        first.app.workspaceId,
        { name: "집", url: "ws://b:1", token: "tb" },
        bootOwner,
        t(2),
      ),
      await createGateway(
        first.app.db,
        first.app.workspaceId,
        { name: "꺼둠", url: "ws://c:1", token: "tc" },
        bootOwner,
        t(3),
      ),
    ];
    await first.app.db
      .update(gateways)
      .set({ enabled: false })
      .where(eq(gateways.id, rows[2]?.id ?? ""));
    await first.app.close();

    const second = await bootFake({ DODOK_DB_PATH });
    expect(second.adapter.calls.upsertGateway).toEqual([
      { id: rows[0]?.id, name: "사무실", url: "ws://a:1", token: "ta", enabled: true },
      { id: rows[1]?.id, name: "집", url: "ws://b:1", token: "tb", enabled: true },
      { id: rows[2]?.id, name: "꺼둠", url: "ws://c:1", token: "tc", enabled: false },
    ]);
    const status = await setupStatus({ ...second, dir, lines: [] });
    expect(status.gateways.map((g) => [g.name, g.enabled, g.gateway.state])).toEqual([
      ["사무실", true, "connected"],
      ["집", true, "connected"],
      ["꺼둠", false, "disabled"],
    ]);
  });
});

describe("Gateway 주인·승인 — 서비스(연결의 주인 스펙 5.1·5.4)", () => {
  const T = new Date(Date.UTC(2026, 10, 2, 0, 0, 0));
  async function fresh() {
    const db = await newTestDb();
    const { workspaceId, userId } = await seedWorkspace(db);
    return { db, workspaceId, userId };
  }
  const body = { name: "사무실", url: "ws://gw:1", token: "t" };

  it("member 가 만든 Gateway 는 그 사람이 주인이고 미승인 — 어댑터에는 꺼진 채로 간다", async () => {
    const { db, workspaceId, userId } = await fresh();
    const row = await createGateway(db, workspaceId, body, { userId, role: "member" }, T);
    expect(row).toMatchObject({ ownerUserId: userId, approvedAt: null, approvedBy: null, enabled: true });
    expect(gatewayConfig(row).enabled).toBe(false);
    expect(toGatewaySummary(row)).toMatchObject({ ownerUserId: userId, approved: false, enabled: true });
  });

  it("admin 이상이 만든 Gateway 는 만들 때 승인된다", async () => {
    const { db, workspaceId, userId } = await fresh();
    const row = await createGateway(db, workspaceId, body, { userId, role: "admin" }, T);
    expect(row).toMatchObject({ ownerUserId: userId, approvedAt: T, approvedBy: userId });
    expect(gatewayConfig(row).enabled).toBe(true);
    expect(toGatewaySummary(row).approved).toBe(true);
  });

  it("member 가 승인된 Gateway 의 주소를 바꾸면 승인이 풀린다 — 같은 수정에 enabled:true 를 실어도 어댑터에는 꺼진 채로", async () => {
    const { db, workspaceId, userId } = await fresh();
    const created = await createGateway(db, workspaceId, body, { userId, role: "member" }, T);
    const { row: approved } = await approveGateway(
      db,
      workspaceId,
      created.id,
      created.url,
      { userId, role: "admin" },
      T,
    );
    expect(gatewayConfig(approved).enabled).toBe(true);
    const { row } = await updateGateway(
      db,
      workspaceId,
      created.id,
      { url: "ws://elsewhere:1", enabled: true },
      { userId, role: "member" },
      T,
    );
    expect(row).toMatchObject({ approvedAt: null, approvedBy: null, enabled: true });
    expect(gatewayConfig(row).enabled).toBe(false);
  });

  it("member 가 이름·토큰만 바꾸면 승인이 남는다", async () => {
    const { db, workspaceId, userId } = await fresh();
    const created = await createGateway(db, workspaceId, body, { userId, role: "member" }, T);
    await approveGateway(db, workspaceId, created.id, created.url, { userId, role: "owner" }, T);
    const { row } = await updateGateway(
      db,
      workspaceId,
      created.id,
      { name: "본사", token: "rotated" },
      { userId, role: "member" },
      T,
    );
    expect(row.approvedAt).toEqual(T);
    expect(gatewayConfig(row).enabled).toBe(true);
  });

  it("admin 이상이 주소를 바꾸면 승인이 남는다", async () => {
    const { db, workspaceId, userId } = await fresh();
    const created = await createGateway(db, workspaceId, body, { userId, role: "admin" }, T);
    const { row } = await updateGateway(
      db,
      workspaceId,
      created.id,
      { url: "ws://elsewhere:1" },
      { userId, role: "admin" },
      T,
    );
    expect(row.approvedAt).toEqual(T);
  });

  it("승인하면 어댑터 설정이 켜진다 — 꺼 둔 Gateway 는 승인해도 꺼진 채", async () => {
    const { db, workspaceId, userId } = await fresh();
    const created = await createGateway(db, workspaceId, body, { userId, role: "member" }, T);
    const { row: approved, approved: changed } = await approveGateway(
      db,
      workspaceId,
      created.id,
      created.url,
      { userId, role: "admin" },
      T,
    );
    expect(changed).toBe(true);
    expect(approved).toMatchObject({ approvedAt: T, approvedBy: userId });
    expect(gatewayConfig(approved).enabled).toBe(true);
    const off = await updateGateway(
      db,
      workspaceId,
      created.id,
      { enabled: false },
      { userId, role: "admin" },
      T,
    );
    expect(gatewayConfig(off.row).enabled).toBe(false);
  });

  it("승인은 본 주소를 묶는다 — 지금 주소와 다르면 CONFLICT, 행은 승인되지 않은 채(같은 주소면 승인, 이미 승인됐으면 그대로)", async () => {
    const { db, workspaceId, userId } = await fresh();
    const created = await createGateway(db, workspaceId, body, { userId, role: "member" }, T);
    await updateGateway(
      db,
      workspaceId,
      created.id,
      { url: "ws://169.254.169.254:80" },
      { userId, role: "member" },
      T,
    );
    await expect(async () =>
      approveGateway(db, workspaceId, created.id, created.url, { userId, role: "admin" }, T),
    ).rejects.toThrow(
      expect.objectContaining({ status: 409, body: expect.objectContaining({ code: "CONFLICT" }) }),
    );
    expect(await getGatewayRow(db, workspaceId, created.id)).toMatchObject({
      approvedAt: null,
      approvedBy: null,
    });

    const first = await approveGateway(
      db,
      workspaceId,
      created.id,
      "ws://169.254.169.254:80",
      { userId, role: "admin" },
      T,
    );
    expect(first.approved).toBe(true);
    expect(first.row.approvedAt).toEqual(T);
    const again = await approveGateway(
      db,
      workspaceId,
      created.id,
      "ws://169.254.169.254:80",
      { userId, role: "admin" },
      T,
    );
    expect(again.approved).toBe(false);
  });
});

describe("플러그인 원격 업데이트 /gateways/:id/update(원격 업데이트 스펙 U4·U5·U6·U9)", () => {
  const BUNDLE = Buffer.from("export const dodok = 2;\n");
  /** package/dist/index.js 하나만 든 tgz — setup.routes.test 와 같은 꼴 */
  const tinyPluginTgz = (bundle: Buffer) => {
    const header = Buffer.alloc(512);
    header.write("package/dist/index.js", 0);
    header.write(`${bundle.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("0", 156);
    header.write("ustar\0", 257);
    const body = Buffer.alloc(Math.ceil(bundle.length / 512) * 512);
    bundle.copy(body);
    return gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]));
  };
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const tgz = tinyPluginTgz(BUNDLE);
  const OLD_BUNDLE = "1".repeat(64);
  let clockOffset = 0;

  async function setup(
    release: PluginNpmRelease | null = null,
    latestPlugin = createLatestPluginRelease({ fixed: release }),
  ) {
    const dir = mkdtempSync(join(tmpdir(), "dodok-plugin-update-"));
    writeFileSync(join(dir, "dodok-openclaw-plugin-0.0.0.tgz"), tgz);
    const adapter = new FakeAdapter();
    const app = await bootTestApp(
      {},
      {
        adapters: [adapter],
        pluginDirs: [dir],
        remoteUpdateClock: () => Date.now() + clockOffset,
        latestPlugin,
      },
    );
    const owner = (await login(app)).headers;
    const plugin = (over: Record<string, unknown> = {}, install?: GatewayInstall) =>
      adapter.setSetupDetail(
        {
          provider: "openclaw",
          gateway: { state: "connected", host: "gw:443", version: null, pairing: null },
          bridge: {
            state: "connected",
            plugin: {
              version: "0.0.0",
              sdkVersion: "2026.9.4",
              gatewayVersion: null,
              bundleSha256: OLD_BUNDLE,
              tokenId: null,
              connectedAt: new Date(Date.now() - 60_000).toISOString(),
              remoteUpdate: "on",
              lastUpdate: null,
              ...over,
            },
            ...(install ? { install } : {}),
          },
        },
        FAKE_GATEWAY_ID,
      );
    plugin();
    const update = () =>
      app.fastify.inject({
        method: "POST",
        url: `/api/v1/gateways/${FAKE_GATEWAY_ID}/update`,
        headers: owner,
      });
    const status = async () => {
      const res = await app.fastify.inject({ method: "GET", url: "/api/v1/setup/status", headers: owner });
      return SetupStatus.parse(res.json()).gateways.find((g) => g.id === FAKE_GATEWAY_ID)!;
    };
    const updates = async () => {
      const res = await app.fastify.inject({
        method: "GET",
        url: "/api/v1/orgs/default/updates",
        headers: owner,
      });
      return UpdatesResponse.parse(res.json()).items;
    };
    return {
      app,
      adapter,
      owner,
      updates,
      plugin,
      update,
      status,
      close: async () => {
        await app.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }
  afterEach(() => {
    clockOffset = 0;
  });

  it("받아들여지면 202 — 품은 파일의 sha256 을 보내고, 같은 빌드로 다시 붙으면 진행이 사라진다", async () => {
    const t = await setup();
    try {
      expect(await t.status()).toMatchObject({
        pluginMatches: false,
        update: null,
        bridge: { plugin: { remoteUpdate: "on" } },
      });
      const res = await t.update();
      expect(res.statusCode, res.body).toBe(202);
      expect(t.adapter.calls.updatePlugin).toEqual([{ gatewayId: FAKE_GATEWAY_ID, sha256: sha(tgz) }]);
      expect(await t.status()).toMatchObject({ update: { state: "updating", targetVersion: null } });
      // 연타 — Review Focus 4
      expect((await t.update()).statusCode).toBe(409);
      expect(t.adapter.calls.updatePlugin).toHaveLength(1);
      t.plugin({ bundleSha256: sha(BUNDLE), connectedAt: new Date(Date.now() + 1000).toISOString() });
      expect(await t.status()).toMatchObject({ pluginMatches: true, update: null });
    } finally {
      await t.close();
    }
  });

  it("다시 붙은 플러그인의 lastUpdate 가 실패면 그 사유 — 요청 전부터 있던 결과는 이번 것이 아니다", async () => {
    const t = await setup();
    try {
      const before = { ok: false, message: "지난번 실패", at: "2026-11-01T00:00:00.000Z" };
      t.plugin({ lastUpdate: before });
      expect((await t.update()).statusCode).toBe(202);
      // 업데이트와 상관없이 다시 붙음(같은 옛 결과) — 그대로 updating
      t.plugin({ lastUpdate: before, connectedAt: new Date(Date.now() + 1000).toISOString() });
      expect(await t.status()).toMatchObject({ update: { state: "updating" } });
      t.plugin({
        lastUpdate: {
          ok: false,
          message: "플러그인 설치에 실패했습니다(openclaw plugins install)",
          at: "2026-11-23T00:00:00.000Z",
        },
        connectedAt: new Date(Date.now() + 2000).toISOString(),
      });
      expect(await t.status()).toMatchObject({
        update: { state: "failed", message: "플러그인 설치에 실패했습니다(openclaw plugins install)" },
      });
    } finally {
      await t.close();
    }
  });

  it("Gateway 가 내려가지 않은 채 실패하면 — 같은 연결의 새 lastUpdate 로 곧바로 실패", async () => {
    const t = await setup();
    try {
      const before = { ok: false, message: "지난번 실패", at: "2026-11-01T00:00:00.000Z" };
      t.plugin({ lastUpdate: before });
      expect((await t.update()).statusCode).toBe(202);
      expect(await t.status()).toMatchObject({ update: { state: "updating" } });
      const message = "Gateway를 중지하지 못했습니다(openclaw gateway stop)";
      t.plugin({ lastUpdate: { ok: false, message, at: "2026-11-23T00:00:00.000Z" } });
      expect(await t.status()).toMatchObject({ update: { state: "failed", message } });
      // 다시 누르면 앞 실패를 이번 것으로 읽지 않는다
      expect((await t.update()).statusCode).toBe(202);
      expect(await t.status()).toMatchObject({ update: { state: "updating" } });
    } finally {
      await t.close();
    }
  });

  it("실패의 기록은 그 연결을 관리하는 사람에게만 — 관리자와 소유자는 보고, 관리하지 않는 멤버에게는 어느 주소로도 가지 않는다", async () => {
    const t = await setup();
    try {
      expect((await t.update()).statusCode).toBe(202);
      const detail = "openclaw plugins install 의 기록";
      t.plugin({ lastUpdate: { ok: false, message: "설치 실패", detail, at: "2026-12-30T00:00:00.000Z" } });
      const seen = async (headers: Record<string, string>) => {
        const urls = ["/api/v1/orgs/default/setup/status", "/api/v1/orgs/default/updates"];
        const bodies = [];
        for (const url of urls)
          bodies.push((await t.app.fastify.inject({ method: "GET", url, headers })).body);
        return bodies.map((body) => body.includes(detail));
      };
      const as = async (role: "admin" | "member") => ({
        authorization: `Bearer ${(await userWithRole(t.app, `log-${role}`, role)).token}`,
      });
      expect(await seen(t.owner)).toEqual([true, true]);
      expect(await seen(await as("admin"))).toEqual([true, true]);
      expect(await seen(await as("member"))).toEqual([false, false]);
      expect(await t.status()).toMatchObject({ update: { state: "failed", detail } });
    } finally {
      await t.close();
    }
  });

  it("상한 안에 다시 붙지 않으면 timeout", async () => {
    const t = await setup();
    try {
      expect((await t.update()).statusCode).toBe(202);
      clockOffset = PLUGIN_UPDATE_DEADLINE_MS + 1000;
      expect(await t.status()).toMatchObject({ update: { state: "timeout" } });
    } finally {
      await t.close();
    }
  });

  it("플러그인이 거절하면 409 와 사유, 끈 Gateway·옛 플러그인·같은 빌드는 보내지 않고 409", async () => {
    const t = await setup();
    try {
      t.adapter.updatePluginScript = async () => ({
        ok: true,
        data: { ok: false, reason: "busy", message: "이미 업데이트하는 중입니다" },
      });
      // 바쁘다는 것은 거절이 아니다 — 줄에 두고 나중에 다시 보낸다
      expect((await t.update()).json()).toEqual({ update: null });
      await t.app.fastify.inject({
        method: "DELETE",
        url: `/api/v1/orgs/default/updates/gateway/${FAKE_GATEWAY_ID}`,
        headers: t.owner,
      });
      t.adapter.updatePluginScript = async () => ({
        ok: true,
        data: { ok: false, reason: "failed", message: "openclaw 를 찾지 못했습니다" },
      });
      const failed = await t.update();
      expect(failed.statusCode).toBe(409);
      expect(failed.json()).toMatchObject({ details: { reason: "failed" } });
      expect(await t.status()).toMatchObject({ update: null });
      const sent = t.adapter.calls.updatePlugin.length;
      t.plugin({ remoteUpdate: "off" });
      expect((await t.update()).json()).toMatchObject({ code: "CONFLICT", details: { reason: "disabled" } });
      t.plugin({ remoteUpdate: "unsupported" });
      expect((await t.update()).json()).toMatchObject({ details: { reason: "unsupported" } });
      t.plugin({ bundleSha256: sha(BUNDLE) });
      expect((await t.update()).json()).toMatchObject({ message: "이미 서버와 같은 빌드입니다" });
      expect(t.adapter.calls.updatePlugin).toHaveLength(sent);
    } finally {
      await t.close();
    }
  });

  describe("npm 갈래(플러그인 npm 배포 D3·D5·D6)", () => {
    const RELEASE = {
      version: "0.2.0",
      integrity: "sha512-AAAA",
      tarball: "https://registry.npmjs.org/@dodok/openclaw-plugin/-/openclaw-plugin-0.2.0.tgz",
      minHostVersion: "2026.10.1",
      pluginApi: ">=2026.9.4",
    };
    const npm = { version: "0.1.0", gatewayVersion: "2026.11.10", npmUpdate: true };

    it("능력 npmUpdate 가 있으면 서버가 고른 판·무결성을 보내고, 그 판으로 다시 붙으면 진행이 사라진다", async () => {
      const t = await setup(RELEASE);
      try {
        t.plugin(npm);
        const res = await t.update();
        expect(res.statusCode, res.body).toBe(202);
        expect(t.adapter.calls.updatePlugin).toEqual([
          { gatewayId: FAKE_GATEWAY_ID, npm: { version: "0.2.0", integrity: "sha512-AAAA" } },
        ]);
        expect(await t.status()).toMatchObject({ update: { state: "updating", targetVersion: "0.2.0" } });
        // npm 판은 서버 번들과 sha 가 다르다 — 판으로 끝을 가른다
        t.plugin({ ...npm, version: "0.2.0", connectedAt: new Date(Date.now() + 1000).toISOString() });
        expect(await t.status()).toMatchObject({ update: null, pluginMatches: false });
      } finally {
        await t.close();
      }
    });

    it.each([
      [{ owner: "macos-app" as const, appHosted: true }, "app", /앱이 백그라운드 서비스 없이/],
      [{ owner: "container-image" as const }, "container", /컨테이너로 실행하는/],
    ])("%o 는 보내지 않는다 — 누르기 전에 까닭과 명령이 보인다", async (install, reason, message) => {
      const t = await setup(RELEASE);
      try {
        t.plugin({ ...npm, remoteUpdate: "unsupported" }, install);
        const res = await t.update();
        expect(res.statusCode).toBe(409);
        expect(res.body).toMatch(message);
        expect(t.adapter.calls.updatePlugin).toEqual([]);
        const list = await t.updates();
        expect(list).toMatchObject([{ state: "manual", reason, commands: (await t.status()).commands }]);
      } finally {
        await t.close();
      }
    });

    it("능력이 없는 옛 플러그인(0.0.0)에는 npm 판이 있어도 서버 tgz(sha256) 갈래만 (Review Focus 5)", async () => {
      const t = await setup(RELEASE);
      try {
        t.plugin({ gatewayVersion: "2026.11.10" });
        expect((await t.update()).statusCode).toBe(202);
        expect(t.adapter.calls.updatePlugin).toEqual([{ gatewayId: FAKE_GATEWAY_ID, sha256: sha(tgz) }]);
      } finally {
        await t.close();
      }
    });

    it("Gateway 판이 그 판의 minHostVersion 보다 낮으면 409 와 문구, 상태는 installable:false (Review Focus 4)", async () => {
      const t = await setup(RELEASE);
      try {
        t.plugin({ ...npm, gatewayVersion: "2026.9.30" });
        const res = await t.update();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({
          message: "이 Gateway 버전(2026.9.30)에는 설치할 수 없습니다. Gateway를 업데이트하세요.",
          details: { reason: "unsupported" },
        });
        expect(await t.status()).toMatchObject({
          pluginNpm: {
            installable: false,
            reason: "이 Gateway 버전(2026.9.30)에는 설치할 수 없습니다. Gateway를 업데이트하세요.",
          },
        });
        expect(t.adapter.calls.updatePlugin).toEqual([]);
      } finally {
        await t.close();
      }
    });

    it("레지스트리 실패면 409 도 상태와 같이 「npm 최신 판을 알 수 없습니다 — …」 (맞는 판 없음이 아니다)", async () => {
      const failing = createLatestPluginRelease({ fetch: async () => new Response("down", { status: 503 }) });
      const t = await setup(null, failing);
      try {
        t.plugin(npm);
        const unknown =
          "npm 최신 버전을 확인할 수 없습니다. 잠시 뒤 다시 시도하거나 서버와 같은 빌드로 설치하세요.";
        const res = await t.update();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ message: unknown, details: { reason: "unsupported" } });
        expect(await t.status()).toMatchObject({ pluginNpm: { installable: false, reason: unknown } });
        expect(t.adapter.calls.updatePlugin).toEqual([]);
      } finally {
        await t.close();
      }
    });

    it("Gateway 판을 세 수 꼴로 읽지 못하면 모르는 것과 같이 막지 않는다 — 설치 스크립트가 다시 대조한다", async () => {
      const t = await setup(RELEASE);
      try {
        t.plugin({ ...npm, gatewayVersion: "dev" });
        expect((await t.update()).statusCode).toBe(202);
        expect(t.adapter.calls.updatePlugin).toEqual([
          { gatewayId: FAKE_GATEWAY_ID, npm: { version: "0.2.0", integrity: "sha512-AAAA" } },
        ]);
      } finally {
        await t.close();
      }
    });

    it("맞는 npm 판이 없으면 409 「이 서버와 맞는 npm 판이 없습니다 — …」, 이미 그 판이면 409", async () => {
      const none = await setup(null);
      try {
        none.plugin(npm);
        expect((await none.update()).json()).toMatchObject({
          message: "이 서버와 호환되는 npm 버전이 없습니다. 서버와 같은 빌드로 설치하세요.",
        });
        expect(none.adapter.calls.updatePlugin).toEqual([]);
      } finally {
        await none.close();
      }
      const same = await setup(RELEASE);
      try {
        same.plugin({ ...npm, version: "0.2.0" });
        expect((await same.update()).json()).toMatchObject({ details: { reason: "invalid_version" } });
        expect(same.adapter.calls.updatePlugin).toEqual([]);
      } finally {
        await same.close();
      }
    });
  });

  it("GET /gateways/:id/update — 그 Gateway 의 끝나지 않은 런 수(확인 대화상자)", async () => {
    const t = await setup();
    try {
      const preview = () =>
        t.app.fastify.inject({
          method: "GET",
          url: `/api/v1/gateways/${FAKE_GATEWAY_ID}/update`,
          headers: t.owner,
        });
      expect((await preview()).json()).toEqual({ activeRuns: 0 });
      const seeded = await seedChannelWithAgent(t.app.db, { agentHandle: "upd", sameOrg: true });
      const runOf = async () =>
        insertRun(inOrg(t.app.db, seeded.workspaceId), {
          channelId: seeded.channelId,
          conversationId: seeded.conversationId,
          agentId: seeded.agentId,
          triggerKind: "mention",
          rootMessageId: uuid(),
          relayDepth: 0,
          sessionKey: `agent:upd:dodok:channel:${seeded.conversationId}`,
          connectionId: FAKE_GATEWAY_ID,
          createdAt: new Date(),
        });
      await runOf();
      const done = await runOf();
      await updateRun(t.app.db, done.id, { status: "done", endedAt: new Date() });
      expect((await preview()).json()).toEqual({ activeRuns: 1 });
    } finally {
      await t.close();
    }
  });
});
