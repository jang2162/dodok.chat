import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readGatewayInstall } from "../src/gateway-install";

let root: string;
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), "dodok-install-"))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** OpenClaw 꾸러미 하나 — 진입 파일의 경로를 준다 */
function openclaw(at: string, marker?: string, name = "openclaw"): string {
  const dir = join(root, at);
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
  writeFileSync(join(dir, "dist", "index.js"), "");
  if (marker !== undefined) writeFileSync(join(dir, "openclaw-install-owner.json"), marker);
  return join(dir, "dist", "index.js");
}
const owner = (value: string) => JSON.stringify({ schemaVersion: 1, owner: value });
const hosted = { OPENCLAW_GATEWAY_HOST_LIFELINE: "stdin" };

describe("readGatewayInstall — 누가 깔았나", () => {
  it("표시가 있으면 그 이름, 없으면 null(사람이 깐 것)", () => {
    expect(readGatewayInstall(openclaw("app", owner("macos-app")), {})).toEqual({ owner: "macos-app" });
    expect(readGatewayInstall(openclaw("box", owner("container-image")), {})).toEqual({
      owner: "container-image",
    });
    expect(readGatewayInstall(openclaw("npm"), {})).toEqual({ owner: null });
  });

  it("앱이 직접 돌리면 appHosted", () => {
    expect(readGatewayInstall(openclaw("app", owner("macos-app")), hosted)).toEqual({
      owner: "macos-app",
      appHosted: true,
    });
  });

  it("launcher 는 옆의 꾸러미를 본다", () => {
    openclaw("git-install/openclaw", owner("macos-app"));
    const launcher = join(root, "git-install", "openclaw-launcher.mjs");
    writeFileSync(launcher, "");
    expect(readGatewayInstall(launcher, {})).toEqual({ owner: "macos-app" });
  });

  it("꾸러미를 못 찾았거나 표시가 깨졌거나 모르는 이름이면 모른다 — null 과 섞지 않는다", () => {
    expect(readGatewayInstall(undefined, {})).toBeUndefined();
    expect(readGatewayInstall(join(root, "없음.js"), {})).toBeUndefined();
    expect(readGatewayInstall(openclaw("other", undefined, "other"), {})).toBeUndefined();
    expect(readGatewayInstall(openclaw("broken", "{"), {})).toBeUndefined();
    expect(readGatewayInstall(openclaw("future", owner("someone-new")), {})).toBeUndefined();
  });
});
