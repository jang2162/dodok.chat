/** 2단계 인증 — 비밀번호만으로 들어오는 길이 없는가, 필수로 바꾸면 무엇이 달라지는가, 누가 풀 수 있는가 */
import { WIRE_PROTOCOL } from "@dodok/shared";
import { HttpProblem } from "@sillplate/http";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adoptLogins } from "../src/accounts/adopt";
import type { App } from "../src/app";
import { DEACTIVATED_LOGIN } from "../src/auth";
import { RELOAD_TO_SIGN_IN } from "../src/auth/routes";
import { memberships } from "../src/db/schema";
import { issueInvite } from "../src/modules/members/invites";
import { bootTestApp, joinMember, login, TEST_LOCAL_TOKEN, userWithRole } from "./helpers/app";
import { adminUrlOf } from "./helpers/db";
import { oldHash } from "./helpers/owner";
import { cookieOf, oldCookie, signInWeb } from "./helpers/session";
import { totpCode } from "./helpers/totp";
import { connectWeb, openWire, type WireClient } from "./helpers/wire";

let app: App;
const sockets: WireClient[] = [];
beforeEach(async () => {
  app = await bootTestApp(
    {},
    { limits: { localLoginPerMin: 100, invitePublicPerMin: 100 }, sessionSweepIntervalMs: 200 },
  );
});
afterEach(async () => {
  vi.useRealTimers();
  for (const s of sockets.splice(0)) s.close();
  await app.close();
});

type Headers = Record<string, string>;
const post = (url: string, payload?: object, headers: Headers = {}) =>
  app.fastify.inject({ method: "POST", url, headers, ...(payload ? { payload } : {}) });
const get = (url: string, headers: Headers = {}) => app.fastify.inject({ url, headers });
const signIn = (login: string, password: string, headers: Headers = {}) =>
  post("/api/auth/sign-in", { login, password }, headers);
const status = async (headers: Headers) => (await get("/api/v1/auth/me", headers)).statusCode;
const joined = (...parts: string[]) => parts.filter(Boolean).join("; ");

/** 로그인한 사람(또는 등록해야 하는 사람)이 인증 앱을 등록한다 */
async function enroll(cookie: string): Promise<{ secret: string; codes: string[]; cookie: string }> {
  const setup = await post("/api/auth/totp/setup", undefined, { cookie });
  expect(setup.statusCode, setup.body).toBe(200);
  const { secret, state } = setup.json() as { secret: string; state: string };
  const done = await post("/api/auth/totp", { state, code: totpCode(secret, 0) }, { cookie });
  expect(done.statusCode, done.body).toBe(200);
  return { secret, codes: done.json().recoveryCodes, cookie: cookieOf(done.headers) || cookie };
}
/** 비밀번호를 맞히고 둘째 단계를 기다리는 브라우저 */
async function half(name: string, password: string): Promise<string> {
  const res = await signIn(name, password);
  expect(res.json()).toMatchObject({ status: "second_factor_required" });
  return cookieOf(res.headers);
}
const second = (payload: object, cookie: string) =>
  post("/api/auth/sign-in/second-factor", payload, { cookie });
/** 이제부터 모든 요청이 30초 경계를 넘는다 — 코드는 경계 바로 앞에서 내고, 서버는 경계에서 본다 */
function crossEveryEdge(): void {
  let edge = (Math.floor(Date.now() / 30_000) + 1) * 30_000;
  vi.useFakeTimers({ toFake: ["Date"], now: edge - 1 });
  const inject = app.fastify.inject.bind(app.fastify) as (request: object) => Promise<unknown>;
  const crossing = async (request: object) => {
    vi.setSystemTime(edge);
    const res = await inject(request);
    vi.setSystemTime((edge += 30_000) - 1);
    return res;
  };
  vi.spyOn(app.fastify, "inject").mockImplementation(crossing as never);
}

describe("비밀번호만으로는", () => {
  it("어느 길로도 들어오지 못하고, 코드나 복구 코드로 들어온다", async () => {
    const bee = await joinMember(app);
    const other = await oldCookie(app, bee.id);
    expect(await status({ cookie: other.cookie })).toBe(200);
    const { secret, codes, cookie } = await enroll(bee.cookie);
    expect(codes.length).toBeGreaterThan(0);
    expect(await status({ cookie })).toBe(200);
    // 켜기 전에 로그인한 다른 브라우저(업데이트하기 전의 쿠키)도 끝난다
    expect(await status({ cookie: other.cookie })).toBe(401);

    const waiting = await half(bee.email, bee.password);
    expect(await status({ cookie: waiting })).toBe(401);
    for (const url of ["/api/v1/orgs/default/channels", "/api/auth/security", "/api/auth/session"])
      expect((await get(url, { cookie: waiting })).statusCode, url).toBe(401);
    for (const url of ["/api/auth/totp/setup", "/api/auth/recovery-codes", "/api/auth/change-password"])
      expect(
        (
          await post(
            url,
            { currentPassword: bee.password, newPassword: "another-password-1" },
            { cookie: waiting },
          )
        ).statusCode,
        url,
      ).toBe(401);
    // 업데이트하기 전에 열어 둔 화면에는 코드를 적을 칸이 없다
    const old = await post("/api/v1/auth/local", { email: bee.email, password: bee.password });
    expect([old.statusCode, old.json().message]).toEqual([409, RELOAD_TO_SIGN_IN]);
    expect(old.headers["set-cookie"]).toBeUndefined();

    expect((await second({ code: "000000" }, waiting)).statusCode).toBe(401);
    const done = await second({ code: totpCode(secret, 1) }, waiting);
    expect(done.statusCode, done.body).toBe(200);
    expect(await status({ cookie: cookieOf(done.headers) })).toBe(200);
    const again = await half(bee.email, bee.password);
    const byCode = await second({ recoveryCode: codes[0] }, again);
    expect(byCode.json()).toMatchObject({ status: "signed_in", recoveryCodesLeft: codes.length - 1 });
  });

  it("코드를 보내는 사이 30초가 바뀌어도 등록하고 들어온다", async () => {
    const bee = await joinMember(app);
    crossEveryEdge();
    const { secret } = await enroll(bee.cookie);
    const waiting = await half(bee.email, bee.password);
    const done = await second({ code: totpCode(secret, 1) }, waiting);
    expect(done.statusCode, done.body).toBe(200);
  });

  it("실시간 연결에도 붙지 못한다", async () => {
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const bee = await joinMember(app);
    await enroll(bee.cookie);
    const waiting = await half(bee.email, bee.password);
    const code = await new Promise((resolve) => {
      const socket = openWire(
        app,
        { protocol: WIRE_PROTOCOL },
        { origin: "http://localhost:5173", cookie: waiting },
      );
      sockets.push(socket);
      socket.once("connect", () => resolve("connected"));
      socket.once("connect_error", (err) => resolve((err as { data?: { code?: string } }).data?.code));
    });
    expect(code).toBe("UNAUTHORIZED");
  });

  it("그사이 비활성이 된 멤버는 코드가 맞아도 들어오지 못한다", async () => {
    const bee = await joinMember(app);
    const { secret } = await enroll(bee.cookie);
    const waiting = await half(bee.email, bee.password);
    await app.db.update(memberships).set({ deactivatedAt: new Date() }).where(eq(memberships.userId, bee.id));
    const res = await second({ code: totpCode(secret, 1) }, waiting);
    expect([res.statusCode, res.json().userMessage]).toEqual([403, DEACTIVATED_LOGIN]);
    expect(await status({ cookie: joined(waiting, cookieOf(res.headers)) })).toBe(401);
  });
});

describe("앞 버전으로 되돌렸다가 다시 올리면", () => {
  const migrateAgain = async () => {
    const pool = new pg.Pool({ connectionString: adminUrlOf(app.databaseUrl)!, max: 2 });
    try {
      await adoptLogins(pool, () => {});
    } finally {
      await pool.end();
    }
  };
  const seen = async (userId: string) => {
    const one = async (text: string) => (await app.auth.old.pool.query(text, [userId])).rows;
    return {
      hash: await one("SELECT password FROM core.account WHERE user_id = $1"),
      user: await one('SELECT username, email, second_factor FROM core."user" WHERE id = $1'),
      sessions: await one("SELECT id FROM core.session WHERE user_id = $1 ORDER BY id"),
    };
  };

  it("2단계 인증을 켠 사람의 비밀번호, 켠 표시, 로그인이 그대로다", async () => {
    const bee = await joinMember(app);
    const { cookie } = await enroll(bee.cookie);
    const before = await seen(bee.id);
    expect(before.user).toMatchObject([{ second_factor: true }]);
    expect(before.sessions.length).toBeGreaterThan(0);
    await migrateAgain();
    await migrateAgain();
    expect(await seen(bee.id)).toEqual(before);
    expect(await status({ cookie })).toBe(200);
  });

  it("그사이 앞 버전에서 비밀번호를 바꿨으면 새 비밀번호로 이어지고, 둘째 단계는 계속 묻는다", async () => {
    const bee = await joinMember(app);
    const { secret } = await enroll(bee.cookie);
    await app.auth.old.pool.query("UPDATE public.account SET password = $2 WHERE user_id = $1", [
      bee.id,
      oldHash("changed-in-old-version"),
    ]);
    await migrateAgain();
    expect((await signIn(bee.email, bee.password)).statusCode).toBe(401);
    const waiting = await half(bee.email, "changed-in-old-version");
    expect((await second({ code: totpCode(secret, 1) }, waiting)).statusCode).toBe(200);
  });
});

describe("재설정 링크와 초기화", () => {
  const link = (userId: string, body: object | undefined, headers: Headers) =>
    post(`/api/v1/members/${userId}/reset-link`, body, headers);
  const use = async (res: Awaited<ReturnType<typeof link>>, password: string) =>
    post("/api/auth/recover", { key: res.json().token, password });
  const shown = async (headers: Headers) =>
    Object.fromEntries(
      ((await get("/api/v1/members", headers)).json().members as { id: string; secondFactor: boolean }[]).map(
        (m) => [m.id, m.secondFactor],
      ),
    );

  it("관리자가 낸 링크는 비밀번호만 바꾼다. 소유자가 고르면 2단계 인증도 풀린다", async () => {
    const owner = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const admin = await joinMember(app, { role: "admin", handle: "ann", email: "ann@example.com" });
    const bee = await joinMember(app);
    expect(await shown(owner)).toMatchObject({ [bee.id]: false });
    await enroll(bee.cookie);
    expect(await shown(owner)).toMatchObject({ [bee.id]: true, [admin.id]: false, [app.ownerUserId]: false });

    const refused = await link(bee.id, { resetSecondFactor: true }, { cookie: admin.cookie });
    expect(refused.statusCode).toBe(403);
    const plain = await link(bee.id, undefined, { cookie: admin.cookie });
    expect(plain.statusCode, plain.body).toBe(201);
    expect((await use(plain, "second-password-22")).statusCode).toBeLessThan(300);
    await half(bee.email, "second-password-22");
    expect(await shown(owner)).toMatchObject({ [bee.id]: true });

    const full = await link(bee.id, { resetSecondFactor: true }, owner);
    expect((await use(full, "third-password-333")).statusCode).toBeLessThan(300);
    expect((await signIn(bee.email, "third-password-333")).json()).toMatchObject({ status: "signed_in" });
    expect(await shown(owner)).toMatchObject({ [bee.id]: false });
  });

  it("옛 로컬 토큰으로는 남의 로그인 수단도 바꾸지 못한다", async () => {
    const bee = await joinMember(app);
    const script = await login(app);
    expect((await link(bee.id, undefined, script.headers)).statusCode).toBe(403);
    expect((await link(bee.id, { resetSecondFactor: true }, script.headers)).statusCode).toBe(403);
  });

  it("옛 로컬 토큰으로는 관리자를 만들지 못한다 — 토큰을 폐기해도 그 계정은 남는다. 멤버 초대는 된다", async () => {
    const bee = await joinMember(app);
    const script = await login(app);
    const setRole = (headers: Headers, role: string) =>
      app.fastify.inject({
        method: "PATCH",
        url: `/api/v1/members/${bee.id}`,
        headers,
        payload: { role },
      });
    const byScript = [
      await post("/api/v1/invites", { role: "admin" }, script.headers),
      await setRole(script.headers, "admin"),
      await setRole(script.headers, "member"),
    ];
    for (const res of byScript) {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().message).toContain("이전 로컬 토큰");
    }
    expect((await post("/api/v1/invites", { role: "member" }, script.headers)).statusCode).toBe(201);
    const invites = (await get("/api/v1/invites", script.headers)).json().invites as { role: string }[];
    expect(invites.map((i) => i.role)).toEqual(["member"]);

    const owner = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    expect((await post("/api/v1/invites", { role: "admin" }, owner)).statusCode).toBe(201);
    expect((await setRole(owner, "admin")).statusCode).toBe(200);
  });

  it("역할이나 활성 상태를 바꾼 응답에도 2단계 인증이 그대로 보인다", async () => {
    const owner = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const bee = await joinMember(app);
    await enroll(bee.cookie);
    const promoted = await app.fastify.inject({
      method: "PATCH",
      url: `/api/v1/members/${bee.id}`,
      headers: owner,
      payload: { role: "admin" },
    });
    expect(promoted.json().member).toMatchObject({ role: "admin", secondFactor: true });
    const off = await post(`/api/v1/members/${bee.id}/deactivate`, undefined, owner);
    expect(off.json().member).toMatchObject({ secondFactor: true });
  });
});

describe("필수로 바꾸면", () => {
  it("비밀번호로 들어온 세션과 소켓이 끝나고, 다시 로그인하면 등록해야 들어온다", async () => {
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const bee = await joinMember(app);
    const socket = await connectWeb(app, bee.cookie);
    sockets.push(socket);
    const gone = new Promise((resolve) => socket.once("disconnect", resolve));
    // 명령은 다른 프로세스에서 돈다
    await app.auth.setSignInPolicy("password_and_second_factor");
    await expect.poll(() => status({ cookie: bee.cookie }), { timeout: 15_000 }).toBe(401);
    await gone;

    const again = await signIn(bee.email, bee.password);
    expect(again.json()).toMatchObject({ status: "second_factor_setup_required" });
    const waiting = cookieOf(again.headers);
    expect(await status({ cookie: waiting })).toBe(401);
    const { cookie } = await enroll(waiting);
    expect(await status({ cookie })).toBe(200);
  }, 30_000);

  it("초대로 가입한 사람은 계정이 생긴 뒤 등록까지 마쳐야 들어온다 — 초대 화면이 미리 알린다", async () => {
    const invite = () =>
      issueInvite(app.db, {
        workspaceId: app.workspaceId,
        role: "member",
        createdBy: app.ownerUserId,
        now: new Date(),
      });
    const first = await invite();
    const before = await post("/api/v1/invites/lookup", { token: first.token });
    expect(before.json()).toEqual({ workspaceName: "dodok", kind: "invite", role: "member" });
    await app.auth.setSignInPolicy("password_and_second_factor");
    const after = await post("/api/v1/invites/lookup", { token: first.token });
    expect(after.json()).toMatchObject({ secondFactor: true });

    const res = await post("/api/v1/invites/accept", {
      token: first.token,
      handle: "mia",
      displayName: "미아",
      email: "mia@example.com",
      password: "correct-horse-battery",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      user: { handle: "mia" },
      signIn: { status: "second_factor_setup_required", methods: ["totp", "passkey"] },
    });
    const waiting = cookieOf(res.headers);
    expect(await status({ cookie: waiting })).toBe(401);
    const { cookie } = await enroll(waiting);
    expect((await get("/api/v1/auth/me", { cookie })).json()).toMatchObject({ user: { handle: "mia" } });
  });
});

describe("옛 로컬 토큰의 상태", () => {
  const URL = "/api/v1/orgs/default/local-token";
  const change = (currentPassword: string, newPassword: string, headers: Headers) =>
    post("/api/auth/change-password", { currentPassword, newPassword }, headers);

  it("소유자가 기한을 보고 폐기한다. 폐기하면 토큰도, 그것으로 받은 값도 바로 죽는다", async () => {
    const owner = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const script = await login(app);
    const seen = (await get(URL, owner)).json();
    expect(seen).toMatchObject({ isPassword: true, usable: { lastUsedAt: expect.any(String) } });
    const days = (Date.parse(seen.usable.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThanOrEqual(90);

    const revoke = (headers: Headers) => app.fastify.inject({ method: "DELETE", url: URL, headers });
    expect((await revoke(script.headers)).statusCode).toBe(403);
    expect((await revoke(owner)).statusCode).toBe(204);
    expect(await status(script.headers)).toBe(401);
    expect((await post("/api/v1/auth/local", { token: TEST_LOCAL_TOKEN })).statusCode).toBe(401);
    expect((await get(URL, owner)).json()).toEqual({ usable: null, isPassword: true });
    expect((await revoke(owner)).statusCode).toBe(204);
  });

  it("비밀번호를 바꿀 때까지 아직 토큰이라고 알린다 — 2단계 인증을 켜도 그대로다", async () => {
    let cookie = (await signInWeb(app, "owner", TEST_LOCAL_TOKEN)).cookie;
    cookie = (await enroll(cookie)).cookie;
    expect((await get(URL, { cookie })).json()).toMatchObject({ isPassword: true });
    const res = await change(TEST_LOCAL_TOKEN, "a-brand-new-password", { cookie });
    expect(res.statusCode, res.body).toBeLessThan(300);
    cookie = cookieOf(res.headers) || cookie;
    expect((await get(URL, { cookie })).json()).toMatchObject({ isPassword: false });
  });

  it("관리자와 멤버는 볼 수 없다. 옛 주소에는 없다", async () => {
    const admin = await userWithRole(app, "ann", "admin");
    expect((await get(URL, { authorization: `Bearer ${admin.token}` })).statusCode).toBe(403);
    expect((await get("/api/v1/local-token")).statusCode).toBe(404);
  });

  it("화면은 로컬 토큰을 쓰던 서버인지 로그인하기 전에 안다", async () => {
    expect((await get("/api/config")).json().auth).toMatchObject({
      localToken: true,
      secondFactors: ["totp", "passkey"],
    });
  });
});

it("가입은 됐는데 로그인이 막히면(시도가 너무 많음) 가입은 끝난 것으로 답한다", async () => {
  const { token } = await issueInvite(app.db, {
    workspaceId: app.workspaceId,
    role: "member",
    createdBy: app.ownerUserId,
    now: new Date(),
  });
  const route = app.auth.routes.find((r) => r.path === "/api/auth/sign-in")!;
  const handle = route.handle;
  route.handle = async () => {
    throw new HttpProblem({
      status: 429,
      code: "rate_limited",
      title: "Too many requests",
      reason: "too_many_attempts",
    });
  };
  const res = await post("/api/v1/invites/accept", {
    token,
    handle: "mia",
    displayName: "미아",
    email: "mia@example.com",
    password: "correct-horse-battery",
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json()).toMatchObject({ user: { handle: "mia" }, signIn: null });
  expect(res.headers["set-cookie"]).toBeUndefined();
  route.handle = handle;
  expect((await signIn("mia@example.com", "correct-horse-battery")).statusCode).toBe(200);
});
