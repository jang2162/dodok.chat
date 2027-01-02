/** 앞 버전으로 되돌리기 전에 2단계 인증을 켠 사람을 잠그는 명령 — 앞 버전은 비밀번호만 본다 */
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adoptLogins } from "../src/accounts/adopt";
import type { App } from "../src/app";
import { verifyOldHash } from "../src/auth/previous-token";
import { runDbCommand } from "../src/db-cli";
import { bootTestApp, joinMember, TEST_LOCAL_TOKEN } from "./helpers/app";
import { adminUrlOf } from "./helpers/db";
import { testEnv } from "./helpers/env";
import { cookieOf, oldCookie, signInWeb } from "./helpers/session";
import { totpCode } from "./helpers/totp";

const DB = "rollback-lock";
let app: App;
beforeEach(async () => {
  app = await bootTestApp({ DODOK_DB_PATH: `${DB}-${Math.random()}` }, { limits: { localLoginPerMin: 100 } });
});
afterEach(() => app.close());

const post = (url: string, payload: object | undefined, cookie = "") =>
  app.fastify.inject({ method: "POST", url, headers: { cookie }, ...(payload ? { payload } : {}) });
async function enroll(cookie: string): Promise<{ cookie: string; secret: string }> {
  const { secret, state } = (await post("/api/auth/totp/setup", undefined, cookie)).json();
  const done = await post("/api/auth/totp", { state, code: totpCode(secret, 0) }, cookie);
  expect(done.statusCode, done.body).toBe(200);
  return { secret, cookie: cookieOf(done.headers) || cookie };
}
/** 앞 버전이 그 비밀번호로 들이는가 */
async function opensInOld(userId: string, password: string): Promise<boolean> {
  const { rows } = await app.auth.old.pool.query(
    "SELECT password FROM public.account WHERE user_id = $1 AND provider_id = 'credential'",
    [userId],
  );
  return verifyOldHash(rows[0].password, password);
}
const signIn = (login: string, password: string) => post("/api/auth/sign-in", { login, password });
async function lock(): Promise<{ code: number | undefined; out: string }> {
  const lines: string[] = [];
  const env = { ...testEnv, DATABASE_URL: app.databaseUrl, DATABASE_POOL_MAX: "2" };
  const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
  return { code: await runDbCommand(["admin", "lock-for-rollback"], env, io), out: lines.join("\n") };
}
async function migrateAgain(): Promise<void> {
  const pool = new pg.Pool({ connectionString: adminUrlOf(app.databaseUrl)!, max: 2 });
  await adoptLogins(pool, () => {}).finally(() => pool.end());
}

describe("admin lock-for-rollback", () => {
  it("2단계 인증을 켠 사람만 앞 버전에서 잠근다. 지금 버전의 로그인은 그대로다", async () => {
    const bee = await joinMember(app);
    const ann = await joinMember(app, { handle: "ann" });
    const { secret, cookie } = await enroll(bee.cookie);
    expect(await opensInOld(bee.id, bee.password)).toBe(true);

    const { code, out } = await lock();
    expect(code, out).toBe(0);
    expect(out).toContain("bee");
    expect(out).not.toContain("ann");
    expect(await opensInOld(bee.id, bee.password)).toBe(false);
    expect(await opensInOld(ann.id, ann.password)).toBe(true);

    expect((await app.fastify.inject({ url: "/api/v1/auth/me", headers: { cookie } })).statusCode).toBe(200);
    const waiting = await signIn(bee.email, bee.password);
    expect(waiting.json()).toMatchObject({ status: "second_factor_required" });
    const done = await post(
      "/api/auth/sign-in/second-factor",
      { code: totpCode(secret, 1) },
      cookieOf(waiting.headers),
    );
    expect(done.statusCode).toBe(200);
    // 두 번 불러도 같다
    expect((await lock()).code).toBe(0);
    expect(await opensInOld(bee.id, bee.password)).toBe(false);
  });

  it("소유자는 잠그지 않는다 — 앞 버전이 뜰 때 토큰으로 되돌려 잠가도 소용없고, 아무도 못 들어오는 일을 막는다", async () => {
    const owner = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    await enroll(owner.cookie);
    const { code, out } = await lock();
    expect(code).toBe(0);
    expect(await opensInOld(app.ownerUserId, TEST_LOCAL_TOKEN)).toBe(true);
    // 소유자도 켰으면 앞 버전에서는 토큰만으로 들어온다고 알린다
    expect(out).toContain("LOCAL_AUTH_TOKEN");
    expect(out).not.toContain(TEST_LOCAL_TOKEN);
  });

  it("켠 사람이 없으면 잠글 것이 없다고 말하고 성공한다", async () => {
    const bee = await joinMember(app);
    expect(await lock()).toMatchObject({ code: 0, out: expect.stringContaining("없습니다") });
    expect(await opensInOld(bee.id, bee.password)).toBe(true);
  });
});

describe("잠근 뒤", () => {
  it("지금 버전에서 비밀번호를 바꿔도 잠긴 채다", async () => {
    const bee = await joinMember(app);
    const { cookie } = await enroll(bee.cookie);
    await lock();
    const body = { currentPassword: bee.password, newPassword: "a-brand-new-password" };
    expect((await post("/api/auth/change-password", body, cookie)).statusCode).toBeLessThan(300);
    expect(await opensInOld(bee.id, "a-brand-new-password")).toBe(false);
  });

  it("다시 올려도 잠긴 값을 바뀐 비밀번호로 가져오지 않는다 — 비밀번호도 로그인도 그대로다", async () => {
    const bee = await joinMember(app);
    const { cookie } = await enroll(bee.cookie);
    await lock();
    await migrateAgain();
    expect((await app.fastify.inject({ url: "/api/v1/auth/me", headers: { cookie } })).statusCode).toBe(200);
    expect((await signIn(bee.email, bee.password)).json()).toMatchObject({
      status: "second_factor_required",
    });
    // migrate 가 도는 동안에는 앞 버전이 아직 떠 있다 — 여기서 풀면 그사이 비밀번호만으로 들어온다
    expect(await opensInOld(bee.id, bee.password)).toBe(false);
  });

  it("앞 버전에서 재설정 링크로 비밀번호를 새로 정했으면 그것으로 이어지고, 둘째 단계는 계속 묻는다", async () => {
    const bee = await joinMember(app);
    await enroll(bee.cookie);
    await lock();
    const { oldHash } = await import("./helpers/owner");
    await app.auth.old.pool.query("UPDATE public.account SET password = $2 WHERE user_id = $1", [
      bee.id,
      oldHash("reset-in-old-version"),
    ]);
    await migrateAgain();
    expect((await signIn(bee.email, "reset-in-old-version")).json()).toMatchObject({
      status: "second_factor_required",
    });
  });
});

it("되돌린 동안 다시 등록한 기기의 알림은 그사이 비밀번호를 바꿨어도 남는다", async () => {
  const bee = await joinMember(app);
  const { pool } = app.auth.old;
  const endpoint = "https://push.example.com/bee";
  const keys = { p256dh: "p".repeat(87), auth: "a".repeat(22) };
  expect((await post("/api/v1/push/subscriptions", { endpoint, keys }, bee.cookie)).statusCode).toBe(204);
  await pool.query(
    `INSERT INTO public.push_devices (id, user_id, login_session_id, platform, token, app_id, created_at, last_seen_at)
     SELECT gen_random_uuid(), user_id, login_session_id, 'ios', 'device', 'app', now(), now() FROM public.push_subscriptions`,
  );
  // 앞 버전이 하는 일: 새로 로그인하고, 같은 기기를 그 세션에 묶고(새 칸은 모른다), 비밀번호를 바꾼다
  const { id: sessionId } = await oldCookie(app, bee.id);
  for (const table of ["push_subscriptions", "push_devices"])
    await pool.query(`UPDATE public.${table} SET session_id = $1`, [sessionId]);
  const { oldHash } = await import("./helpers/owner");
  await pool.query("UPDATE public.account SET password = $2 WHERE user_id = $1", [
    bee.id,
    oldHash("changed-in-old"),
  ]);
  await migrateAgain();
  for (const table of ["push_subscriptions", "push_devices"])
    expect(
      (await pool.query(`SELECT session_id, login_session_id FROM public.${table}`)).rows,
      table,
    ).toEqual([{ session_id: sessionId, login_session_id: null }]);
});

it("새 버전이 뜨면 풀린다 — 다음에 되돌릴 때는 명령을 다시 부른다", async () => {
  const path = `${DB}-again-${Math.random()}`;
  const first = await bootTestApp({ DODOK_DB_PATH: path });
  const other = app;
  app = first;
  const bee = await joinMember(app);
  await enroll(bee.cookie);
  await lock();
  expect(await opensInOld(bee.id, bee.password)).toBe(false);
  await app.close();
  app = await bootTestApp({ DODOK_DB_PATH: path });
  expect(await opensInOld(bee.id, bee.password)).toBe(true);
  await other.close();
});
