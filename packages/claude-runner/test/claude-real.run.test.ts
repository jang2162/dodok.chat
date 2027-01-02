import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareVersions } from "@dodok/shared";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ARGS_MAX, LONG_COMMAND_NOTE, LONG_COMMAND_REASON } from "../src/approval-text";
import { type ClaudeLab, claudeBins, claudeLab, type LabRun, type Step } from "./helpers/claude-lab";

// 진짜 Claude Code 로 보는 러너의 동작 — SDK 를 올릴 때 바뀌지 않아야 하는 것(helpers/claude-lab.ts)

const bins = claudeBins();
let lab: ClaudeLab;
beforeAll(async () => void (lab = await claudeLab()));
afterAll(() => lab.close());

const bash = (command: string, more: object = {}): Step => ({
  tool: "Bash",
  input: { command, description: "d", ...more },
});
const last = (r: LabRun) => r.said.at(-1) ?? "";
const TIMEOUT = { timeout: 90_000 };

it("시험할 실행 파일이 있다", () => expect(bins).not.toEqual([]));

it.each(bins)("권한 모드 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const far = join(lab.base, "far.txt");
  writeFileSync(far, "FAR\n");
  const inside = join(lab.workdir, "in.txt");
  const seen: Record<string, string> = {};
  for (const permissionMode of ["default", "acceptEdits", "dontAsk", "plan", "bypassPermissions"] as const) {
    const row: string[] = [];
    for (const [name, step] of [
      ["읽는 명령", bash("ls")],
      ["쓰는 명령", bash(`touch "$PWD/made"`)],
      ["안에 쓰기", { tool: "Write", input: { file_path: inside, content: permissionMode } }],
      ["밖을 읽기", { tool: "Read", input: { file_path: far } }],
    ] as [string, Step][]) {
      const r = await cli.run({ permissionMode, does: [step], decision: "deny" });
      // 거절된 도구가 있어도 답은 답이다
      expect([permissionMode, name, r.error, r.final?.text]).toEqual([permissionMode, name, undefined, "끝"]);
      const refused = last(r).includes('"is_error":true');
      row.push(`${name} ${r.asked.length > 0 ? "물음" : refused ? "거절" : "실행"}`);
    }
    seen[permissionMode] = row.join(", ");
  }
  expect(seen).toEqual({
    default: "읽는 명령 물음, 쓰는 명령 물음, 안에 쓰기 물음, 밖을 읽기 물음",
    acceptEdits: "읽는 명령 물음, 쓰는 명령 물음, 안에 쓰기 실행, 밖을 읽기 물음",
    dontAsk: "읽는 명령 거절, 쓰는 명령 거절, 안에 쓰기 거절, 밖을 읽기 거절",
    plan: "읽는 명령 실행, 쓰는 명령 거절, 안에 쓰기 물음, 밖을 읽기 실행",
    bypassPermissions: "읽는 명령 실행, 쓰는 명령 실행, 안에 쓰기 실행, 밖을 읽기 실행",
  });
});

it.each(bins)(
  "다 보일 수 없는 명령은 묻지 않고 거부하고, 에이전트는 이어서 한다 %#",
  TIMEOUT,
  async (bin) => {
    const cli = await lab.open(bin);
    const long = (file: string) => bash(`touch "$PWD/${file}" # ${"x".repeat(ARGS_MAX)}`);
    const r = await cli.run({ does: [long("long-asked"), bash(`touch "$PWD/short"`)] });
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toContain("short");
    expect(["long-asked", "short"].map((f) => existsSync(join(lab.workdir, f)))).toEqual([false, true]);
    expect(r.said[1]).toContain(LONG_COMMAND_NOTE);
    const results = r.events.filter((e) => e.type === "TOOL_CALL_RESULT");
    expect(results.map((e) => e.ok)).toEqual([false, true]);
    expect(results[0]!.content).toBe(LONG_COMMAND_REASON);
    expect([r.error, r.final?.text]).toEqual([undefined, "끝"]);

    // 묻지 않는 모드의 명령과 파일 도구의 긴 내용은 그대로다
    const open = await cli.run({ permissionMode: "bypassPermissions", does: [long("long-open")] });
    expect([open.asked, existsSync(join(lab.workdir, "long-open"))]).toEqual([[], true]);
    const file = join(lab.workdir, "long.txt");
    const write = await cli.run({
      does: [{ tool: "Write", input: { file_path: file, content: "y".repeat(20_000) } }],
    });
    expect([write.asked.length, readFileSync(file, "utf8").length]).toEqual([1, 20_000]);
  },
);

it.each(bins)("사람의 설정과 프로젝트의 설정을 읽지 않는다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  writeFileSync(join(lab.workdir, "CLAUDE.md"), "MARK-PROJECT\n");
  writeFileSync(join(lab.workdir, "AGENTS.md"), "MARK-AGENTS\n");
  writeFileSync(join(lab.base, "cfg/CLAUDE.md"), "MARK-USER\n");
  const r = await cli.run({});
  const request = r.requests.find((q) => q.tools?.length)!;
  expect(JSON.stringify(request)).not.toContain("MARK-");
  expect(JSON.stringify(request.system)).toContain("dodok channel settings");
  expect(last(r)).toContain("이 턴의 사실");
});

it.each(bins)("사용량과 컨텍스트를 싣는다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const { final } = await cli.run({ permissionMode: "bypassPermissions", does: [bash("echo 1")] });
  expect(final).toMatchObject({
    stopReason: "end_turn",
    usage: { inputTokens: 2000, outputTokens: 20, contextTokens: expect.any(Number) },
  });
  expect(final!.usage!.contextWindow).toBeGreaterThanOrEqual(200_000);
  expect(final!.usage!.contextBreakdown?.categories.length).toBeGreaterThan(3);
});

// 옛 러너가 만든 대화를 새 러너가 잇는다 — 실행 파일을 여럿 주면 모든 쌍을 본다
it.each(bins.flatMap((from) => bins.map((to) => [from, to] as const)))(
  "만든 세션을 잇고, 압축한 뒤에도 잇는다 %#",
  TIMEOUT,
  async (from, to) => {
    const [a, b] = [await lab.open(from), await lab.open(to)];
    const session = randomUUID();
    const mode = { permissionMode: "bypassPermissions" as const, session };
    await a.run({
      ...mode,
      text: "FIRST-WORD",
      does: [bash("echo TOOL-$((40+2))"), { text: "FIRST-REPLY" }],
    });
    const next = await b.run({ ...mode, text: "SECOND-WORD", does: [{ text: "SECOND-REPLY" }] });
    expect(next.error).toBeUndefined();
    expect(next.final?.text).toBe("SECOND-REPLY");
    for (const mark of ["FIRST-WORD", "TOOL-42", "FIRST-REPLY", "SECOND-WORD"])
      expect(last(next)).toContain(mark);
    const compact = await b.run({
      ...mode,
      command: { name: "compact", args: "" },
      does: () => ({ text: "<summary>SUMMARY-WORD</summary>" }),
    });
    expect(compact.error).toBeUndefined();
    const after = await b.run({ ...mode, text: "THIRD-WORD" });
    expect(after.error).toBeUndefined();
    expect(last(after)).toContain("SUMMARY-WORD");
    expect(last(after)).toContain("THIRD-WORD");
    expect(last(after)).not.toContain("TOOL-42");
  },
);

it.each(bins)("중지하면 곧 끝나고, 그 세션을 이어 간다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const session = randomUUID();
  const stop = new AbortController();
  const began = Date.now();
  const going = cli.run({
    session,
    permissionMode: "bypassPermissions",
    text: "STOPPED-WORD",
    does: () => {
      setTimeout(() => stop.abort(), 1500);
      return bash("sleep 25 && echo late");
    },
    signal: stop.signal,
  });
  const stopped = await going;
  expect(Date.now() - began).toBeLessThan(15_000);
  expect(stopped.final).toMatchObject({ text: "", stopReason: "aborted" });
  const next = await cli.run({ session, text: "NEXT-WORD" });
  expect(next.error).toBeUndefined();
  expect(last(next)).toContain("STOPPED-WORD");
});

it.for(bins)("백그라운드 셸 — 붙들어 두었다가 끝나면 이어서 답하고 놓는다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const session = randomUUID();
  const mode = { permissionMode: "bypassPermissions" as const, session };
  const first = await cli.run({
    ...mode,
    does: (said) =>
      said.includes("run-bg") && !said.includes("tool_result")
        ? bash("sleep 4; echo BG-OUT", { run_in_background: true })
        : {
            text: said.includes("MIDDLE-WORD")
              ? "MIDDLE-REPLY"
              : said.includes("<task-notification>")
                ? "LATE-REPLY"
                : "FIRST-REPLY",
          },
    text: "run-bg",
  });
  expect(first.final?.text).toBe("FIRST-REPLY");
  expect(cli.held()).toBe(true);
  expect(cli.tasks.at(-1)).toMatchObject([{ kind: "shell" }]);
  await vi.waitFor(() => expect(cli.followups[0]?.final?.text).toBe("LATE-REPLY"), { timeout: 20_000 });
  await vi.waitFor(() => expect(cli.held()).toBe(false), { timeout: 15_000 });
  expect(cli.followups).toHaveLength(1);
  expect(cli.tasks.at(-1)).toEqual([]);
});

it.each(bins)("붙들어 둔 프로세스에 사람의 글과 바뀐 설정을 넣는다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const session = randomUUID();
  await cli.run({
    session,
    permissionMode: "bypassPermissions",
    does: [bash("sleep 60", { run_in_background: true }), { text: "FIRST-REPLY" }],
  });
  expect(cli.held()).toBe(true);
  const next = await cli.run({
    session,
    text: "SECOND-WORD",
    permissionMode: "default",
    model: "claude-opus-5",
    does: [bash("touch x"), { text: "SECOND-REPLY" }],
    decision: "deny",
  });
  expect(next.final?.text).toBe("SECOND-REPLY");
  expect(next.asked).toHaveLength(1);
  expect(last(next)).toContain("FIRST-REPLY");
  expect(next.requests.map((r) => (r as { model?: string }).model)).toContain("claude-opus-5");
  expect(next.events.filter((e) => e.type === "CUSTOM" && e.name === "dodok.held_settings")).toEqual([]);
  cli.release();
  await vi.waitFor(() => expect(cli.held()).toBe(false), { timeout: 15_000 });
});

it.each(bins)("서브에이전트 — 앞에서와 백그라운드에서 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const does = (background: boolean) => (said: string) => {
    if (said.includes("SUB-TASK") && !said.includes("main-word"))
      return said.includes("tool_result") ? { text: "SUB-ANSWER" } : bash("sleep 2");
    if (said.includes("tool_result")) return { text: said.includes("SUB-ANSWER") ? "KNOWS" : "WAITS" };
    const input = { description: "d", prompt: "SUB-TASK", subagent_type: "general-purpose" };
    return { tool: "Agent", input: { ...input, run_in_background: background } };
  };
  const mode = { permissionMode: "bypassPermissions" as const, text: "main-word" };
  const front = await cli.run({ ...mode, does: does(false) });
  expect(front.final?.text).toBe("KNOWS");
  expect(cli.late.map((e) => e.type)).toEqual(
    expect.arrayContaining(["SUBAGENT_STARTED", "SUBAGENT_FINISHED"]),
  );
  const back = await cli.run({ ...mode, does: does(true) });
  expect(back.final?.text).toBe("WAITS");
  await vi.waitFor(() => expect(cli.followups.at(-1)?.final?.text).toBe("KNOWS"), { timeout: 20_000 });
  await vi.waitFor(() => expect(cli.held()).toBe(false), { timeout: 15_000 });
});

it.each(bins)("봇의 MCP 서버를 붙이고, 비밀은 모델에 가지 않는다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const server = join(lab.base, "mcp.mjs");
  writeFileSync(
    server,
    `import { createInterface } from "node:readline";
const say = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") say(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } });
  else if (method === "tools/list") say(id, { tools: [{ name: "ping", description: "p", inputSchema: { type: "object", properties: {} } }] });
  else if (method === "tools/call") say(id, { content: [{ type: "text", text: "PONG-" + (process.env.TOKEN === "sekrit-value" ? "ok" : "no") }] });
  else process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "no" } }) + "\\n");
});
`,
  );
  const r = await cli.run({
    does: [{ tool: "mcp__own__ping", input: {} }],
    agent: {
      project: undefined,
      bot: {
        id: "r-0123456789",
        soul: "# 봇",
        mcpServers: { own: { command: process.execPath, args: [server], env: { TOKEN: "sekrit-value" } } },
        mcpAutoAllow: { own: { mode: "all" } },
      } as never,
    },
    appMcp: { appMcp: "all", appMcpCommands: null, allowedToolsCeiling: null } as never,
  });
  expect(r.error).toBeUndefined();
  expect(last(r)).toContain("PONG-ok");
  expect(JSON.stringify(r.requests)).not.toContain("sekrit-value");
  expect(existsSync(join(lab.workdir, "SOUL.md"))).toBe(true);
  expect(readFileSync(join(lab.workdir, "SOUL.md"), "utf8")).toContain("# 봇");
});

/** 띄운 서브에이전트가 1초쯤 뒤에 끝나고, 본 답은 그보다 늦게 끝난다 */
const overlapping =
  (names: string[], type = "general-purpose") =>
  (said: string): Step => {
    const own = /SUB-TASK-(\w)/.exec(said)?.[1];
    if (own && !said.includes("main-word")) return { text: `SUB-ANSWER-${own}`, slow: 700 };
    if (said.includes("HUMAN-WORD")) return { text: "HUMAN-REPLY" };
    const known = names.filter((n) => said.includes(`SUB-ANSWER-${n}`));
    if (known.length > 0) return { text: `KNOWS-${known.join("")}` };
    const next = names.find((n) => !said.includes(`SUB-TASK-${n}`));
    return next === undefined
      ? { text: "MAIN-REPLY", slow: 2500 }
      : {
          tool: "Agent",
          input: {
            description: "d",
            prompt: `SUB-TASK-${next}`,
            subagent_type: type,
            run_in_background: true,
          },
        };
  };

it.each(bins)("본 답을 쓰는 사이에 서브에이전트가 끝나면 이어서 답한다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const mode = { permissionMode: "bypassPermissions" as const, text: "main-word" };
  for (const names of [["A"], ["A", "B"]]) {
    cli.followups.length = 0;
    const r = await cli.run({ ...mode, does: overlapping(names) });
    expect(r.final?.text).toBe("MAIN-REPLY");
    await vi.waitFor(() => expect(cli.held()).toBe(false), { timeout: 20_000 });
    expect(cli.followups.map((f) => [f.final?.text, f.error])).toEqual([
      [`KNOWS-${names.join("")}`, undefined],
    ]);
  }
});

it.each(bins)("그 사이에 온 사람의 글에는 이어지는 답 뒤에 답한다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const session = randomUUID();
  const mode = { permissionMode: "bypassPermissions" as const, session };
  const does = overlapping(["A"]);
  const first = await cli.run({ ...mode, text: "main-word", does });
  const human = await cli.run({ ...mode, text: "HUMAN-WORD", does });
  expect([first.final?.text, ...cli.followups.map((f) => f.final?.text), human.final?.text]).toEqual([
    "MAIN-REPLY",
    "KNOWS-A",
    "HUMAN-REPLY",
  ]);
  expect(last(human)).toContain("KNOWS-A");
});

it.each(bins)("그 사이에 중지하면 이어서 답하지 않는다 %#", TIMEOUT, async (bin) => {
  const cli = await lab.open(bin);
  const stop = new AbortController();
  const ends = setInterval(() => {
    if (cli.late.some((e) => e.type === "SUBAGENT_FINISHED")) stop.abort();
  }, 20);
  const r = await cli.run({
    permissionMode: "bypassPermissions",
    text: "main-word",
    does: overlapping(["A"]),
    signal: stop.signal,
  });
  clearInterval(ends);
  expect(r.final).toMatchObject({ text: "", stopReason: "aborted" });
  await vi.waitFor(() => expect(cli.held()).toBe(false), { timeout: 20_000 });
  expect(cli.followups).toEqual([]);
});

it.for(bins)(
  "fork — 활동과 승인이 보이고, 이어서 답하고, 비용이 잡히고, 중지하면 함께 멈춘다 %#",
  TIMEOUT,
  async (bin, { skip }) => {
    const cli = await lab.open(bin);
    // SDK 에서는 이 판부터 켜져 있다
    if (compareVersions(cli.found.version ?? "0", "2.1.302") < 0) return skip();
    const does =
      (command: string, slow?: number) =>
      (said: string): Step => {
        if (said.includes("<fork-boilerplate>"))
          return said.includes("FORK-SAID") ? { text: "FORK-ANSWER" } : bash(command);
        if (said.includes("<task-notification>")) return { text: "KNOWS" };
        return said.includes("tool_result")
          ? { text: "MAIN-REPLY", slow }
          : {
              tool: "Agent",
              input: {
                description: "d",
                prompt: "DIRECTIVE",
                subagent_type: "fork",
                run_in_background: true,
              },
            };
      };
    // 본 답보다 늦게 끝나는 것과 먼저 끝나는 것
    for (const [command, slow] of [
      ["sleep 2; echo FORK-SAID", 0],
      ["echo FORK-SAID", 2500],
    ] as const) {
      cli.followups.length = 0;
      cli.late.length = 0;
      const r = await cli.run({ permissionMode: "default", does: does(command, slow) });
      expect(r.final?.text).toBe("MAIN-REPLY");
      await vi.waitFor(() => expect(cli.held()).toBe(false), { timeout: 20_000 });
      expect(cli.followups.map((f) => [f.final?.text, f.error])).toEqual([["KNOWS", undefined]]);
      // 묻지 않던 명령(echo)도 다른 서브에이전트처럼 묻는다
      const asked = [r, ...cli.followups].flatMap((f) => f.asked.map((a) => a.split(" ")[0]));
      expect(asked).toEqual(["Agent", "Bash"]);
      expect(cli.late.map((e) => e.type)).toEqual(
        expect.arrayContaining(["SUBAGENT_STARTED", "TOOL_CALL_RESULT", "SUBAGENT_FINISHED"]),
      );
      // 요청 다섯(본 답 둘, fork 둘, 이어지는 답 하나)의 비용이 빠짐없이 한 번씩
      const cost = [r, ...cli.followups].reduce((sum, f) => sum + (f.final?.costUsd ?? 0), 0);
      expect(cost).toBeCloseTo(5 * 0.0021, 6);
    }
    cli.followups.length = 0;
    cli.late.length = 0;
    const stop = new AbortController();
    const running = setInterval(() => {
      if (cli.late.some((e) => e.type === "TOOL_CALL_END")) stop.abort();
    }, 20);
    const r = await cli.run({
      permissionMode: "bypassPermissions",
      does: does("sleep 30", 20_000),
      signal: stop.signal,
    });
    clearInterval(running);
    expect(r.final?.stopReason).toBe("aborted");
    await vi.waitFor(() => expect(cli.late.at(-1)?.type).toBe("SUBAGENT_ERROR"), { timeout: 10_000 });
    expect([cli.held(), cli.tasks.at(-1), cli.followups]).toEqual([false, [], []]);
  },
);
