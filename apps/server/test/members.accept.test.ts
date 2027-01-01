import { rawSql } from "./helpers/db";
import type { Db } from "../src/db/client";
import { one } from "../src/db/client";
import { IssuedInvite, User } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { agents, invites, memberships, users } from "../src/db/schema";
import { createLogger } from "../src/logger";
import { findValidInvite } from "../src/modules/members/invites";
import { bootTestApp, joinMember, login, userWithRole } from "./helpers/app";
import { oldHash } from "./helpers/owner";
import { browserOf, cookieOf, oldCookie, signInWeb } from "./helpers/session";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const PASSWORD = "correct-horse-battery";

async function issue(a: App, headers: Record<string, string>, role: "admin" | "member" = "member") {
  const res = await a.fastify.inject({ method: "POST", url: "/api/v1/invites", headers, payload: { role } });
  if (res.statusCode !== 201) throw new Error(`issue 실패: ${res.statusCode} ${res.body}`);
  return IssuedInvite.parse(res.json());
}

const accept = (a: App, payload: Record<string, unknown>) =>
  a.fastify.inject({ method: "POST", url: "/api/v1/invites/accept", payload });

const joinBody = (token: string, over: Record<string, unknown> = {}) => ({
  token,
  handle: "bee",
  displayName: "Bee",
  email: "bee@example.com",
  password: PASSWORD,
  ...over,
});

const me = (a: App, headers: Record<string, string>) => a.fastify.inject({ url: "/api/v1/auth/me", headers });

async function counts(a: App) {
  const logins = async (table: string) => (await a.auth.old.pool.query(`SELECT 1 FROM ${table}`)).rows.length;
  return {
    users: (await a.db.select().from(users)).length,
    memberships: (await a.db.select().from(memberships)).length,
    logins: await logins('core."user"'),
    oldLogins: await logins('public."user"'),
  };
}

/** 로그인 버킷(5회/분)을 넉넉히 — 이 파일은 로그인을 여러 번 한다. 수락·재설정은 초대 경로 버킷(invitePublicPerMin)이라 따로다 */
const roomy = { limits: { localLoginPerMin: 100 } };

/** 그 테이블에 쓰면 DB 가 거절하게 한다 */
async function failOn(db: Db, event: "INSERT" | "UPDATE", table: string, when = "true"): Promise<void> {
  await rawSql(
    db,
    `CREATE OR REPLACE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`,
  );
  await rawSql(
    db,
    `CREATE TRIGGER boom BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION boom()`,
  );
}

describe("POST /api/v1/invites/lookup·accept", () => {
  it("정상 가입 → 로그인 쿠키, /auth/me 의 role 이 초대의 역할, 초대는 소비·used_by", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const issued = await issue(app, await browserOf(app, owner.token), "admin");

    const lookup = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/invites/lookup",
      payload: { token: issued.token },
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json()).toEqual({ workspaceName: "dodok", kind: "invite", role: "admin" });

    const res = await accept(app, joinBody(issued.token));
    expect(res.statusCode).toBe(200);
    const { user, signIn } = res.json() as { user: User; signIn: { status: string } };
    expect(signIn.status).toBe("signed_in");
    expect(User.parse(user)).toEqual(user);
    expect(user).toMatchObject({ handle: "bee", displayName: "Bee", email: "bee@example.com" });
    expect(user.authProvider).toBe("local");
    const meRes = await me(app, { cookie: cookieOf(res.headers) });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toMatchObject({ role: "admin", user: { id: user.id } });

    const row = await one(app.db.select().from(invites).where(eq(invites.id, issued.invite.id)));
    expect(row?.usedAt).toBeInstanceOf(Date);
    expect(row?.usedBy).toBe(user.id);
    // 재사용 404 — 조회도 수락도
    const reuse = await accept(app, joinBody(issued.token, { handle: "bee2", email: "bee2@example.com" }));
    expect(reuse.statusCode).toBe(404);
    const relookup = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/invites/lookup",
      payload: { token: issued.token },
    });
    expect(relookup.statusCode).toBe(404);
  });

  it("만료·폐기·없음·재설정 토큰은 모두 같은 404 본문", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const expired = await issue(app, owner.headers);
    await app.db
      .update(invites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invites.id, expired.invite.id));
    const revoked = await issue(app, owner.headers);
    await app.fastify.inject({
      method: "DELETE",
      url: `/api/v1/invites/${revoked.invite.id}`,
      headers: owner.headers,
    });
    const member = await userWithRole(app, "mem", "member");
    const reset = await app.fastify.inject({
      method: "POST",
      url: `/api/v1/members/${member.id}/reset-link`,
      headers: await browserOf(app, owner.token),
    });
    const resetToken = (reset.json() as { token: string }).token;

    const bodies = [];
    for (const token of [expired.token, revoked.token, "dit_nope", resetToken]) {
      const res = await accept(app, joinBody(token));
      expect(res.statusCode, token.slice(0, 8)).toBe(404);
      bodies.push(res.json());
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect((await counts(app)).users).toBe(2);
  });

  it("Review Focus 1 — 같은 링크를 거의 동시에 두 번 제출하면 한 명만, 다른 쪽 404", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const issued = await issue(app, owner.headers);
    const before = await counts(app);
    const [a, b] = await Promise.all([
      accept(app, joinBody(issued.token)),
      accept(app, joinBody(issued.token, { handle: "wasp", email: "wasp@example.com" })),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 404]);
    expect(await counts(app)).toEqual({
      users: before.users + 1,
      memberships: before.memberships + 1,
      logins: before.logins + 1,
      oldLogins: before.oldLogins + 1,
    });
  });

  it("Review Focus 2 — 에이전트 핸들 dev 로 가입하면 409 field:handle, 초대 미소비, 고쳐서 성공", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    await app.db.insert(agents).values({
      id: uuidv7(),
      workspaceId: app.workspaceId,
      provider: "openclaw",
      providerAgentId: "dev",
      handle: "dev",
      name: "Dev",
      createdAt: new Date(),
    });
    const issued = await issue(app, owner.headers);
    const before = await counts(app);
    const clash = await accept(app, joinBody(issued.token, { handle: "dev" }));
    expect(clash.statusCode).toBe(409);
    expect(clash.json()).toMatchObject({ code: "CONFLICT", details: { field: "handle" } });
    expect(await counts(app)).toEqual(before);
    expect((await findValidInvite(app.db, issued.token, new Date()))?.id).toBe(issued.invite.id);
    // 사람 핸들(owner)과 겹쳐도 409
    const human = await accept(app, joinBody(issued.token, { handle: "owner" }));
    expect(human.json()).toMatchObject({ code: "CONFLICT", details: { field: "handle" } });

    const fixed = await accept(app, joinBody(issued.token, { handle: "dev2" }));
    expect(fixed.statusCode).toBe(200);
  });

  it("한글 핸들로 가입한다 — NFD(조합형)로 와도 NFC 로 저장하고, 같은 NFC 핸들의 에이전트와는 409 로 겹친다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    await app.db.insert(agents).values({
      id: uuidv7(),
      workspaceId: app.workspaceId,
      provider: "openclaw",
      providerAgentId: "devbot",
      handle: "개발봇",
      name: "개발봇",
      createdAt: new Date(),
    });
    const issued = await issue(app, owner.headers);
    const clash = await accept(app, joinBody(issued.token, { handle: "개발봇".normalize("NFD") }));
    expect(clash.statusCode).toBe(409);
    expect(clash.json()).toMatchObject({ code: "CONFLICT", details: { field: "handle" } });

    const nfd = "지은".normalize("NFD");
    expect(nfd).not.toBe("지은");
    const ok = await accept(app, joinBody(issued.token, { handle: nfd }));
    expect(ok.statusCode, ok.body).toBe(200);
    const stored = await one(
      app.db.select({ handle: users.handle }).from(users).where(eq(users.email, "bee@example.com")),
    );
    expect(stored?.handle).toBe("지은");
  });

  it("이메일은 소문자로 넣는다 — 대문자만 다른 이메일로 둘째 가입은 409 field:email, owner 이메일도 409", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const first = await accept(
      app,
      joinBody((await issue(app, owner.headers)).token, { email: "Bee@X.com" }),
    );
    expect(first.statusCode).toBe(200);
    expect((first.json() as { user: User }).user.email).toBe("bee@x.com");

    const issued = await issue(app, owner.headers);
    const dup = await accept(app, joinBody(issued.token, { handle: "bee2", email: "BEE@x.com" }));
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ code: "CONFLICT", details: { field: "email" } });
    const ownerEmail = await accept(
      app,
      joinBody(issued.token, { handle: "bee2", email: "Owner@dodok.local" }),
    );
    expect(ownerEmail.json()).toMatchObject({ code: "CONFLICT", details: { field: "email" } });
    expect((await findValidInvite(app.db, issued.token, new Date()))?.id).toBe(issued.invite.id);

    const login2 = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/auth/local",
      payload: { email: "bee@x.com", password: PASSWORD },
    });
    expect(login2.statusCode).toBe(200);
  });

  it("입력 검증 — 핸들 모양·짧은 비밀번호·빈 표시 이름은 400, 초대 미소비", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const issued = await issue(app, owner.headers);
    for (const over of [
      { handle: "Bee" },
      { handle: "b" },
      { password: "short-pass1" },
      { displayName: "   " },
      { email: "not-an-email" },
    ]) {
      const res = await accept(app, joinBody(issued.token, over));
      expect(res.statusCode, JSON.stringify(over)).toBe(400);
    }
    expect((await findValidInvite(app.db, issued.token, new Date()))?.id).toBe(issued.invite.id);
  });

  it("우리 행 쓰기가 실패하면 계정도 초대의 쓰임도 남지 않는다 → 500, 로그에 이메일과 핸들이 없고 고친 뒤 다시 성공", async () => {
    const lines: string[] = [];
    const logger = createLogger("trace", { write: (line: string) => void lines.push(line) });
    app = await bootTestApp({}, { ...roomy, logger });
    const owner = await login(app);
    const issued = await issue(app, owner.headers);
    const before = await counts(app);
    for (const table of ["users", "memberships"]) {
      await failOn(app.db, "INSERT", table);
      const res = await accept(app, joinBody(issued.token, { handle: "secret-handle" }));
      expect(res.statusCode, table).toBe(500);
      expect(await counts(app), table).toEqual(before);
      expect((await findValidInvite(app.db, issued.token, new Date()))?.id).toBe(issued.invite.id);
      await rawSql(app.db, `DROP TRIGGER boom ON ${table}`);
    }
    const logText = lines.join("\n");
    expect(logText).toContain("query failed");
    for (const secret of [issued.token, "bee@example.com", PASSWORD, "secret-handle"])
      expect(logText, secret.slice(0, 6)).not.toContain(secret);
    expect((await accept(app, joinBody(issued.token))).statusCode).toBe(200);
  });

  it("적는 중에 DB 연결이 끊겨도 아무것도 남지 않고, 서버는 다음 가입을 받는다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const issued = await issue(app, owner.headers);
    const before = await counts(app);
    await rawSql(
      app.db,
      `CREATE FUNCTION cut() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NEW; END $$`,
    );
    await rawSql(
      app.db,
      "CREATE TRIGGER cut BEFORE INSERT ON memberships FOR EACH ROW EXECUTE FUNCTION cut()",
    );
    expect((await accept(app, joinBody(issued.token))).statusCode).toBe(500);
    expect(await counts(app)).toEqual(before);
    await rawSql(app.db, "DROP TRIGGER cut ON memberships");
    expect((await accept(app, joinBody(issued.token))).statusCode).toBe(200);
  });

  it("가입이 몰려도 다른 요청이 멈추지 않는다 — 줄을 기다리는 가입이 DB 연결을 다 쥐지 않는다", async () => {
    app = await bootTestApp({}, { limits: { invitePublicPerMin: 100 } });
    const owner = await login(app);
    const links = [];
    for (let i = 0; i < 12; i++) links.push(await issue(app, owner.headers));
    const answers = await Promise.all(
      links.flatMap(({ token }, i) => [
        accept(app!, joinBody(token, { handle: `bee${i}`, email: `bee${i}@example.com` })),
        app!.fastify.inject({ url: "/api/v1/orgs/default/people", headers: owner.headers }),
      ]),
    );
    expect(answers.map((r) => r.statusCode)).toEqual(Array(24).fill(200));
  });

  it("경합 — 검사 뒤 다른 요청이 같은 핸들을 먼저 커밋하면 409 로 바뀌고 초대가 되돌려진다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const issued = await issue(app, owner.headers);
    const before = await counts(app);
    const { createAccount } = app.auth;
    // 첫 검사는 지났고 계정을 만드는 중이다 — 그사이 다른 사람이 같은 핸들을 가져간다
    app.auth.createAccount = async (...args) => {
      await app!.db.insert(users).values({
        id: uuidv7(),
        workspaceId: app!.workspaceId,
        handle: "bee",
        displayName: "Rival",
        email: "rival@example.com",
        authProvider: "local",
        createdAt: new Date(),
      });
      return createAccount(...args);
    };

    const res = await accept(app, joinBody(issued.token));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "CONFLICT", details: { field: "handle" } });
    expect((await findValidInvite(app.db, issued.token, new Date()))?.id).toBe(issued.invite.id);
    expect(await counts(app)).toEqual({ ...before, users: before.users + 1 });
  });
});

describe("이미 있는 이메일", () => {
  it("0.21 에서 가입하다 끊긴 계정(users 행 없음)은 지우고 가입시킨다 — 그 계정의 비밀번호로는 들어오지 못한다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const ghost = uuidv7();
    const { pool } = app.auth.old;
    await pool.query(
      `INSERT INTO public."user" (id, name, email, email_verified, created_at, updated_at) VALUES ($1, 'ghost', 'bee@example.com', true, now(), now())`,
      [ghost],
    );
    await pool.query(
      `INSERT INTO public.account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES ($1, $2::text, 'credential', $2::uuid, $3, now(), now())`,
      [uuidv7(), ghost, oldHash("ghost-password-123")],
    );
    const old = await oldCookie(app, ghost);
    const res = await accept(
      app,
      joinBody((await issue(app, owner.headers)).token, { email: "Bee@Example.com" }),
    );
    expect(res.statusCode, res.body).toBe(200);
    expect((await pool.query('SELECT 1 FROM public."user" WHERE id = $1', [ghost])).rows).toEqual([]);
    expect((await me(app, old)).statusCode).toBe(401);
    await expect(signInWeb(app, "bee@example.com", "ghost-password-123")).rejects.toThrow("401");
    await signInWeb(app, "bee@example.com", PASSWORD);
  });

  it("쓰는 사람이 있으면 409 field:email — 그 사람의 세션과 계정은 그대로이고 초대도 남는다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const bee = await joinMember(app);
    const issued = await issue(app, owner.headers);
    const before = await counts(app);
    const res = await accept(app, joinBody(issued.token, { handle: "wasp", email: bee.email }));
    expect([res.statusCode, res.json()]).toEqual([
      409,
      expect.objectContaining({ code: "CONFLICT", details: { field: "email" } }),
    ]);
    expect(await counts(app)).toEqual(before);
    expect((await me(app, bee)).statusCode).toBe(200);
    expect((await findValidInvite(app.db, issued.token, new Date()))?.id).toBe(issued.invite.id);
  });

  it("같은 이메일로 두 사람이 동시에 가입하면 한 명만 되고, 다른 초대는 쓰이지 않는다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const [first, second] = [await issue(app, owner.headers), await issue(app, owner.headers)];
    const [a, b] = await Promise.all([
      accept(app, joinBody(first.token)),
      accept(app, joinBody(second.token, { handle: "wasp" })),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const unused = a.statusCode === 200 ? second : first;
    expect((await findValidInvite(app.db, unused.token, new Date()))?.id).toBe(unused.invite.id);
  });
});

describe("재설정 링크", () => {
  const NEXT = "brand-new-password-42";
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    app!.fastify.inject({ method: "POST", url, payload, headers });
  const linkFor = async (userId: string, headers: Record<string, string>) => {
    const res = await post(`/api/v1/members/${userId}/reset-link`, {}, headers);
    expect(res.statusCode, res.body).toBe(201);
    return IssuedInvite.parse(res.json());
  };
  const usable = async (key: string) => (await post("/api/auth/recover/check", { key })).statusCode === 200;
  const setRole = (userId: string, role: string, headers: Record<string, string>) =>
    app!.fastify.inject({ method: "PATCH", url: `/api/v1/members/${userId}`, payload: { role }, headers });

  it("새 비밀번호를 정하면 그 사람의 세션이 모두 끊긴다. 바로 로그인시키지 않고, 한 번만 쓴다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const bee = await joinMember(app);
    const old = await oldCookie(app, bee.id);
    const { url, token: key, invite } = await linkFor(bee.id, await browserOf(app, owner.token));
    expect(url).toBe(`http://localhost:5173/recover#${key}`);
    expect(invite).toMatchObject({ kind: "reset", targetUserId: bee.id });
    const done = await post("/api/auth/recover", { key, password: NEXT });
    expect(done.statusCode, done.body).toBeLessThan(300);
    expect(cookieOf(done.headers)).not.toContain("session_token");
    for (const headers of [{ cookie: bee.cookie }, { cookie: old.cookie }])
      expect((await me(app, headers)).statusCode).toBe(401);
    await expect(signInWeb(app, bee.email, PASSWORD)).rejects.toThrow("401");
    await signInWeb(app, bee.email, NEXT);
    expect((await post("/api/auth/recover", { key, password: "another-password-42" })).statusCode).toBe(401);
  });

  it("업데이트하기 전에 낸 링크와 화면의 주소는 더 받지 않는다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const bee = await joinMember(app);
    const { token } = await linkFor(bee.id, await browserOf(app, owner.token));
    expect((await post("/api/v1/invites/lookup", { token })).statusCode).toBe(404);
    expect((await post("/api/v1/invites/reset", { token, password: NEXT })).statusCode).toBe(404);
    expect(await usable(token)).toBe(true);
  });

  it("앞 링크는 새 링크를 내면 무효가 된다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const bee = await joinMember(app);
    const [first, second] = [
      await linkFor(bee.id, await browserOf(app, owner.token)),
      await linkFor(bee.id, await browserOf(app, owner.token)),
    ];
    expect([await usable(first.token), await usable(second.token)]).toEqual([false, true]);
  });

  it("낸 관리자가 강등되거나 비활성이 되면 무효다. 소유자가 다시 낸 것은 남는다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const bee = await joinMember(app);
    const browser = await browserOf(app, owner.token);
    for (const take of ["demote", "deactivate"] as const) {
      const admin = await joinMember(app, { handle: `admin-${take}`, role: "admin" });
      const lose = () =>
        take === "demote"
          ? setRole(admin.id, "member", browser)
          : post(`/api/v1/members/${admin.id}/deactivate`, {}, owner.headers);
      const byAdmin = await linkFor(bee.id, { cookie: admin.cookie });
      const res = await lose();
      expect(res.statusCode, res.body).toBe(200);
      expect(await usable(byAdmin.token), take).toBe(false);
    }
    const admin = await joinMember(app, { handle: "admin3", role: "admin" });
    await linkFor(bee.id, { cookie: admin.cookie });
    const byOwner = await linkFor(bee.id, await browserOf(app, owner.token));
    await setRole(admin.id, "member", await browserOf(app, owner.token));
    expect(await usable(byOwner.token)).toBe(true);
  });

  it("받은 사람이 관리자로 오르면 관리자가 낸 것은 무효, 소유자가 낸 것은 남는다. 비활성이 되면 모두 무효다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const admin = await joinMember(app, { handle: "chief", role: "admin" });
    const bee = await joinMember(app);
    const byAdmin = await linkFor(bee.id, { cookie: admin.cookie });
    await setRole(bee.id, "admin", await browserOf(app, owner.token));
    expect(await usable(byAdmin.token)).toBe(false);
    await setRole(bee.id, "member", await browserOf(app, owner.token));
    expect(await usable(byAdmin.token)).toBe(false);
    const byOwner = await linkFor(bee.id, await browserOf(app, owner.token));
    await setRole(bee.id, "admin", await browserOf(app, owner.token));
    expect(await usable(byOwner.token)).toBe(true);
    await post(`/api/v1/members/${bee.id}/deactivate`, {}, owner.headers);
    expect(await usable(byOwner.token)).toBe(false);
  });

  it("링크를 거두지 못하면 역할도 바뀌지 않는다", async () => {
    app = await bootTestApp({}, roomy);
    const owner = await login(app);
    const admin = await joinMember(app, { handle: "chief", role: "admin" });
    const bee = await joinMember(app);
    await linkFor(bee.id, { cookie: admin.cookie });
    const { revokeRecoveryLink } = app.auth;
    app.auth.revokeRecoveryLink = async () => {
      throw new Error("disk I/O error");
    };
    expect((await setRole(admin.id, "member", await browserOf(app, owner.token))).statusCode).toBe(500);
    app.auth.revokeRecoveryLink = revokeRecoveryLink;
    expect((await me(app, admin)).json()).toMatchObject({ role: "admin" });
  });
});
