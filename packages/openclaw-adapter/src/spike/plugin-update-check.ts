/**
 * 플러그인 원격 업데이트를 진짜 OpenClaw 서비스(launchd·systemd) 위에서 확인한다 — GitHub 의 일회용 러너에서만 돈다
 * (.github/workflows/plugin-update-check.yml). 서비스를 등록하고 `~/.openclaw` 를 쓰므로 사람의 컴퓨터에서는 돌리지 않는다.
 *
 * 브리지와 Gateway 연결은 서버가 쓰는 어댑터 그대로이고, 새 플러그인은 이 커밋의 빌드에 판만 바꿔 넣은 것(0.5.901·0.5.902)이다. 모델은 부르지 않는다.
 *
 * env: OPENCLAW_VERSION(필수), GATEWAY_RUNTIME(node·bun)
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { manualPluginUpdateCommand, type OutboundMessage } from "@dodok/shared";
import Fastify from "fastify";
import { Server } from "socket.io";
import { createOpenClawAdapter } from "../openclaw-adapter";
import { askOnce, startFakeModel } from "./fake-model";

if (process.env.GITHUB_ACTIONS !== "true") {
  console.error(
    "GitHub Actions 의 일회용 러너에서만 돈다 — 이 스크립트는 OS 서비스를 등록하고 ~/.openclaw 를 쓴다",
  );
  process.exit(2);
}
const VERSION = process.env.OPENCLAW_VERSION ?? "";
if (!/^\d+\.\d+\.\d+$/.test(VERSION)) throw new Error("OPENCLAW_VERSION 이 필요하다(예: 2026.12.21)");
const RUNTIME = process.env.GATEWAY_RUNTIME || "node";
const mac = process.platform === "darwin";
/** 주인이 쓰던 판과, 고치기 전 마지막 판 */
const OWNER_VERSION = "0.1.1";
const LAST_OLD_VERSION = "0.5.0";
const PORT = 18_789;
const GATEWAY_ID = "check";
const JOB_PREFIX = "chat.dodok.plugin-update.";

const work = mkdtempSync(join(tmpdir(), "dodok-update-check-"));
// 임시 폴더에 깔면 OpenClaw 가 서비스 정의를 고쳐야 할 것으로 본다
const prefix = join(homedir(), "openclaw-under-check");
const localBin = join(homedir(), ".local", "bin");
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: [localBin, dirname(process.execPath), process.env.PATH].join(delimiter),
};
const stateDir = join(homedir(), ".openclaw");
const updateDir = join(stateDir, "dodok-update");
const updateLog = join(updateDir, "update.log");
const lastFile = join(updateDir, "last.json");

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 브리지가 같은 프로세스에 있으므로 이벤트 루프를 막지 않는다 */
function run(file: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}
async function must(file: string, args: string[]): Promise<string> {
  const { code, out } = await run(file, args);
  if (code !== 0) throw new Error(`${file} ${args.slice(0, 3).join(" ")} → ${code}\n${out}`);
  return out;
}
const openclaw = (...args: string[]) => must("openclaw", args);

async function until<T>(what: string, read: () => T | Promise<T>, ms = 90_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`기다리다 끝남: ${what}`);
    await sleep(250);
  }
}

let failures = 0;
function check(name: string, ok: boolean, detail: unknown = ""): void {
  if (!ok) failures += 1;
  log(`${ok ? "PASS" : "FAIL"} ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`);
}

// --- 꾸러미 -----------------------------------------------------------------------------------------------------------

/** 이 커밋의 빌드를 풀어 판만 바꿔 다시 싼다. broken 이면 매니페스트를 깨뜨려 설치가 실패하게 한다 */
function stamp(source: string, version: string, broken = false): string {
  const dir = join(work, `pack-${version}${broken ? "-broken" : ""}`);
  mkdirSync(dir);
  execFileSync("tar", ["xzf", source, "-C", dir]);
  const root = join(dir, "package");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  const entry = join(root, "dist", "index.js");
  const pattern = /(\bPLUGIN_VERSION\s*=\s*(?:true\s*\?\s*)?")[^"]*"/;
  const bundle = readFileSync(entry, "utf8");
  if (!pattern.test(bundle)) throw new Error("번들에서 PLUGIN_VERSION 을 찾지 못했다");
  writeFileSync(entry, bundle.replace(pattern, `$1${version}"`));
  writeFileSync(join(root, "package.json"), JSON.stringify({ ...pkg, version }, null, 2));
  if (broken) writeFileSync(join(root, "openclaw.plugin.json"), "{ broken");
  const out = join(work, `plugin-${version}${broken ? "-broken" : ""}.tgz`);
  execFileSync("tar", ["czf", out, "-C", dir, "package"]);
  return out;
}

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const pluginDir = join(repo, "packages", "openclaw-plugin");
const packed = readdirSync(join(pluginDir, "dist")).find((name) => name.endsWith(".tgz"));
if (!packed) throw new Error("먼저 pnpm -F @dodok/openclaw-plugin run pack:plugin");
const source = join(pluginDir, "dist", packed);
const NEW_A = { version: "0.5.901", tgz: stamp(source, "0.5.901") };
const NEW_B = { version: "0.5.902", tgz: stamp(source, "0.5.902") };
const BROKEN = stamp(source, "0.5.903", true);

// --- 서버 노릇 --------------------------------------------------------------------------------------------------------

const bridgeToken = `dbt_${randomBytes(32).toString("base64url")}`;
const gatewayToken = randomBytes(24).toString("hex");
let served = NEW_A.tgz;
const app = Fastify({ logger: false });
app.get("/api/v1/setup/plugin.tgz", async (request, reply) => {
  if (request.headers.authorization !== `Bearer ${bridgeToken}`) return reply.status(401).send();
  return reply.type("application/gzip").send(readFileSync(served));
});
const io = new Server(app.server, { transports: ["websocket"] });
const outbox: OutboundMessage[] = [];
const model = await startFakeModel();
const quiet = { debug: () => undefined, info: () => undefined };
const adapter = createOpenClawAdapter({
  gatewaysDir: join(work, "gateways"),
  bridge: {
    io,
    serverVersion: "check",
    verifyToken: (presented) =>
      presented === bridgeToken ? { tokenId: "check", gatewayId: GATEWAY_ID } : null,
  },
  logger: {
    ...quiet,
    warn: (...args: unknown[]) => log(`adapter ${JSON.stringify(args.at(-1))}`),
    error: (...args: unknown[]) => log(`adapter ${JSON.stringify(args.at(-1))}`),
  } as Parameters<typeof createOpenClawAdapter>[0]["logger"],
  onCanonical: async (message) => {
    outbox.push(message);
    return {};
  },
});
adapter.upsertGateway({
  id: GATEWAY_ID,
  name: "check",
  url: `ws://127.0.0.1:${PORT}`,
  token: gatewayToken,
  enabled: true,
});
await app.listen({ host: "127.0.0.1", port: 0 });
const bridgeUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/bridge`;

const detail = () => adapter.gatewaySetupDetails().find((entry) => entry.id === GATEWAY_ID)!;
const plugin = () => detail().bridge.plugin;

/** 서비스가 띄운 Gateway 의 pid — 내려가 있으면 undefined */
async function gatewayPid(): Promise<number | undefined> {
  const { out } = await run("openclaw", ["gateway", "status", "--json", "--no-probe"]);
  try {
    const status = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)) as {
      service?: { runtime?: { pid?: number } };
    };
    return status.service?.runtime?.pid;
  } catch {
    return undefined;
  }
}
const jobs = async () =>
  mac
    ? (await run("/bin/launchctl", ["list"])).out.split("\n").filter((line) => line.includes(JOB_PREFIX))
    : [];
const readLast = () =>
  existsSync(lastFile)
    ? (JSON.parse(readFileSync(lastFile, "utf8")) as { ok: boolean; at: string; message?: string })
    : null;
const readLog = () => (existsSync(updateLog) ? readFileSync(updateLog, "utf8") : "");
const leftovers = () =>
  existsSync(updateDir)
    ? readdirSync(updateDir).filter(
        (name) => !["last.json", "update.log", "update.log.from", "update.sh", "guard.sh"].includes(name),
      )
    : [];

/** 원격 업데이트를 보낸다. 느린 러너에서는 `gateway status` 상한(5초)에 걸릴 수 있어 그 답이면 다시 한다 */
async function update(tgz: string): Promise<void> {
  served = tgz;
  const sha256 = createHash("sha256").update(readFileSync(tgz)).digest("hex");
  for (let attempt = 1; ; attempt += 1) {
    const answer = await adapter.updatePlugin(GATEWAY_ID, { sha256 });
    log(`plugin.update 답 ${JSON.stringify(answer)}`);
    if (answer.ok && answer.data.ok) return;
    if (attempt === 5) throw new Error("업데이트가 시작되지 않았다");
    await sleep(3_000);
  }
}
const settled = async () => {
  await until(
    "업데이트 작업과 파일이 사라짐",
    async () => leftovers().length === 0 && (await jobs()).length === 0,
    30_000,
  ).catch(() => undefined);
  return { files: leftovers(), jobs: await jobs() };
};
const isClean = (left: { files: string[]; jobs: string[] }) => left.files.length + left.jobs.length === 0;

// --- 확인 -------------------------------------------------------------------------------------------------------------

/** 이번 결과를 실은 플러그인이 붙어 있는가 — 끊긴 동안은 아니다 */
const fresh = (previous: string | undefined) => {
  const at = plugin()?.lastUpdate?.at;
  return at !== undefined && at !== previous;
};
/** OpenClaw 의 플러그인 잠금 — 살아 있을 때만. 떠 있는 Gateway 도 1초쯤씩 쥔다 */
type Lease = Record<string, string | number | null>;
const leaseDb = <T>(readOnly: boolean, use: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"), { readOnly });
  try {
    return use(db);
  } finally {
    db.close();
  }
};
function heldLease(): Lease | undefined {
  const row = leaseDb(true, (db) =>
    db
      .prepare("select * from state_leases where scope = 'core:plugin-lifecycle' and lease_key = 'global'")
      .get(),
  ) as Lease | undefined;
  return row !== undefined && Number(row.expires_at) > Date.now() ? row : undefined;
}
/** 앞에서 본 잠금을 5분 더 살아 있는 것으로 되돌려 놓는다 — 다른 플러그인 작업이 도는 것과 같은 상태 */
function putLease(row: Lease): void {
  const next: Lease = { ...row, expires_at: Date.now() + 5 * 60_000 };
  const columns = Object.keys(next);
  leaseDb(false, (db) =>
    db
      .prepare(
        `insert or replace into state_leases (${columns.join(", ")}) values (${columns.map(() => "?").join(", ")})`,
      )
      .run(...Object.values(next)),
  );
}
const dropLease = () =>
  leaseDb(false, (db) =>
    db.exec("delete from state_leases where scope = 'core:plugin-lifecycle' and lease_key = 'global'"),
  );
const noLease = () => until("플러그인 잠금이 풀림", () => heldLease() === undefined, 330_000);

/** 설치 단계에 들어선 횟수를 세려고 — update() 뒤에 한 번 늘어난다 */
let installMark = 0;
const installs = () => installMark;

async function main(): Promise<void> {
  log(`준비 — openclaw ${VERSION}, runtime ${RUNTIME}, ${process.platform}`);
  await must("npm", ["install", "-g", "--prefix", prefix, `openclaw@${VERSION}`]);
  mkdirSync(localBin, { recursive: true });
  const real = join(prefix, "bin", "openclaw");
  const shim = join(localBin, "openclaw");
  rmSync(shim, { force: true });
  symlinkSync(real, shim);
  log(await openclaw("--version"));
  const patch = join(work, "patch.json");
  writeFileSync(
    patch,
    JSON.stringify({
      gateway: { mode: "local", port: PORT, bind: "loopback", auth: { mode: "token", token: gatewayToken } },
      cron: { enabled: false },
      ...model.config,
    }),
    { mode: 0o600 },
  );
  await openclaw("config", "patch", "--file", patch);
  await must("npm", ["pack", `@dodok/openclaw-plugin@${OWNER_VERSION}`, "--pack-destination", work]);
  await openclaw(
    "plugins",
    "install",
    join(work, `dodok-openclaw-plugin-${OWNER_VERSION}.tgz`),
    "--force",
    "--accept-capabilities",
  );
  writeFileSync(
    patch,
    JSON.stringify({ channels: { dodok: { accounts: { default: { bridgeUrl, token: bridgeToken } } } } }),
    { mode: 0o600 },
  );
  await openclaw("config", "patch", "--file", patch);
  rmSync(patch);
  log(await openclaw("gateway", "install", "--port", String(PORT), "--runtime", RUNTIME, "--force"));
  await adapter.connect();
  await until(`플러그인 ${OWNER_VERSION} 이 붙음`, () => plugin()?.version === OWNER_VERSION);
  await until("Gateway WS", async () => {
    const pairing = detail().gateway.pairing;
    if (pairing?.requestId) await run("openclaw", ["devices", "approve", pairing.requestId]);
    return detail().gateway.state === "connected";
  });

  log("1. 옛 플러그인 — 서버가 미리 안다, 그리고 실제로 실패한다(고장 재현)");
  check(
    "원격 업데이트 지원",
    plugin()?.remoteUpdate === (mac ? "unsupported" : "on"),
    plugin()?.remoteUpdate,
  );
  if (mac) {
    const pid = await gatewayPid();
    await update(NEW_A.tgz);
    const last = await until("옛 스크립트의 결과", readLast, 60_000);
    check("주인의 고장과 같다", !last.ok && readLog().includes("from inside the same launchd service"), last);
    check("Gateway 는 그대로", pid !== undefined && (await gatewayPid()) === pid, pid);
    await sleep(3_000);
    check("옛 플러그인은 실패를 알리지 않는다", plugin()?.lastUpdate === null, plugin()?.lastUpdate);
  }

  log("2. 화면에 보이는 명령(apps/web RemoteUpdate.tsx pluginUpdateCommand 와 같은 줄)");
  const manual = manualPluginUpdateCommand;
  log(await must("bash", ["-c", manual(`npm:@dodok/openclaw-plugin@${LAST_OLD_VERSION}`)]));
  await until(`플러그인 ${LAST_OLD_VERSION}`, () => plugin()?.version === LAST_OLD_VERSION);
  check("npm 판으로 올라감", true, plugin()?.version);
  await must("bash", ["-c", manual(`'${NEW_A.tgz}'`)]);
  await until(`플러그인 ${NEW_A.version}`, () => plugin()?.version === NEW_A.version);
  check("새 플러그인은 원격 업데이트를 한다", plugin()?.remoteUpdate === "on", plugin()?.remoteUpdate);

  log("3. 새 플러그인의 원격 업데이트");
  let pid = await gatewayPid();
  await update(NEW_B.tgz);
  await until(`플러그인 ${NEW_B.version}`, () => plugin()?.version === NEW_B.version);
  check("결과가 hello 로 온다", plugin()?.lastUpdate?.ok === true, plugin()?.lastUpdate);
  check("Gateway 가 다시 시작됐다", (await gatewayPid()) !== pid);
  let left = await settled();
  check("작업과 파일이 남지 않는다", isClean(left), left);

  await until("Gateway WS", () => detail().gateway.state === "connected");
  const answer = await askOnce(adapter, GATEWAY_ID, outbox);
  check("에이전트가 답한다(가짜 모델)", answer.ok, { ...answer, model: model.calls() });

  log("4. 설치 실패 — 옛 플러그인으로 다시 올라온다");
  pid = await gatewayPid();
  let previous = plugin()?.lastUpdate?.at;
  await update(BROKEN);
  await until("실패 결과", () => plugin()?.lastUpdate && plugin()?.lastUpdate?.at !== previous);
  check("실패를 알린다", plugin()?.lastUpdate?.ok === false, plugin()?.lastUpdate);
  check("옛 플러그인 그대로", plugin()?.version === NEW_B.version, plugin()?.version);
  const after = await gatewayPid();
  check("Gateway 가 다시 떠 있다", after !== undefined && after !== pid, after);
  left = await settled();
  check("작업과 파일이 남지 않는다", isClean(left), left);

  log("5. 내리기 전에 걸리는 문제 — Gateway 를 건드리지 않고 지금의 연결로 곧바로 알린다");
  const extensions = join(stateDir, "extensions");
  previous = plugin()?.lastUpdate?.at;
  const connectedAt = plugin()?.connectedAt;
  chmodSync(extensions, 0o500);
  await update(NEW_A.tgz);
  const asked = Date.now();
  await until("실패 결과", () => fresh(previous));
  chmodSync(extensions, 0o755);
  check("실패를 알린다", plugin()?.lastUpdate?.ok === false, plugin()?.lastUpdate);
  check("연결을 끊지 않았다", plugin()?.connectedAt === connectedAt, `${Date.now() - asked}ms`);
  check("Gateway 는 그대로", (await gatewayPid()) === after);
  left = await settled();
  check("작업과 파일이 남지 않는다", isClean(left), left);

  const downMarker = join(updateDir, "gateway-down");
  const script = async () => {
    const rows = (await run("ps", ["-axo", "pid=,ppid=,command="])).out.split("\n").map((row) => row.trim());
    const parent = rows.find(
      (row) => /bash \S*dodok-update\/update\.sh$/.test(row) && !row.includes("systemd-run"),
    );
    const pid = parent?.split(/\s+/)[0];
    return { pid, children: rows.filter((row) => row.split(/\s+/)[1] === pid) };
  };
  const old = plugin()?.version;

  log("6. 내린 직후 스크립트가 SIGKILL 로 죽는다 — 지킴이가 켠다");
  previous = plugin()?.lastUpdate?.at;
  await update(NEW_A.tgz);
  await until("내리기 시작", () => existsSync(downMarker));
  await until("Gateway 가 내려감", async () => (await gatewayPid()) === undefined, 60_000);
  let killed = await script();
  if (!killed.pid) throw new Error("업데이트 스크립트를 찾지 못했다");
  process.kill(Number(killed.pid), "SIGKILL");
  for (const child of killed.children) {
    try {
      process.kill(Number(child.split(/\s+/)[0]), "SIGKILL");
    } catch {
      // 목록을 읽은 뒤에 이미 끝난 명령
    }
  }
  let since = Date.now();
  await until("다시 붙음", () => fresh(previous), 120_000);
  check("지킴이가 켰다", (await gatewayPid()) !== undefined, `${Math.round((Date.now() - since) / 1000)}초`);
  check("중단을 알린다", plugin()?.lastUpdate?.ok === false, plugin()?.lastUpdate);
  left = await settled();
  check("지킴이도 남지 않는다", isClean(left), left);

  log("7. 설치가 멈춘다 — 상한 뒤에 옛 플러그인으로 켠다");
  await noLease();
  previous = plugin()?.lastUpdate?.at;
  installMark = readLog().split("openclaw plugins install").length;
  await update(NEW_A.tgz);
  await until("설치 시작", () => readLog().split("openclaw plugins install").length > installs(), 90_000);
  // 잠금을 쥔 채 멈추게 한다 — Gateway 는 내려가 있으니 쥔 것은 이 설치다
  const lease = await until("설치가 잠금을 쥠", heldLease, 60_000);
  killed = await until("설치 명령", async () => {
    const now = await script();
    return now.children.some((row) => !row.includes("sleep")) ? now : null;
  });
  for (const row of killed.children)
    if (!row.includes("sleep")) process.kill(Number(row.split(/\s+/)[0]), "SIGSTOP");
  since = Date.now();
  await until("다시 붙음", () => fresh(previous), 240_000);
  check("상한 뒤에 켰다", (await gatewayPid()) !== undefined, `${Math.round((Date.now() - since) / 1000)}초`);
  check(
    "까닭을 알린다",
    /초 안에 끝나지 않았습니다/.test(plugin()?.lastUpdate?.message ?? ""),
    plugin()?.lastUpdate,
  );
  check("옛 플러그인 그대로", plugin()?.version === old, plugin()?.version);
  left = await settled();
  check("작업과 파일이 남지 않는다", isClean(left), left);

  log("7-2. 다른 플러그인 작업이 잠금을 쥔 동안 누른다 — Gateway 를 내리지 않고 거절한다");
  log(`끊긴 설치가 남긴 잠금: ${JSON.stringify(heldLease()?.expires_at ?? "없음")}`);
  const pidBefore = await gatewayPid();
  putLease(lease);
  previous = plugin()?.lastUpdate?.at;
  await update(NEW_A.tgz);
  await until("거절", () => fresh(previous));
  check(
    "잠금을 알린다",
    /다른 플러그인 작업.*분 뒤에/.test(plugin()?.lastUpdate?.message ?? ""),
    plugin()?.lastUpdate,
  );
  check("Gateway 는 그대로", (await gatewayPid()) === pidBefore);
  await settled();
  dropLease();

  log("8. 그 뒤에도 업데이트된다 — 그리고 사람이 끈 Gateway 는 켜지 않는다");
  await update(NEW_A.tgz);
  await until(`플러그인 ${NEW_A.version}`, () => plugin()?.version === NEW_A.version);
  left = await settled();
  check("작업과 파일이 남지 않는다", isClean(left), left);
  await openclaw("gateway", "stop", "--force");
  await sleep(25_000);
  check("사람이 끈 것은 그대로", (await gatewayPid()) === undefined);
}

try {
  await main();
} catch (error) {
  failures += 1;
  log(`FAIL ${error instanceof Error ? error.message : String(error)}`);
  log(`상태 ${JSON.stringify(detail())}`);
  log((await run("openclaw", ["gateway", "status", "--no-probe"])).out);
} finally {
  log(`update.log\n${readLog()}`);
  await run("openclaw", ["gateway", "uninstall"]);
  await adapter.close();
  io.close();
  await app.close();
  const summary = failures === 0 ? "모두 통과" : `실패 ${failures}건`;
  log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `${process.platform} openclaw ${VERSION} ${RUNTIME}: ${summary}\n`,
    );
}
process.exit(failures === 0 ? 0 : 1);
