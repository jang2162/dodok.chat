import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { expandHome, loadRunnerConfig, resolveConfigPath, RunnerConfigError } from "./config";

// `dodok-runner service …` — 러너를 OS 서비스 관리자(macOS launchd 사용자 LaunchAgent · Linux systemd 사용자 서비스)에 등록·조작한다
// (docs/superpowers/specs/2026-11-27-runner-service-command-design.md). 생성 파일의 값은 docs/guides/docker-deploy.md 「백그라운드로
// 띄우기」의 손으로 쓰는 plist·unit 과 같다. OS 명령은 deps 로 받아 시험이 실제 launchctl·systemctl 을 부르지 않는다

export const SERVICE_ACTIONS = [
  "install",
  "uninstall",
  "start",
  "stop",
  "restart",
  "status",
  "logs",
] as const;
export type ServiceAction = (typeof SERVICE_ACTIONS)[number];
export type ServiceKind = "launchd" | "systemd";

export const LAUNCHD_LABEL = "chat.dodok.runner";
export const SYSTEMD_UNIT = "dodok-runner";
/** 서비스로 뜬 러너가 받는 env — 원격 업데이트가 다시 시작을 서비스 관리자에게 맡긴다(self-update.ts) */
export const SERVICE_ENV = "DODOK_RUNNER_SERVICE";
/** 서비스로 뜬 러너가 받는 자기 서비스 이름(launchd 라벨 · systemd 유닛) — 원격 다시 시작이 이 이름을 kickstart·restart 한다 */
export const SERVICE_NAME_ENV = "DODOK_RUNNER_SERVICE_NAME";

export const UNSUPPORTED_OS_MESSAGE = "dodok-runner service 는 macOS(launchd)·Linux(systemd)에서만 됩니다";
export const NOT_REGISTERED = "서비스로 등록되어 있지 않습니다";
export const NOT_INSTALLED_MESSAGE = `${NOT_REGISTERED}. 먼저 dodok-runner service install을 실행하세요`;
export const NO_CONFIG_MESSAGE =
  "설정 파일이 없습니다. 먼저 터미널에서 dodok-runner를 실행해 설정을 만드세요(서비스로 실행한 러너는 설정을 묻지 못합니다)";
export const ENV_TOKEN_MESSAGE =
  "서비스에는 환경 변수 DODOK_RUNNER_TOKEN을 전달하지 않습니다. 설정에 tokenFile을 입력하고 토큰을 그 파일(0600)에 저장하세요. dodok-runner setup을 실행하면 자동으로 설정합니다";
/** install 이 만든 파일의 표지 — 없으면 손으로 쓴 파일이라 덮기 전에 .bak 으로 남긴다 */
export const GENERATED_MARK = "dodok-runner service install 이 만든 파일";
export const EXIT_2_HINT = "토큰이나 버전 문제입니다. 로그의 마지막 줄을 확인하세요";

export function serviceKindFor(platform: NodeJS.Platform): ServiceKind | null {
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  return null;
}

/** 설정 경로를 비교·해시하는 꼴 — ~ 를 펴고 `.`·`..`·겹친 `/`·끝 `/` 를 걷는다(대소문자는 그대로) */
const normalizeConfigPath = (configPath: string, home: string) => resolve(expandHome(configPath, home));

/**
 * 설정 경로마다 서비스 이름 — 한 컴퓨터에 서비스 러너 둘(데스크톱 앱 스펙 6.4.3). 기본 자리(~/.dodok-runner/config.json)면 옛 이름
 * 그대로다(이미 설치된 서비스를 그대로 잡는다). 다른 자리면 절대 경로의 sha256 앞 8자를 붙인다
 */
export function serviceNames(configPath: string, home: string): { label: string; unit: string } {
  const abs = normalizeConfigPath(configPath, home);
  if (abs === normalizeConfigPath(resolveConfigPath(undefined, home), home))
    return { label: LAUNCHD_LABEL, unit: SYSTEMD_UNIT };
  const h = createHash("sha256").update(abs).digest("hex").slice(0, 8);
  return { label: `${LAUNCHD_LABEL}.${h}`, unit: `${SYSTEMD_UNIT}-${h}` };
}

const plistPathFor = (home: string, label: string) => join(home, "Library", "LaunchAgents", `${label}.plist`);
const unitPathFor = (home: string, unit: string) =>
  join(home, ".config", "systemd", "user", `${unit}.service`);

/** systemdArg 를 되돌린다 — 따옴표 꼴이면 `\\`·`\"` 도 */
const unsystemdArg = (s: string) =>
  s.length >= 2 && s.startsWith('"') && s.endsWith('"')
    ? s.slice(1, -1).replace(/\$\$|%%|\\(["\\])/g, (m, c: string | undefined) => c ?? m[0]!)
    : s.replace(/\$\$|%%/g, (m) => m[0]!);

/**
 * 서비스 파일이 띄우는 러너의 설정(정규화한 절대 경로) — 실행 줄의 --config, 없으면 기본 자리. 손으로 쓴 파일도 같은 규칙으로 읽는다
 */
function configOfServiceFile(kind: ServiceKind, text: string, home: string): string {
  let arg: string | undefined;
  if (kind === "launchd") {
    const m = /<string>--config<\/string>\s*<string>([^<]*)<\/string>/.exec(text);
    if (m) arg = unxml(m[1]!);
  } else {
    const exec = text.split("\n").find((l) => l.startsWith("ExecStart="));
    const at = exec?.lastIndexOf(" --config ") ?? -1;
    if (exec && at >= 0) arg = unsystemdArg(exec.slice(at + " --config ".length).trim());
  }
  return normalizeConfigPath(arg ?? resolveConfigPath(undefined, home), home);
}

/**
 * 이 설정의 서비스가 디스크에서 쓰는 이름 — 보통 serviceNames 그대로다. 이 판 전의 install 은 어느 --config 든 옛 이름 하나로 등록했다:
 * - 다른 설정: 새 이름의 파일이 없고 옛 이름의 파일(손으로 쓴 것도)의 실행 줄이 이 설정을 가리키면 옛 이름을 쓴다(그 서비스를 그대로
 *   보고·다시 시작하고·다시 install 해도 둘이 되지 않게)
 * - 기본 설정: 옛 이름의 파일이 다른 설정을 가리키면 그 자리는 남의 것이다 — takenBy 에 그 설정을 싣는다(보고·덮지 않게)
 */
export function serviceNamesOnDisk(
  kind: ServiceKind,
  configPath: string,
  deps: Pick<ServiceDeps, "home" | "exists" | "readFile">,
): { label: string; unit: string; takenBy?: string } {
  const names = serviceNames(configPath, deps.home);
  const abs = normalizeConfigPath(configPath, deps.home);
  const legacy = { label: LAUNCHD_LABEL, unit: SYSTEMD_UNIT };
  const [fresh, old] =
    kind === "launchd"
      ? [plistPathFor(deps.home, names.label), plistPathFor(deps.home, LAUNCHD_LABEL)]
      : [unitPathFor(deps.home, names.unit), unitPathFor(deps.home, SYSTEMD_UNIT)];
  if (!deps.exists(old)) return names;
  const owner = configOfServiceFile(kind, deps.readFile(old), deps.home);
  if (names.label === LAUNCHD_LABEL) return owner === abs ? names : { ...names, takenBy: owner };
  if (deps.exists(fresh)) return names;
  return owner === abs ? legacy : names;
}

export const takenByMessage = (other: string) =>
  `이 서비스 이름은 다른 설정(${other})에서 사용 중입니다. 그 서비스를 먼저 해제하거나 --config로 다른 설정을 사용하세요`;

/** env 로 받은 서비스 이름 — 라벨·유닛에 쓰는 글자만. 아니면(손으로 쓴 서비스 파일 등) 옛 이름으로 */
const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * 원격 업데이트의 서비스 모드 다시 시작 명령 — env 값이 서비스가 아니면 null(터미널 모드: 분리된 자식으로 다시 띄운다). name 은 서비스
 * 파일이 env 로 실은 자기 이름(SERVICE_NAME_ENV) — 없으면(이 판 전에 install 한 서비스) 옛 이름
 */
export function serviceRestartCommand(
  service: string | undefined,
  uid: number | undefined,
  name?: string,
): { file: string; args: string[] } | null {
  const own = name !== undefined && SERVICE_NAME_RE.test(name) ? name : undefined;
  if (service === "launchd" && uid !== undefined)
    return { file: "launchctl", args: ["kickstart", "-k", `gui/${uid}/${own ?? LAUNCHD_LABEL}`] };
  if (service === "systemd")
    return { file: "systemctl", args: ["--user", "--no-block", "restart", own ?? SYSTEMD_UNIT] };
  return null;
}

const xml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const unxml = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");

export function renderLaunchdPlist(o: {
  label: string;
  programArguments: string[];
  path: string;
  logPath: string;
}): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <!-- ${GENERATED_MARK} — 손으로 고치면 다음 install 이 .bak 으로 남기고 덮는다 -->`,
    `  <key>Label</key><string>${xml(o.label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...o.programArguments.map((a) => `    <string>${xml(a)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    `    <key>PATH</key><string>${xml(o.path)}</string>`,
    `    <key>${SERVICE_ENV}</key><string>launchd</string>`,
    `    <key>${SERVICE_NAME_ENV}</key><string>${xml(o.label)}</string>`,
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <!-- 비정상 종료(신호로 죽음)만 다시 띄운다 — 코드 1·2 는 사람이 본다 -->",
    "  <key>KeepAlive</key><dict><key>Crashed</key><true/></dict>",
    "  <key>ExitTimeOut</key><integer>30</integer>",
    `  <key>StandardOutPath</key><string>${xml(o.logPath)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(o.logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** plist 의 로그 자리 — status·logs 가 install 때의 --config 를 몰라도 같은 파일을 본다 */
export function logPathFromPlist(text: string): string | null {
  const m = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
  return m ? unxml(m[1]!) : null;
}

/** systemd 의 따옴표 문자열 — `\`·`"` 는 escape, `%` 는 지정자라 `%%` */
const systemdQuoted = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
/** ExecStart 인자 — `$` 는 변수 치환이라 `$$`, 공백·따옴표가 있으면 따옴표로 */
const systemdArg = (s: string) =>
  /[\s"'\\]/.test(s) || s === ""
    ? systemdQuoted(s).replace(/\$/g, "$$$$")
    : s.replace(/%/g, "%%").replace(/\$/g, "$$$$");

export function renderSystemdUnit(o: { unit: string; execStart: string[]; path: string }): string {
  return [
    `# ${GENERATED_MARK} — 손으로 고치면 다음 install 이 .bak 으로 남기고 덮는다`,
    "[Unit]",
    "Description=dodok runner",
    "After=network-online.target",
    "StartLimitIntervalSec=300",
    "StartLimitBurst=5",
    "",
    "[Service]",
    `ExecStart=${o.execStart.map(systemdArg).join(" ")}`,
    `Environment=${systemdQuoted(`PATH=${o.path}`)}`,
    `Environment=${SERVICE_ENV}=systemd`,
    `Environment=${systemdArg(`${SERVICE_NAME_ENV}=${o.unit}`)}`,
    "# 코드 1·비정상 종료는 다시 띄우고, 2(토큰·프로토콜)는 다시 띄우지 않는다",
    "Restart=on-failure",
    "RestartPreventExitStatus=2",
    "RestartSec=10",
    "TimeoutStopSec=30",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/**
 * install 전 설정 검사 — --check-config 와 같은 로더. tokenFile 이 없으면(env 토큰) 거절한다. env 토큰 자리에 자리표시 값을 넣어
 * 읽는다 — 그래야 tokenFile 없는 설정이 「러너 토큰이 없습니다」 대신 tokenFile 안내로 끝난다(tokenFile 이 있으면 로더가 env 를 보지 않는다)
 */
export function checkServiceConfig(
  configPath: string,
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean = existsSync,
): { ok: true } | { ok: false; message: string } {
  if (!exists(configPath)) return { ok: false, message: NO_CONFIG_MESSAGE };
  let loaded;
  try {
    loaded = loadRunnerConfig(configPath, { ...env, DODOK_RUNNER_TOKEN: "service-check" });
  } catch (error) {
    return {
      ok: false,
      message: error instanceof RunnerConfigError ? error.message : "설정을 읽지 못했습니다",
    };
  }
  if (loaded.config.tokenFile === undefined) return { ok: false, message: ENV_TOKEN_MESSAGE };
  return { ok: true };
}

export type CmdResult = { code: number; stdout: string; stderr: string };

export type ServiceDeps = {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  user: string;
  /** 서비스에 박는 node 절대 경로(launchedNodePath) — 서비스는 node 를 PATH 에서 찾지 않는다 */
  execPath: string;
  /** 러너 진입 파일의 실제 경로(realpath(process.argv[1])) */
  entry: () => string;
  /** 지금 셸의 PATH — 설치본 claude·npm 을 찾는 데 쓴다 */
  path: string | undefined;
  run: (file: string, args: string[]) => Promise<CmdResult>;
  /** 출력을 이 터미널로 잇는다(logs) — 종료 코드 */
  runInherit: (file: string, args: string[]) => Promise<number>;
  exists: (p: string) => boolean;
  readFile: (p: string) => string;
  writeFile: (p: string, text: string) => void;
  mkdir: (p: string) => void;
  remove: (p: string) => void;
  checkConfig: (configPath: string) => { ok: true } | { ok: false; message: string };
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  err: (line: string) => void;
};

export type ServiceOptions = {
  configPath: string;
  follow?: boolean;
  /** status --json — 앱이 읽는 한 줄(ServiceStatusJson). 등록 여부·지원 OS 와 무관하게 0 으로 끝난다 */
  json?: boolean;
};

/** status --json 의 한 줄 — 키 순서도 계약이다(데스크톱 앱 계획 Task 3) */
export type ServiceStatusJson = {
  kind: ServiceKind | null;
  registered: boolean;
  running: boolean;
  pid: number | null;
  lastExit: number | null;
  name: string | null;
};

const printStatusJson = (deps: ServiceDeps, s: ServiceStatusJson): number => {
  deps.out(
    JSON.stringify({
      kind: s.kind,
      registered: s.registered,
      running: s.running,
      pid: s.pid,
      lastExit: s.lastExit,
      name: s.name,
    }),
  );
  return 0;
};

/** 서비스 명령 하나 — 종료 코드를 돌려준다 */
export async function runServiceCommand(
  action: ServiceAction,
  opts: ServiceOptions,
  deps: ServiceDeps,
): Promise<number> {
  const kind = serviceKindFor(deps.platform);
  if (!kind) {
    if (action === "status" && opts.json)
      return printStatusJson(deps, {
        kind: null,
        registered: false,
        running: false,
        pid: null,
        lastExit: null,
        name: null,
      });
    deps.err(`dodok-runner: ${UNSUPPORTED_OS_MESSAGE}`);
    return 1;
  }
  const names = serviceNamesOnDisk(kind, opts.configPath, deps);
  if (names.takenBy !== undefined) {
    // 그 이름의 서비스는 다른 설정의 것 — 이 설정은 등록돼 있지 않은 것으로 보고, 다른 명령은 그 서비스를 건드리지 않고 멈춘다
    if (action === "status" && opts.json)
      return printStatusJson(deps, {
        kind,
        registered: false,
        running: false,
        pid: null,
        lastExit: null,
        name: kind === "launchd" ? names.label : names.unit,
      });
    deps.err(`dodok-runner: ${takenByMessage(names.takenBy)}`);
    return 1;
  }
  return kind === "launchd" ? launchd(action, opts, deps) : systemd(action, opts, deps);
}

const isExecutableFile = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * 서비스에 박을 node 경로 — 띄운 경로(링크)를 지킨다. process.execPath 는 이미 실제 경로라 Homebrew node 면
 * /opt/homebrew/Cellar/node/<판>/bin/node 이고, brew upgrade node 가 그 판 디렉터리를 지우면 서비스가 못 뜬다.
 * argv0 가 절대 경로면 그것, 이름뿐이면 PATH 에서 찾은 첫 실행 파일(realpath 하지 않는다). 그 경로가 execPath 와 같은 파일일 때만
 * 쓰고, 아니면(다른 node · mise·asdf shim · 못 찾음) execPath
 */
export function launchedNodePath(o: {
  execPath: string;
  /** process.argv0 — 띄울 때 적은 그대로 */
  argv0: string;
  /** 띄운 셸의 PATH */
  path: string | undefined;
  realpath?: (p: string) => string;
  isExecutable?: (p: string) => boolean;
}): string {
  const realpath = o.realpath ?? ((p: string) => realpathSync(p));
  const isExecutable = o.isExecutable ?? isExecutableFile;
  let candidate: string | undefined;
  if (isAbsolute(o.argv0)) candidate = o.argv0;
  else if (o.argv0 !== "" && !o.argv0.includes("/"))
    candidate = (o.path ?? "")
      .split(delimiter)
      .filter((dir) => isAbsolute(dir))
      .map((dir) => join(dir, o.argv0))
      .find((p) => isExecutable(p));
  if (candidate === undefined || !isExecutable(candidate)) return o.execPath;
  try {
    return realpath(candidate) === realpath(o.execPath) ? candidate : o.execPath;
  } catch {
    return o.execPath;
  }
}

/** install 이 짓는 실행 줄 — node 절대 경로 + 진입 파일 실제 경로 + (기본 자리가 아니면) --config 절대 경로 */
export function serviceProgramArguments(
  configPath: string,
  deps: Pick<ServiceDeps, "execPath" | "entry" | "home">,
) {
  const abs = normalizeConfigPath(configPath, deps.home);
  const isDefault = abs === normalizeConfigPath(resolveConfigPath(undefined, deps.home), deps.home);
  return [deps.execPath, deps.entry(), ...(isDefault ? [] : ["--config", abs])];
}

function preflight(opts: ServiceOptions, deps: ServiceDeps): boolean {
  const checked = deps.checkConfig(opts.configPath);
  if (!checked.ok) {
    deps.err(`dodok-runner: ${checked.message}`);
    return false;
  }
  return true;
}

const TERMINAL_NOTE =
  "터미널에서 같은 설정의 러너를 실행 중이면 종료하세요. 같은 토큰이면 서비스만 연결되고 터미널의 러너는 코드 2로 종료됩니다";

/** 손으로 쓴(표지 없는) 서비스 파일은 덮기 전에 <경로>.bak 으로 남기고 알린다 */
function backupHandWritten(deps: ServiceDeps, path: string): void {
  if (!deps.exists(path)) return;
  const text = deps.readFile(path);
  if (text.includes(GENERATED_MARK)) return;
  deps.writeFile(`${path}.bak`, text);
  deps.out(`직접 작성한 서비스 파일을 덮어씁니다. 이전 파일은 ${path}.bak`);
}

function fail(deps: ServiceDeps, what: string, r: CmdResult): number {
  const detail = (r.stderr || r.stdout).trim().split("\n").slice(-1)[0] ?? "";
  deps.err(`dodok-runner: ${what}에 실패했습니다(코드 ${r.code})${detail ? ` — ${detail}` : ""}`);
  return 1;
}

// ── launchd ────────────────────────────────────────────────────────────────────────────────────────────────

type LaunchdState = { loaded: boolean; running: boolean; pid: number | null; lastExit: number | null };

export function parseLaunchctlPrint(r: CmdResult): LaunchdState {
  if (r.code !== 0) return { loaded: false, running: false, pid: null, lastExit: null };
  const state = /^\s*state = (\S+)/m.exec(r.stdout)?.[1];
  const pid = /^\s*pid = (\d+)/m.exec(r.stdout)?.[1];
  const lastExit = /^\s*last exit code = (-?\d+)/m.exec(r.stdout)?.[1];
  return {
    loaded: true,
    running: state === "running",
    pid: pid === undefined ? null : Number(pid),
    lastExit: lastExit === undefined ? null : Number(lastExit),
  };
}

async function launchd(action: ServiceAction, opts: ServiceOptions, deps: ServiceDeps): Promise<number> {
  const { label } = serviceNamesOnDisk("launchd", opts.configPath, deps);
  const plistPath = plistPathFor(deps.home, label);
  const domain = `gui/${deps.uid}`;
  const target = `${domain}/${label}`;
  const state = async () => parseLaunchctlPrint(await deps.run("launchctl", ["print", target]));
  const installed = deps.exists(plistPath);
  const logPath = () =>
    (installed ? logPathFromPlist(deps.readFile(plistPath)) : null) ??
    join(dirname(opts.configPath), "logs", "runner.log");

  // bootout 직후에는 launchd 가 그 잡을 다 치우기 전이라 bootstrap 이 「5: Input/output error」로 실패할 수 있다 — 잠깐 기다려 다시
  const bootstrap = async (): Promise<CmdResult> => {
    let r: CmdResult = { code: 1, stdout: "", stderr: "" };
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await deps.sleep(1000);
      r = await deps.run("launchctl", ["bootstrap", domain, plistPath]);
      if (r.code === 0) return r;
    }
    return r;
  };

  switch (action) {
    case "install": {
      if (!preflight(opts, deps)) return 1;
      const log = join(dirname(opts.configPath), "logs", "runner.log");
      deps.mkdir(dirname(log));
      deps.mkdir(dirname(plistPath));
      const before = await state();
      if (before.loaded) {
        const out = await deps.run("launchctl", ["bootout", target]);
        if (out.code !== 0) return fail(deps, "기존 서비스 해제(launchctl bootout)", out);
      }
      backupHandWritten(deps, plistPath);
      deps.writeFile(
        plistPath,
        renderLaunchdPlist({
          label,
          programArguments: serviceProgramArguments(opts.configPath, deps),
          path: deps.path ?? "/usr/bin:/bin:/usr/sbin:/sbin",
          logPath: log,
        }),
      );
      // launchctl disable 로 꺼 둔 적이 있으면 bootstrap 이 실패한다 — 켜 둔다(결과는 보지 않는다)
      await deps.run("launchctl", ["enable", target]);
      const r = await bootstrap();
      if (r.code !== 0) return fail(deps, "서비스 등록(launchctl bootstrap)", r);
      deps.out(
        `서비스를 ${before.loaded || installed ? "다시 " : ""}등록하고 시작했습니다: launchd ${label} (${plistPath})`,
      );
      deps.out(`로그: ${log}\ndodok-runner service logs -f에서 ‘연결됨’을 확인하세요`);
      deps.out(TERMINAL_NOTE);
      return 0;
    }
    case "uninstall": {
      const s = await state();
      if (!installed && !s.loaded) {
        deps.out(NOT_REGISTERED);
        return 0;
      }
      if (s.loaded) {
        const r = await deps.run("launchctl", ["bootout", target]);
        if (r.code !== 0) return fail(deps, "서비스 해제(launchctl bootout)", r);
      }
      const log = logPath();
      if (installed) deps.remove(plistPath);
      deps.out(`서비스를 해제했습니다. 설정, 토큰, 로그(${log})는 남아 있습니다`);
      return 0;
    }
    case "start":
    case "restart": {
      if (!installed) {
        deps.err(`dodok-runner: ${NOT_INSTALLED_MESSAGE}`);
        return 1;
      }
      const s = await state();
      if (!s.loaded) {
        const r = await bootstrap();
        if (r.code !== 0) return fail(deps, "서비스 시작(launchctl bootstrap)", r);
        deps.out("서비스를 시작했습니다");
        return 0;
      }
      if (action === "start" && s.running) {
        deps.out(`이미 실행 중입니다${s.pid ? ` (pid ${s.pid})` : ""}`);
        return 0;
      }
      const r = await deps.run("launchctl", ["kickstart", ...(action === "restart" ? ["-k"] : []), target]);
      if (r.code !== 0)
        return fail(deps, `서비스 ${action === "restart" ? "다시 시작" : "시작"}(launchctl kickstart)`, r);
      deps.out(action === "restart" ? "서비스를 다시 시작했습니다" : "서비스를 시작했습니다");
      return 0;
    }
    case "stop": {
      if (!installed) {
        deps.err(`dodok-runner: ${NOT_INSTALLED_MESSAGE}`);
        return 1;
      }
      const s = await state();
      if (!s.running) {
        deps.out("실행 중이 아닙니다");
        return 0;
      }
      // SIGTERM — Ctrl+C 와 같은 정상 종료라 KeepAlive(Crashed)가 다시 띄우지 않는다. 다음 로그인에는 다시 뜬다
      const r = await deps.run("launchctl", ["kill", "TERM", target]);
      if (r.code !== 0) return fail(deps, "서비스 중지(launchctl kill TERM)", r);
      deps.out("중지 중입니다. 실행 중인 작업을 중지하고 종료합니다(최대 약 11초)");
      for (let waited = 0; waited < 35_000; waited += 500) {
        await deps.sleep(500);
        if (!(await state()).running) {
          deps.out(
            "중지했습니다. 다음에 로그인하면 다시 시작합니다(지금 시작하려면 dodok-runner service start)",
          );
          return 0;
        }
      }
      deps.err("dodok-runner: 아직 종료되지 않았습니다. dodok-runner service status로 다시 확인하세요");
      return 1;
    }
    case "status": {
      const s = await state();
      if (opts.json)
        return printStatusJson(deps, {
          kind: "launchd",
          registered: installed || s.loaded,
          running: s.running,
          pid: s.pid,
          lastExit: s.lastExit,
          name: label,
        });
      if (!installed && !s.loaded) {
        deps.out(`등록: 아니오(등록하려면 dodok-runner service install)`);
        return 1;
      }
      deps.out(
        `등록: 예, launchd ${label} (${plistPath})${s.loaded ? "" : " · 시작되지 않음(start로 시작합니다)"}`,
      );
      deps.out(`상태: ${s.running ? `실행 중${s.pid ? ` (pid ${s.pid})` : ""}` : "중지됨"}`);
      if (s.lastExit !== null)
        deps.out(`마지막 종료 코드: ${s.lastExit}${s.lastExit === 2 ? ` — ${EXIT_2_HINT}` : ""}`);
      deps.out(`로그: ${logPath()}`);
      return 0;
    }
    case "logs": {
      const log = logPath();
      if (!deps.exists(log)) {
        deps.err(`dodok-runner: 로그가 아직 없습니다: ${log}`);
        return 1;
      }
      return deps.runInherit("tail", ["-n", "200", ...(opts.follow ? ["-f"] : []), log]);
    }
  }
}

// ── systemd ────────────────────────────────────────────────────────────────────────────────────────────────

export function parseSystemctlShow(stdout: string): Record<string, string> {
  return Object.fromEntries(
    stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

async function systemd(action: ServiceAction, opts: ServiceOptions, deps: ServiceDeps): Promise<number> {
  const { unit } = serviceNamesOnDisk("systemd", opts.configPath, deps);
  const unitPath = unitPathFor(deps.home, unit);
  const ctl = (...args: string[]) => deps.run("systemctl", ["--user", ...args]);
  const installed = deps.exists(unitPath);
  const journal = `journalctl --user -u ${unit}`;
  const needInstalled = () => {
    if (installed) return true;
    deps.err(`dodok-runner: ${NOT_INSTALLED_MESSAGE}`);
    return false;
  };

  switch (action) {
    case "install": {
      if (!preflight(opts, deps)) return 1;
      deps.mkdir(dirname(unitPath));
      backupHandWritten(deps, unitPath);
      deps.writeFile(
        unitPath,
        renderSystemdUnit({
          unit,
          execStart: serviceProgramArguments(opts.configPath, deps),
          path: deps.path ?? "/usr/local/bin:/usr/bin:/bin",
        }),
      );
      let r = await ctl("daemon-reload");
      if (r.code !== 0) return fail(deps, "systemctl --user daemon-reload", r);
      r = await ctl("enable", "--now", unit);
      if (r.code !== 0) return fail(deps, "서비스 등록(systemctl --user enable --now)", r);
      // 이미 돌던 서비스는 enable --now 가 다시 띄우지 않는다 — 새 파일로 다시 시작
      if (installed) {
        r = await ctl("restart", unit);
        if (r.code !== 0) return fail(deps, "서비스 다시 시작(systemctl --user restart)", r);
      }
      deps.out(
        `서비스를 ${installed ? "다시 " : ""}등록하고 시작했습니다: systemd 사용자 서비스 ${unit} (${unitPath})`,
      );
      const linger = await deps.run("loginctl", ["enable-linger", deps.user]);
      if (linger.code !== 0)
        deps.out(
          `로그아웃하면 러너도 중지됩니다. 계속 실행하려면 sudo loginctl enable-linger ${deps.user}를 한 번 실행하세요`,
        );
      deps.out(`로그: ${journal}\ndodok-runner service logs -f에서 ‘연결됨’을 확인하세요`);
      deps.out(TERMINAL_NOTE);
      return 0;
    }
    case "uninstall": {
      if (!installed) {
        deps.out(NOT_REGISTERED);
        return 0;
      }
      const r = await ctl("disable", "--now", unit);
      if (r.code !== 0) return fail(deps, "서비스 해제(systemctl --user disable --now)", r);
      deps.remove(unitPath);
      await ctl("daemon-reload");
      deps.out("서비스를 해제했습니다. 설정, 토큰, 로그(journal)는 남아 있습니다");
      return 0;
    }
    case "start":
    case "stop":
    case "restart": {
      if (!needInstalled()) return 1;
      if (action === "stop") deps.out("중지 중입니다. 실행 중인 작업을 중지하고 종료합니다(최대 약 11초)");
      const r = await ctl(action, unit);
      if (r.code !== 0) return fail(deps, `systemctl --user ${action}`, r);
      deps.out(
        action === "stop"
          ? "중지했습니다. 다음에 로그인하면(linger면 부팅하면) 다시 시작합니다"
          : action === "restart"
            ? "서비스를 다시 시작했습니다"
            : "서비스를 시작했습니다",
      );
      return 0;
    }
    case "status": {
      if (!installed) {
        if (opts.json)
          return printStatusJson(deps, {
            kind: "systemd",
            registered: false,
            running: false,
            pid: null,
            lastExit: null,
            name: unit,
          });
        deps.out(`등록: 아니오(등록하려면 dodok-runner service install)`);
        return 1;
      }
      const r = await ctl(
        "show",
        unit,
        "-p",
        "ActiveState,SubState,MainPID,ExecMainCode,ExecMainStatus,Result",
      );
      const p = parseSystemctlShow(r.stdout);
      const pid = Number(p.MainPID ?? "0");
      if (opts.json)
        return printStatusJson(deps, {
          kind: "systemd",
          registered: true,
          running: p.ActiveState === "active",
          pid: pid > 0 ? pid : null,
          // ExecMainCode 1 = 스스로 끝남(CLD_EXITED) — 그때만 ExecMainStatus 가 종료 코드다
          lastExit:
            p.ExecMainCode === "1" && p.ExecMainStatus !== undefined ? Number(p.ExecMainStatus) : null,
          name: unit,
        });
      deps.out(`등록: 예, systemd 사용자 서비스 ${unit} (${unitPath})`);
      deps.out(
        `상태: ${p.ActiveState === "active" ? `실행 중${pid > 0 ? ` (pid ${pid})` : ""}` : `중지됨(${p.ActiveState ?? "알 수 없음"}${p.SubState ? `/${p.SubState}` : ""})`}`,
      );
      // ExecMainCode 1 = 스스로 끝남(CLD_EXITED) — 그때만 ExecMainStatus 가 종료 코드다
      if (p.ActiveState !== "active" && p.ExecMainCode === "1" && p.ExecMainStatus !== undefined) {
        const code = Number(p.ExecMainStatus);
        deps.out(`마지막 종료 코드: ${code}${code === 2 ? ` — ${EXIT_2_HINT}` : ""}`);
      }
      deps.out(`로그: ${journal}`);
      return 0;
    }
    case "logs":
      return deps.runInherit("journalctl", [
        "--user",
        "-u",
        unit,
        "-n",
        "200",
        "--no-pager",
        ...(opts.follow ? ["-f"] : []),
      ]);
  }
}

// ── 터미널 러너의 시작 안내 ──────────────────────────────────────────────────────────────────────────────────
// docs/superpowers/specs/2026-12-03-runner-service-hint-design.md — 터미널에서 띄운 러너가 서비스 상태를 한 번 보고 한 줄 남긴다.
// 서비스 이름은 그 러너의 --config 로 고른다(serviceNames). 못 읽으면 아무것도 남기지 않는다 — 안내 때문에 시작이 늦어지지 않게

export const SERVICE_HINT_NOT_REGISTERED =
  "백그라운드로 두려면: dodok-runner service install (재부팅 뒤 자동 시작)";
export const SERVICE_HINT_STOPPED =
  "서비스가 꺼져 있습니다. 켜려면 Ctrl+C로 이 러너를 종료하고 dodok-runner service start";
export const SERVICE_HINT_RUNNING =
  "서비스로 실행 중인 러너가 있습니다. 둘을 함께 실행하면 하나의 연결이 끊깁니다";
export const SERVICE_HINT_TIMEOUT_MS = 3000;

export type ServiceHint = { level: "info" | "warn"; text: string };
type HintState = "absent" | "stopped" | "running";

/** launchctl print 가 「없는 서비스」에 내는 코드 — 그 밖의 실패는 상태를 못 읽은 것 */
const LAUNCHCTL_NOT_FOUND = 113;

async function readHintState(
  kind: ServiceKind,
  configPath: string,
  deps: Pick<ServiceDeps, "home" | "uid" | "run" | "exists" | "readFile">,
): Promise<HintState | null> {
  const { label, unit, takenBy } = serviceNamesOnDisk(kind, configPath, deps);
  // 그 이름은 다른 설정의 서비스 — 이 러너의 상태가 아니므로 안내하지 않는다
  if (takenBy !== undefined) return null;
  if (kind === "launchd") {
    const plistPath = plistPathFor(deps.home, label);
    const r = await deps.run("launchctl", ["print", `gui/${deps.uid}/${label}`]);
    if (r.code !== 0 && r.code !== LAUNCHCTL_NOT_FOUND) return null;
    const s = parseLaunchctlPrint(r);
    if (s.running) return "running";
    return s.loaded || deps.exists(plistPath) ? "stopped" : "absent";
  }
  const unitPath = unitPathFor(deps.home, unit);
  if (!deps.exists(unitPath)) return "absent";
  const r = await deps.run("systemctl", ["--user", "show", unit, "-p", "ActiveState"]);
  if (r.code !== 0) return null;
  return parseSystemctlShow(r.stdout).ActiveState === "active" ? "running" : "stopped";
}

/** 터미널 러너가 시작 때 남길 한 줄 — 서비스로 뜬 러너·지원 안 되는 OS·못 읽음(실패·상한 초과)이면 null. 던지지 않는다 */
export async function serviceHint(
  deps: Pick<ServiceDeps, "platform" | "home" | "uid" | "run" | "exists" | "readFile">,
  /** configPath — 그 러너의 설정(없으면 기본 자리) */
  o: { env: NodeJS.ProcessEnv; configPath?: string; timeoutMs?: number },
): Promise<ServiceHint | null> {
  if (o.env[SERVICE_ENV]) return null;
  const kind = serviceKindFor(deps.platform);
  if (!kind) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), o.timeoutMs ?? SERVICE_HINT_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const configPath = o.configPath ?? resolveConfigPath(undefined, deps.home);
    const state = await Promise.race([readHintState(kind, configPath, deps).catch(() => null), timeout]);
    if (state === "absent") return { level: "info", text: SERVICE_HINT_NOT_REGISTERED };
    if (state === "stopped") return { level: "info", text: SERVICE_HINT_STOPPED };
    if (state === "running") return { level: "warn", text: SERVICE_HINT_RUNNING };
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── 실제 deps ──────────────────────────────────────────────────────────────────────────────────────────────

export function nodeServiceDeps(o: {
  home: string;
  env: NodeJS.ProcessEnv;
  argv: string[];
  /** 시험용 — 없으면 process.argv0·process.execPath */
  argv0?: string;
  execPath?: string;
}): ServiceDeps {
  return {
    platform: process.platform,
    home: o.home,
    uid: process.getuid?.() ?? 0,
    user: o.env.USER || userInfo().username,
    execPath: launchedNodePath({
      execPath: o.execPath ?? process.execPath,
      argv0: o.argv0 ?? process.argv0,
      path: o.env.PATH,
    }),
    entry: () => realpathSync(o.argv[1] ?? ""),
    path: o.env.PATH,
    run: (file, args) =>
      new Promise((resolve) => {
        execFile(file, args, { env: o.env, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 127) : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        });
      }),
    runInherit: (file, args) =>
      new Promise((resolve) => {
        const child = spawn(file, args, { env: o.env, stdio: "inherit" });
        child.on("error", () => resolve(127));
        child.on("exit", (code, signal) => resolve(code ?? (signal ? 130 : 1)));
      }),
    exists: existsSync,
    readFile: (p) => readFileSync(p, "utf8"),
    writeFile: (p, text) => writeFileSync(p, text, { mode: 0o644 }),
    mkdir: (p) => mkdirSync(p, { recursive: true, mode: 0o700 }),
    remove: (p) => rmSync(p, { force: true }),
    checkConfig: (configPath) => checkServiceConfig(configPath, o.env),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}
