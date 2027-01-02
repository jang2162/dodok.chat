import { RunnerPermissionMode } from "@dodok/shared";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARGS_MAX, LONG_COMMAND_NOTE, LONG_COMMAND_REASON } from "../src/approval-text";
import type { DodokMcpHttp } from "../src/dodok-mcp-http";
import { createOpenCodeDriver } from "../src/drivers/opencode";
import {
  createOpenCodeApprovals,
  type OpenCodeApprovalsDeps,
  readable,
  type Reply,
} from "../src/drivers/opencode/approvals";
import { lockdownConfig } from "../src/drivers/opencode/config";
import { lockdownEnv, openCodeEnv, shellEnv } from "../src/drivers/opencode/env";
import {
  deniedActions,
  DODOK_SERVER,
  HELPER,
  openCodeMode,
  openCodeRules,
  type Rule,
} from "../src/drivers/opencode/permissions";
import { readModels, toModelEntries } from "../src/drivers/opencode/models";
import type { OpenCodeEvent } from "../src/drivers/opencode/server";
import { createOpenCodeMapper, patchCalls } from "../src/drivers/opencode/stream-map";
import { OPENCODE_TESTED_VERSIONS, parseOpenCodeVersion } from "../src/drivers/opencode/version";
import { createPathMasker, workdirRoots } from "../src/mask";
import type { ApprovalOutcome, RunSink } from "../src/sink";
import { runSpec } from "./helpers/fixtures";

let base: string;
let work: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "dodok-opencode-guards-")));
  work = join(base, "work");
  mkdirSync(join(base, "out"));
  mkdirSync(work);
  writeFileSync(join(work, "a.txt"), "x");
  symlinkSync(join(base, "out"), join(work, "link"));
  symlinkSync(join(base, "gone"), join(work, "broken"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** OpenCode 처럼 — 마지막에 맞는 규칙이 이긴다 */
const effect = (rules: Rule[], action: string, resource = "x") =>
  [...rules]
    .reverse()
    .find(
      (r) =>
        (r.action === action ||
          r.action === "*" ||
          (r.action.endsWith("_*") && action.startsWith(r.action.slice(0, -1)))) &&
        (r.resource === "*" || r.resource === resource),
    )?.effect;

describe("권한 모드", () => {
  it.each(RunnerPermissionMode.options)(
    "%s — 모르는 도구와 늘 막는 것은 어느 모드에서도 열리지 않는다",
    (name) => {
      const rules = openCodeRules({ mode: openCodeMode(name), denied: [], allowOutside: true });
      for (const action of [
        "execute",
        "question",
        "skill",
        "websearch",
        "webfetch",
        "automation_create",
        "browser_click",
        "cd",
        "handoff",
        "machine",
        "some_new_tool",
        "other_mcp",
      ])
        expect(effect(rules, action), action).toBe("deny");
      expect(effect(rules, "subagent", "general")).toBe("deny");
      expect(effect(rules, "subagent", HELPER)).toBe("allow");
      expect(effect(rules, `${DODOK_SERVER}_post`)).toBe("allow");
    },
  );

  it("모드마다의 표 — bypassPermissions 만 묻지 않는다", () => {
    const table = Object.fromEntries(
      RunnerPermissionMode.options.map((name) => {
        const rules = openCodeRules({ mode: openCodeMode(name), denied: [], allowOutside: false });
        return [name, ["read", "edit", "shell", "external_directory"].map((a) => effect(rules, a)).join(" ")];
      }),
    );
    expect(table).toEqual({
      plan: "ask deny deny deny",
      dontAsk: "ask deny deny deny",
      default: "ask ask ask ask",
      acceptEdits: "ask ask ask ask",
      auto: "ask ask ask ask",
      bypassPermissions: "allow allow allow allow",
    });
    expect(openCodeMode("auto").effective).toBe("acceptEdits");
    expect(openCodeMode("새 모드" as never)).toEqual(openCodeMode("plan"));
  });

  it("금지 도구 — 모르는 이름은 돌려준다", () => {
    expect(deniedActions(["Bash", "Edit", "Write", "WebFetch", "mcp__dodok__post"])).toEqual({
      actions: ["shell", "edit", "dodok_post"],
    });
    for (const name of ["Bash(rm:*)", "mcp__other__x", "mcp__dodok__*", "constructor", "NewTool"])
      expect(deniedActions([name])).toEqual({ unknown: name });
    const rules = openCodeRules({
      mode: openCodeMode("bypassPermissions"),
      denied: ["shell", "dodok_post"],
      allowOutside: false,
    });
    expect([effect(rules, "shell"), effect(rules, "dodok_post"), effect(rules, "edit")]).toEqual([
      "deny",
      "deny",
      "allow",
    ]);
  });
});

describe("승인 판정", () => {
  function approvals(o: Partial<OpenCodeApprovalsDeps> = {}, outcome: ApprovalOutcome["decision"] = "deny") {
    const replies: [string, Reply][] = [];
    const cards: string[] = [];
    let foreign = 0;
    const it = createOpenCodeApprovals({
      runId: "r",
      sessionKey: "s",
      workdir: work,
      autoEdit: false,
      allowOutside: false,
      mask: createPathMasker(workdirRoots(work)),
      openMask: createPathMasker(workdirRoots(work), { showOutside: true }),
      emit: (r) => void cards.push(r.summary),
      withdraw: () => {},
      waitDecision: async () => ({ decision: outcome }),
      signal: new AbortController().signal,
      reply: async (_, id, reply) => void replies.push([id, reply]),
      onForeignAnswer: () => void foreign++,
      ...o,
    });
    let n = 0;
    const ask = async (
      action: string,
      resources: unknown,
      more: { metadata?: object; tool?: string; input?: object; source?: object | null } = {},
    ) => {
      const id = `per_${++n}`;
      const call = `call_${n}`;
      if (more.tool !== undefined) {
        it.onEvent({
          type: "session.tool.input.started",
          data: { sessionID: "ses_1", id: call, name: more.tool },
        });
        it.onEvent({
          type: "session.tool.called",
          data: { sessionID: "ses_1", id: call, input: more.input },
        });
      }
      it.onEvent({
        type: "permission.asked",
        data: {
          id,
          sessionID: "ses_1",
          action,
          resources,
          metadata: more.metadata,
          source: more.source === undefined ? { type: "tool", id: call } : more.source,
        },
      });
      for (let i = 0; i < 20; i++) await Promise.resolve();
      return replies.find(([x]) => x === id)?.[1].decision;
    };
    return { it, ask, cards, replies, foreign: () => foreign };
  }

  it("읽기 — 링크를 끝까지 풀고, 풀 수 없으면 밖으로 본다", () => {
    for (const path of ["a.txt", ".", "new/file", join(work, "a.txt")])
      expect(readable(path, work)).toBe(true);
    for (const path of ["..", "../out/x", "link", "link/x", "broken", "~/x", "/etc/passwd", `${work}2/x`])
      expect(readable(path, work), path).toBe(false);
  });

  it("셸 — 16,000자까지는 묻고, 넘으면 묻지 않고 까닭과 할 일을 함께 준다", async () => {
    const refused: string[] = [];
    const shown: number[] = [];
    const { ask, replies } = approvals(
      { onRefused: (_, reason) => void refused.push(reason), emit: (r) => void shown.push(r.args!.length) },
      "allow-once",
    );
    const shell = (command: string) => ask("shell", [command], { tool: "shell", input: { command } });
    await shell("");
    const room = ARGS_MAX - shown[0]!;
    expect(await shell("x".repeat(room))).toBe("once");
    expect(await shell("x".repeat(room + 1))).toBe("reject");
    expect(replies.at(-1)![1]).toEqual({ decision: "reject", message: LONG_COMMAND_NOTE });
    expect([shown.slice(1), refused]).toEqual([[ARGS_MAX], [LONG_COMMAND_REASON]]);
  });

  it("찾기 — 폴더와 무늬 어느 쪽으로도 나가지 못한다", async () => {
    const { ask } = approvals();
    expect(await ask("glob", ["**/*.ts"], { metadata: { root: "." } })).toBe("once");
    expect(await ask("grep", ["\\.\\./x"], { metadata: { root: ".", path: "." } })).toBe("once");
    for (const pattern of ["../*", "/etc/*", "~/x", "{a,../b}/*", "a/../../b"])
      expect(await ask("glob", [pattern], { metadata: { root: "." } }), pattern).toBe("reject");
    expect(await ask("grep", ["x"], { metadata: { path: "link" } })).toBe("reject");
    expect(await ask("grep", ["x"], { metadata: { include: "../*" } })).toBe("reject");
    expect(await ask("grep", ["x"], { metadata: { path: 3 } })).toBe("reject");
  });

  it("물음의 상대 경로가 도구에 준 경로와 다른 자리면 거절한다 — 기준이 바뀐 버전", async () => {
    const { ask, cards } = approvals({ autoEdit: true, allowOutside: true }, "allow-once");
    mkdirSync(join(work, "sub"));
    // 저장소의 맨 위가 기준이면 `../a.txt` 가 `a.txt` 로 온다
    for (const [tool, action] of [
      ["read", "read"],
      ["write", "edit"],
      ["edit", "edit"],
    ] as const) {
      expect(await ask(action, ["a.txt"], { tool, input: { path: "../a.txt" } }), tool).toBe("reject");
      expect(await ask(action, ["sub/x"], { tool, input: { path: join(work, "sub/x") } }), tool).toBe("once");
      expect(await ask(action, ["sub/x"], { tool, input: { path: "./sub/../sub/x" } }), tool).toBe("once");
    }
    for (const tool of ["glob", "grep"]) {
      const metadata = { root: ".", path: "sub" };
      expect(await ask(tool, ["x"], { tool, input: { path: "../sub" }, metadata })).toBe("reject");
      expect(await ask(tool, ["x"], { tool, input: { path: "../sub" }, metadata: { root: "." } })).toBe(
        "reject",
      );
      expect(await ask(tool, ["x"], { tool, input: { path: "sub" }, metadata })).toBe("once");
    }
    expect(cards).toEqual([]);
  });

  it("모르는 물음은 카드 없이 거절한다 — 도구 호출이 아닌 것, 짝이 없는 셸, 새 동작", async () => {
    const { ask, cards } = approvals({}, "allow-once");
    expect(await ask("shell", ["ls"], { source: null })).toBe("reject");
    expect(await ask("shell", ["ls"])).toBe("reject");
    expect(await ask("shell", ["ls"], { tool: "read", input: { command: "ls" } })).toBe("reject");
    expect(await ask("shell", ["ls"], { tool: "shell", input: { command: 3 } })).toBe("reject");
    expect(await ask("doom_loop", ["*"])).toBe("reject");
    expect(await ask("read", "a.txt")).toBe("reject");
    expect(await ask("edit", [])).toBe("reject");
    expect(await ask("subagent", ["general"])).toBe("reject");
    expect(cards).toEqual([]);
  });

  it("밖을 만지는 물음은 셸일 때만 그 셸의 카드로 미룬다", async () => {
    const { ask } = approvals();
    const outside = [join(base, "out/*")];
    expect(await ask("external_directory", outside, { tool: "shell", input: { command: "ls" } })).toBe(
      "once",
    );
    expect(await ask("external_directory", outside, { tool: "read", input: {} })).toBe("reject");
    expect(await ask("external_directory", outside)).toBe("reject");
    expect(await approvals({ allowOutside: true }).ask("external_directory", outside, { tool: "read" })).toBe(
      "once",
    );
  });

  it("같은 명령이라도 폴더나 배경 실행이 다르면 「항상 허용」 이 닿지 않는다", async () => {
    const { ask, cards } = approvals({}, "allow-always");
    const input = { command: "touch x" };
    for (const more of [{}, {}, { workdir: "link" }, { background: true }, { workdir: "." }])
      expect(await ask("shell", ["touch x"], { tool: "shell", input: { ...input, ...more } })).toBe("once");
    expect(cards).toHaveLength(3);
  });

  it("우리가 답하지 않은 허용을 알아챈다. 우리 것과 거절은 아니다", async () => {
    const { it, ask, foreign } = approvals({}, "allow-once");
    const replied = (requestID: string, reply: string) =>
      it.onEvent({ type: "permission.replied", data: { sessionID: "ses_1", requestID, reply } });
    await ask("read", ["a.txt"]);
    replied("per_1", "once");
    replied("per_9", "reject");
    expect(foreign()).toBe(0);
    replied("per_9", "once");
    replied("per_8", "always");
    expect(foreign()).toBe(2);
  });
});

describe("모델 목록", () => {
  const model = (id: string, more: object = {}) => ({
    id,
    providerID: "b",
    name: id.toUpperCase(),
    type: "chat",
    enabled: true,
    status: "active",
    capabilities: { tools: true },
    variants: [],
    limit: { context: 1000 },
    ...more,
  });
  const server = (models: object[], basic?: object) => ({
    request: async (_: string, path: string) => {
      if (path.startsWith("/api/model/default")) return { data: basic ?? null };
      if (path.startsWith("/api/provider")) return { data: [{ id: "a", name: "가나" }] };
      return { data: models };
    },
  });

  it("쓸 수 있는 것만, 「기본」 의 공급자를 앞에. 강도가 아닌 이름은 뺀다", async () => {
    const basic = model("m2", {
      providerID: "a",
      variants: [{ id: "low" }, { id: "persistent" }, { id: "max" }],
    });
    const found = await readModels(
      server(
        [
          model("m1"),
          basic,
          model("off", { enabled: false }),
          model("old", { status: "deprecated" }),
          model("paint", { type: "image" }),
          model("mute", { capabilities: { tools: false } }),
          { id: 3 },
        ],
        basic,
      ),
      work,
      0,
    );
    expect(toModelEntries(found)).toEqual([
      { value: "default", displayName: "Default", efforts: ["low", "max"], resolvedLabel: "M2" },
      { value: "a/m2", displayName: "M2", group: "가나", efforts: ["low", "max"] },
      { value: "b/m1", displayName: "M1", group: "b", efforts: [] },
    ]);
  });

  it("없으면 빈 목록이고, 많으면 상한에서 자른다", async () => {
    expect(toModelEntries(await readModels(server([]), work, 0))).toEqual([]);
    const many = Array.from({ length: 400 }, (_, i) => model(`m${i}`));
    expect(toModelEntries(await readModels(server(many), work, 0))).toHaveLength(256);
  });
});

describe("이벤트 옮기기", () => {
  const mapper = () => {
    const events: { type: string }[] = [];
    const m = createOpenCodeMapper({
      runId: "0192f000-0000-7000-8000-00000000a001",
      root: "R",
      mask: createPathMasker(workdirRoots(work)),
      refusalOf: () => undefined,
      subagents: true,
      emit: (e) => void events.push(e),
    });
    let done: { error?: unknown } | undefined;
    void m.settled.then((r) => (done = r));
    const on = (type: string, sessionID: string, data: object = {}) =>
      m.onEvent({ type: `session.${type}`, data: { sessionID, ...data } } as OpenCodeEvent);
    const isDone = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return done;
    };
    return { m, on, events, isDone };
  };
  const spawn = (on: ReturnType<typeof mapper>["on"], child: string) => {
    on("tool.input.started", "R", { id: `c-${child}`, name: "subagent" });
    on("tool.called", "R", { id: `c-${child}`, input: { description: child } });
    on("tool.progress", "R", { id: `c-${child}`, metadata: { sessionID: child } });
    on("execution.started", child);
  };

  it("맡긴 일이 하나라도 남으면 끝이 아니고, 받을 글이 남아도 끝이 아니다", async () => {
    const { on, isDone } = mapper();
    on("execution.started", "R");
    spawn(on, "A");
    spawn(on, "B");
    on("execution.succeeded", "R");
    expect(await isDone()).toBeUndefined();
    on("execution.succeeded", "A");
    on("inbox.enqueued", "R", { inboxID: "1" });
    on("execution.started", "R");
    on("inbox.delivered", "R", { inboxID: "1" });
    on("execution.succeeded", "R");
    expect(await isDone()).toBeUndefined();
    on("execution.failed", "B", { error: { type: "x", message: "y" } });
    on("inbox.enqueued", "R", { inboxID: "2" });
    expect(await isDone()).toBeUndefined();
    on("execution.started", "R");
    on("inbox.delivered", "R", { inboxID: "2" });
    on("execution.succeeded", "R");
    expect(await isDone()).toEqual({});
  });

  it("맡긴 쪽이 깨어나지 않으면 조금 기다렸다가 끝낸다. 실패는 기다리지 않는다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { on, isDone } = mapper();
      on("execution.started", "R");
      spawn(on, "A");
      on("execution.succeeded", "R");
      on("execution.succeeded", "A");
      expect(await isDone()).toBeUndefined();
      vi.advanceTimersByTime(2_000);
      expect(await isDone()).toEqual({});
    } finally {
      vi.useRealTimers();
    }
    const failed = mapper();
    failed.on("execution.started", "R");
    spawn(failed.on, "A");
    failed.on("execution.failed", "R", { error: { type: "provider.auth" } });
    expect(await failed.isDone()).toEqual({ error: { type: "provider.auth" } });
    failed.m.close();
    expect(failed.events.at(-1)).toMatchObject({ type: "SUBAGENT_ERROR", code: "stopped" });
  });

  it("마지막 단계의 글이 답이고, 캐시까지 더해 센다", () => {
    const { m, on } = mapper();
    const say = (text: string) => on("text.ended", "R", { assistantMessageID: text, ordinal: 0, text });
    on("step.started", "R");
    say("보는 중");
    on("step.ended", "R", { tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 10, write: 100 } } });
    on("step.started", "R");
    say("답 하나");
    say("답 둘");
    expect(m.answer()).toBe("답 하나\n\n답 둘");
    expect(m.usage()).toEqual({ inputTokens: 111, outputTokens: 5 });
  });

  it("patch 의 글을 파일마다 — 옮기기, 지우기, 읽지 못하는 글", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a",
      "*** Move to: b",
      "@@",
      "-x",
      "+y",
      "*** Delete File: c",
      "*** Add File: d",
      "+1",
      "+2",
      "*** End Patch",
    ].join("\n");
    expect(patchCalls("p", patch)).toEqual([
      {
        id: "p",
        name: "MultiEdit",
        args: { file_path: "a", moved_to: "b", edits: [{ old_string: "x", new_string: "y" }] },
      },
      { id: "p:1", name: "Delete", args: { file_path: "c" } },
      { id: "p:2", name: "Write", args: { file_path: "d", content: "1\n2" } },
    ]);
    expect(patchCalls("p", "?")).toEqual([{ id: "p", name: "patch", args: { patchText: "?" } }]);
  });
});

describe("환경과 버전", () => {
  it("허용 목록만 넘기고, 우리 서버로 가는 요청은 프록시를 지나지 않는다", () => {
    const from = {
      HOME: "/h",
      PATH: "/p",
      HTTP_PROXY: "http://proxy",
      ALL_PROXY: "http://proxy",
      NO_PROXY: "corp",
      ANTHROPIC_API_KEY: "k",
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_PERMISSION: "{}",
      XDG_CONFIG_HOME: "/c",
      XDG_DATA_HOME: "/d",
    };
    expect(openCodeEnv(from)).toEqual({
      HOME: "/h",
      PATH: "/p",
      HTTP_PROXY: "http://proxy",
      NO_PROXY: "corp,127.0.0.1,localhost",
      no_proxy: "corp,127.0.0.1,localhost",
      XDG_DATA_HOME: "/d",
    });
    expect(openCodeEnv(from, "/own")).toMatchObject({ XDG_DATA_HOME: "/own", XDG_STATE_HOME: "/own/state" });
    expect(shellEnv(from)).toEqual({ HOME: "/h", PATH: "/p", HTTP_PROXY: "http://proxy", NO_PROXY: "corp" });
    expect(lockdownEnv("/f").OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
  });

  it("세션 제목을 짓지 않는다 — 첫 글이 고르지 않은 작은 모델로 나간다. 압축의 모델은 정하지 않아 고른 모델을 쓴다", () => {
    const { agents } = lockdownConfig([]);
    expect(agents.title).toMatchObject({ disabled: true });
    expect(Object.values(agents).filter((a) => "model" in a)).toEqual([]);
    expect(agents).not.toHaveProperty("compaction");
  });

  it("버전", () => {
    expect(["2.7.0\n", "v2.7.0", "opencode 2.7.0"].map(parseOpenCodeVersion)).toEqual(Array(3).fill("2.7.0"));
    expect(["2.8.0-beta.1", "", "x 2.7.0"].map(parseOpenCodeVersion)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("재지 않은 버전은 띄우지도 않는다. 켜 둔 사이 바뀌어도 거절하고 까닭을 말한다", async () => {
    let version = "2.99.0";
    let spawned = 0;
    const driver = createOpenCodeDriver({
      sdk: {} as never,
      mcp: {} as DodokMcpHttp,
      spawnCli: () => {
        spawned++;
        throw new Error("띄웠다");
      },
      isExecutable: () => true,
      readVersion: async () => version,
      baseEnv: { HOME: base, PATH: "/bin" },
    });
    const ceiling = {
      executable: "/x/opencode",
      maxPermissionMode: "plan" as const,
      disallowedTools: [],
      allowedToolsCeiling: null,
    };
    expect(await driver.detect(ceiling)).toMatchObject({
      available: false,
      issue: "unusable",
      version: "2.99.0",
    });
    const { reason } = await driver.detect(ceiling);
    for (const part of ["2.99.0", OPENCODE_TESTED_VERSIONS.join(", "), "opencode upgrade 2.7.0"])
      expect(reason).toContain(part);
    version = "2.0.0";
    expect(await driver.detect(ceiling)).toMatchObject({ available: false, issue: "outdated" });
    expect(spawned).toBe(0);
    version = OPENCODE_TESTED_VERSIONS.at(-1)!;
    expect(await driver.detect(ceiling)).toMatchObject({ available: false });
    expect(spawned).toBe(1);
    const errors: string[] = [];
    await driver.startRun(
      { ...runSpec(), workdir: work },
      { error: (_: string, m: string) => void errors.push(m) } as unknown as RunSink,
      new AbortController().signal,
    );
    expect(errors).toHaveLength(1);
    expect(spawned).toBe(1);
  });
});
