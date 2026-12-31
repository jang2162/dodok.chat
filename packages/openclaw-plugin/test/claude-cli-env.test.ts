import { afterEach, describe, expect, it, vi } from "vitest";
import { setClaudeCliEnv } from "../src/claude-cli-env";
import entry from "../src/index";

const WANT = {
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "8192",
};
const load = () =>
  entry.register({
    registrationMode: "full",
    runtime: {},
    registerChannel: () => undefined,
    registerTool: () => undefined,
  } as never);

afterEach(() => vi.unstubAllEnvs());

describe.each(Object.entries(WANT))("claude-cli 의 환경 %s", (NAME, value) => {
  it("플러그인을 읽을 때마다 켜져 있게 한다", () => {
    vi.stubEnv(NAME, undefined);
    load();
    expect(process.env[NAME]).toBe(value);
    load();
    expect(process.env[NAME]).toBe(value);
    // Gateway 가 환경을 되돌린 뒤 다시 읽어도
    delete process.env[NAME];
    load();
    expect(process.env[NAME]).toBe(value);
  });

  it("사람이 정한 값은 빈 값이어도 그대로 둔다", () => {
    for (const own of ["0", "", "true"]) {
      vi.stubEnv(NAME, own);
      load();
      expect(process.env[NAME]).toBe(own);
    }
  });

  it("다른 변수는 건드리지 않는다", () => {
    const env: NodeJS.ProcessEnv = { A: "b" };
    setClaudeCliEnv(env);
    expect(env).toEqual({ A: "b", ...WANT });
  });
});
