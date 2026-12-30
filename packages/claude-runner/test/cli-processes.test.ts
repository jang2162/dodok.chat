import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLI_PROCESSES_FILE,
  cleanupLeftoverClis,
  createCliProcessRegistry,
  readCliProcesses,
  realProcessOps,
  writeCliProcesses,
  type CliProcessEntry,
  type ProcessOps,
} from "../src/drivers/claude/cli-processes";

// 실제 프로세스·ps 로 잰다(가짜 OS 로는 pid 재사용·자손 트리를 잴 수 없다). Windows 는 이 정리를 하지 않는다
const POSIX = process.platform !== "win32";

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("기다린 조건이 오지 않았다");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** 이미 끝난 프로세스의 pid — 죽은 러너 흉내 */
async function deadPid(): Promise<number> {
  const p = spawn("true");
  await new Promise((r) => p.once("exit", r));
  return p.pid!;
}

describe.skipIf(!POSIX)("cli-processes", () => {
  let dir: string;
  const started: ChildProcess[] = [];
  const extraPids: number[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dodok-cli-proc-"));
  });
  afterEach(() => {
    for (const p of started) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    for (const pid of extraPids) realProcessOps.kill(pid, "SIGKILL");
    started.length = 0;
    extraPids.length = 0;
    rmSync(dir, { recursive: true, force: true });
  });

  /** 떨어져 도는 프로세스 하나 — 기록이 가리킬 「남은 CLI」 */
  function detached(command: string, args: string[]): ChildProcess {
    const p = spawn(command, args, { detached: true, stdio: "ignore" });
    started.push(p);
    return p;
  }

  async function entryFor(pid: number, runnerPid: number): Promise<CliProcessEntry> {
    await until(() => realProcessOps.info(pid) !== undefined);
    const info = realProcessOps.info(pid)!;
    return { pid, pgid: pid, runnerPid, ...info };
  }

  it("records a spawned cli and removes it on exit", async () => {
    const registry = createCliProcessRegistry({ stateDir: dir });
    const p = registry.spawn({
      command: "/bin/sh",
      args: ["-c", "echo 'Error: Session ID abc is already in use.' >&2; read line"],
      env: { PATH: "/usr/bin:/bin" },
      signal: new AbortController().signal,
    });
    await until(() => readCliProcesses(dir).length === 1);
    const [entry] = readCliProcesses(dir);
    expect(entry).toMatchObject({ runnerPid: process.pid });
    expect(entry!.pgid).toBe(entry!.pid);
    expect(entry!.startedAt).toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(entry!.command).toContain("/bin/sh");

    const exited = new Promise<[number | null, string | null]>((r) =>
      p.once("exit", (c: number | null, s: string | null) => r([c, s])),
    );
    p.stdin.end("\n");
    expect(await exited).toEqual([0, null]);
    // exit 알림은 stderr 가 닫힌 뒤 — 꼬리가 다 차 있다(SDK 기본 spawn 이 오류 문구에 붙이던 것)
    expect(p.stderrTail()).toContain("already in use");
    expect(readCliProcesses(dir)).toEqual([]);
  });

  it("does not leak the runner env into the cli", async () => {
    // 러너 env 허용 목록(ANTHROPIC_* 를 넘기지 않는다) — 자식은 SDK 가 넘긴 env 만 본다
    process.env.ANTHROPIC_PROBE = "leaked";
    try {
      const registry = createCliProcessRegistry({ stateDir: dir });
      const p = registry.spawn({
        command: "/bin/sh",
        args: ["-c", 'echo "[$ANTHROPIC_PROBE]" >&2'],
        env: { PATH: "/usr/bin:/bin" },
        signal: new AbortController().signal,
      });
      await new Promise((r) => p.once("exit", r));
      expect(p.stderrTail().trim()).toBe("[]");
    } finally {
      delete process.env.ANTHROPIC_PROBE;
    }
  });

  it("delivers exit only after stderr closes, even when the tail arrives after exit", async () => {
    const registry = createCliProcessRegistry({ stateDir: dir });
    // 셸은 곧 끝나고, stderr 를 물려받은 자식이 조금 뒤에 쓰고 닫는다
    const p = registry.spawn({
      command: "/bin/sh",
      args: ["-c", "(sleep 0.05; echo late-tail >&2) & exit 0"],
      env: { PATH: "/usr/bin:/bin" },
      signal: new AbortController().signal,
    });
    const tailAtExit = await new Promise<string>((r) => p.once("exit", () => r(p.stderrTail())));
    expect(tailAtExit).toContain("late-tail");
  });

  it("settle terminates running clis and waits for them to exit", async () => {
    const registry = createCliProcessRegistry({ stateDir: dir });
    const p = registry.spawn({
      command: "/bin/sh",
      args: ["-c", "trap 'exit 0' TERM; while :; do sleep 0.05; done"],
      env: { PATH: "/usr/bin:/bin" },
      signal: new AbortController().signal,
    });
    await until(() => readCliProcesses(dir).length === 1);
    const pid = readCliProcesses(dir)[0]!.pid;
    await registry.settle(5000);
    expect(realProcessOps.alive(pid)).toBe(false);
    expect(p.exitCode).toBe(0);
    expect(readCliProcesses(dir)).toEqual([]);
  });

  it("kills a leftover cli group from a dead runner on start", async () => {
    // 남은 CLI 흉내 — SIGTERM 을 무시하고, 자식(백그라운드 셸 흉내)은 setsid 로 자기 세션에 띄운다(실측한 CLI 의 꼴)
    const script = [
      "const { spawn } = require('node:child_process');",
      "const c = spawn('sleep', ['100000'], { detached: true, stdio: 'ignore' });",
      "console.log(c.pid);",
      "process.on('SIGTERM', () => {});",
      "setInterval(() => {}, 1e6);",
    ].join("\n");
    const cli = spawn(process.execPath, ["-e", script], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    started.push(cli);
    const shellPid = await new Promise<number>((r) =>
      cli.stdout!.once("data", (d) => r(Number(String(d).trim()))),
    );
    extraPids.push(shellPid);
    expect(realProcessOps.alive(shellPid)).toBe(true);

    writeCliProcesses(dir, [await entryFor(cli.pid!, await deadPid())]);
    const result = await cleanupLeftoverClis({ stateDir: dir, graceMs: 300 });

    expect(result).toEqual({ killed: 1, dropped: 0 });
    await until(() => !realProcessOps.alive(shellPid) && cli.signalCode !== null);
    expect(cli.signalCode).toBe("SIGKILL");
    expect(readCliProcesses(dir)).toEqual([]);
  });

  it("does not kill a reused pid whose start time differs", async () => {
    const other = detached("sleep", ["100000"]);
    const entry = await entryFor(other.pid!, await deadPid());
    writeCliProcesses(dir, [{ ...entry, startedAt: "Thu Jan 1 00:00:00 1970" }]);

    const result = await cleanupLeftoverClis({ stateDir: dir, graceMs: 300 });

    expect(result).toEqual({ killed: 0, dropped: 1 });
    expect(realProcessOps.alive(other.pid!)).toBe(true);
    expect(readCliProcesses(dir)).toEqual([]);
  });

  it("does not kill a pid whose command differs", async () => {
    const other = detached("sleep", ["100000"]);
    const entry = await entryFor(other.pid!, await deadPid());
    writeCliProcesses(dir, [{ ...entry, command: `${entry.command} --other` }]);

    const result = await cleanupLeftoverClis({ stateDir: dir, graceMs: 300 });

    expect(result).toEqual({ killed: 0, dropped: 1 });
    expect(realProcessOps.alive(other.pid!)).toBe(true);
    expect(readCliProcesses(dir)).toEqual([]);
  });

  it("leaves entries of a live runner alone", async () => {
    const runner = detached("sleep", ["100000"]);
    const cli = detached("sleep", ["100000"]);
    const entry = await entryFor(cli.pid!, runner.pid!);
    writeCliProcesses(dir, [entry]);

    const result = await cleanupLeftoverClis({ stateDir: dir, graceMs: 300 });

    expect(result).toEqual({ killed: 0, dropped: 0 });
    expect(realProcessOps.alive(cli.pid!)).toBe(true);
    expect(readCliProcesses(dir)).toEqual([entry]);
  });

  /** 가짜 OS — 보낸 신호를 적는다. info 는 시험이 바꿔 끼운다 */
  function fakeOps(rows: { pid: number; ppid: number; pgid: number }[], info: ProcessOps["info"]) {
    const kills: [number, string][] = [];
    const ops: ProcessOps = {
      info: (pid) => info(pid),
      table: () => rows,
      alive: (pid) => rows.some((r) => r.pid === pid),
      kill: (pid, signal) => kills.push([pid, signal]),
      bootedAt: () => Date.parse("Tue Nov 24 09:00:00 2026"),
    };
    return { ops, kills };
  }
  const fakeEntry = (pid: number): CliProcessEntry => ({
    pid,
    pgid: pid,
    runnerPid: 999_999,
    startedAt: "Tue Nov 24 10:00:00 2026",
    command: "claude",
  });

  it("CLI 가 띄운 셸의 그룹 — 적어 둔 구성원이 아직 있을 때만 끄고, 근거가 없으면 남기고 알린다", async () => {
    // 셸이 끝난 뒤 남긴 것 700 과 뒤에 갈라진 것, 도는 셸 710, 번호를 다시 받은 남의 그룹 720(우두머리 있음)과 730(없음), 남의 pid 로 바뀐
    // 740, 아무것도 적지 못한 750, 이미 없는 760, 내 그룹 500
    const rows = [
      { pid: 500, ppid: 1, pgid: 500 },
      { pid: 701, ppid: 1, pgid: 700 },
      { pid: 702, ppid: 701, pgid: 700 },
      { pid: 710, ppid: 1, pgid: 710 },
      { pid: 720, ppid: 1, pgid: 720 },
      { pid: 721, ppid: 720, pgid: 720 },
      { pid: 731, ppid: 1, pgid: 730 },
      { pid: 741, ppid: 1, pgid: 740 },
      { pid: 751, ppid: 1, pgid: 750 },
    ];
    const others = [720, 721, 731, 741];
    const { ops, kills } = fakeOps(rows, (pid) => ({
      startedAt: others.includes(pid) ? "나중" : "그때",
      command: "sh",
    }));
    const was = (pgid: number, ...pids: number[]) => ({
      pgid,
      members: pids.map((pid) => ({ pid, startedAt: "그때" })),
    });
    const groups = [
      was(700, 700, 701),
      was(710, 710),
      was(720, 720),
      was(730, 730, 732),
      was(740, 740, 741),
      was(750),
      was(760, 760),
      was(500, 500),
    ];
    const left: number[][] = [];
    const clean = () =>
      cleanupLeftoverClis({ stateDir: dir, ops, selfPid: 500, graceMs: 50, onLeft: (g) => left.push(g) });
    writeCliProcesses(dir, [{ ...fakeEntry(600), groups }]);
    expect(await clean()).toEqual({ killed: 0, dropped: 1 });
    expect([...new Set(kills.map(([pid]) => pid))].sort()).toEqual([-700, -710]);
    expect(left).toEqual([[720, 730, 740, 750]]);
    expect(readCliProcesses(dir)).toEqual([]);

    // 기록한 뒤 다시 켠 컴퓨터 — 번호와 시각이 같아 보여도 버린다
    kills.length = 0;
    for (const startedAt of ["Tue Nov 24 08:00:00 2026", "읽지 못하는 때"]) {
      writeCliProcesses(dir, [{ ...fakeEntry(600), startedAt, groups }]);
      await clean();
    }
    expect(kills).toEqual([]);
  });

  it("실행이 끝날 때 — 적기 전에 셸이 끝났어도 그때 있던 것만 근거가 된다", async () => {
    const rows = [
      { pid: 801, ppid: 1, pgid: 800 },
      { pid: 810, ppid: 1, pgid: 810 },
    ];
    let born = "그때";
    const { ops, kills } = fakeOps(rows, () => ({ startedAt: born, command: "sh" }));
    const left: number[][] = [];
    const registry = createCliProcessRegistry({ stateDir: dir, ops, onLeft: (g) => left.push(g) });
    const child = registry.spawn({
      command: "/usr/bin/true",
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));
    child.trackShell(800); // 셸은 끝났고 남긴 801 이 있다
    child.trackShell(810);
    child.trackShell(820); // 아무것도 없다
    await child.killShells();
    expect([...new Set(kills.map(([pid]) => pid))].sort()).toEqual([-800, -810]);
    expect(left).toEqual([]);
    kills.length = 0;
    born = "나중";
    await child.killShells();
    expect(kills).toEqual([]);
    expect(left).toEqual([[800, 810]]);
  });

  it("never signals pid 1, itself or its own process group", async () => {
    const selfPid = 500;
    const selfPgid = 400;
    const rows = [
      { pid: 1, ppid: 0, pgid: 1 },
      { pid: selfPgid, ppid: 1, pgid: selfPgid },
      { pid: selfPid, ppid: selfPgid, pgid: selfPgid },
    ];
    const { ops, kills } = fakeOps(rows, () => ({
      startedAt: "Tue Nov 24 10:00:00 2026",
      command: "claude",
    }));
    writeCliProcesses(dir, [fakeEntry(1), fakeEntry(selfPid), fakeEntry(selfPgid)]);

    const result = await cleanupLeftoverClis({ stateDir: dir, ops, selfPid, graceMs: 50 });

    expect(kills).toEqual([]);
    expect(result).toEqual({ killed: 0, dropped: 3 });
    expect(readCliProcesses(dir)).toEqual([]);
  });

  it("does not SIGKILL a descendant pid reused during the grace period", async () => {
    // CLI 100 은 SIGTERM 을 무시하고, 자손 101 은 유예 사이에 끝나 그 pid 를 다른 프로세스가 받았다
    const rows = [
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 101, ppid: 100, pgid: 101 },
    ];
    let termed = false;
    const { ops, kills } = fakeOps(rows, (pid) => ({
      startedAt: pid === 101 && termed ? "Tue Nov 24 11:00:00 2026" : "Tue Nov 24 10:00:00 2026",
      command: "claude",
    }));
    const kill = ops.kill;
    ops.kill = (pid, signal) => {
      if (signal === "SIGTERM") termed = true;
      kill(pid, signal);
    };
    writeCliProcesses(dir, [fakeEntry(100)]);

    const result = await cleanupLeftoverClis({ stateDir: dir, ops, selfPid: 500, graceMs: 50 });

    expect(result).toEqual({ killed: 1, dropped: 0 });
    expect(kills).toEqual([
      [100, "SIGTERM"],
      [-100, "SIGKILL"],
    ]);
  });

  it("writes the state file atomically with mode 0600", () => {
    const file = join(dir, "state", CLI_PROCESSES_FILE);
    const entry: CliProcessEntry = {
      pid: 4242,
      pgid: 4242,
      runnerPid: 4141,
      startedAt: "Tue Nov 24 10:00:00 2026",
      command: "claude",
    };
    writeCliProcesses(join(dir, "state"), [entry]);
    const before = statSync(file);
    writeCliProcesses(join(dir, "state"), []);
    const after = statSync(file);

    expect(after.mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700);
    // 새 파일을 rename 으로 바꿔 끼웠다 — 그 자리에 덮어쓰지 않았다. 임시 파일이 남지 않는다
    expect(after.ino).not.toBe(before.ino);
    expect(readdirSync(join(dir, "state"))).toEqual([CLI_PROCESSES_FILE]);
    expect(readCliProcesses(join(dir, "state"))).toEqual([]);
  });

  it("drops malformed entries and survives a broken file", () => {
    writeFileSync(join(dir, CLI_PROCESSES_FILE), "{not json");
    expect(readCliProcesses(dir)).toEqual([]);
    writeFileSync(join(dir, CLI_PROCESSES_FILE), JSON.stringify([{ pid: "x" }, null]));
    expect(readCliProcesses(dir)).toEqual([]);
  });
});
