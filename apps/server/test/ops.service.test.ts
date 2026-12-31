import { OPS_DEFAULT_DAILY_RUN_LIMIT, OPS_DEFAULT_TIME_ZONE, OpsEvent } from "@dodok/shared";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { type Db, one } from "../src/db/client";
import { opsEvents, workspaces } from "../src/db/schema";
import { ipPrefix } from "../src/modules/ops/ip";
import { createOpsService, OPS_EMIT_COALESCE_MS, type OpsService } from "../src/modules/ops/service";
import { recordEvent, unackedCounts } from "../src/modules/ops/store";
import { getOpsSettings, patchOpsSettings } from "../src/modules/ops/settings";
import { type BusEvents, ServerBus } from "../src/realtime/bus";
import { newTestDb, watchQueries, breakDb, MANY_ROUND_TRIPS_MS } from "./helpers/db";
import { seedWorkspace } from "./helpers/seed";

const T0 = new Date("2026-09-25T00:00:00.000Z");
const MIN = 60_000;

function captureLogger() {
  const lines: Array<Record<string, unknown>> = [];
  const logger = pino({ level: "debug" }, { write: (line: string) => void lines.push(JSON.parse(line)) });
  return { logger, lines };
}

let db: Db;
let ws: string;
let clock: Date;
let emitted: Array<BusEvents["ops.event"]>;
let lines: Array<Record<string, unknown>>;
let ops: OpsService;

beforeEach(async () => {
  db = await newTestDb();
  ws = (await seedWorkspace(db)).workspaceId;
  clock = T0;
  const bus = new ServerBus();
  emitted = [];
  bus.on("ops.event", (p) => void emitted.push(p));
  const captured = captureLogger();
  lines = captured.lines;
  ops = await createOpsService({ db, bus, logger: captured.logger, workspaceId: ws, now: () => clock });
});

const opsLines = () => lines.filter((l) => l.msg === "ops event");

describe("OpsService.record", () => {
  it("줄을 돌려주고 ops.event {event, unacked} 를 보내며, severity 를 로그 레벨로 event: ops.<kind> 줄을 남긴다", async () => {
    const event = await ops.record({
      kind: "run_failed",
      key: "agent:a",
      severity: "warn",
      detail: { code: "E1" },
    });
    expect(event).toMatchObject({ kind: "run_failed", key: "agent:a", count: 1, detail: { code: "E1" } });
    expect(emitted).toEqual([{ event, unacked: { warn: 1, error: 0 } }]);
    expect(opsLines()).toEqual([
      expect.objectContaining({ level: 40, event: "ops.run_failed", key: "agent:a", count: 1, code: "E1" }),
    ]);

    await ops.record({
      kind: "crash_rejection",
      key: "process",
      severity: "error",
      detail: { name: "TypeError" },
    });
    await ops.record({ kind: "ratelimit", key: "wire:message.send", severity: "info" });
    expect(opsLines().map((l) => l.level)).toEqual([40, 50, 30]);
    expect(emitted.at(-1)?.unacked).toEqual({ warn: 1, error: 1 });
  });

  it("detail 의 키가 로그 고정 필드(event·key·count)를 덮지 못한다", async () => {
    await ops.record({
      kind: "ratelimit",
      key: "k",
      severity: "info",
      detail: { event: "x", key: "y", count: 9 },
    });
    expect(opsLines()[0]).toMatchObject({ event: "ops.ratelimit", key: "k", count: 1 });
  });

  it("DB 오류(닫힌 DB)면 던지지 않고 null + logger.error", async () => {
    breakDb(db);
    expect(await ops.record({ kind: "run_failed", key: "agent:a", severity: "warn" })).toBeNull();
    expect(emitted).toHaveLength(0);
    expect(lines).toContainEqual(
      expect.objectContaining({ level: 50, msg: "ops record failed", kind: "run_failed", key: "agent:a" }),
    );
  });

  it("버스 처리기가 던져도 기록한 줄을 돌려준다(원래 동작을 막지 않는다)", async () => {
    const bus = new ServerBus();
    bus.on("ops.event", () => {
      throw new Error("fanout boom");
    });
    const captured = captureLogger();
    const svc = await createOpsService({
      db,
      bus,
      logger: captured.logger,
      workspaceId: ws,
      now: () => clock,
    });
    expect(await svc.record({ kind: "run_failed", key: "agent:a", severity: "warn" })).not.toBeNull();
    expect(captured.lines).toContainEqual(
      expect.objectContaining({ level: 50, msg: "ops event emit failed" }),
    );
  });
});

describe("OpsService.record — 저장 전 모양 검사(shared OpsEvent.key·detail)", () => {
  const SECRET = "tok_SECRET";
  const rejected = () => lines.filter((l) => l.msg === "ops record rejected");

  it.each([
    ["201자 key", { key: `/x?token=${SECRET}${"t".repeat(200)}` }],
    ["객체 값 detail", { detail: { nested: { token: SECRET } } as unknown as OpsEvent["detail"] }],
    ["배열 값 detail", { detail: { list: [SECRET] } as unknown as OpsEvent["detail"] }],
    ["201자 문자열 detail", { detail: { token: SECRET + "t".repeat(200) } }],
  ])("%s → 저장하지 않고 null·logger.error, 로그에 값이 남지 않는다", async (_name, patch) => {
    const got = await ops.record({
      kind: "ratelimit",
      key: "rest:/api/v1/messages",
      severity: "warn",
      ...patch,
    });
    expect(got).toBeNull();
    expect(await db.select().from(opsEvents)).toHaveLength(0);
    expect(emitted).toHaveLength(0);
    expect(rejected()).toEqual([expect.objectContaining({ level: 50, kind: "ratelimit" })]);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it("경계 — 200자 key·200자 문자열·숫자·불리언·null 은 그대로 저장되고 스키마를 통과한다", async () => {
    const got = await ops.record({
      kind: "ratelimit",
      key: "k".repeat(200),
      severity: "info",
      detail: { s: "v".repeat(200), n: 1, b: true, z: null },
    });
    expect(got).not.toBeNull();
    expect(OpsEvent.parse(got)).toEqual(got);
  });

  it("묶일 줄이 있어도 모양이 틀리면 그 줄을 건드리지 않는다(count 그대로)", async () => {
    await ops.record({ kind: "ratelimit", key: "k", severity: "info" });
    expect(
      await ops.record({ kind: "ratelimit", key: "k", severity: "info", detail: { x: "v".repeat(201) } }),
    ).toBeNull();
    expect(await db.select().from(opsEvents)).toEqual([expect.objectContaining({ count: 1, detail: {} })]);
  });

  it("resolve — 병합한 detail 이 모양을 어기면 닫지 않고 null·logger.error", async () => {
    await db.insert(opsEvents).values({
      id: "0199a000-0000-7000-8000-000000000001",
      workspaceId: ws,
      kind: "gateway_down",
      severity: "warn",
      key: "gateway",
      detail: { nested: { a: 1 } } as unknown as OpsEvent["detail"],
      firstAt: T0,
      lastAt: T0,
    });
    expect(await ops.resolve("gateway_down", "gateway", new Date(T0.getTime() + MIN))).toBeNull();
    expect((await one(db.select().from(opsEvents)))?.resolvedAt).toBeNull();
    expect(emitted).toHaveLength(0);
    expect(lines).toContainEqual(expect.objectContaining({ level: 50, msg: "ops resolve failed" }));
  });
});

describe("OpsService — 폭주 병합(같은 줄의 ops.event·로그는 창마다 한 번, unacked 는 캐시)", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => void vi.useRealTimers());

  /** unacked 집계 쿼리(count(*)) 횟수 */
  const countQueries = () => {
    const seen = watchQueries();
    onTestFinished(seen.restore);
    return () => seen.texts.filter((q) => /count\(\*\)/i.test(q)).length;
  };

  it(
    `1000번 record — DB 는 매번 count 가 오르고, emit·로그는 첫 번 즉시 1 + ${OPS_EMIT_COALESCE_MS}ms 뒤 마지막 상태 1, unacked 집계 0회`,
    async () => {
      await ops.record({ kind: "ratelimit", key: "k", severity: "warn" }); // 새 줄 — 여기서만 센다
      const unackedQueries = countQueries();
      for (let i = 0; i < 999; i++) await ops.record({ kind: "ratelimit", key: "k", severity: "warn" });
      expect((await one(db.select().from(opsEvents)))?.count).toBe(1000);
      expect(unackedQueries()).toBe(0);
      expect(emitted).toHaveLength(1);
      expect(opsLines()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]).toEqual({
        event: expect.objectContaining({ count: 1000 }),
        unacked: { warn: 1, error: 0 },
      });
      expect(opsLines().at(-1)).toMatchObject({ count: 1000, coalesced: 999 });
      expect(unackedQueries()).toBe(0);

      await vi.advanceTimersByTimeAsync(10 * OPS_EMIT_COALESCE_MS); // 조용해지면 더 보내지 않는다
      expect(emitted).toHaveLength(2);
      expect(opsLines()).toHaveLength(2);

      await ops.record({ kind: "ratelimit", key: "k", severity: "warn" }); // 창 밖 묶임 — 즉시 보내되 다시 세지 않는다
      expect(emitted.at(-1)).toEqual({
        event: expect.objectContaining({ count: 1001 }),
        unacked: { warn: 1, error: 0 },
      });
      expect(unackedQueries()).toBe(0);
    },
    MANY_ROUND_TRIPS_MS,
  );

  it("창이 계속 이어져도 같은 줄은 창마다 한 번만 — 조용한 창 뒤의 record 는 다시 즉시", async () => {
    const rec = async () => ops.record({ kind: "ratelimit", key: "k", severity: "info" });
    await rec(); // 즉시
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS / 2);
    await rec(); // 보류
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS / 2); // 창 끝 → 보류분(count 2)
    expect(emitted.map((p) => p.event.count)).toEqual([1, 2]);
    await rec(); // 방금 보냈으니 다시 보류
    expect(emitted).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS);
    expect(emitted.map((p) => p.event.count)).toEqual([1, 2, 3]);
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS); // 보류 없는 창 → 창을 닫는다
    await rec();
    expect(emitted.map((p) => p.event.count)).toEqual([1, 2, 3, 4]); // 즉시
  });

  it("다른 줄은 서로의 창에 묶이지 않는다", async () => {
    await ops.record({ kind: "ratelimit", key: "a", severity: "info" });
    await ops.record({ kind: "ratelimit", key: "b", severity: "info" });
    expect(emitted.map((p) => p.event.key)).toEqual(["a", "b"]);
  });

  it("severity 가 오르면 창 안이어도 즉시 보내고 unacked 를 다시 센다", async () => {
    await ops.record({ kind: "disk_low", key: "data", severity: "warn" });
    await ops.record({ kind: "disk_low", key: "data", severity: "error" });
    expect(emitted.at(-1)).toMatchObject({
      event: { severity: "error", count: 2 },
      unacked: { warn: 0, error: 1 },
    });
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS);
    expect(emitted).toHaveLength(2);
  });

  it("resolve 는 즉시 보내고, 그 줄의 보류분(옛 상태)을 버린다", async () => {
    await ops.record({ kind: "gateway_down", key: "gateway", severity: "warn" });
    await ops.record({ kind: "gateway_down", key: "gateway", severity: "warn" }); // 보류
    const closed = await ops.resolve("gateway_down", "gateway");
    expect(emitted.at(-1)?.event).toEqual(closed);
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS);
    expect(emitted.at(-1)?.event).toEqual(closed);
    expect(emitted).toHaveLength(2);
  });

  it("ack 는 즉시 보내고, 그 줄의 보류분(옛 상태)을 버린다", async () => {
    await ops.record({ kind: "run_failed", key: "agent:a", severity: "warn" });
    await ops.record({ kind: "run_failed", key: "agent:a", severity: "warn" }); // 보류
    expect(await ops.ack()).toBe(1);
    const acked = emitted.at(-1);
    expect(acked).toMatchObject({
      event: { count: 2, ackedAt: clock.toISOString() },
      unacked: { warn: 0, error: 0 },
    });
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS);
    expect(emitted.at(-1)).toEqual(acked);
    expect(emitted).toHaveLength(2);
  });

  it("resolve 는 다른 줄의 보류분을 건드리지 않는다 — 그 줄은 창 끝에 마지막 상태로 나간다", async () => {
    await ops.record({ kind: "gateway_down", key: "gateway", severity: "warn" });
    await ops.record({ kind: "gateway_down", key: "gateway", severity: "warn" }); // 보류(닫을 줄)
    await ops.record({ kind: "ratelimit", key: "other", severity: "info" });
    await ops.record({ kind: "ratelimit", key: "other", severity: "info" }); // 보류(다른 줄)
    await ops.resolve("gateway_down", "gateway");
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS);
    expect(emitted.at(-1)?.event).toMatchObject({ key: "other", count: 2 });
    expect(emitted.filter((p) => p.event.key === "other").map((p) => p.event.count)).toEqual([1, 2]);
  });

  it("ack 는 확인하지 않은 다른 줄의 보류분을 건드리지 않는다", async () => {
    await ops.record({ kind: "run_failed", key: "agent:a", severity: "warn" });
    await ops.record({ kind: "run_failed", key: "agent:a", severity: "warn" }); // 보류(확인할 줄)
    clock = new Date(T0.getTime() + 2 * MIN);
    await ops.record({ kind: "run_failed", key: "agent:b", severity: "warn" });
    await ops.record({ kind: "run_failed", key: "agent:b", severity: "warn" }); // 보류(upTo 뒤라 남는 줄)
    expect(await ops.ack(new Date(T0.getTime() + MIN))).toBe(1);
    await vi.advanceTimersByTimeAsync(OPS_EMIT_COALESCE_MS);
    expect(emitted.filter((p) => p.event.key === "agent:b").map((p) => p.event.count)).toEqual([1, 2]);
    expect(emitted.filter((p) => p.event.key === "agent:a").at(-1)?.event.ackedAt).not.toBeNull();
  });

  it("창 길이는 1초다 — 999ms 에는 보류분이 남고 1000ms 에 나간다", async () => {
    await ops.record({ kind: "ratelimit", key: "k", severity: "info" });
    await ops.record({ kind: "ratelimit", key: "k", severity: "info" });
    await vi.advanceTimersByTimeAsync(999);
    expect(emitted).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(emitted.map((p) => p.event.count)).toEqual([1, 2]);
  });

  it("close 는 보류분을 내보내고 타이머를 끈다", async () => {
    await ops.record({ kind: "ratelimit", key: "k", severity: "info" });
    await ops.record({ kind: "ratelimit", key: "k", severity: "info" });
    await ops.close();
    expect(emitted.map((p) => p.event.count)).toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("close 뒤 record 는 DB 에 쓰고 로그·emit 을 즉시 하되 창(타이머)을 열지 않는다 — 종료 도중의 기록(o3-t1 N3)", async () => {
    await ops.close();
    await ops.record({ kind: "crash_exception", key: "process", severity: "error" });
    await ops.record({ kind: "crash_exception", key: "process", severity: "error" });
    expect(vi.getTimerCount()).toBe(0);
    expect(await db.select().from(opsEvents)).toEqual([expect.objectContaining({ count: 2 })]);
    expect(emitted.map((p) => p.event.count)).toEqual([1, 2]);
    expect(opsLines().map((l) => l.count)).toEqual([1, 2]);
  });

  it("unacked 캐시는 부팅(서비스 생성) 때 한 번 센 값에서 시작하고, 새 줄·ack·sweep 뒤 DB 와 같다", async () => {
    await recordEvent(db, ws, { kind: "run_failed", key: "old", severity: "warn" }, T0); // 서비스 밖에서 먼저 있던 줄
    const bus = new ServerBus();
    const svc = await createOpsService({
      db,
      bus,
      logger: captureLogger().logger,
      workspaceId: ws,
      now: () => clock,
    });
    const same = async () => expect(await svc.unacked()).toEqual(await unackedCounts(db, ws));
    expect(await svc.unacked()).toEqual({ warn: 1, error: 0 });

    await svc.record({ kind: "crash_exception", key: "process", severity: "error" });
    await same();
    await svc.record({ kind: "crash_exception", key: "process", severity: "error" }); // 묶임 — 수는 그대로
    await same();
    clock = new Date(T0.getTime() + MIN);
    await svc.ack(new Date(T0.getTime()));
    expect(await svc.unacked()).toEqual({ warn: 0, error: 0 });
    await same();
    clock = new Date(T0.getTime() + 2 * MIN);
    await svc.record({ kind: "run_failed", key: "new", severity: "warn" });
    await same();
    await svc.sweep(new Date(T0.getTime() + 2 * MIN + 30 * 24 * 60 * MIN + 1));
    expect(await svc.unacked()).toEqual({ warn: 0, error: 0 });
    await same();
    await svc.close();
  });
});

describe("OpsService.resolve", () => {
  it("열린 끊김 줄을 닫고(downMs) emit — 열린 줄이 없으면 null·emit 없음", async () => {
    expect(await ops.resolve("gateway_down", "gateway")).toBeNull();
    expect(emitted).toHaveLength(0);
    await ops.record({ kind: "gateway_down", key: "gateway", severity: "warn" });
    clock = new Date(T0.getTime() + 3 * MIN);
    const closed = await ops.resolve("gateway_down", "gateway");
    expect(closed).toMatchObject({ resolvedAt: clock.toISOString(), detail: { downMs: 3 * MIN } });
    expect(emitted.at(-1)?.event).toEqual(closed);
    expect(lines).toContainEqual(
      expect.objectContaining({ level: 30, event: "ops.gateway_down", resolved: true, downMs: 3 * MIN }),
    );
  });

  it("at 을 주면 그 시각으로 닫는다", async () => {
    await ops.record({ kind: "plugin_down", key: "plugin", severity: "warn" });
    const closed = await ops.resolve("plugin_down", "plugin", new Date(T0.getTime() + MIN));
    expect(closed?.detail.downMs).toBe(MIN);
  });

  it("DB 오류면 null + logger.error", async () => {
    breakDb(db);
    expect(await ops.resolve("plugin_down", "plugin")).toBeNull();
    expect(lines).toContainEqual(expect.objectContaining({ level: 50, msg: "ops resolve failed" }));
  });
});

describe("OpsService.ack·list·unacked·sweep", () => {
  it("ack 는 확인한 줄 수를 돌려주고 줄마다 emit(마지막 unacked 0)", async () => {
    await ops.record({ kind: "run_failed", key: "agent:a", severity: "warn" });
    await ops.record({ kind: "crash_rejection", key: "process", severity: "error" });
    emitted.length = 0;
    clock = new Date(T0.getTime() + MIN);
    expect(await ops.ack()).toBe(2);
    expect(emitted).toHaveLength(2);
    expect(emitted.every((p) => p.event.ackedAt === clock.toISOString())).toBe(true);
    expect(emitted.at(-1)?.unacked).toEqual({ warn: 0, error: 0 });
    expect(await ops.unacked()).toEqual({ warn: 0, error: 0 });
  });

  it("ack(upTo) 는 그 시각 뒤에 마지막으로 난 줄을 남긴다", async () => {
    await ops.record({ kind: "run_failed", key: "agent:a", severity: "warn" });
    clock = new Date(T0.getTime() + 2 * MIN);
    await ops.record({ kind: "run_failed", key: "agent:b", severity: "warn" });
    expect(await ops.ack(new Date(T0.getTime() + MIN))).toBe(1);
    expect(await ops.unacked()).toEqual({ warn: 1, error: 0 });
  });

  it("list 는 store 규칙 그대로(기본 50, 커서)", async () => {
    for (let i = 0; i < 51; i++) await ops.record({ kind: "ratelimit", key: `k${i}`, severity: "info" });
    const first = await ops.list({});
    expect(first.events).toHaveLength(50);
    expect((await ops.list({ cursor: first.nextCursor as string })).events).toHaveLength(1);
  });

  it("sweep 는 30일 지난 줄을 지운 수를 돌려준다", async () => {
    await ops.record({ kind: "ratelimit", key: "k", severity: "info" });
    expect(await ops.sweep(new Date(T0.getTime() + 30 * 24 * 60 * MIN))).toBe(0);
    expect(await ops.sweep(new Date(T0.getTime() + 30 * 24 * 60 * MIN + 1))).toBe(1);
  });
});

describe("운영 설정(ops_json)", () => {
  const setRaw = async (raw: string) =>
    db.update(workspaces).set({ opsJson: raw }).where(eq(workspaces.id, ws));
  const SEOUL = OPS_DEFAULT_TIME_ZONE;
  const storedRaw = async () =>
    JSON.parse((await one(db.select({ opsJson: workspaces.opsJson }).from(workspaces)))?.opsJson ?? "");

  it("키가 없으면 dailyRunLimit 300·timeZone Asia/Seoul", async () => {
    expect(OPS_DEFAULT_DAILY_RUN_LIMIT).toBe(300);
    expect(OPS_DEFAULT_TIME_ZONE).toBe("Asia/Seoul");
    expect(await getOpsSettings(db, ws)).toEqual({
      dailyRunLimit: 300,
      dailyProactiveLimit: null,
      timeZone: SEOUL,
      publicDocuments: false,
    });
  });

  it("null 은 무제한, 숫자는 그대로 — 모르는 키는 설정에 싣지 않는다", async () => {
    await setRaw(JSON.stringify({ dailyRunLimit: null, future: "x" }));
    expect(await getOpsSettings(db, ws)).toEqual({
      dailyRunLimit: null,
      dailyProactiveLimit: null,
      timeZone: SEOUL,
      publicDocuments: false,
    });
    await setRaw(JSON.stringify({ dailyRunLimit: 20, timeZone: "America/New_York" }));
    expect(await getOpsSettings(db, ws)).toEqual({
      dailyRunLimit: 20,
      dailyProactiveLimit: null,
      timeZone: "America/New_York",
      publicDocuments: false,
    });
  });

  it("망가진 값(JSON 아님·범위 밖·배열·문자열 아닌 시간대)이면 {} 로 보고 warn", async () => {
    const { logger, lines: warnLines } = captureLogger();
    for (const raw of [
      "{nope",
      JSON.stringify({ dailyRunLimit: 0 }),
      "[]",
      JSON.stringify({ timeZone: 9 }),
    ]) {
      await setRaw(raw);
      expect(await getOpsSettings(db, ws, logger)).toEqual({
        dailyRunLimit: 300,
        dailyProactiveLimit: null,
        timeZone: SEOUL,
        publicDocuments: false,
      });
    }
    expect(warnLines.filter((l) => l.level === 40 && l.msg === "ops settings unreadable")).toHaveLength(4);
  });

  it("patch 는 준 키만 바꾸고 다른 키(모르는 키 포함)는 남긴다", async () => {
    await setRaw(JSON.stringify({ future: 1 }));
    expect(await patchOpsSettings(db, ws, { dailyRunLimit: null })).toEqual({
      dailyRunLimit: null,
      dailyProactiveLimit: null,
      timeZone: SEOUL,
      publicDocuments: false,
    });
    expect((await patchOpsSettings(db, ws, { dailyRunLimit: 50 })).dailyRunLimit).toBe(50);
    expect(await storedRaw()).toEqual({ dailyRunLimit: 50, future: 1 });
    expect(await patchOpsSettings(db, ws, { timeZone: "America/New_York" })).toEqual({
      dailyRunLimit: 50,
      dailyProactiveLimit: null,
      timeZone: "America/New_York",
      publicDocuments: false,
    });
    expect(await storedRaw()).toEqual({ dailyRunLimit: 50, future: 1, timeZone: "America/New_York" });
  });

  it("patch 가 범위 밖이면 VALIDATION 으로 던지고 저장하지 않는다", async () => {
    await expect(async () => patchOpsSettings(db, ws, { dailyRunLimit: 0 })).rejects.toThrow(
      expect.objectContaining({ status: 400 }),
    );
    await expect(async () => patchOpsSettings(db, ws, { dailyRunLimit: 10_001 })).rejects.toThrow(
      expect.objectContaining({ status: 400 }),
    );
    expect(await getOpsSettings(db, ws)).toEqual({
      dailyRunLimit: 300,
      dailyProactiveLimit: null,
      timeZone: SEOUL,
      publicDocuments: false,
    });
  });

  it("없는 시간대 이름이면 VALIDATION 으로 던지고 같이 준 한도도 저장하지 않는다", async () => {
    await expect(async () =>
      patchOpsSettings(db, ws, { dailyRunLimit: 9, timeZone: "Mars/Base" }),
    ).rejects.toThrow(
      expect.objectContaining({ status: 400, body: expect.objectContaining({ code: "VALIDATION" }) }),
    );
    expect(await getOpsSettings(db, ws)).toEqual({
      dailyRunLimit: 300,
      dailyProactiveLimit: null,
      timeZone: SEOUL,
      publicDocuments: false,
    });
  });

  it("저장된 시간대가 Intl 이 모르는 이름이면 시간대만 기본값으로 읽고 warn — 한도는 그대로", async () => {
    const { logger, lines } = captureLogger();
    await setRaw(JSON.stringify({ dailyRunLimit: 20, timeZone: "Mars/Base" }));
    expect(await getOpsSettings(db, ws, logger)).toEqual({
      dailyRunLimit: 20,
      dailyProactiveLimit: null,
      timeZone: SEOUL,
      publicDocuments: false,
    });
    expect(lines.filter((l) => l.level === 40 && l.msg === "ops settings time zone unknown")).toHaveLength(1);
    // logger 없이 읽어도 던지지 않는다 — 스케줄러가 매 틱 읽는다
    expect((await getOpsSettings(db, ws)).timeZone).toBe(SEOUL);
    // 고정 오프셋도 모르는 이름과 같다(IANA 이름만)
    await setRaw(JSON.stringify({ dailyRunLimit: 20, timeZone: "+09:00" }));
    expect((await getOpsSettings(db, ws)).timeZone).toBe(SEOUL);
  });

  it("저장된 시간대를 모를 때 한도만 patch 하면 읽기와 같은 폴백으로 돌려주고, 저장된 이름은 그대로 둔다", async () => {
    await setRaw(JSON.stringify({ dailyRunLimit: 20, timeZone: "Mars/Base" }));
    expect(await patchOpsSettings(db, ws, { dailyRunLimit: 7 })).toEqual({
      dailyRunLimit: 7,
      dailyProactiveLimit: null,
      timeZone: SEOUL,
      publicDocuments: false,
    });
    expect(await storedRaw()).toEqual({ dailyRunLimit: 7, timeZone: "Mars/Base" });
  });

  it("patch 는 시간대를 Intl 의 정규형으로 저장한다 — 대소문자·옛 이름", async () => {
    expect((await patchOpsSettings(db, ws, { timeZone: "asia/seoul" })).timeZone).toBe("Asia/Seoul");
    expect((await storedRaw()).timeZone).toBe("Asia/Seoul");
    expect((await patchOpsSettings(db, ws, { timeZone: "US/Eastern" })).timeZone).toBe("America/New_York");
    expect((await getOpsSettings(db, ws)).timeZone).toBe("America/New_York");
  });

  it("망가진 값 위에 patch 하면 {} 에서 시작한다", async () => {
    await setRaw("{nope");
    expect(await patchOpsSettings(db, ws, { dailyRunLimit: 7 })).toEqual({
      dailyRunLimit: 7,
      dailyProactiveLimit: null,
      timeZone: SEOUL,
      publicDocuments: false,
    });
  });
});

describe("ipPrefix", () => {
  it.each([
    ["203.0.113.7", "203.0.113.0/24"],
    ["2001:db8:1:2::5", "2001:db8:1::/48"],
    ["::ffff:198.51.100.9", "198.51.100.0/24"],
    ["::ffff:c633:6409", "198.51.100.0/24"],
    ["2001:0db8:0000:0000::1", "2001:db8::/48"],
    ["fe80::1%en0", "fe80::/48"],
    ["::1", "::/48"],
    ["", "unknown"],
    ["garbage", "unknown"],
    ["999.1.1.1", "unknown"],
  ])("%s → %s", (ip, expected) => {
    expect(ipPrefix(ip)).toBe(expected);
  });
});
