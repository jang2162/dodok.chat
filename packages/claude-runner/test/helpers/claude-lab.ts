import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BackgroundTask, RunEventBody, RunnerRunFinal } from "@dodok/shared";
import { vi } from "vitest";
import type { BackgroundHooks } from "../../src/driver";
import { createClaudeDriver } from "../../src/drivers/claude";
import type { ClaudeRunSpec } from "../../src/drivers/claude/run";
import { realSdk } from "../../src/drivers/claude/sdk";
import { createRunSink } from "../../src/sink";
import { createFakeBridge } from "./fake-bridge";
import { runSpec } from "./fixtures";

// 진짜 Claude Code 와 가짜 모델 API. SDK 에 든 실행 파일로 늘 돌고, `DODOK_CLAUDE_BIN` 을 주면 그것으로도 돈다(쉼표로 잇는다). 사람의
// 홈과 로그인은 쓰지 않는다

/** SDK 의 플랫폼 패키지에 든 실행 파일 */
function bundled(): string | undefined {
  try {
    const sdk = realpathSync(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
    const scope = dirname(dirname(sdk));
    const name = readdirSync(scope).find((n) =>
      n.startsWith(`claude-agent-sdk-${process.platform}-${process.arch}`),
    );
    const path = name && join(scope, name, "claude");
    return path &&
      spawnSync(path, ["--version"], { env: { PATH: process.env.PATH }, timeout: 20_000 }).status === 0
      ? path
      : undefined;
  } catch {
    return undefined;
  }
}
export const claudeBins = (): string[] =>
  [bundled(), ...(process.env.DODOK_CLAUDE_BIN ?? "").split(",")].filter((b) => !!b) as string[];

type Block = Record<string, unknown>;
/** `slow` 는 답을 시작한 뒤 끝내기까지의 시간(ms) — 그 사이에 작업이 끝나게 한다 */
export type Step = ({ text: string } | { tool: string; input: object }) & { slow?: number };
export type ModelRequest = { tools?: { name: string }[]; messages: unknown[]; system?: unknown };
/** 요청의 글 전부를 보고 다음 할 일을 정한다 */
export type Model = (said: string, request: ModelRequest) => Step;

export type LabRun = {
  requests: ModelRequest[];
  /** 모델이 본 글 — 요청마다 하나 */
  said: string[];
  events: RunEventBody[];
  asked: string[];
  final?: Omit<RunnerRunFinal, "runId">;
  error?: string;
};

export type ClaudeLab = Awaited<ReturnType<typeof claudeLab>>;

export async function claudeLab() {
  let model: Model = () => ({ text: "끝" });
  let sink: ModelRequest[] = [];
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (!req.url?.includes("/messages") || req.url.includes("count_tokens"))
      return void res.setHeader("content-type", "application/json").end('{"input_tokens":1}');
    const request = JSON.parse(body) as ModelRequest & { stream?: boolean };
    // 모델 이름의 확인과 자동 검사는 흘려 받지 않는다
    if (!request.stream)
      return void res.setHeader("content-type", "application/json").end(
        JSON.stringify({
          id: randomUUID(),
          type: "message",
          role: "assistant",
          model: "m",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    sink.push(request);
    const step = model(JSON.stringify(request.messages), request);
    const send = (type: string, data: Block) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.setHeader("content-type", "text/event-stream");
    const usage = { input_tokens: 1000, output_tokens: 10 };
    const message = {
      id: randomUUID(),
      type: "message",
      role: "assistant",
      model: "m",
      content: [],
      stop_reason: null,
      usage,
    };
    send("message_start", { message });
    const [block, delta] =
      "tool" in step
        ? [
            { type: "tool_use", id: `toolu_${randomUUID()}`, name: step.tool, input: {} },
            { type: "input_json_delta", partial_json: JSON.stringify(step.input) },
          ]
        : [
            { type: "text", text: "" },
            { type: "text_delta", text: step.text },
          ];
    send("content_block_start", { index: 0, content_block: block });
    if (step.slow) await new Promise((resolve) => setTimeout(resolve, step.slow));
    send("content_block_delta", { index: 0, delta });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "tool" in step ? "tool_use" : "end_turn" }, usage });
    send("message_stop", {});
    res.end();
  });
  // 임시 폴더는 Claude Code 가 따로 다룬다
  const parent = process.platform === "darwin" ? "/Users/Shared" : homedir();
  const base = realpathSync(mkdtempSync(join(parent, "dodok-claude-lab-")));
  const workdir = join(base, "work");
  for (const dir of ["home", "work", "cfg", "tmp"]) mkdirSync(join(base, dir), { recursive: true });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  // SDK 의 세션 도우미가 이 변수를 읽는다
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(base, "cfg"));

  /** 그 실행 파일로 도는 러너의 드라이버 — 백그라운드 작업의 추가 응답은 늘 받아 준다 */
  async function open(bin: string) {
    const executable = join(base, `claude-${randomUUID().slice(0, 8)}`);
    // 러너는 ANTHROPIC_* 를 넘기지 않는다
    writeFileSync(
      executable,
      `#!/bin/sh\nexec /usr/bin/env ANTHROPIC_BASE_URL=http://127.0.0.1:${(api.address() as AddressInfo).port} ANTHROPIC_API_KEY=x CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 "${bin}" "$@"\n`,
    );
    chmodSync(executable, 0o755);
    const followups: LabRun[] = [];
    const holding = new Map<string, boolean>();
    const tasks: BackgroundTask[][] = [];
    const late: RunEventBody[] = [];
    let decide: "allow" | "deny" = "allow";
    const collect = (requests: ModelRequest[] = []) => {
      const run: LabRun = { requests, said: [], events: [], asked: [] };
      return {
        run,
        sink: createRunSink({
          workdir,
          bridge: {
            ...createFakeBridge(),
            requestApproval: (r) => void run.asked.push(`${r.toolName} ${r.args}`),
            waitDecision: async () => ({ decision: decide === "allow" ? "allow-once" : "deny" }),
          },
          emit: {
            event: (e) => void run.events.push(e),
            final: (f) => void (run.final = f),
            error: (code, m) => void (run.error = `${code} ${m}`),
            session() {},
          },
        }),
      };
    };
    const start = runSpec().start;
    const hooks: BackgroundHooks = {
      requestFollowup: async () => ({ ok: true, runId: randomUUID(), deliver: start.deliver }) as never,
      openFollowup() {
        const { run, sink: s } = collect();
        followups.push(run);
        return { sink: s, signal: new AbortController().signal, close() {} };
      },
      tasksChanged: (_key, list) => void tasks.push(list),
      held: (key, on) => void holding.set(key, on),
      canHold: () => true,
      subagentEventsEnabled: () => true,
      subagentEvents: (_key, out) => void late.push(...out.events),
    };
    const driver = createClaudeDriver({
      sdk: realSdk,
      claudeCodeVersion: "0",
      hooks,
      baseEnv: {
        PATH: process.env.PATH,
        HOME: join(base, "home"),
        TMPDIR: join(base, "tmp"),
        SHELL: "/bin/sh",
      },
    });
    const found = await driver.detect({
      executable,
      maxPermissionMode: "bypassPermissions",
      disallowedTools: [],
      allowedToolsCeiling: null,
    } as never);
    async function run(
      o: Partial<Omit<ClaudeRunSpec, "start">> & {
        model?: string | null;
        does?: Model | Step[];
        text?: string;
        command?: { name: string; args: string };
        session?: string;
        signal?: AbortSignal;
        decision?: "allow" | "deny";
        agent?: Partial<ClaudeRunSpec["start"]["agent"]>;
      },
    ): Promise<LabRun> {
      const { does = [], text = "x", command, session, signal, decision = "allow", agent, ...fields } = o;
      const steps = Array.isArray(does) ? [...does] : [];
      model = Array.isArray(does)
        ? (_said, request) => (request.tools?.length ? steps.shift() : undefined) ?? { text: "끝" }
        : does;
      decide = decision;
      const { run: out, sink: s } = collect((sink = []));
      const { configDir: _, ...spec } = runSpec({
        workdir,
        model: "claude-sonnet-5",
        permissionMode: "default",
        allowedTools: null,
        disallowedTools: [],
        ...fields,
      });
      const { deliver } = spec.start;
      await driver.startRun(
        {
          ...spec,
          start: {
            ...spec.start,
            providerSessionId: session ?? randomUUID(),
            agent: { ...spec.start.agent, ...agent },
            deliver: {
              ...deliver,
              ...(command ? { command } : {}),
              message: { ...deliver.message, text },
            },
          },
        },
        s,
        signal ?? new AbortController().signal,
      );
      out.said = out.requests.map((r) => JSON.stringify(r.messages));
      return out;
    }
    const sessionKey = start.deliver.sessionKey;
    return {
      found,
      run,
      followups,
      tasks,
      late,
      held: () => holding.get(sessionKey) === true,
      release: () => driver.background?.release(sessionKey),
    };
  }

  return {
    base,
    workdir,
    open,
    close() {
      api.closeAllConnections();
      api.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}
