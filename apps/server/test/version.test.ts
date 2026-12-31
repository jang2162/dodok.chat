import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultBuildIdFile, serverVersionLabel } from "../src/version";

describe("serverVersionLabel — 「<package.json version> (<빌드 해시 7자>)」", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dodok-version-"));
    file = join(dir, "build-id");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("DODOK_BUILD_ID 가 있으면 그 앞 7자 — 파일보다 앞선다", () => {
    writeFileSync(file, "0123456789ab\n");
    expect(serverVersionLabel({ env: { DODOK_BUILD_ID: "a1b2c3d4e5f6" }, buildIdFile: file })).toBe(
      "0.17.0 (a1b2c3d)",
    );
  });

  it("env 가 없으면 이미지의 build-id 파일(줄바꿈은 걷는다)", () => {
    writeFileSync(file, "0123456789ab\n");
    expect(serverVersionLabel({ env: {}, buildIdFile: file })).toBe("0.17.0 (0123456)");
  });

  it("둘 다 없으면 dev — Docker 밖 개발(pnpm dev·dev:fake)", () => {
    expect(serverVersionLabel({ env: {}, buildIdFile: file })).toBe("0.17.0 (dev)");
  });

  it("빈 파일·빈 env 도 dev", () => {
    writeFileSync(file, "  \n");
    expect(serverVersionLabel({ env: { DODOK_BUILD_ID: "" }, buildIdFile: file })).toBe("0.17.0 (dev)");
  });

  it("기본 자리는 cwd 가 아니라 모듈의 한 칸 위 — 번들 /app/dist/main.js 면 /app/build-id", () => {
    writeFileSync(file, "fedcba9876543210\n");
    const moduleUrl = pathToFileURL(join(dir, "dist", "main.js")).href;
    expect(process.cwd()).not.toBe(dir);
    expect(serverVersionLabel({ env: {}, moduleUrl })).toBe("0.17.0 (fedcba9)");
  });

  it("개발(tsx 로 src/version.ts)에서는 apps/server/build-id — 없으면 dev", () => {
    expect(defaultBuildIdFile()).toBe(resolve(import.meta.dirname, "..", "build-id"));
  });
});
