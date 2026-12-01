import { describe, expect, it } from "vitest";
import {
  NPM_REGISTRY_ORIGIN,
  NpmIntegrity,
  PLUGIN_NPM_META_URL,
  PLUGIN_NPM_NAME,
  satisfiesMinimum,
  selectPluginRelease,
} from "../src";

const tarball = (v: string) => `${NPM_REGISTRY_ORIGIN}/@dodok/openclaw-plugin/-/openclaw-plugin-${v}.tgz`;
const release = (version: string, protocol: unknown, extra: Record<string, unknown> = {}) => ({
  name: PLUGIN_NPM_NAME,
  version,
  dodok: { bridgeProtocol: protocol },
  openclaw: { install: { minHostVersion: "2026.9.4" }, compat: { pluginApi: ">=2026.9.4" } },
  dist: { tarball: tarball(version), integrity: `sha512-${version.replace(/\W/g, "")}AAAA` },
  ...extra,
});
const meta = (...rs: ReturnType<typeof release>[]) => ({
  name: PLUGIN_NPM_NAME,
  "dist-tags": { latest: rs.at(-1)?.version },
  versions: Object.fromEntries(rs.map((r) => [r.version, r])),
});

describe("상수", () => {
  it("메타 주소는 registry.npmjs.org 아래 스코프 이름", () => {
    expect(PLUGIN_NPM_META_URL).toBe("https://registry.npmjs.org/@dodok%2fopenclaw-plugin");
    expect(NpmIntegrity.safeParse("sha512-AAAA==").success).toBe(true);
    expect(NpmIntegrity.safeParse("sha1-AAAA").success).toBe(false);
  });
});

describe("selectPluginRelease — 서버 프로토콜과 맞는 가장 새 안정 판", () => {
  it("프로토콜이 섞이면 자기 프로토콜의 가장 새 판(latest 가 새 프로토콜이어도)", () => {
    const m = meta(release("0.1.0", 1), release("0.2.0", 1), release("0.10.0", 1), release("1.0.0", 2));
    expect(selectPluginRelease(m, 1)).toEqual({
      version: "0.10.0",
      integrity: "sha512-0100AAAA",
      tarball: tarball("0.10.0"),
      minHostVersion: "2026.9.4",
      pluginApi: ">=2026.9.4",
    });
    expect(selectPluginRelease(m, 2)?.version).toBe("1.0.0");
  });
  it("프리릴리스는 건너뛴다", () => {
    expect(selectPluginRelease(meta(release("0.2.0", 1), release("0.3.0-beta.1", 1)), 1)?.version).toBe(
      "0.2.0",
    );
  });
  it("tarball 이 registry.npmjs.org 밖이면 건너뛴다", () => {
    const evil = release("0.3.0", 1, {
      dist: { tarball: "https://evil.example/x.tgz", integrity: "sha512-AAAA" },
    });
    const lookalike = release("0.4.0", 1, {
      dist: { tarball: "https://registry.npmjs.org.evil.example/x.tgz", integrity: "sha512-AAAA" },
    });
    expect(selectPluginRelease(meta(release("0.2.0", 1), evil, lookalike), 1)?.version).toBe("0.2.0");
  });
  it("무결성이 sha512 가 아니면 건너뛴다", () => {
    const bad = release("0.3.0", 1, { dist: { tarball: tarball("0.3.0"), integrity: "sha1-AAAA" } });
    expect(selectPluginRelease(meta(release("0.2.0", 1), bad), 1)?.version).toBe("0.2.0");
  });
  it("맞는 판이 없으면 null", () => {
    expect(selectPluginRelease(meta(release("1.0.0", 2)), 1)).toBeNull();
    expect(selectPluginRelease(meta(release("0.0.9", undefined)), 1)).toBeNull();
  });
  it("메타가 틀리면 null", () => {
    expect(selectPluginRelease({}, 1)).toBeNull();
    expect(selectPluginRelease("x", 1)).toBeNull();
    expect(selectPluginRelease(null, 1)).toBeNull();
    expect(selectPluginRelease({ versions: { "0.1.0": "x" } }, 1)).toBeNull();
  });
  it("openclaw 값이 없으면 그 칸만 비운다", () => {
    const r = release("0.1.0", 1, { openclaw: undefined });
    expect(selectPluginRelease(meta(r), 1)).toEqual({
      version: "0.1.0",
      integrity: "sha512-010AAAA",
      tarball: tarball("0.1.0"),
    });
  });
});

describe("satisfiesMinimum — OpenClaw 판 하한", () => {
  it(">= 범위와 맨 판을 받는다", () => {
    expect(satisfiesMinimum("2026.11.10", ">=2026.9.4")).toBe(true);
    expect(satisfiesMinimum("2026.9.4", "2026.9.4")).toBe(true);
    expect(satisfiesMinimum("2026.9.3", "2026.9.4")).toBe(false);
    expect(satisfiesMinimum("2026.10.1", ">= 2026.9.4")).toBe(true);
    expect(satisfiesMinimum("2025.12.31", ">=2026.1.1")).toBe(false);
  });
  it("모르는 꼴은 false", () => {
    expect(satisfiesMinimum("dev", ">=2026.9.4")).toBe(false);
    expect(satisfiesMinimum("2026.11.10", "^2026.9.4")).toBe(false);
  });
});
