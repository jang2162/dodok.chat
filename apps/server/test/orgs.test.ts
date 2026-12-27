import { DEFAULT_ORG_SLUG, legacyPath, orgPath } from "@dodok/shared";
import { isReservedPath } from "@sillplate/http";
import type { RouteOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { bootTestApp, login } from "./helpers/app";

/** 앱이 등록하는 라우트를 모두 모은다 — 목록을 손으로 적으면 새 라우트가 빠진다 */
const routes = vi.hoisted(() => [] as { method: string; url: string }[]);
vi.mock("fastify", async (original) => {
  const mod = await original<typeof import("fastify")>();
  const create = (options: Parameters<typeof mod.default>[0]) => {
    const app = mod.default(options);
    app.addHook("onRoute", (r: RouteOptions) => {
      for (const method of [r.method].flat()) routes.push({ method, url: r.url });
    });
    return app;
  };
  return { ...mod, default: create };
});

const ORG = "/api/v1/orgs/:orgSlug";
const PROBLEM = "application/problem+json";
const fill = (url: string, slug: string) =>
  url
    .replace(":orgSlug", slug)
    .replace(/:file\b/g, "x.png")
    .replace(/:\w+/g, "019a0000-0000-7000-8000-000000000000");

let app: App;
let headers: Record<string, string>;
let orgRoutes: { method: string; url: string }[];

beforeAll(async () => {
  app = await bootTestApp();
  headers = (await login(app)).headers;
  orgRoutes = routes.filter(
    (r) => r.url.startsWith(`${ORG}/`) && !r.url.endsWith("*") && r.method !== "HEAD",
  );
});
afterAll(() => app.close());

const inject = (method: string, url: string, h: Record<string, string> = {}, payload?: object) =>
  app.fastify.inject({ method: method as "GET", url, headers: h, ...(payload ? { payload } : {}) });

describe("조직 주소와 옛 주소", () => {
  it("조직에 속하지 않는 주소는 웹의 표와 서버의 등록이 같다", () => {
    expect(orgRoutes.length).toBeGreaterThan(100); // 모으지 못했는데 통과하지 않게
    const legacy = orgRoutes.map((r) => `${r.method} /api/v1${legacyPath(r.url.slice(ORG.length))}`);
    const plain = routes
      .filter(
        (r) => r.url.startsWith("/api/v1/") && !r.url.startsWith("/api/v1/orgs/") && r.method !== "HEAD",
      )
      .map((r) => `${r.method} ${r.url}`)
      .filter((r) => !legacy.includes(r));
    expect(plain.filter((r) => orgPath(r.split("/api/v1")[1]!).startsWith("/orgs/"))).toEqual([]);
  });

  it("옛 주소는 더 늘지 않는다 — 새 라우트는 config: { orgOnly: true } 로 조직 주소에만 연다", () => {
    const paths = new Set(orgRoutes.map((r) => `${r.method} /api/v1${legacyPath(r.url.slice(ORG.length))}`));
    expect(routes.filter((r) => paths.has(`${r.method} ${r.url}`))).toHaveLength(116);
  });

  it("core 가 쓰는 이름을 쓰지 않는다", () => {
    expect(orgRoutes.filter((r) => isReservedPath(r.url))).toEqual([]);
  });

  it("다른 조직 이름은 모두 404, 로그인하지 않았으면 401 이다", async () => {
    for (const { method, url } of orgRoutes) {
      const what = `${method} ${url}`;
      const other = await inject(method, fill(url, "other"), headers);
      expect([other.statusCode, other.json().code], what).toEqual([404, "not_found"]);
      expect(other.headers["content-type"], what).toContain(PROBLEM);
      for (const slug of ["other", DEFAULT_ORG_SLUG]) {
        const anonymous = await inject(method, fill(url, slug));
        expect([anonymous.statusCode, anonymous.json().code], `${what} (${slug})`).toEqual([
          401,
          "unauthenticated",
        ]);
      }
    }
  });

  it("두 주소의 성공 본문이 같고, 옛 주소만 새 주소를 알린다", async () => {
    let compared = 0;
    for (const { url } of orgRoutes.filter(
      (r) =>
        r.method === "GET" &&
        !r.url.slice(ORG.length).includes(":") &&
        routes.some((old) => old.url === `/api/v1${legacyPath(r.url.slice(ORG.length))}`),
    )) {
      const now = await inject("GET", fill(url, DEFAULT_ORG_SLUG), headers);
      const path = `/api/v1${legacyPath(url.slice(ORG.length))}`;
      const old = await inject("GET", path, headers);
      expect(old.statusCode, url).toBe(now.statusCode);
      expect(now.headers["deprecation"], url).toBeUndefined();
      expect(old.headers["deprecation"], url).toMatch(/^@\d+$/);
      expect(old.headers["link"], url).toBe(`<${fill(url, DEFAULT_ORG_SLUG)}>; rel="successor-version"`);
      if (now.statusCode !== 200 || url.endsWith("/ops/status")) continue; // 가동 시간이 다르다
      expect(old.body, url).toBe(now.body);
      compared++;
    }
    expect(compared).toBeGreaterThan(12);
  });

  it("쓰기는 어느 주소로 해도 같은 것을 고친다", async () => {
    const made = await inject("POST", "/api/v1/orgs/default/channels", headers, { name: "new-door" });
    expect(made.statusCode).toBe(201);
    const { id } = made.json().channel;
    expect((await inject("GET", `/api/v1/channels/${id}`, headers)).json().channel.name).toBe("new-door");
  });

  it("조직에 속하지 않는 주소는 폐기를 알리지 않는다", async () => {
    for (const url of ["/api/v1/auth/me", "/api/v1/members", "/api/v1/me/tokens"])
      expect((await inject("GET", url, headers)).headers["deprecation"], url).toBeUndefined();
  });
});

describe("조직 주소의 오류", () => {
  const post = (url: string, payload: unknown) =>
    app.fastify.inject({
      method: "POST",
      url,
      headers: { ...headers, "content-type": "application/json" },
      payload: payload as string,
    });

  it("검증 실패는 새 모양이고, 옛 주소는 옛 모양이다", async () => {
    const now = await post("/api/v1/orgs/default/channels", { name: "" });
    const old = await post("/api/v1/channels", { name: "" });
    expect(now.headers["content-type"]).toContain(PROBLEM);
    expect(now.json()).toMatchObject({
      status: 400,
      code: "validation_failed",
      title: "Validation failed",
      userMessage: old.json().message,
      params: old.json().details,
      requestId: now.headers["x-request-id"],
    });
    expect(Object.keys(old.json())).toEqual(["code", "message", "details"]);
  });

  it("깨진 본문과 없는 주소도 새 모양이다", async () => {
    const bad = await post("/api/v1/orgs/default/channels", "{bad");
    expect([bad.statusCode, bad.json().code]).toEqual([400, "validation_failed"]);
    const missing = await inject("GET", "/api/v1/orgs/default/nope", headers);
    expect([missing.statusCode, missing.json().code]).toEqual([404, "not_found"]);
    expect((await inject("GET", "/api/v1/orgs/default/nope")).statusCode).toBe(401);
  });
});
