/**
 * 원격 업데이트(원격 업데이트 스펙 U5) — 서버의 `plugin.update` 를 받으면 Gateway 프로세스 안에서 먼저 서버의 plugin.tgz 를 이 플러그인의
 * 브리지 토큰으로 받고, 파일 sha256 을 서버가 알려 준 값과 대조하고, Gateway 가 서비스(`openclaw gateway status`)인지 본다. 여기까지의
 * 실패는 Gateway 를 건드리지 않으므로 다시 붙는 일이 없다 — 그래서 `plugin.update` ack 로 사유를 곧바로 답한다(리뷰 M2). 통과하면 검증된
 * tgz 경로만 Gateway 밖으로 분리된 bash 스크립트에 넘긴다. 스크립트는 Gateway 를 내리고(`openclaw gateway stop`) 설치하고
 * (`openclaw plugins install … --force --accept-capabilities`) 다시 올린다. 설정·토큰은 건드리지 않는다. Gateway 를 내린 뒤 어느 단계에서
 * 실패해도 Gateway 를 다시 올린다(옛 플러그인 그대로). 그 결과는 상태 디렉터리의 `dodok-update/last.json` 에 남고, 다시 붙은 플러그인이
 * hello 의 lastUpdate 로 싣는다.
 *
 * npm 갈래(플러그인 npm 배포 D3·D7·D8)는 서버 대신 registry.npmjs.org 에서 그 판을 받아(fetchNpmPluginTgz) 서버가 준 무결성(sha512)으로
 * 대조한다 — 그 뒤는 같다. 레지스트리 주소는 이 코드의 상수이고 토큰은 레지스트리로 보내지 않는다.
 *
 * macOS 는 임시 launchd 작업으로 띄운다(prepareLaunchdJob) — OpenClaw 는 자기 LaunchAgent 안에서 온 `gateway stop` 을 거부하는데, 환경 변수뿐
 * 아니라 부모 사슬과 launchd 의 작업 묶음(resource coalition)까지 보므로 분리된 자식으로는 나갈 수 없다(OpenClaw 2026.12.21·12.23
 * src/daemon/launchd-current-service.ts). Gateway 가 내려가지 않은 채 난 실패는 다시 붙는 일이 없으므로 watchUpdateFailure 가 보고 지금의
 * 연결로 알린다(plugin.update.result).
 *
 * 스크립트 본문은 이 플러그인 코드가 만든다 — 서버가 보내는 것은 sha256(또는 npm 판·무결성) 값뿐이다(서버가 Gateway 호스트에 임의 명령을 돌리게 하지 않는다).
 * 받는 자리·내리기·설치 명령은 서버의 설치 스크립트(apps/server/src/modules/setup/plugin-install-script.ts)와 같다. 토큰은 이 프로세스의
 * fetch 헤더로만 — 스크립트·어떤 명령의 argv·env 에도 싣지 않는다. `openclaw` 를 import 하지 않는다 — 단위 시험 대상
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import {
  type GatewayService,
  GUARD_MINUTES,
  quote,
  renderGuardScript,
  renderUpdateScript,
} from "./update-script";
import {
  isRegistryTarball,
  NpmIntegrity,
  PLUGIN_NPM_META_URL,
  RemoteUpdateOutcome,
  RemoteUpdateVersion,
  Sha256Hex,
  type PluginUpdateResult,
  APP_OPENCLAW,
  type GatewayInstall,
  openclawUpdateHint,
} from "@dodok/shared";
import { readGatewayInstall } from "./gateway-install";

export const UPDATE_DIR_NAME = "dodok-update";
export const DISABLED_MESSAGE =
  "이 Gateway 의 dodok 채널 설정에서 원격 업데이트를 껐습니다(channels.dodok.remoteUpdate: false)";
export const ALREADY_UPDATING_MESSAGE = "이미 업데이트하는 중입니다";
export const LAUNCH_FAILED_MESSAGE = "업데이트 스크립트를 시작하지 못했습니다. Gateway는 변경되지 않았습니다";
export const NOT_SERVICE_MESSAGE =
  "이 Gateway 는 서비스(systemd·launchd)로 설치되어 있지 않아 원격 업데이트를 할 수 없습니다. 그 호스트에서 설치 명령을 실행하세요";
/** 앞 업데이트의 잠금 파일이 이보다 오래됐으면 죽은 것으로 본다 — 서버 상한(5분)보다 길게 */
export const LOCK_STALE_MS = (GUARD_MINUTES + 10) * 60_000;
/**
 * 받기·상태 확인의 상한 — 둘에 띄우기 지켜보기(LAUNCH_SETTLE_MS)까지 더해도(6+5+1=12초) 서버의 브리지 ack 상한(openclaw-adapter
 * bridge/server.ts 기본 15초)보다 짧게, 파일 쓰기 몫의 여유를 두고. 넘으면 서버는 답을 놓치고 상한(5분) 뒤 「응답이 없습니다」로만 보인다
 */
export const FETCH_TIMEOUT_MS = 6_000;
export const STATUS_TIMEOUT_MS = 5_000;
/** 띄운 뒤 이만큼 지켜본다 — systemd-run 이 user 버스에 닿지 못하면 곧바로 0 이 아니게 끝난다 */
export const LAUNCH_SETTLE_MS = 1_000;
/**
 * 스크립트가 Gateway 를 내리기 전에 기다리는 초 — 이 프로세스의 ok ack 가 서버에 닿을 틈(LAUNCH_SETTLE_MS 보다 길게). 내리면 이 프로세스도
 * 끝난다
 */
export const STOP_DELAY_SECONDS = 3;

/** launchctl 은 등록만 하고 곧 끝난다 — 끝나는 것을 보고 성패를 가르려고 더 기다린다(위 세 상한과 합쳐 13초) */
export const LAUNCHCTL_SETTLE_MS = 2_000;
const LAUNCHCTL = "/bin/launchctl";
/** `ai.openclaw.` 으로 시작하지 않는다 — OpenClaw 가 자기 업데이트 작업이나 남의 Gateway 작업으로 읽는다 */
const LAUNCHD_LABEL_PREFIX = "chat.dodok.plugin-update.";

export type UpdatePaths = {
  dir: string;
  script: string;
  guard: string;
  log: string;
  result: string;
  lock: string;
  /** 우리가 Gateway 를 내렸다는 표시 — 다시 켜면 지운다 */
  down: string;
  /** 업데이트하기 전 플러그인 폴더의 사본 */
  backup: string;
};

export function updatePaths(stateDir: string): UpdatePaths {
  const dir = join(stateDir, UPDATE_DIR_NAME);
  return {
    dir,
    script: join(dir, "update.sh"),
    guard: join(dir, "guard.sh"),
    log: join(dir, "update.log"),
    result: join(dir, "last.json"),
    lock: join(dir, "running.lock"),
    down: join(dir, "gateway-down"),
    backup: join(dir, "previous-plugin"),
  };
}

/**
 * launchd 작업·systemd 타이머의 머리 — 환경 파일을 읽는다. 없으면 이미 끝난 것이라 등록만 지운다. `once` 면 읽자마자 지워 두 번 돌지 않는다.
 * bootout 은 부른 쪽까지 끝내므로 맨 끝에 exec 로
 */
function jobPrologue(job: { files: string[]; envFile: string; unregister: string[]; once: boolean }): string {
  return `dodok_env=${quote("env", job.envFile)}
dodok_unregister() {
  rm -f ${job.files.map((file) => quote("file", file)).join(" ")}
  exec ${job.unregister.map((word) => quote("unregister", word)).join(" ")}
}
[ -f "$dodok_env" ] || dodok_unregister
. "$dodok_env"
${job.once ? 'rm -f "$dodok_env"' : ""}`;
}

/** 지난 업데이트의 결과 — 없거나 꼴이 틀리면 undefined(hello 에 싣지 않는다) */
export function readLastUpdate(stateDir: string): RemoteUpdateOutcome | undefined {
  try {
    const parsed = RemoteUpdateOutcome.safeParse(
      JSON.parse(readFileSync(updatePaths(stateDir).result, "utf8")),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export type LaunchSpec = {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  logPath: string;
  /** 지켜보는 시간 — 없으면 LAUNCH_SETTLE_MS */
  settleMs?: number;
};
/** 띄우기 — 띄우지 못했거나 곧바로 0 이 아니게 끝나면 거절한다 */
export type Launcher = (spec: LaunchSpec) => Promise<void>;

/**
 * 분리된 자식 — 새 세션(프로세스 그룹)이라 launchd 가 Gateway 를 내릴 때 함께 죽지 않는다. 출력은 로그 파일에. LAUNCH_SETTLE_MS 안에
 * 0 이 아니게 끝나면(systemd-run 이 scope 를 못 만듦 등) 거절한다
 */
export const nodeLauncher: Launcher = (spec) =>
  new Promise((resolve, reject) => {
    const fd = openSync(spec.logPath, "a", 0o600);
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const child = spawn(spec.file, spec.args, {
        env: spec.env,
        detached: true,
        stdio: ["ignore", fd, fd],
      });
      child.once("error", (error) => settle(error));
      child.once("exit", (code, signal) => {
        if (code === 0) settle();
        else settle(new Error(`${spec.file} exit ${code ?? signal ?? "?"}`));
      });
      child.once("spawn", () => {
        timer = setTimeout(() => {
          child.removeAllListeners("exit");
          child.unref();
          settle();
        }, spec.settleMs ?? LAUNCH_SETTLE_MS);
      });
    } catch (error) {
      settle(error instanceof Error ? error : new Error(String(error)));
    } finally {
      closeSync(fd);
    }
  });

function findOnPath(name: string, path: string | undefined, exists: (p: string) => boolean): string | null {
  for (const dir of [...(path ?? "").split(delimiter), "/usr/bin", "/bin"]) {
    if (dir && exists(join(dir, name))) return join(dir, name);
  }
  return null;
}

/**
 * 띄울 명령 — systemd 서비스(INVOCATION_ID) 아래면 Gateway 를 내릴 때 같은 cgroup 의 자식까지 죽으므로 `systemd-run --user --scope`
 * 로 따로 띄운다(OpenClaw 의 업데이트 handoff 와 같은 길). macOS 면 임시 launchd 작업을 등록한다 — 여기까지 온 macOS 는 Gateway 의
 * LaunchAgent 가 등록돼 있으므로(ensureService) 같은 gui 도메인이 있다. 그 밖에는 bash 를 분리된 자식으로
 */
export function launchCommand(opts: {
  script: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  now: number;
  exists?: (p: string) => boolean;
}): { file: string; args: string[] } {
  const exists = opts.exists ?? existsSync;
  if (opts.platform === "linux" && opts.env.INVOCATION_ID) {
    const systemdRun = findOnPath("systemd-run", opts.env.PATH, exists);
    if (systemdRun)
      return {
        file: systemdRun,
        args: [
          "--user",
          "--scope",
          "--collect",
          "--quiet",
          `--unit=dodok-plugin-update-${opts.now}.scope`,
          "bash",
          opts.script,
        ],
      };
  }
  return { file: "bash", args: [opts.script] };
}

const launchctlBootstrap = (job: LaunchdJob, launchctl: string) => ({
  file: launchctl,
  args: ["bootstrap", job.domain, job.plist],
  settleMs: LAUNCHCTL_SETTLE_MS,
});

/**
 * 사본을 두고 되돌려도 되는 플러그인 폴더인가 — 진짜 자리가 상태 폴더의 `extensions` 아래일 때만. 링크로 설치했거나 plugins.load.paths 로 소스를
 * 쓰면 도는 파일의 자리가 사람의 저장소라, 되돌리기가 그 폴더를 지운다. 진짜 자리를 준다
 */
export function restorablePluginRoot(root: string | undefined, stateDir: string): string | undefined {
  if (!root) return undefined;
  try {
    const real = realpathSync(root);
    return dirname(real) === realpathSync(join(stateDir, "extensions")) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** 지킴이를 돌리는 간격 */
export const GUARD_SECONDS = 10;

/**
 * Gateway 의 서비스 — 켤 때 openclaw 를 거치지 않으려고 이 프로세스(서비스의 자식)의 환경에서 읽는다. 모르면 undefined 이고 openclaw 로만 켠다
 */
export function gatewayService(opts: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  uid?: number;
  launchctl: string;
  exists: (p: string) => boolean;
}): GatewayService | undefined {
  const { env, exists } = opts;
  if (opts.platform === "darwin") {
    const label = env.OPENCLAW_LAUNCHD_LABEL?.trim() || env.XPC_SERVICE_NAME?.trim();
    if (!label || !/^[\w.-]+\.[\w.-]+$/.test(label) || !env.HOME || opts.uid === undefined) return undefined;
    const plist = join(env.HOME, "Library", "LaunchAgents", `${label}.plist`);
    const domain = `gui/${opts.uid}`;
    return exists(plist) && !/['\n]/.test(plist)
      ? { kind: "launchd", launchctl: opts.launchctl, domain, target: `${domain}/${label}`, plist }
      : undefined;
  }
  const unit = env.OPENCLAW_SYSTEMD_UNIT?.trim();
  const systemctl = findOnPath("systemctl", env.PATH, exists);
  if (opts.platform !== "linux" || !unit || !/^[\w@.:-]+$/.test(unit) || !systemctl) return undefined;
  return { kind: "systemd", systemctl, unit: unit.endsWith(".service") ? unit : `${unit}.service` };
}

/** `target` 은 `gui/<uid>/<라벨>` */
export type LaunchdJob = { domain: string; target: string; plist: string; envFile: string };

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * 새 작업에 넘기지 않는 환경 변수 — 앞 일곱은 OpenClaw 가 「서비스 안」이나 「release launcher 의 자식」으로 읽는 표시이고, 나머지는 bash 가 읽기 전용으로 두거나 스크립트의
 * 동작을 바꾸는 것이다. OPENCLAW_LAUNCHD_LABEL 은 넘긴다 — 라벨을 직접 정한 Gateway 에서 빼면 openclaw 가 다른 서비스를 내린다(표시
 * 둘이 없으면 그것만으로는 「서비스 안」이 아니다)
 */
const LAUNCHD_ENV_SKIP =
  /^(OPENCLAW_LAUNCHER_IPC|OPENCLAW_RELEASE_LAUNCHER_FORWARDED|XPC_SERVICE_NAME|LAUNCH_JOB_LABEL|LAUNCH_JOB_NAME|OPENCLAW_SERVICE_MARKER|OPENCLAW_SERVICE_KIND|BASH.*|SHELLOPTS|ENV|IFS|PS4|CDPATH|POSIXLY_CORRECT|UID|EUID|PPID|PWD|OLDPWD|SHLVL|_)$/;

/** 셸이 읽어 들이는 환경 파일 본문 */
function renderEnvFile(env: NodeJS.ProcessEnv): string {
  return Object.entries(env)
    .filter(
      ([name, value]) =>
        value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !LAUNCHD_ENV_SKIP.test(name),
    )
    .map(([name, value]) => `export ${name}='${value!.replaceAll("'", "'\\''")}'\n`)
    .join("");
}

export function launchdJob(paths: UpdatePaths, uid: number, name: string): LaunchdJob {
  const label = `${LAUNCHD_LABEL_PREFIX}${name}`;
  return {
    domain: `gui/${uid}`,
    target: `gui/${uid}/${label}`,
    plist: join(paths.dir, `${label}.plist`),
    envFile: join(paths.dir, `${label}.env`),
  };
}

/**
 * 스크립트를 한 번 돌리는 launchd 작업의 파일 둘을 쓴다. `launchctl submit` 은 쓰지 않는다 — 실패한 프로그램을 launchd 가 되살려 업데이트가
 * 되풀이된다(man launchctl). KeepAlive 없이 RunAtLoad 만 두면 등록할 때 한 번 돌고, 죽어도 다시 돌지 않는다. plist 는
 * ~/Library/LaunchAgents 가 아니라 상태 폴더에 둔다 — 남아도 다음 로그인에 다시 등록되지 않는다. 환경 변수(API 키가 있을 수 있다)는
 * `launchctl print` 에 보이는 plist 대신 0600 파일로 넘기고 스크립트가 읽자마자 지운다
 */
export function writeLaunchdJob(
  job: LaunchdJob,
  paths: UpdatePaths,
  env: NodeJS.ProcessEnv,
  /** 돌릴 스크립트와, 되풀이하면 그 간격(초) */
  program: { script: string; everySeconds?: number },
): void {
  writeFileSync(job.envFile, renderEnvFile(env), { mode: 0o600 });
  const log = xml(paths.log);
  writeFileSync(
    job.plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(job.target.split("/").at(-1)!)}</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>${xml(program.script)}</string></array>
  ${program.everySeconds ? `<key>StartInterval</key><integer>${program.everySeconds}</integer>` : "<key>RunAtLoad</key><true/>"}
  <key>ProcessType</key><string>Interactive</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardInPath</key><string>/dev/null</string>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`,
    { mode: 0o600 },
  );
}

/** 죽은 업데이트(SIGKILL)가 남긴 작업의 등록과 파일을 지운다 — 잠금을 쥔 뒤에만 부른다 */
async function clearLaunchdJobs(
  dir: string,
  domain: string,
  run: CommandRunner,
  launchctl: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(LAUNCHD_LABEL_PREFIX)) continue;
    const label = name.replace(/\.(plist|env)$/, "");
    if (name.endsWith(".plist"))
      await run(launchctl, ["bootout", `${domain}/${label}`], { env, timeoutMs: 1_000 }).catch(
        () => undefined,
      );
    rmSync(join(dir, name), { force: true });
  }
}

/**
 * 띄운 뒤 결과 파일을 지켜보다가 이번 실패(previousAt 과 다른 결과)가 생기면 report 로 알린다. Gateway 가 내려갔다 올라왔으면 이 프로세스는
 * 끝났고 다시 붙은 hello 의 lastUpdate 가 알린다 — 여기까지 오는 것은 Gateway 가 내려가지 않은 실패뿐이다. report 가 false(끊겨 있음)면
 * 다시 해 본다
 */
export async function watchUpdateFailure(opts: {
  stateDir: string;
  /** 띄우기 전에 읽은 결과의 at */
  previousAt: string | undefined;
  signal: AbortSignal;
  report: (outcome: RemoteUpdateOutcome) => boolean;
  intervalMs?: number;
}): Promise<void> {
  const until = Date.now() + LOCK_STALE_MS;
  while (!opts.signal.aborted && Date.now() < until) {
    const outcome = readLastUpdate(opts.stateDir);
    if (outcome && outcome.at !== opts.previousAt && (outcome.ok || opts.report(outcome))) return;
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs ?? 1_000).unref());
  }
}

/** 받기 — fetch 와 같은 꼴(시험이 바꾼다) */
export type Fetcher = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal; redirect?: "error" },
) => Promise<{
  status: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
  /** 있으면 상한을 세며 흘려 읽는다(fetch 의 Response) — 없으면 arrayBuffer 뒤에 크기를 본다 */
  body?: ReadableStream<Uint8Array> | null;
}>;

export const NPM_UNREACHABLE_MESSAGE = "npm 레지스트리에 연결하지 못했습니다. 서버와 같은 빌드로 설치하세요";
export const NPM_INTEGRITY_MESSAGE =
  "받은 파일이 서버가 알려 준 무결성과 다릅니다. 설치하지 않았고 Gateway는 변경되지 않았습니다";
export const NPM_TARBALL_HOST_MESSAGE = "npm 메타의 받을 주소가 registry.npmjs.org 가 아닙니다";
const NPM_TGZ_NAME = "dodok-openclaw-plugin.tgz";
/**
 * npm tarball 크기 상한 — 0.1.0 꾸러미가 약 240 KB(번들 1.3 MB 를 gzip)라 그 60배 넘게 넉넉히 16 MiB. 받는 호스트는 registry.npmjs.org 로
 * 고정이지만 Gateway 프로세스 메모리에 통째로 받으므로 끝없는 응답은 끊는다
 */
export const NPM_TGZ_MAX_BYTES = 16 * 1024 * 1024;
export const npmTooLargeMessage = (maxBytes: number) =>
  `npm에서 받은 파일이 최대 크기(${Math.round(maxBytes / 1024)} KiB)를 넘습니다. 설치하지 않았고 Gateway는 변경되지 않았습니다`;

class TooLargeError extends Error {}

/** 상한을 세며 읽는다 — 넘으면 TooLargeError(흘려 읽을 수 있으면 넘는 순간 끊는다) */
async function readCapped(response: Awaited<ReturnType<Fetcher>>, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    const whole = Buffer.from(await response.arrayBuffer());
    if (whole.length > maxBytes) throw new TooLargeError();
    return whole;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new TooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * npm 판 하나를 받아 dir 에 쓴다 — 그 판의 메타(`PLUGIN_NPM_META_URL/<판>`)에서 dist.tarball 을 읽고(registry.npmjs.org 아래가 아니면
 * 받기 전에 실패), 받은 바이트의 sha512 를 서버가 준 integrity 와 대조한다. 두 받기를 합쳐 FETCH_TIMEOUT_MS 안에(브리지 ack 상한).
 * tarball 은 리다이렉트를 따라가지 않는다 — 따라가면 받는 호스트를 고정한 뜻이 없다. 실패는 사유 한 줄, 파일을 남기지 않는다
 */
export async function fetchNpmPluginTgz(input: {
  version: string;
  integrity: string;
  dir: string;
  fetch?: Fetcher;
  /** 시험만 바꾼다 */
  maxBytes?: number;
}): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
  const get = input.fetch ?? (fetch as unknown as Fetcher);
  const maxBytes = input.maxBytes ?? NPM_TGZ_MAX_BYTES;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let tarball: unknown;
  let body: Buffer;
  try {
    const meta = await get(`${PLUGIN_NPM_META_URL}/${encodeURIComponent(input.version)}`, {
      headers: { accept: "application/json" },
      signal,
    });
    if (meta.status !== 200)
      return { ok: false, message: `${NPM_UNREACHABLE_MESSAGE}(메타 HTTP ${meta.status})` };
    const parsed = JSON.parse(Buffer.from(await meta.arrayBuffer()).toString("utf8")) as {
      version?: unknown;
      dist?: { tarball?: unknown };
    };
    if (parsed.version !== input.version)
      return { ok: false, message: `${NPM_UNREACHABLE_MESSAGE}(메타의 버전이 다름)` };
    tarball = parsed.dist?.tarball;
    if (!isRegistryTarball(tarball)) return { ok: false, message: NPM_TARBALL_HOST_MESSAGE };
    const response = await get(tarball, { headers: {}, signal, redirect: "error" });
    if (response.status !== 200)
      return { ok: false, message: `${NPM_UNREACHABLE_MESSAGE}(HTTP ${response.status})` };
    body = await readCapped(response, maxBytes);
  } catch (error) {
    if (error instanceof TooLargeError) return { ok: false, message: npmTooLargeMessage(maxBytes) };
    const name = error instanceof Error ? error.name : "";
    return {
      ok: false,
      message: `${NPM_UNREACHABLE_MESSAGE}(${name === "TimeoutError" ? "시간 초과" : "연결 실패"})`,
    };
  }
  if (`sha512-${createHash("sha512").update(body).digest("base64")}` !== input.integrity)
    return { ok: false, message: NPM_INTEGRITY_MESSAGE };
  const path = join(input.dir, NPM_TGZ_NAME);
  writeFileSync(path, body, { mode: 0o600 });
  return { ok: true, path };
}
/** 명령 실행 — 0 이 아니면 거절(시험이 바꾼다) */
export type CommandRunner = (
  file: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ stdout: string }>;

export const nodeCommandRunner: CommandRunner = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env: opts.env, timeout: opts.timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve({ stdout: String(stdout) });
      },
    );
  });

/** 업데이트할 것 — 서버 tgz(sha256) 또는 npm 판(판·무결성). plugin.update 페이로드 그대로 */
export type PluginUpdateSource = { sha256: string } | { npm: { version: string; integrity: string } };

export type StartPluginUpdateOptions = PluginUpdateSource & {
  /** channels.dodok.remoteUpdate(기본 true) */
  enabled: boolean;
  bridgeOrigin: string;
  token: string;
  stateDir: string;
  /** 플러그인을 띄운 Gateway 프로세스의 env — 스크립트의 openclaw 가 같은 상태 디렉터리·서비스를 본다 */
  env: NodeJS.ProcessEnv;
  /** Gateway 를 돌리는 node·진입 파일 — PATH 에 openclaw 가 없을 때 */
  openclawNode?: string;
  openclawEntry?: string;
  /** 지금 도는 플러그인의 폴더 */
  pluginRoot?: string;
  /** 지금 도는 OpenClaw 의 버전 */
  gatewayVersion?: string;
  fetch?: Fetcher;
  run?: CommandRunner;
  launch?: Launcher;
  platform?: NodeJS.Platform;
  now?: () => number;
  exists?: (p: string) => boolean;
  /** 스크립트가 내리기 전 기다리는 초(시험은 0) */
  stopDelaySeconds?: number;
  /** launchd 도메인(gui/<uid>)과 launchctl — 시험이 바꾼다 */
  uid?: number;
  launchctl?: string;
};

/** 내리기 전 단계의 실패 — 사유는 그대로 ack 의 message 로 간다 */
class PrepareError extends Error {}

/** openclaw 를 부를 길 — PATH 의 openclaw, 없으면 Gateway 를 돌리던 node·진입 파일 */
function openclawCommand(
  opts: StartPluginUpdateOptions,
  exists: (p: string) => boolean,
): { file: string; prefix: string[] } {
  const onPath = findOnPath("openclaw", opts.env.PATH, exists);
  if (onPath) return { file: onPath, prefix: [] };
  if (opts.openclawNode && opts.openclawEntry)
    return { file: opts.openclawNode, prefix: [opts.openclawEntry] };
  throw new PrepareError("openclaw 명령을 찾지 못했습니다. Gateway는 변경되지 않았습니다");
}

/** 1·2. 받기와 대조 — 서버 tgz 는 토큰을 이 fetch 의 헤더로만, npm 은 토큰 없이 레지스트리에서. 대조한 파일의 경로를 준다 */
async function downloadVerified(opts: StartPluginUpdateOptions, dir: string): Promise<string> {
  if ("npm" in opts) {
    const result = await fetchNpmPluginTgz({
      version: opts.npm.version,
      integrity: opts.npm.integrity,
      dir,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    if (!result.ok) throw new PrepareError(result.message);
    return result.path;
  }
  const tgz = join(dir, NPM_TGZ_NAME);
  const url = `${opts.bridgeOrigin}/api/v1/setup/plugin.tgz`;
  let response: Awaited<ReturnType<Fetcher>>;
  let body: Buffer;
  try {
    response = await (opts.fetch ?? (fetch as unknown as Fetcher))(url, {
      headers: { authorization: `Bearer ${opts.token}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status !== 200)
      throw new PrepareError(
        `플러그인을 받지 못했습니다(HTTP ${response.status}). Gateway는 변경되지 않았습니다`,
      );
    body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof PrepareError) throw error;
    const name = error instanceof Error ? error.name : "";
    throw new PrepareError(
      name === "TimeoutError"
        ? "플러그인을 받지 못했습니다(시간 초과). Gateway는 변경되지 않았습니다"
        : "플러그인을 받지 못했습니다(연결 실패). Gateway는 변경되지 않았습니다",
    );
  }
  if (createHash("sha256").update(body).digest("hex") !== opts.sha256)
    throw new PrepareError(
      "받은 파일의 sha256이 서버가 알린 값과 다릅니다. 설치하지 않았고 Gateway는 변경되지 않았습니다",
    );
  writeFileSync(tgz, body, { mode: 0o600 });
  return tgz;
}

const versionNumbers = (version: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);

/**
 * 설정을 지금 Gateway 보다 새 openclaw 가 마지막으로 썼으면 그 버전. OpenClaw 는 이런 설정으로는 서비스를 시작하지 않고 되풀이해
 * 끝나므로(2026.12.21 src/config/future-version-guard.ts), 지금 떠 있는 Gateway 를 내리면 돌아오지 않는다. 읽지 못하면 null
 */
export function newerConfigVersion(configPath: string, gatewayVersion: string): string | null {
  const running = versionNumbers(gatewayVersion);
  let touched: string | undefined;
  try {
    // JSON5 일 수 있어 그 줄만 본다
    touched = /["']?lastTouchedVersion["']?\s*:\s*["']([^"']+)["']/.exec(
      readFileSync(configPath, "utf8"),
    )?.[1];
  } catch {
    return null;
  }
  const wrote = touched && versionNumbers(touched);
  if (!touched || !wrote || !running) return null;
  const at = wrote.findIndex((part, i) => part !== running[i]);
  return at !== -1 && wrote[at]! > running[at]! ? touched : null;
}

export const newerConfigMessage = (
  touched: string,
  gatewayVersion: string,
  install: GatewayInstall | undefined,
) =>
  `OpenClaw 설정을 Gateway(${gatewayVersion})보다 새 버전(${touched})이 저장했습니다. 지금 다시 시작하면 Gateway가 켜지지 않아 업데이트하지 않았습니다. ${openclawUpdateHint(install)}. 그 뒤 다시 시도하세요`;

/** 3. Gateway 가 서비스인가 — 아니면 내린 뒤 gateway start 로 다시 올릴 수 없다 */
async function ensureService(opts: StartPluginUpdateOptions, exists: (p: string) => boolean): Promise<void> {
  const { file, prefix } = openclawCommand(opts, exists);
  let stdout: string;
  try {
    ({ stdout } = await (opts.run ?? nodeCommandRunner)(
      file,
      [...prefix, "gateway", "status", "--json", "--no-probe"],
      { env: opts.env, timeoutMs: STATUS_TIMEOUT_MS },
    ));
  } catch {
    throw new PrepareError(
      "Gateway 서비스 상태를 읽지 못했습니다(openclaw gateway status). Gateway는 변경되지 않았습니다",
    );
  }
  let loaded = false;
  try {
    const status = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { service?: { loaded?: unknown } };
    loaded = status.service?.loaded === true;
  } catch {
    loaded = false;
  }
  if (!loaded) throw new PrepareError(NOT_SERVICE_MESSAGE);
}

/**
 * plugin.update 하나 — 꺼졌으면 disabled, 앞 업데이트의 잠금이 살아 있으면 busy. 아니면 받기·sha256 대조·서비스 확인을 이 프로세스에서
 * 하고(실패면 그 사유로 failed — Gateway 는 그대로), 통과하면 스크립트를 쓰고 띄운 뒤 ok. 어느 실패든 잠금과 받은 파일을 치운다. 띄운
 * 다음은 스크립트의 몫이다(결과는 last.json 으로)
 */
export async function startPluginUpdate(opts: StartPluginUpdateOptions): Promise<PluginUpdateResult> {
  if (!opts.enabled) return { ok: false, reason: "disabled", message: DISABLED_MESSAGE };
  if ("npm" in opts) {
    if (
      !RemoteUpdateVersion.safeParse(opts.npm.version).success ||
      !NpmIntegrity.safeParse(opts.npm.integrity).success
    )
      return {
        ok: false,
        reason: "invalid_version",
        message: "npm 버전이나 무결성 값의 형식이 올바르지 않습니다",
      };
  } else if (!Sha256Hex.safeParse(opts.sha256).success)
    return { ok: false, reason: "invalid_version", message: "sha256 형식이 올바르지 않습니다" };
  const now = (opts.now ?? Date.now)();
  const exists = opts.exists ?? existsSync;
  const paths = updatePaths(opts.stateDir);
  try {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    // 잠금 — 두 번 눌러도 한 번만 돈다. 스크립트가 끝나면 지운다. 오래된 잠금(죽은 스크립트)은 넘긴다
    if (existsSync(paths.lock)) {
      const age = now - statSync(paths.lock).mtimeMs;
      if (age < LOCK_STALE_MS) return { ok: false, reason: "busy", message: ALREADY_UPDATING_MESSAGE };
      rmSync(paths.lock, { force: true });
      // 죽은 스크립트(SIGKILL 로 EXIT trap 이 못 돈)가 남긴 받은 파일도 함께 치운다
      for (const name of readdirSync(paths.dir))
        if (name.startsWith("download-")) rmSync(join(paths.dir, name), { recursive: true, force: true });
    }
    writeFileSync(paths.lock, `${now}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      return { ok: false, reason: "busy", message: ALREADY_UPDATING_MESSAGE };
    return { ok: false, reason: "failed", message: "업데이트 위치(상태 디렉터리)를 만들지 못했습니다" };
  }
  let tmpDir: string | undefined;
  const platform = opts.platform ?? process.platform;
  const uid = opts.uid ?? process.getuid?.();
  const launchctl = opts.launchctl ?? LAUNCHCTL;
  const run = opts.run ?? nodeCommandRunner;
  const job = platform === "darwin" && uid !== undefined ? launchdJob(paths, uid, String(now)) : undefined;
  const guardJob = job && launchdJob(paths, uid!, `guard-${now}`);
  const guardEnv = guardJob?.envFile ?? join(paths.dir, "guard.env");
  // 토큰은 넘기지 않는다 — 스크립트는 이미 받은 파일만 깐다
  const install = readGatewayInstall(opts.openclawEntry, opts.env);
  const env: NodeJS.ProcessEnv = {
    ...opts.env,
    ...(opts.openclawNode ? { DODOK_OPENCLAW_NODE: opts.openclawNode } : {}),
    ...(opts.openclawEntry ? { DODOK_OPENCLAW_ENTRY: opts.openclawEntry } : {}),
    ...(opts.gatewayVersion ? { DODOK_OPENCLAW_VERSION: opts.gatewayVersion } : {}),
  };
  for (const name of ["DODOK_BRIDGE_TOKEN", "OPENCLAW_LAUNCHER_IPC", "OPENCLAW_RELEASE_LAUNCHER_FORWARDED"])
    delete env[name];
  const launch = async (command: { file: string; args: string[]; settleMs?: number }) => {
    try {
      await (opts.launch ?? nodeLauncher)({ ...command, env, logPath: paths.log });
    } catch {
      throw new PrepareError(LAUNCH_FAILED_MESSAGE);
    }
  };
  let guarding = false;
  try {
    const configPath = opts.env.OPENCLAW_CONFIG_PATH?.trim() || join(opts.stateDir, "openclaw.json");
    const touched = opts.gatewayVersion && newerConfigVersion(configPath, opts.gatewayVersion);
    if (touched) throw new PrepareError(newerConfigMessage(touched, opts.gatewayVersion!, install));
    // 받은 파일은 상태 디렉터리 안 0700 임시 디렉터리에 — 스크립트가 끝나면 지운다
    tmpDir = mkdtempSync(join(paths.dir, "download-"));
    const tgz = await downloadVerified(opts, tmpDir);
    await ensureService(opts, exists);
    if (job) await clearLaunchdJobs(paths.dir, job.domain, run, launchctl, opts.env);
    rmSync(paths.down, { force: true });
    const service = gatewayService({
      env: opts.env,
      platform,
      launchctl,
      exists,
      ...(uid === undefined ? {} : { uid }),
    });
    const port = Number(opts.env.OPENCLAW_GATEWAY_PORT);
    const pluginRoot = restorablePluginRoot(opts.pluginRoot, opts.stateDir);
    const common = {
      paths,
      updateHint: openclawUpdateHint(install),
      ...(install?.owner === "macos-app" ? { cli: APP_OPENCLAW } : {}),
      ...(service ? { service } : {}),
      ...(pluginRoot ? { pluginRoot } : {}),
      ...(Number.isInteger(port) && port > 0 && port < 65_536 ? { port } : {}),
    };
    const systemdRun =
      platform === "linux" && opts.env.INVOCATION_ID
        ? findOnPath("systemd-run", opts.env.PATH, exists)
        : null;
    const timer = `dodok-plugin-guard-${now}`;
    const guardFiles = guardJob ? [guardJob.plist, guardEnv] : [guardEnv];
    writeFileSync(
      paths.guard,
      renderGuardScript({
        ...common,
        ...(job
          ? {
              clearUpdate: `rm -f ${quote("plist", job.plist)} ${quote("env", job.envFile)}; ${quote("launchctl", launchctl)} bootout ${quote("target", job.target)} 2>/dev/null`,
            }
          : {}),
        prologue: jobPrologue({
          files: guardFiles,
          envFile: guardEnv,
          once: false,
          unregister: guardJob
            ? [launchctl, "bootout", guardJob.target]
            : systemdRun
              ? ["systemctl", "--user", "stop", `${timer}.timer`]
              : ["true"],
        }),
      }),
      { mode: 0o700 },
    );
    writeFileSync(
      paths.script,
      renderUpdateScript({
        ...common,
        tgz,
        tmpDir,
        stopDelaySeconds: opts.stopDelaySeconds ?? STOP_DELAY_SECONDS,
        ...(job
          ? {
              prologue: jobPrologue({
                files: [job.plist, job.envFile],
                envFile: job.envFile,
                once: true,
                unregister: [launchctl, "bootout", job.target],
              }),
            }
          : {}),
      }),
      { mode: 0o700 },
    );
    // 지킴이를 먼저 — 걸지 못하면 Gateway 를 내리지 않는다
    if (guardJob) {
      writeLaunchdJob(guardJob, paths, env, { script: paths.guard, everySeconds: GUARD_SECONDS });
      await launch(launchctlBootstrap(guardJob, launchctl));
    } else {
      writeFileSync(guardEnv, renderEnvFile(env), { mode: 0o600 });
      await launch(
        systemdRun
          ? {
              file: systemdRun,
              args: [
                "--user",
                "--collect",
                "--quiet",
                `--unit=${timer}`,
                `--on-calendar=*:*:0/${GUARD_SECONDS}`,
                "--timer-property=AccuracySec=1s",
                "bash",
                paths.guard,
              ],
            }
          : {
              file: "bash",
              args: [
                "-c",
                `while [ -f "$1" ]; do bash "$2"; sleep ${GUARD_SECONDS}; done`,
                "guard",
                guardEnv,
                paths.guard,
              ],
            },
      );
    }
    guarding = true;
    if (job) writeLaunchdJob(job, paths, env, { script: paths.script });
    await launch(
      job
        ? launchctlBootstrap(job, launchctl)
        : launchCommand({ script: paths.script, env, platform, now, exists }),
    );
    return { ok: true };
  } catch (error) {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    rmSync(paths.lock, { force: true });
    if (job) for (const file of [job.plist, job.envFile]) rmSync(file, { force: true });
    // 지킴이가 이미 걸렸으면 잠금이 없는 것을 보고 스스로 사라진다
    if (!guarding) for (const file of [guardEnv, guardJob?.plist]) if (file) rmSync(file, { force: true });
    return {
      ok: false,
      reason: "failed",
      message: error instanceof PrepareError ? error.message : "업데이트를 준비하지 못했습니다",
    };
  }
}
