/** 로그인 쿠키는 세션과 함께 늘어난다 — 세션을 늘린 REST 응답만, 쿠키로 들어온 요청에만 다시 굽는다 */
import { WIRE_PROTOCOL } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { io } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { SESSION_COOKIE, SESSION_MAX_AGE_S } from "../src/auth";
import { memberships, session } from "../src/db/schema";
import { bootTestApp } from "./helpers/app";
import { testEnv } from "./helpers/env";
import { openSession } from "./helpers/session";

const DAY = 24 * 3600_000;
const ORIGIN = testEnv.PUBLIC_URL as string;

let app: App;
afterEach(() => app.close());

const expiryOf = async (id: string): Promise<number> => {
  const [row] = await app.db.login.select().from(session).where(eq(session.id, id));
  return row!.expiresAt.getTime();
};
/** 이틀 전에 만들었거나 늘린 세션 — 다음 확인이 늘린다 */
async function aged(userId: string) {
  const s = await openSession(app, userId);
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_S * 1000 - 2 * DAY);
  await app.db.login.update(session).set({ expiresAt }).where(eq(session.id, s.id));
  return { ...s, expiresAt: expiresAt.getTime() };
}
const cookie = (value: string) => ({ cookie: `${SESSION_COOKIE}=${encodeURIComponent(value)}` });
const baked = (res: { cookies: { name: string }[] }) => res.cookies.filter((c) => c.name === SESSION_COOKIE);
const me = (headers: Record<string, string>) => app.fastify.inject({ url: "/api/v1/auth/me", headers });

describe("쿠키 늘리기", () => {
  it("세션을 늘린 응답이 같은 값을 30일로 다시 굽고, 다음 응답은 굽지 않는다", async () => {
    app = await bootTestApp();
    const s = await aged(app.ownerUserId);
    const first = await me(cookie(s.token));
    expect(first.statusCode).toBe(200);
    expect(baked(first)).toEqual([
      expect.objectContaining({
        value: s.token,
        maxAge: SESSION_MAX_AGE_S,
        httpOnly: true,
        sameSite: "Lax",
        path: "/",
      }),
    ]);
    // 중간 캐시가 남의 쿠키를 돌려주지 않게
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(await expiryOf(s.id)).toBeGreaterThan(s.expiresAt + DAY);

    const second = await me(cookie(s.token));
    expect(second.statusCode).toBe(200);
    expect(second.headers["set-cookie"]).toBeUndefined();
    expect(second.headers["cache-control"]).toBeUndefined();
  });

  it("PUBLIC_URL 이 https 면 다시 구운 쿠키도 Secure 다", async () => {
    app = await bootTestApp({ PUBLIC_URL: "https://dodok.example.com" });
    const s = await aged(app.ownerUserId);
    expect(baked(await me(cookie(s.token)))).toEqual([expect.objectContaining({ secure: true })]);
  });

  it("머리말로 낸 세션은 늘리기만 하고 쿠키를 굽지 않는다", async () => {
    app = await bootTestApp();
    const s = await aged(app.ownerUserId);
    const res = await me({ authorization: `Bearer ${s.token}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(await expiryOf(s.id)).toBeGreaterThan(s.expiresAt + DAY);
  });

  it("거절한 세션에는 굽지 않는다 — 서명이 틀림, 끝난 세션, 나간 멤버", async () => {
    app = await bootTestApp();
    const s = await aged(app.ownerUserId);
    const rejected = async (value: string) => {
      const res = await me(cookie(value));
      expect(res.statusCode).toBe(401);
      expect(res.headers["set-cookie"]).toBeUndefined();
    };
    await rejected(`${s.token.slice(0, -4)}AAA=`);
    await rejected(s.token.slice(0, s.token.lastIndexOf(".")));
    expect(await expiryOf(s.id)).toBe(s.expiresAt);

    await app.db.section(() => app.db.update(memberships).set({ deactivatedAt: new Date() }));
    await rejected(s.token);
    await app.db.section(() => app.db.update(memberships).set({ deactivatedAt: null }));

    await app.db.login
      .update(session)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(session.id, s.id));
    await rejected(s.token);
  });

  it("늘릴 때가 된 세션으로 로그아웃하면 쿠키를 지우기만 한다", async () => {
    app = await bootTestApp();
    const s = await aged(app.ownerUserId);
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { ...cookie(s.token), origin: ORIGIN },
    });
    expect(res.statusCode).toBe(200);
    expect(baked(res)).toEqual([expect.objectContaining({ value: "" })]);
  });

  it("실시간 연결은 세션을 늘리지 않고 쿠키도 굽지 않는다 — 쿠키를 구울 수 있는 응답이 늘리게 남겨 둔다", async () => {
    app = await bootTestApp();
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const s = await aged(app.ownerUserId);
    const socket = io(app.url, {
      transports: ["polling", "websocket"],
      reconnection: false,
      forceNew: true,
      auth: { protocol: WIRE_PROTOCOL },
      extraHeaders: { origin: ORIGIN, ...cookie(s.token) },
    });
    const answers: Response[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.on("connect", resolve);
      socket.on("connect_error", reject);
    });
    answers.push(await fetch(`${app.url}/socket.io/?EIO=4&transport=polling`, { headers: cookie(s.token) }));
    socket.disconnect();
    for (const res of answers) expect(res.headers.getSetCookie()).toEqual([]);
    expect(await expiryOf(s.id)).toBe(s.expiresAt);
    expect(baked(await me(cookie(s.token)))).toHaveLength(1);
  });

  it("세션을 먼저 엿보는 설치 파일 주소도 늘리면 굽는다", async () => {
    app = await bootTestApp({}, { runnerDirs: [] });
    const s = await aged(app.ownerUserId);
    const res = await app.fastify.inject({ url: "/api/v1/setup/runner.tgz", headers: cookie(s.token) });
    expect(res.statusCode).toBe(404);
    expect(baked(res)).toHaveLength(1);
  });
});
