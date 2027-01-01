/** 세션 값은 서명한 꼴로만 오간다. 받는 곳은 서버에 등록된 주소에서 뽑는다 — 새 주소를 더해도 이 시험이 함께 본다 */
import { createHmac } from "node:crypto";
import { WIRE_PROTOCOL } from "@dodok/shared";
import { io } from "socket.io-client";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { createUserMessage } from "../src/modules/messages/service";
import { bootTestApp, login, TEST_LOCAL_TOKEN } from "./helpers/app";
import { testEnv } from "./helpers/env";
import { makePng } from "./helpers/png";
import { routesOf } from "./helpers/routes";
import { channelConversation } from "./helpers/seed";
import { oldCookie, signInWeb } from "./helpers/session";

const ORIGIN = testEnv.PUBLIC_URL as string;
/** 에이전트나 개인 토큰을 받는 주소 */
const AGENT_TOKEN = / \/(?:bridge|runner|mcp)\b| \/api\/v1\/setup\/\w+\.tgz$/;

/** 세션을 싣는 세 자리 — 스크립트의 값, 로그인 쿠키, 업데이트하기 전의 쿠키 */
const CARRIERS = {
  머리말: (value: string) => ({ authorization: `Bearer ${value}` }),
  쿠키: (value: string) => ({ cookie: `dodok.session_token=${encodeURIComponent(value)}` }),
  "옛 쿠키": (value: string) => ({ cookie: `dodok.session=${encodeURIComponent(value)}` }),
};
type Carrier = keyof typeof CARRIERS;
const carriers = Object.keys(CARRIERS) as Carrier[];
const valueOf = (cookie: string, name: string) =>
  decodeURIComponent(new RegExp(`(?:^|; )${name.replace(".", "\\.")}=([^;]+)`).exec(cookie)![1]!);
/** 서명을 뺀 것 — DB 에 있는 것은 이것이거나 이것의 해시다 */
const bare = (value: string) => value.slice(0, value.lastIndexOf("."));

describe("세션을 받는 입구", () => {
  let app: App;
  /** 자리마다 서버가 내준 값 */
  let issued: Record<Carrier, string>;
  let attachmentId: string;
  let documentId: string;
  let avatarUrl: string;

  beforeAll(async () => {
    // 주소마다 한 번씩 수백 번 부른다
    app = await bootTestApp(
      {},
      { runnerAdapter: true, runnerDirs: [], limits: { restPerMin: 10_000, localLoginPerMin: 10_000 } },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    issued = {
      머리말: (await login(app)).token,
      쿠키: valueOf((await signInWeb(app, "owner", TEST_LOCAL_TOKEN)).cookie, "dodok.session_token"),
      "옛 쿠키": valueOf((await oldCookie(app, app.ownerUserId)).cookie, "dodok.session"),
    };
    for (const value of Object.values(issued)) expect(bare(value).length).toBeGreaterThan(20);

    const call = async (
      method: "POST" | "PUT",
      url: string,
      payload: object | Buffer | string,
      type = "application/json",
    ) => {
      const res = await app.fastify.inject({
        method,
        url: `/api/v1/orgs/default${url}`,
        headers: { ...CARRIERS.머리말(issued.머리말), "content-type": type },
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
        expect(await get(url(), CARRIERS[carrier](issued[carrier]))).toBe(200);
        expect(await get(url(), CARRIERS[carrier](bare(issued[carrier])))).toBe(401);
      });

  it("설치 파일 — 서명한 값만 받는다", async () => {
    for (const carrier of carriers) {
      // 이 앱은 품은 파일이 없다
      expect(await get("/api/v1/setup/runner.tgz", CARRIERS[carrier](issued[carrier]))).toBe(404);
      expect(await get("/api/v1/setup/runner.tgz", CARRIERS[carrier](bare(issued[carrier])))).toBe(401);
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
    for (const carrier of carriers) {
      const open = (value: string) =>
        carrier === "머리말"
          ? wire({ token: value })
          : wire({}, CARRIERS[carrier](value) as { cookie: string });
      expect(await open(issued[carrier]), carrier).toBe("connected");
      expect(await open(bare(issued[carrier])), carrier).toBe("UNAUTHORIZED");
    }
  });

  it("서명이 틀린 값과 다른 자리의 값은 받지 않는다", async () => {
    const sign = (text: string, key: string) => createHmac("sha256", key).update(text).digest("base64");
    for (const carrier of carriers) {
      const value = issued[carrier];
      const token = bare(value);
      const signature = value.slice(token.length + 1);
      const wrong: Record<string, string> = {
        "서명 없이 점만": `${token}.`,
        "token 을 두 번": `${token}.${token}`,
        "다른 키의 서명": `${token}.${sign(token, "another-secret-another-secret-00")}`,
        "빈 키의 서명": `${token}.${sign(token, "\0")}`,
        "token 을 키로 쓴 서명": `${token}.${sign(token, token)}`,
        "한 글자 바꾼 서명": `${token}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`,
        "잘린 서명": `${token}.${signature.slice(0, -4)}`,
        "앞에 덧붙인 것": `x.${value}`,
        "뒤에 덧붙인 것": `${value}.x`,
        서명만: `.${signature}`,
      };
      for (const other of carriers)
        if (other !== carrier) {
          wrong[`${other} 자리의 값`] = issued[other];
          wrong[`${other} 자리의 서명`] = `${token}.${issued[other].slice(bare(issued[other]).length + 1)}`;
        }
      for (const [what, given] of Object.entries(wrong)) {
        const res = await app.fastify.inject({ url: "/api/v1/auth/me", headers: CARRIERS[carrier](given) });
        expect(res.statusCode, `${carrier}: ${what}`).toBe(401);
      }
      expect(await get("/api/v1/auth/me", CARRIERS[carrier](value)), carrier).toBe(200);
    }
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
        const got = await answer(route, CARRIERS[carrier](bare(issued[carrier])));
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
