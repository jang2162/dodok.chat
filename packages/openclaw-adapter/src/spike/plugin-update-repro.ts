/**
 * 「업데이트를 눌렀더니 Gateway 가 내려간 채 돌아오지 않는다」를 재현한다 — GitHub 의 일회용 macOS 에서만 돈다
 * (.github/workflows/plugin-update-repro.yml). 서비스를 등록하고 `~/.openclaw` 를 쓰므로 사람의 컴퓨터에서는 돌리지 않는다.
 *
 * npm 에 나간 플러그인(FROM_PLUGIN)이 하는 업데이트를 고치지 않고 그대로 지켜본다. OpenClaw 를 까는 방식(SCENARIO)만 바꾼다. 모델은 부르지 않는다.
 *
 * env: SCENARIO(release·release-newer·release-broken·stamped·owner-off·owner-on·owner-interrupted·owner-line-only·owner-on-24·app, 그리고 -fixed), OPENCLAW_VERSION
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GATEWAY_START_COMMAND,
  manualPluginUpdateCommand,
  OPENCLAW_UPDATE_COMMAND,
  type OutboundMessage,
  pluginNpmSpec,
} from "@dodok/shared";
import Fastify from "fastify";
import { Server } from "socket.io";
import { createOpenClawAdapter } from "../openclaw-adapter";
import { askOnce, startFakeModel } from "./fake-model";

if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "darwin") {
  console.error("GitHub Actions 의 일회용 macOS 에서만 돈다");
  process.exit(2);
}
const SCENARIO = process.env.SCENARIO ?? "";
const VERSION = process.env.OPENCLAW_VERSION ?? "2026.12.21";
if (!/^\d+\.\d+\.\d+$/.test(VERSION)) throw new Error("OPENCLAW_VERSION 의 꼴이 다르다");
/** release 두 조합이 처음 까는 판(여기서 `openclaw update` 로 VERSION 이 된다)과, 그 뒤에 덮어 까는 새 판 */
const OLDER = "2026.12.15";
const NEWER = SCENARIO.includes("-24") ? "2026.12.24" : "2026.12.23";
/** `-fixed` 는 이 커밋의 플러그인으로, 나머지는 npm 에 나간 것으로 */
const FIXED = SCENARIO.endsWith("-fixed");
/** 사람이 치는 순서는 npm 의 것으로 — 0.6.0 에서 이 판으로 */
const OWNER = SCENARIO.startsWith("owner");
const OWNER_TARGET = "0.7.0";
const FROM_PLUGIN = FIXED ? "0.6.901" : OWNER ? "0.6.0" : "0.5.1";
const TO_PLUGIN = FIXED ? "0.6.902" : "0.6.0";
const PORT = 18_789;
const GATEWAY_ID = "check";
/** 이만큼 돌아오지 않으면 재현된 것으로 본다. 서버의 상한은 5분이다 */
const WATCH_MS = 8 * 60_000;

const home = homedir();
const work = mkdtempSync(join(tmpdir(), "dodok-update-repro-"));
const prefix = join(home, "openclaw-under-check");
const localBin = join(home, ".local", "bin");
const stateDir = join(home, ".openclaw");
const updateLog = join(stateDir, "dodok-update", "update.log");
const lastFile = join(stateDir, "dodok-update", "last.json");
const service = `gui/${process.getuid!()}/ai.openclaw.gateway`;
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: [localBin, dirname(process.execPath), process.env.PATH].join(delimiter),
};

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function run(file: string, args: string[], cwd?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { env, cwd, timeout: 25 * 60_000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, out: `${stdout}${stderr}`.trim() });
      },
    );
  });
}
async function must(file: string, args: string[], cwd?: string): Promise<string> {
  const { code, out } = await run(file, args, cwd);
  if (code !== 0) throw new Error(`${file} ${args.slice(0, 3).join(" ")} → ${code}\n${out.slice(-4_000)}`);
  return out;
}
const openclaw = (...args: string[]) => must("openclaw", args);
async function until<T>(what: string, read: () => T | Promise<T>, ms = 120_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`기다리다 끝남: ${what}`);
    await sleep(500);
  }
}
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
/** openclaw 를 부르지 않고 launchd 에 직접 묻는다 — 지켜보는 쪽이 업데이트에 끼어들지 않게 */
async function gatewayPid(): Promise<string | undefined> {
  return /\bpid = (\d+)/.exec((await run("/bin/launchctl", ["print", service])).out)?.[1];
}
const processes = async () =>
  (await run("/bin/ps", ["-axo", "pid,ppid,etime,command"])).out
    .split("\n")
    .filter(
      (line) => /openclaw|dodok-update|\bbun\b/i.test(line) && !/plugin-update-repro|\/bin\/ps/.test(line),
    )
    .map((line) => line.slice(0, 260));

// --- 서버 노릇 --------------------------------------------------------------------------------------------------------

const bridgeToken = `dbt_${randomBytes(32).toString("base64url")}`;
const gatewayToken = randomBytes(24).toString("hex");
let served = "";
const app = Fastify({ logger: false });
app.get("/api/v1/setup/plugin.tgz", async (request, reply) => {
  if (request.headers.authorization !== `Bearer ${bridgeToken}`) return reply.status(401).send();
  return reply.type("application/gzip").send(readFileSync(served));
});
const io = new Server(app.server, { transports: ["websocket"] });
const quiet = () => undefined;
const outbox: OutboundMessage[] = [];
const model = await startFakeModel();
const adapter = createOpenClawAdapter({
  gatewaysDir: join(work, "gateways"),
  bridge: {
    io,
    serverVersion: "check",
    verifyToken: (presented) =>
      presented === bridgeToken ? { tokenId: "check", gatewayId: GATEWAY_ID } : null,
  },
  logger: { debug: quiet, info: quiet, warn: quiet, error: quiet } as Parameters<
    typeof createOpenClawAdapter
  >[0]["logger"],
  onCanonical: async (message) => {
    outbox.push(message);
    return {};
  },
});
await app.listen({ host: "127.0.0.1", port: 0 });
const bridgeUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/bridge`;
const plugin = () => adapter.gatewaySetupDetails().find((entry) => entry.id === GATEWAY_ID)?.bridge.plugin;

// --- OpenClaw 를 까는 네 가지 -----------------------------------------------------------------------------------------

const gatewayConfig = {
  gateway: { mode: "local", port: PORT, bind: "loopback", auth: { mode: "token", token: gatewayToken } },
  cron: { enabled: false },
};
async function patchConfig(value: unknown): Promise<void> {
  const file = join(work, "patch.json");
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  await openclaw("config", "patch", "--file", file);
}
const npmInstall = (version: string) =>
  must("npm", ["install", "-g", "--prefix", prefix, `openclaw@${version}`]);
const installService = () =>
  openclaw("gateway", "install", "--port", String(PORT), "--runtime", "bun", "--force");
function linkCli(target: string): void {
  mkdirSync(localBin, { recursive: true });
  symlinkSync(target, join(localBin, "openclaw"));
}

/** npm 으로 깐 뒤 `openclaw update` 를 한 번 거친 Gateway — 서비스가 `~/.openclaw/git-install` 의 판을 돌린다 */
async function release(): Promise<void> {
  await npmInstall(OLDER);
  linkCli(join(prefix, "bin", "openclaw"));
  await patchConfig(gatewayConfig);
  log(await installService());
  await until("Gateway", gatewayPid);
  await sleep(10_000);
  log((await openclaw("update", "--tag", VERSION, "--yes")).slice(-3_000));
}

/** OpenClaw.app 이 띄운 Gateway — 앱에 든 bun 으로 돈다 */
async function macApp(): Promise<void> {
  const zip = join(work, "app.zip");
  const url = `https://github.com/openclaw/openclaw/releases/download/v${VERSION}/OpenClaw-${VERSION}-arm64.zip`;
  await must("/usr/bin/curl", ["-fsSL", "--proto", "=https", "--proto-redir", "=https", "-o", zip, url]);
  await must("/usr/bin/ditto", ["-x", "-k", zip, "/Applications"]);
  const bundle = "/Applications/OpenClaw.app";
  log(await must("/usr/sbin/spctl", ["--assess", "-vv", bundle]));
  const id = await must("/usr/bin/plutil", [
    "-extract",
    "CFBundleIdentifier",
    "raw",
    join(bundle, "Contents", "Info.plist"),
  ]);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, "openclaw.json"), JSON.stringify(gatewayConfig), { mode: 0o600 });
  await must("/usr/bin/defaults", ["write", id, "openclaw.onboardingSeen", "-bool", "true"]);
  await must("/usr/bin/defaults", ["write", id, "openclaw.onboardingVersion", "-int", "8"]);
  await must("/usr/bin/defaults", ["write", id, "gatewayHosting", "service"]);
  await must("/usr/bin/defaults", ["write", id, "openclaw.connectionMode", "local"]);
  // 도는 동안 앱이 스스로 업데이트하지 않게
  await must("/usr/bin/defaults", ["write", id, "SUEnableAutomaticChecks", "-bool", "false"]);
  await must("/usr/bin/open", ["-g", bundle]);
  env.PATH = [join(stateDir, "bin"), env.PATH].join(delimiter);
  try {
    await until("앱이 띄운 Gateway", gatewayPid, 6 * 60_000);
  } finally {
    if (!(await gatewayPid())) {
      const query = [
        "show",
        "--last",
        "7m",
        "--style",
        "compact",
        "--predicate",
        'subsystem == "ai.openclaw"',
      ];
      log(`앱의 기록\n${(await run("/usr/bin/log", query)).out.slice(-12_000)}`);
      log((await run("/bin/ls", ["-la", stateDir, join(stateDir, "runtime")])).out);
    }
    await run("/usr/sbin/screencapture", ["-x", join(process.env.RUNNER_TEMP ?? work, "app.png")]);
    log((await processes()).join("\n"));
  }
}

/** 덮어 깐 새 openclaw 가 뜨지 못한다 — gateway start 가 먼저 하는 OpenClaw 의 업데이트가 실패한다 */
function breakNewer(): void {
  const root = join(prefix, "lib", "node_modules", "openclaw");
  writeFileSync(join(root, "dist", "index.js"), 'throw new Error("repro: broken build");\n');
}

/** 이 커밋의 플러그인을 판만 바꿔 싼 것 */
function stamp(version: string): string {
  const dist = fileURLToPath(new URL("../../../openclaw-plugin/dist/", import.meta.url));
  const packed = readdirSync(dist).find((name) => name.endsWith(".tgz"));
  if (!packed) throw new Error("먼저 pnpm -F @dodok/openclaw-plugin run pack:plugin");
  const dir = join(work, `pack-${version}`);
  mkdirSync(dir);
  execFileSync("tar", ["xzf", join(dist, packed), "-C", dir]);
  const manifest = join(dir, "package", "package.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version }));
  const entry = join(dir, "package", "dist", "index.js");
  const pattern = /(\bPLUGIN_VERSION\s*=\s*(?:true\s*\?\s*)?")[^"]*"/;
  writeFileSync(entry, readFileSync(entry, "utf8").replace(pattern, `$1${version}"`));
  const out = join(work, `plugin-${version}.tgz`);
  execFileSync("tar", ["czf", out, "-C", dir, "package"]);
  return out;
}

// --- 지켜보기 ---------------------------------------------------------------------------------------------------------

async function describe(): Promise<void> {
  log(`openclaw → ${(await run("/usr/bin/which", ["-a", "openclaw"])).out.replaceAll("\n", ", ")}`);
  log((await run("openclaw", ["--version"])).out);
  const slot = join(stateDir, "git-install", "openclaw");
  const slotStat = lstatSync(slot, { throwIfNoEntry: false });
  log(`git-install/openclaw → ${slotStat ? realpathSync(slot) : "없음"}`);
  const plist = join(home, "Library", "LaunchAgents", "ai.openclaw.gateway.plist");
  log((await run("/usr/bin/plutil", ["-extract", "ProgramArguments", "json", "-o", "-", plist])).out);
}

/** 업데이트를 시키고, Gateway 가 언제 내려가고 언제 돌아오는지와 그동안 도는 명령을 남긴다 */
async function watch(): Promise<string> {
  const before = await gatewayPid();
  const sha256 = createHash("sha256").update(readFileSync(served)).digest("hex");
  for (let attempt = 1; ; attempt += 1) {
    const answer = await adapter.updatePlugin(GATEWAY_ID, { sha256 });
    log(`plugin.update 답 ${JSON.stringify(answer)}`);
    if (answer.ok && answer.data.ok) break;
    if (attempt === 5) return "업데이트가 시작되지 않았다";
    await sleep(3_000);
  }
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  let down: number | undefined;
  let back: number | undefined;
  let shown = 0;
  let nextLook = 30;
  while (Date.now() - started < WATCH_MS) {
    const pid = await gatewayPid();
    if (down === undefined && pid !== before) {
      down = seconds();
      log(`+${down}s Gateway 가 내려갔다`);
    }
    if (down !== undefined && back === undefined && pid !== undefined && pid !== before) {
      back = seconds();
      log(`+${back}s Gateway 가 다시 떴다(pid ${pid})`);
    }
    const text = read(updateLog);
    if (text.length > shown) {
      log(`+${seconds()}s update.log\n${text.slice(shown)}`);
      shown = text.length;
    }
    if (plugin()?.version === TO_PLUGIN)
      return `됐다 — ${down}초에 내려가 ${back}초에 떴고 ${seconds()}초에 붙었다`;
    if (seconds() >= nextLook) {
      nextLook += 60;
      log(`+${seconds()}s 도는 것\n${(await processes()).join("\n")}`);
    }
    await sleep(1_000);
  }
  // 멈춘 자리 — 업데이트 스크립트의 맨 끝 자식이 무엇을 기다리는지
  const rows = (await processes()).map((line) => line.trim().split(/\s+/));
  const scriptPid = rows.find((row) => row.slice(3).join(" ").includes("dodok-update/update.sh"))?.[0];
  let leaf = scriptPid;
  for (let next = leaf; next; next = rows.find((row) => row[1] === leaf)?.[0]) leaf = next;
  if (leaf) log((await run("/usr/bin/sample", [leaf, "3", "-mayDie"])).out.slice(0, 8_000));
  return `돌아오지 않았다 — ${down ?? "?"}초에 내려가 ${back === undefined ? "8분 동안 꺼져 있다" : `${back}초에 떴지만 플러그인이 붙지 않았다`}`;
}

const listening = () =>
  new Promise<boolean>((resolve) => {
    const socket = connect(PORT, "127.0.0.1", () => resolve(true));
    socket.once("error", () => resolve(false));
    socket.once("connect", () => socket.destroy());
  });

/** 꺼진 Gateway 를 openclaw 를 거치지 않고 켠다 — 사람에게 알려 줄 한 줄이 정말 되는지 */
async function revive(): Promise<void> {
  if (await gatewayPid()) {
    const first = await run("openclaw", ["gateway", "stop", "--force"]);
    log(`되살리기 준비: stop → ${first.code} ${first.out.slice(-200)}`);
  }
  const again = await run("openclaw", ["gateway", "stop", "--force"]);
  log(`이미 꺼진 채 stop → ${again.code} ${again.out.slice(-300)}`);
  const disabled = (await run("/bin/launchctl", ["print-disabled", service.split("/ai.")[0]!])).out;
  log(
    `disable 여부: ${
      disabled
        .split("\n")
        .filter((line) => line.includes("openclaw"))
        .join(" ") || "없음"
    }`,
  );
  if (SCENARIO === "app") {
    await sleep(60_000);
    log(`앱이 켜 둔 채 60초 — Gateway ${(await gatewayPid()) ? "가 다시 떴다(앱이 켰다)" : "는 꺼진 채다"}`);
    if (await gatewayPid()) return;
  }
  const began = Date.now();
  const line = "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.openclaw.gateway.plist";
  const { code, out } = await run("/bin/bash", ["-c", line]);
  const ok = await until("되살아남", listening, 120_000).catch(() => false);
  log(
    `되살리기 [${SCENARIO}] ${line} → ${code} ${out} / 포트 ${ok ? `${Math.round((Date.now() - began) / 1000)}초에 열림` : "열리지 않음"}`,
  );
  if (ok) {
    const back = await until("플러그인이 붙음", () => plugin()?.version, 60_000).catch(() => "붙지 않음");
    log(
      `되살린 뒤 플러그인 ${back}, Gateway ${(await run("openclaw", ["gateway", "status", "--no-probe"])).out.slice(0, 600)}`,
    );
  }
}

const configVersion = () =>
  /"lastTouchedVersion":\s*"([^"]+)"/.exec(read(join(stateDir, "openclaw.json")))?.[1] ?? "없음";

/**
 * 더 새 openclaw 가 설정을 써서 옛 Gateway 가 시작을 거부하는 상태를 만들고, 사람이 할 수 있는 명령으로 되살아나는지 본다. 옛 스크립트가 하던
 * 순서 그대로다(내리고, PATH 의 openclaw 로 설치)
 */
async function stamped(): Promise<string> {
  log(`설정을 쓴 버전 ${configVersion()}`);
  await openclaw("gateway", "stop", "--force");
  await openclaw("plugins", "install", served, "--force", "--accept-capabilities");
  log(`PATH 의 openclaw 로 설치한 뒤 설정을 쓴 버전 ${configVersion()}`);
  const plist = join(home, "Library", "LaunchAgents", "ai.openclaw.gateway.plist");
  await must("/bin/launchctl", ["bootstrap", service.slice(0, service.lastIndexOf("/")), plist]);
  const alone = await until("포트", listening, 60_000).catch(() => false);
  log(`서비스만 켬 → ${alone ? "떴다" : "60초 동안 뜨지 않았다"}`);
  if (alone) return "됐다 — 도장이 찍혀도 떴다";
  for (const args of [
    ["gateway", "start"],
    ["gateway", "install", "--force"],
  ]) {
    const began = Date.now();
    const { code, out } = await run("openclaw", args);
    const up = await until("포트", listening, 90_000).catch(() => false);
    const took = `${Math.round((Date.now() - began) / 1000)}초`;
    log(
      `openclaw ${args.join(" ")} → ${code}, ${up ? "떴다" : "뜨지 않았다"}(${took})\n${out.slice(-1_500)}`,
    );
    if (up) {
      const version = await until("플러그인이 붙음", () => plugin()?.version, 90_000).catch(
        () => "붙지 않음",
      );
      return `됐다 — openclaw ${args.join(" ")} 로 ${took} 만에 되살아났다, 플러그인 ${version}`;
    }
  }
  return "돌아오지 않았다 — 두 명령 모두 듣지 않았다";
}

/**
 * 사람이 터미널에서 한 번 할 순서 — docs/guides/docker-deploy.md 와 화면이 보이는 것과 같아야 한다. 어느 상태에서 시작해도 새 플러그인으로 붙고,
 * 그다음 버튼 업데이트가 된다. `owner-off` 는 더 새 openclaw 가 설정을 써서 Gateway 가 시작을 거부하는 상태, `owner-on` 은 떠 있고 PATH 의
 * openclaw 만 더 새 상태에서, `owner-interrupted` 는 거기서 OpenClaw 의 업데이트를 도중에 끊은 뒤 시작해, 꺼진 채 남으면 되살아나는지 본다. `owner-line-only` 는
 * `owner-on` 과 같은 상태에서 화면이 보이는 한 줄만 친다 — 화면은 PATH 의 openclaw 가 더 새 판인지 모른다
 */
async function owner(): Promise<string> {
  /** 터미널에서 치는 것처럼 — `limitMs` 가 지나면 Ctrl+C 처럼 묶음 전체에 SIGINT 를 보낸다 */
  const step = async (line: string, limitMs = 15 * 60_000, extra: NodeJS.ProcessEnv = {}) => {
    const began = Date.now();
    const child = spawn("/bin/zsh", ["-f", "-c", line], {
      env: { ...env, ...extra },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // 이미 끝났다
      }
    };
    const timers = [
      setTimeout(() => kill("SIGINT"), limitMs),
      setTimeout(() => kill("SIGKILL"), limitMs + 20_000),
    ];
    const code = await new Promise<number | string>((resolve) =>
      child.on("exit", (exit, signal) => resolve(exit ?? signal ?? "?")),
    );
    for (const timer of timers) clearTimeout(timer);
    await sleep(500);
    log(
      `$ ${line}\n→ ${code}, ${Math.round((Date.now() - began) / 1000)}초, 포트 ${await listening()}, 설정을 쓴 버전 ${configVersion()}\n${out.trim().slice(-2_500)}`,
    );
  };
  if (SCENARIO === "owner-off") {
    await openclaw("gateway", "stop", "--force");
    await openclaw("plugins", "install", served, "--force", "--accept-capabilities");
    const plist = join(home, "Library", "LaunchAgents", "ai.openclaw.gateway.plist");
    await must("/bin/launchctl", ["bootstrap", service.slice(0, service.lastIndexOf("/")), plist]);
    await sleep(20_000);
    log(`시작 상태 — 포트 ${await listening()}, 설정을 쓴 버전 ${configVersion()}`);
  } else if (SCENARIO === "owner-interrupted") {
    log("먼저, 네트워크가 안 돼 끝나지 않는 업데이트를 사람이 Ctrl+C 로 끊는다");
    await step(OPENCLAW_UPDATE_COMMAND, 100_000, { npm_config_registry: "http://127.0.0.1:9/" });
    check("끊어도 Gateway 는 떠 있다", await listening());
  }
  log(`npm 의 openclaw latest ${(await run("npm", ["view", "openclaw", "dist-tags.latest"])).out}`);
  const began = Date.now();
  if (SCENARIO !== "owner-line-only") await step(OPENCLAW_UPDATE_COMMAND);
  await until("첫 줄 뒤에 붙음", () => plugin(), 60_000).catch(() => undefined);
  log(
    `첫 줄 뒤 — ${(await run("openclaw", ["--version"])).out.split("\n")[0]} / 붙은 Gateway ${plugin()?.gatewayVersion}`,
  );
  if (SCENARIO === "owner-interrupted") check("업데이트가 거부돼도 Gateway 는 떠 있다", await listening());
  await step(manualPluginUpdateCommand(pluginNpmSpec(OWNER_TARGET)));
  if (SCENARIO === "owner-interrupted") {
    // 끊은 뒤에도 업데이트 프로세스가 살아 잠금을 쥐면 stop 은 되고 start 는 거부된다. 컴퓨터를 다시 시작한 것처럼 그 프로세스를 없앤다
    const lock = join(stateDir, "git-install", "releases", ".update.lock");
    const owner = Number((JSON.parse(read(lock) || "{}") as { pid?: number }).pid ?? 0);
    const rows = (await run("ps", ["-axo", "pid=,ppid=,etime=,command="])).out
      .split("\n")
      .map((row) => row.trim());
    const tree = new Set([owner]);
    for (let size = 0; size !== tree.size;) {
      size = tree.size;
      for (const row of rows) {
        const [pid, ppid] = row.split(/\s+/).map(Number);
        if (pid && ppid && tree.has(ppid)) tree.add(pid);
      }
    }
    const left = rows.filter((row) => tree.has(Number(row.split(/\s+/)[0])));
    log(
      `Gateway 포트 ${await listening()}, 살아남은 업데이트 ${owner}\n${left.map((row) => row.slice(0, 240)).join("\n")}`,
    );
    if (left.length > 0) {
      for (const pid of tree) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // 그새 끝났다
        }
      }
      await sleep(1_000);
      await step(GATEWAY_START_COMMAND);
    }
  }
  await until("새 플러그인이 붙음", () => plugin()?.version === OWNER_TARGET, 5 * 60_000);
  log(
    `둘째 줄 뒤 — 모두 ${Math.round((Date.now() - began) / 1000)}초, ${(await run("openclaw", ["--version"])).out.split("\n")[0]} / 붙은 Gateway ${plugin()?.gatewayVersion}, 플러그인 ${plugin()?.version}`,
  );
  await answers("둘째 줄 뒤");
  served = stamp("0.7.901");
  const sha256 = createHash("sha256").update(readFileSync(served)).digest("hex");
  log(`버튼 업데이트 ${JSON.stringify(await adapter.updatePlugin(GATEWAY_ID, { sha256 }))}`);
  await until("버튼으로 올라감", () => plugin()?.version === "0.7.901", 5 * 60_000);
  await answers("버튼 뒤");
  return `됐다 — npm 의 ${OWNER_TARGET} 으로 붙어 답했고, 버튼 업데이트 뒤에도 답했다(Gateway ${plugin()?.gatewayVersion})`;
}
async function answers(when: string): Promise<void> {
  await until("Gateway WS", () => adapter.gatewaySetupDetails()[0]?.gateway.state === "connected", 60_000);
  const answer = await askOnce(adapter, GATEWAY_ID, outbox);
  log(`${when} 답 ${JSON.stringify(answer)}, 모델 ${model.calls()}번`);
  if (!answer.ok) throw new Error(`${when} 에이전트가 답하지 않는다`);
}
function check(name: string, ok: boolean): void {
  log(`${ok ? "PASS" : "FAIL"} ${name}`);
}

let outcome = "준비하다 멈춤";
try {
  const scenarios: Record<string, () => Promise<void>> = {
    release,
    "release-newer": release,
    "release-broken": release,
    stamped: release,
    "owner-off": release,
    "owner-on": release,
    "owner-on-24": release,
    "owner-interrupted": release,
    "owner-line-only": release,
    "stamped-fixed": release,
    "release-newer-fixed": release,
    "release-broken-fixed": release,
    app: macApp,
  };
  const prepare = scenarios[SCENARIO];
  if (!prepare) throw new Error(`모르는 SCENARIO: ${SCENARIO}`);
  await prepare();
  await until("Gateway", gatewayPid);
  await openclaw(
    "plugins",
    "install",
    FIXED ? stamp(FROM_PLUGIN) : `npm:@dodok/openclaw-plugin@${FROM_PLUGIN}`,
    "--force",
    "--accept-capabilities",
  );
  await patchConfig(model.config);
  await patchConfig({ channels: { dodok: { accounts: { default: { bridgeUrl, token: bridgeToken } } } } });
  await openclaw("gateway", "restart");
  adapter.upsertGateway({
    id: GATEWAY_ID,
    name: "check",
    url: `ws://127.0.0.1:${PORT}`,
    token: gatewayToken,
    enabled: true,
  });
  await adapter.connect();
  await until(`플러그인 ${FROM_PLUGIN} 이 붙음`, () => plugin()?.version === FROM_PLUGIN);
  if (/newer|broken|stamped|owner/.test(SCENARIO)) await npmInstall(NEWER);
  if (SCENARIO.includes("broken")) breakNewer();
  await describe();
  if (FIXED) served = stamp(TO_PLUGIN);
  else {
    await must("npm", ["pack", `@dodok/openclaw-plugin@${TO_PLUGIN}`, "--pack-destination", work]);
    served = join(work, `dodok-openclaw-plugin-${TO_PLUGIN}.tgz`);
  }
  if (SCENARIO === "stamped-fixed") {
    await openclaw("config", "set", "cron.enabled", "false");
    log(`설정을 쓴 버전 ${configVersion()}`);
  }
  outcome = SCENARIO.startsWith("owner")
    ? await owner()
    : SCENARIO === "stamped"
      ? await stamped()
      : await watch();
  log(`결과 [${SCENARIO}] ${outcome}`);
  if (!/^(stamped|owner)/.test(SCENARIO)) await revive();
} catch (error) {
  outcome = `${outcome}: ${error instanceof Error ? error.message : String(error)}`;
} finally {
  log(`결과 [${SCENARIO}] ${outcome}`);
  log(`last.json ${read(lastFile)}`);
  log(`update.log\n${read(updateLog)}`);
  const logs = join(home, "Library", "Logs", "openclaw");
  if (existsSync(logs))
    for (const name of readdirSync(logs)) log(`${name}\n${read(join(logs, name)).slice(-6_000)}`);
  log((await run("/bin/launchctl", ["print", service])).out.slice(0, 3_000));
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${SCENARIO}: ${outcome.split("\n")[0]}\n`);
}
// 재현이 목적이라 결과가 무엇이든 끝까지 돌았으면 성공이다. 준비에서 멈춘 것만 실패로 둔다
process.exit(outcome.startsWith("준비") ? 1 : 0);
