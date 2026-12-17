import { describe, expect, it } from "vitest";
import type { RunnerCheck } from "@/desktop/commands";
import { canConnect, checkLines, newRunnerConfigPath, tokenRevoked } from "./checkLines";

// 점검 줄(데스크톱 스펙 6.4.1) — 줄마다 통과 여부·한 줄 글·모자라면 터미널 명령

const base: RunnerCheck = {
  pathSource: "login_interactive",
  node: { status: "ok", path: "/opt/homebrew/bin/node", version: "v24.21.0" },
  npm: { status: "ok", prefix: "/opt/homebrew" },
  claude: { status: "installed", path: "/Users/me/.local/bin/claude", version: "2.1.300", loggedIn: true },
  config: { path: "/Users/me/.dodok-runner/config.json", state: "absent", service: "not_registered" },
};
const lineOf = (check: RunnerCheck, key: string) => checkLines(check).find((l) => l.key === key);

describe("checkLines", () => {
  it("모두 갖춰지면 네 줄이 모두 통과이고 연결할 수 있다", () => {
    const lines = checkLines(base);
    expect(lines.map((l) => [l.key, l.ok])).toEqual([
      ["node", true],
      ["npm", true],
      ["claude", true],
      ["config", true],
    ]);
    expect(lineOf(base, "node")?.text).toBe("Node v24.21.0 — /opt/homebrew/bin/node");
    expect(canConnect(base)).toBe(true);
  });

  it("checkLines marks too-old node with the found path and version", () => {
    const check = {
      ...base,
      node: { status: "too_old" as const, path: "/usr/local/bin/node", version: "v20.11.1" },
    };
    const node = lineOf(check, "node");
    expect(node?.ok).toBe(false);
    expect(node?.text).toContain("Node 22 이상이 필요합니다");
    expect(node?.text).toContain("v20.11.1");
    expect(node?.text).toContain("/usr/local/bin/node");
    expect(canConnect(check)).toBe(false);
  });

  it("Node 가 없으면 찾지 못했다고", () => {
    const node = lineOf({ ...base, node: { status: "missing" } }, "node");
    expect(node).toMatchObject({ ok: false });
    expect(node?.text).toContain("Node 22 이상이 필요합니다");
  });

  it("checkLines gives the npm command when needs_admin", () => {
    const check = { ...base, npm: { status: "needs_admin" as const, prefix: "/usr/local" } };
    const npm = lineOf(check, "npm");
    expect(npm).toMatchObject({ ok: false, command: "npm i -g @dodok/runner" });
    expect(npm?.text).toContain("관리자 권한이 필요한 자리입니다");
    expect(canConnect(check)).toBe(false);
  });

  it("러너가 이미 깔려 있으면 그 판을 보인다", () => {
    const npm = lineOf(
      { ...base, npm: { status: "ok", prefix: "/opt/homebrew", runnerVersion: "0.18.0" } },
      "npm",
    );
    expect(npm).toMatchObject({ ok: true });
    expect(npm?.text).toContain("0.18.0");
  });

  it("claude — 로그인이 안 됐으면 터미널 명령(claude)을, 설치본이 없으면 러너에 든 CLI 로 돈다고. 연결은 막지 않는다", () => {
    const loggedOut = { ...base, claude: { ...base.claude, loggedIn: false } };
    expect(lineOf(loggedOut, "claude")).toMatchObject({ ok: false, command: "claude" });
    expect(canConnect(loggedOut)).toBe(true);
    const bundled = { ...base, claude: { status: "bundled_only" as const, loggedIn: true } };
    expect(lineOf(bundled, "claude")?.text).toContain("러너에 든 CLI");
  });

  it("설정 — 다른 서버·읽을 수 없음은 통과가 아니고 연결 단추를 내지 않는다, 이 서버면 통과지만 새로 연결하지 않는다", () => {
    const other = {
      ...base,
      config: { ...base.config, state: "other_server" as const, serverUrl: "https://other.example.com" },
    };
    expect(lineOf(other, "config")).toMatchObject({ ok: false });
    expect(lineOf(other, "config")?.text).toContain("https://other.example.com");
    expect(canConnect(other)).toBe(false);
    const bad = {
      ...base,
      config: { ...base.config, state: "unreadable" as const, reason: "JSON 이 아닙니다" },
    };
    expect(lineOf(bad, "config")?.text).toContain("JSON 이 아닙니다");
    expect(canConnect(bad)).toBe(false);
    const same = {
      ...base,
      config: { ...base.config, state: "same_server" as const, service: "running" as const },
    };
    expect(lineOf(same, "config")?.ok).toBe(true);
    expect(canConnect(same)).toBe(false);
  });

  it("이 서버의 설정인데 서버가 토큰을 모르면(revoked) 통과가 아니다 — 답이 없었을 뿐(unknown)이면 그대로 통과", () => {
    const same = { state: "same_server" as const, service: "running" as const };
    const revoked = { ...base, config: { ...base.config, ...same, tokenStatus: "revoked" as const } };
    expect(lineOf(revoked, "config")).toMatchObject({
      ok: false,
      text: "이 컴퓨터의 러너 토큰이 폐기됐거나 이 서버에서 찾을 수 없어요 — /Users/me/.dodok-runner/config.json",
    });
    expect(tokenRevoked(revoked)).toBe(true);
    expect(canConnect(revoked)).toBe(false);
    const unknown = {
      ...base,
      config: { ...base.config, ...same, tokenStatus: "unknown" as const, tokenLabel: "내 맥" },
    };
    expect(lineOf(unknown, "config")).toMatchObject({ ok: true, text: "이 서버의 러너 — 내 맥" });
    expect(tokenRevoked(unknown)).toBe(false);
    // 다른 서버의 설정은 토큰을 묻지 않는다
    expect(
      tokenRevoked({ ...base, config: { ...base.config, state: "other_server", tokenStatus: "revoked" } }),
    ).toBe(false);
  });
});

describe("newRunnerConfigPath", () => {
  it("호스트 이름을 소문자·영숫자만 남겨 ~/.dodok-runner-<이름>/config.json", () => {
    expect(newRunnerConfigPath("My-Mac.Book_2")).toBe("~/.dodok-runner-mymacbook2/config.json");
    expect(newRunnerConfigPath("-._")).toBe("~/.dodok-runner-this-computer/config.json");
  });
});
