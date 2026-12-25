import { BridgeTokenRecord } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { type Db, one } from "../src/db/client";
import { bridgeTokens } from "../src/db/schema";
import { HttpError } from "../src/http/errors";
import {
  BRIDGE_TOKEN_LAST_USED_INTERVAL_MS,
  issueBridgeToken as issueFor,
  listBridgeTokens as listFor,
  revokeBridgeToken as revokeFor,
  verifyBridgeTokenDb,
} from "../src/modules/setup/tokens";
import { newTestDb, rawSql, inOrg } from "./helpers/db";
import { insertGateway } from "./helpers/gateways";
import { seedWorkspace } from "./helpers/seed";

const GW = "0f0f0f0f-0000-4000-8000-0000000000a1";
const GW2 = "0f0f0f0f-0000-4000-8000-0000000000a2";
const T0 = new Date("2026-09-24T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

let db: Db;
let ws: string;

beforeEach(async () => {
  db = await newTestDb();
  ws = (await seedWorkspace(db)).workspaceId;
  await insertGateway(db, ws, { id: GW, name: "사무실" });
  await insertGateway(db, ws, { id: GW2, name: "집" });
});

// 대부분은 Gateway 하나(GW)로 본다 — Gateway 를 가르는 것은 아래 「Gateway 단위」
const issueBridgeToken = async (d: Db, w: string, label: string, now?: Date) =>
  issueFor(d, w, GW, label, now);
const listBridgeTokens = async (d: Db, w: string, connected: string | null) =>
  listFor(d, w, GW, new Set(connected === null ? [] : [connected]));
const revokeBridgeToken = async (d: Db, w: string, id: string, now?: Date) => revokeFor(d, w, GW, id, now);

const rowsOf = async (org: string) => inOrg(db, org).select().from(bridgeTokens);
const rows = () => rowsOf(ws);

describe("issueBridgeToken", () => {
  it("원문은 dbt_ + base64url 43자, 기록은 계약 모양이고 prefix 는 dbt_ 뒤 6자", async () => {
    const { token, record } = await issueBridgeToken(db, ws, "  laptop  ", T0);
    expect(token).toMatch(/^dbt_[A-Za-z0-9_-]{43}$/);
    expect(BridgeTokenRecord.parse(record)).toEqual(record);
    expect(record).toMatchObject({
      label: "laptop",
      prefix: token.slice(4, 10),
      createdAt: T0.toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      connected: false,
    });
  });

  it("DB 에는 원문이 없다 — 행 전체 JSON 에 원문의 어떤 12자 조각도 없고 hash 는 sha256(원문)", async () => {
    const { token } = await issueBridgeToken(db, ws, "a", T0);
    const [row] = await rows();
    const dump = JSON.stringify(await rawSql(db, "SELECT * FROM bridge_tokens"));
    for (let i = 0; i + 12 <= token.length; i += 1) expect(dump).not.toContain(token.slice(i, i + 12));
    expect(row?.hash).toBe(createHash("sha256").update(token).digest("hex"));
  });

  it("발급마다 다른 원문", async () => {
    const a = (await issueBridgeToken(db, ws, "a")).token;
    const b = (await issueBridgeToken(db, ws, "b")).token;
    expect(a).not.toBe(b);
  });

  it("라벨이 비었거나 61자면 VALIDATION 으로 거부하고 행을 만들지 않는다 — 60자는 된다", async () => {
    for (const label of ["", "   ", "x".repeat(61)]) {
      let error: unknown;
      try {
        await issueBridgeToken(db, ws, label);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).body.code).toBe("VALIDATION");
    }
    expect(await rows()).toHaveLength(0);
    expect((await issueBridgeToken(db, ws, "x".repeat(60))).record.label).toHaveLength(60);
  });
});

describe("verifyBridgeTokenDb", () => {
  it("맞으면 토큰 id, 틀림·빈 값·비문자열·폐기됨은 null", async () => {
    const { token, record } = await issueBridgeToken(db, ws, "a", T0);
    expect(await verifyBridgeTokenDb(db, token, at(1))).toEqual({ tokenId: record.id, gatewayId: GW });
    for (const bad of [`${token}x`, token.slice(0, -1), "", undefined, null, 42, { token }, [token]])
      expect(await verifyBridgeTokenDb(db, bad, at(2))).toBeNull();
    expect(await revokeBridgeToken(db, ws, record.id, at(3))).toBe(true);
    expect(await verifyBridgeTokenDb(db, token, at(4))).toBeNull();
  });

  it("lastUsedAt 은 처음 쓸 때 채우고, 그 뒤로는 1분에 한 번만 갱신한다", async () => {
    const { token, record } = await issueBridgeToken(db, ws, "a", T0);
    const lastUsed = async () =>
      (await one(db.select().from(bridgeTokens).where(eq(bridgeTokens.id, record.id))))?.lastUsedAt;
    await verifyBridgeTokenDb(db, token, at(1_000));
    expect(await lastUsed()).toEqual(at(1_000));
    await verifyBridgeTokenDb(db, token, at(1_000 + BRIDGE_TOKEN_LAST_USED_INTERVAL_MS - 1));
    expect(await lastUsed()).toEqual(at(1_000));
    await verifyBridgeTokenDb(db, token, at(1_000 + BRIDGE_TOKEN_LAST_USED_INTERVAL_MS));
    expect(await lastUsed()).toEqual(at(1_000 + BRIDGE_TOKEN_LAST_USED_INTERVAL_MS));
    // 틀린 토큰은 어느 행도 건드리지 않는다
    await verifyBridgeTokenDb(db, "dbt_wrong", at(10 * BRIDGE_TOKEN_LAST_USED_INTERVAL_MS));
    expect(await lastUsed()).toEqual(at(1_000 + BRIDGE_TOKEN_LAST_USED_INTERVAL_MS));
  });

  it("검증한 토큰의 행만 lastUsedAt 을 채운다 — 다른 행은 그대로", async () => {
    const a = await issueBridgeToken(db, ws, "a", T0);
    const b = await issueBridgeToken(db, ws, "b", T0);
    await issueFor(db, ws, GW2, "c", T0);
    await verifyBridgeTokenDb(db, a.token, at(1_000));
    const byId = new Map((await rows()).map((r) => [r.id, r.lastUsedAt]));
    expect(byId.get(a.record.id)).toEqual(at(1_000));
    expect(byId.get(b.record.id)).toBeNull();
    expect([...byId.values()].filter((v) => v !== null)).toHaveLength(1);
  });
});

describe("listBridgeTokens·revokeBridgeToken", () => {
  it("폐기된 것까지 새것부터, connected 는 주어진 토큰 id 줄만, 원문·hash 는 없다", async () => {
    const a = await issueBridgeToken(db, ws, "a", at(0));
    const b = await issueBridgeToken(db, ws, "b", at(1));
    await revokeBridgeToken(db, ws, a.record.id, at(2));
    const list = await listBridgeTokens(db, ws, b.record.id);
    expect(list.map((t) => [t.label, t.connected, t.revokedAt])).toEqual([
      ["b", true, null],
      ["a", false, at(2).toISOString()],
    ]);
    for (const t of list) expect(BridgeTokenRecord.strict().parse(t)).toEqual(t);
    const dump = JSON.stringify(list);
    expect(dump).not.toContain(a.token);
    expect(dump).not.toContain((await rows())[0]?.hash);
    expect((await listBridgeTokens(db, ws, null)).every((t) => !t.connected)).toBe(true);
  });

  it("없는 id·다른 워크스페이스 id 는 false, 두 번 폐기해도 처음 revokedAt 을 지킨다", async () => {
    const other = (await seedWorkspace(db, { userHandle: "o" })).workspaceId;
    await insertGateway(inOrg(db, other), other, {
      id: "0f0f0f0f-0000-4000-8000-0000000000a3",
      name: "남의 것",
    });
    const { record } = await issueFor(
      inOrg(db, other),
      other,
      "0f0f0f0f-0000-4000-8000-0000000000a3",
      "o",
      T0,
    );
    expect(await revokeBridgeToken(db, ws, record.id, at(1))).toBe(false);
    expect((await rowsOf(other))[0]?.revokedAt).toBeNull();
    expect(await revokeBridgeToken(db, ws, "01999999-0000-7000-8000-000000000000", at(1))).toBe(false);
    const revokeOther = async (now: Date) =>
      revokeFor(inOrg(db, other), other, "0f0f0f0f-0000-4000-8000-0000000000a3", record.id, now);
    expect(await revokeOther(at(2))).toBe(true);
    expect(await revokeOther(at(3))).toBe(true);
    expect((await rowsOf(other))[0]?.revokedAt).toEqual(at(2));
  });
});

describe("Gateway 단위(멀티 Gateway 스펙 「바뀌는 표」 절)", () => {
  it("토큰은 발급한 Gateway 에 묶이고 검증이 그 Gateway 를 돌려준다", async () => {
    const a = await issueFor(db, ws, GW, "a", T0);
    const b = await issueFor(db, ws, GW2, "b", T0);
    expect(await verifyBridgeTokenDb(db, a.token)).toEqual({ tokenId: a.record.id, gatewayId: GW });
    expect(await verifyBridgeTokenDb(db, b.token)).toEqual({ tokenId: b.record.id, gatewayId: GW2 });
  });

  it("목록은 그 Gateway 의 토큰만, 다른 Gateway 의 토큰 id 로 폐기하면 false 이고 그 토큰은 그대로 통한다", async () => {
    const a = await issueFor(db, ws, GW, "a", T0);
    const b = await issueFor(db, ws, GW2, "b", T0);
    expect((await listFor(db, ws, GW, new Set())).map((t) => t.id)).toEqual([a.record.id]);
    expect(
      (await listFor(db, ws, GW2, new Set([a.record.id, b.record.id]))).map((t) => [t.id, t.connected]),
    ).toEqual([[b.record.id, true]]);
    expect(await revokeFor(db, ws, GW, b.record.id, at(1))).toBe(false);
    expect(await verifyBridgeTokenDb(db, b.token)).not.toBeNull();
  });

  it("Gateway 를 지우면 그 Gateway 의 토큰 행도 지워진다(FK cascade)", async () => {
    await issueFor(db, ws, GW, "a", T0);
    const b = await issueFor(db, ws, GW2, "b", T0);
    await rawSql(db, "DELETE FROM gateways WHERE id = $1", [GW]);
    expect((await rows()).map((r) => r.id)).toEqual([b.record.id]);
  });
});
