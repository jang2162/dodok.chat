import { readFileSync } from "node:fs";
import { BRIDGE_PROTOCOL } from "@dodok/shared";
import { describe, expect, it } from "vitest";
// @ts-expect-error — .mjs 스크립트(타입 없음)
import { checkPack } from "../scripts/check-pack.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const ok = {
  pkg: { ...pkg, version: "0.1.0" },
  bundle: 'const PLUGIN_VERSION = "0.1.0";',
  exists: () => true,
  bridgeProtocol: BRIDGE_PROTOCOL,
};

describe("check-pack — publish 전 꾸러미 확인", () => {
  it("package.json 의 dodok.bridgeProtocol 은 shared BRIDGE_PROTOCOL 과 같다", () => {
    expect(pkg.dodok.bridgeProtocol).toBe(BRIDGE_PROTOCOL);
    expect(pkg.private).toBeUndefined();
    expect(pkg.openclaw.install.minHostVersion).toBeTruthy();
  });
  it("맞는 꾸러미는 지난다", () => {
    expect(() => checkPack(ok)).not.toThrow();
  });
  it("번들 판이 package.json 판과 다르면 거른다", () => {
    expect(() => checkPack({ ...ok, bundle: 'const PLUGIN_VERSION = "0.0.9";' })).toThrow(/판본 0\.1\.0/);
  });
  it("판은 PLUGIN_VERSION 자리로 대조한다 — 빌드 꼴은 지나고, 다른 곳의 같은 판 문자열로는 지나지 않는다", () => {
    expect(() =>
      checkPack({ ...ok, bundle: 'var PLUGIN_VERSION = true ? "0.1.0" : "0.0.0";' }),
    ).not.toThrow();
    expect(() =>
      checkPack({
        ...ok,
        bundle: 'var LIB_VERSION = "0.1.0";\nvar PLUGIN_VERSION = true ? "0.0.9" : "0.0.0";',
      }),
    ).toThrow(/판본 0\.1\.0/);
    expect(() => checkPack({ ...ok, bundle: 'var LIB_VERSION = "0.1.0";' })).toThrow(/판본 0\.1\.0/);
  });
  it("minHostVersion 이 >=x.y.z 꼴이 아니면 거른다 — OpenClaw 가 npm 설치를 거부한다", () => {
    expect(pkg.openclaw.install.minHostVersion).toMatch(/^>=\d+\.\d+\.\d+$/);
    const withMin = (minHostVersion: string) => ({
      ...ok,
      pkg: { ...ok.pkg, openclaw: { ...ok.pkg.openclaw, install: { minHostVersion } } },
    });
    expect(() => checkPack(withMin("2026.9.4"))).toThrow(/minHostVersion/);
    expect(() => checkPack(withMin(">=2026.9.4"))).not.toThrow();
  });
  it("브리지 프로토콜이 다르면 거른다", () => {
    expect(() => checkPack({ ...ok, bridgeProtocol: BRIDGE_PROTOCOL + 1 })).toThrow(/bridgeProtocol/);
    expect(() => checkPack({ ...ok, pkg: { ...ok.pkg, dodok: undefined } })).toThrow(/bridgeProtocol/);
  });
  it("dependencies 에 workspace: 가 있으면 거른다", () => {
    expect(() =>
      checkPack({ ...ok, pkg: { ...ok.pkg, dependencies: { "@dodok/shared": "workspace:*" } } }),
    ).toThrow(/workspace/);
  });
  it("openclaw 를 꾸러미 의존(dependencies·peerDependencies)으로 넣으면 거른다", () => {
    expect(() => checkPack({ ...ok, pkg: { ...ok.pkg, dependencies: { openclaw: "2026.11.10" } } })).toThrow(
      /openclaw/,
    );
    expect(() =>
      checkPack({ ...ok, pkg: { ...ok.pkg, peerDependencies: { openclaw: "2026.11.10" } } }),
    ).toThrow(/openclaw/);
  });
  it("files 의 파일이 없으면 거른다", () => {
    expect(() => checkPack({ ...ok, exists: (f: string) => f !== "LICENSE" })).toThrow(/LICENSE/);
  });
});
