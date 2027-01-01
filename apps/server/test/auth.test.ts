/** 사람의 로그인 — 화면이 쓰는 길, 업데이트하기 전에 열어 둔 화면의 길, 옛 로컬 토큰을 쓰는 스크립트의 길 */
import { User } from "@dodok/shared";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { DEACTIVATED_LOGIN } from "../src/auth";
import { verifyOldHash } from "../src/auth/previous-token";
import { RELOAD_TO_SIGN_IN } from "../src/auth/routes";
import { memberships, users, workspaces } from "../src/db/schema";
import { bootTestApp, joinMember, login, TEST_LOCAL_TOKEN } from "./helpers/app";
import { cookieOf, signInWeb } from "./helpers/session";

let app: App;
afterEach(() => app.close());

const roomy = { limits: { localLoginPerMin: 100 } };
type Headers = Record<string, string>;
const post = (url: string, payload?: object, headers: Headers = {}) =>
  app.fastify.inject({ method: "POST", url, headers, ...(payload ? { payload } : {}) });
const signIn = (login: string, password: string) => post("/api/auth/sign-in", { login, password });
const local = (payload: object, headers?: Headers) => post("/api/v1/auth/local", payload, headers);
const me = (headers: Headers) => app.fastify.inject({ url: "/api/v1/auth/me", headers });
const status = async (headers: Headers) => (await me(headers)).statusCode;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const rows = async <T>(text: string, values: unknown[] = []) =>
  (await app.auth.old.pool.query(text, values)).rows as T[];
const oldHashOf = async (userId: string) =>
  (await rows<{ password: string }>("SELECT password FROM public.account WHERE user_id = $1", [userId]))[0]!
    .password;
const setDeactivated = (userId: string, at: Date | null) =>
  app.db.update(memberships).set({ deactivatedAt: at }).where(eq(memberships.userId, userId));

describe("웹 로그인", () => {
  it("소유자는 owner 와 옛 토큰 값으로 들어온다. 응답에는 세션 값이 없다", async () => {
    app = await bootTestApp();
    const res = await signIn("owner", TEST_LOCAL_TOKEN);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in", user: { id: app.ownerUserId } });
    const session = res.cookies.find((c) => c.name === "dodok.session_token");
    expect(session).toMatchObject({ httpOnly: true, path: "/", sameSite: "Lax" });
    expect(session?.secure).toBeFalsy();
    expect(res.body).not.toContain(session!.value.split(".")[0]);

    const mine = await me({ cookie: cookieOf(res.headers) });
    expect(mine.json()).toEqual({
      user: expect.objectContaining({ id: app.ownerUserId, handle: "owner" }),
      workspaceId: app.workspaceId,
      workspace: { id: app.workspaceId, name: "dodok" },
      role: "owner",
      status: { mode: "auto", modeUntil: null, message: null, dndAllowApprovals: true },
    });
    expect(User.parse(mine.json().user)).toEqual(mine.json().user);
  });

  it("멤버는 가입한 이메일로 들어온다 — 대소문자는 가리지 않는다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    expect((await signIn("BEE@Example.com", bee.password)).json()).toMatchObject({ user: { id: bee.id } });
    const wrong = await signIn(bee.email, "wrong-wrong-wrong");
    const nobody = await signIn("nobody@example.com", "wrong-wrong-wrong");
    expect([wrong.statusCode, nobody.statusCode]).toEqual([401, 401]);
    const { requestId: _a, instance: _b, ...left } = wrong.json();
    const { requestId: _c, instance: _d, ...right } = nobody.json();
    expect(left).toEqual(right);
  });

  it("PUBLIC_URL 이 https 면 쿠키에 Secure 가 붙고, http 로 온 비밀번호는 받지 않는다", async () => {
    app = await bootTestApp({ PUBLIC_URL: "https://chat.example.com", TRUST_PROXY: "127.0.0.1/32" });
    expect((await signIn("owner", TEST_LOCAL_TOKEN)).statusCode).toBe(403);
    const res = await post(
      "/api/auth/sign-in",
      { login: "owner", password: TEST_LOCAL_TOKEN },
      { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.5" },
    );
    expect(res.statusCode).toBe(200);
    expect(res.cookies.every((c) => c.secure)).toBe(true);
  });

  it("로그아웃하면 그 세션만 끝난다", async () => {
    app = await bootTestApp();
    const [one, two] = [
      await signInWeb(app, "owner", TEST_LOCAL_TOKEN),
      await signInWeb(app, "owner", TEST_LOCAL_TOKEN),
    ];
    const out = await post("/api/v1/auth/logout", undefined, one);
    expect([out.statusCode, out.json()]).toEqual([200, { ok: true }]);
    expect([await status(one), await status(two)]).toEqual([401, 200]);
    expect((await post("/api/auth/sign-out", undefined, two)).statusCode).toBeLessThan(300);
    expect(await status(two)).toBe(401);
  });

  it("비활성 멤버는 비밀번호가 맞을 때만 비활성이라고 듣는다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    await setDeactivated(bee.id, new Date());
    const blocked = await signIn(bee.email, bee.password);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ reason: "account_blocked", userMessage: DEACTIVATED_LOGIN });
    expect(blocked.headers["set-cookie"]).toBeUndefined();
    const wrong = await signIn(bee.email, "wrong-wrong-wrong");
    expect(wrong.statusCode).toBe(401);
    expect(wrong.body).not.toContain("비활성");
    expect(await status(bee)).toBe(401);
    await setDeactivated(bee.id, null);
    expect((await signIn(bee.email, bee.password)).statusCode).toBe(200);
  });

  it("멤버 행이 없는 계정은 들이지 않는다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    await app.db.delete(memberships).where(eq(memberships.userId, bee.id));
    expect((await signIn(bee.email, bee.password)).statusCode).toBe(403);
  });
});

describe("비밀번호 변경", () => {
  it("바꾼 브라우저만 남는다. 옛 표에도 적어 앞 버전으로 되돌려도 새 비밀번호로 들어온다", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    const other = await signInWeb(app, bee.email, bee.password);
    const next = "a-brand-new-password";
    const res = await post(
      "/api/auth/change-password",
      { currentPassword: bee.password, newPassword: next },
      { cookie: bee.cookie },
    );
    expect(res.statusCode, res.body).toBeLessThan(300);
    const kept = cookieOf(res.headers) || bee.cookie;
    expect([await status({ cookie: kept }), await status(other)]).toEqual([200, 401]);
    const hash = await oldHashOf(bee.id);
    expect([await verifyOldHash(hash, next), await verifyOldHash(hash, bee.password)]).toEqual([true, false]);
  });

  it("소유자의 것은 옛 표에 적지 않는다 — 앞 버전이 뜰 때 토큰으로 되돌린다", async () => {
    app = await bootTestApp();
    const owner = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const before = await oldHashOf(app.ownerUserId);
    const res = await post(
      "/api/auth/change-password",
      { currentPassword: TEST_LOCAL_TOKEN, newPassword: "chosen-by-the-boss" },
      owner,
    );
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await oldHashOf(app.ownerUserId)).toBe(before);
    expect((await signIn("owner", TEST_LOCAL_TOKEN)).statusCode).toBe(401);
  });

  it("업데이트하기 전에 열어 둔 화면의 주소도 같은 일을 한다 — 틀린 현재 비밀번호는 400 field current", async () => {
    app = await bootTestApp({}, roomy);
    const bee = await joinMember(app);
    const change = (current: string, next: string) =>
      post("/api/v1/me/password", { current, next }, { cookie: bee.cookie });
    const wrong = await change("wrong-wrong-wrong", "a-brand-new-password");
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ code: "VALIDATION", details: { field: "current" } });
    expect((await change(bee.password, "a-brand-new-password")).statusCode).toBe(204);
    expect((await signIn(bee.email, "a-brand-new-password")).statusCode).toBe(200);
  });

  it("바꾸면 관리자가 앞서 낸 재설정 링크가 무효가 된다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const bee = await joinMember(app);
    const link = await post(`/api/v1/members/${bee.id}/reset-link`, {}, owner);
    const key = (link.json() as { token: string }).token;
    expect((await post("/api/auth/recover/check", { key })).statusCode).toBe(200);
    const changed = await post(
      "/api/auth/change-password",
      { currentPassword: bee.password, newPassword: "a-brand-new-password" },
      { cookie: bee.cookie },
    );
    expect(changed.statusCode, changed.body).toBeLessThan(300);
    expect((await post("/api/auth/recover/check", { key })).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe("업데이트하기 전에 열어 둔 로그인 화면", () => {
  it("이메일과 비밀번호는 새 쿠키로 로그인된다. 틀리면 같은 문구로 401", async () => {
    app = await bootTestApp({}, roomy);
    const bee = await joinMember(app);
    const res = await local({ email: bee.email, password: bee.password });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ user: expect.objectContaining({ id: bee.id }) });
    expect(await status({ cookie: cookieOf(res.headers) })).toBe(200);
    for (const payload of [
      { email: bee.email, password: "wrong-wrong-wrong" },
      { email: "nobody@example.com", password: "wrong-wrong-wrong" },
    ]) {
      const wrong = await local(payload);
      expect([wrong.statusCode, wrong.json()]).toEqual([
        401,
        { code: "UNAUTHORIZED", message: "이메일 또는 비밀번호가 맞지 않습니다" },
      ]);
    }
  });

  it("비활성 멤버는 403 MEMBER_DEACTIVATED", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    await setDeactivated(bee.id, new Date());
    const res = await local({ email: bee.email, password: bee.password });
    expect([res.statusCode, res.json()]).toEqual([
      403,
      { code: "MEMBER_DEACTIVATED", message: DEACTIVATED_LOGIN },
    ]);
  });

  it("「소유자 로컬 토큰으로 로그인」은 새로고침하라고 답한다 — 세션을 주지 않는다", async () => {
    app = await bootTestApp({}, roomy);
    for (const headers of [{ origin: "http://localhost:5173" }, { "sec-fetch-site": "same-origin" }]) {
      const res = await local({ token: TEST_LOCAL_TOKEN }, headers as unknown as Headers);
      expect([res.statusCode, res.json().message]).toEqual([409, RELOAD_TO_SIGN_IN]);
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(res.body).not.toContain("sessionToken");
    }
  });
});

describe("옛 로컬 토큰을 쓰는 스크립트", () => {
  it("쿠키 없이 Authorization 에서만 통하는 값을 받는다", async () => {
    app = await bootTestApp({}, roomy);
    const res = await local({ token: TEST_LOCAL_TOKEN });
    expect(res.statusCode).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    const { sessionToken, user } = res.json() as { sessionToken: string; user: User };
    expect(user.id).toBe(app.ownerUserId);
    expect(await status(bearer(sessionToken))).toBe(200);
    for (const name of ["dodok.session", "dodok.session_token"])
      expect(await status({ cookie: `${name}=${encodeURIComponent(sessionToken)}` }), name).toBe(401);
    expect((await local({ token: "wrong-wrong-wrong-1" })).statusCode).toBe(401);
  });

  it("비밀번호와 로그인 수단은 바꾸지 못한다", async () => {
    app = await bootTestApp({}, roomy);
    const { headers } = await login(app);
    const old = { current: TEST_LOCAL_TOKEN, next: "a-brand-new-password" };
    expect((await post("/api/v1/me/password", old, headers)).statusCode).toBe(403);
    for (const route of app.auth.routes.filter((r) =>
      /security|confirm|totp|passkeys$|change/.test(r.path),
    )) {
      const res = await app.fastify.inject({
        method: route.method,
        url: route.path,
        headers,
        ...(route.method === "POST"
          ? { payload: { currentPassword: TEST_LOCAL_TOKEN, newPassword: "a-brand-new-password" } }
          : {}),
      });
      expect(res.statusCode, route.path).toBe(401);
    }
    expect((await signIn("owner", TEST_LOCAL_TOKEN)).statusCode).toBe(200);
  });

  it("소유자가 비밀번호를 바꿔도 옛 토큰은 남지만, 이미 받은 값은 끊긴다", async () => {
    app = await bootTestApp({}, roomy);
    const script = await login(app);
    const owner = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const changed = await post(
      "/api/auth/change-password",
      { currentPassword: TEST_LOCAL_TOKEN, newPassword: "chosen-by-the-boss" },
      owner,
    );
    expect(changed.statusCode, changed.body).toBeLessThan(300);
    expect(await status(script.headers)).toBe(401);
    expect(await status((await login(app)).headers)).toBe(200);
  });

  it("기한이 지나거나 폐기하면 통하지 않는다. 받은 값도 토큰의 기한을 넘겨 살지 않는다", async () => {
    app = await bootTestApp({}, roomy);
    await rows("UPDATE previous_token SET expires_at = now() + interval '1 hour'");
    const { headers } = await login(app);
    const [session] = await rows<{ soon: boolean }>(
      "SELECT expires_at <= now() + interval '1 hour' AS soon FROM public.session",
    );
    expect(session?.soon).toBe(true);
    expect(await status(headers)).toBe(200);
    await rows("UPDATE previous_token SET expires_at = now() - interval '1 second'");
    expect((await local({ token: TEST_LOCAL_TOKEN })).statusCode).toBe(401);
    await rows("UPDATE previous_token SET expires_at = now() + interval '1 day', revoked_at = now()");
    expect((await local({ token: TEST_LOCAL_TOKEN })).statusCode).toBe(401);
  });

  it("1분에 5회까지다. 6번째는 맞는 토큰도 429", async () => {
    app = await bootTestApp();
    for (let i = 0; i < 5; i++)
      expect((await local({ token: `wrong-token-${i}-xxxx` })).statusCode).toBe(401);
    const sixth = await local({ token: TEST_LOCAL_TOKEN });
    expect([sixth.statusCode, sixth.json().code]).toEqual([429, "RATE_LIMITED"]);
  });
});

describe("들어올 수 없는 값", () => {
  it("DB 에 있는 값만으로는 들어오지 못한다 — 어느 표의 어느 칸도, 어느 자리에 넣어도", async () => {
    app = await bootTestApp({}, roomy);
    await login(app);
    const { cookie } = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    expect(await status({ cookie })).toBe(200);
    const stored = await rows<Record<string, unknown>>(
      `SELECT to_jsonb(s) AS row FROM public.session s UNION ALL SELECT to_jsonb(s) FROM core.session s
       UNION ALL SELECT to_jsonb(t) FROM previous_token t`,
    );
    const values = stored
      .flatMap(({ row }) => Object.values(row as object))
      .filter((v) => typeof v === "string");
    expect(values.length).toBeGreaterThan(8);
    for (const value of values as string[]) {
      const text = encodeURIComponent(value);
      for (const headers of [
        bearer(text),
        { cookie: `dodok.session=${text}` },
        { cookie: `dodok.session_token=${text}` },
      ])
        expect(await status(headers as Headers), JSON.stringify(headers)).toBe(401);
    }
  });

  it("로그인 쿠키의 값을 Authorization 으로 보내도 들어오지 못한다", async () => {
    app = await bootTestApp();
    const { cookie } = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const value = decodeURIComponent(/dodok\.session_token=([^;]+)/.exec(cookie)![1]!);
    expect(await status(bearer(value))).toBe(401);
  });

  it("다른 사이트의 화면이 보낸 쓰기는 쿠키가 맞아도 403", async () => {
    app = await bootTestApp();
    const { cookie } = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const write = (origin: string) =>
      app.fastify.inject({
        method: "PATCH",
        url: "/api/v1/me",
        headers: { cookie, origin },
        payload: { displayName: "바뀜" },
      });
    expect((await write("https://evil.example")).statusCode).toBe(403);
    expect((await write("http://localhost:5173")).statusCode).toBe(200);
  });

  it("로그인 패키지가 여는 주소 말고는 /api/auth 아래에 아무것도 없다", async () => {
    app = await bootTestApp({}, roomy);
    const { cookie } = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    for (const path of [
      "sign-up/email",
      "sign-in/email",
      "list-sessions",
      "revoke-sessions",
      "update-user",
      "verify-password",
      "delete-user",
      "ok",
    ])
      for (const method of ["GET", "POST"] as const) {
        const res = await app.fastify.inject({
          method,
          url: `/api/auth/${path}`,
          headers: { cookie },
          ...(method === "POST" ? { payload: {} } : {}),
        });
        expect(res.statusCode, `${method} ${path}`).toBe(404);
      }
  });

  it("본문이 틀리면 400 이고, 비밀값은 로그에 남지 않는다", async () => {
    const lines: string[] = [];
    const logger = pino({ level: "trace" }, { write: (line: string) => void lines.push(line) });
    app = await bootTestApp({}, { ...roomy, logger });
    expect((await local({})).json()).toEqual({ code: "VALIDATION", message: expect.any(String) });
    const secret = "leak-check-0123456789";
    await local({ token: secret });
    await local({ email: "owner@example.com", password: secret });
    await signIn("owner", secret);
    const script = await login(app);
    const web = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    await me(script.headers);
    await me(web);
    const log = lines.join("\n");
    expect(log).toContain("auth.login_failed");
    for (const hidden of [secret, TEST_LOCAL_TOKEN, script.token, web.cookie.split("=")[1]!.slice(0, 24)])
      expect(log).not.toContain(hidden);
  });
});

describe("첫 설정을 마치기 전의 새 서버", () => {
  const SETUP = { username: "min.su", password: "first-owner-password", organizationName: "우리 팀" };
  const keyOf = async () => {
    const lines: string[] = [];
    await app.auth.createSetupKey((line) => void lines.push(line));
    return /#([^\s]+)/.exec(lines.join("\n"))![1]!;
  };

  it("모든 API 가 401 이고 상태 확인은 된다. 키로 마치면 소유자와 워크스페이스가 생긴다", async () => {
    app = await bootTestApp({ LOCAL_AUTH_TOKEN: "" }, roomy, { gateway: false });
    expect(app.ownerUserId).toBe("");
    for (const url of ["/api/v1/auth/me", "/api/v1/orgs/default/channels", "/api/v1/setup/status"])
      expect((await app.fastify.inject({ url })).statusCode, url).toBe(401);
    expect((await local({ token: TEST_LOCAL_TOKEN })).statusCode).toBe(401);
    expect((await post("/api/v1/invites/lookup", { token: "dit_x" })).statusCode).toBe(401);
    expect((await app.fastify.inject({ url: "/healthz" })).statusCode).toBe(200);

    const key = await keyOf();
    expect((await post("/api/auth/setup", { ...SETUP, key: "wrong-key" })).statusCode).toBeGreaterThanOrEqual(
      400,
    );
    const done = await post("/api/auth/setup", { ...SETUP, key, signInPolicy: "password" });
    expect(done.statusCode, done.body).toBe(200);
    const mine = await me({ cookie: cookieOf(done.headers) });
    expect(mine.json()).toMatchObject({
      role: "owner",
      // 핸들에는 마침표를 쓸 수 없다
      user: { handle: "min-su", displayName: "min.su" },
      workspace: { name: "우리 팀" },
    });
    expect(await app.db.select().from(workspaces)).toHaveLength(1);
    expect(await app.db.select().from(memberships)).toEqual([expect.objectContaining({ role: "owner" })]);
    expect((await signIn("min.su", SETUP.password)).statusCode).toBe(200);
    // 옛 토큰은 올린 서버에만 있다
    expect(await rows("SELECT 1 FROM previous_token")).toEqual([]);
  });

  it("줄을 넣다 실패하면 계정도 첫 설정도 없던 일이 되고, 같은 키로 다시 된다", async () => {
    app = await bootTestApp({ LOCAL_AUTH_TOKEN: "" }, roomy, { gateway: false });
    const key = await keyOf();
    await app.db.insert(users).values({
      id: "00000000-0000-7000-8000-000000000001",
      workspaceId: app.workspaceId,
      handle: "min-su",
      displayName: "먼저",
      authProvider: "local",
      createdAt: new Date(),
    });
    const body = { ...SETUP, key, signInPolicy: "password" };
    const failed = await post("/api/auth/setup", body);
    expect([failed.statusCode, failed.json().reason]).toEqual([409, "username_taken"]);
    expect(await rows('SELECT 1 FROM core."user"')).toEqual([]);
    expect(await rows('SELECT 1 FROM public."user"')).toEqual([]);
    expect((await post("/api/auth/setup", { ...body, username: "sumin" })).statusCode).toBe(200);
  });
});
