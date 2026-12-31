import { afterEach, describe, expect, it, vi } from "vitest";
import { keepChannelText } from "../src/claude-cli-env";
import entry from "../src/index";

const NAME = "CLAUDE_CODE_DISABLE_FILE_MENTIONS";
const load = () =>
  entry.register({
    registrationMode: "full",
    runtime: {},
    registerChannel: () => undefined,
    registerTool: () => undefined,
  } as never);

afterEach(() => vi.unstubAllEnvs());

describe("claude-cli 의 환경", () => {
  it("플러그인을 읽을 때마다 켜져 있게 한다", () => {
    vi.stubEnv(NAME, undefined);
    load();
    expect(process.env[NAME]).toBe("1");
    load();
    expect(process.env[NAME]).toBe("1");
    // Gateway 가 환경을 되돌린 뒤 다시 읽어도
    delete process.env[NAME];
    load();
    expect(process.env[NAME]).toBe("1");
  });

  it("사람이 정한 값은 빈 값이어도 그대로 둔다", () => {
    for (const value of ["0", "", "true"]) {
      vi.stubEnv(NAME, value);
      load();
      expect(process.env[NAME]).toBe(value);
    }
  });

  it("다른 변수는 건드리지 않는다", () => {
    const env: NodeJS.ProcessEnv = { A: "b" };
    keepChannelText(env);
    expect(env).toEqual({ A: "b", [NAME]: "1" });
  });
});
