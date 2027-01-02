/** 로그인 쿠키가 길게 이어지는 것과, 거기 묶인 알림 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { bootTestApp, joinMember } from "./helpers/app";
import { testEnv } from "./helpers/env";
import { cookieOf, loginSessionsOf, openSession } from "./helpers/session";

let app: App;
afterEach(() => app.close());

const call = (method: "GET" | "POST", url: string, cookie: string, payload?: object) =>
  app.fastify.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
const me = (cookie: string) => call("GET", "/api/v1/auth/me", cookie);
const sql = (text: string, values: unknown[] = []) => app.db.pg.pool.query(text, values);

describe("로그인 쿠키", () => {
  it("하루가 지나면 기간을 늘린 쿠키를 다시 준다 — 중간 캐시가 남의 것을 돌려주지 않게 한다", async () => {
    app = await bootTestApp();
    const { id, cookie } = await openSession(app, app.ownerUserId);
    expect((await me(cookie)).headers["set-cookie"]).toBeUndefined();
    await sql("UPDATE core.session SET expires_at = now() + interval '28 days' WHERE id = $1", [id]);
    const res = await me(cookie);
    expect(res.cookies.find((c) => c.name === "dodok.session_token")).toMatchObject({
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      maxAge: 30 * 86_400,
    });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(await loginSessionsOf(app, app.ownerUserId)).toEqual([id]);
  });

  it("0.21 까지의 쿠키와, 그때의 스크립트가 쓰던 머리말은 로그인하지 않은 것과 같다", async () => {
    app = await bootTestApp();
    const token = "a".repeat(32);
    const signature = createHmac("sha256", testEnv.AUTH_SECRET!).update(token).digest("base64");
    const old = await me(`dodok.session=${encodeURIComponent(`${token}.${signature}`)}`);
    expect([old.statusCode, old.headers["set-cookie"]]).toEqual([401, undefined]);
    const script = await app.fastify.inject({
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${token}.${signature}` },
    });
    expect(script.statusCode).toBe(401);
  });
});

it("비밀번호를 바꿔도 이 브라우저의 알림은 남고, 다른 기기의 것은 그 로그인과 함께 지워진다", async () => {
  app = await bootTestApp();
  const bee = await joinMember(app);
  const other = await openSession(app, bee.id);
  const keys = { p256dh: "p".repeat(87), auth: "a".repeat(22) };
  for (const [name, cookie] of [
    ["here", bee.cookie],
    ["there", other.cookie],
  ]) {
    const endpoint = `https://push.example.com/${name}`;
    const res = await call("POST", "/api/v1/push/subscriptions", cookie!, { endpoint, keys });
    expect(res.statusCode, res.body).toBe(204);
  }
  const changed = await call("POST", "/api/auth/change-password", bee.cookie, {
    currentPassword: bee.password,
    newPassword: "a-brand-new-password",
  });
  expect(changed.statusCode, changed.body).toBeLessThan(300);
  expect((await me(cookieOf(changed.headers) || bee.cookie)).statusCode).toBe(200);
  const [left] = await loginSessionsOf(app, bee.id);
  expect((await sql("SELECT endpoint, login_session_id AS login FROM push_subscriptions")).rows).toEqual([
    { endpoint: "https://push.example.com/here", login: left },
  ]);
});
