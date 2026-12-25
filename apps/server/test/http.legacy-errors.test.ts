import { breakDb } from "./helpers/db";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { bootTestApp, login } from "./helpers/app";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const JSON_TYPE = "application/json; charset=utf-8";

/** 이미 나간 러너·플러그인·데스크톱 앱이 읽는 모양이다 — 기대값을 새 오류 형식에 맞춰 고치지 않는다 */
describe("옛 주소의 오류는 글자까지 그대로다", () => {
  it("400 — 본문이 JSON 이 아니다", async () => {
    app = await bootTestApp();
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/auth/local",
      headers: { "content-type": "application/json" },
      payload: "{bad",
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers["content-type"]).toBe(JSON_TYPE);
    expect(Object.keys(res.json())).toEqual(["code", "message"]);
    expect(res.json().code).toBe("VALIDATION");
  });
  it("401 — 로그인 전 auth/me(데스크톱 앱이 code 를 읽는다)", async () => {
    app = await bootTestApp();
    const res = await app.fastify.inject({ method: "GET", url: "/api/v1/auth/me" });
    expect(res.statusCode).toBe(401);
    expect(res.headers["content-type"]).toBe(JSON_TYPE);
    expect(Object.keys(res.json())).toEqual(["code", "message"]);
    expect(res.json().code).toBe("UNAUTHORIZED");
  });
  it("404 — 없는 주소는 Fastify 의 모양", async () => {
    app = await bootTestApp();
    const res = await app.fastify.inject({ method: "GET", url: "/api/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toBe(JSON_TYPE);
    expect(res.body).toBe(
      '{"message":"Route GET:/api/v1/nope not found","error":"Not Found","statusCode":404}',
    );
  });
  it("404 — 있는 주소의 없는 것", async () => {
    app = await bootTestApp();
    const { headers } = await login(app);
    const res = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/channels/019a0000-0000-7000-8000-000000000000",
      headers,
    });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toBe(JSON_TYPE);
  });
  it("없는 주소에 깨진 본문을 보내도 옛 모양이다", async () => {
    app = await bootTestApp();
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/nope",
      headers: { "content-type": "application/json" },
      payload: "{bad",
    });
    expect(res.statusCode).toBe(400);
    expect(Object.keys(res.json())).toEqual(["code", "message"]);
  });
  it("413 — 본문이 너무 크다", async () => {
    app = await bootTestApp();
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/auth/local",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ token: "x".repeat(2 * 1024 * 1024) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.body).toBe('{"code":"VALIDATION","message":"Request body is too large"}');
  });
  it("500 — 뜻밖의 오류는 속을 드러내지 않는다", async () => {
    app = await bootTestApp();
    breakDb(app.db);
    const res = await app.fastify.inject({ method: "POST", url: `/hooks/${"a".repeat(43)}`, payload: {} });
    expect(res.statusCode).toBe(500);
    expect(res.headers["content-type"]).toBe(JSON_TYPE);
    expect(res.body).toBe('{"code":"INTERNAL","message":"internal error"}');
  });
});
