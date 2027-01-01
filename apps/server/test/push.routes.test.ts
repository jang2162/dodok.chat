import { one } from "../src/db/client";
import { eq } from "drizzle-orm";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { isLocalVapidSubject, loadConfig } from "../src/config";
import { session as authSession } from "../src/db/schema";
import { pushDevices, pushSubscriptions } from "../src/db/schema";
import { listSubscriptions } from "../src/modules/push/service";
import { sweepExpiredSessions } from "../src/realtime/socket";
import { bootTestApp, login, noExternalTransport, userWithRole } from "./helpers/app";
import { testEnv } from "./helpers/env";
import { openSession } from "./helpers/session";

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/device-1";
const KEYS = {
  p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
  auth: "tBHItJI5svbpez7KI4CCXg",
};
const KEYS2 = { p256dh: `${KEYS.p256dh.slice(0, -4)}AAAA`, auth: "AAAAAAAAAAAAAAAAAAAAAA" };

function captureLogger() {
  const lines: Array<{ level: number; msg?: string } & Record<string, unknown>> = [];
  const logger = pino({ level: "debug" }, { write: (line: string) => void lines.push(JSON.parse(line)) });
  return { logger, lines };
}

/** 두 번째 사용자(member) — membership 이 없는 세션은 401 이라 userWithRole 로 만든다 */
async function secondUser(
  app: App,
  handle: string,
): Promise<{ id: string; headers: { authorization: string } }> {
  const { id, token } = await userWithRole(app, handle, "member");
  return { id, headers: { authorization: `Bearer ${token}` } };
}

describe("푸시 경로 /api/v1/push", () => {
  let app: App;
  let a: { id: string; headers: { authorization: string } };
  let b: { id: string; headers: { authorization: string } };

  beforeAll(async () => {
    app = await bootTestApp();
    a = { id: app.ownerUserId, headers: (await login(app)).headers };
    b = await secondUser(app, "bee");
  });
  afterAll(async () => {
    await app.close();
  });

  const call = (
    who: { headers: { authorization: string } } | undefined,
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: object,
  ) =>
    app.fastify.inject({
      method,
      url: `/api/v1/push${url}`,
      headers: { ...who?.headers, "user-agent": "vitest-agent/1.0" },
      ...(payload === undefined ? {} : { payload }),
    });
  const rows = async () => app.db.login.select().from(pushSubscriptions);

  it("GET /vapid-public-key → { publicKey }(설정의 공개키), 로그인 없으면 401", async () => {
    const res = await call(a, "GET", "/vapid-public-key");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ publicKey: testEnv.DODOK_VAPID_PUBLIC_KEY });
    expect((await call(undefined, "GET", "/vapid-public-key")).statusCode).toBe(401);
  });

  it("로그인 없이 등록·해지하면 401", async () => {
    expect(
      (await call(undefined, "POST", "/subscriptions", { endpoint: ENDPOINT, keys: KEYS })).statusCode,
    ).toBe(401);
    expect((await call(undefined, "DELETE", "/subscriptions", { endpoint: ENDPOINT })).statusCode).toBe(401);
    expect(await rows()).toEqual([]);
  });

  it("POST /subscriptions → 204, 행 하나(user_agent 저장). 같은 endpoint 다시 → 행 하나, keys 갱신", async () => {
    const res = await call(a, "POST", "/subscriptions", { endpoint: ENDPOINT, keys: KEYS });
    expect(res.statusCode).toBe(204);
    expect(await rows()).toEqual([
      expect.objectContaining({
        userId: a.id,
        endpoint: ENDPOINT,
        keys: KEYS,
        userAgent: "vitest-agent/1.0",
      }),
    ]);
    const firstId = (await rows())[0]?.id;

    expect((await call(a, "POST", "/subscriptions", { endpoint: ENDPOINT, keys: KEYS2 })).statusCode).toBe(
      204,
    );
    expect(await rows()).toEqual([expect.objectContaining({ id: firstId, userId: a.id, keys: KEYS2 })]);
  });

  it("[Review Focus 1] A 가 등록한 endpoint 를 B 가 등록하면 행 하나, user_id = B", async () => {
    expect((await call(a, "POST", "/subscriptions", { endpoint: ENDPOINT, keys: KEYS })).statusCode).toBe(
      204,
    );
    expect((await call(b, "POST", "/subscriptions", { endpoint: ENDPOINT, keys: KEYS2 })).statusCode).toBe(
      204,
    );
    const all = (await rows()).filter((r) => r.endpoint === ENDPOINT);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ userId: b.id, keys: KEYS2 });

    // A 의 발송 목록에는 그 endpoint 가 없고 B 의 목록에만 있다 — A 에게 B 의 알림이 가지 않는다
    expect((await listSubscriptions(app.db, a.id)).map((s) => s.endpoint)).not.toContain(ENDPOINT);
    expect(await listSubscriptions(app.db, b.id)).toContainEqual(
      expect.objectContaining({ endpoint: ENDPOINT, keys: KEYS2 }),
    );

    // A 는 이제 소유자가 아니다 — A 가 DELETE 해도 204 이고 B 의 행이 남는다
    expect((await call(a, "DELETE", "/subscriptions", { endpoint: ENDPOINT })).statusCode).toBe(204);
    expect((await rows()).filter((r) => r.endpoint === ENDPOINT)).toEqual([
      expect.objectContaining({ userId: b.id, keys: KEYS2 }),
    ]);
    expect(await listSubscriptions(app.db, b.id)).toContainEqual(
      expect.objectContaining({ endpoint: ENDPOINT, keys: KEYS2 }),
    );
  });

  it("DELETE /subscriptions — 자기 것만 지운다. 남의 endpoint·없는 endpoint 도 204", async () => {
    const other = "https://web.push.apple.com/device-a";
    expect((await call(a, "POST", "/subscriptions", { endpoint: other, keys: KEYS })).statusCode).toBe(204);

    // B 가 A 의 endpoint 를 지우려 한다 → 204 이지만 A 의 행은 남는다
    expect((await call(b, "DELETE", "/subscriptions", { endpoint: other })).statusCode).toBe(204);
    expect(
      await one(app.db.login.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, other))),
    ).toMatchObject({ userId: a.id });

    // A 가 지운다 → 행 없음. 다시 지워도 204(멱등)
    expect((await call(a, "DELETE", "/subscriptions", { endpoint: other })).statusCode).toBe(204);
    expect(
      await one(app.db.login.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, other))),
    ).toBeUndefined();
    expect((await call(a, "DELETE", "/subscriptions", { endpoint: other })).statusCode).toBe(204);
    expect(
      (await call(a, "DELETE", "/subscriptions", { endpoint: "https://nope.example/x" })).statusCode,
    ).toBe(204);
  });

  it("잘못된 입력은 400 VALIDATION, 행을 만들지 않는다", async () => {
    const before = (await rows()).length;
    for (const payload of [
      { endpoint: "http://push.example/x", keys: KEYS },
      { endpoint: `https://push.example/${"a".repeat(2048)}`, keys: KEYS },
      { endpoint: ENDPOINT, keys: { ...KEYS, auth: "a+b/c" } },
      { endpoint: ENDPOINT },
      {},
    ]) {
      const res = await call(a, "POST", "/subscriptions", payload);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "VALIDATION" });
    }
    expect((await call(a, "DELETE", "/subscriptions", {})).statusCode).toBe(400);
    expect((await call(a, "DELETE", "/subscriptions", { endpoint: "x".repeat(2049) })).statusCode).toBe(400);
    expect(await rows()).toHaveLength(before);
  });
});

describe("구독은 등록한 세션에 묶인다 — 세션이 지워지거나 만료되면 보내지 않는다", () => {
  let app: App;
  let userId: string;
  const password = "p".repeat(16);

  beforeAll(async () => {
    app = await bootTestApp();
    ({ id: userId } = await userWithRole(app, "sess", "member"));
    const ctx = await app.auth.$context;
    await ctx.internalAdapter.linkAccount({
      userId,
      providerId: "credential",
      accountId: userId,
      password: await ctx.password.hash(password),
    });
  });
  afterAll(async () => {
    await app.close();
  });

  const newSession = async () => {
    const s = await openSession(app, userId);
    return { id: s.id, token: s.token, headers: { authorization: `Bearer ${s.token}` } };
  };
  const subscribe = async (who: { headers: { authorization: string } }, endpoint: string) => {
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/push/subscriptions",
      headers: who.headers,
      payload: { endpoint, keys: KEYS },
    });
    expect(res.statusCode).toBe(204);
  };
  const endpoints = async () => (await listSubscriptions(app.db, userId)).map((s) => s.endpoint).sort();
  const rowOf = async (endpoint: string) =>
    one(app.db.login.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)));

  it("행에 등록한 세션 id 가 남고, 같은 endpoint 를 다른 세션이 다시 등록하면 그 세션으로 옮긴다", async () => {
    const s1 = await newSession();
    const s2 = await newSession();
    await subscribe(s1, "https://push.example/move");
    expect(await rowOf("https://push.example/move")).toMatchObject({ userId, sessionId: s1.id });
    await subscribe(s2, "https://push.example/move");
    expect(await rowOf("https://push.example/move")).toMatchObject({ userId, sessionId: s2.id });
  });

  it("로그아웃하면 그 세션의 구독만 지워진다 — 다른 세션의 구독은 남는다", async () => {
    const s1 = await newSession();
    const s2 = await newSession();
    await subscribe(s1, "https://push.example/logout-1");
    await subscribe(s2, "https://push.example/logout-2");
    const res = await app.fastify.inject({ method: "POST", url: "/api/v1/auth/logout", headers: s1.headers });
    expect(res.statusCode).toBe(200);
    expect(await rowOf("https://push.example/logout-1")).toBeUndefined();
    expect(await rowOf("https://push.example/logout-2")).toMatchObject({ sessionId: s2.id });
  });

  it("비밀번호를 바꾸면 이 세션의 구독은 남고 끊긴 다른 세션의 구독은 지워진다", async () => {
    const keep = await newSession();
    const other = await newSession();
    await subscribe(keep, "https://push.example/pw-keep");
    await subscribe(other, "https://push.example/pw-other");
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/me/password",
      headers: keep.headers,
      payload: { current: password, next: password },
    });
    expect(res.statusCode).toBe(204);
    expect(await rowOf("https://push.example/pw-keep")).toMatchObject({ sessionId: keep.id });
    expect(await rowOf("https://push.example/pw-other")).toBeUndefined();
  });

  it("사용자의 세션을 모두 지우면(재설정·비활성화·owner 토큰 교체가 쓰는 deleteUserSessions) 그 사용자의 구독이 모두 지워진다", async () => {
    await subscribe(await newSession(), "https://push.example/all-1");
    await subscribe(await newSession(), "https://push.example/all-2");
    await (await app.auth.$context).internalAdapter.deleteUserSessions(userId);
    expect(
      await app.db.login.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)),
    ).toEqual([]);
  });

  it("만료된 세션의 구독은 청소 전에도 발송 목록에서 빠지고, 청소가 행을 지운다", async () => {
    const live = await newSession();
    const stale = await newSession();
    await subscribe(live, "https://push.example/exp-live");
    await subscribe(stale, "https://push.example/exp-stale");
    await app.db.login
      .update(authSession)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authSession.id, stale.id));
    expect(await endpoints()).toContain("https://push.example/exp-live");
    expect(await endpoints()).not.toContain("https://push.example/exp-stale");
    expect(await rowOf("https://push.example/exp-stale")).toBeDefined();

    await sweepExpiredSessions(app.io, app.db);
    expect(await rowOf("https://push.example/exp-stale")).toBeUndefined();
    expect(await rowOf("https://push.example/exp-live")).toMatchObject({ sessionId: live.id });
  });
});

describe("기기 경로 /api/v1/push/capabilities·devices", () => {
  let app: App;
  let a: { id: string; headers: { authorization: string } };
  let b: { id: string; headers: { authorization: string } };
  const TOKEN = "cd".repeat(32);
  const IOS = { platform: "ios", token: TOKEN, appId: "chat.dodok.app", environment: "production" };
  const ANDROID = { platform: "android", token: "fcm-token-route", appId: "chat.dodok.android" };

  beforeAll(async () => {
    app = await bootTestApp({}, { pushTransports: { fcm: noExternalTransport("fcm") } });
    a = { id: app.ownerUserId, headers: (await login(app)).headers };
    b = await secondUser(app, "cee");
  });
  afterAll(async () => {
    await app.close();
  });

  const call = (
    who: { headers: { authorization: string } } | undefined,
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: object,
  ) =>
    app.fastify.inject({
      method,
      url: `/api/v1/push${url}`,
      headers: { ...who?.headers },
      ...(payload === undefined ? {} : { payload }),
    });
  const devices = async () => app.db.login.select().from(pushDevices);

  it("GET /capabilities 는 붙은 통로로 정해진 능력(fcm 만 주입 → android)을 돌려주고, 로그인 없으면 401", async () => {
    const res = await call(a, "GET", "/capabilities");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ webpush: true, ios: false, android: true });
    expect((await call(undefined, "GET", "/capabilities")).statusCode).toBe(401);
  });

  it("통로를 주입하지 않은 앱은 웹 푸시만 켜져 있다", async () => {
    const plain = await bootTestApp();
    try {
      const res = await plain.fastify.inject({
        method: "GET",
        url: "/api/v1/push/capabilities",
        headers: (await login(plain)).headers,
      });
      expect(res.json()).toEqual({ webpush: true, ios: false, android: false });
    } finally {
      await plain.close();
    }
  });

  it("apns 통로만 붙은 앱은 ios 만 켜지고 iOS 등록을 받는다 — webpush 를 덮어도 웹 푸시는 켜진 채", async () => {
    const iosOnly = await bootTestApp(
      {},
      { pushTransports: { webpush: noExternalTransport("webpush"), apns: noExternalTransport("apns") } },
    );
    try {
      const { headers } = await login(iosOnly);
      const caps = await iosOnly.fastify.inject({ method: "GET", url: "/api/v1/push/capabilities", headers });
      expect(caps.json()).toEqual({ webpush: true, ios: true, android: false });
      const ios = await iosOnly.fastify.inject({
        method: "POST",
        url: "/api/v1/push/devices",
        headers,
        payload: IOS,
      });
      expect(ios.statusCode).toBe(200);
      const android = await iosOnly.fastify.inject({
        method: "POST",
        url: "/api/v1/push/devices",
        headers,
        payload: ANDROID,
      });
      expect(android.json()).toMatchObject({ code: "PUSH_UNAVAILABLE" });
    } finally {
      await iosOnly.close();
    }
  });

  it("iOS 통로가 꺼져 있으면 iOS 등록은 PUSH_UNAVAILABLE(503), 행을 만들지 않는다. Android 는 등록된다", async () => {
    const ios = await call(a, "POST", "/devices", IOS);
    expect(ios.statusCode).toBe(503);
    expect(ios.json()).toMatchObject({ code: "PUSH_UNAVAILABLE" });
    expect(await devices()).toEqual([]);

    const android = await call(a, "POST", "/devices", ANDROID);
    expect(android.statusCode).toBe(200);
    const { id } = android.json() as { id: string };
    expect(await devices()).toEqual([expect.objectContaining({ id, userId: a.id, token: ANDROID.token })]);
  });

  it("같은 토큰을 B 가 등록하면 같은 id 로 B 에게 옮겨 간다(Review Focus 1)", async () => {
    const first = (await call(a, "POST", "/devices", ANDROID)).json() as { id: string };
    const second = (await call(b, "POST", "/devices", ANDROID)).json() as { id: string };
    expect(second.id).toBe(first.id);
    expect((await devices()).filter((d) => d.token === ANDROID.token)).toEqual([
      expect.objectContaining({ userId: b.id }),
    ]);
  });

  it("형식이 틀리면 400 VALIDATION — iOS 토큰 63자·environment 없음·알 수 없는 platform, 로그인 없으면 401", async () => {
    for (const bad of [
      { ...IOS, token: "a".repeat(63) },
      { platform: "ios", token: TOKEN, appId: "x" },
      { ...ANDROID, platform: "web" },
      {},
    ]) {
      const res = await call(a, "POST", "/devices", bad);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "VALIDATION" });
    }
    expect((await call(undefined, "POST", "/devices", ANDROID)).statusCode).toBe(401);
  });

  it("DELETE /devices 는 자기 행만 지운다. 남의 것·없는 것도 204, 본문이 틀리면 400", async () => {
    expect((await call(a, "DELETE", "/devices", { token: ANDROID.token })).statusCode).toBe(204);
    expect((await devices()).some((d) => d.token === ANDROID.token)).toBe(true); // 지금은 B 의 행
    expect((await call(b, "DELETE", "/devices", { token: ANDROID.token })).statusCode).toBe(204);
    expect((await devices()).some((d) => d.token === ANDROID.token)).toBe(false);
    expect((await call(b, "DELETE", "/devices", { token: "없음" })).statusCode).toBe(204);
    expect((await call(b, "DELETE", "/devices", {})).statusCode).toBe(400);
    expect((await call(undefined, "DELETE", "/devices", { token: "x" })).statusCode).toBe(401);
  });
});

describe("VAPID 설정", () => {
  it("DODOK_VAPID_SUBJECT 기본값은 mailto:dodok@localhost, mailto:·https: 가 아니면 설정 오류", () => {
    expect(loadConfig({ ...testEnv, DODOK_VAPID_SUBJECT: undefined }).vapid).toEqual({
      publicKey: testEnv.DODOK_VAPID_PUBLIC_KEY,
      privateKey: testEnv.DODOK_VAPID_PRIVATE_KEY,
      subject: "mailto:dodok@localhost",
    });
    expect(loadConfig({ ...testEnv, DODOK_VAPID_SUBJECT: "" }).vapid.subject).toBe("mailto:dodok@localhost");
    expect(loadConfig({ ...testEnv, DODOK_VAPID_SUBJECT: "https://dodok.example.com" }).vapid.subject).toBe(
      "https://dodok.example.com",
    );
    for (const bad of ["ops@example.com", "http://dodok.example.com", "mailto:"]) {
      expect(() => loadConfig({ ...testEnv, DODOK_VAPID_SUBJECT: bad })).toThrow(/DODOK_VAPID_SUBJECT/);
    }
  });

  it("키 환경변수가 비었으면 undefined — 앱이 DODOK_DATA_DIR/vapid.json 으로 간다", () => {
    const c = loadConfig({ ...testEnv, DODOK_VAPID_PUBLIC_KEY: "", DODOK_VAPID_PRIVATE_KEY: undefined });
    expect(c.vapid.publicKey).toBeUndefined();
    expect(c.vapid.privateKey).toBeUndefined();
  });

  it("키 환경변수가 없으면 앱이 DODOK_DATA_DIR/vapid.json 을 만들어 그 공개키를 낸다", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "dodok-vapid-app-"));
    let app: App | undefined;
    try {
      app = await bootTestApp({
        DODOK_DATA_DIR: dataDir,
        DODOK_VAPID_PUBLIC_KEY: "",
        DODOK_VAPID_PRIVATE_KEY: "",
      });
      const file = join(dataDir, "vapid.json");
      expect(existsSync(file)).toBe(true);
      const { publicKey } = JSON.parse(readFileSync(file, "utf8")) as { publicKey: string };
      const { headers } = await login(app);
      const res = await app.fastify.inject({ method: "GET", url: "/api/v1/push/vapid-public-key", headers });
      expect(res.json()).toEqual({ publicKey });
    } finally {
      await app?.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("mailto 주체에 @ 가 둘이면 마지막 @ 뒤가 호스트다 — a@b@localhost 는 로컬, a@localhost@example.com 은 로컬 아님", () => {
    expect(isLocalVapidSubject("mailto:a@b@localhost")).toBe(true);
    expect(isLocalVapidSubject("mailto:a@localhost@example.com")).toBe(false);
  });

  const localWarns = (lines: ReturnType<typeof captureLogger>["lines"]) =>
    lines.filter((l) => l.level === 40 && /VAPID subject is a local placeholder/.test(l.msg ?? ""));

  it("주체의 호스트가 로컬이면 시작 때 warn 한 번(주체를 싣는다), 실제 연락처면 0번", async () => {
    for (const [subject, expected] of [
      [undefined, 1],
      ["mailto:ops@localhost", 1],
      ["mailto:me@box.local", 1],
      ["https://127.0.0.1:8443", 1],
      ["https://localhost", 1],
      ["mailto:ops@example.com", 0],
      ["https://dodok.example.com/contact", 0],
      ["mailto:localhost@example.com", 0],
    ] as const) {
      const { logger, lines } = captureLogger();
      // 빈 값 = 설정 안 함 → 기본값 mailto:dodok@localhost
      const app = await bootTestApp({ DODOK_VAPID_SUBJECT: subject ?? "" }, { logger });
      await app.close();
      const warns = localWarns(lines);
      expect({ subject, count: warns.length }).toEqual({ subject, count: expected });
      if (expected === 1)
        expect(warns[0]).toMatchObject({ vapidSubject: subject ?? "mailto:dodok@localhost" });
    }
  });
});
