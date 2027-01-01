import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import type { RunState } from "@dodok/shared";
import { eq } from "drizzle-orm";
import pino from "pino";
import { v7 as uuid } from "uuid";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAdapterRegistry, scopeRegistry } from "../src/adapters/registry";
import type { Db } from "../src/db/client";
import { messages, opsEvents, runs } from "../src/db/schema";
import { buildOpsStatus, type OpsStatusContext } from "../src/modules/ops/status";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { sendUserMessage } from "../src/modules/messages/service";
import { createWorkHub } from "../src/modules/work/hub";
import { insertRun, listOpenRuns, updateRun } from "../src/modules/runs/store";
import { createOrgs } from "../src/orgs";
import { ServerBus } from "../src/realtime/bus";
import { createServices, type Services } from "../src/wiring";
import { newTestDb, inOrg } from "./helpers/db";
import { insertGateway } from "./helpers/gateways";
import { seedChannelWithAgent } from "./helpers/seed";

/** 한 DB 에 조직 둘 — 서비스 묶음은 자기 조직의 것만 세고, 닫고, 알린다 */
describe("한 서버의 두 조직", () => {
  const logger = pino({ level: "silent" });
  let db: Db;
  type Side = Awaited<ReturnType<typeof side>>;
  let a: Side;
  let b: Side;

  async function side(name: string) {
    const ids = await seedChannelWithAgent(db, { agentHandle: name, channelName: name });
    const own = inOrg(db, ids.workspaceId);
    const bus = new ServerBus();
    const states: RunState[] = [];
    bus.on("run.state", ({ run }) => void states.push(run));
    const adapter = new FakeAdapter();
    adapter.upsertGateway(
      await insertGateway(inOrg(db, ids.workspaceId), ids.workspaceId, { id: uuid(), name }),
    );
    const services: Services = await createServices({
      db: own,
      bus,
      logger,
      registry: createAdapterRegistry([adapter]),
      workspaceId: ids.workspaceId,
    });
    const run = async () =>
      insertRun(own, {
        channelId: ids.channelId,
        conversationId: ids.conversationId,
        agentId: ids.agentId,
        triggerKind: "mention",
        rootMessageId: uuid(),
        relayDepth: 0,
        sessionKey: `k:${name}`,
        createdAt: new Date(),
      });
    const post = async (bodyMd: string) =>
      (
        await sendUserMessage(own, bus, {
          conversationId: ids.conversationId,
          authorId: ids.userId,
          clientMsgId: uuid(),
          bodyMd,
        })
      ).message;
    const ask = async () => services.router.routeMessage(await post(`<@a:${ids.agentId}> 부탁`));
    return { ...ids, db: own, bus, states, services, adapter, run, ask };
  }

  beforeEach(async () => {
    db = await newTestDb();
    a = await side("alpha");
    b = await side("beta");
  });
  afterEach(async () => {
    for (const s of [a, b]) {
      s.services.delegations.stop();
      s.services.background.close();
      await s.services.orchestrator.stop();
    }
  });

  const runsOf = async (s: Side) => s.db.select().from(runs).where(eq(runs.channelId, s.channelId));

  it("채널에서 도는 일은 자기 조직의 것만 알리고 스냅숏에 싣는다", async () => {
    const seen: string[] = [];
    const hubOf = (s: Side, name: string) => {
      s.bus.on("channel.work", ({ channelId }) => void seen.push(`${name}:${channelId}`));
      return createWorkHub({ db: s.db, bus: s.bus, onError: (err) => expect.fail(String(err)) });
    };
    const hubs = [hubOf(a, "a"), hubOf(b, "b")] as const;
    const theirs = await b.run();
    await b.services.orchestrator.signal(theirs.id, { kind: "gateway_started" });
    expect(seen).toEqual([`b:${b.channelId}`]);
    expect(await a.db.section(async () => hubs[0].snapshotFor(a.userId))).toEqual([]);
    expect(await a.db.section(async () => hubs[0].snapshotFor(b.userId))).toEqual([]);
    expect((await b.db.section(async () => hubs[1].snapshotFor(b.userId))).map((w) => w.channelId)).toEqual([
      b.channelId,
    ]);
    for (const hub of hubs) hub.close();
  });

  it("하루 한도는 자기 조직의 런만 센다", async () => {
    await patchOpsSettings(a.db, a.workspaceId, { dailyRunLimit: 3 });
    await patchOpsSettings(b.db, b.workspaceId, { dailyRunLimit: 3 });
    for (let i = 0; i < 3; i++) await updateRun(b.db, (await b.run()).id, { status: "done" });
    await a.ask();
    await b.ask();
    await a.db.idle();
    await b.db.idle();
    expect(await runsOf(a)).toHaveLength(1);
    expect(await runsOf(b)).toHaveLength(3);
    const hits = async (s: Side) => s.db.select().from(opsEvents).where(eq(opsEvents.kind, "run_limit"));
    expect([await hits(a), await hits(b)].map((h) => h.length)).toEqual([0, 1]);
  });

  it("운영 상태의 오늘 런도 자기 조직만", async () => {
    await b.run();
    await b.run();
    const status = (s: Side) =>
      buildOpsStatus({
        db: s.db,
        workspaceId: s.workspaceId,
        adapter: s.adapter,
        ops: s.services.ops,
        disk: () => ({ level: "unknown" }),
        oldData: () => undefined,
        serverVersion: "test",
        startedAt: new Date(),
        previousClean: () => null,
      } satisfies OpsStatusContext);
    expect((await status(a)).runsToday).toBe(0);
    expect((await status(b)).runsToday).toBe(2);
  });

  it("부팅 정리는 남의 열린 런을 닫지 않고, 그 이벤트가 남의 버스로 가지 않는다", async () => {
    const mine = await a.run();
    const theirs = await b.run();
    expect(await a.services.orchestrator.recoverOnBoot()).toBe(1);
    expect((await listOpenRuns(a.db, { workspaceId: a.workspaceId })).map((r) => r.id)).toEqual([]);
    expect((await listOpenRuns(b.db, { workspaceId: b.workspaceId })).map((r) => r.id)).toEqual([theirs.id]);
    expect(a.states.map((s) => s.id)).toEqual([mine.id]);
    expect(b.states).toEqual([]);
  });

  it("함께 쓰는 어댑터의 이벤트는 그 연결을 가진 조직만 받는다 — 연결 없는 것은 모두 받는다", () => {
    const adapter = new FakeAdapter();
    const shared = createAdapterRegistry([adapter]);
    const seen: string[] = [];
    scopeRegistry(shared, (id) => id === "conn-a").onEvent((e) => seen.push(`a:${e.kind}`));
    scopeRegistry(shared, (id) => id === "conn-b").onEvent((e) => seen.push(`b:${e.kind}`));
    const runId = uuid();
    adapter.emit({ kind: "run_signal", runId, connectionId: "conn-a", signal: { kind: "gateway_started" } });
    adapter.emit({ kind: "setup" });
    expect(seen).toEqual(["a:run_signal", "a:setup", "b:setup"]);
  });

  it("없는 조직의 묶음을 찾으면 던진다 — 기본 조직의 것을 대신 주지 않는다", () => {
    const orgs = createOrgs(a.workspaceId);
    expect(() => orgs.get(b.workspaceId)).toThrow(/no such org/);
    expect(() => orgs.default).toThrow(/no such org/);
  });

  it("한 조직에 온 글은 다른 조직에 글도 런도 만들지 않는다", async () => {
    await a.ask();
    await a.db.idle();
    await b.db.idle();
    expect(await runsOf(b)).toEqual([]);
    expect(await db.select().from(messages).where(eq(messages.channelId, b.channelId))).toEqual([]);
    expect(b.states).toEqual([]);
  });
});
