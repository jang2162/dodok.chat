import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";
import { LOCK_STALE_MS, readLastUpdate, updatePaths } from "../src/self-update";
import {
  GUARD_MINUTES,
  longestUpdateSeconds,
  renderGuardScript,
  renderUpdateScript,
  type UpdateLimits,
} from "../src/update-script";

// 어떤 일이 있어도 Gateway 는 다시 켜진다 — 가짜 openclaw 와 launchctl 위에서 진짜 bash 로 돌리고, 명령의 순서가 아니라 끝에 Gateway 가
// 떠 있는지를 본다. 진짜 launchd 는 .github/workflows/plugin-update-check.yml 이 본다

// 대부분은 상한을 기다리는 시간이라 함께 돌린다
vi.setConfig({ testTimeout: 60_000, maxConcurrency: 6 });

/** 멈춤을 보는 시험은 짧게 */
const LIMITS: UpdateLimits = { check: 2, stop: 2, install: 2, native: 2, ready: 2, start: 2, margin: 1 };
/** 상한 안에 끝나는 것을 보는 시험은 넉넉히 — 바쁜 컴퓨터에서도 넘지 않게 */
const ROOMY: UpdateLimits = {
  check: 20,
  stop: 20,
  install: 20,
  native: 20,
  ready: 20,
  start: 20,
  margin: 20,
};
type Step = "version" | "stop" | "install" | "start" | "bootstrap";
type Mode = "hang" | "fail" | "slow" | "leak";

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

function setup(
  broken: Partial<Record<Step, Mode>> = {},
  opts: {
    badTgz?: boolean;
    port?: number;
    limits?: UpdateLimits;
    oldPid?: number;
    newBreaks?: boolean;
    version?: string;
  } = {},
) {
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
  for (const file of [calls, plist]) writeFileSync(file, "");
  writeFileSync(up, String(opts.oldPid ?? 999_999));
  const plugin = join(state, "extensions", "dodok");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "openclaw.plugin.json"), "old");
  // 켤 때마다 다른 pid. newBreaks 면 새 플러그인으로는 뜨지 못한다
  const turnOn = `${opts.newBreaks ? `grep -q old '${plugin}/openclaw.plugin.json' && ` : ""}echo $$ > '${up}'`;
  // 멈춘 명령은 TERM 을 무시하고 손자까지 낳는다 — 묶음째 끝내야 풀린다
  const act = (step: Step, effect: string) =>
    ({
      hang: "trap '' TERM; sleep 600 & sleep 600",
      fail: "exit 1",
      leak: `echo 'dbt_abcdef123456789 password: hunter22'; exit 1`,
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
  "--version "*) ${act("version", `echo "OpenClaw ${opts.version ?? "1"} (abc)"`)} ;;
  "gateway stop") ${act("stop", `rm -f '${up}'`)} ;;
  "plugins install") ${act("install", `echo new > '${plugin}/openclaw.plugin.json'`)} ;;
  "gateway start") ${act("start", turnOn)} ;;
esac`,
  );
  write(
    "launchctl",
    `case "$1" in
  print) [ -f '${up}' ] || exit 113; printf '\\tpid = %s\\n' "$(cat '${up}')" ;;
  bootstrap) ${act("bootstrap", turnOn)} ;;
esac`,
  );
  const common = {
    paths,
    limits: opts.limits ?? LIMITS,
    pluginRoot: plugin,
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
    // 주인의 Mac 과 같은 로케일 — bash 3.2 는 여기서 `$이름한글` 을 다르게 읽는다
    LANG: "ko_KR.UTF-8",
    DODOK_OPENCLAW_NODE: process.execPath,
  };
  const bash = (script: string) =>
    new Promise<{ status: number | null }>((resolve) => {
      const log = openSync(paths.log, "a");
      const child = spawn("bash", [script], { env, detached: true, stdio: ["ignore", log, log] });
      closeSync(log);
      pids.push(child.pid!);
      child.once("exit", (status) => resolve({ status }));
    });
  return {
    paths,
    state,
    env,
    guard: () => bash(paths.guard),
    isUp: () => existsSync(up),
    pid: () => readFileSync(up, "utf8").trim(),
    plugin: () =>
      existsSync(join(plugin, "openclaw.plugin.json"))
        ? readFileSync(join(plugin, "openclaw.plugin.json"), "utf8").trim()
        : "없음",
    losePlugin: () => rmSync(plugin, { recursive: true }),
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
    const t = setup({}, { limits: ROOMY });
    expect((await t.run()).status).toBe(0);
    expect(t.isUp()).toBe(true);
    expect(t.plugin()).toBe("new");
    expect(existsSync(t.paths.backup)).toBe(false);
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
    expect((await t.run()).status).toBe(0);
    expect(t.isUp()).toBe(true);
    expect(t.calls().some((c) => c.includes("gateway stop"))).toBe(false);
    expect(readLastUpdate(t.state)).toMatchObject({
      ok: false,
      message: expect.stringContaining("Gateway는 변경되지 않았습니다"),
    });
  });

  it("내리기 전 확인 — OpenClaw 의 플러그인 잠금을 다른 것이 쥐고 있으면 건드리지 않는다. 지난 잠금은 보지 않는다", async () => {
    for (const [left, held] of [
      [60_000, true],
      [-1_000, false],
    ] as const) {
      const t = setup({}, { limits: { ...ROOMY, check: 4 } });
      mkdirSync(join(t.state, "state"));
      const db = new DatabaseSync(join(t.state, "state", "openclaw.sqlite"));
      db.exec("create table state_leases (scope text, lease_key text, expires_at integer)");
      db.prepare("insert into state_leases values ('core:plugin-lifecycle', 'global', ?)").run(
        Date.now() + left,
      );
      db.close();
      await t.run();
      expect(t.calls().some((c) => c.includes("gateway stop"))).toBe(!held);
      expect(t.isUp()).toBe(true);
      expect(readLastUpdate(t.state)?.ok).toBe(!held);
      if (held) expect(readLastUpdate(t.state)?.message).toContain("늦어도 1분 뒤에 다시 시도하세요");
    }
  });

  it("내리기 전 확인 — PATH 로 넘어갔는데 Gateway 와 다른 버전이면 건드리지 않는다", async () => {
    for (const [version, same] of [
      ["2026.12.23", true],
      ["2026.12.21", false],
    ] as const) {
      const t = setup({}, { limits: ROOMY, version: "2026.12.23" });
      Object.assign(t.env, { DODOK_OPENCLAW_ENTRY: "/없는/openclaw.mjs", DODOK_OPENCLAW_VERSION: version });
      await t.run();
      expect(t.calls().some((c) => c.includes("gateway stop"))).toBe(same);
      expect(t.isUp()).toBe(true);
    }
  });

  it("내리기 전 확인 — 꾸러미가 깨졌거나 설치할 자리에 쓸 수 없으면 건드리지 않는다", async () => {
    const bad = setup({}, { badTgz: true });
    expect((await bad.run()).status).toBe(0);
    const locked = setup();
    const extensions = join(locked.state, "extensions");
    chmodSync(extensions, 0o500);
    expect((await locked.run()).status).toBe(0);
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
    const t = setup({ [step]: "slow" }, { limits: ROOMY });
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

describe.concurrent("업데이트 스크립트 — 되돌리기와 헷갈리기 쉬운 상태", () => {
  it("내리기가 상한을 넘겼어도 옛 Gateway 가 나중에 내려가면 그것까지 보고 켠다", async () => {
    const old = spawn("sleep", ["4"], { stdio: "ignore" });
    const t = setup({ stop: "hang" }, { oldPid: old.pid!, limits: { ...LIMITS, stop: 6 } });
    old.once("exit", () => t.turnOff());
    const child = await t.startUntil("gateway stop");
    process.kill(child.pid!, "SIGTERM"); // 내리는 도중의 신호
    await new Promise((resolve) => child.once("exit", resolve));
    expect(t.isUp()).toBe(true);
    expect(t.pid()).not.toBe(String(old.pid));
  });

  it("Gateway 가 127.0.0.1 에 묶이지 않았으면 포트로 가르지 않는다", async () => {
    const t = setup({}, { port: 9, limits: ROOMY });
    expect((await t.run()).status).toBe(0);
    expect(t.calls().filter((c) => c.includes("bootstrap"))).toHaveLength(1);
  });

  it("설치가 바꾸는 도중에 끊겨 폴더가 없으면 옛것을 되돌린다", async () => {
    const t = setup({ install: "hang" });
    const child = await t.startUntil("plugins install");
    t.losePlugin();
    await new Promise((resolve) => child.once("exit", resolve));
    expect(t.plugin()).toBe("old");
    expect(t.isUp()).toBe(true);
  });

  it("새 플러그인으로 Gateway 가 뜨지 못하면 옛것으로 되돌려 켠다", async () => {
    const t = setup({}, { newBreaks: true, limits: { ...LIMITS, native: 1, ready: 1, start: 1 } });
    expect((await t.run()).status).toBe(1);
    expect(t.isUp()).toBe(true);
    expect(t.plugin()).toBe("old");
    expect(readLastUpdate(t.state)).toMatchObject({
      ok: false,
      message: expect.stringContaining("이전 플러그인으로 되돌렸습니다"),
    });
  });
});

describe.concurrent("실패의 기록", () => {
  it("이번 업데이트의 로그를 토큰을 가려 싣는다 — 앞의 기록은 싣지 않는다", async () => {
    const t = setup({ install: "leak" });
    writeFileSync(t.paths.log, "지난 업데이트\n");
    expect((await t.run()).status).toBe(1);
    const { detail } = JSON.parse(readFileSync(t.paths.result, "utf8")) as { detail: string };
    expect(detail).toContain("플러그인을 설치합니다");
    expect(detail).toContain("PATH 의 openclaw");
    expect(detail).not.toContain("지난 업데이트");
    expect(detail).not.toMatch(/abcdef123456|hunter22/);
    expect(detail).toContain("[가림]");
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
    t.losePlugin();
    await t.guard();
    expect(t.isUp()).toBe(true);
    expect(t.plugin()).toBe("old");
    expect(readLastUpdate(t.state)).toMatchObject({
      ok: false,
      message: expect.stringContaining("중단됐습니다"),
    });
    expect(existsSync(t.paths.down)).toBe(false);
    expect(existsSync(t.paths.lock)).toBe(false);
  });

  it("스크립트가 살아 있고 시간이 남았으면 끼어들지 않는다", async () => {
    const t = setup({ install: "hang" }, { limits: ROOMY });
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

  it("반쯤 쓴 표시를 읽으면 아무것도 하지 않는다", async () => {
    for (const text of ["", "123", "1 2 3 4 1"]) {
      const t = setup();
      writeFileSync(t.paths.down, text);
      t.turnOff();
      await t.guard();
      expect(t.isUp()).toBe(false);
      expect(existsSync(t.paths.lock)).toBe(true);
    }
  });

  it("끝내 켜지지 않으면 정한 시간 뒤에 사라진다 — 그 뒤에는 켜지 않는다", async () => {
    const t = setup({ bootstrap: "fail", start: "fail" });
    writeFileSync(t.paths.down, "999999 1 1 0 1 0\n");
    t.turnOff();
    await t.guard();
    expect(existsSync(t.paths.down)).toBe(true);
    const old = Date.now() / 1000 - (GUARD_MINUTES + 1) * 60;
    utimesSync(t.paths.guard, old, old);
    await t.guard();
    expect(existsSync(t.paths.down)).toBe(false);
    expect(existsSync(t.paths.lock)).toBe(false);
    expect(readLastUpdate(t.state)).toMatchObject({ ok: false });
  });

  it("지킴이의 수명과 잠금은 업데이트가 가장 오래 걸릴 때보다 길다", () => {
    expect(GUARD_MINUTES * 60).toBeGreaterThan(longestUpdateSeconds() + 5 * 60);
    expect(LOCK_STALE_MS).toBeGreaterThan(GUARD_MINUTES * 60_000);
  });
});
