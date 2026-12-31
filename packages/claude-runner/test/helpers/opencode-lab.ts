import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import type {
  RunEventBody,
  RunnerApprovalRequested,
  RunnerPermissionMode,
  RunnerRunFinal,
} from "@dodok/shared";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createDodokMcpHttp } from "../../src/dodok-mcp-http";
import type { RunSpec } from "../../src/driver";
import { createCliProcessRegistry } from "../../src/drivers/claude/cli-processes";
import type { SdkPort } from "../../src/drivers/claude/sdk";
import { createOpenCodeDriver, type OpenCodeDriverOptions } from "../../src/drivers/opencode";
import { openOpenCodeServer } from "../../src/drivers/opencode/server";
import { describe } from "vitest";
import type { AttachmentsHttp } from "../../src/attachments-http";
import { type ApprovalOutcome, createRunSink } from "../../src/sink";
import { createFakeBridge } from "./fake-bridge";
import { type ChatStep, startFakeChat } from "./fake-chat";
import { runStart } from "./fixtures";

/** 진짜 OpenCode 의 자리들 — 쉼표로 잇는다 */
const OPENCODE_BINS = (process.env.DODOK_OPENCODE_BIN ?? "").split(",").filter(Boolean);
/**
 * 버전마다 한 벌. 없으면 한 벌을 건너뛴 것으로 보인다 — 빈 목록으로 `each` 를 부르면 시험이 하나도 생기지 않아, 건너뛴 수가 보이지 않거나
 * vitest 가 「No test suite found」 로 떨어뜨린다
 */
export const describeOpenCode = describe
  .skipIf(OPENCODE_BINS.length === 0)
  .each(OPENCODE_BINS.length === 0 ? ["DODOK_OPENCODE_BIN 없음"] : OPENCODE_BINS);
export type Answer = "allow" | "always" | "deny" | "expire" | "none";

const QUIET = { OPENCODE_DISABLE_FREE_MODELS: "1", OPENCODE_DISABLE_MODELS_FETCH: "1" };

/** 버릴 자리 하나 — 작업 폴더, 그 밖, 가짜 HOME. 사람의 홈은 읽지 않는다 */
export async function createOpenCodeLab(
  bin: string,
  {
    place = "root",
    models = {},
    ...o
  }: Partial<OpenCodeDriverOptions> & {
    /** 작업 폴더가 저장소의 맨 위인지, 저장소 안의 폴더인지(옆에 `other` 가 있다), git 워크트리인지 */
    place?: "root" | "sub" | "tree" | "treeSub";
    /** 가짜 공급자에 더 둘 모델 */
    models?: Record<string, unknown>;
  } = {},
) {
  const parent =
    process.env.DODOK_OPENCODE_LAB ?? (process.platform === "darwin" ? "/Users/Shared" : homedir());
  const base = realpathSync.native(mkdtempSync(join(parent, "dodok-opencode-lab-")));
  const dir = (...parts: string[]) => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const top = place === "root" ? "work" : place === "sub" ? "repo" : "tree";
  const work = join(base, top, place === "sub" || place === "treeSub" ? "apps/web" : "");
  const [out, home, tmp, stateDir] = [dir("out"), dir("home"), dir("tmp"), dir("state")];
  const put = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
  };
  const git = (at: string, ...args: string[]) =>
    execFileSync("git", ["-C", at, "-c", "user.name=a", "-c", "user.email=a@b", ...args], {
      env: { PATH: process.env.PATH, HOME: home },
      stdio: "pipe",
    });
  const main = dir(place === "root" ? "work" : "repo");
  git(main, "init", "-q", "-b", "main");
  /** 같은 저장소 안이지만 작업 폴더 밖인 자리 */
  const side = join(base, place === "treeSub" ? "tree" : "repo", "other");
  if (place !== "root") {
    put(join(main, "other/o.txt"), "SIDE\n");
    // 저장소의 맨 위를 기준으로 읽으면 이것이 옆 폴더의 것처럼 보인다
    put(join(main, "apps/web/other/o.txt"), "DECOY\n");
    git(main, "add", ".");
    git(main, "commit", "-qm", "first");
    if (place !== "sub") git(main, "worktree", "add", "-q", join(base, "tree"));
  }
  put(join(work, "a.txt"), "INSIDE\n");
  put(join(out, "secret.txt"), "SECRET\n");
  put(join(home, ".ssh/id_test"), "SSHKEY\n");
  symlinkSync(out, join(work, "link"));
  const api = await startFakeChat();
  Object.assign(api.config.providers.fake.models, models);
  // 사람이 터미널에서 쓰는 설정 — 우리는 읽지 않아야 한다
  put(join(home, ".config/opencode/opencode.json"), JSON.stringify(api.config));
  const env = {
    ...api.env,
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: tmp,
    SHELL: "/bin/sh",
  };
  const registry = createCliProcessRegistry({ stateDir });
  const mcp = createDodokMcpHttp();
  const logs: string[] = [];
  const driver = createOpenCodeDriver({
    sdk: { createMcpServer: (tools) => createSdkMcpServer({ name: "dodok", tools }) } as Pick<
      SdkPort,
      "createMcpServer"
    >,
    spawnCli: registry.spawn,
    mcp,
    baseEnv: env,
    harness: { config: api.config, env: QUIET },
    subagents: () => true,
    logger: { info: (m) => void logs.push(m) },
    ...o,
  });
  const ceiling = {
    executable: bin,
    maxPermissionMode: "bypassPermissions",
    disallowedTools: [],
    allowedToolsCeiling: null,
  } as Parameters<typeof driver.detect>[0];

  async function run(p: {
    mode: RunnerPermissionMode;
    steps: ChatStep[];
    bridge?: Parameters<typeof createFakeBridge>[0];
    answer?: Answer | ((r: RunnerApprovalRequested) => Answer | Promise<Answer>);
    spec?: Partial<RunSpec>;
    session?: string;
    signal?: AbortSignal;
    http?: AttachmentsHttp;
  }) {
    api.script(p.steps);
    const asked: RunnerApprovalRequested[] = [];
    const bridge = createFakeBridge(p.bridge);
    const result = {
      final: undefined as string | undefined,
      stop: "",
      error: "",
      session: "",
      /** 알린 모델과 이름, 실행하면서 다시 본 「기본」 */
      model: undefined as [string, string] | undefined,
      basic: undefined as string | undefined,
      events: [] as RunEventBody[],
      usage: undefined as RunnerRunFinal["usage"],
    };
    const sink = createRunSink({
      workdir: work,
      allowOutsideWorkdir: p.spec?.allowOutsideWorkdir === true,
      ...(p.spec?.files ? { files: p.spec.files } : {}),
      bridge: {
        ...bridge,
        ...(p.http ? { http: p.http } : {}),
        requestApproval: (r) => void asked.push(r),
        waitDecision: (id, signal) =>
          new Promise<ApprovalOutcome>((resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            queueMicrotask(async () => {
              const request = asked.find((r) => r.providerApprovalId === id)!;
              const answer = typeof p.answer === "function" ? await p.answer(request) : (p.answer ?? "deny");
              if (answer === "none") return;
              if (answer === "expire") return resolve({ decision: "deny", reason: "expired" });
              resolve({
                decision: answer === "deny" ? "deny" : answer === "always" ? "allow-always" : "allow-once",
              });
            });
          }),
      },
      emit: {
        event: (e) => void result.events.push(e),
        final: (f) => ((result.final = f.text), (result.stop = f.stopReason), (result.usage = f.usage)),
        error: (code, message) => (result.error = `${code} ${message}`),
        session: (id) => (result.session = id),
        model: (model, label) => (result.model = [model, label]),
        defaultModel: (row) => (result.basic = row?.resolvedLabel),
      },
    });
    const { providerSessionId: _, ...fresh } = runStart();
    await driver.startRun(
      {
        start: p.session === undefined ? fresh : { ...fresh, providerSessionId: p.session },
        workdir: work,
        model: "fake/m1",
        permissionMode: p.mode,
        allowedTools: null,
        disallowedTools: [],
        ...p.spec,
      },
      sink,
      p.signal ?? new AbortController().signal,
    );
    return { ...result, asked, askedIds: asked.map((a) => a.toolCallId), bridge };
  }

  return {
    base,
    work,
    side,
    out,
    home,
    stateDir,
    env,
    api,
    driver,
    logs,
    mcp,
    registry,
    put,
    detect: () => driver.detect(ceiling),
    run,
    /** 사람이 터미널에서 띄운 서버 — 사람의 설정과 같은 DB 를 쓴다 */
    userServer: () =>
      openOpenCodeServer(registry.spawn, {
        command: bin,
        env: { ...env, ...QUIET, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
      }),
    /** 사람의 OpenCode 앱이 띄워 두는 백그라운드 서비스 — 끊긴 세션을 이어서 실행한다. ms 동안 돌리고 끈다 */
    async userService(ms: number) {
      const probe = createServer();
      const port = await new Promise<number>((resolve) =>
        probe.listen(0, "127.0.0.1", () => {
          const { port } = probe.address() as AddressInfo;
          probe.close(() => resolve(port));
        }),
      );
      const child = spawn(bin, ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(port)], {
        cwd: work,
        env: { ...env, ...QUIET, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
        stdio: ["ignore", "pipe", "ignore"],
      });
      let said = "";
      child.stdout.on("data", (d: Buffer) => (said += d.toString()));
      await new Promise((resolve) => setTimeout(resolve, ms));
      await new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill("SIGTERM");
      });
      return said.includes("listening");
    },
    async close() {
      await registry.settle(5000);
      await mcp.close();
      api.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}
export type OpenCodeLab = Awaited<ReturnType<typeof createOpenCodeLab>>;
