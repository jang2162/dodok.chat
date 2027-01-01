import { breakDb } from "./helpers/db";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { workspaces } from "../src/db/schema";
import { bootTestApp } from "./helpers/app";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("createApp", () => {
  it("/healthz 는 인증 없이 {ok, db} 만 낸다 — 워크스페이스 id·어댑터 상태는 싣지 않는다", async () => {
    const adapter = new FakeAdapter();
    adapter.setGatewayState({ gateway: "down", bridge: "down" });
    app = await bootTestApp({}, { adapters: [adapter] });
    const res = await app.fastify.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: "ok" });
    expect(res.json()).not.toHaveProperty("workspace");
    expect(res.json()).not.toHaveProperty("adapter");
    expect(res.body).not.toContain(app.workspaceId);
  });
  it("/healthz 는 db 가 닫혀 있으면 503 {ok:false, db:error}", async () => {
    app = await bootTestApp();
    breakDb(app.db);
    const res = await app.fastify.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false, db: "error" });
  });
  it("/health 는 살아 있음만, /ready 는 db 까지 본다", async () => {
    app = await bootTestApp();
    const health = await app.fastify.inject({ method: "GET", url: "/health" });
    expect([health.statusCode, health.json()]).toEqual([200, { status: "ok" }]);
    const ready = await app.fastify.inject({ method: "GET", url: "/ready" });
    expect([ready.statusCode, ready.json()]).toEqual([200, { status: "ready", checks: { database: "ok" } }]);
    expect((await app.fastify.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    breakDb(app.db);
    const down = await app.fastify.inject({ method: "GET", url: "/ready" });
    expect(down.statusCode).toBe(503);
    expect(down.headers["content-type"]).toContain("application/problem+json");
    expect(down.json()).toMatchObject({ code: "unavailable", checks: { database: "failed" } });
  });
  it("/api/config 는 로그인 없이 공개 값만 낸다", async () => {
    app = await bootTestApp();
    const res = await app.fastify.inject({ method: "GET", url: "/api/config" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    // auth 는 로그인 화면이 그릴 것이다. 사람, 조직 이름, 첫 설정의 키는 여기에 없다
    expect(res.json()).toEqual({
      deploymentMode: "selfhost",
      publicUrl: "http://localhost:5173",
      auth: {
        methods: ["password"],
        secondFactors: ["totp", "passkey"],
        setup: { required: false },
        singleAccount: false,
        localToken: true,
      },
    });
  });
  it("모든 답에 요청 번호가 붙고, 믿을 수 없는 번호는 되돌려 주지 않는다", async () => {
    app = await bootTestApp();
    const id = async (sent?: string) =>
      (
        await app!.fastify.inject({
          method: "GET",
          url: "/healthz",
          headers: sent === undefined ? {} : { "x-request-id": sent },
        })
      ).headers["x-request-id"];
    expect(await id()).toMatch(/^[0-9a-f-]{36}$/);
    expect(await id("trace-0123456789")).toBe("trace-0123456789");
    expect(await id("줄\u0001바꿈 <b>")).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("워크스페이스가 없으면 부팅 때 하나 만든다", async () => {
    app = await bootTestApp();
    const rows = await app.db.select().from(workspaces);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe("dodok");
    expect(rows[0]?.id).toBe(app.workspaceId);
  });
  it("Fastify 의 4xx(잘못된 JSON)는 500 이 아니라 그 상태 코드와 ApiError 로 답한다", async () => {
    app = await bootTestApp();
    const res = await app.fastify.inject({
      method: "POST",
      url: "/healthz",
      headers: { "content-type": "application/json" },
      payload: "{bad",
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(res.json()).toEqual({
      code: expect.stringMatching(/^(VALIDATION|NOT_FOUND)$/),
      message: expect.any(String),
    });
  });
  it("DODOK_DATA_DIR 이 없으면 부팅 때 만든다", async () => {
    const base = mkdtempSync(join(tmpdir(), "dodok-app-"));
    const dir = join(base, "nested");
    try {
      app = await bootTestApp({ DODOK_DATA_DIR: dir });
      expect(existsSync(dir)).toBe(true);
    } finally {
      await app?.close();
      app = undefined;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
