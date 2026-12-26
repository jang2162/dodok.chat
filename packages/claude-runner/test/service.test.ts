import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkServiceConfig,
  ENV_TOKEN_MESSAGE,
  EXIT_2_HINT,
  launchedNodePath,
  logPathFromPlist,
  NO_CONFIG_MESSAGE,
  nodeServiceDeps,
  NOT_INSTALLED_MESSAGE,
  parseLaunchctlPrint,
  renderLaunchdPlist,
  renderSystemdUnit,
  runServiceCommand,
  SERVICE_HINT_NOT_REGISTERED,
  SERVICE_HINT_RUNNING,
  SERVICE_HINT_STOPPED,
  serviceHint,
  serviceNames,
  serviceProgramArguments,
  serviceRestartCommand,
  takenByMessage,
  UNSUPPORTED_OS_MESSAGE,
  type CmdResult,
  type ServiceAction,
  type ServiceDeps,
} from "../src/service";

// dodok-runner service — OS 명령·파일은 가짜로. 생성 파일 값은 docs/guides/docker-deploy.md 「백그라운드로 띄우기」와 같아야 한다

const HOME = "/Users/u";
const PLIST = `${HOME}/Library/LaunchAgents/chat.dodok.runner.plist`;
const UNIT = `${HOME}/.config/systemd/user/dodok-runner.service`;
const DEFAULT_CONFIG = `${HOME}/.dodok-runner/config.json`;
const ENTRY = "/g/lib/node_modules/@dodok/runner/dist/main.js";

const RUNNING = `gui/501/chat.dodok.runner = {
\tactive count = 1
\tpath = ${PLIST}
\tstate = running
\tpid = 4242
\tlast exit code = (never exited)
}`;
const EXITED_2 = `gui/501/chat.dodok.runner = {
\tstate = not running
\tlast exit code = 2
}`;

type Responder = (file: string, args: string[]) => CmdResult | undefined;

function harness(
  o: { platform?: NodeJS.Platform; files?: Record<string, string>; respond?: Responder } = {},
) {
  const files = new Map(Object.entries(o.files ?? {}));
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const ok = (stdout = ""): CmdResult => ({ code: 0, stdout, stderr: "" });
  const deps: ServiceDeps = {
    platform: o.platform ?? "darwin",
    home: HOME,
    uid: 501,
    user: "u",
    execPath: "/opt/node/bin/node",
    entry: () => ENTRY,
    path: "/opt/node/bin:/usr/bin:/bin",
    run: async (file, args) => {
      calls.push([file, ...args].join(" "));
      return o.respond?.(file, args) ?? ok();
    },
    runInherit: async (file, args) => {
      calls.push(`inherit ${[file, ...args].join(" ")}`);
      return 0;
    },
    exists: (p) => files.has(p),
    readFile: (p) => files.get(p) ?? "",
    writeFile: (p, text) => void files.set(p, text),
    mkdir: (p) => void calls.push(`mkdir ${p}`),
    remove: (p) => void files.delete(p),
    checkConfig: () => ({ ok: true }),
    sleep: async () => {},
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
  };
  const run = (action: ServiceAction, configPath = DEFAULT_CONFIG, follow = false) =>
    runServiceCommand(action, { configPath, follow }, deps);
  return { deps, files, calls, out, err, run };
}

/** launchctl print — 등록돼 있으면 그 출력, 아니면 113 */
const launchd =
  (printed: string | null): Responder =>
  (file, args) =>
    file === "launchctl" && args[0] === "print"
      ? printed === null
        ? { code: 113, stdout: "", stderr: "Could not find service" }
        : { code: 0, stdout: printed, stderr: "" }
      : undefined;

describe("생성 파일 — docker-deploy.md 「백그라운드로 띄우기」와 같은 값", () => {
  it("plist — 라벨·RunAtLoad·KeepAlive(Crashed)·ExitTimeOut 30·로그, env 는 PATH·DODOK_RUNNER_SERVICE·DODOK_RUNNER_SERVICE_NAME 뿐", () => {
    const text = renderLaunchdPlist({
      label: "chat.dodok.runner",
      programArguments: ["/opt/node/bin/node", ENTRY, "--config", "/c/a&b.json"],
      path: "/opt/node/bin:/usr/bin",
      logPath: "/c/logs/runner.log",
    });
    expect(text).toContain("<key>Label</key><string>chat.dodok.runner</string>");
    expect(text).toContain(
      [
        "  <array>",
        "    <string>/opt/node/bin/node</string>",
        `    <string>${ENTRY}</string>`,
        "    <string>--config</string>",
        "    <string>/c/a&amp;b.json</string>",
        "  </array>",
      ].join("\n"),
    );
    expect(text).toContain(
      [
        "  <dict>",
        "    <key>PATH</key><string>/opt/node/bin:/usr/bin</string>",
        "    <key>DODOK_RUNNER_SERVICE</key><string>launchd</string>",
        "    <key>DODOK_RUNNER_SERVICE_NAME</key><string>chat.dodok.runner</string>",
        "  </dict>",
      ].join("\n"),
    );
    expect(text).toContain("<key>RunAtLoad</key><true/>");
    expect(text).toContain("<key>KeepAlive</key><dict><key>Crashed</key><true/></dict>");
    expect(text).toContain("<key>ExitTimeOut</key><integer>30</integer>");
    expect(text).toContain("<key>StandardOutPath</key><string>/c/logs/runner.log</string>");
    expect(text).toContain("<key>StandardErrorPath</key><string>/c/logs/runner.log</string>");
    expect(text).not.toMatch(/TOKEN|ANTHROPIC/);
    expect(logPathFromPlist(text)).toBe("/c/logs/runner.log");
  });

  it("unit — 코드 2 는 다시 띄우지 않고, 시작 한도·멈춤 대기·linger 대상", () => {
    const text = renderSystemdUnit({
      unit: "dodok-runner",
      execStart: ["/opt/node/bin/node", ENTRY, "--config", "/h/my runner/50%.json"],
      path: "/opt/node/bin:/usr/bin",
    });
    expect(text.split("\n")).toEqual([
      "# dodok-runner service install 이 만든 파일 — 손으로 고치면 다음 install 이 .bak 으로 남기고 덮는다",
      "[Unit]",
      "Description=dodok runner",
      "After=network-online.target",
      "StartLimitIntervalSec=300",
      "StartLimitBurst=5",
      "",
      "[Service]",
      `ExecStart=/opt/node/bin/node ${ENTRY} --config "/h/my runner/50%%.json"`,
      'Environment="PATH=/opt/node/bin:/usr/bin"',
      "Environment=DODOK_RUNNER_SERVICE=systemd",
      "Environment=DODOK_RUNNER_SERVICE_NAME=dodok-runner",
      "# 코드 1·비정상 종료는 다시 띄우고, 2(토큰·프로토콜)는 다시 띄우지 않는다",
      "Restart=on-failure",
      "RestartPreventExitStatus=2",
      "RestartSec=10",
      "TimeoutStopSec=30",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ]);
  });
});

describe("serviceRestartCommand — 원격 업데이트의 서비스 모드 다시 시작", () => {
  it("launchd 는 kickstart -k, systemd 는 --no-block restart, 그 밖은 null", () => {
    expect(serviceRestartCommand("launchd", 501)).toEqual({
      file: "launchctl",
      args: ["kickstart", "-k", "gui/501/chat.dodok.runner"],
    });
    expect(serviceRestartCommand("systemd", 1000)).toEqual({
      file: "systemctl",
      args: ["--user", "--no-block", "restart", "dodok-runner"],
    });
    expect(serviceRestartCommand(undefined, 501)).toBeNull();
    expect(serviceRestartCommand("1", 501)).toBeNull();
  });
});

describe("serviceNames — 설정 경로마다 서비스 이름(한 컴퓨터에 서비스 러너 둘)", () => {
  const OTHER = "/srv/r2/config.json";
  const h8 = (p: string) => createHash("sha256").update(p).digest("hex").slice(0, 8);

  it("serviceNames keeps the old names for the default config", () => {
    // 이미 설치된 사람의 서비스(chat.dodok.runner · dodok-runner)가 그대로 잡혀야 한다
    expect(serviceNames(DEFAULT_CONFIG, HOME)).toEqual({ label: "chat.dodok.runner", unit: "dodok-runner" });
    expect(serviceNames("~/.dodok-runner/config.json", HOME)).toEqual({
      label: "chat.dodok.runner",
      unit: "dodok-runner",
    });
  });

  it("serviceNames suffixes an 8-hex hash for another config path and is stable", () => {
    const h = h8(OTHER);
    expect(h).toMatch(/^[0-9a-f]{8}$/);
    expect(serviceNames(OTHER, HOME)).toEqual({ label: `chat.dodok.runner.${h}`, unit: `dodok-runner-${h}` });
    expect(serviceNames(OTHER, HOME)).toEqual(serviceNames(OTHER, HOME));
    // 홈 아래 다른 자리 — ~ 꼴과 절대 꼴이 같은 이름
    const inHome = `${HOME}/.dodok-runner-2/config.json`;
    expect(serviceNames("~/.dodok-runner-2/config.json", HOME)).toEqual(serviceNames(inHome, HOME));
    expect(serviceNames(inHome, HOME).label).toBe(`chat.dodok.runner.${h8(inHome)}`);
    expect(serviceNames(inHome, HOME).label).not.toBe(serviceNames(OTHER, HOME).label);
  });
});

describe("checkServiceConfig — install 전 설정 검사", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const setup = (token = true) => {
    dir = mkdtempSync(join(tmpdir(), "svc-"));
    mkdirSync(join(dir, "src"));
    if (token) {
      writeFileSync(join(dir, "token"), "drn_x\n");
      chmodSync(join(dir, "token"), 0o600);
    }
    return join(dir, "config.json");
  };
  const base = () => ({
    serverUrl: "https://dodok.example",
    roots: [{ id: "src", path: join(dir, "src") }],
    programs: { claude: {} },
  });

  it("tokenFile 이 있는 유효한 설정이면 통과", () => {
    const path = setup();
    writeFileSync(path, JSON.stringify({ ...base(), tokenFile: join(dir, "token") }));
    expect(checkServiceConfig(path, {})).toEqual({ ok: true });
  });

  it("env DODOK_RUNNER_TOKEN 으로만 토큰을 주는 설정은 거절 — env 에 토큰이 있어도", () => {
    const path = setup(false);
    writeFileSync(path, JSON.stringify(base()));
    expect(checkServiceConfig(path, { DODOK_RUNNER_TOKEN: "drn_x" })).toEqual({
      ok: false,
      message: ENV_TOKEN_MESSAGE,
    });
    expect(checkServiceConfig(path, {})).toEqual({ ok: false, message: ENV_TOKEN_MESSAGE });
  });

  it("설정 파일이 없으면 터미널에서 먼저 만들라고, 깨졌으면 로더의 사유", () => {
    const path = setup();
    expect(checkServiceConfig(path, {})).toEqual({ ok: false, message: NO_CONFIG_MESSAGE });
    writeFileSync(path, "{");
    expect(checkServiceConfig(path, {})).toEqual({ ok: false, message: "설정 파일이 JSON 형식이 아닙니다" });
  });
});

describe("runServiceCommand — launchd", () => {
  it("install — 설정 검사 → 로그 디렉터리 → plist → bootstrap, 기본 설정이면 --config 없이", async () => {
    const h = harness({ respond: launchd(null) });
    expect(await h.run("install")).toBe(0);
    expect(h.calls).toEqual([
      `mkdir ${HOME}/.dodok-runner/logs`,
      `mkdir ${HOME}/Library/LaunchAgents`,
      "launchctl print gui/501/chat.dodok.runner",
      "launchctl enable gui/501/chat.dodok.runner",
      `launchctl bootstrap gui/501 ${PLIST}`,
    ]);
    const plist = h.files.get(PLIST)!;
    expect(plist).toContain(`<string>/opt/node/bin/node</string>\n    <string>${ENTRY}</string>\n  </array>`);
    expect(plist).toContain("<key>PATH</key><string>/opt/node/bin:/usr/bin:/bin</string>");
    expect(logPathFromPlist(plist)).toBe(`${HOME}/.dodok-runner/logs/runner.log`);
    expect(h.out.join("\n")).toContain("코드 2로 종료됩니다");
  });

  it("install — 다른 설정 자리면 --config 절대 경로, 로그는 그 설정 옆", async () => {
    const h = harness({ respond: launchd(null) });
    expect(await h.run("install", "/srv/r2/config.json")).toBe(0);
    const { label } = serviceNames("/srv/r2/config.json", HOME);
    const plist = h.files.get(`${HOME}/Library/LaunchAgents/${label}.plist`)!;
    expect(plist).toContain("<string>--config</string>\n    <string>/srv/r2/config.json</string>");
    expect(logPathFromPlist(plist)).toBe("/srv/r2/logs/runner.log");
  });

  it("install — 이미 올라가 있으면 bootout 뒤 새 파일로 다시, bootstrap 실패는 몇 번 다시 시도", async () => {
    let bootstraps = 0;
    const h = harness({
      files: { [PLIST]: "old" },
      respond: (file, args) => {
        if (args[0] === "print") return { code: 0, stdout: RUNNING, stderr: "" };
        if (args[0] === "bootstrap" && ++bootstraps < 3)
          return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
        return undefined;
      },
    });
    expect(await h.run("install")).toBe(0);
    expect(h.calls.filter((c) => c.startsWith("launchctl"))).toEqual([
      "launchctl print gui/501/chat.dodok.runner",
      "launchctl bootout gui/501/chat.dodok.runner",
      "launchctl enable gui/501/chat.dodok.runner",
      `launchctl bootstrap gui/501 ${PLIST}`,
      `launchctl bootstrap gui/501 ${PLIST}`,
      `launchctl bootstrap gui/501 ${PLIST}`,
    ]);
    expect(h.files.get(PLIST)).not.toBe("old");
    expect(h.out.some((l) => l.includes("다시 등록하고"))).toBe(true);
  });

  it("install — 표지 없는 기존 plist 는 .bak 으로 남기고 알린다", async () => {
    const hand =
      '<plist version="1.0"><dict><key>Label</key><string>chat.dodok.runner</string></dict></plist>';
    const h = harness({ files: { [PLIST]: hand }, respond: launchd(RUNNING) });
    expect(await h.run("install")).toBe(0);
    expect(h.files.get(`${PLIST}.bak`)).toBe(hand);
    expect(h.out[0]).toBe(`직접 작성한 서비스 파일을 덮어씁니다. 이전 파일은 ${PLIST}.bak`);
    expect(h.files.get(PLIST)).toContain("dodok-runner service install 이 만든 파일");
  });

  it("install — 이 명령이 만든 파일은 알림 없이 다시 쓴다", async () => {
    const h = harness({
      files: { [PLIST]: renderPlistAt("/old/logs/runner.log") },
      respond: launchd(RUNNING),
    });
    expect(await h.run("install")).toBe(0);
    expect(h.files.has(`${PLIST}.bak`)).toBe(false);
    expect(h.out.join("\n")).not.toContain("손으로 쓴");
    expect(logPathFromPlist(h.files.get(PLIST)!)).toBe(`${HOME}/.dodok-runner/logs/runner.log`);
  });

  it("install — 설정 검사가 실패하면 아무것도 쓰지 않고 1", async () => {
    const h = harness({ respond: launchd(null) });
    h.deps.checkConfig = () => ({ ok: false, message: ENV_TOKEN_MESSAGE });
    expect(await h.run("install")).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.files.size).toBe(0);
    expect(h.err).toEqual([`dodok-runner: ${ENV_TOKEN_MESSAGE}`]);
  });

  it("uninstall — bootout 뒤 plist 만 지운다(설정·로그는 남긴다)", async () => {
    const h = harness({ files: { [PLIST]: renderPlistAt("/c/logs/runner.log") }, respond: launchd(RUNNING) });
    expect(await h.run("uninstall")).toBe(0);
    expect(h.calls).toEqual([
      "launchctl print gui/501/chat.dodok.runner",
      "launchctl bootout gui/501/chat.dodok.runner",
    ]);
    expect(h.files.has(PLIST)).toBe(false);
    expect(h.out[0]).toContain("/c/logs/runner.log");
  });

  it("start·stop·restart — 등록돼 있지 않으면 install 먼저", async () => {
    for (const action of ["start", "stop", "restart"] as const) {
      const h = harness({ respond: launchd(null) });
      expect(await h.run(action)).toBe(1);
      expect(h.err).toEqual([`dodok-runner: ${NOT_INSTALLED_MESSAGE}`]);
    }
  });

  it("stop 은 SIGTERM 을 보내고 끝날 때까지 기다린다, restart 는 kickstart -k, start 는 kickstart", async () => {
    let running = true;
    const stop = harness({
      files: { [PLIST]: "x" },
      respond: (file, args) => {
        if (args[0] === "print") return { code: 0, stdout: running ? RUNNING : EXITED_2, stderr: "" };
        if (args[0] === "kill") running = false;
        return undefined;
      },
    });
    expect(await stop.run("stop")).toBe(0);
    expect(stop.calls).toContain("launchctl kill TERM gui/501/chat.dodok.runner");

    const restart = harness({ files: { [PLIST]: "x" }, respond: launchd(RUNNING) });
    expect(await restart.run("restart")).toBe(0);
    expect(restart.calls).toContain("launchctl kickstart -k gui/501/chat.dodok.runner");

    const start = harness({ files: { [PLIST]: "x" }, respond: launchd(EXITED_2) });
    expect(await start.run("start")).toBe(0);
    expect(start.calls).toContain("launchctl kickstart gui/501/chat.dodok.runner");

    // 올라가 있지 않으면(bootout 된 채) bootstrap 으로
    const boot = harness({ files: { [PLIST]: "x" }, respond: launchd(null) });
    expect(await boot.run("start")).toBe(0);
    expect(boot.calls).toContain(`launchctl bootstrap gui/501 ${PLIST}`);
  });

  it("status — pid·마지막 종료 코드·로그 자리, 코드 2 면 안내", async () => {
    const running = harness({
      files: { [PLIST]: renderPlistAt("/c/logs/runner.log") },
      respond: launchd(RUNNING),
    });
    expect(await running.run("status")).toBe(0);
    expect(running.out).toEqual([
      `등록: 예 — launchd chat.dodok.runner (${PLIST})`,
      "상태: 실행 중 (pid 4242)",
      "로그: /c/logs/runner.log",
    ]);
    const exited = harness({
      files: { [PLIST]: renderPlistAt("/c/logs/runner.log") },
      respond: launchd(EXITED_2),
    });
    expect(await exited.run("status")).toBe(0);
    expect(exited.out).toContain(`마지막 종료 코드: 2 — ${EXIT_2_HINT}`);
    const none = harness({ respond: launchd(null) });
    expect(await none.run("status")).toBe(1);
  });

  it("logs — 로그 파일 끝 200줄, -f 면 따라간다", async () => {
    const log = "/c/logs/runner.log";
    const h = harness({ files: { [PLIST]: renderPlistAt(log), [log]: "" }, respond: launchd(RUNNING) });
    expect(await h.run("logs", DEFAULT_CONFIG, true)).toBe(0);
    expect(h.calls).toContain(`inherit tail -n 200 -f ${log}`);
  });

  it("parseLaunchctlPrint — 첫 state 줄", () => {
    expect(parseLaunchctlPrint({ code: 0, stdout: RUNNING, stderr: "" })).toEqual({
      loaded: true,
      running: true,
      pid: 4242,
      lastExit: null,
    });
  });
});

describe("runServiceCommand — systemd", () => {
  const show =
    (stdout: string): Responder =>
    (file, args) =>
      file === "systemctl" && args[1] === "show" ? { code: 0, stdout, stderr: "" } : undefined;

  it("install — unit 을 쓰고 daemon-reload → enable --now → linger, linger 실패는 안내", async () => {
    const h = harness({
      platform: "linux",
      respond: (file) => (file === "loginctl" ? { code: 1, stdout: "", stderr: "denied" } : undefined),
    });
    expect(await h.run("install")).toBe(0);
    expect(h.calls).toEqual([
      `mkdir ${HOME}/.config/systemd/user`,
      "systemctl --user daemon-reload",
      "systemctl --user enable --now dodok-runner",
      "loginctl enable-linger u",
    ]);
    expect(h.files.get(UNIT)).toContain(`ExecStart=/opt/node/bin/node ${ENTRY}\n`);
    expect(h.out.join("\n")).toContain("sudo loginctl enable-linger u");
  });

  it("install — 이미 있으면 새 파일로 restart", async () => {
    const h = harness({ platform: "linux", files: { [UNIT]: "old" } });
    expect(await h.run("install")).toBe(0);
    expect(h.calls).toContain("systemctl --user restart dodok-runner");
  });

  it("install — 표지 없는 기존 unit 은 .bak 으로 남기고 알리고, 이 명령이 만든 unit 은 알림 없이 다시 쓴다", async () => {
    const h = harness({ platform: "linux", files: { [UNIT]: "[Service]\nExecStart=/x\n" } });
    expect(await h.run("install")).toBe(0);
    expect(h.files.get(`${UNIT}.bak`)).toBe("[Service]\nExecStart=/x\n");
    expect(h.out[0]).toBe(`직접 작성한 서비스 파일을 덮어씁니다. 이전 파일은 ${UNIT}.bak`);

    const again = harness({ platform: "linux", files: { [UNIT]: h.files.get(UNIT)! } });
    expect(await again.run("install")).toBe(0);
    expect(again.files.has(`${UNIT}.bak`)).toBe(false);
    expect(again.out.join("\n")).not.toContain("손으로 쓴");
  });

  it("uninstall·start·stop·restart·logs", async () => {
    const h = harness({ platform: "linux", files: { [UNIT]: "x" } });
    for (const a of ["start", "stop", "restart"] as const) expect(await h.run(a)).toBe(0);
    expect(await h.run("logs", DEFAULT_CONFIG, true)).toBe(0);
    expect(await h.run("uninstall")).toBe(0);
    expect(h.calls).toEqual([
      "systemctl --user start dodok-runner",
      "systemctl --user stop dodok-runner",
      "systemctl --user restart dodok-runner",
      "inherit journalctl --user -u dodok-runner -n 200 --no-pager -f",
      "systemctl --user disable --now dodok-runner",
      "systemctl --user daemon-reload",
    ]);
    expect(h.files.has(UNIT)).toBe(false);
  });

  it("status — 스스로 코드 2 로 끝났으면 안내", async () => {
    const h = harness({
      platform: "linux",
      files: { [UNIT]: "x" },
      respond: show(
        "ActiveState=failed\nSubState=failed\nMainPID=0\nExecMainCode=1\nExecMainStatus=2\nResult=exit-code\n",
      ),
    });
    expect(await h.run("status")).toBe(0);
    expect(h.out).toContain("상태: 중지됨(failed/failed)");
    expect(h.out).toContain(`마지막 종료 코드: 2 — ${EXIT_2_HINT}`);
  });
});

describe("설정 경로별 서비스 이름 — 기본 자리가 아니면 해시를 붙인다", () => {
  const OTHER = "/srv/r2/config.json";
  const { label, unit } = serviceNames(OTHER, HOME);
  const OTHER_PLIST = `${HOME}/Library/LaunchAgents/${label}.plist`;
  const OTHER_UNIT = `${HOME}/.config/systemd/user/${unit}.service`;

  it("install writes the hashed label into the plist and DODOK_RUNNER_SERVICE_NAME into its env", async () => {
    const h = harness({ respond: launchd(null) });
    expect(await h.run("install", OTHER)).toBe(0);
    expect(h.files.has(PLIST)).toBe(false);
    const plist = h.files.get(OTHER_PLIST)!;
    expect(plist).toContain(`<key>Label</key><string>${label}</string>`);
    expect(plist).toContain(`<key>DODOK_RUNNER_SERVICE_NAME</key><string>${label}</string>`);
    expect(h.calls.filter((c) => c.startsWith("launchctl"))).toEqual([
      `launchctl print gui/501/${label}`,
      `launchctl enable gui/501/${label}`,
      `launchctl bootstrap gui/501 ${OTHER_PLIST}`,
    ]);
    expect(h.out[0]).toBe(`서비스를 등록하고 시작했습니다 — launchd ${label} (${OTHER_PLIST})`);

    const s = harness({ platform: "linux" });
    expect(await s.run("install", OTHER)).toBe(0);
    expect(s.files.has(UNIT)).toBe(false);
    expect(s.files.get(OTHER_UNIT)).toContain(`Environment=DODOK_RUNNER_SERVICE_NAME=${unit}\n`);
    expect(s.calls).toContain(`systemctl --user enable --now ${unit}`);
  });

  it("기본 설정의 install 은 옛 이름 그대로 — plist 자리·라벨·env", async () => {
    const h = harness({ respond: launchd(null) });
    expect(await h.run("install")).toBe(0);
    expect(h.files.get(PLIST)).toContain(
      "<key>DODOK_RUNNER_SERVICE_NAME</key><string>chat.dodok.runner</string>",
    );
    const s = harness({ platform: "linux" });
    expect(await s.run("install")).toBe(0);
    expect(s.files.get(UNIT)).toContain("Environment=DODOK_RUNNER_SERVICE_NAME=dodok-runner\n");
  });

  it("status·restart 도 그 설정의 이름을 본다", async () => {
    const h = harness({ files: { [OTHER_PLIST]: "x" }, respond: launchd(RUNNING) });
    expect(await h.run("restart", OTHER)).toBe(0);
    expect(h.calls).toContain(`launchctl kickstart -k gui/501/${label}`);
    const s = harness({ platform: "linux", files: { [OTHER_UNIT]: "x" } });
    expect(await s.run("restart", OTHER)).toBe(0);
    expect(s.calls).toEqual([`systemctl --user restart ${unit}`]);
  });

  it("이 판 전에 옛 이름으로 등록한 그 설정의 서비스는 옛 이름 그대로 본다 — 둘이 되지 않게", async () => {
    // 옛 판의 install --config /srv/r2/config.json 이 만든 파일(옛 라벨·이 설정을 가리킴)
    const oldPlist = renderLaunchdPlist({
      label: "chat.dodok.runner",
      programArguments: ["/n", ENTRY, "--config", OTHER],
      path: "/usr/bin",
      logPath: "/srv/r2/logs/runner.log",
    });
    const h = harness({ files: { [PLIST]: oldPlist }, respond: launchd(RUNNING) });
    expect(await runServiceCommand("status", { configPath: OTHER, json: true }, h.deps)).toBe(0);
    expect(JSON.parse(h.out[0]!)).toMatchObject({ registered: true, name: "chat.dodok.runner" });
    expect(await h.run("install", OTHER)).toBe(0);
    expect(h.files.has(OTHER_PLIST)).toBe(false);
    expect(h.files.get(PLIST)).toContain(`<string>${OTHER}</string>`);

    // 옛 이름 파일이 다른 설정(기본)을 가리키면 그 서비스가 아니다 — 새 이름으로
    const other = harness({
      files: { [PLIST]: renderPlistAt("/c/logs/runner.log") },
      respond: launchd(null),
    });
    expect(await other.run("install", OTHER)).toBe(0);
    expect(other.files.has(OTHER_PLIST)).toBe(true);

    const oldUnit = renderSystemdUnit({
      unit: "dodok-runner",
      execStart: ["/n", ENTRY, "--config", OTHER],
      path: "/usr/bin",
    });
    const s = harness({ platform: "linux", files: { [UNIT]: oldUnit } });
    expect(await s.run("restart", OTHER)).toBe(0);
    expect(s.calls).toEqual(["systemctl --user restart dodok-runner"]);
    const s2 = harness({
      platform: "linux",
      files: {
        [UNIT]: renderSystemdUnit({ unit: "dodok-runner", execStart: ["/n", ENTRY], path: "/usr/bin" }),
      },
    });
    expect(await s2.run("restart", OTHER)).toBe(1);
  });

  // 옛 판의 install --config OTHER 가 옛 이름으로 만든 파일 — 기본 설정의 이름 자리를 다른 설정이 쓰고 있다
  const foreignPlist = () =>
    renderLaunchdPlist({
      label: "chat.dodok.runner",
      programArguments: ["/n", ENTRY, "--config", OTHER],
      path: "/usr/bin",
      logPath: "/srv/r2/logs/runner.log",
    });
  const foreignUnit = () =>
    renderSystemdUnit({
      unit: "dodok-runner",
      execStart: ["/n", ENTRY, "--config", OTHER],
      path: "/usr/bin",
    });

  it("default-config status --json reports not registered when the old-name service belongs to another config", async () => {
    const h = harness({ files: { [PLIST]: foreignPlist() }, respond: launchd(RUNNING) });
    expect(await runServiceCommand("status", { configPath: DEFAULT_CONFIG, json: true }, h.deps)).toBe(0);
    expect(h.out).toHaveLength(1);
    expect(JSON.parse(h.out[0]!)).toEqual({
      kind: "launchd",
      registered: false,
      running: false,
      pid: null,
      lastExit: null,
      name: "chat.dodok.runner",
    });
    expect(h.calls).toEqual([]);

    const s = harness({
      platform: "linux",
      files: { [UNIT]: foreignUnit() },
      respond: () => ({ code: 0, stdout: "ActiveState=active\nMainPID=7\n", stderr: "" }),
    });
    expect(await runServiceCommand("status", { configPath: DEFAULT_CONFIG, json: true }, s.deps)).toBe(0);
    expect(JSON.parse(s.out[0]!)).toMatchObject({
      kind: "systemd",
      registered: false,
      running: false,
      name: "dodok-runner",
    });
    expect(s.calls).toEqual([]);
    // 그 다른 설정 쪽에서는 그대로 자기 서비스다
    const o = harness({ files: { [PLIST]: foreignPlist() }, respond: launchd(RUNNING) });
    expect(await runServiceCommand("status", { configPath: OTHER, json: true }, o.deps)).toBe(0);
    expect(JSON.parse(o.out[0]!)).toMatchObject({
      registered: true,
      running: true,
      name: "chat.dodok.runner",
    });
  });

  it("default-config install refuses to overwrite the old-name service of another config", async () => {
    const before = foreignPlist();
    const h = harness({ files: { [PLIST]: before }, respond: launchd(RUNNING) });
    expect(await h.run("install")).toBe(1);
    expect(h.err).toEqual([`dodok-runner: ${takenByMessage(OTHER)}`]);
    expect(takenByMessage(OTHER)).toBe(
      "이 서비스 이름은 다른 설정(/srv/r2/config.json)에서 사용 중입니다. 그 서비스를 먼저 해제하거나 --config로 다른 설정을 사용하세요",
    );
    expect(h.files.get(PLIST)).toBe(before);
    expect(h.files.has(`${PLIST}.bak`)).toBe(false);
    expect(h.calls).toEqual([]);

    const unitBefore = foreignUnit();
    const s = harness({ platform: "linux", files: { [UNIT]: unitBefore } });
    expect(await s.run("install")).toBe(1);
    expect(s.err).toEqual([`dodok-runner: ${takenByMessage(OTHER)}`]);
    expect(s.files.get(UNIT)).toBe(unitBefore);
    expect(s.calls).toEqual([]);
  });

  it("a hand-written old-name file pointing at this config keeps the old name (backed up, not a second service)", async () => {
    const hand = [
      "<plist><dict>",
      "  <key>Label</key><string>chat.dodok.runner</string>",
      "  <key>ProgramArguments</key><array>",
      `    <string>/n</string><string>${ENTRY}</string><string>--config</string><string>${OTHER}</string>`,
      "  </array>",
      "</dict></plist>",
    ].join("\n");
    const h = harness({ files: { [PLIST]: hand }, respond: launchd(RUNNING) });
    expect(await h.run("install", OTHER)).toBe(0);
    expect(h.files.has(OTHER_PLIST)).toBe(false);
    expect(h.files.get(`${PLIST}.bak`)).toBe(hand);
    expect(h.files.get(PLIST)).toContain(
      "<key>DODOK_RUNNER_SERVICE_NAME</key><string>chat.dodok.runner</string>",
    );
    expect(h.out.join("\n")).toContain("직접 작성한 서비스 파일을 덮어씁니다");

    const handUnit = `[Service]\nExecStart=/usr/bin/node ${ENTRY} --config ${OTHER}\n`;
    const s = harness({ platform: "linux", files: { [UNIT]: handUnit } });
    expect(await s.run("install", OTHER)).toBe(0);
    expect(s.files.has(OTHER_UNIT)).toBe(false);
    expect(s.files.get(`${UNIT}.bak`)).toBe(handUnit);
    expect(s.calls).toContain("systemctl --user enable --now dodok-runner");
  });

  it("config paths are normalized before naming and in the --config argument", async () => {
    const deps = { execPath: "/n", entry: () => ENTRY, home: HOME };
    for (const variant of ["/srv/./r2/config.json", "/srv/r2/../r2/config.json", "/srv//r2/config.json/"]) {
      expect(serviceNames(variant, HOME)).toEqual(serviceNames(OTHER, HOME));
      expect(serviceProgramArguments(variant, deps)).toEqual(["/n", ENTRY, "--config", OTHER]);
    }
    for (const variant of [`${HOME}/.dodok-runner/./config.json`, `${HOME}/.dodok-runner/config.json/`]) {
      expect(serviceNames(variant, HOME)).toEqual({ label: "chat.dodok.runner", unit: "dodok-runner" });
      expect(serviceProgramArguments(variant, deps)).toEqual(["/n", ENTRY]);
    }
    // 대소문자는 다른 경로로 둔다
    expect(serviceNames("/srv/R2/config.json", HOME)).not.toEqual(serviceNames(OTHER, HOME));
    // 옛 이름 파일이 정규화하지 않은 꼴로 이 설정을 가리켜도 같은 서비스다
    const h = harness({
      files: {
        [PLIST]: renderLaunchdPlist({
          label: "chat.dodok.runner",
          programArguments: ["/n", ENTRY, "--config", "/srv/./r2//config.json"],
          path: "/usr/bin",
          logPath: "/srv/r2/logs/runner.log",
        }),
      },
      respond: launchd(RUNNING),
    });
    expect(await runServiceCommand("status", { configPath: `${OTHER}/`, json: true }, h.deps)).toBe(0);
    expect(JSON.parse(h.out[0]!)).toMatchObject({ registered: true, name: "chat.dodok.runner" });
  });

  it("serviceHint 도 그 설정의 이름으로 본다", async () => {
    const h = harness({ respond: launchd(null) });
    expect(await serviceHint(h.deps, { env: {}, configPath: OTHER })).toEqual({
      level: "info",
      text: SERVICE_HINT_NOT_REGISTERED,
    });
    expect(h.calls).toEqual([`launchctl print gui/501/${label}`]);
  });
});

describe("launchedNodePath — 서비스에 박는 node 는 띄운 경로(링크)", () => {
  // Homebrew: /opt/homebrew/bin/node → ../Cellar/node/26.1.0/bin/node. process.execPath 는 이미 실제 경로라 Cellar 판 디렉터리를
  // 가리키고, brew upgrade node 가 그 디렉터리를 지우면 서비스가 못 뜬다
  const CELLAR = "/opt/homebrew/Cellar/node/26.1.0/bin/node";
  const BREW = "/opt/homebrew/bin/node";
  const SHIM = "/Users/u/.local/share/mise/shims/node";
  const links: Record<string, string> = {
    [BREW]: CELLAR,
    [CELLAR]: CELLAR,
    [SHIM]: "/Users/u/.local/bin/mise",
    "/usr/local/bin/node": "/usr/local/Cellar/node/20.0.0/bin/node",
    // 상대 PATH 칸에서 찾히면 같은 파일이어도 상대 경로가 박힌다 — 건너뛰어야 한다
    node: CELLAR,
    "bin/node": CELLAR,
  };
  const fake = {
    realpath: (p: string) => {
      const real = links[p];
      if (real === undefined) throw new Error(`ENOENT ${p}`);
      return real;
    },
    isExecutable: (p: string) => p in links,
  };
  const pick = (argv0: string, path?: string) => launchedNodePath({ execPath: CELLAR, argv0, path, ...fake });

  it("argv0 가 절대 경로이고 같은 파일이면 그 경로(링크)를 쓴다", () => {
    expect(pick(BREW)).toBe(BREW);
  });

  it("argv0 가 이름뿐이면 PATH 에서 찾은 첫 경로를 realpath 하지 않고 쓴다", () => {
    expect(pick("node", "/usr/bin:/opt/homebrew/bin:/bin")).toBe(BREW);
  });

  it("PATH 의 빈 칸·상대 칸은 건너뛴다", () => {
    expect(pick("node", ":.:bin:/opt/homebrew/bin")).toBe(BREW);
  });

  it("PATH 의 첫 node 가 다른 파일(mise·asdf shim)이면 더 찾지 않고 execPath", () => {
    expect(pick("node", `${dirname(SHIM)}:/opt/homebrew/bin`)).toBe(CELLAR);
  });

  it("argv0 가 다른 node 를 가리키면 execPath", () => {
    expect(pick("/usr/local/bin/node")).toBe(CELLAR);
  });

  it("argv0 가 없는 파일·실행 불가·상대 경로이거나 PATH 에 없으면 execPath", () => {
    expect(pick("/nope/node")).toBe(CELLAR);
    expect(
      launchedNodePath({
        execPath: CELLAR,
        argv0: BREW,
        path: undefined,
        ...fake,
        isExecutable: () => false,
      }),
    ).toBe(CELLAR);
    expect(pick("./node", "/opt/homebrew/bin")).toBe(CELLAR);
    expect(pick("bin/node", "/opt/homebrew")).toBe(CELLAR);
    expect(pick("node", "/usr/bin:/bin")).toBe(CELLAR);
    expect(pick("node", undefined)).toBe(CELLAR);
    expect(pick("", "/opt/homebrew/bin")).toBe(CELLAR);
  });

  it("실제 파일 시스템 — 링크로 띄운 node 는 링크 경로, 다른 node 를 가리키는 링크는 execPath", () => {
    const root = mkdtempSync(join(tmpdir(), "dodok-node-path-"));
    try {
      const cellarBin = join(root, "Cellar", "node", "26.1.0", "bin");
      mkdirSync(cellarBin, { recursive: true });
      const real = join(cellarBin, "node");
      writeFileSync(real, "#!/bin/sh\n");
      chmodSync(real, 0o755);
      const other = join(root, "other-node");
      writeFileSync(other, "#!/bin/sh\n");
      chmodSync(other, 0o755);
      const bin = join(root, "bin");
      mkdirSync(bin);
      symlinkSync(real, join(bin, "node"));
      const shims = join(root, "shims");
      mkdirSync(shims);
      symlinkSync(other, join(shims, "node"));
      const execPath = realpathSync(real);
      expect(launchedNodePath({ execPath, argv0: join(bin, "node"), path: undefined })).toBe(
        join(bin, "node"),
      );
      expect(launchedNodePath({ execPath, argv0: "node", path: `${join(root, "empty")}:${bin}` })).toBe(
        join(bin, "node"),
      );
      expect(launchedNodePath({ execPath, argv0: "node", path: `${shims}:${bin}` })).toBe(execPath);
      // 실행 권한이 없는 같은 파일 이름은 PATH 찾기에서 건너뛴다
      const noexec = join(root, "noexec");
      mkdirSync(noexec);
      writeFileSync(join(noexec, "node"), "");
      expect(launchedNodePath({ execPath, argv0: "node", path: `${noexec}:${bin}` })).toBe(join(bin, "node"));
      // 실제 deps 도 이 규칙으로 execPath 를 짓는다
      expect(
        nodeServiceDeps({ home: HOME, env: { PATH: `${shims}:${bin}` }, argv: [], argv0: "node", execPath })
          .execPath,
      ).toBe(execPath);
      expect(
        nodeServiceDeps({ home: HOME, env: { PATH: bin }, argv: [], argv0: "node", execPath }).execPath,
      ).toBe(join(bin, "node"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("service status --json — 앱이 읽는 한 줄", () => {
  const json = async (h: ReturnType<typeof harness>, configPath = DEFAULT_CONFIG) => {
    const code = await runServiceCommand("status", { configPath, json: true }, h.deps);
    return { code, lines: h.out, parsed: h.out.length === 1 ? JSON.parse(h.out[0]!) : undefined };
  };

  it("status --json prints one parseable line for registered, unregistered and unsupported", async () => {
    const registered = await json(
      harness({ files: { [PLIST]: renderPlistAt("/c/logs/runner.log") }, respond: launchd(RUNNING) }),
    );
    expect(registered.code).toBe(0);
    expect(registered.lines).toHaveLength(1);
    expect(registered.parsed).toEqual({
      kind: "launchd",
      registered: true,
      running: true,
      pid: 4242,
      lastExit: null,
      name: "chat.dodok.runner",
    });
    // 키 순서까지 계약 그대로
    expect(Object.keys(registered.parsed)).toEqual([
      "kind",
      "registered",
      "running",
      "pid",
      "lastExit",
      "name",
    ]);

    const exited = await json(harness({ files: { [PLIST]: "x" }, respond: launchd(EXITED_2) }));
    expect(exited.parsed).toMatchObject({ registered: true, running: false, pid: null, lastExit: 2 });

    const none = harness({ respond: launchd(null) });
    const unregistered = await json(none);
    expect(unregistered.code).toBe(0);
    expect(unregistered.parsed).toEqual({
      kind: "launchd",
      registered: false,
      running: false,
      pid: null,
      lastExit: null,
      name: "chat.dodok.runner",
    });
    expect(none.err).toEqual([]);

    const win = harness({ platform: "win32" });
    const unsupported = await json(win);
    expect(unsupported.code).toBe(0);
    expect(unsupported.parsed).toEqual({
      kind: null,
      registered: false,
      running: false,
      pid: null,
      lastExit: null,
      name: null,
    });
    expect(win.err).toEqual([]);
    expect(win.calls).toEqual([]);
  });

  it("systemd — 등록·실행·pid·스스로 끝난 코드, 다른 설정이면 해시 이름", async () => {
    const OTHER = "/srv/r2/config.json";
    const { unit } = serviceNames(OTHER, HOME);
    const active = await json(
      harness({
        platform: "linux",
        files: { [`${HOME}/.config/systemd/user/${unit}.service`]: "x" },
        respond: (file, args) =>
          file === "systemctl" && args[1] === "show" && args[2] === unit
            ? {
                code: 0,
                stdout: "ActiveState=active\nSubState=running\nMainPID=77\nExecMainCode=0\n",
                stderr: "",
              }
            : undefined,
      }),
      OTHER,
    );
    expect(active.parsed).toEqual({
      kind: "systemd",
      registered: true,
      running: true,
      pid: 77,
      lastExit: null,
      name: unit,
    });
    const failed = await json(
      harness({
        platform: "linux",
        files: { [UNIT]: "x" },
        respond: (file, args) =>
          file === "systemctl" && args[1] === "show"
            ? {
                code: 0,
                stdout: "ActiveState=failed\nSubState=failed\nMainPID=0\nExecMainCode=1\nExecMainStatus=2\n",
                stderr: "",
              }
            : undefined,
      }),
    );
    expect(failed.parsed).toEqual({
      kind: "systemd",
      registered: true,
      running: false,
      pid: null,
      lastExit: 2,
      name: "dodok-runner",
    });
    const none = harness({ platform: "linux" });
    expect((await json(none)).parsed).toMatchObject({
      kind: "systemd",
      registered: false,
      name: "dodok-runner",
    });
    expect(none.calls).toEqual([]);
  });
});

it("지원하지 않는 OS 면 한 줄로 알리고 1", async () => {
  const h = harness({ platform: "win32" });
  expect(await h.run("install")).toBe(1);
  expect(h.err).toEqual([`dodok-runner: ${UNSUPPORTED_OS_MESSAGE}`]);
  expect(h.calls).toEqual([]);
});

function renderPlistAt(logPath: string): string {
  return renderLaunchdPlist({
    label: "chat.dodok.runner",
    programArguments: ["/n", ENTRY],
    path: "/usr/bin",
    logPath,
  });
}

// 터미널 러너의 시작 안내(docs/superpowers/specs/2026-12-03-runner-service-hint-design.md)
describe("serviceHint", () => {
  const hint = (h: ReturnType<typeof harness>, env: NodeJS.ProcessEnv = {}, timeoutMs?: number) =>
    serviceHint(h.deps, { env, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  const systemdShow =
    (r: CmdResult): Responder =>
    (file, args) =>
      file === "systemctl" && args[1] === "show" ? r : undefined;

  it("launchd — 등록 안 됨이면 install 안내", async () => {
    const h = harness({ respond: launchd(null) });
    expect(await hint(h)).toEqual({ level: "info", text: SERVICE_HINT_NOT_REGISTERED });
    expect(h.calls).toEqual(["launchctl print gui/501/chat.dodok.runner"]);
  });

  it("launchd — 등록됐지만 꺼짐이면 start 안내(plist 만 있어도, 올라가 있지만 멈춰도)", async () => {
    expect(await hint(harness({ files: { [PLIST]: "x" }, respond: launchd(null) }))).toEqual({
      level: "info",
      text: SERVICE_HINT_STOPPED,
    });
    expect(await hint(harness({ files: { [PLIST]: "x" }, respond: launchd(EXITED_2) }))).toEqual({
      level: "info",
      text: SERVICE_HINT_STOPPED,
    });
  });

  it("launchd — 서비스가 돌고 있으면 경고", async () => {
    const h = harness({ files: { [PLIST]: "x" }, respond: launchd(RUNNING) });
    expect(await hint(h)).toEqual({ level: "warn", text: SERVICE_HINT_RUNNING });
  });

  it("launchd — 상태를 못 읽으면(113 이 아닌 실패) null", async () => {
    const h = harness({ respond: () => ({ code: 127, stdout: "", stderr: "not found" }) });
    expect(await hint(h)).toBeNull();
  });

  it("systemd — 등록 안 됨이면 명령 없이 install 안내", async () => {
    const h = harness({ platform: "linux" });
    expect(await hint(h)).toEqual({ level: "info", text: SERVICE_HINT_NOT_REGISTERED });
    expect(h.calls).toEqual([]);
  });

  it("systemd — 등록됐지만 꺼짐이면 start 안내", async () => {
    const h = harness({
      platform: "linux",
      files: { [UNIT]: "x" },
      respond: systemdShow({ code: 0, stdout: "ActiveState=inactive\n", stderr: "" }),
    });
    expect(await hint(h)).toEqual({ level: "info", text: SERVICE_HINT_STOPPED });
    expect(h.calls).toEqual(["systemctl --user show dodok-runner -p ActiveState"]);
  });

  it("systemd — 서비스가 돌고 있으면 경고", async () => {
    const h = harness({
      platform: "linux",
      files: { [UNIT]: "x" },
      respond: systemdShow({ code: 0, stdout: "ActiveState=active\n", stderr: "" }),
    });
    expect(await hint(h)).toEqual({ level: "warn", text: SERVICE_HINT_RUNNING });
  });

  it("systemd — 명령이 실패하면 null", async () => {
    const h = harness({
      platform: "linux",
      files: { [UNIT]: "x" },
      respond: systemdShow({ code: 1, stdout: "", stderr: "Failed to connect to bus" }),
    });
    expect(await hint(h)).toBeNull();
  });

  it("서비스로 뜬 러너 자신이면 명령 없이 null", async () => {
    const h = harness({ respond: launchd(RUNNING) });
    expect(await hint(h, { DODOK_RUNNER_SERVICE: "launchd" })).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it("지원하지 않는 OS 면 null", async () => {
    const h = harness({ platform: "win32" });
    expect(await hint(h)).toBeNull();
    expect(h.calls).toEqual([]);
  });

  it("명령이 던지거나 상한을 넘기면 null", async () => {
    const thrown = harness();
    thrown.deps.run = async () => {
      throw new Error("spawn failed");
    };
    expect(await hint(thrown)).toBeNull();

    const hung = harness();
    hung.deps.run = () => new Promise<CmdResult>(() => {});
    expect(await hint(hung, {}, 20)).toBeNull();
  });
});
