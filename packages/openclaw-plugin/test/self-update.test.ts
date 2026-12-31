import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRemoteUpdate } from "../src/config";
import {
  ALREADY_UPDATING_MESSAGE,
  type CommandRunner,
  DISABLED_MESSAGE,
  type Fetcher,
  LAUNCH_FAILED_MESSAGE,
  type LaunchSpec,
  fetchNpmPluginTgz,
  gatewayService,
  NPM_TGZ_MAX_BYTES,
  npmTooLargeMessage,
  launchCommand,
  LOCK_STALE_MS,
  nodeLauncher,
  newerConfigMessage,
  newerConfigVersion,
  NOT_SERVICE_MESSAGE,
  readLastUpdate,
  restorablePluginRoot,
  startPluginUpdate,
  updatePaths,
  watchUpdateFailure,
} from "../src/self-update";

// 원격 업데이트(원격 업데이트 스펙 U5, Review Focus 3) — 받기·sha·서비스 확인은 Gateway 프로세스 안(startPluginUpdate, 리뷰 M2), 내리기·
// 설치·올리기는 스크립트. 스크립트는 가짜 openclaw 위에서 bash 로 그대로 돌린다

const TOKEN = "dbt_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const TGZ = "fake plugin tgz bytes\n";
const SHA = createHash("sha256").update(TGZ).digest("hex");

const NOW = 1_700_000_000_000;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function temp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "dodok-plugin-update-")));
  dirs.push(d);
  return d;
}

type Fail = "stop" | "install" | "start";

/** 가짜 bin — openclaw 는 받은 인자를 log 에 한 줄씩 */
function fakeBin(base: string, fail?: Fail) {
  // 스크립트가 내리기 전에 여는 진짜 tgz
  mkdirSync(join(base, "package"));
  writeFileSync(join(base, "package", "openclaw.plugin.json"), "{}");
  spawnSync("tar", ["czf", join(base, "real.tgz"), "-C", base, "package"]);
  const tgz = readFileSync(join(base, "real.tgz"));
  const served = {
    sha256: createHash("sha256").update(tgz).digest("hex"),
    fetch: (async () => ({
      status: 200,
      arrayBuffer: async () => new Uint8Array(tgz).buffer as ArrayBuffer,
    })) as Fetcher,
  };
  const bin = join(base, "bin");
  mkdirSync(bin);
  const log = join(base, "calls.log");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "openclaw"),
    `#!/bin/sh
printf 'openclaw %s\\n' "$*" >> '${log}'
case "$1 $2" in
  "gateway stop") ${fail === "stop" ? "exit 1" : "true"} ;;
  "plugins install") ${fail === "install" ? "exit 1" : "true"} ;;
  "gateway start") ${fail === "start" ? "exit 1" : "true"} ;;
esac
`,
  );
  chmodSync(join(bin, "openclaw"), 0o755);
  return { bin, log, served };
}

describe("startPluginUpdate — 내리기 전 단계는 이 프로세스에서(리뷰 M2)", () => {
  type Seen = {
    fetch: Array<{ url: string; headers: Record<string, string> }>;
    run: string[][];
    launched: LaunchSpec[];
  };
  const okFetch =
    (seen: Seen, body = TGZ, status = 200): Fetcher =>
    async (url, init) => {
      seen.fetch.push({ url, headers: init.headers });
      return { status, arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer };
    };
  const statusRun =
    (seen: Seen, stdout = 'warn: x\n{"service":{"loaded":true}}'): CommandRunner =>
    async (file, args) => {
      seen.run.push([file, ...args]);
      return { stdout };
    };
  const base = (over: (seen: Seen) => Partial<Parameters<typeof startPluginUpdate>[0]> = () => ({})) => {
    const state = join(temp(), "state");
    const seen: Seen = { fetch: [], run: [], launched: [] };
    return {
      state,
      seen,
      opts: {
        sha256: SHA,
        enabled: true,
        bridgeOrigin: "https://chat.example",
        token: TOKEN,
        stateDir: state,
        env: { PATH: "/usr/bin", HOME: "/h", DODOK_BRIDGE_TOKEN: "stale" },
        openclawNode: "/usr/bin/node",
        openclawEntry: "/opt/openclaw/openclaw.mjs",
        fetch: okFetch(seen),
        run: statusRun(seen),
        launch: async (spec: LaunchSpec) => void seen.launched.push(spec),
        platform: "linux" as const,
        now: () => NOW,
        exists: () => false,
        ...over(seen),
      },
    };
  };
  /** 실패 뒤 — 잠금도 받은 파일도 남지 않는다 */
  const expectCleaned = (state: string) => {
    const paths = updatePaths(state);
    expect(existsSync(paths.lock)).toBe(false);
    expect(readdirSync(paths.dir).filter((n) => n.startsWith("download-"))).toEqual([]);
  };

  it("받기(토큰은 fetch 헤더로만) → sha 대조 → 서비스 확인 → 받은 파일 경로만 스크립트에 넘겨 띄운다", async () => {
    const { opts, seen, state } = base();
    expect(await startPluginUpdate(opts)).toEqual({ ok: true });
    expect(seen.fetch).toEqual([
      { url: "https://chat.example/api/v1/setup/plugin.tgz", headers: { authorization: `Bearer ${TOKEN}` } },
    ]);
    // PATH 에 openclaw 가 없으면 Gateway 를 돌리던 node·진입 파일로
    expect(seen.run).toEqual([
      ["/usr/bin/node", "/opt/openclaw/openclaw.mjs", "gateway", "status", "--json", "--no-probe"],
    ]);
    const paths = updatePaths(state);
    // 지킴이를 먼저 걸고 업데이트를 띄운다
    expect(seen.launched).toHaveLength(2);
    expect(seen.launched[0]).toMatchObject({ file: "bash", args: expect.arrayContaining([paths.guard]) });
    expect(seen.launched[1]).toMatchObject({ file: "bash", args: [paths.script], logPath: paths.log });
    // 토큰은 스크립트·env·argv 어디에도 없다
    expect(seen.launched[1]!.env.DODOK_BRIDGE_TOKEN).toBeUndefined();
    expect(JSON.stringify(seen.launched)).not.toContain(TOKEN);
    const script = readFileSync(paths.script, "utf8");
    expect(script).not.toContain(TOKEN);
    expect(script).not.toContain("curl");
    const [download] = readdirSync(paths.dir).filter((n) => n.startsWith("download-"));
    const tgz = join(paths.dir, download!, "dodok-openclaw-plugin.tgz");
    expect(readFileSync(tgz, "utf8")).toBe(TGZ);
    expect(script).toContain(`dodok_tgz='${tgz}'`);
    expect(existsSync(paths.lock)).toBe(true);
  });

  it.each([
    [
      "HTTP 401",
      (seen: Seen) => ({ fetch: okFetch(seen, TGZ, 401) }),
      "플러그인을 받지 못했습니다(HTTP 401)",
    ],
    [
      "연결 실패",
      () => ({
        fetch: (async () => {
          throw new TypeError("fetch failed");
        }) as Fetcher,
      }),
      "플러그인을 받지 못했습니다(연결 실패)",
    ],
    [
      "sha 불일치",
      (seen: Seen) => ({ fetch: okFetch(seen, "tampered") }),
      "sha256이 서버가 알린 값과 다릅니다",
    ],
    [
      "상태 읽기 실패",
      () => ({
        run: (async () => {
          throw new Error("exit 1");
        }) as CommandRunner,
      }),
      "Gateway 서비스 상태를 읽지 못했습니다",
    ],
    [
      "서비스 아님",
      (seen: Seen) => ({ run: statusRun(seen, '{"service":{"loaded":false}}') }),
      NOT_SERVICE_MESSAGE,
    ],
    [
      "띄우기 실패(systemd-run 이 곧바로 0 이 아님)",
      () => ({
        launch: (async () => {
          throw new Error("systemd-run exit 1");
        }) as (spec: LaunchSpec) => Promise<void>,
      }),
      LAUNCH_FAILED_MESSAGE,
    ],
  ] as const)("%s — ack 로 사유, 띄우지 않고 잠금·받은 파일을 치운다", async (_name, over, message) => {
    const { opts, seen, state } = base(over);
    const result = await startPluginUpdate(opts);
    expect(result).toMatchObject({ ok: false, reason: "failed" });
    expect(result.ok === false && result.message).toContain(message);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    if (!message.startsWith("업데이트 스크립트")) expect(seen.launched).toEqual([]);
    expectCleaned(state);
    // 잠금이 풀렸으니 바로 다시 받는다
    const again = base();
    expect(await startPluginUpdate({ ...again.opts, stateDir: state })).toEqual({ ok: true });
  });

  it("PATH 에 openclaw 가 있으면 그것으로 상태를 본다", async () => {
    const { opts, seen } = base(() => ({ exists: (p: string) => p === "/usr/bin/openclaw" }));
    expect(await startPluginUpdate(opts)).toEqual({ ok: true });
    expect(seen.run).toEqual([["/usr/bin/openclaw", "gateway", "status", "--json", "--no-probe"]]);
  });

  // Review Focus 2 — 끈 Gateway 는 서버가 보내도 하지 않는다
  it("remoteUpdate 가 꺼졌으면 disabled — 받지도 쓰지도 띄우지도 않는다", async () => {
    const { opts, seen, state } = base(() => ({ enabled: false }));
    expect(await startPluginUpdate(opts)).toEqual({
      ok: false,
      reason: "disabled",
      message: DISABLED_MESSAGE,
    });
    expect(seen.fetch).toEqual([]);
    expect(seen.launched).toEqual([]);
    expect(existsSync(updatePaths(state).dir)).toBe(false);
  });

  // Review Focus 4 — 연타는 한 번만
  it("두 번째 요청은 앞 스크립트의 잠금이 살아 있는 동안 busy", async () => {
    const { opts, seen } = base();
    expect(await startPluginUpdate(opts)).toEqual({ ok: true });
    expect(await startPluginUpdate(opts)).toEqual({
      ok: false,
      reason: "busy",
      message: ALREADY_UPDATING_MESSAGE,
    });
    expect(seen.launched).toHaveLength(2);
    expect(seen.fetch).toHaveLength(1);
  });

  it("오래된 잠금(죽은 스크립트)은 넘긴다", async () => {
    const { opts, seen, state } = base();
    const paths = updatePaths(state);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.lock, "0\n");
    const old = (NOW - LOCK_STALE_MS - 1000) / 1000;
    utimesSync(paths.lock, old, old);
    expect(await startPluginUpdate(opts)).toEqual({ ok: true });
    expect(seen.launched).toHaveLength(2);
  });

  it("오래된 잠금을 넘길 때 죽은 스크립트가 남긴 download-* 도 지운다", async () => {
    const { opts, state } = base();
    const paths = updatePaths(state);
    mkdirSync(join(paths.dir, "download-DEAD01"), { recursive: true });
    writeFileSync(join(paths.dir, "download-DEAD01", "x.tgz"), "x");
    writeFileSync(paths.lock, "0\n");
    const old = (NOW - LOCK_STALE_MS - 1000) / 1000;
    utimesSync(paths.lock, old, old);
    expect(await startPluginUpdate(opts)).toEqual({ ok: true });
    expect(existsSync(join(paths.dir, "download-DEAD01"))).toBe(false);
  });

  it("살아 있는 잠금(busy)이면 download-* 를 건드리지 않는다", async () => {
    const { opts, state } = base();
    const paths = updatePaths(state);
    mkdirSync(join(paths.dir, "download-LIVE01"), { recursive: true });
    writeFileSync(paths.lock, "0\n");
    const fresh = NOW / 1000;
    utimesSync(paths.lock, fresh, fresh);
    expect((await startPluginUpdate(opts)).ok).toBe(false);
    expect(existsSync(join(paths.dir, "download-LIVE01"))).toBe(true);
  });

  it("systemd 서비스 아래(INVOCATION_ID)면 systemd-run --user --scope 로 띄운다", () => {
    expect(
      launchCommand({
        script: "/s/update.sh",
        env: { INVOCATION_ID: "x", PATH: "/usr/bin" },
        platform: "linux",
        now: 7,
        exists: (p) => p === "/usr/bin/systemd-run",
      }),
    ).toEqual({
      file: "/usr/bin/systemd-run",
      args: [
        "--user",
        "--scope",
        "--collect",
        "--quiet",
        "--unit=dodok-plugin-update-7.scope",
        "bash",
        "/s/update.sh",
      ],
    });
    expect(
      launchCommand({ script: "/s/u.sh", env: {}, platform: "linux", now: 7, exists: () => true }),
    ).toEqual({
      file: "bash",
      args: ["/s/u.sh"],
    });
  });
});

describe("npm 갈래 — registry.npmjs.org 에서 받아 서버가 준 무결성으로 대조(플러그인 npm 배포 D3·D7·D8)", () => {
  const VERSION = "0.2.0";
  const INTEGRITY = `sha512-${createHash("sha512").update(TGZ).digest("base64")}`;
  const META_URL = `https://registry.npmjs.org/@dodok%2fopenclaw-plugin/${VERSION}`;
  const TARBALL = "https://registry.npmjs.org/@dodok/openclaw-plugin/-/openclaw-plugin-0.2.0.tgz";
  type Call = { url: string; headers: Record<string, string>; redirect?: string };
  /** 메타(그 판)와 tarball 을 내주는 가짜 레지스트리 */
  const registry =
    (
      calls: Call[],
      over: { tarball?: string; body?: string; metaStatus?: number; tgzStatus?: number } = {},
    ): Fetcher =>
    async (url, init) => {
      calls.push({ url, headers: init.headers, ...(init.redirect ? { redirect: init.redirect } : {}) });
      if (url === META_URL) {
        const meta = {
          name: "@dodok/openclaw-plugin",
          version: VERSION,
          dist: { tarball: over.tarball ?? TARBALL },
        };
        return {
          status: over.metaStatus ?? 200,
          arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(meta)).buffer as ArrayBuffer,
        };
      }
      return {
        status: over.tgzStatus ?? 200,
        arrayBuffer: async () => new TextEncoder().encode(over.body ?? TGZ).buffer as ArrayBuffer,
      };
    };

  it("fetchNpmPluginTgz — 그 판의 메타에서 tarball 을 읽어 받고, 대조한 파일 경로를 준다(토큰 없이)", async () => {
    const dir = temp();
    const calls: Call[] = [];
    const result = await fetchNpmPluginTgz({
      version: VERSION,
      integrity: INTEGRITY,
      dir,
      fetch: registry(calls),
    });
    expect(result).toEqual({ ok: true, path: join(dir, "dodok-openclaw-plugin.tgz") });
    expect(readFileSync(join(dir, "dodok-openclaw-plugin.tgz"), "utf8")).toBe(TGZ);
    expect(calls.map((c) => c.url)).toEqual([META_URL, TARBALL]);
    for (const c of calls) expect(c.headers.authorization).toBeUndefined();
    expect(calls[1]!.redirect).toBe("error");
  });

  it.each([
    ["무결성 불일치", { body: "tampered" }, "받은 파일이 서버가 알려 준 무결성과 다릅니다", 2],
    ["잘린 다운로드", { body: TGZ.slice(0, 5) }, "받은 파일이 서버가 알려 준 무결성과 다릅니다", 2],
    [
      "다른 호스트 tarball",
      { tarball: "https://evil.example/x.tgz" },
      "npm 메타의 받을 주소가 registry.npmjs.org 가 아닙니다",
      1,
    ],
    [
      "닮은 호스트 tarball",
      { tarball: "https://registry.npmjs.org.evil.example/x.tgz" },
      "npm 메타의 받을 주소가 registry.npmjs.org 가 아닙니다",
      1,
    ],
    [
      "메타 404",
      { metaStatus: 404 },
      "npm 레지스트리에 연결하지 못했습니다. 서버와 같은 빌드로 설치하세요",
      1,
    ],
    [
      "tarball 500",
      { tgzStatus: 500 },
      "npm 레지스트리에 연결하지 못했습니다. 서버와 같은 빌드로 설치하세요",
      2,
    ],
  ] as const)("%s — 실패 문구, 파일을 남기지 않는다", async (_name, over, message, fetches) => {
    const dir = temp();
    const calls: Call[] = [];
    const result = await fetchNpmPluginTgz({
      version: VERSION,
      integrity: INTEGRITY,
      dir,
      fetch: registry(calls, over),
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain(message);
    expect(calls).toHaveLength(fetches);
    expect(existsSync(join(dir, "dodok-openclaw-plugin.tgz"))).toBe(false);
  });

  it("tarball 이 크기 상한을 넘으면 받다가 끊고 상한 문구, 파일을 남기지 않는다 — 흘려 읽기와 통째 읽기 둘 다", async () => {
    const big = "x".repeat(64);
    const streamed: Fetcher = async (url, init) => {
      const plain = await registry([], { body: big })(url, init);
      if (url === META_URL) return plain;
      let pulls = 0;
      return {
        ...plain,
        // 끝없는 응답 — 상한을 넘는 순간 끊지 않으면 이 시험이 끝나지 않는다
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(new TextEncoder().encode(big));
            if (pulls > 1000) controller.close();
          },
        }),
      };
    };
    for (const fetcher of [streamed, registry([], { body: big })]) {
      const dir = temp();
      const result = await fetchNpmPluginTgz({
        version: VERSION,
        integrity: INTEGRITY,
        dir,
        fetch: fetcher,
        maxBytes: 32,
      });
      expect(result).toEqual({ ok: false, message: npmTooLargeMessage(32) });
      expect(existsSync(join(dir, "dodok-openclaw-plugin.tgz"))).toBe(false);
    }
    // 상한 안이면 그대로 받는다(흘려 읽기)
    const exact: Fetcher = async (url, init) => {
      const plain = await registry([])(url, init);
      if (url === META_URL) return plain;
      return { ...plain, body: new Blob([TGZ]).stream() };
    };
    expect(
      await fetchNpmPluginTgz({
        version: VERSION,
        integrity: INTEGRITY,
        dir: temp(),
        fetch: exact,
        maxBytes: TGZ.length,
      }),
    ).toMatchObject({ ok: true });
    expect(NPM_TGZ_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it("시간 초과·연결 실패 — 닿지 못함 문구", async () => {
    for (const error of [
      Object.assign(new Error("t"), { name: "TimeoutError" }),
      new TypeError("fetch failed"),
    ]) {
      const result = await fetchNpmPluginTgz({
        version: VERSION,
        integrity: INTEGRITY,
        dir: temp(),
        fetch: (async () => {
          throw error;
        }) as Fetcher,
      });
      expect(result).toEqual({
        ok: false,
        message: expect.stringContaining("npm 레지스트리에 연결하지 못했습니다"),
      });
    }
  });

  const npmOpts = (fetcher: Fetcher, seen: { launched: LaunchSpec[] }) => {
    const state = join(temp(), "state");
    return {
      state,
      opts: {
        npm: { version: VERSION, integrity: INTEGRITY },
        enabled: true,
        bridgeOrigin: "https://chat.example",
        token: TOKEN,
        stateDir: state,
        env: { PATH: "/usr/bin", HOME: "/h" },
        openclawNode: "/usr/bin/node",
        openclawEntry: "/opt/openclaw/openclaw.mjs",
        fetch: fetcher,
        run: (async () => ({ stdout: '{"service":{"loaded":true}}' })) as CommandRunner,
        launch: async (spec: LaunchSpec) => void seen.launched.push(spec),
        platform: "linux" as const,
        now: () => NOW,
        exists: () => false,
      },
    };
  };

  it("startPluginUpdate npm 갈래 — 대조한 파일 경로를 스크립트에 넘겨 띄운다, 서버로는 받지 않는다", async () => {
    const calls: Call[] = [];
    const seen = { launched: [] as LaunchSpec[] };
    const { opts, state } = npmOpts(registry(calls), seen);
    expect(await startPluginUpdate(opts)).toEqual({ ok: true });
    expect(calls.map((c) => c.url)).toEqual([META_URL, TARBALL]);
    expect(seen.launched).toHaveLength(2);
    const paths = updatePaths(state);
    const [download] = readdirSync(paths.dir).filter((n) => n.startsWith("download-"));
    // 스크립트가 가리키는 것은 받아 대조한 그 파일이다(이름을 가정하지 않는다 — 받기가 돌려준 경로)
    const [received] = readdirSync(join(paths.dir, download!));
    const tgz = join(paths.dir, download!, received!);
    expect(readFileSync(tgz, "utf8")).toBe(TGZ);
    expect(readFileSync(paths.script, "utf8")).toContain(`dodok_tgz='${tgz}'`);
    expect(readFileSync(paths.script, "utf8")).not.toContain(TOKEN);
  });

  it("startPluginUpdate npm 갈래 무결성 불일치 — ack 사유, 스크립트를 띄우지 않고 치운다", async () => {
    const calls: Call[] = [];
    const seen = { launched: [] as LaunchSpec[] };
    const { opts, state } = npmOpts(registry(calls, { body: "tampered" }), seen);
    const result = await startPluginUpdate(opts);
    expect(result).toMatchObject({ ok: false, reason: "failed" });
    expect(result.ok === false && result.message).toContain("무결성");
    expect(seen.launched).toEqual([]);
    const paths = updatePaths(state);
    expect(existsSync(paths.lock)).toBe(false);
    expect(readdirSync(paths.dir).filter((n) => n.startsWith("download-"))).toEqual([]);
  });

  it("startPluginUpdate npm 갈래 — 판·무결성 꼴이 틀리면 invalid_version, 받지 않는다", async () => {
    const calls: Call[] = [];
    const { opts } = npmOpts(registry(calls), { launched: [] });
    expect(
      await startPluginUpdate({ ...opts, npm: { version: "latest", integrity: INTEGRITY } }),
    ).toMatchObject({
      ok: false,
      reason: "invalid_version",
    });
    expect(await startPluginUpdate({ ...opts, npm: { version: VERSION, integrity: "md5-x" } })).toMatchObject(
      {
        ok: false,
        reason: "invalid_version",
      },
    );
    expect(calls).toEqual([]);
  });
});

// OpenClaw 는 자기 launchd 서비스 안에서 온 gateway stop 을 거부한다(환경 변수·부모 사슬·작업 묶음). launchctl 은 부르지 않고 흉내만 낸다
describe("macOS — 임시 launchd 작업으로 서비스 밖에서 돌린다", () => {
  const LABEL = `chat.dodok.plugin-update.${NOW}`;
  const TARGET = `gui/501/${LABEL}`;
  const GATEWAY_ENV = {
    PATH: "/opt/x/bin:/usr/bin:/bin",
    HOME: "/Users/it's me",
    OPENCLAW_PROFILE: "work",
    OPENCLAW_STATE_DIR: "/Users/me/.openclaw-work",
    OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.custom",
    OPENCLAW_SERVICE_MARKER: "openclaw",
    OPENCLAW_SERVICE_KIND: "gateway",
    XPC_SERVICE_NAME: "ai.openclaw.custom",
    LAUNCH_JOB_LABEL: "ai.openclaw.custom",
    LAUNCH_JOB_NAME: "ai.openclaw.custom",
    MULTI: "a\nb",
    BASH_ENV: "/tmp/evil",
    IFS: "x",
    DODOK_BRIDGE_TOKEN: TOKEN,
  };
  async function start(over: Partial<Parameters<typeof startPluginUpdate>[0]> = {}, stateDir?: string) {
    const state = stateDir ?? join(temp(), "state");
    const launched: LaunchSpec[] = [];
    const run: string[][] = [];
    const result = await startPluginUpdate({
      sha256: SHA,
      enabled: true,
      bridgeOrigin: "https://chat.example",
      token: TOKEN,
      stateDir: state,
      env: GATEWAY_ENV,
      openclawNode: "/usr/bin/node",
      openclawEntry: "/opt/openclaw/openclaw.mjs",
      fetch: async () => ({
        status: 200,
        arrayBuffer: async () => new TextEncoder().encode(TGZ).buffer as ArrayBuffer,
      }),
      run: async (file, args) => {
        run.push([file, ...args]);
        return { stdout: '{"service":{"loaded":true}}' };
      },
      launch: async (spec) => void launched.push(spec),
      platform: "darwin",
      uid: 501,
      now: () => NOW,
      exists: () => false,
      stopDelaySeconds: 0,
      ...over,
    });
    return { result, state, paths: updatePaths(state), launched, run };
  }

  it("한 번만 도는 plist 를 상태 폴더에 쓰고 gui 도메인에 등록한다 — submit·KeepAlive 를 쓰지 않는다", async () => {
    const { result, paths, launched } = await start();
    expect(result).toEqual({ ok: true });
    const plist = join(paths.dir, `${LABEL}.plist`);
    const guardLabel = `chat.dodok.plugin-update.guard-${NOW}`;
    expect(launched.map((spec) => [spec.file, ...spec.args])).toEqual([
      ["/bin/launchctl", "bootstrap", "gui/501", join(paths.dir, `${guardLabel}.plist`)],
      ["/bin/launchctl", "bootstrap", "gui/501", plist],
    ]);
    const guard = readFileSync(join(paths.dir, `${guardLabel}.plist`), "utf8");
    expect(guard).toContain(`<string>${paths.guard}</string>`);
    expect(guard).toContain("<key>StartInterval</key><integer>10</integer>");
    expect(guard).not.toContain("KeepAlive");
    const text = readFileSync(plist, "utf8");
    expect(text).toContain(`<key>Label</key><string>${LABEL}</string>`);
    expect(text).toContain(`<string>/bin/bash</string><string>${paths.script}</string>`);
    expect(text).toContain("<key>RunAtLoad</key><true/>");
    expect(text).not.toContain("KeepAlive");
    expect(text).toContain(`<key>StandardErrorPath</key><string>${paths.log}</string>`);
    // 환경 변수는 launchctl print 에 보이는 plist 가 아니라 0600 파일로 넘긴다
    expect(text).not.toContain("OPENCLAW_PROFILE");
    const envFile = join(paths.dir, `${LABEL}.env`);
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(envFile, "utf8")).not.toContain(TOKEN);
  });

  it("스크립트 — PATH·HOME·프로필·상태 폴더는 그대로, 서비스 표시는 빼고 돌고, 끝나면 작업과 파일을 지운다", async () => {
    const base = temp();
    const { bin, log, served } = fakeBin(base);
    writeFileSync(
      join(bin, "openclaw"),
      `#!/bin/sh\nprintf 'openclaw %s\\n' "$*" >> '${log}'\nenv > '${base}/env.txt'\n`,
    );
    writeFileSync(join(bin, "launchctl"), `#!/bin/sh\nprintf 'launchctl %s\\n' "$*" >> '${log}'\n`);
    chmodSync(join(bin, "launchctl"), 0o755);
    const { paths, state } = await start({
      env: { ...GATEWAY_ENV, PATH: `${bin}:/usr/bin:/bin` },
      openclawNode: process.execPath,
      launchctl: join(bin, "launchctl"),
      ...served,
    });
    // launchd 가 띄우는 것처럼 거의 빈 환경에서
    const env = { PATH: "/usr/bin:/bin", XPC_SERVICE_NAME: LABEL };
    expect(spawnSync("bash", [paths.script], { env, encoding: "utf8" }).status).toBe(0);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls.map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual([
      // Gateway 를 돌리던 진입 파일이 없어 PATH 의 openclaw 로 넘어왔다
      "openclaw --version",
      "openclaw gateway stop",
      "openclaw plugins install",
      "openclaw gateway start",
      `launchctl bootout ${TARGET}`,
    ]);
    const seen = readFileSync(join(base, "env.txt"), "utf8");
    expect(seen).toContain(`PATH=${bin}:/usr/bin:/bin\n`);
    expect(seen).toContain("HOME=/Users/it's me\n");
    expect(seen).toContain("OPENCLAW_PROFILE=work\n");
    expect(seen).toContain("OPENCLAW_STATE_DIR=/Users/me/.openclaw-work\n");
    // 서비스 라벨을 직접 정한 Gateway — 빼면 openclaw 가 다른 서비스를 내린다
    expect(seen).toContain("OPENCLAW_LAUNCHD_LABEL=ai.openclaw.custom\n");
    expect(seen).toContain("MULTI=a\nb\n");
    expect(seen).not.toContain("XPC_SERVICE_NAME=ai.openclaw.custom");
    for (const name of ["OPENCLAW_SERVICE_MARKER", "OPENCLAW_SERVICE_KIND", "LAUNCH_JOB_LABEL", "BASH_ENV"])
      expect(seen).not.toContain(`${name}=`);
    expect(readLastUpdate(state)).toMatchObject({ ok: true });
    expect(readdirSync(paths.dir).sort()).toEqual([
      `chat.dodok.plugin-update.guard-${NOW}.env`,
      `chat.dodok.plugin-update.guard-${NOW}.plist`,
      "guard.sh",
      "last.json",
      "update.sh",
    ]);
    // 다시 불려도(작업이 남아 되살아나도) 아무것도 하지 않는다 — 환경 파일이 한 번짜리 표다
    spawnSync("bash", [paths.script], { env });
    const again = readFileSync(log, "utf8").trim().split("\n").slice(calls.length);
    expect(again).toEqual([`launchctl bootout ${TARGET}`]);
    // 지킴이는 할 일이 없어진 것을 보고, 죽은 업데이트의 작업까지 치우고 스스로 사라진다
    writeFileSync(join(paths.dir, `${LABEL}.plist`), "남은 것");
    spawnSync("bash", [paths.guard], { env });
    expect(readFileSync(log, "utf8").trim().split("\n").slice(-2)).toEqual([
      `launchctl bootout ${TARGET}`,
      `launchctl bootout gui/501/chat.dodok.plugin-update.guard-${NOW}`,
    ]);
    expect(readdirSync(paths.dir).sort()).toEqual(["guard.sh", "last.json", "update.sh"]);
  });

  it("설치가 실패해도 Gateway 를 다시 올리고 작업을 지운다", async () => {
    const base = temp();
    const { bin, log, served } = fakeBin(base, "install");
    writeFileSync(join(bin, "launchctl"), `#!/bin/sh\nprintf 'launchctl %s\\n' "$*" >> '${log}'\n`);
    chmodSync(join(bin, "launchctl"), 0o755);
    const { paths, state } = await start({
      env: { ...GATEWAY_ENV, PATH: `${bin}:/usr/bin:/bin` },
      openclawNode: process.execPath,
      launchctl: join(bin, "launchctl"),
      ...served,
    });
    spawnSync("bash", [paths.script], { env: { PATH: "/usr/bin:/bin" } });
    expect(readFileSync(log, "utf8").trim().split("\n").slice(-2)).toEqual([
      "openclaw gateway start",
      `launchctl bootout ${TARGET}`,
    ]);
    expect(readLastUpdate(state)).toMatchObject({ ok: false });
  });

  it("등록하지 못하면 failed 로 답하고 plist·환경 파일을 치운다", async () => {
    const { result, paths } = await start({
      launch: async () => {
        throw new Error("launchctl exit 5");
      },
    });
    expect(result).toEqual({ ok: false, reason: "failed", message: LAUNCH_FAILED_MESSAGE });
    expect(readdirSync(paths.dir).sort()).toEqual(["guard.sh", "update.sh"]);
  });

  it("죽은 업데이트가 남긴 작업은 다음 업데이트가 지운다", async () => {
    const state = join(temp(), "state");
    const dir = updatePaths(state).dir;
    mkdirSync(dir, { recursive: true });
    for (const ext of ["plist", "env"]) writeFileSync(join(dir, `chat.dodok.plugin-update.7.${ext}`), "x");
    const { result, run } = await start({}, state);
    expect(result).toEqual({ ok: true });
    expect(run).toContainEqual(["/bin/launchctl", "bootout", "gui/501/chat.dodok.plugin-update.7"]);
    expect(readdirSync(dir).filter((n) => n.includes("update.7."))).toEqual([]);
  });
});

describe("restorablePluginRoot — 사람의 폴더를 지우지 않는다", () => {
  it("상태 폴더의 extensions 아래에 진짜로 있을 때만", () => {
    const base = temp();
    const state = join(base, "state");
    const installed = join(state, "extensions", "dodok");
    const repo = join(base, "repo", "packages", "openclaw-plugin");
    for (const dir of [installed, repo, join(state, "npm", "dodok")]) mkdirSync(dir, { recursive: true });
    expect(restorablePluginRoot(installed, state)).toBe(installed);
    // 소스 폴더, npm 으로 설치한 자리, 없는 자리
    for (const other of [repo, join(state, "npm", "dodok"), join(base, "none"), undefined])
      expect(restorablePluginRoot(other, state)).toBeUndefined();
    // 링크로 설치한 것 — extensions 아래의 이름이어도 가리키는 곳이 밖이다
    rmSync(installed, { recursive: true });
    symlinkSync(repo, installed);
    expect(restorablePluginRoot(installed, state)).toBeUndefined();
    // 상태 폴더 자체가 링크인 것은 괜찮다
    rmSync(installed);
    mkdirSync(installed);
    symlinkSync(state, join(base, "alias"));
    expect(restorablePluginRoot(join(base, "alias", "extensions", "dodok"), join(base, "alias"))).toBe(
      installed,
    );
  });

  it("링크로 설치한 플러그인이면 스크립트가 그 폴더를 모른다", async () => {
    const base = temp();
    const state = join(base, "state");
    const repo = join(base, "repo");
    for (const dir of [repo, join(state, "extensions")]) mkdirSync(dir, { recursive: true });
    symlinkSync(repo, join(state, "extensions", "dodok"));
    await startPluginUpdate({
      sha256: SHA,
      enabled: true,
      bridgeOrigin: "https://chat.example",
      token: TOKEN,
      stateDir: state,
      env: { PATH: "/usr/bin", HOME: base },
      openclawNode: "/usr/bin/node",
      openclawEntry: "/opt/openclaw/openclaw.mjs",
      pluginRoot: join(state, "extensions", "dodok"),
      fetch: async () => ({
        status: 200,
        arrayBuffer: async () => new TextEncoder().encode(TGZ).buffer as ArrayBuffer,
      }),
      run: async () => ({ stdout: '{"service":{"loaded":true}}' }),
      launch: async () => undefined,
      platform: "linux",
      exists: () => false,
    });
    for (const file of [updatePaths(state).script, updatePaths(state).guard]) {
      expect(readFileSync(file, "utf8")).toContain("dodok_plugin=''");
      expect(readFileSync(file, "utf8")).not.toContain(repo);
    }
  });
});

describe("설정을 더 새 openclaw 가 썼으면 내리지 않는다 — 옛 Gateway 가 시작을 거부한다", () => {
  it.each([
    ['{"meta":{"lastTouchedVersion":"2026.12.23"}}', "2026.12.21", "2026.12.23"],
    ["{ meta: { lastTouchedVersion: '2027.1.2' } }", "2026.12.21", "2027.1.2"],
    ['{"meta":{"lastTouchedVersion":"2026.12.21"}}', "2026.12.21", null],
    ['{"meta":{"lastTouchedVersion":"2026.12.9"}}', "2026.12.21", null],
    ["{}", "2026.12.21", null],
  ])("%s / Gateway %s", (text, running, expected) => {
    const file = join(temp(), "openclaw.json");
    writeFileSync(file, text);
    expect(newerConfigVersion(file, running)).toBe(expected);
    expect(newerConfigVersion(`${file}.none`, running)).toBeNull();
  });

  it("업데이트를 시작하지 않고 까닭을 바로 답한다", async () => {
    const state = join(temp(), "state");
    mkdirSync(state);
    writeFileSync(join(state, "openclaw.json"), '{"meta":{"lastTouchedVersion":"2026.12.23"}}');
    const launched: LaunchSpec[] = [];
    const result = await startPluginUpdate({
      sha256: SHA,
      enabled: true,
      bridgeOrigin: "https://chat.example",
      token: TOKEN,
      stateDir: state,
      env: { PATH: "/usr/bin" },
      gatewayVersion: "2026.12.21",
      launch: async (spec) => void launched.push(spec),
    });
    expect(result).toEqual({
      ok: false,
      reason: "failed",
      message: newerConfigMessage("2026.12.23", "2026.12.21", undefined),
    });
    for (const install of [undefined, { owner: null }, { owner: "macos-app" as const }])
      expect(
        newerConfigMessage("2026.12.23-beta.10", "2026.12.21-beta.10", install).length,
      ).toBeLessThanOrEqual(400);
    expect(launched).toEqual([]);
    expect(existsSync(updatePaths(state).lock)).toBe(false);
  });
});

describe("gatewayService — 켤 때 openclaw 를 거치지 않으려고 서비스를 읽는다", () => {
  const read = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, exists = () => true) =>
    gatewayService({ env, platform, uid: 501, launchctl: "/bin/launchctl", exists });

  it("macOS — 라벨을 직접 정했으면 그것, 아니면 launchd 가 준 이름", () => {
    const plist = "/Users/me/Library/LaunchAgents/ai.openclaw.gateway.plist";
    expect(read("darwin", { HOME: "/Users/me", XPC_SERVICE_NAME: "ai.openclaw.gateway" })).toEqual({
      kind: "launchd",
      launchctl: "/bin/launchctl",
      domain: "gui/501",
      target: "gui/501/ai.openclaw.gateway",
      plist,
    });
    expect(
      read("darwin", { HOME: "/h", OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.x", XPC_SERVICE_NAME: "y.z" }),
    ).toMatchObject({ target: "gui/501/ai.openclaw.x" });
  });

  it("모르면 undefined — 터미널에서 띄운 것(XPC_SERVICE_NAME=0), plist 가 없는 것", () => {
    expect(read("darwin", { HOME: "/h", XPC_SERVICE_NAME: "0" })).toBeUndefined();
    expect(read("darwin", { HOME: "/h", XPC_SERVICE_NAME: "a.b" }, () => false)).toBeUndefined();
    expect(read("linux", { PATH: "/usr/bin" })).toBeUndefined();
  });

  it("Linux — systemd 유닛", () => {
    expect(read("linux", { PATH: "/usr/bin", OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway" })).toEqual({
      kind: "systemd",
      systemctl: "/usr/bin/systemctl",
      unit: "openclaw-gateway.service",
    });
  });
});

describe("watchUpdateFailure — Gateway 가 내려가지 않은 채 난 실패를 지금의 연결로", () => {
  const write = (state: string, body: object) => {
    mkdirSync(updatePaths(state).dir, { recursive: true });
    writeFileSync(updatePaths(state).result, JSON.stringify(body));
  };
  const OLD = { ok: false, message: "지난번", at: "2026-12-01T00:00:00.000Z" };
  const NEW = { ok: false, message: "이번", at: "2026-12-02T00:00:00.000Z" };

  it("새 실패 결과가 생기면 보낼 수 있을 때까지 다시 해 보고 한 번만 보낸다", async () => {
    const state = join(temp(), "state");
    write(state, OLD);
    const tries: unknown[] = [];
    const done = watchUpdateFailure({
      stateDir: state,
      previousAt: OLD.at,
      signal: new AbortController().signal,
      intervalMs: 5,
      report: (outcome) => tries.push(outcome) >= 2,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(tries).toEqual([]);
    write(state, NEW);
    await done;
    expect(tries).toEqual([NEW, NEW]);
  });

  it("성공 결과는 보내지 않는다(새 플러그인이 hello 로 알린다). 멈추라면 멈춘다", async () => {
    const state = join(temp(), "state");
    write(state, { ok: true, at: NEW.at });
    const tries: unknown[] = [];
    const opts = { stateDir: state, previousAt: undefined, intervalMs: 5, report: () => tries.push(1) > 0 };
    await watchUpdateFailure({ ...opts, signal: new AbortController().signal });
    await watchUpdateFailure({ ...opts, signal: AbortSignal.abort() });
    expect(tries).toEqual([]);
  });
});

describe("nodeLauncher — 실제 spawn", () => {
  const spec = (file: string, args: string[]): LaunchSpec => ({
    file,
    args,
    env: { PATH: "/usr/bin:/bin" },
    logPath: join(temp(), "update.log"),
  });
  it("곧바로 0 이 아니게 끝나면 거절한다(systemd-run 이 scope 를 못 만든 경우)", async () => {
    await expect(nodeLauncher(spec("/bin/sh", ["-c", "exit 3"]))).rejects.toThrow("exit 3");
  });
  it("실행 파일이 없으면 거절한다", async () => {
    await expect(nodeLauncher(spec("/nonexistent/dodok-x", []))).rejects.toThrow();
  });
  it("지켜보는 동안 살아 있으면 띄운 것으로 친다", async () => {
    await expect(nodeLauncher(spec("/bin/sh", ["-c", "sleep 3"]))).resolves.toBeUndefined();
  });
});

describe("설정과 마지막 결과", () => {
  it("remoteUpdate 는 기본 허용, false 면 끔, 설정이 틀렸으면 받지 않는다", () => {
    expect(resolveRemoteUpdate(undefined)).toBe(true);
    expect(resolveRemoteUpdate({ remoteUpdate: true })).toBe(true);
    expect(resolveRemoteUpdate({ remoteUpdate: false })).toBe(false);
    expect(resolveRemoteUpdate({ remoteUpdate: "no" })).toBe(false);
  });
  it("결과 파일이 없거나 꼴이 틀리면 undefined", () => {
    const state = join(temp(), "state");
    expect(readLastUpdate(state)).toBeUndefined();
    mkdirSync(updatePaths(state).dir, { recursive: true });
    writeFileSync(updatePaths(state).result, "{nope");
    expect(readLastUpdate(state)).toBeUndefined();
  });
});
