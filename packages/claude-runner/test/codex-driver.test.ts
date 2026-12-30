import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDodokMcpHttp, type DodokMcpHttp } from "../src/dodok-mcp-http";
import { createCliProcessRegistry } from "../src/drivers/claude/cli-processes";
import type { SdkPort } from "../src/drivers/claude/sdk";
import { createCodexDriver } from "../src/drivers/codex";
import { configuredModel, defaultEntry, readModelList } from "../src/drivers/codex/models";
import { codexEnv } from "../src/drivers/codex/run";
import { parseCodexVersion } from "../src/drivers/codex/version";
import type { RunSpec } from "../src/driver";
import { createRunSink } from "../src/sink";
import { createFakeBridge } from "./helpers/fake-bridge";
import { runStart } from "./helpers/fixtures";

// 막지 못하면 실행하지 않는다 — 가짜 app-server 가 어긋난 답을 할 때. 진짜 Codex 로 잰 것은 codex-real.*

let dir: string;
let work: string;
let mcp: DodokMcpHttp;
let logs: string[];
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dodok-fake-codex-")));
  work = join(dir, "work");
  mkdirSync(work);
  mcp = createDodokMcpHttp();
  logs = [];
  copyFileSync(new URL("helpers/fake-codex.mjs", import.meta.url), join(dir, "codex.mjs"));
  writeFileSync(
    join(dir, "codex"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "codex.mjs")}" "$@"\n`,
  );
  chmodSync(join(dir, "codex"), 0o755);
});
afterEach(async () => {
  await mcp.close();
  rmSync(dir, { recursive: true, force: true });
});

type Plan = {
  /** 스레드를 열 때 이 자리에 허용 규칙을 만든다 */
  onThreadStart?: string;
  /** 떠 있는 app-server 가 말하는 판 — 없으면 version 과 같다 */
  running?: string;
  /** 샌드박스 안의 네트워크 점검 — 기본은 해 보고 막힘 */
  net?: string;
  version?: string;
  features?: string;
  answers?: Record<string, unknown>;
  /** 이 글이 인수에 있으면 샌드박스가 뜨지 않는다 */
  brokenBy?: string;
};
const plan = (p: Plan) => writeFileSync(join(dir, "plan.json"), JSON.stringify(p));
const calls = () =>
  JSON.parse(readFileSync(join(dir, "calls.json"), "utf8")) as {
    args: string[];
    cwd: string;
    env: Record<string, string>;
    calls: { method: string; params: Record<string, any> }[];
  };
const driverOf = (over: Partial<Parameters<typeof createCodexDriver>[0]> = {}) =>
  createCodexDriver({
    sdk: { createMcpServer: (tools) => createSdkMcpServer({ name: "dodok", tools }) } as Pick<
      SdkPort,
      "createMcpServer"
    >,
    spawnCli: createCliProcessRegistry({ stateDir: join(dir, "state") }).spawn,
    mcp,
    baseEnv: { PATH: process.env.PATH, HOME: dir, OPENAI_API_KEY: "sk-secret", DODOK_RUNNER_TOKEN: "t" },
    logger: { info: (m) => void logs.push(m) },
    detectTimeoutMs: 3000,
    ...over,
  });
type Ceiling = Parameters<ReturnType<typeof driverOf>["detect"]>[0];
const ceiling = (over: object = {}) =>
  ({
    executable: join(dir, "codex"),
    maxPermissionMode: "default",
    disallowedTools: [],
    allowedToolsCeiling: null,
    ...over,
  }) as Ceiling;

/** 알아보기는 멀쩡한 답으로, 실행은 p 로 */
async function run(p: Plan, spec: Partial<RunSpec> = {}, both: Plan = {}) {
  plan(both);
  const driver = driverOf();
  expect(await driver.detect(ceiling()), logs.join()).toMatchObject({ available: true, auth: "ok" });
  plan({ ...both, ...p });
  return runWith(driver, spec);
}
async function runWith(driver: ReturnType<typeof driverOf>, spec: Partial<RunSpec> = {}) {
  const got = { final: undefined as string | undefined, error: "", session: "" };
  const { providerSessionId: _, ...start } = runStart();
  await driver.startRun(
    {
      start,
      workdir: work,
      model: null,
      permissionMode: "default",
      allowedTools: null,
      disallowedTools: [],
      ...spec,
    },
    createRunSink({
      workdir: work,
      bridge: createFakeBridge(),
      emit: {
        event: () => {},
        final: (f) => (got.final = f.text),
        error: (_c, m) => (got.error = m),
        session: (id) => (got.session = id),
      },
    }),
    new AbortController().signal,
  );
  return got;
}
const started = () => calls().calls.some((c) => c.method === "turn/start");

it("사람의 git 설정을 열어서 샌드박스가 뜨지 않으면 열지 않고 실행한다", async () => {
  writeFileSync(join(dir, ".gitconfig"), "[user]\n\tname = Mia\n");
  expect(await run({ brokenBy: ".gitconfig" })).toMatchObject({ final: "답", error: "" });
  expect(calls().args.join(" ")).not.toContain(".gitconfig");
  expect(logs.join()).toContain("git 설정을 열지 않고 다시");
  // 그래도 뜨지 않으면 실행하지 않는다
  expect(await run({ brokenBy: "app-server" })).toMatchObject({ final: undefined });
  expect(started()).toBe(false);
});

describe("알아보기", () => {
  it.each([
    [{ version: "codex-cli 0.179.9" }, /0\.180\.0 이상/],
    [{ version: "codex-cli 0.181.0-alpha.1" }, /0\.180\.0 이상/],
    [{ features: "" }, /기능 목록/],
    [{ answers: { "command/exec": { exitCode: 1, stdout: "" } } }, /샌드박스를 쓸 수 없습니다/],
    [{ answers: { "command/exec": { stdout: "dodok-ok\nread\n" } } }, /샌드박스를 쓸 수 없습니다/],
    [{ answers: { "command/exec": { error: { message: "no such profile" } } } }, /샌드박스를 쓸 수 없습니다/],
    [{ answers: { initialize: "hang" } }, /제때 답하지/],
    [{ answers: { initialize: "exit" } }, /확인하지 못했습니다/],
  ] as [Plan, RegExp][])("%j 이면 쓸 수 없다", async (p, reason) => {
    plan(p);
    const d = await driverOf().detect(ceiling());
    expect(d.available).toBe(false);
    expect(d.reason).toMatch(reason);
    expect(d.reason).not.toContain(dir);
  });

  it("없는 실행 파일과 Windows", async () => {
    expect((await driverOf().detect(ceiling({ executable: join(dir, "none") }))).reason).toContain(
      "executable",
    );
    expect((await driverOf({ platform: "win32" }).detect(ceiling())).reason).toContain("Windows");
    const { executable: _, ...rest } = ceiling();
    expect((await driverOf({ baseEnv: { PATH: "/nowhere" } }).detect(rest)).reason).toContain("설치");
  });

  it("로그인 — 없으면 할 일을 말하고, 전용 폴더를 적었으면 그 폴더로 묻는다", async () => {
    plan({ answers: { "account/read": { account: null } } });
    const d = await driverOf().detect(ceiling({ configDir: join(dir, "own") }));
    expect(d).toMatchObject({ available: true, auth: "missing", login: "dedicated" });
    expect(d.reason).toContain("codex login");
    expect(calls().env.CODEX_HOME).toBe(join(dir, "own"));
    plan({});
    expect(await driverOf().detect(ceiling())).toMatchObject({ auth: "ok", login: "default" });
    expect(calls().env.CODEX_HOME).toBeUndefined();
  });

  it("띄우는 인수 — 아는 기능만 끄고, 러너의 비밀을 넘기지 않고, 작업 폴더에서 띄우지 않는다", async () => {
    plan({});
    await driverOf().detect(ceiling());
    const { args, env, cwd } = calls();
    expect(args.filter((_, i) => args[i - 1] === "--disable")).toEqual(["hooks"]);
    expect(Object.keys(env).filter((k) => /KEY|TOKEN/.test(k))).toEqual([]);
    expect(cwd).toBe("/");
  });

  it("이 컴퓨터의 서버로 가는 요청은 사용자의 프록시를 지나지 않는다", () => {
    const via = (more: Record<string, string>) => {
      const { NO_PROXY, no_proxy } = codexEnv({ HTTP_PROXY: "http://proxy", ...more });
      return [NO_PROXY, no_proxy];
    };
    expect(via({})).toEqual(["127.0.0.1,localhost", "127.0.0.1,localhost"]);
    expect(via({ no_proxy: "corp, 127.0.0.1" })).toEqual(Array(2).fill("corp,127.0.0.1,localhost"));
    // 두 이름의 값이 다르면 합친다. `*` 는 어느 쪽에 있어도 「모두」다
    expect(via({ NO_PROXY: "a, b", no_proxy: "b,c" })).toEqual(Array(2).fill("a,b,c,127.0.0.1,localhost"));
    expect(via({ NO_PROXY: "*" })).toEqual(["*", "*"]);
    expect(via({ NO_PROXY: "corp", no_proxy: "*" })).toEqual(["*", "*"]);
    // 넘기지 않는 이름이다
    expect(codexEnv({ ALL_PROXY: "http://proxy", all_proxy: "http://proxy" })).not.toHaveProperty(
      "ALL_PROXY",
    );
  });

  it("판과 모델 목록", () => {
    expect(parseCodexVersion("codex-cli 0.180.0\n")).toBe("0.180.0");
    expect(parseCodexVersion("codex-cli 0.180.0-beta")).toBeUndefined();
    const model = {
      model: "a",
      displayName: "A",
      // 강도가 아니라 다른 방식인 것(ultra, persistent)은 뺀다
      supportedReasoningEfforts: ["max", "ultra", "persistent"].map((reasoningEffort) => ({
        reasoningEffort,
      })),
    };
    const { models, basic } = readModelList({
      data: [{ ...model, isDefault: true }, { ...model, model: "b", hidden: true }, 3],
    });
    expect({ models, basic }).toEqual({
      models: [{ value: "a", displayName: "A", efforts: ["max"] }],
      basic: "a",
    });
    expect(readModelList(null)).toEqual({ models: [] });
    const row = { value: "default", displayName: "Default" };
    expect(defaultEntry(models, basic)).toEqual({ ...row, efforts: ["max"], resolvedLabel: "A" });
    // 사람이 적은 모델은 목록에 없어도 그 이름으로 보인다
    expect(defaultEntry(models, configuredModel({ config: { model: "z" } }))).toEqual({
      ...row,
      efforts: [],
      resolvedLabel: "z",
    });
    expect(configuredModel({ config: { model: null } })).toBeUndefined();
  });
});

describe("실행", () => {
  it("맞으면 실행하고, 권한을 넘기는 값이 우리 것이다", async () => {
    expect(await run({})).toEqual({ final: "답", error: "", session: "t1" });
    const { params } = calls().calls.find((c) => c.method === "thread/start")!;
    expect(params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user", cwd: work });
    expect(params.sandbox).toBeUndefined();
    const profile = params.config.permissions[params.permissions];
    expect(profile.network).toEqual({ enabled: false });
    expect(
      Object.values(profile.filesystem).flatMap((v) => (typeof v === "object" ? Object.values(v!) : [v])),
    ).not.toContain("write");
    expect(params.config.mcp_servers.dodok).toMatchObject({ omit_tools_from: ["deferred"] });
    const token = params.config.mcp_servers.dodok.http_headers.Authorization.slice(7);
    expect(JSON.stringify([calls().args, calls().env])).not.toContain(token);
  });

  it.each([
    [{ "command/exec": { stdout: "dodok-ok\nnetwork\n" } }, /막지 못해/],
    [{ "command/exec": { stdout: "", exitCode: 101, stderr: "bwrap: no" } }, /샌드박스를 쓸 수 없어/],
    [{ "command/exec": { error: { message: "unknown profile" } } }, /샌드박스를 쓸 수 없어/],
    [{ "thread/start": { approvalsReviewer: "auto_review" } }, /approvalsReviewer/],
    [{ "thread/start": { approvalPolicy: "never" } }, /approvalPolicy/],
    [{ "thread/start": { activePermissionProfile: { id: ":workspace" } } }, /permissions/],
    [{ "thread/start": { activePermissionProfile: null } }, /permissions/],
    [{ "thread/start": { instructionSources: ["/repo/AGENTS.md"] } }, /instructionSources/],
    [{ "thread/start": { instructionSources: undefined, cwd: "/" } }, /cwd/],
    [{ "thread/start": { error: { message: "permissions are not supported" } } }, /not supported/],
    [{ "config/read": "exit" }, /종료/],
  ] as [Record<string, unknown>, RegExp][])("%j 이면 턴을 시작하지 않는다", async (answers, reason) => {
    const r = await run({ answers });
    // 채널에는 할 일이, 러너의 로그에는 무엇이 어긋났는지가 남는다
    expect(`${r.error}\n${logs.join("\n")}`).toMatch(reason);
    expect(r.error).not.toBe("");
    expect(r.final).toBeUndefined();
    expect(started()).toBe(false);
  });

  it.each([
    ["", /샌드박스를 쓸 수 없어/],
    ["tried:127\n", /샌드박스를 쓸 수 없어/],
    ["network\n", /막지 못해/],
  ])("네트워크를 해 보고 막힌 것을 보지 못하면 실행하지 않는다 — %j", async (net, reason) => {
    const r = await run({ net });
    expect(r.error).toMatch(reason);
    expect(started()).toBe(false);
  });

  it("네트워크를 해 볼 프로그램이 이 컴퓨터에 없으면 쓸 수 없다", async () => {
    plan({});
    const d = await driverOf({ netTools: [["/nowhere/bash"], ["/bin/sh", "-c", "exit 1"]] }).detect(
      ceiling(),
    );
    expect(d).toMatchObject({ available: false });
    expect(d.reason).toContain("샌드박스");
  });

  describe("판이 바뀔 때", () => {
    const saved = () => {
      mkdirSync(join(dir, ".codex/rules"), { recursive: true });
      writeFileSync(join(dir, ".codex/rules/default.rules"), 'prefix_rule(pattern=["ls"], decision="allow")');
    };

    it.each(["plan", "default"] as const)(
      "재지 않은 판인데 저장된 허용이 있으면 실행하지 않는다 — %s",
      async (permissionMode) => {
        saved();
        const r = await run({}, { permissionMode }, { version: "codex-cli 0.181.0" });
        expect(r.error).toContain("0.181.0");
        expect(r.error).toContain("허용 규칙을 지우거나");
        expect(r.error).toContain("configDir");
        expect(started()).toBe(false);
      },
    );

    it("재지 않은 판이어도 저장된 허용이 없으면 실행하고, 잰 판이면 있어도 실행한다", async () => {
      expect(await run({}, {}, { version: "codex-cli 0.181.0" })).toMatchObject({ error: "", final: "답" });
      saved();
      expect(await run({})).toMatchObject({ error: "", final: "답" });
      // 샌드박스가 없는 모드는 가둘 것이 없다
      expect(
        await run({}, { permissionMode: "bypassPermissions" }, { version: "codex-cli 0.181.0" }),
      ).toMatchObject({ error: "" });
    });

    it("준비하는 동안 규칙이 생기면 실행하지 않는다", async () => {
      const r = await run(
        { onThreadStart: join(dir, ".codex/rules/default.rules") },
        { permissionMode: "plan" },
        { version: "codex-cli 0.181.0" },
      );
      expect(r.error).toContain("허용 규칙");
      expect(started()).toBe(false);
    });

    it("켠 뒤에 바뀌었으면 기능 목록부터 다시 읽는다", async () => {
      plan({});
      const driver = driverOf();
      await driver.detect(ceiling());
      plan({ version: "codex-cli 0.182.0", features: "shell_tool   stable   true\napps   stable   true" });
      expect(await runWith(driver)).toMatchObject({ error: "", final: "답" });
      const { args } = calls();
      expect(args.filter((_, i) => args[i - 1] === "--disable")).toEqual(["apps"]);
      // 낮은 판으로 바뀌었으면 실행하지 않는다
      plan({ version: "codex-cli 0.170.0" });
      expect((await runWith(driver)).error).toContain("러너 상세에서 상태를 확인하세요");
      expect(logs.join()).toContain("이상이 필요합니다");
    });

    it("읽은 판과 떠 있는 판이 다르면 실행하지 않는다", async () => {
      const r = await run({ running: "0.183.0" });
      expect(r.error).toContain("다시 실행하세요");
      expect(started()).toBe(false);
    });
  });

  it("실행마다 빈 임시 폴더를 주고 끝나면 지운다", async () => {
    expect((await run({})).final).toBe("답");
    const own = calls().env.TMPDIR!;
    expect(own).toMatch(/\/dodok-codex-run-\w+$/);
    expect(realpathSync.native(tmpdir())).not.toBe(own);
    expect(existsSync(own)).toBe(false);
    const failed = await run({ answers: { "thread/start": "exit" } });
    expect(failed.error).not.toBe("");
    expect(existsSync(calls().env.TMPDIR!)).toBe(false);
  });

  it("옮길 수 없는 금지 도구가 있으면 띄우지도 않는다", async () => {
    expect((await run({}, { disallowedTools: ["Bash(rm:*)"] })).error).toContain("금지 도구");
    expect(logs.join()).toContain("Bash(rm:*)");
    expect(
      (await run({}, { disallowedTools: ["Edit"], permissionMode: "bypassPermissions" })).error,
    ).toContain("금지 도구");
    expect(started()).toBe(false);
  });

  it("알아본 뒤에 로그아웃했으면 요청을 내보내지 않는다", async () => {
    const r = await run({ answers: { "account/read": { account: null } } });
    expect(r.error).toContain("codex login");
    expect(started()).toBe(false);
  });

  it("알아보지 않은 채로는 실행하지 않는다", async () => {
    const errors: string[] = [];
    const { providerSessionId: _, ...start } = runStart();
    await driverOf().startRun(
      { start, workdir: work, model: null, permissionMode: "plan", allowedTools: null, disallowedTools: [] },
      createRunSink({
        workdir: work,
        bridge: createFakeBridge(),
        emit: { event: () => {}, final: () => {}, error: (_c, m) => void errors.push(m), session: () => {} },
      }),
      new AbortController().signal,
    );
    expect(errors).toHaveLength(1);
  });
});
