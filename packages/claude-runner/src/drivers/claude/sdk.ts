// Claude Agent SDK 를 import 하는 유일한 파일. 나머지는 SdkPort 로만 SDK 를 쓰고, 테스트는 이 포트를 가짜로 바꾼다
// (모든 테스트가 CLI 를 띄우지 않는다 — test/helpers/fake-query.ts).
import {
  createSdkMcpServer,
  getSessionInfo,
  query,
  tool,
  type CanUseTool,
  type EffortLevel,
  type McpServerConfig,
  type ModelInfo,
  type PermissionMode,
  type Options,
  type SDKControlGetContextUsageResponse,
  type SDKMessage,
  type SDKUserMessage,
  type SlashCommand,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";

export type SdkMessage = SDKMessage;
export type SdkUserMessage = SDKUserMessage;
export type SdkOptions = Options;
export type SdkContextUsage = SDKControlGetContextUsageResponse;
export type SdkModelInfo = ModelInfo;
export type SdkSlashCommand = SlashCommand;
/** CLI 를 띄우는 자리(Options.spawnClaudeCodeProcess) — 러너가 채운다(cli-processes.ts) */
export type SdkSpawnOptions = SpawnOptions;
export type SdkSpawnedProcess = SpawnedProcess;
export type { CanUseTool };
// tool() 은 입력 스키마마다 다른 제네릭을 돌려준다 — createSdkMcpServer 가 받는 원소 타입을 그대로 쓴다
export type SdkMcpTool = NonNullable<Parameters<typeof createSdkMcpServer>[0]["tools"]>[number];
export type SdkMcpServer = ReturnType<typeof createSdkMcpServer>;
/** 도구 정의를 만드는 순수 함수(CLI·MCP 서버를 띄우지 않는다) — 가짜 SdkPort 도 이 정의의 handler 를 부른다 */
export const defineSdkTool = tool;

export type SdkQuery = AsyncIterable<SdkMessage> & {
  interrupt(): Promise<unknown>;
  close(): void;
  /** 런 끝 컨텍스트 세부 — 러너는 summary 만 쓴다(full 은 항목마다 토큰 세기 API 를 부른다 — 작성기 칩 스펙 C6) */
  getContextUsage(opts?: { detail?: "summary" | "full" }): Promise<SdkContextUsage>;
  /** 그 런의 CLI·cwd·플러그인에서 쓸 수 있는 명령 — 명령 런이 프롬프트를 내기 전에 스킬 별칭인지 본다(에이전트 명령 C4) */
  supportedCommands(): Promise<SdkSlashCommand[]>;
  // 붙든 프로세스(백그라운드 작업 스펙 D6·5.5) — 이어 넣는 런의 설정을 턴 전에 바꾸고, 화면의 「종료」로 작업을 끈다
  setModel(model?: string): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<unknown>;
  /** effort 는 flag 설정 effortLevel 로 바꾼다 — null 이면 모델 기본 */
  applyFlagSettings(settings: { effortLevel?: EffortLevel | null }): Promise<void>;
  setMcpServers(servers: Record<string, McpServerConfig>): Promise<unknown>;
  stopTask(taskId: string): Promise<void>;
};

export type SdkPort = {
  query: (args: { prompt: AsyncIterable<SdkUserMessage>; options: SdkOptions }) => SdkQuery;
  /** 그 세션의 전사가 이 작업 디렉터리에 있으면 참 — 러너가 resume 과 sessionId 를 가른다(계획 판정 P2) */
  sessionExists: (sessionId: string, cwd: string) => Promise<boolean>;
  createMcpServer: (tools: SdkMcpTool[]) => SdkMcpServer;
  /**
   * 그 CLI 가 받는 모델(supportedModels) — 프롬프트 없이 query 를 열어 초기화 답만 받고 닫는다. 프롬프트를 보내지 않으므로 모델
   * 호출이 없다(작성기 칩 스펙 5.1 — 런 0회 하네스가 확인한다). options.abortController 로 끊는다
   */
  listModels: (args: { options: SdkOptions }) => Promise<SdkModelInfo[]>;
  /**
   * 그 CLI·cwd·플러그인에서 쓸 수 있는 명령(supportedCommands — 에이전트 명령 C8). listModels 와 같이 프롬프트 없는 query 라 모델 호출이
   * 없다(스파이크 2절)
   */
  listCommands: (args: { options: SdkOptions }) => Promise<SdkSlashCommand[]>;
};

/** 프롬프트를 보내지 않는 query 를 열어 fn 의 답을 받고 닫는다 — 입력은 닫을 때까지 아무것도 내지 않는다 */
async function withIdleQuery<T>(
  options: SdkOptions,
  fn: (q: ReturnType<typeof query>) => Promise<T>,
): Promise<T> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const noPrompt: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({
      next: () => released.then(() => ({ done: true as const, value: undefined })),
    }),
  };
  const q = query({ prompt: noPrompt, options });
  try {
    return await fn(q);
  } finally {
    release();
    q.close();
  }
}

export const realSdk: SdkPort = {
  query: (args) => query(args),
  // SDK 세션 도우미는 러너 프로세스의 process.env.CLAUDE_CONFIG_DIR 을 읽는다(ADR 0007 5.2) — main 이 먼저 맞춰 둔다
  sessionExists: async (sessionId, cwd) => (await getSessionInfo(sessionId, { dir: cwd })) !== undefined,
  // alwaysLoad — 없으면 dodok 도구가 ToolSearch 뒤로 밀려 모델이 스키마 없이 첫 호출을 한다(ADR 0007 5.7)
  createMcpServer: (tools) => createSdkMcpServer({ name: "dodok", alwaysLoad: true, tools }),
  // 입력은 닫을 때까지 아무것도 내지 않는다 — 닫히면 끝나 SDK 가 stdin 을 닫는다
  listModels: ({ options }) => withIdleQuery(options, (q) => q.supportedModels()),
  listCommands: ({ options }) => withIdleQuery(options, (q) => q.supportedCommands()),
};
