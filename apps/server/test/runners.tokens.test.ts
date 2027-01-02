import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { RUNNER_ATTACHMENTS_PATH, RunnerTokenRecord, RunnerTokenSelf } from "@dodok/shared";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import type { Db } from "../src/db/client";
import { bridgeTokens, opsEvents, runnerTokens, users } from "../src/db/schema";
import { HttpError } from "../src/http/errors";
import {
  activeRunnerTokenCount,
  issueRunnerToken,
  listRunnerTokens,
  RUNNER_TOKEN_LAST_USED_INTERVAL_MS,
  revokeRunnerToken,
  verifyRunnerTokenDb,
} from "../src/modules/runners/tokens";
import { issueBridgeToken, verifyBridgeTokenDb } from "../src/modules/setup/tokens";
import { bootTestApp, login, TEST_OWNER_PASSWORD } from "./helpers/app";
import { signInWeb } from "./helpers/session";
import { newTestDb, rawSql, inOrg } from "./helpers/db";
import { FAKE_GATEWAY_ID, insertGateway } from "./helpers/gateways";
import { seedWorkspace } from "./helpers/seed";

const T0 = new Date("2026-09-27T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

let db: Db;
let ws: string;

beforeEach(async () => {
  db = await newTestDb();
  ws = (await seedWorkspace(db)).workspaceId;
});

/** 이 워크스페이스의 두 번째 사용자 — 주인 칸이 users 를 가리킨다 */
async function seedWorkspaceUser(): Promise<{ userId: string }> {
  const userId = randomUUID();
  await db.insert(users).values({
    id: userId,
    workspaceId: ws,
    handle: "mia",
    displayName: "mia",
    authProvider: "local",
    createdAt: T0,
  });
  return { userId };
}

const rows = async () => db.select().from(runnerTokens);

describe("issueRunnerToken", () => {
  it("발급한 러너 토큰은 주인(발급한 사람)을 행과 기록에 남긴다", async () => {
    const { userId } = await seedWorkspaceUser();
    const { record } = await issueRunnerToken(db, ws, "mac", userId, T0);
    expect((await rows())[0]?.ownerUserId).toBe(userId);
    expect(record.ownerUserId).toBe(userId);
  });

  it("원문은 drn_ + base64url 43자, 기록은 계약 모양이고 prefix 는 drn_ 뒤 6자", async () => {
    const { token, record } = await issueRunnerToken(db, ws, "  macbook  ", null, T0);
    expect(token).toMatch(/^drn_[A-Za-z0-9_-]{43}$/);
    expect(RunnerTokenRecord.parse(record)).toEqual(record);
    expect(record).toMatchObject({
      label: "macbook",
      prefix: token.slice(4, 10),
      createdAt: T0.toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      connected: false,
    });
  });

  it("DB 에는 원문이 없다 — 행 전체 JSON 에 원문의 어떤 12자 조각도 없고 hash 는 sha256(원문)", async () => {
    const { token } = await issueRunnerToken(db, ws, "a", null, T0);
    const dump = JSON.stringify(await rawSql(db, "SELECT * FROM runner_tokens"));
    for (let i = 0; i + 12 <= token.length; i += 1) expect(dump).not.toContain(token.slice(i, i + 12));
    expect((await rows())[0]?.hash).toBe(createHash("sha256").update(token).digest("hex"));
  });

  it("브리지 토큰 표에는 쓰지 않는다", async () => {
    await issueRunnerToken(db, ws, "a", null, T0);
    expect(await db.select().from(bridgeTokens)).toEqual([]);
  });

  it("라벨이 비었거나 61자면 VALIDATION", async () => {
    for (const label of ["", "   ", "x".repeat(61)]) {
      const run = async () => issueRunnerToken(db, ws, label, null, T0);
      await expect(run()).rejects.toThrow(HttpError);
      try {
        await run();
      } catch (err) {
        expect((err as HttpError).body.code).toBe("VALIDATION");
      }
    }
    expect(await rows()).toEqual([]);
  });
});

describe("verifyRunnerTokenDb", () => {
  it("활성 토큰이면 id·라벨, 틀린 값·빈 값·문자열 아님은 null", async () => {
    const { token, record } = await issueRunnerToken(db, ws, "laptop", null, T0);
    expect(await verifyRunnerTokenDb(db, token, T0)).toEqual({ tokenId: record.id, label: "laptop" });
    for (const presented of [`${token}x`, "", undefined, null, 42, { token }]) {
      expect(await verifyRunnerTokenDb(db, presented, T0)).toBeNull();
    }
  });

  it("브리지 토큰으로는 러너가 못 붙고, 러너 토큰으로는 브리지가 못 붙는다", async () => {
    await insertGateway(db, ws);
    const bridge = (await issueBridgeToken(db, ws, FAKE_GATEWAY_ID, "gw", T0)).token;
    const runner = (await issueRunnerToken(db, ws, "laptop", null, T0)).token;
    expect(await verifyRunnerTokenDb(db, bridge, T0)).toBeNull();
    expect(await verifyBridgeTokenDb(db, runner, T0)).toBeNull();
  });

  it("폐기한 토큰은 null", async () => {
    const { token, record } = await issueRunnerToken(db, ws, "laptop", null, T0);
    expect(await revokeRunnerToken(db, ws, record.id, at(1))).toBe(true);
    expect(await verifyRunnerTokenDb(db, token, at(2))).toBeNull();
  });

  it("통과하면 lastUsedAt 을 채우고, 간격 안의 재검증은 쓰지 않는다", async () => {
    const { token } = await issueRunnerToken(db, ws, "laptop", null, T0);
    await verifyRunnerTokenDb(db, token, at(10));
    expect((await rows())[0]?.lastUsedAt).toEqual(at(10));
    await verifyRunnerTokenDb(db, token, at(10 + RUNNER_TOKEN_LAST_USED_INTERVAL_MS - 1));
    expect((await rows())[0]?.lastUsedAt).toEqual(at(10));
    await verifyRunnerTokenDb(db, token, at(10 + RUNNER_TOKEN_LAST_USED_INTERVAL_MS));
    expect((await rows())[0]?.lastUsedAt).toEqual(at(10 + RUNNER_TOKEN_LAST_USED_INTERVAL_MS));
  });

  it("touch: false 면 통과해도 lastUsedAt 을 쓰지 않는다", async () => {
    const { token, record } = await issueRunnerToken(db, ws, "laptop", null, T0);
    expect(await verifyRunnerTokenDb(db, token, at(10), { touch: false })).toEqual({
      tokenId: record.id,
      label: "laptop",
    });
    expect((await rows())[0]?.lastUsedAt).toBeNull();
  });
});

describe("listRunnerTokens·revokeRunnerToken·activeRunnerTokenCount", () => {
  it("폐기한 것까지 새것부터, connected 는 주어진 id 집합으로", async () => {
    const a = (await issueRunnerToken(db, ws, "a", null, at(1))).record;
    const b = (await issueRunnerToken(db, ws, "b", null, at(2))).record;
    const c = (await issueRunnerToken(db, ws, "c", null, at(3))).record;
    await revokeRunnerToken(db, ws, b.id, at(4));
    const list = await listRunnerTokens(db, ws, new Set([a.id, c.id]));
    expect(list.map((r) => [r.label, r.connected, r.revokedAt])).toEqual([
      ["c", true, null],
      ["b", false, at(4).toISOString()],
      ["a", true, null],
    ]);
    expect(await activeRunnerTokenCount(db, ws)).toBe(2);
  });

  it("다른 워크스페이스의 토큰은 목록·폐기·개수에서 빠진다", async () => {
    const other = (await seedWorkspace(db, { userHandle: "other" })).workspaceId;
    const theirs = (await issueRunnerToken(inOrg(db, other), other, "theirs", null, T0)).record;
    await issueRunnerToken(db, ws, "mine", null, T0);
    expect((await listRunnerTokens(db, ws, new Set())).map((r) => r.label)).toEqual(["mine"]);
    expect(await revokeRunnerToken(db, ws, theirs.id, T0)).toBe(false);
    expect(await activeRunnerTokenCount(db, ws)).toBe(1);
    expect(await activeRunnerTokenCount(inOrg(db, other), other)).toBe(1);
  });

  it("이미 폐기된 행은 처음 revokedAt 을 지키고 true, 없는 id 는 false", async () => {
    const { record } = await issueRunnerToken(db, ws, "a", null, T0);
    expect(await revokeRunnerToken(db, ws, record.id, at(1))).toBe(true);
    expect(await revokeRunnerToken(db, ws, record.id, at(2))).toBe(true);
    expect((await rows())[0]?.revokedAt).toEqual(at(1));
    expect(await revokeRunnerToken(db, ws, "01a09fc9-d204-7551-89d6-38544d07a101", at(3))).toBe(false);
  });
});

describe("GET /api/v1/setup/runner-tokens/self — 러너 토큰이 자기 id 를 묻는다(데스크톱 스펙 6.4.3)", () => {
  const SELF = "/api/v1/setup/runner-tokens/self";
  let app: App;

  beforeEach(async () => {
    app = await bootTestApp(
      {},
      {
        adapters: [new FakeAdapter()],
        runnerAdapter: true,
        runnerDirs: [],
        limits: { bridgeFail: { maxFailures: 3, windowMs: 60_000, blockMs: 60_000, maxAddresses: 1024 } },
      },
    );
  });
  afterEach(async () => {
    await app.close();
  });

  const self = (headers: Record<string, string>) => app.fastify.inject({ method: "GET", url: SELF, headers });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it("returns id and label for a valid runner token", async () => {
    const { token, record } = await issueRunnerToken(app.db, app.workspaceId, "macbook", null);
    const res = await self(bearer(token));
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(RunnerTokenSelf.parse(res.json())).toEqual({ id: record.id, label: "macbook" });
  });

  it("401 for a revoked or unknown token and counts a failure on the shared guard", async () => {
    const { token: live } = await issueRunnerToken(app.db, app.workspaceId, "live", null);
    const { token: revoked, record } = await issueRunnerToken(app.db, app.workspaceId, "old", null);
    await revokeRunnerToken(app.db, app.workspaceId, record.id);
    expect((await self(bearer(revoked))).statusCode).toBe(401);
    expect((await self(bearer(`drn_${"x".repeat(43)}`))).statusCode).toBe(401);
    expect(await app.db.select().from(opsEvents)).toEqual([]);
    // 셋째 실패로 막힌다 — 핸드셰이크·첨부와 같은 카운터라 그 뒤에는 맞는 토큰도 429
    expect((await self(bearer("wrong"))).statusCode).toBe(401);
    const blocked = await self(bearer(live));
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: "RATE_LIMITED" });
    // 따로 만든 카운터가 아니다 — 러너 첨부 HTTP 도 같은 주소를 막는다(맞는 토큰이면 없는 id 라 404 였을 것)
    const attachment = await app.fastify.inject({
      method: "GET",
      url: `${RUNNER_ATTACHMENTS_PATH}/${randomUUID()}`,
      headers: bearer(live),
    });
    expect(attachment.statusCode).toBe(429);
    const events = await app.db.select().from(opsEvents);
    expect(events.filter((e) => e.kind === "bridge_auth_blocked").map((e) => e.detail)).toEqual([
      { ipPrefix: "127.0.0.0/24", path: "runner" },
    ]);
  });

  it("401 with only a session cookie", async () => {
    const { cookie: session } = await login(app);
    const { token: live } = await issueRunnerToken(app.db, app.workspaceId, "live", null);
    const cookie = await signInWeb(app, "owner", TEST_OWNER_PASSWORD);
    // 그 쿠키는 세션으로는 통한다 — 이 경로만 세션을 받지 않는다
    expect(
      (await app.fastify.inject({ method: "GET", url: "/api/v1/setup/runner-tokens", headers: cookie }))
        .statusCode,
    ).toBe(200);
    // Bearer 가 아예 없으면 맞혀 보는 시도가 아니다 — 한도(3)만큼 불러도 공용 실패 카운터가 차지 않는다
    for (let i = 0; i < 3; i++) expect((await self(cookie)).statusCode).toBe(401);
    expect((await self(bearer(live))).statusCode).toBe(200);
    expect(await app.db.select().from(opsEvents)).toEqual([]);
    // 세션 토큰을 Bearer 로 내밀면 틀린 러너 토큰이다
    expect((await self(bearer(session))).statusCode).toBe(401);
  });

  it("self does not update lastUsedAt", async () => {
    const { token, record } = await issueRunnerToken(app.db, app.workspaceId, "macbook", null);
    expect((await self(bearer(token))).statusCode).toBe(200);
    const row = (await app.db.select().from(runnerTokens)).find((r) => r.id === record.id);
    // 앱의 러너 점검이 한 번도 붙지 않은 러너를 「설치됨」으로 만들지 않는다(웹 RunnerDetail 은 lastUsedAt 으로 본다)
    expect(row?.lastUsedAt).toBeNull();
  });

  it("does not include the token or owner fields in the body", async () => {
    const { cookie: session } = await login(app);
    const issued = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/setup/runner-tokens",
      headers: { cookie: session },
      payload: { label: "mac" },
    });
    const { token } = issued.json() as { token: string };
    const res = await self(bearer(token));
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json() as object).sort()).toEqual(["id", "label"]);
    expect(res.body).not.toContain(token.slice(4, 16));
  });
});
