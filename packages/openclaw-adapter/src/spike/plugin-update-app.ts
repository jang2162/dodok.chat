/**
 * OpenClaw.app 이 관리하는 Gateway 에서 플러그인을 올리는 길을 진짜 앱으로 본다 — GitHub 의 일회용 macOS 에서만 돈다
 * (.github/workflows/plugin-update-app.yml). 앱을 깔고 `~/.openclaw` 를 쓰므로 사람의 컴퓨터에서는 돌리지 않는다. 모델은 가짜다.
 *
 * 앱은 처음에 자기가 직접 Gateway 를 돌리며 `~/.openclaw/runtime` 을 만들고, 그다음 「Keep OpenClaw running」 을 켜면 LaunchAgent 로 옮긴다.
 * 화면을 누르는 대신 그 설정 값(gatewayHosting)을 넣고 앱을 다시 연다. LaunchAgent 는 앱이 스스로 만든다.
 *
 * env: SCENARIO
 */
import { execFile, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  appHostedUpdateCommand,
  manualPluginUpdateCommand,
  type PluginUpdate,
  PLUGIN_INSTALL_SCRIPT_PATH,
  pluginNpmSpec,
  pluginUpdateScriptCommand,
} from "@dodok/shared";
import { GATEWAY_ID, openBed, sleep, TARGET, until } from "./check-bed";

if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "darwin") {
  console.error("GitHub Actions 의 일회용 macOS 에서만 돈다");
  process.exit(2);
}
const SCENARIO = process.env.SCENARIO ?? "";
/** 옛 앱으로 시작하면 도는 동안 앱이 스스로 새 판으로 바뀌어 결과가 섞인다 — 가장 새 앱으로 본다 */
const APP_VERSION = "2026.12.23";
const OLD_APP_VERSION = "2026.12.21";
/** npm 에만 있는 더 새 판 */
const NEWER_CLI = "2026.12.24";
const PORT = 18_789;
const APP = "/Applications/OpenClaw.app";
const APP_BINARY = `${APP}/Contents/MacOS/OpenClaw`;

const home = homedir();
const stateDir = join(home, ".openclaw");
const appCli = join(stateDir, "bin", "openclaw");
const updateLog = join(stateDir, "dodok-update", "update.log");
const domain = `gui/${process.getuid!()}`;
const service = `${domain}/ai.openclaw.gateway`;
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: [join(stateDir, "bin"), dirname(process.execPath), process.env.PATH].join(delimiter),
};

const bed = await openBed();
const { work, log, check, plugin, detail, adapter } = bed;
function run(file: string, args: string[], timeout = 5 * 60_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}
async function must(file: string, args: string[]): Promise<string> {
  const { code, out } = await run(file, args);
  if (code !== 0) throw new Error(`${file} ${args.slice(0, 3).join(" ")} → ${code}\n${out.slice(-3_000)}`);
  return out;
}
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const listening = () =>
  new Promise<boolean>((resolve) => {
    const socket = connect(PORT, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
const servicePid = async () =>
  /\bpid = (\d+)/.exec((await run("/bin/launchctl", ["print", service])).out)?.[1];
const appPid = async () =>
  (await run("/usr/bin/pgrep", ["-f", `^${APP_BINARY}`])).out.split("\n")[0] || undefined;
const processes = async () =>
  (await run("/bin/ps", ["-axo", "pid,ppid,etime,command"])).out
    .split("\n")
    .filter((line) => /openclaw|dodok-update/i.test(line) && !/plugin-update-app|\/bin\/ps|pgrep/.test(line))
    .map((line) => line.slice(0, 220))
    .join("\n");

async function answers(when: string): Promise<void> {
  await until("Gateway WS", () => detail()?.gateway.state === "connected", 90_000);
  const answer = await bed.ask();
  check(`${when} 답한다`, answer.ok, answer);
}

// --- 앱 ---------------------------------------------------------------------------------------------------------------

async function installApp(version: string): Promise<void> {
  const zip = join(work, `app-${version}.zip`);
  const url = `https://github.com/openclaw/openclaw/releases/download/v${version}/OpenClaw-${version}-arm64.zip`;
  await must("/usr/bin/curl", ["-fsSL", "--proto", "=https", "--proto-redir", "=https", "-o", zip, url]);
  rmSync(APP, { recursive: true, force: true });
  await must("/usr/bin/ditto", ["-x", "-k", zip, "/Applications"]);
  log(await must("/usr/sbin/spctl", ["--assess", "-vv", APP]));
}
const preference = (...args: string[]) => must("/usr/bin/defaults", ["write", "ai.openclaw.mac", ...args]);
async function openApp(): Promise<void> {
  await must("/usr/bin/open", ["-g", APP]);
  await until("앱", appPid, 60_000);
}
/** 앱을 종료한다 — 앱은 TERM 을 「종료」 메뉴와 같은 길로 받는다 */
async function quitApp(): Promise<void> {
  const pid = await appPid();
  if (!pid) return;
  process.kill(Number(pid), "SIGTERM");
  await until("앱이 꺼짐", async () => !(await appPid()), 60_000);
}
async function appLog(minutes: number): Promise<void> {
  const query = ["show", "--last", `${minutes}m`, "--style", "compact", "--predicate"];
  const { out } = await run("/usr/bin/log", [
    ...query,
    'subsystem == "ai.openclaw" AND NOT eventMessage CONTAINS "Could not connect to the server"',
  ]);
  log(`앱의 기록\n${out.slice(-7_000)}`);
}
async function state(when: string): Promise<void> {
  const config = JSON.parse(read(join(stateDir, "openclaw.json")) || "{}") as {
    meta?: { lastTouchedVersion?: string };
  };
  const disabled = (await run("/bin/launchctl", ["print-disabled", domain])).out
    .split("\n")
    .find((line) => line.includes("ai.openclaw.gateway"));
  log(
    `[상태] ${when}: 앱 ${(await appPid()) ? "켜짐" : "꺼짐"}, 서비스 pid ${(await servicePid()) ?? "없음"}, 포트 ${await listening()}, 플러그인 ${plugin()?.version ?? "끊김"}, Gateway ${plugin()?.gatewayVersion ?? "-"}, 설정을 쓴 버전 ${config.meta?.lastTouchedVersion ?? "-"}, disable ${disabled?.trim() ?? "없음"}`,
  );
}

/** 하는 동안 서비스와 플러그인이 언제 바뀌었는지 남긴다 */
async function timeline<T>(what: string, action: () => Promise<T>): Promise<T> {
  const began = Date.now();
  const seconds = () => Math.round((Date.now() - began) / 1000);
  let going = true;
  let last = "";
  const loop = (async () => {
    while (going) {
      const now = `서비스 ${(await servicePid()) ?? "꺼짐"}, 포트 ${await listening()}, 플러그인 ${plugin()?.version ?? "끊김"}`;
      if (now !== last) log(`  ${what} +${seconds()}s ${now}`);
      last = now;
      await sleep(700);
    }
  })();
  try {
    return await action();
  } finally {
    going = false;
    await loop;
  }
}

/** 사람이 터미널에서 치는 것 */
async function type(line: string, more: NodeJS.ProcessEnv = {}): Promise<string> {
  const began = Date.now();
  const child = spawn("/bin/zsh", ["-f", "-c", line], {
    env: { ...env, ...more },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
  const timer = setTimeout(() => {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  }, 12 * 60_000);
  const code = await new Promise((resolve) => child.on("exit", (exit, signal) => resolve(exit ?? signal)));
  clearTimeout(timer);
  await sleep(500);
  const shown = out
    .split("\n")
    .filter((row) => !/SECURITY WARNING|runtime compatibility/.test(row))
    .join("\n");
  log(
    `$ ${line}\n→ ${String(code)}, ${Math.round((Date.now() - began) / 1000)}초\n${shown.trim().slice(-2_500)}`,
  );
  return shown;
}
function writeConfig(): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({
      gateway: {
        mode: "local",
        port: PORT,
        bind: "loopback",
        auth: { mode: "token", token: bed.gatewayToken },
      },
      cron: { enabled: false },
    }),
    { mode: 0o600 },
  );
}
/** 처음 설정 화면을 지난 것으로 */
async function firstRunDone(): Promise<void> {
  await preference("openclaw.onboardingSeen", "-bool", "true");
  await preference("openclaw.onboardingVersion", "-int", "8");
  await preference("openclaw.connectionMode", "local");
  await preference("SUEnableAutomaticChecks", "-bool", "false");
  await preference("SUAutomaticallyUpdate", "-bool", "false");
}

/** 앱이 만든 LaunchAgent(또는 앱이 직접)로 Gateway 가 돌고, 플러그인 `version` 이 붙은 상태 */
async function prepare(
  version: string,
  hosting: "service" | "app" = "service",
  appVersion = APP_VERSION,
): Promise<void> {
  await installApp(appVersion);
  writeConfig();
  await firstRunDone();
  await openApp();
  await until("앱이 직접 돌리는 Gateway", listening, 8 * 60_000);
  await sleep(10_000);
  await state("앱이 직접 돌림");
  if (hosting === "service") {
    await quitApp();
    await preference("gatewayHosting", "service");
    await openApp();
    await until("앱이 만든 LaunchAgent", servicePid, 6 * 60_000);
    await until("Gateway 의 포트", listening, 3 * 60_000);
    const plist = join(home, "Library", "LaunchAgents", "ai.openclaw.gateway.plist");
    log((await run("/usr/bin/plutil", ["-extract", "ProgramArguments", "json", "-o", "-", plist])).out);
  }
  log(
    `소유 표시 ${read(join(stateDir, "git-install", "openclaw", "openclaw-install-owner.json")) || "없음"}`,
  );
  const bun = join(stateDir, "runtime", "service", "bun");
  if (existsSync(bun))
    log(
      `서비스의 bun 이 알리는 node 버전 ${(await run(bun, ["-p", "process.version + ' (bun ' + Bun.version + ')'"])).out}`,
    );
  log(`which openclaw → ${(await run("/usr/bin/which", ["-a", "openclaw"])).out}`);
  await type("openclaw --version; openclaw update --yes");

  await attach(version, hosting);
}

/** 플러그인 `version` 을 깔고 서버에 붙인다 */
async function attach(version: string, hosting: "service" | "app"): Promise<void> {
  const patch = join(work, "patch.json");
  writeFileSync(
    patch,
    JSON.stringify({
      ...bed.model.config,
      channels: { dodok: { accounts: { default: { bridgeUrl: bed.bridgeUrl, token: bed.bridgeToken } } } },
    }),
    { mode: 0o600 },
  );
  await must(appCli, [
    "plugins",
    "install",
    `npm:@dodok/openclaw-plugin@${version}`,
    "--force",
    "--accept-capabilities",
  ]);
  await must(appCli, ["config", "patch", "--file", patch]);
  rmSync(patch);
  if (hosting === "service") await must(appCli, ["gateway", "restart"]);
  else {
    await quitApp();
    await openApp();
  }
  adapter.upsertGateway({
    id: GATEWAY_ID,
    name: "check",
    url: `ws://127.0.0.1:${PORT}`,
    token: bed.gatewayToken,
    enabled: true,
  });
  await adapter.connect();
  await until(`플러그인 ${version} 이 붙음`, () => plugin()?.version === version, 3 * 60_000);
  await answers(`준비(${version})`);
  await state("준비 끝");
}

/** 화면의 버튼 — npm 의 판이면 서버가 고른 것처럼 그 판과 무결성 값을 보낸다 */
async function press(target: string | { tgz: string }): Promise<void> {
  let update: PluginUpdate;
  if (typeof target === "string") {
    const integrity = await must("npm", ["view", `@dodok/openclaw-plugin@${target}`, "dist.integrity"]);
    update = { npm: { version: target, integrity } };
  } else {
    update = bed.serve(target.tgz);
  }
  for (let attempt = 1; ; attempt += 1) {
    const answer = await adapter.updatePlugin(GATEWAY_ID, update);
    log(`버튼 답 ${JSON.stringify(answer)}`);
    if (answer.ok && answer.data.ok) return;
    if (attempt === 4) throw new Error("업데이트가 시작되지 않았다");
    await sleep(3_000);
  }
}
async function button(version: string, when: string): Promise<void> {
  const tgz = bed.stamp(version);
  const ok = await timeline(when, async () => {
    await press({ tgz });
    return until(when, () => plugin()?.version === version, 6 * 60_000).catch(() => false);
  });
  check(`${when} — 버튼으로 올라간다`, ok !== false, plugin()?.lastUpdate ?? null);
  log(`update.log\n${read(updateLog).slice(-2_500)}`);
  if (ok !== false) await answers(when);
  await state(when);
}
/** 화면이 보이는 명령을 그대로 친다. `cli` 는 불려야 할 openclaw */
const APP_CLI = "~/.openclaw/bin/openclaw";
async function byLine(
  when: string,
  over: { command?: string; more?: NodeJS.ProcessEnv; cli?: "app" | "path" } = {},
): Promise<boolean> {
  await state(`${when} 앞`);
  const command = over.command ?? bed.commands().update!;
  let shown = "";
  const ok = await timeline(when, async () => {
    shown = await type(command, over.more);
    return until(when, () => plugin()?.version === TARGET, 4 * 60_000).catch(() => false);
  });
  check(`${when} — 한 줄로 ${TARGET} 이 붙는다`, ok !== false);
  const used = /끊지 말고 기다리세요\((.+)\)/.exec(shown)?.[1];
  if (used)
    check(
      `${when} — ${over.cli === "path" ? "PATH" : "앱"}의 openclaw 를 골랐다`,
      used === (over.cli === "path" ? "openclaw" : appCli),
      used,
    );
  if (ok !== false) await answers(when);
  await state(`${when} 뒤`);
  return ok !== false;
}
/** 새 플러그인이 알린 것 */
const installed = (want: object) =>
  check(
    "누가 깔았는지 알린다",
    JSON.stringify(bed.install()) === JSON.stringify(want),
    bed.install() ?? null,
  );

// --- 볼 것 ------------------------------------------------------------------------------------------------------------

/** 주인이 겪은 것 — 0.5.1 에서 버튼으로 0.6.0 */
async function oldButton(appOpen: boolean): Promise<void> {
  await prepare("0.5.1");
  if (!appOpen) await quitApp();
  await state("버튼 앞");
  const ok = await timeline("0.5.1 → 0.6.0", async () => {
    await press("0.6.0");
    return until("0.6.0", () => plugin()?.version === "0.6.0", 7 * 60_000).catch(() => false);
  });
  log(
    `결과 — 옛 플러그인의 버튼(앱 ${appOpen ? "켜짐" : "꺼짐"}): ${ok === false ? "돌아오지 않았다" : "올라갔다"}`,
  );
  log(`update.log\n${read(updateLog).slice(-5_000)}`);
  await state("버튼 뒤");
  if (ok === false) {
    log(await processes());
    log(`gateway.log\n${read(join(home, "Library", "Logs", "openclaw", "gateway.log")).slice(-4_000)}`);
    await quitApp();
    await openApp();
    const back = await until("앱을 다시 연 뒤", () => plugin(), 4 * 60_000).catch(() => false);
    log(`결과 — 앱을 종료했다 다시 열면: ${back === false ? "돌아오지 않았다" : "돌아왔다"}`);
    await state("앱을 다시 연 뒤");
  }
  await byLine("그 상태에서");
}

async function line(): Promise<void> {
  await prepare("0.5.1");
  if (!(await byLine("떠 있음, 앱 켜짐"))) return;
  await button("0.9.901", "앱이 켜진 채 버튼");
  installed({ owner: "macos-app" });
  await byLine("소유를 알린 뒤 화면의 명령");
  await quitApp();
  await sleep(5_000);
  await state("앱을 종료함");
  await button("0.9.902", "앱을 종료한 채 버튼");
  await openApp();
  await sleep(60_000);
  await state("앱을 다시 열고 1분");
  check("앱을 다시 열어도 그대로 붙어 있다", plugin()?.version === "0.9.902", plugin()?.version);
}

const installOld = (version: string) =>
  must(appCli, [
    "plugins",
    "install",
    `npm:@dodok/openclaw-plugin@${version}`,
    "--force",
    "--accept-capabilities",
  ]);

/** 꺼져 있을 때 — 앱이 켜진 채, 그리고 앱도 종료된 채 */
async function off(): Promise<void> {
  await prepare("0.5.1");
  await type(`${APP_CLI} gateway stop --force`);
  await timeline("끄고 1분", () => sleep(60_000));
  await byLine("꺼짐, 앱 켜짐");
  await quitApp();
  await type(`${APP_CLI} gateway stop --force`);
  await installOld("0.6.0");
  await byLine("꺼짐, 앱도 꺼짐");
  await openApp();
  await sleep(45_000);
  await state("앱을 다시 염");
  check("앱을 다시 열어도 붙어 있다", plugin()?.version === TARGET, plugin()?.version);
}

/** 0.6.0 이 설치되다 만 것 — Gateway 는 꺼져 있고, 설치는 강제로 죽어 잠금이 남았다. 그다음 폴더까지 없는 것 */
async function half(): Promise<void> {
  await prepare("0.5.1");
  await type(`${APP_CLI} gateway stop --force`);
  const child = spawn(
    appCli,
    ["plugins", "install", "npm:@dodok/openclaw-plugin@0.6.0", "--force", "--accept-capabilities"],
    { env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
  await until("설치가 시작됨", () => out.includes("Installing @dodok/openclaw-plugin"), 90_000);
  if (child.pid) process.kill(-child.pid, "SIGKILL");
  log("설치를 도중에 죽였다");
  await byLine("설치되다 만 채 꺼짐");
}

/** PATH 앞에 npm 으로 깐 더 새 openclaw 가 있을 때 */
async function npmPath(): Promise<void> {
  await prepare("0.5.1");
  const prefix = join(home, "npm-openclaw");
  await must("npm", ["install", "-g", "--prefix", prefix, `openclaw@${NEWER_CLI}`]);
  const more = { PATH: [join(prefix, "bin"), env.PATH].join(delimiter) };
  if (!(await byLine("PATH 에 npm 의 새 openclaw, 앱의 경로로 침", { more }))) return;
  await installOld("0.6.0");
  await type("which -a openclaw; openclaw --version", more);
  log("이름만으로 치면 — npm 의 새 openclaw 가 불린다");
  const plain = await byLine("PATH 에 npm 의 새 openclaw, 이름만 침", {
    command: manualPluginUpdateCommand(pluginNpmSpec(TARGET)),
    more,
  });
  if (plain) return;
  bed.forgive();
  await quitApp();
  await openApp();
  await until("앱을 다시 연 뒤", listening, 4 * 60_000).catch(() => false);
  await state("앱을 다시 연 뒤");
  await byLine("그 뒤 앱의 경로로 침", { more });
}

/** 앱을 먼저 새 판으로 바꾼다 */
async function appUpdate(): Promise<void> {
  await prepare("0.5.1", "service", OLD_APP_VERSION);
  await quitApp();
  await installApp(APP_VERSION);
  const ok = await timeline("앱을 새 판으로", async () => {
    await openApp();
    return until("새 Gateway", () => plugin()?.gatewayVersion === APP_VERSION, 9 * 60_000).catch(() => false);
  });
  check(`앱을 바꾸면 Gateway 가 ${APP_VERSION} 이 되고 플러그인이 붙는다`, ok !== false, plugin()?.version);
  if (ok !== false) await answers("앱을 바꾼 뒤");
  if (!(await byLine("앱을 바꾼 뒤"))) return;
  await button("0.9.901", "새 앱에서 버튼");
}

/** 앱이 관리하는 옛 Node 서비스 — 공식 설치 스크립트가 `~/.openclaw` 에 깐 Node 로 돈다. 그다음 앱을 열어 앱의 Bun 으로 옮겨 가게 둔다 */
async function nodeService(): Promise<void> {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const script = join(work, "install-cli.sh");
  await must("/usr/bin/curl", [
    "-fsSL",
    "--proto",
    "=https",
    "-o",
    script,
    "https://openclaw.ai/install-cli.sh",
  ]);
  const { code, out } = await run(
    "/bin/bash",
    [script, "--prefix", stateDir, "--version", APP_VERSION, "--npm", "--no-onboard"],
    12 * 60_000,
  );
  if (code !== 0) throw new Error(`install-cli.sh → ${code}\n${out.slice(-3_000)}`);
  writeConfig();
  log(await must(appCli, ["gateway", "install", "--port", String(PORT), "--force"]));
  await until("Node 로 도는 Gateway", listening, 4 * 60_000);
  const plist = join(home, "Library", "LaunchAgents", "ai.openclaw.gateway.plist");
  log((await run("/usr/bin/plutil", ["-extract", "ProgramArguments", "json", "-o", "-", plist])).out);
  await attach("0.5.1", "service");
  if (!(await byLine("Node 서비스, 앱 없음"))) return;
  await button("0.9.901", "Node 서비스의 버튼");

  await installApp(APP_VERSION);
  await firstRunDone();
  const ok = await timeline("앱을 처음 엶", async () => {
    await openApp();
    await sleep(150_000);
    return until("붙음", () => plugin(), 5 * 60_000).catch(() => false);
  });
  log((await run("/usr/bin/plutil", ["-extract", "ProgramArguments", "json", "-o", "-", plist])).out);
  check("앱을 열어도 플러그인이 붙어 있다", ok !== false, plugin()?.version);
  await installOld("0.6.0");
  await byLine("앱이 넘겨받은 서비스");
}

/** 앱이 직접 돌리는 Gateway(처음 설정 그대로) — LaunchAgent 가 없다 */
async function appHosted(): Promise<void> {
  await prepare("0.5.1", "app");
  await sleep(75_000);
  if (!(await byLine("앱이 직접 돌림"))) return;
  // 처음 설치하는 스크립트 — 새 토큰을 발급하면 보이는 줄. 서버가 품은 꾸러미로
  bed.serve(bed.stamp("0.9.901"));
  const shown = await type(
    `(set -o pipefail; curl -fsS ${bed.origin}${PLUGIN_INSTALL_SCRIPT_PATH} | DODOK_PLUGIN_SOURCE=server DODOK_BRIDGE_TOKEN='${bed.bridgeToken}' bash)`,
  );
  const ok = await until("설치 스크립트", () => plugin()?.version === "0.9.901", 4 * 60_000).catch(
    () => false,
  );
  check("설치 스크립트가 끝까지 간다", /dodok: 끝 —/.test(shown));
  check("앱이 직접 돌려도 설치 스크립트로 붙는다", ok !== false, plugin()?.version);
  if (ok === false) return;
  await answers("설치 스크립트 뒤");
  installed({ owner: "macos-app", appHosted: true });
  check("버튼 대신 명령을 보인다", plugin()?.remoteUpdate === "unsupported");
  // 앱은 1분을 못 채우고 다섯 번 꺼진 Gateway 를 더 켜지 않는다(apps/macos GatewayChildSupervisor.swift) — 사람은 한 번 치므로 사이를 둔다
  await sleep(75_000);
  if (!(await byLine("앱이 직접 돌림, 화면의 명령"))) return;
  // 앱이 다시 켜는 때와 부딪히는지는 때에 따라 달라 한 번 더 본다
  const hosted = appHostedUpdateCommand(pluginNpmSpec(TARGET));
  await sleep(75_000);
  await installOld("0.7.0");
  await byLine("앱이 직접 돌림, 화면의 명령을 다시", { command: hosted });
  await sleep(75_000);
  for (let i = 0; i < 6 && (await until("다시 켜짐", listening, 40_000).catch(() => false)); i += 1)
    await type(`${APP_CLI} gateway stop --force`);
  await state("앱이 다시 켜기를 멈춤");
  check("되풀이해 끄면 앱이 멈춘다", !(await listening()));
  await quitApp();
  await openApp();
  const back = await until("앱을 다시 엶", () => plugin(), 3 * 60_000).catch(() => false);
  check("앱을 종료했다가 다시 열면 돌아온다", back !== false, plugin()?.version);
}

const plistArguments = async () =>
  (
    await run("/usr/bin/plutil", [
      "-extract",
      "ProgramArguments",
      "json",
      "-o",
      "-",
      join(home, "Library", "LaunchAgents", "ai.openclaw.gateway.plist"),
    ])
  ).out;

/**
 * 앱도 깔려 있고 Gateway 는 npm 으로 돌리는 Mac — OpenClaw 의 docs/platforms/mac/switch-to-npm.md 그대로 옮긴 것. 앱의
 * `~/.openclaw/bin/openclaw` 는 남아 있다
 */
async function both(): Promise<void> {
  await prepare("0.5.1");
  await quitApp();
  await type(`${APP_CLI} uninstall --service --yes --non-interactive`);
  const slot = join(stateDir, "git-install");
  if (existsSync(slot)) renameSync(slot, join(home, ".openclaw.app-release"));
  const prefix = join(home, "npm-openclaw");
  await must("npm", ["install", "-g", "--prefix", prefix, `openclaw@${APP_VERSION}`]);
  const more = { PATH: [join(prefix, "bin"), env.PATH].join(delimiter) };
  await type("command -v openclaw; openclaw gateway install", more);
  await must("/usr/bin/open", ["-g", "-a", "OpenClaw", "--args", "--attach-only"]);
  await until("npm 의 Gateway 에 붙음", () => plugin(), 4 * 60_000);
  log(`npm 의 LaunchAgent ${await plistArguments()}`);
  check("앱의 openclaw 도 남아 있다", existsSync(appCli));
  if (!(await byLine("앱도 있고 Gateway 는 npm", { more, cli: "path" }))) return;
  await button("0.9.901", "npm Gateway 의 버튼");
  installed({ owner: null });
  await byLine("npm Gateway, 화면의 명령", { more });

  // `openclaw update` 를 거치면 `~/.openclaw/git-install` 이 npm 의 것으로 다시 생긴다
  await type("openclaw update --yes", more);
  await until("업데이트 뒤 붙음", () => plugin()?.gatewayVersion !== APP_VERSION && plugin(), 4 * 60_000);
  log(`openclaw update 뒤의 LaunchAgent ${await plistArguments()}`);
  await must(join(prefix, "bin", "openclaw"), [
    "plugins",
    "install",
    "npm:@dodok/openclaw-plugin@0.6.0",
    "--force",
    "--accept-capabilities",
  ]);
  await byLine("npm 을 업데이트한 뒤, 고르는 한 줄", {
    command: pluginUpdateScriptCommand(bed.origin),
    more,
    cli: "path",
  });
}

const scenarios: Record<string, () => Promise<void>> = {
  off,
  half,
  "npm-path": npmPath,
  "app-update": appUpdate,
  "app-hosted": appHosted,
  both,
  "node-service": nodeService,
  "old-button-open": () => oldButton(true),
  "old-button-closed": () => oldButton(false),
  line,
};

let outcome = "끝까지 돌았다";
try {
  const scenario = scenarios[SCENARIO];
  if (!scenario) throw new Error(`모르는 SCENARIO: ${SCENARIO}`);
  await scenario();
} catch (error) {
  check("끝까지 돈다", false);
  outcome = error instanceof Error ? error.message : String(error);
  await state("멈춤").catch(() => undefined);
  log(await processes());
  log(`gateway.log\n${read(join(home, "Library", "Logs", "openclaw", "gateway.log")).slice(-4_000)}`);
  await run("/usr/sbin/screencapture", ["-x", join(process.env.RUNNER_TEMP ?? work, "app.png")]);
} finally {
  await appLog(12).catch(() => undefined);
  log(`결과 [${SCENARIO}] ${outcome} — 실패 ${bed.failures()}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `${SCENARIO}: ${outcome.split("\n")[0]} — 실패 ${bed.failures()}\n`,
    );
}
process.exit(bed.failures() === 0 ? 0 : 1);
