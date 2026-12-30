import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { readLastUpdate, updatePaths } from "../src/self-update";
import { renderGuardScript, renderUpdateScript, type UpdateLimits } from "../src/update-script";

// 어떤 일이 있어도 Gateway 는 다시 켜진다 — 가짜 openclaw 와 launchctl 위에서 진짜 bash 로 돌리고, 명령의 순서가 아니라 끝에 Gateway 가
// 떠 있는지를 본다. 진짜 launchd 는 .github/workflows/plugin-update-check.yml 이 본다

// 대부분은 상한을 기다리는 시간이라 함께 돌린다
vi.setConfig({ testTimeout: 60_000, maxConcurrency: 6 });

const LIMITS: UpdateLimits = { check: 2, stop: 2, install: 2, native: 2, ready: 2, start: 2, margin: 1 };
type Step = "version" | "stop" | "install" | "start" | "bootstrap";
type Mode = "hang" | "fail" | "slow";

const dirs: string[] = [];
const pids: number[] = [];
afterAll(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // 이미 끝났다
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(broken: Partial<Record<Step, Mode>> = {}, opts: { badTgz?: boolean; port?: number } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dodok-update-recovery-")));
  dirs.push(base);
  const state = join(base, "state");
  const paths = updatePaths(state);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.lock, "1\n");
  const tmpDir = mkdtempSync(join(paths.dir, "download-"));
  const tgz = join(tmpDir, "plugin.tgz");
  if (opts.badTgz) writeFileSync(tgz, "not a tgz");
  else {
    mkdirSync(join(base, "package"));
    writeFileSync(join(base, "package", "package.json"), "{}");
    writeFileSync(join(base, "package", "openclaw.plugin.json"), "{}");
    spawnSync("tar", ["czf", tgz, "-C", base, "package"]);
  }
  const bin = join(base, "bin");
  mkdirSync(bin);
  const up = join(base, "gateway.up");
  const calls = join(base, "calls.log");
  const plist = join(base, "gateway.plist");
  for (const file of [up, calls, plist]) writeFileSync(file, "");
  // 멈춘 명령은 TERM 을 무시하고 손자까지 낳는다 — 묶음째 끝내야 풀린다
  const act = (step: Step, effect: string) =>
    ({
      hang: "trap '' TERM; sleep 600 & sleep 600",
      fail: "exit 1",
      slow: `sleep 1; ${effect}`,
      ok: effect,
    })[broken[step] ?? "ok"];
  const write = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> '${calls}'\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  write(
    "openclaw",
    `case "$1 $2" in
  "--version "*) ${act("version", "echo 1")} ;;
  "gateway stop") ${act("stop", `rm -f '${up}'`)} ;;
  "plugins install") ${act("install", "true")} ;;
  "gateway start") ${act("start", `touch '${up}'`)} ;;
esac`,
  );
  write(
    "launchctl",
    `case "$1" in
  print) [ -f '${up}' ] || exit 113; echo "	pid = 42" ;;
  bootstrap) ${act("bootstrap", `touch '${up}'`)} ;;
esac`,
  );
  const common = {
    paths,
    limits: LIMITS,
    service: {
      kind: "launchd" as const,
      launchctl: join(bin, "launchctl"),
      domain: "gui/1",
      target: "gui/1/gw",
      plist,
    },
    ...(opts.port ? { port: opts.port } : {}),
  };
  writeFileSync(paths.script, renderUpdateScript({ ...common, tgz, tmpDir, stopDelaySeconds: 0 }));
  writeFileSync(paths.guard, renderGuardScript(common));
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: base,
    DODOK_OPENCLAW_NODE: process.execPath,
  };
  const bash = (script: string) =>
    new Promise<{ status: number | null }>((resolve) => {
      const child = spawn("bash", [script], { env, detached: true, stdio: "ignore" });
      pids.push(child.pid!);
      child.once("exit", (status) => resolve({ status }));
    });
  return {
    paths,
    state,
    env,
    guard: () => bash(paths.guard),
    isUp: () => existsSync(up),
    turnOff: () => rmSync(up, { force: true }),
    calls: () => readFileSync(calls, "utf8").trim().split("\n"),
    run: () => bash(paths.script),
    /** 뒤에서 돌리고, Gateway 를 내린 뒤 그 단계에 들어서면 돌려준다 */
    async startUntil(line: string) {
      const child = spawn("bash", [paths.script], { env, detached: true, stdio: "ignore" });
      pids.push(child.pid!);
      const until = Date.now() + 10_000;
      while (!readFileSync(calls, "utf8").includes(line)) {
        if (Date.now() > until) throw new Error(`${line} 까지 가지 않았다`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return child;
    },
  };
}

describe.concurrent("업데이트 스크립트 — 어느 단계가 어떻게 되어도 Gateway 는 떠 있다", () => {
  it("성공 — 내리고 설치하고 켠다. 켜기는 launchd 에 맡겨 OpenClaw 의 업데이트가 끼어들지 않는다", async () => {
    const t = setup();
    expect((await t.run()).status).toBe(0);
    expect(t.isUp()).toBe(true);
    expect(t.calls().some((c) => c.startsWith("openclaw gateway start"))).toBe(false);
    expect(readLastUpdate(t.state)).toMatchObject({ ok: true });
    expect(existsSync(t.paths.down)).toBe(false);
    // 단계마다 걸린 시간
    expect(JSON.parse(readFileSync(t.paths.result, "utf8")).steps).toMatch(/내리기 \d+초.*설치 \d+초/);
  });

  it.each([
    ["version", "hang"],
    ["version", "fail"],
  ] as const)("내리기 전 확인 — %s %s 이면 Gateway 를 건드리지 않는다", async (step, mode) => {
    const t = setup({ [step]: mode });
    expect((await t.run()).status).toBe(1);
    expect(t.isUp()).toBe(true);
    expect(t.calls().some((c) => c.includes("gateway stop"))).toBe(false);
    expect(readLastUpdate(t.state)).toMatchObject({
      ok: false,
      message: expect.stringContaining("Gateway는 변경되지 않았습니다"),
    });
  });

  it("내리기 전 확인 — 꾸러미가 깨졌거나 설치할 자리에 쓸 수 없으면 건드리지 않는다", async () => {
    const bad = setup({}, { badTgz: true });
    expect((await bad.run()).status).toBe(1);
    const locked = setup();
    const extensions = join(locked.state, "extensions");
    mkdirSync(extensions);
    chmodSync(extensions, 0o500);
    expect((await locked.run()).status).toBe(1);
    chmodSync(extensions, 0o700);
    for (const t of [bad, locked]) {
      expect(t.isUp()).toBe(true);
      expect(t.calls().some((c) => c.includes("gateway stop"))).toBe(false);
    }
  });

  it.each([
    ["stop", "hang"],
    ["stop", "fail"],
    ["install", "hang"],
    ["install", "fail"],
  ] as const)("%s %s — 옛 플러그인으로 다시 켜고 실패를 남긴다", async (step, mode) => {
    const t = setup({ [step]: mode });
    expect((await t.run()).status).toBe(1);
    expect(t.isUp()).toBe(true);
    expect(readLastUpdate(t.state)).toMatchObject({ ok: false });
    expect(existsSync(t.paths.down)).toBe(false);
  });

  it.each(["stop", "install", "bootstrap"] as const)("%s 가 느려도 상한 안이면 성공이다", async (step) => {
    const t = setup({ [step]: "slow" });
    expect((await t.run()).status).toBe(0);
    expect(t.isUp()).toBe(true);
  });

  it.each(["hang", "fail"] as const)(
    "launchd 로 켜기가 %s 이면 openclaw gateway start 로 켠다",
    async (mode) => {
      const t = setup({ bootstrap: mode });
      expect((await t.run()).status).toBe(0);
      expect(t.isUp()).toBe(true);
    },
  );

  it("아무 길로도 켜지지 않으면 실패로 남기고, 지킴이가 이어받게 표시를 남긴다", async () => {
    const t = setup({ bootstrap: "fail", start: "fail" });
    expect((await t.run()).status).toBe(1);
    expect(readLastUpdate(t.state)).toMatchObject({
      ok: false,
      message: expect.stringContaining("Gateway를 시작하지 못했습니다"),
    });
    expect(existsSync(t.paths.down)).toBe(true);
  });
});

describe.concurrent("지킴이 — 스크립트가 강제로 죽어도 켠다", () => {
  it.each([
    ["gateway stop", { stop: "slow" }],
    ["plugins install", { install: "hang" }],
    ["launchctl bootstrap", { bootstrap: "hang" }],
  ] as const)("%s 도중에 SIGKILL", async (line, broken) => {
    const t = setup(broken as Partial<Record<Step, Mode>>);
    const child = await t.startUntil(line);
    process.kill(-child.pid!, "SIGKILL");
    t.turnOff();
    await t.guard();
    expect(t.isUp()).toBe(true);
    expect(readLastUpdate(t.state)).toMatchObject({
      ok: false,
      message: expect.stringContaining("중단됐습니다"),
    });
    expect(existsSync(t.paths.down)).toBe(false);
    expect(existsSync(t.paths.lock)).toBe(false);
  });

  it("스크립트가 살아 있고 시간이 남았으면 끼어들지 않는다", async () => {
    const t = setup({ install: "hang" });
    await t.startUntil("plugins install");
    await t.guard();
    expect(t.isUp()).toBe(false);
    expect(t.calls().some((c) => c.includes("bootstrap"))).toBe(false);
  });

  it("업데이트가 끝난 뒤 사람이 끈 Gateway 는 켜지 않는다", async () => {
    const t = setup();
    expect((await t.run()).status).toBe(0);
    t.turnOff();
    await t.guard();
    expect(t.isUp()).toBe(false);
  });

  it("오래된 표시(컴퓨터를 껐다 켠 뒤 등)로는 켜지 않는다", async () => {
    const t = setup();
    writeFileSync(t.paths.down, "999999 1\n");
    const old = Date.now() / 1000 - 7_200;
    utimesSync(t.paths.down, old, old);
    t.turnOff();
    await t.guard();
    expect(t.isUp()).toBe(false);
    expect(existsSync(t.paths.down)).toBe(false);
  });
});
