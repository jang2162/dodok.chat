/**
 * `plugin-install.sh`(설치 한 줄 명령 스펙 2절)를 가짜 `openclaw`·`curl` 위에서 bash 로 그대로 돌린다 — 실행은 `bash < 본문` 이라
 * `curl … | bash` 와 같은 조건(bash 의 표준 입력이 본문)이다. 가짜 둘은 받은 인자를 `$LOG` 에 한 줄씩 남긴다
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLUGIN_INSTALL_SCRIPT_PATH } from "@dodok/shared";
import { DodokAccountConfig } from "../../../packages/openclaw-plugin/src/config";
import { renderPluginInstallScript } from "../src/modules/setup/plugin-install-script";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const ORIGIN = "https://chat.example.com";
const BRIDGE_URL = "wss://chat.example.com/bridge";
const TOKEN = `dbt_${"x7".repeat(21)}Q`;
const TGZ = Buffer.from("가짜 tgz 바이트\n");
const BUNDLE = Buffer.from("export const dodok = 1;\n");

const script = (over: { sha256?: string; bundleSha256?: string } = {}) =>
  renderPluginInstallScript({
    origin: ORIGIN,
    bridgeUrl: BRIDGE_URL,
    plugin: { sha256: over.sha256 ?? sha(TGZ), bundleSha256: over.bundleSha256 ?? sha(BUNDLE) },
  });

const stub = (path: string, body: string[]) =>
  writeFileSync(path, ["#!/bin/sh", 'printf "%s %s\\n" "${0##*/}" "$*" >> "$LOG"', ...body, ""].join("\n"), {
    mode: 0o755,
  });

let root: string;
let bin: string;
let home: string;
let tmp: string;
let log: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dodok-install-sh-"));
  bin = join(root, "bin");
  home = join(root, "home");
  tmp = join(root, "tmp");
  log = join(root, "log");
  for (const d of [bin, home, tmp]) mkdirSync(d);
  writeFileSync(join(root, "plugin.tgz"), TGZ);
  writeFileSync(join(root, "bundle.js"), BUNDLE);
  // 가짜 curl — -K - 의 표준 입력을 남기고, -o 자리에 품은 tgz 를 쓰고, -w 가 있으면 상태 코드를 찍는다
  stub(join(bin, "curl"), [
    'out=""; w=""',
    'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; -w) w=1;; esac; shift; done',
    'cat > "$STUB_DIR/curl.stdin"',
    '[ -n "$STUB_CURL_FAIL" ] && exit 22',
    // npm 갈래 — -o 없이 부르면 메타(그 판의 문서)를 표준 출력으로
    '[ -z "$out" ] && [ -n "$STUB_META" ] && cat "$STUB_META"',
    '[ -n "$out" ] && cp "$STUB_TGZ" "$out"',
    '[ -n "$w" ] && printf "%s" "${STUB_HTTP:-200}"',
    "exit 0",
  ]);
  stub(join(bin, "openclaw"), [
    '[ "$1" = "--version" ] && { printf "OpenClaw %s (abc123)\\n" "${STUB_OC_VERSION:-2026.11.10}"; exit 0; }',
    'case "$1 $2" in',
    // gateway status — 서비스(launchd·systemd)로 깔렸는가. 2026.9.4 의 `gateway stop` 은 서비스가 없으면 실패하지 않고 떠 있는 비관리 Gateway 를 내린다
    '  "gateway status") [ -n "$STUB_STATUS_FAIL" ] && exit 1',
    '    [ -n "$STUB_SERVICE_VERSION" ] && l=",\\"layout\\":{\\"packageVersion\\":\\"$STUB_SERVICE_VERSION\\"}" || l=""',
    '    printf \'{"service":{"loaded":%s%s}}\\n\' "${STUB_LOADED:-true}" "$l"; exit 0;;',
    '  "gateway stop") [ -n "$STUB_STOP_FAIL" ] && exit 1; exit 0;;',
    '  "gateway start") exit 0;;',
    '  "plugins install")',
    '    [ -n "$STUB_INSTALL_FAIL" ] && exit 1',
    // `bash -s update` 는 받은 파일 대신 npm 의 이름으로 깐다
    '    case "$3" in npm:*) exit 0;; esac',
    '    [ -f "$3" ] || exit 2',
    '    d="${STUB_ROOTDIR:-${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/extensions/dodok}/dist"',
    '    mkdir -p "$d" && cp "$STUB_BUNDLE" "$d/index.js"; exit 0;;',
    '  "plugins inspect")',
    '    [ -n "$STUB_ROOTDIR" ] && r=",\\"rootDir\\":\\"$STUB_ROOTDIR\\"" || r=""',
    '    printf \'%s\\n\' "{\\"plugin\\":{\\"status\\":\\"${STUB_STATUS:-loaded}\\",\\"channelIds\\":[\\"dodok\\"]$r}}"; exit 0;;',
    '  "config patch") cat > "$STUB_DIR/patch.json"; [ -n "$STUB_PATCH_FAIL" ] && exit 1; exit 0;;',
    "esac",
    "exit 64",
  ]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(body: string, env: Record<string, string> = {}, path = `${bin}:${process.env.PATH}`) {
  const file = join(root, "install.sh");
  writeFileSync(file, body);
  return spawnSync("/bin/bash", ["-c", 'bash < "$SCRIPT"'], {
    encoding: "utf8",
    env: {
      PATH: path,
      HOME: home,
      TMPDIR: tmp,
      LOG: log,
      STUB_DIR: root,
      STUB_TGZ: join(root, "plugin.tgz"),
      STUB_BUNDLE: join(root, "bundle.js"),
      SCRIPT: file,
      DODOK_BRIDGE_TOKEN: TOKEN,
      ...env,
    },
  });
}
const logText = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
const openclawCalls = () =>
  logText()
    .split("\n")
    .filter((l) => l.startsWith("openclaw "));

// npm 갈래(플러그인 npm 배포 D2·D6·D7·D8) — 서버가 고른 판·무결성을 박고, registry.npmjs.org 에서 받아 대조한 뒤 로컬 파일로 깐다
const NPM_TGZ = Buffer.from("npm 판 tgz 바이트\n");
const INTEGRITY = `sha512-${createHash("sha512").update(NPM_TGZ).digest("base64")}`;
const TARBALL = "https://registry.npmjs.org/@dodok/openclaw-plugin/-/openclaw-plugin-0.2.0.tgz";
const npmScript = (over: { integrity?: string; minHostVersion?: string } = {}) =>
  renderPluginInstallScript({
    origin: ORIGIN,
    bridgeUrl: BRIDGE_URL,
    plugin: { sha256: sha(TGZ), bundleSha256: sha(BUNDLE) },
    npm: {
      version: "0.2.0",
      integrity: over.integrity ?? INTEGRITY,
      tarball: TARBALL,
      minHostVersion: over.minHostVersion ?? "2026.10.1",
      pluginApi: ">=2026.9.4",
    },
  });

describe("plugin-install.sh — npm 갈래(기본)", () => {
  const meta = (tarball = TARBALL, version = "0.2.0") => {
    const file = join(root, `meta-${sha(tarball).slice(0, 8)}.json`);
    writeFileSync(file, JSON.stringify({ name: "@dodok/openclaw-plugin", version, dist: { tarball } }));
    return file;
  };
  const npmEnv = (over: Record<string, string> = {}) => ({
    STUB_META: meta(),
    STUB_TGZ: join(root, "npm.tgz"),
    ...over,
  });
  beforeEach(() => writeFileSync(join(root, "npm.tgz"), NPM_TGZ));
  const curlCalls = () =>
    logText()
      .split("\n")
      .filter((l) => l.startsWith("curl "));

  it("bash -n 으로 문법이 맞다", () => {
    const file = join(root, "syntax.sh");
    writeFileSync(file, npmScript());
    expect(spawnSync("/bin/bash", ["-n", file], { encoding: "utf8" }).status).toBe(0);
  });

  it("정상 — 판 확인 → 메타 → tarball(토큰 없이) → 대조 → 로컬 경로로 설치 → patch → start", () => {
    const res = run(npmScript(), npmEnv());
    expect(res.status, res.stderr).toBe(0);
    const curls = curlCalls();
    expect(curls).toHaveLength(2);
    expect(curls[0]).toContain("https://registry.npmjs.org/@dodok%2fopenclaw-plugin/0.2.0");
    expect(curls[1]).toContain(TARBALL);
    // 서버 plugin.tgz 는 받지 않는다, 토큰은 레지스트리로 가지 않는다
    expect(logText()).not.toContain("/api/v1/setup/plugin.tgz");
    expect(readFileSync(join(root, "curl.stdin"), "utf8")).not.toContain(TOKEN);
    expect(logText()).not.toContain(TOKEN);
    const calls = openclawCalls();
    expect(calls[0]).toBe("openclaw --version");
    expect(calls.slice(1, 4)).toEqual([
      "openclaw gateway status --json --no-probe",
      "openclaw --version",
      "openclaw gateway stop --force",
    ]);
    expect(calls[4]).toMatch(
      new RegExp(`^openclaw plugins install ${tmp}/[^ ]+\\.tgz --force --accept-capabilities$`),
    );
    expect(calls.slice(5)).toEqual([
      "openclaw plugins inspect dodok --json",
      "openclaw config patch --stdin",
      "openclaw gateway start",
    ]);
    expect(res.stdout).toContain("0.2.0");
  });

  it("PATH 의 openclaw 가 Gateway 보다 새 판이면 내리기 전에 멈춘다 — 같거나 옛 판이거나 모르면 그대로 간다", () => {
    for (const [cli, service, stops] of [
      ["2026.12.23", "2026.12.21", false],
      ["2026.12.21", "2026.12.21", true],
      ["2026.12.9", "2026.12.21", true],
      ["2026.12.23", "", true],
    ] as const) {
      rmSync(log, { force: true });
      const result = run(npmScript(), npmEnv({ STUB_OC_VERSION: cli, STUB_SERVICE_VERSION: service }));
      expect(result.status).toBe(stops ? 0 : 1);
      expect(openclawCalls().some((c) => c.startsWith("openclaw gateway stop"))).toBe(stops);
      if (!stops) {
        expect(result.stderr).toContain("openclaw 2026.12.23, Gateway 2026.12.21");
        expect(result.stderr).toContain("openclaw update --yes");
        expect(openclawCalls().some((c) => /install|patch|start/.test(c))).toBe(false);
      }
    }
  });

  describe("어느 openclaw 로 하나 — LaunchAgent 가 실제로 돌리는 것을 본다", () => {
    const appCli = () => join(home, ".openclaw", "bin", "openclaw");
    /** args 가 null 이면 LaunchAgent 가 없다 */
    function mac(args: string[] | null, over: { app?: boolean; os?: string } = {}) {
      rmSync(home, { recursive: true, force: true });
      rmSync(log, { force: true });
      mkdirSync(join(home, ".openclaw", "bin"), { recursive: true });
      stub(join(bin, "uname"), [`echo ${over.os ?? "Darwin"}`]);
      stub(join(bin, "plutil"), ['for f in "$@"; do :; done', 'cat "$f"']);
      if (over.app !== false) {
        writeFileSync(
          appCli(),
          readFileSync(join(bin, "openclaw"), "utf8").replace("${0##*/}", "app-openclaw"),
          {
            mode: 0o755,
          },
        );
      }
      if (args) {
        const dir = join(home, "Library", "LaunchAgents");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "ai.openclaw.gateway.plist"), args.join("\n"));
      }
    }
    const update = (env: Record<string, string> = {}) => {
      const file = join(root, "update.sh");
      writeFileSync(file, npmScript());
      const res = spawnSync("/bin/bash", ["-c", 'bash -s update < "$SCRIPT"'], {
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          TMPDIR: tmp,
          LOG: log,
          STUB_DIR: root,
          SCRIPT: file,
          ...env,
        },
      });
      return { ...res, used: logText().match(/^(app-)?openclaw .*/gm) ?? [] };
    };
    const wrapper = "/Users/me/.openclaw/service-env/ai.openclaw.gateway-env-wrapper.sh";
    const APP_ARGS = [
      wrapper,
      "/Users/me/.openclaw/runtime/service/bun",
      "/Users/me/.openclaw/runtime/x/index.js",
    ];
    const NPM_ARGS = [
      wrapper,
      "/opt/homebrew/bin/node",
      "/opt/homebrew/lib/node_modules/openclaw/dist/index.js",
    ];

    it.each<[string, string[] | null, { app?: boolean; os?: string }, string]>([
      ["앱의 LaunchAgent", APP_ARGS, {}, "app-openclaw"],
      [
        "공식 설치기의 옛 Node 서비스",
        [wrapper, "/Users/me/.openclaw/tools/node-v24/bin/node"],
        {},
        "app-openclaw",
      ],
      ["앱도 깔려 있지만 Gateway 는 npm", NPM_ARGS, {}, "openclaw"],
      [
        "npm, openclaw update 를 거친 것",
        [wrapper, "/opt/bun", "/Users/me/.openclaw/git-install/openclaw-launcher.mjs"],
        {},
        "openclaw",
      ],
      ["앱이 없는 Mac", NPM_ARGS, { app: false }, "openclaw"],
      ["Linux", null, { os: "Linux" }, "openclaw"],
    ])("%s", (_name, args, over, expected) => {
      mac(args, over);
      const res = update();
      expect(res.status, res.stderr).toBe(0);
      expect(res.used).toEqual([
        `${expected} gateway stop --force`,
        `${expected} plugins install npm:@dodok/openclaw-plugin@0.2.0 --force --accept-capabilities`,
        `${expected} gateway start`,
      ]);
    });

    it("앱이 직접 돌리면(LaunchAgent 없음) 먼저 끄지 않는다 — 앱이 다시 켜서 설치와 부딪힌다. 끝에 한 번 끈다", () => {
      mac(null);
      const res = update();
      expect(res.status, res.stderr).toBe(0);
      expect(res.used).toEqual([
        "app-openclaw plugins install npm:@dodok/openclaw-plugin@0.2.0 --force --accept-capabilities",
        "app-openclaw gateway stop --force",
      ]);
    });

    it("설치가 실패해도 Gateway 를 켜고 실패로 끝난다. 프로필을 정한 사람은 PATH 의 것", () => {
      mac(APP_ARGS);
      const failed = update({ STUB_INSTALL_FAIL: "1" });
      expect(failed.status).toBe(1);
      expect(failed.used.at(-1)).toBe("app-openclaw gateway start");
      mac(APP_ARGS);
      expect(update({ OPENCLAW_PROFILE: "work" }).used[0]).toBe("openclaw gateway stop --force");
    });

    it("처음 설치도 같은 것으로 — 앱의 bin 만 부른다. 앱이 직접 돌리면 서비스가 없어도 하고, 끝에만 한 번 꺼서 새 설정으로 뜨게 한다", () => {
      mac(APP_ARGS);
      expect(run(npmScript(), npmEnv()).status).toBe(0);
      expect(logText()).not.toMatch(/^openclaw /m);
      mac(null);
      const res = run(npmScript(), npmEnv({ STUB_LOADED: "false" }));
      expect(res.status, res.stderr).toBe(0);
      const calls = logText().match(/^app-openclaw (gateway|plugins|config) \S+/gm);
      expect(calls).toEqual([
        "app-openclaw gateway status",
        "app-openclaw plugins install",
        "app-openclaw plugins inspect",
        "app-openclaw config patch",
        "app-openclaw gateway stop",
      ]);
    });

    it("앱의 openclaw 가 Gateway 보다 새 판이면 앱을 업데이트하라고 한다", () => {
      mac(APP_ARGS);
      const res = run(
        npmScript(),
        npmEnv({ STUB_OC_VERSION: "2026.12.23", STUB_SERVICE_VERSION: "2026.12.21" }),
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("OpenClaw 앱에서 업데이트하세요");
      expect(res.stderr).not.toContain("openclaw update --yes");
    });
  });

  it("무결성이 다르면(잘린·바뀐 파일) Gateway 를 건드리지 않고 멈춘다", () => {
    writeFileSync(join(root, "npm.tgz"), NPM_TGZ.subarray(0, 5));
    const res = run(npmScript(), npmEnv());
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("받은 파일이 서버가 알려 준 무결성과 다릅니다");
    expect(openclawCalls()).toEqual(["openclaw --version"]);
  });

  it("메타의 tarball 이 registry.npmjs.org 밖이면 받기 전에 멈춘다", () => {
    for (const bad of ["https://evil.example/x.tgz", "https://registry.npmjs.org.evil.example/x.tgz"]) {
      writeFileSync(log, "");
      const res = run(npmScript(), npmEnv({ STUB_META: meta(bad) }));
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("npm 메타의 받을 주소가 registry.npmjs.org 가 아닙니다");
      expect(curlCalls()).toHaveLength(1);
      expect(openclawCalls()).toEqual(["openclaw --version"]);
    }
  });

  it("레지스트리에 닿지 못하면 서버 빌드로 떨어지지 않고 그 문구로 멈춘다", () => {
    const res = run(npmScript(), npmEnv({ STUB_CURL_FAIL: "1" }));
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("npm 레지스트리에 연결하지 못했습니다. 서버와 같은 빌드로 설치하세요");
    expect(res.stderr).toContain("DODOK_PLUGIN_SOURCE=server");
    expect(logText()).not.toContain("/api/v1/setup/plugin.tgz");
    expect(openclawCalls()).toEqual(["openclaw --version"]);
  });

  it("openclaw --version 이 그 판의 minHostVersion 보다 낮으면 아무것도 받지 않고 멈춘다 (Review Focus 4)", () => {
    const res = run(npmScript(), npmEnv({ STUB_OC_VERSION: "2026.9.30" }));
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("이 Gateway 판(2026.9.30)에는 깔 수 없습니다 — Gateway 를 올리세요");
    expect(curlCalls()).toEqual([]);
    expect(openclawCalls()).toEqual(["openclaw --version"]);
  });

  it("DODOK_PLUGIN_SOURCE=server 면 지금의 서버 tgz 갈래 그대로(토큰은 -K - 로)", () => {
    const res = run(npmScript(), { DODOK_PLUGIN_SOURCE: "server" });
    expect(res.status, res.stderr).toBe(0);
    expect(logText()).toContain(`${ORIGIN}/api/v1/setup/plugin.tgz`);
    expect(readFileSync(join(root, "curl.stdin"), "utf8")).toContain(TOKEN);
    expect(openclawCalls()[0]).toBe("openclaw gateway status --json --no-probe");
    expect(logText()).not.toContain(TOKEN);
  });

  it("npm 값 없이 렌더하면 서버 tgz 갈래만, 서버 tgz 가 없으면 npm 갈래만", () => {
    expect(script()).toContain("dodok_npm_version=''");
    expect(run(script()).status).toBe(0);
    expect(logText()).toContain(`${ORIGIN}/api/v1/setup/plugin.tgz`);
    writeFileSync(log, "");
    const npmOnly = renderPluginInstallScript({
      origin: ORIGIN,
      bridgeUrl: BRIDGE_URL,
      plugin: null,
      npm: { version: "0.2.0", integrity: INTEGRITY, tarball: TARBALL },
    });
    const res = run(npmOnly, { DODOK_PLUGIN_SOURCE: "server" });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("서버에 플러그인 파일이 없습니다");
    expect(run(npmOnly, npmEnv()).status).toBe(0);
  });

  it("판·무결성 값에 셸 글자가 있으면 렌더를 멈춘다", () => {
    expect(() => npmScript({ integrity: "sha512-'x" })).toThrow();
  });
});

describe("plugin-install.sh", () => {
  it("경로 상수", () => {
    expect(PLUGIN_INSTALL_SCRIPT_PATH).toBe("/api/v1/setup/plugin-install.sh");
  });

  it("bash -n 으로 문법이 맞다", () => {
    const file = join(root, "syntax.sh");
    writeFileSync(file, script());
    const res = spawnSync("/bin/bash", ["-n", file], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
  });

  it("정상 — status → stop → install → inspect → patch → start 순서, 끝 코드 0", () => {
    const res = run(script());
    expect(res.status, res.stderr).toBe(0);
    const calls = openclawCalls();
    expect(calls).toHaveLength(7);
    expect(calls.shift()).toBe("openclaw gateway status --json --no-probe");
    expect(calls.shift()).toBe("openclaw --version");
    expect(calls[0]).toBe("openclaw gateway stop --force");
    expect(calls[1]).toMatch(
      new RegExp(`^openclaw plugins install ${tmp}/[^ ]+\\.tgz --force --accept-capabilities$`),
    );
    expect(calls.slice(2)).toEqual([
      "openclaw plugins inspect dodok --json",
      "openclaw config patch --stdin",
      "openclaw gateway start",
    ]);
    expect(logText()).toContain(`${ORIGIN}/api/v1/setup/plugin.tgz`);
    const patch = JSON.parse(readFileSync(join(root, "patch.json"), "utf8"));
    expect(patch).toEqual({
      channels: { dodok: { accounts: { default: { bridgeUrl: BRIDGE_URL, token: TOKEN } } } },
    });
    // 계정 키는 플러그인 설정 스키마를 그대로 지난다(어긋나면 Gateway 가 망가진 설정을 받는다)
    expect(DodokAccountConfig.safeParse(patch.channels.dodok.accounts.default).success).toBe(true);
    expect(readFileSync(join(root, "curl.stdin"), "utf8")).toContain(`Authorization: Bearer ${TOKEN}`);
    // 받은 tgz 를 둔 임시 디렉터리는 끝나면 지운다
    expect(readdirSync(tmp)).toEqual([]);
    expect(res.stdout + res.stderr).not.toContain(TOKEN);
  });

  it("토큰은 어떤 argv 에도 없다", () => {
    const res = run(script());
    expect(res.status, res.stderr).toBe(0);
    expect(logText()).not.toBe("");
    expect(logText()).not.toContain(TOKEN);
  });

  it("파일 sha 가 다르면 gateway 를 건드리지 않고 멈춘다", () => {
    const res = run(script({ sha256: "0".repeat(64) }));
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("sha256");
    expect(logText()).toContain("curl ");
    expect(logText()).not.toContain("gateway");
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("401·404·409 면 알아볼 문구로 멈추고 gateway 를 건드리지 않는다", () => {
    for (const [code, needle] of [
      ["401", "새로 발급"],
      ["404", "PLUGIN_FILE_MISSING"],
      ["409", "재시작"],
    ] as const) {
      rmSync(log, { force: true });
      const res = run(script(), { STUB_HTTP: code });
      expect(res.status, code).not.toBe(0);
      expect(res.stderr, code).toContain(needle);
      expect(logText(), code).toContain("curl ");
      expect(logText(), code).not.toContain("gateway");
    }
  });

  it("gateway stop 이 실패하면 설치하지 않고 start 를 한 번 시도한 뒤 DODOK_GATEWAY_SERVICE=0 을 알린다", () => {
    // 반쯤 내려간 채로 남지 않게 — 스펙 「5번 뒤 어디서든 실패하면 Gateway 를 다시 올리고」
    const res = run(script(), { STUB_STOP_FAIL: "1" });
    expect(res.status).not.toBe(0);
    expect(openclawCalls()).toEqual([
      "openclaw gateway status --json --no-probe",
      "openclaw --version",
      "openclaw gateway stop --force",
      "openclaw gateway start",
    ]);
    expect(res.stderr).toContain("DODOK_GATEWAY_SERVICE=0");
    expect(res.stderr).toContain("다시 올립니다");
  });

  it("Gateway 가 서비스가 아니면(status 의 service.loaded 가 false) 내리지도 설치하지도 않고 DODOK_GATEWAY_SERVICE=0 을 알린다", () => {
    for (const env of [{ STUB_LOADED: "false" }, { STUB_STATUS_FAIL: "1" }] as Record<string, string>[]) {
      rmSync(log, { force: true });
      const res = run(script(), env);
      expect(res.status, JSON.stringify(env)).not.toBe(0);
      expect(openclawCalls(), JSON.stringify(env)).toEqual(["openclaw gateway status --json --no-probe"]);
      expect(res.stderr).toContain("DODOK_GATEWAY_SERVICE=0");
    }
  });

  it("DODOK_GATEWAY_SERVICE=0 이면 stop·start 없이 설치·patch 하고 직접 올리라고 알린다", () => {
    const res = run(script(), { DODOK_GATEWAY_SERVICE: "0" });
    expect(res.status, res.stderr).toBe(0);
    const calls = openclawCalls();
    expect(calls.some((c) => c.includes("gateway"))).toBe(false);
    expect(calls.map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual([
      "openclaw plugins install",
      "openclaw plugins inspect",
      "openclaw config patch",
    ]);
    expect(res.stdout + res.stderr).toContain("직접 올리");
  });

  it("설치가 실패하면 gateway start 를 다시 부르고 실패로 끝난다", () => {
    const res = run(script(), { STUB_INSTALL_FAIL: "1" });
    expect(res.status).not.toBe(0);
    const calls = openclawCalls();
    expect(calls[2]).toBe("openclaw gateway stop --force");
    expect(calls.at(-1)).toBe("openclaw gateway start");
    expect(calls.some((c) => c.startsWith("openclaw config patch"))).toBe(false);
  });

  it("번들 sha 가 다르면 gateway 를 다시 올리고 실패로 끝난다", () => {
    const res = run(script({ bundleSha256: "0".repeat(64) }));
    expect(res.status).not.toBe(0);
    const calls = openclawCalls();
    expect(calls.at(-1)).toBe("openclaw gateway start");
    expect(calls.some((c) => c.startsWith("openclaw config patch"))).toBe(false);
    expect(res.stderr).toContain("sha256");
  });

  it("patch 가 실패하면 gateway 를 다시 올리고 토큰 폐기를 안내한다", () => {
    const res = run(script(), { STUB_PATCH_FAIL: "1" });
    expect(res.status).not.toBe(0);
    expect(openclawCalls().at(-1)).toBe("openclaw gateway start");
    expect(res.stderr).toContain("폐기");
  });

  it("OPENCLAW_STATE_DIR 의 번들을 대조한다", () => {
    const state = join(root, "state");
    const res = run(script(), { OPENCLAW_STATE_DIR: state });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(state, "extensions/dodok/dist/index.js"))).toBe(true);
    expect(existsSync(join(home, ".openclaw"))).toBe(false);

    // 기본 자리에 옛 번들이 있어도 그 파일로 「같다」고 판정하지 않는다
    rmSync(log, { force: true });
    const oldDefault = join(home, ".openclaw/extensions/dodok/dist");
    mkdirSync(oldDefault, { recursive: true });
    writeFileSync(join(oldDefault, "index.js"), BUNDLE);
    const mismatch = run(script(), {
      OPENCLAW_STATE_DIR: state,
      STUB_BUNDLE: join(root, "plugin.tgz"), // 설치되는 번들이 기대와 다르다
    });
    expect(mismatch.status).not.toBe(0);
  });

  it("inspect 가 rootDir 을 주면 그 자리의 번들을 대조한다", () => {
    const rootDir = join(root, "elsewhere", "dodok");
    const res = run(script(), { STUB_ROOTDIR: rootDir });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(rootDir, "dist/index.js"))).toBe(true);
    expect(existsSync(join(home, ".openclaw"))).toBe(false);
  });

  it("플러그인이 로드되지 않으면 gateway 를 다시 올리고 실패로 끝난다", () => {
    const res = run(script(), { STUB_STATUS: "error" });
    expect(res.status).not.toBe(0);
    expect(openclawCalls().at(-1)).toBe("openclaw gateway start");
    expect(openclawCalls().some((c) => c.startsWith("openclaw config patch"))).toBe(false);
  });

  const shasum = spawnSync("/bin/sh", ["-c", "command -v shasum"], { encoding: "utf8" }).stdout.trim();
  it.skipIf(!shasum)("sha256sum 이 없으면 shasum -a 256 으로 대조한다", () => {
    const only = join(root, "only");
    mkdirSync(only);
    // 가짜 둘 + 스크립트·가짜가 쓰는 도구만 — sha256sum 은 넣지 않는다
    symlinkSync(join(bin, "curl"), join(only, "curl"));
    symlinkSync(join(bin, "openclaw"), join(only, "openclaw"));
    symlinkSync(shasum, join(only, "shasum"));
    symlinkSync(process.execPath, join(only, "node"));
    for (const tool of ["bash", "mktemp", "rm", "cp", "mkdir", "cat", "perl"]) {
      const found = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      if (found) symlinkSync(found, join(only, tool));
    }
    const res = run(script(), {}, only);
    expect(res.status, res.stderr).toBe(0);
    expect(openclawCalls().at(-1)).toBe("openclaw gateway start");
    // 같은 PATH 에서 sha 가 어긋나면 멈춘다 — shasum 으로 실제로 쟀다
    rmSync(log, { force: true });
    const bad = run(script({ sha256: "0".repeat(64) }), {}, only);
    expect(bad.status).not.toBe(0);
    expect(logText()).not.toContain("gateway");
  });

  it("토큰이 없거나 꼴이 다르면 아무것도 부르지 않는다", () => {
    for (const token of ["", "dbt_short", `drn_${"x".repeat(43)}`, `dbt_${"x".repeat(42)};`]) {
      const res = run(script(), { DODOK_BRIDGE_TOKEN: token });
      expect(res.status, token).not.toBe(0);
      expect(res.stderr, token).toContain("DODOK_BRIDGE_TOKEN");
      expect(logText(), token).toBe("");
    }
  });

  it("잘린 본문은 아무것도 하지 않는다", () => {
    const lines = script().trimEnd().split("\n");
    const res = run(lines.slice(0, -1).join("\n"));
    expect(logText()).toBe("");
    expect(res.stdout).toBe("");
  });

  it("렌더 값에 작은따옴표가 있으면 던진다", () => {
    expect(() =>
      renderPluginInstallScript({
        origin: "https://x.example/'; rm -rf ~; '",
        bridgeUrl: BRIDGE_URL,
        plugin: { sha256: sha(TGZ), bundleSha256: sha(BUNDLE) },
      }),
    ).toThrow();
  });
});
