import { compareVersions, helloModels, RUNNER_PROGRAM_NAME, runnerFailureMessage } from "@dodok/shared";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DodokMcpHttp } from "../../dodok-mcp-http";
import type { ProgramDetection, ProgramDriver } from "../../driver";
import type { CliSpawner } from "../claude/cli-processes";
import { findOnPath, type IsExecutable, isExecutableFile, type ReadVersion } from "../claude/executable";
import type { SdkPort } from "../claude/sdk";
import { lockdownConfig, writeConfig } from "./config";
import { lockdownEnv, openCodeEnv } from "./env";
import { LOGIN_REQUIRED } from "./errors";
import { readModels, toModelEntries } from "./models";
import { openCodeMode, openCodeRules } from "./permissions";
import { type OpenCodeHarness, runOpenCode } from "./run";
import { plantCanary, verifyServer } from "./self-check";
import { openOpenCodeServer } from "./server";
import {
  installCommand,
  OPENCODE_MIN_VERSION,
  OPENCODE_TESTED_VERSIONS,
  readOpenCodeVersion,
  untested,
  usableVersions,
} from "./version";

// OpenCode 드라이버(실행 프로그램 스펙 15장) — 실행마다 `opencode serve` 를 하나 띄우고 끝나면 끈다

export type OpenCodeDriverOptions = {
  sdk: Pick<SdkPort, "createMcpServer">;
  spawnCli: CliSpawner;
  mcp: DodokMcpHttp;
  harness?: OpenCodeHarness;
  /** 서버가 서브에이전트의 소속을 안다 — 연결할 때마다 달라질 수 있다 */
  subagents?: () => boolean;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isExecutable?: IsExecutable;
  readVersion?: ReadVersion;
  logger?: { info(msg: string): void };
};

const LABEL = RUNNER_PROGRAM_NAME.opencode;
/** 함정이 뒤늦게 실행되는지 보는 시간 — 막지 않으면 플러그인 목록이 나올 때 이미 실행돼 있다 */
const CANARY_WAIT_MS = 300;

export function createOpenCodeDriver(opts: OpenCodeDriverOptions): ProgramDriver {
  const env = opts.baseEnv ?? process.env;
  const isExecutable = opts.isExecutable ?? isExecutableFile;
  const readVersion = opts.readVersion ?? readOpenCodeVersion;
  let chosen: { executable: string; version: string } | undefined;
  let lastCeiling: Parameters<ProgramDriver["detect"]>[0] | undefined;

  async function detect(ceiling: Parameters<ProgramDriver["detect"]>[0]): Promise<ProgramDetection> {
    lastCeiling = ceiling;
    const login = ceiling.configDir === undefined ? "default" : "dedicated";
    const no = (reason: string, more: Partial<ProgramDetection> = {}): ProgramDetection => {
      chosen = undefined;
      return { available: false, auth: "unknown", login, reason, issue: "unusable", ...more };
    };
    if ((opts.platform ?? process.platform) === "win32")
      return no(`Windows에서는 ${LABEL}를 지원하지 않습니다`);
    if (ceiling.executable !== undefined && !isExecutable(ceiling.executable))
      return no(
        "설정한 executable이 없거나 실행할 수 없습니다. 러너 설정의 programs.opencode.executable을 확인하세요",
      );
    const path = ceiling.executable ?? findOnPath("opencode", env.PATH, isExecutable);
    if (path === undefined)
      return no(`${LABEL}가 설치되어 있지 않습니다. 러너 머신에 설치하세요`, { issue: "missing" });
    const version = await readVersion(path, openCodeEnv(env, ceiling.configDir));
    if (version === undefined || compareVersions(version, OPENCODE_MIN_VERSION) < 0)
      return no(
        `${LABEL} ${OPENCODE_MIN_VERSION} 이상이 필요합니다. 러너 머신에서 이 명령을 실행하세요: ${installCommand()}`,
        {
          issue: "outdated",
          ...(version === undefined ? {} : { version }),
        },
      );
    if (!OPENCODE_TESTED_VERSIONS.includes(version))
      return no(
        `${LABEL} ${version}은(는) 확인하지 않은 버전이라 실행할 수 없습니다. 쓸 수 있는 버전: ${usableVersions()}. 러너를 업데이트하거나, 러너 머신에서 이 명령을 실행하세요: ${installCommand()}`,
        { version },
      );

    const place = realpathSync.native(mkdtempSync(join(env.TMPDIR || tmpdir(), "dodok-opencode-check-")));
    const config = lockdownConfig(
      openCodeRules({ mode: openCodeMode("plan"), denied: [], allowOutside: false }),
      opts.harness?.config,
    );
    const files = writeConfig(config, env);
    let server: Awaited<ReturnType<typeof openOpenCodeServer>> | undefined;
    try {
      const canary = plantCanary(place);
      server = await openOpenCodeServer(opts.spawnCli, {
        command: path,
        env: { ...openCodeEnv(env, ceiling.configDir), ...opts.harness?.env, ...lockdownEnv(files.folder) },
      });
      const wrong = await verifyServer(server, { workdir: place, folder: files.folder, config, mcp: false });
      await new Promise((resolve) => setTimeout(resolve, CANARY_WAIT_MS));
      if (wrong !== undefined || canary.triggered()) {
        opts.logger?.info(
          `dodok-runner: ${LABEL} 점검 실패: ${canary.triggered() ? "저장소의 코드가 실행됩니다" : wrong}`,
        );
        return no(`${LABEL}가 저장소의 설정이나 코드를 막지 못해 쓸 수 없습니다`, { version });
      }
      chosen = { executable: path, version };
      const found = await readModels(server, place);
      const models = toModelEntries(found);
      return {
        available: true,
        version,
        login,
        cli: "installed",
        ...(models.length > 0
          ? { auth: "ok", ...helloModels(models) }
          : { auth: "missing", reason: LOGIN_REQUIRED }),
      };
    } catch (error) {
      const why = `${error instanceof Error ? error.message : String(error)} ${server?.stderrTail() ?? ""}`;
      opts.logger?.info(`dodok-runner: ${LABEL} 확인 실패: ${why.trim().slice(0, 500)}`);
      return no(`${LABEL}의 상태를 확인하지 못했습니다`, { version });
    } finally {
      await server?.close();
      files.remove();
      rmSync(place, { recursive: true, force: true });
    }
  }

  return {
    program: "opencode",
    label: LABEL,
    capabilities: {
      serverSessionIds: false,
      approvals: true,
      images: true,
      interrupt: true,
      mcpTools: true,
      costs: false,
    },
    detect,
    async startRun(spec, sink, signal) {
      const unavailable = () => sink.error("INTERNAL", runnerFailureMessage("unavailable", "opencode"));
      if (chosen === undefined) return unavailable();
      // OpenCode 는 스스로 업데이트한다. 바뀌었으면 처음부터 다시 본다
      const now = await readVersion(chosen.executable, openCodeEnv(env, spec.configDir));
      if (now !== chosen.version) {
        opts.logger?.info(
          `dodok-runner: ${LABEL}가 ${chosen.version}에서 ${now ?? "(알 수 없음)"}(으)로 바뀌어 다시 확인합니다`,
        );
        const again = await detect(lastCeiling!);
        if (!again.available || !chosen) {
          opts.logger?.info(`dodok-runner: ${LABEL}를 쓸 수 없습니다: ${again.reason ?? "까닭 모름"}`);
          if (again.version !== undefined && !OPENCODE_TESTED_VERSIONS.includes(again.version))
            return sink.error(
              "INTERNAL",
              runnerFailureMessage("untestedVersion", "opencode", untested(again.version)),
            );
          return unavailable();
        }
      }
      await runOpenCode(spec, {
        ...chosen,
        baseEnv: env,
        spawnCli: opts.spawnCli,
        sdk: opts.sdk,
        mcp: opts.mcp,
        ...(opts.harness ? { harness: opts.harness } : {}),
        subagents: opts.subagents?.() ?? false,
        sink,
        signal,
        ...(opts.logger ? { log: (line: string) => opts.logger?.info(line) } : {}),
      });
    },
  };
}
