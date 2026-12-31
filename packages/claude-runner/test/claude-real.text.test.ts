import { compareVersions, surfaceToolsFor } from "@dodok/shared";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createClaudeDriver } from "../src/drivers/claude";
import { realSdk } from "../src/drivers/claude/sdk";
import { createRunSink } from "../src/sink";
import { createFakeBridge } from "./helpers/fake-bridge";
import { runSpec } from "./helpers/fixtures";

// 진짜 Claude Code 와 가짜 모델 API — 러너가 준 글이 모델에 그대로 가는지 본다. SDK 에 든 실행 파일로 늘 돌고, `DODOK_CLAUDE_BIN` 을 주면
// 그것으로도 돈다(쉼표로 잇는다). 사람의 홈과 로그인은 쓰지 않는다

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
const bins = [bundled(), ...(process.env.DODOK_CLAUDE_BIN ?? "").split(",")].filter((b) => !!b) as string[];

type Block = Record<string, unknown>;
type Step = { text: string } | { tool: string; input: object };
let base: string;
let steps: Step[] = [];
let requests: { tools?: { name: string; description?: string }[]; messages: unknown[] }[] = [];
const api = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (!req.url?.includes("/messages") || req.url.includes("count_tokens"))
    return void res.setHeader("content-type", "application/json").end('{"input_tokens":1}');
  const request = JSON.parse(body) as (typeof requests)[number];
  requests.push(request);
  const step = (request.tools?.length ? steps.shift() : undefined) ?? { text: "끝" };
  const send = (type: string, data: Block) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.setHeader("content-type", "text/event-stream");
  const usage = { input_tokens: 1, output_tokens: 1 };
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
  send("content_block_delta", { index: 0, delta });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: "tool" in step ? "tool_use" : "end_turn" }, usage });
  send("message_stop", {});
  res.end();
});

beforeAll(async () => {
  // 임시 폴더는 Claude Code 가 따로 다룬다
  const parent = process.platform === "darwin" ? "/Users/Shared" : homedir();
  base = realpathSync(mkdtempSync(join(parent, "dodok-claude-lab-")));
  for (const dir of ["home", "work/.claude/commands", "cfg", "tmp"])
    mkdirSync(join(base, dir), { recursive: true });
  writeFileSync(
    join(base, "work/.claude/commands/echo.md"),
    "---\ndescription: ECHO-LISTED\n---\nECHO $ARGUMENTS\n",
  );
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
});
afterAll(() => {
  api.closeAllConnections();
  api.close();
  rmSync(base, { recursive: true, force: true });
});

it("시험할 실행 파일이 있다", () => expect(bins).not.toEqual([]));

it.each(bins)("준 글이 그대로 간다 %#", { timeout: 60_000 }, async (bin) => {
  const home = join(base, "home");
  const [far, spaced, near] = [join(base, "far.txt"), join(base, "far away.txt"), join(home, "near.txt")];
  writeFileSync(far, "BODY-FAR\n");
  writeFileSync(spaced, "BODY-SPACED\n");
  writeFileSync(near, "BODY-NEAR\n");
  const refs = `@${far} @"${spaced}" @~/near.txt @../far.txt\n@${far}\u3002@${far}`;
  const executable = join(base, "claude");
  // 러너는 ANTHROPIC_* 를 넘기지 않는다
  writeFileSync(
    executable,
    `#!/bin/sh\nexec /usr/bin/env ANTHROPIC_BASE_URL=http://127.0.0.1:${(api.address() as AddressInfo).port} ANTHROPIC_API_KEY=x CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 "${bin}" "$@"\n`,
  );
  chmodSync(executable, 0o755);
  // SDK 의 세션 도우미가 이 변수를 읽는다
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(base, "cfg"));
  const driver = createClaudeDriver({
    sdk: realSdk,
    claudeCodeVersion: "0",
    baseEnv: { PATH: process.env.PATH, HOME: home, TMPDIR: join(base, "tmp"), SHELL: "/bin/sh" },
  });
  const ceiling = {
    executable,
    maxPermissionMode: "default",
    disallowedTools: [],
    allowedToolsCeiling: null,
  };
  expect(await driver.detect(ceiling as never)).toMatchObject({ available: true });
  const workdir = join(base, "work");
  const sessionId = randomUUID();
  const asked: string[] = [];
  /** 모델이 본 글 — JSON 의 이스케이프를 지운다 */
  const run = async (o: {
    text?: string;
    command?: { name: string; args: string };
    steps?: Step[];
    session?: string;
  }) => {
    steps = o.steps ?? [];
    requests = [];
    const { configDir: _, ...spec } = runSpec({
      workdir,
      model: "claude-sonnet-5",
      permissionMode: "default",
      allowedTools: null,
    });
    const { deliver } = spec.start;
    let error = "";
    asked.length = 0;
    const sink = createRunSink({
      workdir,
      bridge: {
        ...createFakeBridge({ a2ui: true, a2uiForms: true }),
        requestApproval: (r) => void asked.push(`${r.toolName} ${r.args}`),
        waitDecision: async () => ({ decision: "deny" }),
      },
      emit: { event() {}, final() {}, session() {}, error: (code, m) => (error = `${code} ${m}`) },
    });
    await driver.startRun(
      {
        ...spec,
        start: {
          ...spec.start,
          providerSessionId: o.session ?? randomUUID(),
          deliver: {
            ...deliver,
            ...(o.command ? { command: o.command } : {}),
            message: { ...deliver.message, text: o.text ?? "" },
          },
        },
      },
      sink,
      new AbortController().signal,
    );
    expect(error).toBe("");
    return requests
      .filter((r) => r.tools?.length)
      .map((r) => JSON.stringify(r.messages).replaceAll('\\"', '"'))
      .join("\n");
  };
  for (const [name, said] of [
    ["처음", await run({ text: refs, session: sessionId })],
    ["이어 간 세션", await run({ text: refs, session: sessionId })],
    ["명령의 인자", await run({ command: { name: "project:echo", args: refs } })],
    [
      "스킬의 인자",
      await run({ text: "x", steps: [{ tool: "Skill", input: { skill: "project:echo", args: refs } }] }),
    ],
  ] as const) {
    expect(said, name).toContain(`@${far}`);
    expect(said, name).not.toContain("BODY-");
    // 모델이 쓸 수 있는 스킬은 그대로 보인다
    expect(said, name).toContain("ECHO-LISTED");
    if (name.includes("인자")) expect(said, name).toContain("ECHO ");
  }

  // 폼까지 실린 카드 도구의 설명(3천 자 남짓)이 잘리지 않는다. 상한을 바꾸는 변수는 2.1.280 부터 안다(run.ts cliEnv)
  const card = surfaceToolsFor({ forms: true })[0]!;
  const given = requests.flatMap((r) => r.tools ?? []).find((t) => t.name === `mcp__dodok__${card.name}`);
  expect(given?.description).toBe(card.description);

  // 스킬 파일에 적힌 글 — CLI 가 이 변수를 아는 판부터다(run.ts cliEnv)
  if (compareVersions((await driver.detect(ceiling as never)).version ?? "0", "2.1.299") >= 0) {
    writeFileSync(join(workdir, ".claude/commands/note.md"), `---\ndescription: NOTE\n---\nNOTE @${far}\n`);
    const said = await run({ text: "x", steps: [{ tool: "Skill", input: { skill: "project:note" } }] });
    expect(said).toContain(`NOTE @${far}`);
    expect(said).not.toContain("BODY-");
  }
  // 모델이 이음표까지 옮겨 적어도 명령은 그대로이고, 묻던 것은 그대로 묻는다
  await run({
    text: "x",
    steps: [
      { tool: "Bash", input: { command: "npm i \u2060@types/node", description: "d" } },
      { tool: "Read", input: { file_path: far } },
    ],
  });
  expect(asked).toEqual([
    expect.stringContaining('"command":"npm i @types/node"'),
    expect.stringMatching(/^Read .*작업 디렉터리 밖/),
  ]);
});
