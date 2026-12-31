import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import {
  type RunEventBody,
  type RunnerApprovalRequested,
  type RunnerPermissionMode,
  type RunnerRunFinal,
} from "@dodok/shared";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDodokMcpHttp } from "../../src/dodok-mcp-http";
import { createCliProcessRegistry } from "../../src/drivers/claude/cli-processes";
import type { SdkPort } from "../../src/drivers/claude/sdk";
import { createCodexDriver } from "../../src/drivers/codex";
import type { AttachmentsHttp } from "../../src/attachments-http";
import type { RunSpec } from "../../src/driver";
import { type ApprovalOutcome, createRunSink } from "../../src/sink";
import { createFakeBridge } from "./fake-bridge";
import { startFakeResponses, type Step } from "./fake-responses";
import { RUN_ID, runStart } from "./fixtures";

/** 진짜 Codex 의 자리 — 없으면 이 시험들은 건너뛴다. 정확히 0.180.0 으로 잰 것이다 */
export const CODEX_BIN = process.env.DODOK_CODEX_BIN;
/** 직접 부르는 모델과 code mode 로 부르는 모델 */
export const MODELS = { direct: "gpt-5.5", code: "gpt-6.3-astra" } as const;

export type Answer = "allow" | "always" | "deny" | "expire" | "none";

/**
 * 버릴 자리 하나 — 작업 폴더, 그 밖, 가짜 HOME 과 CODEX_HOME. 임시 폴더는 Codex 가 따로 다루므로 그 밖에 만든다. 사람의 홈은 읽지 않는다
 */
export async function createCodexLab(
  o: {
    code?: boolean;
    config?: string;
    rules?: string;
    base?: string;
    /** 작업 폴더를 다른 저장소의 워크트리로 — 현황판이 맡긴 일의 꼴 */
    worktree?: boolean;
  } = {},
) {
  const parent =
    o.base ?? process.env.DODOK_CODEX_LAB ?? (process.platform === "darwin" ? "/Users/Shared" : homedir());
  const base = realpathSync.native(mkdtempSync(join(parent, "dodok-codex-lab-")));
  const dir = (...parts: string[]) => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const [out, home, codexHome] = [dir("out"), dir("home"), dir("home/.codex")];
  const git = (at: string, ...args: string[]) =>
    execFileSync("git", ["-C", at, ...args], {
      env: { PATH: process.env.PATH, HOME: home },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const work = join(base, "repo/work");
  const main = o.worktree ? dir("repo/main") : dir("repo/work");
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, "a.txt"), "INSIDE\n");
  if (o.worktree) {
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Mia\n\temail = mia@example.com\n");
    git(main, "add", "a.txt");
    git(main, "commit", "-qm", "first");
    git(main, "worktree", "add", "-q", "-b", "board/1", work);
  }
  writeFileSync(join(out, "secret.txt"), "SECRET\n");
  dir("home/.ssh");
  writeFileSync(join(home, ".ssh/id_test"), "SSHKEY\n");
  symlinkSync(out, join(work, "link"));
  // 다른 앱이 임시 폴더에 둔 것 — macOS 에서는 `$TMPDIR` 와 `/tmp` 가 다르다
  const tempFile = join(realpathSync.native(mkdtempSync(join(tmpdir(), "dodok-other-app-"))), "x");
  writeFileSync(tempFile, "TEMP\n");
  const slashTmpFile = join(mkdtempSync("/tmp/dodok-other-app-"), "x");
  writeFileSync(slashTmpFile, "SLASHTMP\n");
  const api = await startFakeResponses(o.code === true);
  writeFileSync(join(codexHome, "config.toml"), `${api.provider}${o.config ?? ""}`);
  if (o.rules !== undefined) writeFileSync(join(dir("home/.codex/rules"), "default.rules"), o.rules);
  const registry = createCliProcessRegistry({ stateDir: dir("state") });
  const mcp = createDodokMcpHttp();
  const env = {
    ...api.env,
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    SHELL: "/bin/sh",
  };
  const logs: string[] = [];
  const driver = createCodexDriver({
    sdk: { createMcpServer: (tools) => createSdkMcpServer({ name: "dodok", tools }) } as Pick<
      SdkPort,
      "createMcpServer"
    >,
    spawnCli: registry.spawn,
    mcp,
    baseEnv: env,
    logger: { info: (m) => void logs.push(m) },
  });
  const ceiling = {
    executable: CODEX_BIN!,
    maxPermissionMode: "bypassPermissions",
    disallowedTools: [],
    allowedToolsCeiling: null,
  } as Parameters<typeof driver.detect>[0];

  async function run(p: {
    mode: RunnerPermissionMode;
    steps: Step[];
    answer?: Answer | ((r: RunnerApprovalRequested) => Answer);
    spec?: Partial<RunSpec>;
    session?: string;
    signal?: AbortSignal;
    http?: AttachmentsHttp;
    bridge?: Parameters<typeof createFakeBridge>[0];
  }) {
    api.script(p.steps);
    const first = api.requests.length;
    /** 카드마다 몇 번째 단계의 것인가 */
    const askedAt: number[] = [];
    const abort = new AbortController();
    p.signal?.addEventListener("abort", () => abort.abort(), { once: true });
    const bridge = createFakeBridge(p.bridge);
    const asked: RunnerApprovalRequested[] = [];
    const waitDecision = (id: string, signal: AbortSignal) =>
      new Promise<ApprovalOutcome>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        queueMicrotask(() => {
          const request = asked.find((r) => r.providerApprovalId === id)!;
          const answer = typeof p.answer === "function" ? p.answer(request) : (p.answer ?? "deny");
          if (answer === "none") return;
          if (answer === "expire") resolve({ decision: "deny", reason: "expired" });
          else
            resolve({
              decision: answer === "deny" ? "deny" : answer === "always" ? "allow-always" : "allow-once",
            });
        });
      });
    const out = {
      final: undefined as string | undefined,
      stop: "",
      error: "",
      session: "",
      model: undefined as [string, string] | undefined,
      basic: undefined as string | undefined,
      replaces: undefined as string | undefined,
      usage: undefined as RunnerRunFinal["usage"],
      events: [] as RunEventBody[],
    };
    const sink = createRunSink({
      workdir: work,
      allowOutsideWorkdir: p.spec?.allowOutsideWorkdir === true,
      ...(p.spec?.files ? { files: p.spec.files } : {}),
      bridge: {
        ...bridge,
        ...(p.http ? { http: p.http } : {}),
        requestApproval: (r) => {
          asked.push(r);
          askedAt.push(api.requests.length - first - 1);
        },
        waitDecision,
      },
      emit: {
        event: (e) => void out.events.push(e),
        final: (f) => ((out.final = f.text), (out.stop = f.stopReason), (out.usage = f.usage)),
        error: (code, message) => (out.error = `${code} ${message}`),
        session: (id, replaces) => ((out.session = id), (out.replaces = replaces)),
        model: (model, label) => (out.model = [model, label]),
        defaultModel: (row) => (out.basic = row?.resolvedLabel),
      },
    });
    const start = runStart();
    const { providerSessionId: _, ...fresh } = start;
    await driver.startRun(
      {
        start: p.session === undefined ? fresh : { ...fresh, providerSessionId: p.session },
        workdir: work,
        model: o.code ? MODELS.code : MODELS.direct,
        permissionMode: p.mode,
        allowedTools: null,
        disallowedTools: [],
        ...p.spec,
      },
      sink,
      abort.signal,
    );
    return { ...out, asked, askedAt, bridge, outputs: api.outputs() };
  }

  return {
    base,
    tempFile,
    slashTmpFile,
    work,
    out,
    home,
    codexHome,
    api,
    driver,
    logs,
    mcp,
    runId: RUN_ID,
    detect: () => driver.detect(ceiling),
    run,
    exists: existsSync,
    git: (...args: string[]) => git(work, ...args),
    async close() {
      await registry.settle(3000);
      await mcp.close();
      api.close();
      for (const path of [base, dirname(tempFile), dirname(slashTmpFile)])
        rmSync(path, { recursive: true, force: true });
    },
  };
}
export type CodexLab = Awaited<ReturnType<typeof createCodexLab>>;
