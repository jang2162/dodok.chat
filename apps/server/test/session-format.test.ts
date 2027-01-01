/** 세션 값은 서명한 꼴로만 오간다. 받는 곳은 서버에 등록된 주소에서 뽑는다 — 새 주소를 더해도 이 시험이 함께 본다 */
import { createHmac } from "node:crypto";
import { type User, WIRE_PROTOCOL } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { io } from "socket.io-client";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { SESSION_COOKIE } from "../src/auth";
import { one } from "../src/db/client";
import { session } from "../src/db/schema";
import { createUserMessage } from "../src/modules/messages/service";
import { bootTestApp, login } from "./helpers/app";
import { testEnv } from "./helpers/env";
import { makePng } from "./helpers/png";
import { routesOf } from "./helpers/routes";
import { channelConversation } from "./helpers/seed";
import { openSession, rowTokenOf } from "./helpers/session";

const ORIGIN = testEnv.PUBLIC_URL as string;
/** 에이전트나 개인 토큰을 받는 주소 */
const AGENT_TOKEN = / \/(?:bridge|runner|mcp)\b| \/api\/v1\/setup\/\w+\.tgz$/;
const PASSWORD = "session-format-password";
const roomy = { limits: { localLoginPerMin: 100 } };

const asBearer = (value: string) => ({ authorization: `Bearer ${value}` });
const asCookie = (value: string) => ({ cookie: `${SESSION_COOKIE}=${encodeURIComponent(value)}` });
const CARRIERS = { 머리말: asBearer, 쿠키: asCookie } as const;
type Carrier = keyof typeof CARRIERS;
const carriers = Object.keys(CARRIERS) as Carrier[];

const rowsOf = (app: App, userId: string) =>
  app.db.login
    .select({ id: session.id, token: session.token })
    .from(session)
    .where(eq(session.userId, userId));

const me = async (app: App, headers: Record<string, string>) =>
  (await app.fastify.inject({ url: "/api/v1/auth/me", headers })).statusCode;

describe("세션을 받는 입구", () => {
  let app: App;
  /** 로그인이 내준 값 */
  let issued: string;
  /** 같은 값에서 서명을 뺀 것 */
  let unsigned: string;
  let attachmentId: string;
  let documentId: string;
  let avatarUrl: string;

  beforeAll(async () => {
    // 주소마다 한 번씩 수백 번 부른다
    app = await bootTestApp({}, { runnerAdapter: true, runnerDirs: [], limits: { restPerMin: 10_000 } });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    issued = (await login(app)).token;
    unsigned = (await rowsOf(app, app.ownerUserId))[0]!.token;
    expect(rowTokenOf(issued)).toBe(unsigned);

    const call = async (
      method: "POST" | "PUT",
      url: string,
      payload: object | Buffer | string,
      type = "application/json",
    ) => {
      const res = await app.fastify.inject({
        method,
        url: `/api/v1/orgs/default${url}`,
        headers: { ...asBearer(issued), "content-type": type },
        payload,
      });
      if (res.statusCode >= 300) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
      return res.json();
    };
    const channelId = (await call("POST", "/channels", { name: "format" })).channel.id as string;
    attachmentId = (await call("POST", `/attachments?channelId=${channelId}`, makePng(8, 8), "image/png")).id;
    const message = await createUserMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channelId),
      authorId: app.ownerUserId,
      bodyMd: "# 문서",
      clientMsgId: "session-format",
    });
    documentId = (await call("POST", "/documents/from-message", { messageId: message.id })).documentId;
    avatarUrl = (await call("PUT", "/profile/avatar", makePng(64, 64), "image/png")).user.avatarUrl;
  });
  afterAll(() => app.close());

  const get = async (url: string, headers: Record<string, string>) =>
    (await app.fastify.inject({ url, headers })).statusCode;

  const ENTRANCES: Record<string, () => string> = {
    "내 정보": () => "/api/v1/auth/me",
    "옛 주소": () => "/api/v1/channels",
    "새 주소": () => "/api/v1/orgs/default/channels",
    "첨부 내려받기": () => `/api/v1/orgs/default/attachments/${attachmentId}?download=1`,
    "문서의 내용": () => `/api/v1/orgs/default/documents/${documentId}/versions/1/content`,
    아바타: () => avatarUrl,
  };
  for (const [name, url] of Object.entries(ENTRANCES))
    for (const carrier of carriers)
      it(`${name}, ${carrier} — 서명한 값만 받는다`, async () => {
        expect(await get(url(), CARRIERS[carrier](issued))).toBe(200);
        expect(await get(url(), CARRIERS[carrier](unsigned))).toBe(401);
      });

  it("설치 파일 — 서명한 값만 받는다", async () => {
    for (const carrier of carriers) {
      // 이 앱은 품은 파일이 없다
      expect(await get("/api/v1/setup/runner.tgz", CARRIERS[carrier](issued))).toBe(404);
      expect(await get("/api/v1/setup/runner.tgz", CARRIERS[carrier](unsigned))).toBe(401);
    }
  });

  const wire = (auth: Record<string, unknown>, headers: Record<string, string> = {}) =>
    new Promise<string>((resolve) => {
      const socket = io(app.url, {
        transports: ["websocket"],
        reconnection: false,
        forceNew: true,
        auth: { protocol: WIRE_PROTOCOL, ...auth },
        extraHeaders: { origin: ORIGIN, ...headers },
      });
      const done = (result: string) => {
        socket.close();
        resolve(result);
      };
      socket.once("connect", () => done("connected"));
      socket.once("connect_error", (err) => done((err as { data?: { code?: string } }).data?.code ?? "?"));
    });

  it("실시간 연결 — 서명한 값만 받는다", async () => {
    expect(await wire({ token: issued })).toBe("connected");
    expect(await wire({}, asCookie(issued))).toBe("connected");
    expect(await wire({ token: unsigned })).toBe("UNAUTHORIZED");
    expect(await wire({}, asCookie(unsigned))).toBe("UNAUTHORIZED");
  });

  it("서명이 틀린 값은 어느 꼴이든 받지 않는다", async () => {
    const sign = (text: string, key: string) => createHmac("sha256", key).update(text).digest("base64");
    const signature = issued.slice(issued.lastIndexOf(".") + 1);
    const other = rowTokenOf((await openSession(app, app.ownerUserId)).token);
    const wrong = {
      "서명 없이 점만": `${unsigned}.`,
      "token 을 두 번": `${unsigned}.${unsigned}`,
      "다른 키의 서명": `${unsigned}.${sign(unsigned, "another-secret-another-secret-00")}`,
      "빈 키의 서명": `${unsigned}.${sign(unsigned, "\0")}`,
      "token 을 키로 쓴 서명": `${unsigned}.${sign(unsigned, unsigned)}`,
      "다른 세션의 서명": `${other}.${signature}`,
      "한 글자 바꾼 서명": `${unsigned}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`,
      "잘린 서명": `${unsigned}.${signature.slice(0, -4)}`,
      "앞에 덧붙인 것": `x.${issued}`,
      "뒤에 덧붙인 것": `${issued}.x`,
      서명만: `.${signature}`,
    };
    for (const [what, value] of Object.entries(wrong)) {
      for (const carrier of carriers) expect(await me(app, CARRIERS[carrier](value)), what).toBe(401);
      expect(await wire({ token: value }), what).toBe("UNAUTHORIZED");
    }
    expect(await me(app, asBearer(issued))).toBe(200);
  });

  it("로그인이 필요한 모든 주소 — 서명 없는 값은 로그인하지 않은 것과 답이 같다", async () => {
    const answer = async (route: string, headers: Record<string, string>) => {
      const [method, pattern] = route.split(" ") as [string, string];
      const url = pattern
        .replace(":orgSlug", "default")
        .replaceAll(/:[A-Za-z]+/g, uuid())
        .replace(/\*$/, "none");
      const res = await app.fastify.inject({ method: method as "GET", url, headers });
      return {
        status: res.statusCode,
        code: res.headers["content-type"]?.includes("json") && res.json().code,
      };
    };
    const guarded: string[] = [];
    const opened: string[] = [];
    // 로그아웃은 맨 끝에 — 먼저 통하면 그 뒤의 주소가 그 때문에 막힌다
    const isLogout = (route: string) => route.endsWith("/auth/logout");
    const routes = routesOf(app.fastify).toSorted((a, b) => Number(isLogout(a)) - Number(isLogout(b)));
    for (const route of routes) {
      const anonymous = await answer(route, {});
      if (anonymous.status !== 401) continue;
      guarded.push(route);
      for (const carrier of carriers) {
        const got = await answer(route, CARRIERS[carrier](unsigned));
        // 에이전트 토큰을 받는 주소는 틀린 토큰을 세다가 429 로 막는다
        if (got.status === 429 && AGENT_TOKEN.test(route)) continue;
        if (got.status !== 401 || got.code !== anonymous.code)
          opened.push(`${route} ${carrier} ${got.status}`);
      }
    }
    expect(guarded.length).toBeGreaterThan(250);
    expect(opened).toEqual([]);
  });
});

describe("세션 값을 내주는 곳", () => {
  let app: App;
  afterEach(() => app.close());

  it("로그인, 가입, 재설정 — 응답과 쿠키가 같은 값이고 서명이 붙어 있다", async () => {
    app = await bootTestApp({}, roomy);
    const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
      app.fastify.inject({ method: "POST", url: `/api/v1${url}`, payload, headers });
    const owner = await post("/auth/local", { token: testEnv.LOCAL_AUTH_TOKEN });
    const ownerHeaders = asBearer(owner.json().sessionToken);
    const invite = (await post("/invites", { role: "member" }, ownerHeaders)).json().token as string;
    const email = "bee@example.com";
    const joined = await post("/invites/accept", {
      token: invite,
      handle: "bee",
      displayName: "Bee",
      email,
      password: PASSWORD,
    });
    const bee = (joined.json() as { user: User }).user.id;
    const member = await post("/auth/local", { email, password: PASSWORD });
    const link = (await post(`/members/${bee}/reset-link`, {}, ownerHeaders)).json().token as string;
    const before = [joined, member];
    const reset = await post("/invites/reset", { token: link, password: `${PASSWORD}-2` });

    const tokens = (await app.db.login.select({ token: session.token }).from(session)).map((r) => r.token);
    for (const res of [owner, ...before, reset]) {
      expect(res.statusCode).toBe(200);
      const value = res.json().sessionToken as string;
      expect(res.cookies.find((c) => c.name === SESSION_COOKIE)?.value).toBe(value);
      expect(tokens).not.toContain(value);
      expect(tokens.includes(rowTokenOf(value))).toBe(!before.includes(res));
    }
    for (const res of [owner, reset])
      for (const carrier of carriers)
        expect(await me(app, CARRIERS[carrier](res.json().sessionToken))).toBe(200);
    // 재설정은 앞서 낸 것을 모두 끊는다
    for (const res of before) expect(await me(app, asBearer(res.json().sessionToken))).toBe(401);
  });
});

describe("세션을 끝내는 곳", () => {
  let app: App;
  let owner: Record<string, string>;
  let bee: string;
  const email = "bee@example.com";

  const post = (url: string, payload: object | undefined, headers: Record<string, string> = {}) =>
    app.fastify.inject({
      method: "POST",
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
  /** 로그인하고 그 세션의 행 id 를 함께 낸다 */
  const open = async (): Promise<{ id: string; value: string }> => {
    const known = new Set((await rowsOf(app, bee)).map((r) => r.id));
    const value = (await post("/auth/local", { email, password: PASSWORD })).json().sessionToken as string;
    return { id: (await rowsOf(app, bee)).find((r) => !known.has(r.id))!.id, value };
  };
  const ids = async () => (await rowsOf(app, bee)).map((r) => r.id).toSorted();

  const boot = async () => {
    app = await bootTestApp({}, roomy);
    owner = (await login(app)).headers;
    const invite = (await post("/invites", { role: "member" }, owner)).json().token as string;
    const joined = await post("/invites/accept", {
      token: invite,
      handle: "bee",
      displayName: "Bee",
      email,
      password: PASSWORD,
    });
    bee = joined.json().user.id;
    await app.db.login.delete(session).where(eq(session.userId, bee));
  };
  afterEach(() => app.close());

  for (const carrier of carriers) {
    it(`로그아웃, ${carrier} — 그 세션의 행만 지운다`, async () => {
      await boot();
      const [mine, other] = [await open(), await open()];
      expect((await post("/auth/logout", undefined, CARRIERS[carrier](mine.value))).statusCode).toBe(200);
      expect(await ids()).toEqual([other.id]);
      expect(await me(app, asBearer(mine.value))).toBe(401);
      expect(await me(app, asBearer(other.value))).toBe(200);
    });

    it(`비밀번호 변경, ${carrier} — 바꾼 세션만 남는다`, async () => {
      await boot();
      const sessions = [await open(), await open(), await open()];
      const mine = sessions[1]!;
      const body = { current: PASSWORD, next: `${PASSWORD}-2` };
      expect((await post("/me/password", body, CARRIERS[carrier](mine.value))).statusCode).toBe(204);
      expect(await ids()).toEqual([mine.id]);
      for (const s of sessions) expect(await me(app, asBearer(s.value))).toBe(s === mine ? 200 : 401);
    });
  }

  it("비활성화 — 그 사람의 세션을 모두 지우고, 다시 활성화해도 옛 값은 통하지 않는다", async () => {
    await boot();
    const sessions = [await open(), await open()];
    expect((await post(`/members/${bee}/deactivate`, undefined, owner)).statusCode).toBe(200);
    expect(await ids()).toEqual([]);
    expect((await post(`/members/${bee}/reactivate`, undefined, owner)).statusCode).toBe(200);
    for (const s of sessions) expect(await me(app, asBearer(s.value))).toBe(401);
    expect(
      await one(app.db.login.select().from(session).where(eq(session.userId, app.ownerUserId))),
    ).toBeDefined();
  });
});
