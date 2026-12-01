import { BRIDGE_PROTOCOL, PLUGIN_NPM_META_URL } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { LATEST_FAILURE_TTL_MS, LATEST_TTL_MS } from "../src/modules/runners/latest";
import { createLatestPluginRelease } from "../src/modules/setup/plugin-latest";

// npm @dodok/openclaw-plugin 중 이 서버와 프로토콜이 맞는 가장 새 판(플러그인 npm 배포 D6) — 레지스트리는 가짜 fetch

const tarball = (v: string) => `https://registry.npmjs.org/@dodok/openclaw-plugin/-/openclaw-plugin-${v}.tgz`;
const version = (v: string, protocol: number) => ({
  version: v,
  dodok: { bridgeProtocol: protocol },
  openclaw: { install: { minHostVersion: "2026.9.4" }, compat: { pluginApi: ">=2026.9.4" } },
  dist: { tarball: tarball(v), integrity: "sha512-AAAA" },
});
const meta = (...vs: ReturnType<typeof version>[]) => ({
  name: "@dodok/openclaw-plugin",
  "dist-tags": { latest: vs.at(-1)!.version },
  versions: Object.fromEntries(vs.map((v) => [v.version, v])),
});

function fakeFetch(answers: Array<() => Response | Promise<Response>>) {
  const urls: string[] = [];
  const fetch = (async (url: string) => {
    urls.push(String(url));
    const next = answers.shift();
    if (!next) throw new Error("no more answers");
    return next();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, urls };
}
const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });

describe("createLatestPluginRelease", () => {
  it("메타를 1시간 쥐고, 같은 때의 두 질문은 한 번만 묻는다", async () => {
    let now = 0;
    const f = fakeFetch([
      ok(meta(version("0.1.0", BRIDGE_PROTOCOL))),
      ok(meta(version("0.2.0", BRIDGE_PROTOCOL))),
    ]);
    const latest = createLatestPluginRelease({ fetch: f.fetch, now: () => now });
    expect(latest.peek()).toEqual({ value: undefined, fresh: false });
    const [a, b] = await Promise.all([latest.get(), latest.get()]);
    expect(a?.version).toBe("0.1.0");
    expect(b).toBe(a);
    expect(f.urls).toEqual([PLUGIN_NPM_META_URL]);
    expect(latest.peek()).toEqual({ value: a, fresh: true });
    now = LATEST_TTL_MS - 1;
    expect((await latest.get())?.version).toBe("0.1.0");
    now = LATEST_TTL_MS + 1;
    expect((await latest.get())?.version).toBe("0.2.0");
    expect(f.urls).toHaveLength(2);
  });

  it("latest 가 새 프로토콜이면 건너뛰고 자기 프로토콜의 가장 새 판(Review Focus 1)", async () => {
    const f = fakeFetch([
      ok(
        meta(
          version("0.1.0", BRIDGE_PROTOCOL),
          version("0.2.0", BRIDGE_PROTOCOL),
          version("1.0.0", BRIDGE_PROTOCOL + 1),
        ),
      ),
    ]);
    const latest = createLatestPluginRelease({ fetch: f.fetch });
    expect(await latest.get()).toEqual({
      version: "0.2.0",
      integrity: "sha512-AAAA",
      tarball: tarball("0.2.0"),
      minHostVersion: "2026.9.4",
      pluginApi: ">=2026.9.4",
    });
  });

  it("맞는 판이 없으면 null — 1시간 쥔다(실패가 아니다)", async () => {
    let now = 0;
    const f = fakeFetch([
      ok(meta(version("1.0.0", BRIDGE_PROTOCOL + 1))),
      ok(meta(version("0.1.0", BRIDGE_PROTOCOL))),
    ]);
    const latest = createLatestPluginRelease({ fetch: f.fetch, now: () => now });
    expect(await latest.get()).toBeNull();
    now = LATEST_FAILURE_TTL_MS + 1;
    expect(await latest.get()).toBeNull();
    expect(f.urls).toHaveLength(1);
  });

  it("닿지 않음·HTTP 오류·틀린 메타면 null — 실패는 5분만 쥔다", async () => {
    let now = 0;
    const f = fakeFetch([
      () => {
        throw new TypeError("fetch failed");
      },
      () => new Response("nope", { status: 404 }),
      () => new Response("not json", { status: 200 }),
      ok(meta(version("0.1.0", BRIDGE_PROTOCOL))),
    ]);
    const latest = createLatestPluginRelease({ fetch: f.fetch, now: () => now });
    expect(await latest.get()).toBeNull();
    now = LATEST_FAILURE_TTL_MS - 1;
    expect(await latest.get()).toBeNull();
    expect(f.urls).toHaveLength(1);
    now = LATEST_FAILURE_TTL_MS + 1;
    expect(await latest.get()).toBeNull();
    now = 2 * LATEST_FAILURE_TTL_MS + 2;
    expect(await latest.get()).toBeNull();
    now = 3 * LATEST_FAILURE_TTL_MS + 3;
    expect((await latest.get())?.version).toBe("0.1.0");
    expect(f.urls).toHaveLength(4);
  });

  it("fixed 면 레지스트리에 묻지 않는다", async () => {
    const fixed = { version: "0.1.0", integrity: "sha512-AAAA", tarball: tarball("0.1.0") };
    const latest = createLatestPluginRelease({
      fixed,
      fetch: (() => {
        throw new Error("no");
      }) as never,
    });
    expect(await latest.get()).toBe(fixed);
    expect(latest.peek()).toEqual({ value: fixed, fresh: true });
    expect(await createLatestPluginRelease({ fixed: null }).get()).toBeNull();
  });
});
