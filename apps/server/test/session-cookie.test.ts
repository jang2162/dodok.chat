/** 업데이트하기 전에 로그인한 브라우저 — 다시 로그인하지 않고 이어지고, 알림도 이어져야 한다 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { memberships } from "../src/db/schema";
import { bootTestApp, joinMember } from "./helpers/app";
import { cookieOf, loginSessionsOf, oldCookie, openSession } from "./helpers/session";

let app: App;
afterEach(() => app.close());

const me = (headers: Record<string, string>) => app.fastify.inject({ url: "/api/v1/auth/me", headers });
const sql = (text: string, values: unknown[] = []) => app.auth.old.pool.query(text, values);
const KEYS = { p256dh: "p", auth: "a" };
/** 0.21 이 적은 구독과 기기 — 옛 세션에 묶여 있다 */
async function oldPush(userId: string, sessionId: string): Promise<void> {
  await sql(
    `INSERT INTO push_subscriptions (id, user_id, session_id, endpoint, keys_json, created_at)
     VALUES (gen_random_uuid(), $1, $2, 'https://push.example/' || $2, $3, now())`,
    [userId, sessionId, JSON.stringify(KEYS)],
  );
  await sql(
    `INSERT INTO push_devices (id, user_id, session_id, platform, token, app_id, created_at, last_seen_at)
     VALUES (gen_random_uuid(), $1, $2, 'android', 'fcm-' || $2, 'chat.dodok.android', now(), now())`,
    [userId, sessionId],
  );
}
const pushOf = async (userId: string) =>
  (
    await sql(
      `SELECT session_id AS old, login_session_id AS login FROM push_subscriptions WHERE user_id = $1
       UNION ALL SELECT session_id, login_session_id FROM push_devices WHERE user_id = $1`,
      [userId],
    )
  ).rows;

describe("옛 쿠키를 낸 브라우저", () => {
  it("첫 응답이 새 쿠키로 바꿔 주고, 그 뒤로는 새 쿠키로 들어온다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    const before = await loginSessionsOf(app, bee.id);
    const old = await oldCookie(app, bee.id);
    const first = await me(old);
    expect(first.statusCode).toBe(200);
    expect(first.cookies.find((c) => c.name === "dodok.session_token")).toMatchObject({
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      maxAge: 30 * 86_400,
    });
    // 중간 캐시가 남의 쿠키를 돌려주지 않게
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(await loginSessionsOf(app, bee.id)).toHaveLength(before.length + 1);
    const second = await me({ cookie: `${old.cookie}; ${cookieOf(first.headers)}` });
    expect([second.statusCode, second.headers["set-cookie"]]).toEqual([200, undefined]);
  });

  it("한꺼번에 온 요청들이 세션을 하나만 만든다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    const before = await loginSessionsOf(app, bee.id);
    const old = await oldCookie(app, bee.id);
    const answers = await Promise.all(Array.from({ length: 8 }, () => me(old)));
    expect(answers.map((r) => r.statusCode)).toEqual(Array(8).fill(200));
    expect(await loginSessionsOf(app, bee.id)).toHaveLength(before.length + 1);
  });

  it("알림 구독과 기기가 새 세션으로 옮겨 가, 비밀번호를 바꿔도 이 브라우저의 알림은 남는다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    const [here, there] = [await oldCookie(app, bee.id), await oldCookie(app, bee.id)];
    await oldPush(bee.id, here.id);
    await oldPush(bee.id, there.id);
    const swapped = await me(here);
    const mine = (await loginSessionsOf(app, bee.id)).at(-1);
    const moved = [
      { old: null, login: mine },
      { old: null, login: mine },
    ];
    expect((await pushOf(bee.id)).filter((r) => r.login)).toEqual(moved);

    const changed = await app.fastify.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { cookie: `${here.cookie}; ${cookieOf(swapped.headers)}` },
      payload: { currentPassword: bee.password, newPassword: "a-brand-new-password" },
    });
    expect(changed.statusCode, changed.body).toBeLessThan(300);
    // 비밀번호를 바꾸면 세션의 번호도 바뀔 수 있다 — 남은 세션에 묶여 있어야 알림이 간다
    const left = await pushOf(bee.id);
    expect(left).toHaveLength(2);
    expect(await loginSessionsOf(app, bee.id)).toEqual([left[0]!.login]);
  });

  it("로그아웃하면 옛 세션도 끝나고 쿠키 둘을 모두 지운다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    const old = await oldCookie(app, bee.id);
    const first = await me(old);
    const both = { cookie: `${old.cookie}; ${cookieOf(first.headers)}` };
    const out = await app.fastify.inject({ method: "POST", url: "/api/v1/auth/logout", headers: both });
    expect(out.statusCode).toBe(200);
    for (const name of ["dodok.session", "dodok.session_token"])
      expect(out.cookies.find((c) => c.name === name)?.maxAge, name).toBe(0);
    expect((await me(old)).statusCode).toBe(401);
  });

  it("서명이 틀리거나, 기한이 지났거나, 비활성 멤버의 것이면 401 이고 쿠키를 굽지 않는다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    const before = await loginSessionsOf(app, bee.id);
    const old = await oldCookie(app, bee.id);
    const rejected = async (headers: Record<string, string>) => {
      const res = await me(headers);
      expect([res.statusCode, res.headers["set-cookie"]]).toEqual([401, undefined]);
    };
    await rejected({ cookie: old.cookie.replace(/.{6}$/, "AAA%3D") });
    await rejected({ cookie: old.cookie.slice(0, old.cookie.lastIndexOf(".")) });
    const active = (at: Date | null) =>
      app.db.update(memberships).set({ deactivatedAt: at }).where(eq(memberships.userId, bee.id));
    await active(new Date());
    await rejected(old);
    await active(null);
    await sql("UPDATE public.session SET expires_at = now() - interval '1 second' WHERE id = $1", [old.id]);
    await rejected(old);
    expect(await loginSessionsOf(app, bee.id)).toEqual(before);
  });

  it("세션을 먼저 엿보는 설치 파일 주소도 한 번만 바꾼다", async () => {
    app = await bootTestApp({}, { runnerDirs: [] });
    const old = await oldCookie(app, app.ownerUserId);
    const res = await app.fastify.inject({ url: "/api/v1/setup/runner.tgz", headers: old });
    expect(res.statusCode).toBe(404);
    expect(res.cookies.filter((c) => c.name === "dodok.session_token")).toHaveLength(1);
    expect(await loginSessionsOf(app, app.ownerUserId)).toHaveLength(1);
  });
});

it("스크립트의 값으로 온 요청에는 쿠키를 굽지 않는다", async () => {
  app = await bootTestApp();
  const { token } = await openSession(app, app.ownerUserId);
  const res = await me({ authorization: `Bearer ${token}` });
  expect([res.statusCode, res.headers["set-cookie"]]).toEqual([200, undefined]);
});
