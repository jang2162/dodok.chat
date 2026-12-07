import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serverVersionLabel } from "../src/version";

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
      "0.1.0 (a1b2c3d)",
    );
  });

  it("env 가 없으면 이미지의 build-id 파일(줄바꿈은 걷는다)", () => {
    writeFileSync(file, "0123456789ab\n");
    expect(serverVersionLabel({ env: {}, buildIdFile: file })).toBe("0.1.0 (0123456)");
  });

  it("둘 다 없으면 dev — Docker 밖 개발(pnpm dev·dev:fake)", () => {
    expect(serverVersionLabel({ env: {}, buildIdFile: file })).toBe("0.1.0 (dev)");
  });

  it("빈 파일·빈 env 도 dev", () => {
    writeFileSync(file, "  \n");
    expect(serverVersionLabel({ env: { DODOK_BUILD_ID: "" }, buildIdFile: file })).toBe("0.1.0 (dev)");
  });
});
