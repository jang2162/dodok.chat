import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { AppMcpMode, RunnerPermissionMode, RunnerProgram, RunnerRootId } from "@dodok/shared";
import { z } from "zod";

// 설정 파일 — 러너 머신의 값(서버 주소·토큰 자리·봇 폴더·원격 업데이트·프로그램별 로그인 디렉터리·실행 파일)과 선택 「천장」
// (ceiling)을 쥔다(러너 설정 앱 스펙). 실행 설정(루트·권한 상한·동시 실행 수…)은 앱이 정하고 서버가 보낸다 — 천장이 있으면 러너가
// 둘을 겹친다. 옛 모양(ceiling 없이 최상위 roots·programs…)은 그 값 전체를 천장으로 읽는다(사용자 결정 2026-12-03). 오류 문구는 러너
// 터미널·로그에 그대로 찍히므로 토큰 값과 호스트 경로 원문을 싣지 않는다 — 루트는 라벨로, 파일은 키 이름으로 가리킨다

/** 옛 설정(에이전트를 이 파일에 적던 판)의 agents 키 — 스키마 오류보다 먼저 이 문구로 거절한다 */
export const LEGACY_AGENTS_MESSAGE =
  "에이전트는 이제 앱에서 만듭니다 — 설정에서 agents 를 지우고 roots 를 적으세요";

/** 새 모양(ceiling)과 옛 최상위 roots 를 함께 적은 파일 — 어느 쪽이 천장인지 모호해 거절한다 */
export const MIXED_SHAPES_MESSAGE =
  "설정 파일 오류 — ceiling 과 옛 최상위 roots 를 함께 둘 수 없습니다(옛 값을 ceiling 아래로 옮기세요)";

/** 옛 모양 파일 — 시작할 때 한 번 남기는 안내 */
export const LEGACY_CEILING_NOTICE =
  "이 설정 파일은 보안 천장으로 읽습니다 — 앱에서 설정을 고치려면 dodok-runner setup 으로 새 모양을 만들거나 ceiling 아래로 옮기세요";

const Root = z.strictObject({
  id: RunnerRootId,
  path: z.string().min(1),
  label: z.string().min(1).max(64).optional(),
});

const ToolNames = z.array(z.string().min(1).max(200)).max(100);

const AppMcpCommandsSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[^/\\]+$/, "basename only"),
  )
  .max(64);

// 옛 모양의 프로그램 — 머신 값(configDir·executable)과 천장이 한 객체에 있다
const LegacyProgram = z.strictObject({
  // 없으면 평소 claude 로그인(~/.claude 또는 셸의 CLAUDE_CONFIG_DIR), 적으면 그 디렉터리의 전용 로그인. 빈 문자열은 거절 — 평소를 쓰려면 줄을 지운다
  configDir: z.string().min(1).optional(),
  // 없으면 러너 PATH 의 claude, 그것도 없으면 SDK 번들 CLI. 적으면 그 실행 파일(없거나 실행할 수 없으면 그 프로그램을 못 쓴다). 빈 문자열은 거절
  executable: z.string().min(1).optional(),
  // 없으면 default. auto·bypassPermissions 는 승인 카드 없이 돈다 — 이 머신의 사람이 적어야만 열린다(채널 UI·권한 모드 스펙 1장)
  maxPermissionMode: RunnerPermissionMode.default("default"),
  disallowedTools: ToolNames.default([]),
  allowedToolsCeiling: ToolNames.nullable().default(null),
  // 앱에서 에이전트의 「작업 디렉터리 밖 접근 허용」을 켤 수 있는가 — 없거나 false 면 막는다(그 에이전트의 런은 RUNNER_CEILING
  // outsideWorkdir). 권한 모드 상한처럼 이 머신의 사람이 적어야만 열린다. 열어도 권한 모드·도구 목록은 그대로다
  allowOutsideWorkdir: z.boolean().optional(),
});

function programsOf<T extends z.ZodType>(schema: T) {
  return z.strictObject(
    Object.fromEntries(RunnerProgram.options.map((p) => [p, schema.optional()])) as Record<
      RunnerProgram,
      z.ZodOptional<T>
    >,
  );
}

/** 루트 개수 상한 — 첫 실행 마법사(setup.ts)도 이 수까지만 묻는다 */
export const MAX_ROOTS = 16;

// 옛 모양 — strict: 설정 파일 본문에 token 같은 키를 두면 거절한다(토큰은 tokenFile·env 에만)
export const LegacyRunnerConfig = z.strictObject({
  serverUrl: z.url({ protocol: /^https?$/ }),
  tokenFile: z.string().min(1).optional(),
  maxConcurrentRuns: z.int().min(1).max(16).default(3),
  // 봇만 쓰는 러너는 루트가 없어도 된다(러너 봇 스펙 B1)
  roots: z.array(Root).min(0).max(MAX_ROOTS),
  // 봇 폴더 자리 — 없으면 DEFAULT_BOTS_DIR. 봇마다 그 아래 `<봇 id>` 폴더를 러너가 만든다
  botsDir: z.string().min(1).optional(),
  browse: z.boolean().default(true),
  // 서버(웹의 「업데이트」)가 이 러너를 npm 의 새 판으로 올리는 것을 받는가 — 기본 허용, false 면 거절한다(원격 업데이트 스펙 U1)
  remoteUpdate: z.boolean().default(true),
  // 앱(봇 상세)에서 적은 MCP 서버를 어디까지 받는가(러너 봇 2부 스펙 T2) — off: 모두 막음, http: 원격(http·sse)만(기본, 로컬·사설 주소는
  // 막는다 — T17), all: stdio 명령도. all 은 앱의 러너 주인·admin 을 이 머신에서 코드를 돌려도 되는 사람으로 믿는다는 뜻이다(T18) —
  // appMcpCommands 는 실행 파일만 좁히고 args·env 로 임의 코드가 돈다
  appMcp: AppMcpMode.default("http"),
  // all 일 때 stdio command 의 basename 허용 목록(예 ["npx", "uvx"]) — 없으면 명령을 가리지 않는다
  appMcpCommands: AppMcpCommandsSchema.optional(),
  // 적지 않은 프로그램은 꺼진 것이다
  programs: programsOf(LegacyProgram),
});
export type LegacyRunnerConfig = z.infer<typeof LegacyRunnerConfig>;
/**
 * 옛 이름 — 옛 모양(전체가 천장) 스키마. 서버 llms.txt 예시 대조 시험(apps/server/test/setup.llms.test.ts)이 이 이름으로 예시를 거른다.
 * 새 모양은 RunnerConfigFile
 */
export const RunnerConfig = LegacyRunnerConfig;
export type RunnerConfig = LegacyRunnerConfig;

// 새 모양의 천장 — 적은 칸만 제한한다(적지 않은 칸은 그 칸에 천장 없음). programs 가 있으면 거기 적은 프로그램만 켤 수 있고,
// roots: [] 는 루트 금지(봇 전용 러너), roots 키가 없으면 루트 천장 없음(스펙 「빌더 검토로 정한 것」 3)
const CeilingProgramFile = z.strictObject({
  maxPermissionMode: RunnerPermissionMode.optional(),
  disallowedTools: ToolNames.optional(),
  allowedToolsCeiling: ToolNames.nullable().optional(),
  allowOutsideWorkdir: z.boolean().optional(),
});
export const CeilingFile = z.strictObject({
  roots: z.array(Root).max(MAX_ROOTS).optional(),
  maxConcurrentRuns: z.int().min(1).max(16).optional(),
  browse: z.boolean().optional(),
  appMcp: AppMcpMode.optional(),
  appMcpCommands: AppMcpCommandsSchema.nullable().optional(),
  programs: programsOf(CeilingProgramFile).optional(),
});
export type CeilingFile = z.infer<typeof CeilingFile>;

const MachineProgram = z.strictObject({
  configDir: z.string().min(1).optional(),
  executable: z.string().min(1).optional(),
});

// 새 모양 — 머신 값 + 선택 ceiling. 옛 최상위 실행 키(maxConcurrentRuns·browse·appMcp…)는 strict 가 거절한다(ceiling 아래로)
export const RunnerConfigFile = z.strictObject({
  serverUrl: LegacyRunnerConfig.shape.serverUrl,
  tokenFile: z.string().min(1).optional(),
  botsDir: z.string().min(1).optional(),
  remoteUpdate: z.boolean().optional(),
  programs: programsOf(MachineProgram).optional(),
  ceiling: CeilingFile.optional(),
});
export type RunnerConfigFile = z.infer<typeof RunnerConfigFile>;

/** 머신 값 — 설정 파일 원문 그대로(경로를 풀지 않음). 마법사가 다시 쓸 때 이 모양을 쓴다 */
export type MachineFile = {
  serverUrl: string;
  tokenFile?: string;
  botsDir?: string;
  remoteUpdate?: boolean;
  programs: Partial<Record<RunnerProgram, { configDir?: string; executable?: string }>>;
};

/** path 는 realpath — 천장 검사·둘러보기가 이 값과 견준다. label 은 hello 로 서버에 가는 유일한 루트 정보 */
export type ResolvedRoot = { id: string; path: string; label: string };

/** 실행에 쓰는 프로그램 값 — 머신 값(configDir·executable)과 실효 상한 */
export type ProgramCeiling = {
  configDir?: string;
  executable?: string;
  maxPermissionMode: RunnerPermissionMode;
  disallowedTools: string[];
  allowedToolsCeiling: string[] | null;
  allowOutsideWorkdir?: boolean;
};

/**
 * 러너가 실제로 쓰는 값 — 머신 값 + 실효 실행 설정. loadRunnerConfig 가 돌려주는 것은 앱 설정을 받기 전의 값(천장 그대로, 천장이
 * 없으면 안전한 기본값과 루트 없음)이다. botsDir 는 홈을 푼 절대 경로 — 아직 없을 수 있다(첫 봇 런이 만든다)
 */
export type ResolvedRunnerConfig = {
  serverUrl: string;
  tokenFile?: string;
  botsDir: string;
  remoteUpdate: boolean;
  maxConcurrentRuns: number;
  roots: ResolvedRoot[];
  browse: boolean;
  appMcp: AppMcpMode;
  appMcpCommands?: string[];
  programs: Partial<Record<RunnerProgram, ProgramCeiling>>;
};

/** 머신 천장 — 적은 칸만 있다. 루트는 realpath 로 푼 것 */
export type RunnerCeiling = {
  roots?: ResolvedRoot[];
  maxConcurrentRuns?: number;
  browse?: boolean;
  appMcp?: AppMcpMode;
  appMcpCommands?: string[] | null;
  programs?: Partial<
    Record<
      RunnerProgram,
      {
        maxPermissionMode?: RunnerPermissionMode;
        disallowedTools?: string[];
        allowedToolsCeiling?: string[] | null;
        allowOutsideWorkdir?: boolean;
      }
    >
  >;
};

export type FsLike = {
  readFile(path: string): string;
  stat(path: string): { isDirectory(): boolean; mode: number } | undefined;
  realpath(path: string): string;
};

export const nodeFs: FsLike = {
  readFile: (p) => readFileSync(p, "utf8"),
  // native — 대소문자만 다른 경로(macOS 의 대소문자 무시 볼륨)를 디스크의 이름으로 바로잡는다. JS 판은 적은 글자 그대로 둔다
  realpath: (p) => realpathSync.native(p),
  stat: (p) => {
    try {
      return statSync(p);
    } catch {
      return undefined;
    }
  },
};

export class RunnerConfigError extends Error {}

function keyPath(path: readonly PropertyKey[]): string {
  return path
    .map((k, i) => (typeof k === "number" ? `[${k}]` : `${i === 0 ? "" : "."}${String(k)}`))
    .join("");
}

export const DEFAULT_CONFIG_PATH = "~/.dodok-runner/config.json";
export const DEFAULT_BOTS_DIR = "~/.dodok-runner/bots";

/** `~`·`~/…` 를 홈으로 풀고 상대 경로는 절대로 — --config 인자와 설정 파일 안 경로가 함께 쓴다 */
export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return resolve(home, p.slice(2));
  return isAbsolute(p) ? p : resolve(p);
}

/** --config 인자(없으면 기본 자리)를 절대 경로로 */
export function resolveConfigPath(arg: string | undefined, home: string): string {
  return expandHome(arg ?? DEFAULT_CONFIG_PATH, home);
}

/** 라벨이 없으면 디렉터리 이름(hello 의 루트 label 은 1~64자) */
function labelOf(label: string | undefined, path: string): string {
  return (label ?? basename(path) ?? "").slice(0, 64) || "root";
}

function schemaError(error: z.ZodError, prefix = ""): RunnerConfigError {
  const issues = error.issues.map((i) => `${prefix}${keyPath(i.path) || "(최상위)"}: ${i.message}`);
  return new RunnerConfigError(`설정 파일 오류 — ${issues.join("; ")}`.replace(/\s*\n\s*/g, " "));
}

/**
 * 옛 모양 → 천장(파일 원문 모양). 보안 칸은 적지 않은 기본값까지 천장이다 — allowOutsideWorkdir(막음)·appMcp(http)·maxPermissionMode
 * (default)·적지 않은 프로그램(금지)·roots(그 목록). 보안과 무관한 maxConcurrentRuns·browse 는 적었을 때만(스펙 「빌더 검토로 정한 것」 2)
 */
export function legacyCeilingFile(raw: LegacyRunnerConfig, written: object): CeilingFile {
  return {
    roots: raw.roots,
    ...("maxConcurrentRuns" in written ? { maxConcurrentRuns: raw.maxConcurrentRuns } : {}),
    ...("browse" in written ? { browse: raw.browse } : {}),
    appMcp: raw.appMcp,
    appMcpCommands: raw.appMcpCommands ?? null,
    programs: Object.fromEntries(
      Object.entries(raw.programs).flatMap(([program, c]) =>
        c
          ? [
              [
                program,
                {
                  maxPermissionMode: c.maxPermissionMode,
                  disallowedTools: c.disallowedTools,
                  allowedToolsCeiling: c.allowedToolsCeiling,
                  allowOutsideWorkdir: c.allowOutsideWorkdir ?? false,
                },
              ],
            ]
          : [],
      ),
    ),
  };
}

export type ParsedConfigFile = { machine: MachineFile; ceiling: CeilingFile | undefined; legacy: boolean };

/** 설정 파일 JSON → 머신 값·천장(원문 모양). 옛 모양이면 legacy — 로더와 마법사가 함께 쓴다 */
export function parseConfigFile(json: unknown): ParsedConfigFile {
  if (json !== null && typeof json === "object" && "agents" in json) {
    throw new RunnerConfigError(LEGACY_AGENTS_MESSAGE);
  }
  const written = json !== null && typeof json === "object" ? json : {};
  if ("ceiling" in written && "roots" in written) throw new RunnerConfigError(MIXED_SHAPES_MESSAGE);
  if ("roots" in written) {
    const parsed = LegacyRunnerConfig.safeParse(json);
    if (!parsed.success) throw schemaError(parsed.error);
    const raw = parsed.data;
    const programs = Object.fromEntries(
      Object.entries(raw.programs).flatMap(([program, c]) =>
        c
          ? [
              [
                program,
                {
                  ...(c.configDir === undefined ? {} : { configDir: c.configDir }),
                  ...(c.executable === undefined ? {} : { executable: c.executable }),
                },
              ],
            ]
          : [],
      ),
    );
    return {
      machine: {
        serverUrl: raw.serverUrl,
        ...(raw.tokenFile === undefined ? {} : { tokenFile: raw.tokenFile }),
        ...(raw.botsDir === undefined ? {} : { botsDir: raw.botsDir }),
        ...("remoteUpdate" in written ? { remoteUpdate: raw.remoteUpdate } : {}),
        programs,
      },
      ceiling: legacyCeilingFile(raw, written),
      legacy: true,
    };
  }
  const parsed = RunnerConfigFile.safeParse(json);
  if (!parsed.success) throw schemaError(parsed.error);
  const { ceiling, programs, ...rest } = parsed.data;
  return { machine: { ...rest, programs: programs ?? {} }, ceiling, legacy: false };
}

/** 천장 없는 러너의 첫 프로그램 — DEFAULT_RUNNER_SETTINGS 와 같은 값(claude 하나) */
const DEFAULT_PROGRAMS: NonNullable<RunnerCeiling["programs"]> = { claude: {} };

/**
 * 앱 설정을 받기 전의 실효값 — 천장을 그대로 쓰고, 천장이 적지 않은 칸은 안전한 기본값(스펙 「전달」: 캐시 → 천장 → 루트 없음).
 * 옛 모양 파일이면 지금까지와 같은 값이 된다
 */
export function configFromCeiling(
  machine: Pick<ResolvedRunnerConfig, "serverUrl" | "tokenFile" | "botsDir" | "remoteUpdate"> & {
    programs: MachineFile["programs"];
  },
  ceiling: RunnerCeiling | null,
): ResolvedRunnerConfig {
  const source: NonNullable<RunnerCeiling["programs"]> = ceiling?.programs ?? DEFAULT_PROGRAMS;
  const programs: ResolvedRunnerConfig["programs"] = {};
  for (const program of RunnerProgram.options) {
    const c = source[program];
    if (!c) continue;
    const m = machine.programs[program] ?? {};
    programs[program] = {
      ...(m.configDir === undefined ? {} : { configDir: m.configDir }),
      ...(m.executable === undefined ? {} : { executable: m.executable }),
      maxPermissionMode: c.maxPermissionMode ?? "default",
      disallowedTools: c.disallowedTools ?? [],
      allowedToolsCeiling: c.allowedToolsCeiling ?? null,
      ...(c.allowOutsideWorkdir === undefined ? {} : { allowOutsideWorkdir: c.allowOutsideWorkdir }),
    };
  }
  return {
    serverUrl: machine.serverUrl,
    ...(machine.tokenFile === undefined ? {} : { tokenFile: machine.tokenFile }),
    botsDir: machine.botsDir,
    remoteUpdate: machine.remoteUpdate,
    maxConcurrentRuns: ceiling?.maxConcurrentRuns ?? 3,
    roots: ceiling?.roots ?? [],
    browse: ceiling?.browse ?? true,
    appMcp: ceiling?.appMcp ?? "http",
    ...(ceiling?.appMcpCommands ? { appMcpCommands: ceiling.appMcpCommands } : {}),
    programs,
  };
}

export type LoadedRunnerConfig = {
  /** 머신 값 + 앱 설정을 받기 전의 실효값(configFromCeiling) */
  config: ResolvedRunnerConfig;
  /** 머신 천장 — 없으면 null(앱 설정이 그대로 실효값) */
  ceiling: RunnerCeiling | null;
  /** 옛 모양 파일 — 전체를 천장으로 읽었다 */
  legacy: boolean;
  /** 프로그램별 머신 값(configDir·executable, 홈을 푼 것) — 앱 설정이 켠 프로그램에 붙인다 */
  machinePrograms: MachineFile["programs"];
  token: string;
  warnings: string[];
};

export function loadRunnerConfig(
  path: string,
  env: NodeJS.ProcessEnv,
  fs: FsLike = nodeFs,
): LoadedRunnerConfig {
  const home = env.HOME || homedir();
  let text: string;
  try {
    text = fs.readFile(path);
  } catch {
    throw new RunnerConfigError("설정 파일을 읽을 수 없습니다 — --config 경로를 확인하세요");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new RunnerConfigError("설정 파일이 JSON 형식이 아닙니다");
  }
  const { machine, ceiling: ceilingFile, legacy } = parseConfigFile(json);
  // 옛 모양의 루트 오류는 지금까지처럼 roots[i] 로, 새 모양은 ceiling.roots[i] 로 가리킨다
  const rootsKey = legacy ? "roots" : "ceiling.roots";

  const seen = new Set<string>();
  const roots = ceilingFile?.roots?.map((r, i): ResolvedRoot => {
    if (seen.has(r.id))
      throw new RunnerConfigError(`설정 파일 오류 — ${rootsKey}[${i}].id: 같은 id 가 이미 있습니다`);
    seen.add(r.id);
    const path = expandHome(r.path, home);
    const label = labelOf(r.label, path);
    const st = fs.stat(path);
    if (!st?.isDirectory()) {
      throw new RunnerConfigError(
        `설정 파일 오류 — ${rootsKey}[${i}].path: 디렉터리가 없습니다(라벨 ${label})`,
      );
    }
    // 링크를 푼 자리로 쥔다 — 천장 검사가 realpath 끼리 견주어야 루트를 가리키는 링크가 「루트 밖」으로 오판되지 않는다
    return { id: r.id, path: fs.realpath(path), label };
  });
  const ceiling: RunnerCeiling | null =
    ceilingFile === undefined
      ? null
      : {
          ...(roots === undefined ? {} : { roots }),
          ...(ceilingFile.maxConcurrentRuns === undefined
            ? {}
            : { maxConcurrentRuns: ceilingFile.maxConcurrentRuns }),
          ...(ceilingFile.browse === undefined ? {} : { browse: ceilingFile.browse }),
          ...(ceilingFile.appMcp === undefined ? {} : { appMcp: ceilingFile.appMcp }),
          ...(ceilingFile.appMcpCommands === undefined ? {} : { appMcpCommands: ceilingFile.appMcpCommands }),
          ...(ceilingFile.programs === undefined
            ? {}
            : {
                programs: Object.fromEntries(
                  Object.entries(ceilingFile.programs).filter(([, c]) => c !== undefined),
                ) as RunnerCeiling["programs"],
              }),
        };
  const machinePrograms = Object.fromEntries(
    Object.entries(machine.programs).flatMap(([program, m]) =>
      m
        ? [
            [
              program,
              {
                ...(m.configDir === undefined ? {} : { configDir: expandHome(m.configDir, home) }),
                ...(m.executable === undefined ? {} : { executable: expandHome(m.executable, home) }),
              },
            ],
          ]
        : [],
    ),
  ) as MachineFile["programs"];

  const warnings: string[] = [];
  let token: string;
  const tokenFile = machine.tokenFile === undefined ? undefined : expandHome(machine.tokenFile, home);
  if (tokenFile !== undefined) {
    // tokenFile 을 적었는데 못 읽으면 env 로 넘어가지 않는다 — 어느 토큰으로 붙었는지 사람이 헷갈리지 않게
    try {
      token = fs.readFile(tokenFile).trim();
    } catch {
      throw new RunnerConfigError("tokenFile 을 읽을 수 없습니다");
    }
    const mode = (fs.stat(tokenFile)?.mode ?? 0) & 0o777;
    if ((mode & 0o077) !== 0) {
      warnings.push(`tokenFile 권한이 0600 이 아닙니다(지금 0${mode.toString(8)}) — chmod 600 을 권합니다`);
    }
  } else {
    token = (env.DODOK_RUNNER_TOKEN ?? "").trim();
  }
  if (!token)
    throw new RunnerConfigError("러너 토큰이 없습니다 — tokenFile 또는 env DODOK_RUNNER_TOKEN 에 두세요");

  const config = configFromCeiling(
    {
      serverUrl: machine.serverUrl,
      ...(tokenFile === undefined ? {} : { tokenFile }),
      botsDir: expandHome(machine.botsDir ?? DEFAULT_BOTS_DIR, home),
      remoteUpdate: machine.remoteUpdate ?? true,
      programs: machinePrograms,
    },
    ceiling,
  );
  return { config, ceiling, legacy, machinePrograms, token, warnings };
}
