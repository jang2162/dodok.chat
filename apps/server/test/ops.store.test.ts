import { OpsEvent } from "@dodok/shared";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { opsEvents } from "../src/db/schema";
import {
  ackEvents,
  listEvents,
  OPS_GROUP_WINDOW_MS,
  OPS_RETENTION_MS,
  recordEvent,
  resolveEvent,
  sumCountsSince,
  sweepEvents,
  unackedCounts,
} from "../src/modules/ops/store";
import { newTestDb, inOrg, MANY_ROUND_TRIPS_MS } from "./helpers/db";
import { seedWorkspace } from "./helpers/seed";

const T0 = new Date("2026-09-25T00:00:00.000Z");
const MIN = 60_000;
const at = (ms: number) => new Date(T0.getTime() + ms);

let db: Db;
let ws: string;

beforeEach(async () => {
  db = await newTestDb();
  ws = (await seedWorkspace(db)).workspaceId;
});

const rows = async () => db.select().from(opsEvents);
const ratelimit = (key = "rest:/api/v1/messages") =>
  ({ kind: "ratelimit", key, severity: "info", detail: { ipPrefix: "203.0.113.0/24" } }) as const;

describe("recordEvent 묶기", () => {
  it("묶는 창은 1시간, 보존은 30일", () => {
    expect(OPS_GROUP_WINDOW_MS).toBe(3_600_000);
    expect(OPS_RETENTION_MS).toBe(30 * 24 * 3_600_000);
  });

  it("같은 kind·key 를 59분 간격으로 두 번 → 한 줄 count 2, lastAt 은 두 번째", async () => {
    const first = await recordEvent(db, ws, ratelimit(), T0);
    const second = await recordEvent(db, ws, ratelimit(), at(59 * MIN));
    expect(second.id).toBe(first.id);
    expect(second).toMatchObject({ count: 2, firstAt: T0.toISOString(), lastAt: at(59 * MIN).toISOString() });
    expect(OpsEvent.parse(second)).toEqual(second);
    expect(await rows()).toHaveLength(1);
  });

  it("묶는 창은 마지막 기록부터 잰다 — 59분씩 세 번이면 첫 기록에서 118분이어도 한 줄", async () => {
    await recordEvent(db, ws, ratelimit(), T0);
    await recordEvent(db, ws, ratelimit(), at(59 * MIN));
    const third = await recordEvent(db, ws, ratelimit(), at(118 * MIN));
    expect(third.count).toBe(3);
    expect(await rows()).toHaveLength(1);
  });

  it("정확히 60분 뒤는 아직 창 안 — 같은 줄", async () => {
    const first = await recordEvent(db, ws, ratelimit(), T0);
    expect((await recordEvent(db, ws, ratelimit(), at(OPS_GROUP_WINDOW_MS))).id).toBe(first.id);
    expect((await recordEvent(db, ws, ratelimit(), at(2 * OPS_GROUP_WINDOW_MS + 1))).id).not.toBe(first.id);
  });

  it("61분 뒤면 새 줄", async () => {
    const first = await recordEvent(db, ws, ratelimit(), T0);
    const second = await recordEvent(db, ws, ratelimit(), at(61 * MIN));
    expect(second.id).not.toBe(first.id);
    expect(second.count).toBe(1);
    expect(await rows()).toHaveLength(2);
  });

  it("ack 뒤 곧바로 다시 나면 새 줄", async () => {
    const first = await recordEvent(db, ws, ratelimit(), T0);
    await ackEvents(db, ws, at(1), at(1));
    const second = await recordEvent(db, ws, ratelimit(), at(2));
    expect(second.id).not.toBe(first.id);
    expect(second.ackedAt).toBeUndefined();
    expect(await rows()).toHaveLength(2);
  });

  it("다른 key·다른 kind 는 다른 줄", async () => {
    await recordEvent(db, ws, ratelimit("a"), T0);
    await recordEvent(db, ws, ratelimit("b"), T0);
    await recordEvent(db, ws, { kind: "run_failed", key: "a", severity: "warn" }, T0);
    expect(await rows()).toHaveLength(3);
  });

  it("다른 워크스페이스는 다른 줄", async () => {
    const other = (await seedWorkspace(db, { userHandle: "other" })).workspaceId;
    await recordEvent(db, ws, ratelimit(), T0);
    await recordEvent(inOrg(db, other), other, ratelimit(), T0);
    expect(await rows()).toHaveLength(1);
    expect(await inOrg(db, other).select().from(opsEvents)).toHaveLength(1);
  });

  it("묶을 때 detail 은 새 값으로 덮고, severity 는 더 높은 쪽을 남긴다", async () => {
    await recordEvent(
      db,
      ws,
      { kind: "disk_low", key: "data", severity: "error", detail: { freeBytes: 100 } },
      T0,
    );
    const next = await recordEvent(
      db,
      ws,
      { kind: "disk_low", key: "data", severity: "warn", detail: { freeBytes: 200 } },
      at(10 * MIN),
    );
    expect(next).toMatchObject({ count: 2, severity: "error", detail: { freeBytes: 200 } });
  });

  it(
    "폭주 — 1000번 기록해도 한 줄 count 1000",
    async () => {
      for (let i = 0; i < 1000; i++) await recordEvent(db, ws, ratelimit(), at(i));
      expect(await rows()).toHaveLength(1);
      expect((await rows())[0]?.count).toBe(1000);
    },
    MANY_ROUND_TRIPS_MS,
  );
});

describe("끊김 사건", () => {
  const down = { kind: "gateway_down", key: "gateway", severity: "warn" } as const;

  it("열린 줄이 있으면 2시간 뒤 record 도 같은 줄", async () => {
    const first = await recordEvent(db, ws, down, T0);
    const again = await recordEvent(db, ws, down, at(120 * MIN));
    expect(again.id).toBe(first.id);
    expect(again.count).toBe(2);
    expect(await rows()).toHaveLength(1);
  });

  it("resolve 는 resolvedAt·detail.downMs(= resolvedAt - firstAt) 를 적고, 그 뒤 record 는 새 줄", async () => {
    const first = await recordEvent(db, ws, { ...down, detail: { since: "x" } }, T0);
    await recordEvent(db, ws, down, at(5 * MIN));
    const closed = await resolveEvent(db, ws, "gateway_down", "gateway", at(7 * MIN));
    expect(closed).toMatchObject({
      id: first.id,
      resolvedAt: at(7 * MIN).toISOString(),
      lastAt: at(7 * MIN).toISOString(), // 닫은 시각이 마지막 활동 — 목록 맨 위로 온다
      detail: { since: "x", downMs: 7 * MIN },
    });
    const next = await recordEvent(db, ws, down, at(8 * MIN));
    expect(next.id).not.toBe(first.id);
    expect(next.resolvedAt).toBeUndefined();
    expect(await rows()).toHaveLength(2);
  });

  it("detail.thresholdMs 가 있으면 downMs 에 더한다 — 줄은 끊긴 지 임계만큼 지나서 열렸다", async () => {
    await recordEvent(db, ws, { ...down, detail: { thresholdMs: MIN } }, T0);
    const closed = await resolveEvent(db, ws, "gateway_down", "gateway", at(7 * MIN));
    expect(closed?.detail).toMatchObject({ thresholdMs: MIN, downMs: 8 * MIN });
  });

  it("열린 줄이 없으면 resolve 는 null — 닫힌 줄을 다시 닫지 않는다", async () => {
    expect(await resolveEvent(db, ws, "plugin_down", "plugin", T0)).toBeNull();
    await recordEvent(db, ws, { kind: "plugin_down", key: "plugin", severity: "warn" }, T0);
    expect(await resolveEvent(db, ws, "plugin_down", "plugin", at(MIN))).not.toBeNull();
    expect(await resolveEvent(db, ws, "plugin_down", "plugin", at(2 * MIN))).toBeNull();
    expect((await rows())[0]?.resolvedAt).toEqual(at(MIN));
  });

  it("확인한 뒤에도 닫히기 전까지는 같은 줄이고, resolve 가 닫는다", async () => {
    const first = await recordEvent(db, ws, down, T0);
    await ackEvents(db, ws, at(1), at(1));
    expect((await recordEvent(db, ws, down, at(2))).id).toBe(first.id);
    expect((await resolveEvent(db, ws, "gateway_down", "gateway", at(3)))?.id).toBe(first.id);
  });
});

describe("ackEvents·unackedCounts", () => {
  it("unacked 는 확인 안 한 warn·error 줄 수만 센다(info 는 세지 않는다)", async () => {
    await recordEvent(db, ws, ratelimit(), T0);
    await recordEvent(db, ws, { kind: "run_failed", key: "agent:a", severity: "warn" }, T0);
    await recordEvent(db, ws, { kind: "run_failed", key: "agent:a", severity: "warn" }, at(1));
    await recordEvent(db, ws, { kind: "run_failed", key: "agent:b", severity: "warn" }, T0);
    await recordEvent(db, ws, { kind: "crash_rejection", key: "process", severity: "error" }, T0);
    expect(await unackedCounts(db, ws)).toEqual({ warn: 2, error: 1 });
  });

  it("upTo 까지 lastAt 인 줄만 확인하고, 확인한 줄을 돌려준다", async () => {
    await recordEvent(db, ws, { kind: "run_failed", key: "agent:a", severity: "warn" }, T0);
    await recordEvent(db, ws, { kind: "run_failed", key: "agent:b", severity: "warn" }, at(10));
    const acked = await ackEvents(db, ws, at(5), at(20));
    expect(acked.map((e) => e.key)).toEqual(["agent:a"]);
    expect(acked[0]?.ackedAt).toBe(at(20).toISOString());
    expect(await unackedCounts(db, ws)).toEqual({ warn: 1, error: 0 });
    expect(await ackEvents(db, ws, at(5), at(30))).toHaveLength(0); // 이미 확인한 줄은 다시 세지 않는다
  });

  it("lastAt 이 upTo 와 같은 줄도 확인한다 — ack 를 누른 그 밀리초에 난 사건", async () => {
    const row = await recordEvent(db, ws, { kind: "run_failed", key: "agent:a", severity: "warn" }, at(7));
    expect((await ackEvents(db, ws, new Date(row.lastAt), at(7))).map((e) => e.id)).toEqual([row.id]);
    expect(await unackedCounts(db, ws)).toEqual({ warn: 0, error: 0 });
  });
});

describe("sweepEvents", () => {
  it("lastAt 이 30일+1ms 전인 줄만 지운다", async () => {
    const now = at(OPS_RETENTION_MS + 1);
    await recordEvent(db, ws, ratelimit("old"), T0); // 30일 + 1ms 전
    await recordEvent(db, ws, ratelimit("edge"), at(1)); // 정확히 30일 전
    await recordEvent(db, ws, ratelimit("fresh"), now);
    expect(await sweepEvents(db, ws, now)).toBe(1);
    expect((await rows()).map((r) => r.key).sort()).toEqual(["edge", "fresh"]);
  });

  it("다른 워크스페이스의 오래된 줄은 지우지 않는다", async () => {
    const other = (await seedWorkspace(db, { userHandle: "other" })).workspaceId;
    await recordEvent(db, ws, ratelimit("mine"), T0);
    await recordEvent(inOrg(db, other), other, ratelimit("theirs"), T0);
    expect(await sweepEvents(db, ws, at(OPS_RETENTION_MS + 1))).toBe(1);
    expect(await rows()).toEqual([]);
    expect((await inOrg(db, other).select().from(opsEvents)).map((r) => r.key)).toEqual(["theirs"]);
  });
});

describe("sumCountsSince", () => {
  const limit = (key: string) => ({ kind: "run_limit", key, severity: "warn" }) as const;

  it("그 kind 의 lastAt ≥ since 인 줄의 count 를 key 별로 더한다 — 확인한 줄도 센다", async () => {
    const since = at(10 * MIN);
    await recordEvent(db, ws, limit("channel:a"), at(9 * MIN)); // 창 밖(lastAt < since) — 아래 묶임이 lastAt 을 올리면 들어온다
    await recordEvent(db, ws, limit("channel:b"), at(5 * MIN)); // since 전에 끝난 줄
    await recordEvent(db, ws, limit("channel:a"), at(11 * MIN)); // 같은 줄로 묶여 count 2·lastAt 11분
    await ackEvents(db, ws, at(11 * MIN), at(11 * MIN));
    await recordEvent(db, ws, limit("channel:a"), at(12 * MIN)); // 확인 뒤 새 줄
    await recordEvent(db, ws, limit("workspace"), at(10 * MIN)); // 경계 — 포함
    await recordEvent(db, ws, ratelimit("channel:a"), at(12 * MIN)); // 다른 kind
    const sums = await sumCountsSince(db, ws, "run_limit", since);
    expect(Object.fromEntries(sums)).toEqual({ "channel:a": 3, workspace: 1 });
  });

  it("다른 워크스페이스의 줄은 세지 않는다", async () => {
    const other = (await seedWorkspace(db, { userHandle: "other" })).workspaceId;
    await recordEvent(inOrg(db, other), other, limit("workspace"), T0);
    expect((await sumCountsSince(db, ws, "run_limit", T0)).size).toBe(0);
  });
});

describe("listEvents", () => {
  it("lastAt 내림차순, 기본 50개, 커서로 다음 페이지 — 겹침·빠짐 없음", async () => {
    for (let i = 0; i < 120; i++) await recordEvent(db, ws, ratelimit(`k${i}`), at(i % 7)); // lastAt 이 겹친다
    const seen: string[] = [];
    let cursor: string | undefined;
    const pages: number[] = [];
    do {
      const page = await listEvents(db, ws, cursor === undefined ? {} : { cursor });
      pages.push(page.events.length);
      for (let i = 1; i < page.events.length; i++) {
        const prev = page.events[i - 1] as OpsEvent;
        const cur = page.events[i] as OpsEvent;
        expect(prev.lastAt >= cur.lastAt).toBe(true);
      }
      seen.push(...page.events.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    expect(pages).toEqual([50, 50, 20]);
    expect(new Set(seen).size).toBe(120);
  });

  it("limit 과 severity 필터", async () => {
    await recordEvent(db, ws, ratelimit("a"), T0);
    await recordEvent(db, ws, { kind: "run_failed", key: "agent:a", severity: "warn" }, at(1));
    await recordEvent(db, ws, { kind: "run_failed", key: "agent:b", severity: "warn" }, at(2));
    const warn = await listEvents(db, ws, { severity: "warn", limit: 1 });
    expect(warn.events.map((e) => e.key)).toEqual(["agent:b"]);
    expect(warn.nextCursor).toBeDefined();
    const rest = await listEvents(db, ws, { severity: "warn", limit: 1, cursor: warn.nextCursor as string });
    expect(rest.events.map((e) => e.key)).toEqual(["agent:a"]);
    expect(rest.nextCursor).toBeUndefined();
    expect((await listEvents(db, ws, { severity: "info" })).events.map((e) => e.key)).toEqual(["a"]);
  });

  it("다른 워크스페이스 줄은 보이지 않는다", async () => {
    const other = (await seedWorkspace(db, { userHandle: "other" })).workspaceId;
    await recordEvent(inOrg(db, other), other, ratelimit(), T0);
    expect((await listEvents(db, ws, {})).events).toHaveLength(0);
  });

  it("망가진 커서는 VALIDATION 으로 던진다", async () => {
    await expect(async () => listEvents(db, ws, { cursor: "garbage" })).rejects.toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });
});
