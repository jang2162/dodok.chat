import {
  compareVersions,
  helloModels,
  RUNNER_PROGRAM_NAME,
  runnerFailureText,
  type RunnerModelEntry,
} from "@dodok/shared";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import type { DodokMcpHttp } from "../../dodok-mcp-http";
import type { ProgramDetection, ProgramDriver } from "../../driver";
import type { CliSpawner } from "../claude/cli-processes";
import { findOnPath, type IsExecutable, isExecutableFile, type ReadVersion } from "../claude/executable";
import type { SdkPort } from "../claude/sdk";
import { LOGIN_REQUIRED, needsLogin } from "./errors";
import { appServerArgs, lockdownConfig } from "./lockdown";
import { readProfile } from "./permissions";
import { codexOwnPath } from "./reads";
import { type CodexRpc, openCodexRpc } from "./rpc";
import { codexEnv, codexHome, initialize, runCodex } from "./run";
import { canaryIn, checkSandbox } from "./self-check";
import { readCodexFeatures, readCodexVersion } from "./version";

// Codex 드라이버(실행 프로그램 스펙) — 실행마다 `codex app-server` 를 하나 띄우고 끝나면 끈다. 중지해도 남던 명령이 함께 끝난다

/** 권한 프로필과 승인의 동작을 잰 가장 낮은 판 */
export const CODEX_MIN_VERSION = "0.180.0";
/** hello 를 붙드는 시간 — 넘으면 쓸 수 없는 것으로 알린다 */
const DETECT_TIMEOUT_MS = 15_000;

export type CodexDriverOptions = {
  sdk: Pick<SdkPort, "createMcpServer">;
  spawnCli: CliSpawner;
  mcp: DodokMcpHttp;
  /** 시험이 바꿔 끼운다 — 자가 점검이 네트워크를 해 볼 프로그램 */
  netTools?: readonly (readonly string[])[];
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isExecutable?: IsExecutable;
  readVersion?: ReadVersion;
  detectTimeoutMs?: number;
  logger?: { info(msg: string): void };
};

const LABEL = RUNNER_PROGRAM_NAME.codex;
const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/**
 * 받는 추론 강도 — 여기 없는 이름은 강도가 아니라 다른 방식이다. 0.180.0 에서 재니 `ultra` 는 여러 에이전트를 띄우는 모드라 그 기능을 끈
 * 우리에게서는 `xhigh` 로, `persistent` 는 `disabled` 로 갔다. 고른 사람은 더 세다고 믿는다
 */
const LEVELS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** `model/list` 의 한 쪽 — 모르는 모양의 줄은 뺀다 */
export function toModelEntries(answer: unknown): RunnerModelEntry[] {
  const data = record(answer).data;
  const rows = (Array.isArray(data) ? data : []).map(record).filter((m) => m.hidden !== true);
  const out = rows.flatMap((m): RunnerModelEntry[] => {
    const value = m.model ?? m.id;
    if (typeof value !== "string" || value === "" || value.length > 128) return [];
    const efforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
    return [
      {
        value,
        displayName: (typeof m.displayName === "string" && m.displayName ? m.displayName : value).slice(
          0,
          80,
        ),
        efforts: efforts
          .map((e) => record(e).reasoningEffort)
          .filter((e): e is string => typeof e === "string" && LEVELS.has(e)),
      },
    ];
  });
  const basic = rows.find((m) => m.isDefault === true);
  const chosen = out.find((m) => m.value === (basic?.model ?? basic?.id));
  // 「기본」이 무엇인지 — 화면은 default 줄의 resolvedLabel 로 보인다
  return chosen
    ? [
        {
          value: "default",
          displayName: "Default",
          efforts: chosen.efforts,
          resolvedLabel: chosen.displayName,
        },
        ...out,
      ]
    : out;
}

export function createCodexDriver(opts: CodexDriverOptions): ProgramDriver {
  const env = opts.baseEnv ?? process.env;
  const isExecutable = opts.isExecutable ?? isExecutableFile;
  let chosen: { executable: string; version: string; features: ReadonlySet<string> } | undefined;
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
        "설정한 executable이 없거나 실행할 수 없습니다. 러너 설정의 programs.codex.executable을 확인하세요",
      );
    const path = ceiling.executable ?? findOnPath("codex", env.PATH, isExecutable);
    if (path === undefined)
      return no(`${LABEL}가 설치되어 있지 않습니다. 러너 머신에 설치하세요`, { issue: "missing" });
    const version = await (opts.readVersion ?? readCodexVersion)(path, env);
    if (version === undefined || compareVersions(version, CODEX_MIN_VERSION) < 0)
      return no(`${LABEL} ${CODEX_MIN_VERSION} 이상이 필요합니다. 러너 머신에서 업데이트하세요`, {
        issue: "outdated",
        ...(version === undefined ? {} : { version }),
      });

    const features = await readCodexFeatures(path, env, ceiling.configDir);
    if (!features) return no(`${LABEL}의 기능 목록을 읽지 못했습니다`, { version });

    const place = realpathSync.native(mkdtempSync(join(tmpdir(), "dodok-codex-")));
    const profile = {
      name: "dodok-detect",
      rules: readProfile(place, {
        allowOutside: false,
        confine: true,
        reads: [codexOwnPath(path)].filter((p) => p !== undefined),
      }),
    };
    let rpc: CodexRpc | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      rpc = openCodexRpc(
        opts.spawnCli,
        {
          command: path,
          args: appServerArgs(lockdownConfig(profile), features, {
            shell: true,
            edit: true,
            disabledDodokTools: [],
          }),
          cwd: parse(place).root,
          env: codexEnv(env, ceiling.configDir),
        },
        async () => undefined,
      );
      const opened = rpc;
      const look = async (): Promise<ProgramDetection> => {
        await initialize(opened);
        const check = await checkSandbox(opened, {
          profile: profile.name,
          workdir: place,
          ...(opts.netTools ? { netTools: opts.netTools } : {}),
          secret: canaryIn(codexHome(env, ceiling.configDir)),
        });
        if (!check.ok) {
          opts.logger?.info(`dodok-runner: ${LABEL} 샌드박스 점검 실패(${check.reason}): ${check.detail}`);
          return no(`이 컴퓨터에서 ${LABEL}의 샌드박스를 쓸 수 없습니다`, { version });
        }
        const missing = needsLogin(await opened.request("account/read", { refreshToken: false }));
        const models = toModelEntries(await opened.request("model/list", {}));
        chosen = { executable: path, version, features };
        return {
          available: true,
          version,
          login,
          cli: "installed",
          ...(models.length > 0 ? helloModels(models) : {}),
          auth: missing ? "missing" : "ok",
          ...(missing ? { reason: LOGIN_REQUIRED } : {}),
        };
      };
      return await Promise.race([
        look(),
        new Promise<ProgramDetection>((resolve) => {
          timer = setTimeout(
            () => resolve(no(`${LABEL}가 제때 답하지 않았습니다`, { version })),
            opts.detectTimeoutMs ?? DETECT_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      const why = `${error instanceof Error ? error.message : String(error)} ${rpc?.stderrTail() ?? ""}`;
      opts.logger?.info(`dodok-runner: ${LABEL} 확인 실패: ${why.trim().slice(0, 500)}`);
      return no(`${LABEL}의 상태를 확인하지 못했습니다`, { version });
    } finally {
      clearTimeout(timer);
      await rpc?.close();
      rmSync(place, { recursive: true, force: true });
    }
  }

  return {
    program: "codex",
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
      if (chosen === undefined) {
        sink.error("INTERNAL", runnerFailureText("unavailable", "codex"));
        return;
      }
      // Codex 는 스스로 업데이트한다. 바뀌었으면 기능 목록과 샌드박스부터 다시 본다
      const now = await (opts.readVersion ?? readCodexVersion)(chosen.executable, env);
      if (now !== chosen.version) {
        opts.logger?.info(
          `dodok-runner: ${LABEL}가 ${chosen.version}에서 ${now ?? "(알 수 없음)"}(으)로 바뀌어 다시 확인합니다`,
        );
        const again = await detect(lastCeiling!);
        if (!again.available || !chosen) {
          opts.logger?.info(`dodok-runner: ${LABEL}를 쓸 수 없습니다: ${again.reason ?? "까닭 모름"}`);
          sink.error("INTERNAL", runnerFailureText("unavailable", "codex"));
          return;
        }
      }
      await runCodex(spec, {
        ...chosen,
        ...(opts.netTools ? { netTools: opts.netTools } : {}),
        baseEnv: env,
        spawnCli: opts.spawnCli,
        sdk: opts.sdk,
        mcp: opts.mcp,
        sink,
        signal,
        ...(opts.logger ? { log: (line: string) => opts.logger?.info(line) } : {}),
      });
    },
  };
}
