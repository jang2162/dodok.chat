/** 사람의 로그인 — 화면이 쓰는 길과, 업데이트하기 전에 열어 둔 화면의 길 */
import { User } from "@dodok/shared";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { DEACTIVATED_LOGIN } from "../src/auth";
import { RELOAD_TO_SIGN_IN } from "../src/auth/routes";
import { memberships, users, workspaces } from "../src/db/schema";
import { bootTestApp, joinMember, TEST_OWNER_PASSWORD } from "./helpers/app";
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
  (await app.db.pg.pool.query(text, values)).rows as T[];
const setDeactivated = (userId: string, at: Date | null) =>
  app.db.update(memberships).set({ deactivatedAt: at }).where(eq(memberships.userId, userId));

describe("웹 로그인", () => {
  it("소유자는 owner 와 비밀번호로 들어온다. 응답에는 세션 값이 없다", async () => {
    app = await bootTestApp();
    const res = await signIn("owner", TEST_OWNER_PASSWORD);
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
    expect((await signIn("owner", TEST_OWNER_PASSWORD)).statusCode).toBe(403);
    const res = await post(
      "/api/auth/sign-in",
      { login: "owner", password: TEST_OWNER_PASSWORD },
      { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.5" },
    );
    expect(res.statusCode).toBe(200);
    expect(res.cookies.every((c) => c.secure)).toBe(true);
  });

  it("로그아웃하면 그 세션만 끝난다", async () => {
    app = await bootTestApp();
    const [one, two] = [
      await signInWeb(app, "owner", TEST_OWNER_PASSWORD),
      await signInWeb(app, "owner", TEST_OWNER_PASSWORD),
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
  it("바꾼 브라우저만 남고, 그 뒤로는 새 비밀번호로만 들어온다", async () => {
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
    expect([
      (await signIn(bee.email, next)).statusCode,
      (await signIn(bee.email, bee.password)).statusCode,
    ]).toEqual([200, 401]);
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
    const owner = await signInWeb(app, "owner", TEST_OWNER_PASSWORD);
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

  it("「소유자 로컬 토큰으로 로그인」은 새로고침하라고 답한다 — 비밀번호가 그 값이어도 세션을 주지 않는다", async () => {
    app = await bootTestApp({}, roomy);
    const res = await local({ token: TEST_OWNER_PASSWORD });
    expect([res.statusCode, res.json()]).toEqual([400, { code: "VALIDATION", message: RELOAD_TO_SIGN_IN }]);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("1분에 5회까지다. 6번째는 맞는 비밀번호도 429", async () => {
    app = await bootTestApp();
    const bee = await joinMember(app);
    for (let i = 0; i < 5; i++)
      expect((await local({ email: bee.email, password: `wrong-wrong-${i}` })).statusCode).toBe(401);
    const sixth = await local({ email: bee.email, password: bee.password });
    expect([sixth.statusCode, sixth.json().code]).toEqual([429, "RATE_LIMITED"]);
  });
});

describe("들어올 수 없는 값", () => {
  it("DB 에 있는 값만으로는 들어오지 못한다 — 어느 표의 어느 칸도, 어느 자리에 넣어도", async () => {
    app = await bootTestApp({}, roomy);
    const { cookie } = await signInWeb(app, "owner", TEST_OWNER_PASSWORD);
    expect(await status({ cookie })).toBe(200);
    const stored = await rows<Record<string, unknown>>(
      `SELECT to_jsonb(s) AS row FROM core.session s UNION ALL SELECT to_jsonb(a) FROM core.account a`,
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
    const { cookie } = await signInWeb(app, "owner", TEST_OWNER_PASSWORD);
    const value = decodeURIComponent(/dodok\.session_token=([^;]+)/.exec(cookie)![1]!);
    expect(await status(bearer(value))).toBe(401);
  });

  it("다른 사이트의 화면이 보낸 쓰기는 쿠키가 맞아도 403", async () => {
    app = await bootTestApp();
    const { cookie } = await signInWeb(app, "owner", TEST_OWNER_PASSWORD);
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
    const { cookie } = await signInWeb(app, "owner", TEST_OWNER_PASSWORD);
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
    const web = await signInWeb(app, "owner", TEST_OWNER_PASSWORD);
    await me(web);
    const log = lines.join("\n");
    expect(log).toContain("auth.login_failed");
    for (const hidden of [secret, TEST_OWNER_PASSWORD, web.cookie.split("=")[1]!.slice(0, 24)])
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
    app = await bootTestApp({}, roomy, { gateway: false, owner: false });
    expect(app.ownerUserId).toBe("");
    for (const url of ["/api/v1/auth/me", "/api/v1/orgs/default/channels", "/api/v1/setup/status"])
      expect((await app.fastify.inject({ url })).statusCode, url).toBe(401);
    expect((await local({ email: "a@example.com", password: TEST_OWNER_PASSWORD })).statusCode).toBe(401);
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
  });

  it("줄을 넣다 실패하면 계정도 첫 설정도 없던 일이 되고, 같은 키로 다시 된다", async () => {
    app = await bootTestApp({}, roomy, { gateway: false, owner: false });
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
    expect((await post("/api/auth/setup", { ...body, username: "sumin" })).statusCode).toBe(200);
  });
});
