import { RUNNER_NO_DRIVER_REASON, type RunnerProgramStatus } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { PROGRAM_META, programRows } from "./programMeta";

function status(over: Partial<RunnerProgramStatus> = {}): RunnerProgramStatus {
  return {
    program: "claude",
    available: true,
    version: "2.1.0",
    auth: "ok",
    capabilities: [],
    ceiling: { maxPermissionMode: "acceptEdits", allowedToolsCeiling: null },
    ...over,
  };
}

describe("PROGRAM_META", () => {
  it("이름은 shared 이름표, 배지는 글자 둘", () => {
    expect(PROGRAM_META.claude).toEqual({ name: "Claude Code", short: "CC", tone: "clay", driver: true });
    expect(PROGRAM_META.codex).toEqual({ name: "Codex", short: "CX", tone: "blue", driver: false });
    expect(PROGRAM_META.opencode).toEqual({ name: "OpenCode", short: "OC", tone: "violet", driver: false });
  });
});

describe("programRows", () => {
  it("끊긴 러너는 programs 가 있어도 disconnected", () => {
    expect(programRows([status()], false)).toEqual({ kind: "disconnected" });
    expect(programRows([], false)).toEqual({ kind: "disconnected" });
  });

  it("enum 순서로 줄 셋 — 드라이버를 아직 만들지 않은 프로그램은 planned", () => {
    const claude = status();
    expect(programRows([claude], true)).toEqual({
      kind: "rows",
      rows: [
        { program: "claude", state: "available", status: claude },
        { program: "codex", state: "planned" },
        { program: "opencode", state: "planned" },
      ],
    });
  });

  it("enum 순서는 hello 의 순서와 상관없다", () => {
    const res = programRows([status({ program: "codex", available: false }), status()], true);
    expect(res.kind === "rows" && res.rows.map((r) => r.program)).toEqual(["claude", "codex", "opencode"]);
  });

  it("상태 가르기 — 설치 안 됨·로그인 필요·로그인 확인 안 됨", () => {
    const rowOf = (s: RunnerProgramStatus) => {
      const res = programRows([s], true);
      return res.kind === "rows" ? res.rows[0]?.state : undefined;
    };
    expect(rowOf(status({ available: false, reason: "설치되지 않음" }))).toBe("not-installed");
    expect(rowOf(status({ auth: "missing" }))).toBe("login");
    expect(rowOf(status({ auth: "unknown" }))).toBe("unknown-auth");
    // 못 쓰는 것이 먼저 — 설치가 안 됐으면 로그인은 따지지 않는다
    expect(rowOf(status({ available: false, auth: "missing" }))).toBe("not-installed");
  });

  it("드라이버가 있는 프로그램 — 이 러너 판에 없으면 outdated, 러너가 알리지 않으면(설정에서 끔) off", () => {
    const old = status({ available: false, auth: "unknown", reason: RUNNER_NO_DRIVER_REASON });
    expect(programRows([old], true)).toMatchObject({
      rows: [{ program: "claude", state: "outdated" }, {}, {}],
    });
    expect(programRows([], true)).toMatchObject({ rows: [{ program: "claude", state: "off" }, {}, {}] });
  });

  it("아직 만들지 않은 프로그램은 드라이버가 없다는 사유로 알려도 planned — 그 줄의 status 는 남긴다", () => {
    const opencode = status({
      program: "opencode",
      available: false,
      auth: "unknown",
      reason: RUNNER_NO_DRIVER_REASON,
    });
    const res = programRows([status(), opencode], true);
    expect(res.kind === "rows" && res.rows[2]).toEqual({
      program: "opencode",
      state: "planned",
      status: opencode,
    });
    // 다른 사유로 못 쓰는 것은 그대로 설치 안 됨
    const codex = status({ program: "codex", available: false, reason: "설치되지 않음" });
    expect(programRows([codex], true)).toMatchObject({ rows: [{}, { state: "not-installed" }, {}] });
  });

  it("같은 프로그램이 두 번 오면 앞의 것", () => {
    const first = status({ version: "1" });
    const res = programRows([first, status({ version: "2", auth: "missing" })], true);
    expect(res.kind === "rows" && res.rows[0]).toEqual({
      program: "claude",
      state: "available",
      status: first,
    });
  });
});
