import type { BackgroundTask, ErrorCode, RunEventBody, RunnerFollowupRequest } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { createClaudeDriver } from "../src/drivers/claude";
import { HELD_SETTINGS_EVENT, stoppedByPersonNote, type ClaudeRunSpec } from "../src/drivers/claude/run";
import { FOLLOWUP_UNBOUND_MESSAGE, type BackgroundHooks } from "../src/drivers/claude/session-process";
import { createRunSink } from "../src/sink";
import { createFakeBridge, type FakeBridge } from "./helpers/fake-bridge";
import { createFakeSdk, type FakeSdk, type ScriptStep, script } from "./helpers/fake-query";
import type { SdkMessage, SdkQuery } from "../src/drivers/claude/sdk";
import type { SubagentOut } from "../src/drivers/claude/subagents";
import { AGENT, runSpec } from "./helpers/fixtures";

const RUN_1 = "0192f000-0000-7000-8000-00000000a001";
const RUN_2 = "0192f000-0000-7000-8000-00000000a002";
const RUN_3 = "0192f000-0000-7000-8000-00000000a003";

type Emitted =
  | { kind: "event"; event: RunEventBody }
  | { kind: "final"; final: Record<string, unknown> }
  | { kind: "error"; code: ErrorCode; message: string };

type Hooks = BackgroundHooks & {
  heldLog: Array<[string, boolean]>;
  tasksLog: Array<[string, BackgroundTask[]]>;
  subagentLog: Array<[string, SubagentOut]>;
  followups: RunnerFollowupRequest[];
  /** 추가 응답 런마다 낸 것 */
  followupRuns: Map<
    string,
    { emitted: Emitted[]; controller: AbortController; closed: boolean; bridge: FakeBridge }
  >;
  /** 모든 런의 final 차례 — [runId, text] */
  order: Array<[string, unknown]>;
};

function hooksSpy(followup?: BackgroundHooks["requestFollowup"]): Hooks {
  const heldLog: Array<[string, boolean]> = [];
  const tasksLog: Array<[string, BackgroundTask[]]> = [];
  const subagentLog: Hooks["subagentLog"] = [];
  const followups: RunnerFollowupRequest[] = [];
  const followupRuns: Hooks["followupRuns"] = new Map();
  const order: Hooks["order"] = [];
  return {
    heldLog,
    tasksLog,
    subagentLog,
    followups,
    followupRuns,
    order,
    held: (key, holding) => void heldLog.push([key, holding]),
    canHold: () => true,
    tasksChanged: (key, tasks) => void tasksLog.push([key, tasks]),
    subagentEventsEnabled: () => true,
    subagentEvents: (key, out) => void subagentLog.push([key, out]),
    requestFollowup: async (req) => {
      followups.push(req);
      return followup ? followup(req) : { ok: false, reason: "unknown" };
    },
    openFollowup: ({ runId, workdir, allowOutsideWorkdir }) => {
      const entry = {
        emitted: [] as Emitted[],
        controller: new AbortController(),
        closed: false,
        bridge: createFakeBridge(),
      };
      followupRuns.set(runId, entry);
      const sink = createRunSink({
        workdir,
        allowOutsideWorkdir,
        bridge: entry.bridge,
        emit: {
          event: (event) => entry.emitted.push({ kind: "event", event }),
          final: (final) => {
            order.push([runId, final.text]);
            entry.emitted.push({ kind: "final", final });
          },
          error: (code, message) => entry.emitted.push({ kind: "error", code, message }),
          session: () => {},
        },
      });
      return { sink, signal: entry.controller.signal, close: () => void (entry.closed = true) };
    },
  };
}

/** 런 하나 — 런마다 sink·bridge·signal 을 따로 */
function runner(fake: FakeSdk, hooks: Hooks | null = hooksSpy()) {
  const driver = createClaudeDriver({
    sdk: fake,
    claudeCodeVersion: "2.1.283",
    isExecutable: () => false,
    baseEnv: { PATH: "/usr/bin", HOME: "/home/u" },
    closeGraceMs: 30,
    selfTurnWaitMs: 200,
    ...(hooks ? { hooks } : {}),
  });
  function start(spec: ClaudeRunSpec, bridge: FakeBridge = createFakeBridge()) {
    const emitted: Emitted[] = [];
    const controller = new AbortController();
    const sink = createRunSink({
      workdir: AGENT.workdir,
      bridge,
      emit: {
        event: (event) => emitted.push({ kind: "event", event }),
        final: (final) => {
          hooks?.order.push([spec.start.deliver.runId, final.text]);
          emitted.push({ kind: "final", final });
        },
        error: (code, message) => emitted.push({ kind: "error", code, message }),
        session: () => {},
      },
    });
    const done = driver.startRun(spec, sink, controller.signal);
    return { done, emitted, controller, bridge };
  }
  return { driver, start, hooks: hooks as Hooks };
}

const finals = (e: Emitted[]) => e.filter((x) => x.kind === "final");
const shellStarted = (id = "b1"): ScriptStep[] => [
  script.tasksChanged([{ task_id: id, task_type: "local_bash", description: "pnpm dev" }]),
  script.taskStarted(id, { description: "pnpm dev" }),
];
const shellStopped = (id = "b1"): SdkMessage[] => [
  script.taskUpdated(id, { status: "killed" }),
  script.taskNotification(id, "stopped"),
  script.tasksChanged([]),
];

/** 프롬프트의 글 — 이미지가 있으면 글 블록 */
const promptText = (m: { message: { content: unknown } }): string => {
  const c = m.message.content;
  if (typeof c === "string") return c;
  return (c as Array<{ type: string; text?: string }>).find((b) => b.type === "text")?.text ?? "";
};

async function until(check: () => boolean, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

const spec2 = (over: Partial<ClaudeRunSpec> = {}) => ({ ...runSpec({ runId: RUN_2 }), ...over });

describe("세션 프로세스 — 붙들기·다음 런 이어 넣기(백그라운드 작업 스펙 5.2)", () => {
  it("holds the process when a background task survives the result", async () => {
    const fake = createFakeSdk();
    const { start, hooks, driver } = runner(fake);
    fake.script(script.init(), ...shellStarted(), ...script.textTurn("msg_1", ["띄웠어요"]), {
      waitInput: true,
    });
    const first = start(runSpec());
    await first.done;
    expect(finals(first.emitted)).toMatchObject([{ final: { text: "띄웠어요" } }]);
    const call = fake.calls[0]!;
    expect(call.closes).toBe(0);
    expect(call.inputClosed).toBe(false);
    expect(call.finished).toBe(false);
    expect(hooks.heldLog).toEqual([[runSpec().start.deliver.sessionKey, true]]);
    expect(driver.background?.held()).toMatchObject([
      { sessionKey: runSpec().start.deliver.sessionKey, tasks: [{ taskId: "b1", originRunId: RUN_1 }] },
    ]);
    driver.background?.release(runSpec().start.deliver.sessionKey);
    await until(() => call.finished);
  });

  it("closes the process when the task list empties", async () => {
    const fake = createFakeSdk();
    const { start, hooks, driver } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      ...shellStopped(),
    );
    await start(runSpec()).done;
    const call = fake.calls[0]!;
    await until(() => call.finished);
    expect(call.inputClosed).toBe(true);
    const key = runSpec().start.deliver.sessionKey;
    expect(hooks.heldLog).toEqual([
      [key, true],
      [key, false],
    ]);
    expect(hooks.tasksLog.at(-1)).toEqual([key, []]);
    expect(driver.background?.held()).toEqual([]);
  });

  it("keeps the scheduler slot until the released process exits", async () => {
    const fake = createFakeSdk();
    const { start, hooks } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      ...shellStopped(),
      // 입력이 닫혀도 CLI 는 close(유예 뒤)까지 산다
      { hang: true },
    );
    await start(runSpec()).done;
    const call = fake.calls[0]!;
    const key = runSpec().start.deliver.sessionKey;
    await until(() => hooks.tasksLog.some(([k, t]) => k === key && t.length === 0));
    // 놓았지만 CLI 는 아직 산다 — 자리는 그대로
    expect(call.finished).toBe(false);
    expect(hooks.heldLog).toEqual([[key, true]]);
    await until(() => call.finished);
    await until(() => hooks.heldLog.length === 2);
    expect(hooks.heldLog).toEqual([
      [key, true],
      [key, false],
    ]);
  });

  it("does not hold without hooks — closes on the first result as before", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake, null);
    fake.script(script.init(), ...shellStarted(), ...script.textTurn("msg_1", ["띄웠어요"]));
    await start(runSpec()).done;
    expect(fake.calls[0]!.inputClosed).toBe(true);
  });

  it("does not hold when the server does not announce support — closes on the first result", async () => {
    const fake = createFakeSdk();
    const hooks = { ...hooksSpy(), canHold: () => false };
    const { start } = runner(fake, hooks);
    fake.script(script.init(), ...shellStarted(), ...script.textTurn("msg_1", ["띄웠어요"]), {
      waitInput: true,
    });
    await start(runSpec()).done;
    expect(fake.calls[0]!.inputClosed).toBe(true);
    expect(hooks.heldLog).toEqual([]);
  });

  it("routes the next run of a held session into the same process", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_2", ["둘째 답"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    const second = start(spec2());
    await second.done;
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.prompts).toHaveLength(2);
    expect(finals(second.emitted)).toMatchObject([{ final: { text: "둘째 답" } }]);
    // 둘째 런의 이벤트는 둘째 런 id 로
    expect(second.emitted.every((e) => e.kind !== "event" || e.event.runId === RUN_2)).toBe(true);
  });

  it("rebinds the poster to the current run", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      { callTool: { name: "post", input: { text: "첫째 글" } } },
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { waitInput: true },
      script.init(),
      { callTool: { name: "post", input: { text: "둘째 글" } } },
      ...script.textTurn("msg_2", ["둘째 답"]),
      { waitInput: true },
    );
    const b1 = createFakeBridge();
    const b2 = createFakeBridge();
    await start(runSpec(), b1).done;
    await start(spec2(), b2).done;
    expect(b1.posts.map((p) => [p.text, p.runId])).toEqual([["첫째 글", RUN_1]]);
    expect(b2.posts.map((p) => [p.text, p.runId])).toEqual([["둘째 글", RUN_2]]);
  });

  it("sends control calls of a held run with that run's id", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    const getChannel = { callTool: { name: "get_channel", input: { channelId: RUN_1 } } };
    fake.script(
      script.init(),
      ...shellStarted(),
      getChannel,
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { waitInput: true },
      script.init(),
      getChannel,
      ...script.textTurn("msg_2", ["둘째 답"]),
      { waitInput: true },
    );
    const b1 = createFakeBridge();
    const b2 = createFakeBridge();
    await start(runSpec(), b1).done;
    await start(spec2(), b2).done;
    expect(b1.controls.map((c) => [c.tool, c.runId])).toEqual([["get_channel", RUN_1]]);
    expect(b2.controls.map((c) => [c.tool, c.runId])).toEqual([["get_channel", RUN_2]]);
  });

  it("keeps alwaysAllowed per run", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    const ask = (id: string) => ({
      askPermission: { toolName: "Bash", input: { command: "npm test" }, toolUseID: id },
    });
    fake.script(
      script.init(),
      ...shellStarted(),
      ask("t1"),
      ask("t2"), // 같은 런 — 「항상 허용」으로 카드 없이
      ...script.textTurn("msg_1", ["첫째"]),
      { waitInput: true },
      script.init(),
      ask("t3"), // 다음 런 — 다시 묻는다
      ...script.textTurn("msg_2", ["둘째"]),
      { waitInput: true },
    );
    const b1 = createFakeBridge();
    const first = start(runSpec(), b1);
    await b1.decide("t1", { decision: "allow-always" });
    await first.done;
    expect(b1.requested.map((r) => r.providerApprovalId)).toEqual(["t1"]);
    const b2 = createFakeBridge();
    const second = start(spec2(), b2);
    await b2.decide("t3", { decision: "allow-once" });
    await second.done;
    expect(b2.requested.map((r) => [r.providerApprovalId, r.runId])).toEqual([["t3", RUN_2]]);
  });

  it("keeps an allow-always with CLI suggestions inside the run — no session rule reaches the CLI", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    const suggestions = [
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "npm test:*" }],
        behavior: "allow",
        destination: "localSettings",
      },
    ] as never;
    fake.script(
      script.init(),
      ...shellStarted(),
      { askPermission: { toolName: "Bash", input: { command: "npm test" }, toolUseID: "t1", suggestions } },
      ...script.textTurn("msg_1", ["첫째"]),
      { waitInput: true },
    );
    const b1 = createFakeBridge();
    const first = start(runSpec(), b1);
    await b1.decide("t1", { decision: "allow-always" });
    await first.done;
    expect(fake.calls[0]!.permissions[0]).toEqual({
      behavior: "allow",
      updatedInput: { command: "npm test" },
    });
  });

  it("sends an allow-always to the cli as before when the server does not announce support", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake, { ...hooksSpy(), canHold: () => false });
    const suggestions = [
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "npm test:*" }],
        behavior: "allow",
        destination: "localSettings",
      },
    ] as never;
    fake.script(
      script.init(),
      ...shellStarted(),
      { askPermission: { toolName: "Bash", input: { command: "npm test" }, toolUseID: "t1", suggestions } },
      ...script.textTurn("msg_1", ["첫째"]),
      { waitInput: true },
    );
    const b1 = createFakeBridge();
    const first = start(runSpec(), b1);
    await b1.decide("t1", { decision: "allow-always" });
    await first.done;
    expect(fake.calls[0]!.permissions[0]).toMatchObject({
      behavior: "allow",
      updatedPermissions: [{ type: "addRules", destination: "session" }],
    });
  });

  it("interrupt on a held process stops only the turn", async () => {
    const fake = createFakeSdk();
    const { start, driver } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { waitInput: true },
      script.init(),
      { waitInterrupt: [script.errorResult("error_during_execution", ["[ede_diagnostic] interrupted"])] },
      { waitInput: true },
    );
    await start(runSpec()).done;
    const second = start(spec2());
    await until(() => fake.calls[0]!.prompts.length === 2);
    second.controller.abort();
    await second.done;
    await new Promise((r) => setTimeout(r, 60)); // 닫는 유예(30ms)가 지나도
    const call = fake.calls[0]!;
    expect(call.interrupts).toBe(1);
    expect(call.closes).toBe(0);
    expect(finals(second.emitted)).toMatchObject([{ final: { text: "", stopReason: "aborted" } }]);
    expect(driver.background?.held()).toMatchObject([{ tasks: [{ taskId: "b1" }] }]);
    driver.background?.release(runSpec().start.deliver.sessionKey);
  });

  it("applies setModel and setPermissionMode before the next turn", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["첫째"]),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_2", ["둘째"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    const second = start(spec2({ model: "opus", permissionMode: "acceptEdits", effort: "high" }));
    await second.done;
    const call = fake.calls[0]!;
    expect(call.controls).toEqual([
      { method: "setModel", arg: "opus" },
      { method: "setPermissionMode", arg: "acceptEdits" },
      { method: "applyFlagSettings", arg: { effortLevel: "high" } },
    ]);
    expect(call.controlsAtPrompt).toEqual([0, 3]);
    // 바꿀 수 있는 것만 바뀌었으면 표시 이벤트가 없다
    expect(second.emitted.some((e) => e.kind === "event" && e.event.type === "CUSTOM")).toBe(false);
  });

  it("emits dodok.held_settings when channel rules differ", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["첫째"]),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_2", ["둘째"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    const base = spec2();
    const second = start({
      ...base,
      disallowedTools: ["WebFetch", "WebSearch"],
      start: { ...base.start, channelRulesAppend: "# dodok channel settings\n새 규칙" },
    });
    await second.done;
    expect(second.emitted.find((e) => e.kind === "event" && e.event.type === "CUSTOM")).toEqual({
      kind: "event",
      event: {
        type: "CUSTOM",
        runId: RUN_2,
        name: HELD_SETTINGS_EVENT,
        value: { fields: ["channelRulesAppend", "disallowedTools"] },
      },
    });
  });

  it("turning outside-workdir access on for a held process only marks it held — the old process keeps asking", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["첫째"]),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_2", ["둘째"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    const second = start({ ...spec2(), allowOutsideWorkdir: true });
    await second.done;
    expect(fake.calls).toHaveLength(1);
    expect(second.emitted.find((e) => e.kind === "event" && e.event.type === "CUSTOM")).toMatchObject({
      event: { name: HELD_SETTINGS_EVENT, value: { fields: ["allowOutsideWorkdir"] } },
    });
  });

  it("turning outside-workdir access off releases a held process that had it — a new process opens without it", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(script.init(), ...shellStarted(), ...script.textTurn("msg_1", ["첫째"]), { waitInput: true });
    fake.script(script.init(), ...script.textTurn("msg_2", ["좁힌 뒤"]));
    await start(runSpec({ allowOutsideWorkdir: true })).done;
    expect(fake.calls[0]!.options.additionalDirectories).toEqual(["/"]);
    const second = start(spec2());
    await second.done;
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]!.finished).toBe(true);
    expect(fake.calls[1]!.options).not.toHaveProperty("additionalDirectories");
    expect(finals(second.emitted)).toMatchObject([{ final: { text: "좁힌 뒤" } }]);
  });

  it("a reset session (new session id) releases the held process and opens a new one", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(script.init(), ...shellStarted(), ...script.textTurn("msg_1", ["첫째"]), { waitInput: true });
    fake.script(script.init(), ...script.textTurn("msg_3", ["새 세션"]));
    await start(runSpec()).done;
    const third = start(runSpec({ runId: RUN_3, sessionId: "0192f000-0000-4000-8000-00000000e002" }));
    await third.done;
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]!.finished).toBe(true);
    expect(finals(third.emitted)).toMatchObject([{ final: { text: "새 세션" } }]);
  });

  it("charges a held turn the difference of the process total", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["첫째"], "첫째", { total_cost_usd: 0.5 }),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_2", ["둘째"], "둘째", { total_cost_usd: 0.75 }),
      { waitInput: true },
    );
    const first = start(runSpec());
    await first.done;
    const second = start(spec2());
    await second.done;
    expect(finals(first.emitted)[0]).toMatchObject({ final: { costUsd: 0.5 } });
    expect(finals(second.emitted)[0]).toMatchObject({ final: { costUsd: 0.25 } });
  });

  it("a held run aborted while loading images gives the turn back to the next run", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["첫째"]),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_3", ["셋째 답"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    // 둘째 런 — 이미지를 받는 사이 중지된다(붙든 프로세스의 자리를 쥔 뒤)
    const imageId = "0192f000-0000-7000-8000-0000000000f1";
    const bridge = createFakeBridge();
    let downloading = false;
    bridge.http.download = (_id, opts) =>
      new Promise((_resolve, reject) => {
        downloading = true;
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    const base = spec2();
    const withImage: ClaudeRunSpec = {
      ...base,
      start: {
        ...base.start,
        deliver: {
          ...base.start.deliver,
          message: {
            ...base.start.deliver.message,
            attachments: [
              {
                id: imageId,
                kind: "image",
                url: `artifact://${imageId}`,
                name: "a.png",
                mime: "image/png",
                size: 3,
              },
            ],
          },
        },
      },
    };
    const second = start(withImage, bridge);
    await until(() => downloading);
    second.controller.abort();
    await second.done;
    expect(finals(second.emitted)).toMatchObject([{ final: { stopReason: "aborted" } }]);
    // 셋째 런은 같은 프로세스의 다음 턴으로 끝난다 — 둘째 런이 자리를 놓지 않으면 whenIdle 에서 영영 기다린다
    const third = start(runSpec({ runId: RUN_3 }));
    let settled = false;
    void third.done.then(() => (settled = true));
    await until(() => settled, 1500);
    expect(fake.calls).toHaveLength(1);
    expect(finals(third.emitted)).toMatchObject([{ final: { text: "셋째 답" } }]);
  });
});

const FOLLOW = "0192f000-0000-7000-8000-00000000f001";
const FOLLOW_2 = "0192f000-0000-7000-8000-00000000f002";
const followupOk =
  (runId = FOLLOW): BackgroundHooks["requestFollowup"] =>
  async () => ({
    ok: true,
    runId,
    deliver: {
      ...runSpec().start.deliver,
      kind: "background",
      runId,
      threadId: "0192f000-0000-7000-8000-00000000b009",
    },
  });
const shellDone = (id = "b1"): ScriptStep[] => [
  script.taskUpdated(id, { status: "completed" }),
  script.taskNotification(id, "completed"),
  script.tasksChanged([]),
];

describe("세션 프로세스 — 스스로 연 턴·한 번에 한 턴·끄기(백그라운드 작업 스펙 5.3)", () => {
  it("opens a follow-up run when the cli opens a turn on its own", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      ...shellDone(),
      script.init(),
      ...script.textTurn("msg_f", ["다 끝났어요"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    const call = fake.calls[0]!;
    await until(() => call.finished);
    expect(hooks.followups).toEqual([
      { sessionKey: runSpec().start.deliver.sessionKey, originRunId: RUN_1, taskIds: ["b1"] },
    ]);
    const run = hooks.followupRuns.get(FOLLOW)!;
    expect(finals(run.emitted)).toMatchObject([{ final: { text: "다 끝났어요" } }]);
    expect(run.emitted.filter((e) => e.kind === "event").length).toBeGreaterThan(0);
    expect(run.emitted.every((e) => e.kind !== "event" || e.event.runId === FOLLOW)).toBe(true);
    expect(run.closed).toBe(true);
    // 작업이 비어 추가 응답 뒤 닫았다
    expect(call.inputClosed).toBe(true);
    expect(call.prompts).toHaveLength(1);
  });

  it.each([
    [true, "/etc/hosts"],
    [false, "<작업 디렉터리 밖>"],
  ])("a follow-up run keeps the outside-workdir setting of the last run — %s", async (on, text) => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      ...shellDone(),
      script.init(),
      ...script.textTurn("msg_f", ["/etc/hosts"]),
      { waitInput: true },
    );
    await start(runSpec({ allowOutsideWorkdir: on })).done;
    await until(() => fake.calls[0]!.finished);
    expect(finals(hooks.followupRuns.get(FOLLOW)!.emitted)).toMatchObject([{ final: { text } }]);
  });

  it("sends control calls of a follow-up turn with the follow-up run id", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      ...shellDone(),
      script.init(),
      // 모델이 도구를 부르기까지의 시간 — 그 사이 서버가 추가 응답 런을 받아 준다
      { sleep: 20 },
      { callTool: { name: "get_channel", input: { channelId: RUN_1 } } },
      ...script.textTurn("msg_f", ["다 끝났어요"]),
      { waitInput: true },
    );
    const b1 = createFakeBridge();
    await start(runSpec(), b1).done;
    await until(() => fake.calls[0]!.finished);
    expect(b1.controls).toEqual([]);
    const run = hooks.followupRuns.get(FOLLOW)!;
    expect(run.bridge.controls.map((c) => [c.tool, c.runId])).toEqual([["get_channel", FOLLOW]]);
  });

  it("a dodok tool call before the followup ack waits and uses the new run", async () => {
    const fake = createFakeSdk();
    // 서버의 답을 붙잡아 둔다 — 그 사이 CLI 가 dodok 도구를 부른다
    let ack!: () => void;
    const gate = new Promise<void>((r) => (ack = r));
    const ok = followupOk();
    const hooks = hooksSpy(async (req) => {
      await gate;
      return ok(req);
    });
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      ...shellDone(),
      script.init(),
      { callTool: { name: "post", input: { text: "끝났어요" } } },
      { callTool: { name: "get_channel", input: { channelId: RUN_1 } } },
      { askPermission: { toolName: "Bash", input: { command: "npm test" }, toolUseID: "f1" } },
      ...script.textTurn("msg_f", ["다 끝났어요"]),
      { waitInput: true },
    );
    const b1 = createFakeBridge();
    await start(runSpec(), b1).done;
    await until(() => hooks.followups.length === 1);
    // 답 전 — 앞 런으로 아무것도 나가지 않았고 도구는 기다린다
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.calls[0]!.toolResults).toEqual([]);
    expect(b1.posts).toEqual([]);
    ack();
    await until(() => hooks.followupRuns.get(FOLLOW)?.bridge.requested.length === 1);
    const run = hooks.followupRuns.get(FOLLOW)!;
    await run.bridge.decide("f1", { decision: "allow-once" });
    await until(() => fake.calls[0]!.finished);
    expect(b1.posts).toEqual([]);
    expect(b1.controls).toEqual([]);
    expect(b1.requested).toEqual([]);
    expect(run.bridge.posts.map((p) => [p.text, p.runId])).toEqual([["끝났어요", FOLLOW]]);
    expect(run.bridge.controls.map((c) => [c.tool, c.runId])).toEqual([["get_channel", FOLLOW]]);
    expect(run.bridge.requested.map((r) => [r.providerApprovalId, r.runId])).toEqual([["f1", FOLLOW]]);
    expect(finals(run.emitted)).toMatchObject([{ final: { text: "다 끝났어요" } }]);
  });

  it("a dodok tool call is refused when the followup is rejected", async () => {
    const fake = createFakeSdk();
    let ack!: () => void;
    const gate = new Promise<void>((r) => (ack = r));
    const hooks = hooksSpy(async () => {
      await gate;
      return { ok: false, reason: "closed" };
    });
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      ...shellDone(),
      script.init(),
      { callTool: { name: "post", input: { text: "끝났어요" } } },
      { callTool: { name: "get_channel", input: { channelId: RUN_1 } } },
      { askPermission: { toolName: "Bash", input: { command: "npm test" }, toolUseID: "f1" } },
      { waitInterrupt: [script.errorResult("error_during_execution", ["[ede_diagnostic] interrupted"])] },
      { waitInput: true },
    );
    const b1 = createFakeBridge();
    await start(runSpec(), b1).done;
    await until(() => hooks.followups.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.calls[0]!.toolResults).toEqual([]);
    ack();
    const call = fake.calls[0]!;
    await until(() => call.finished);
    expect(b1.posts).toEqual([]);
    expect(b1.controls).toEqual([]);
    expect(b1.requested).toEqual([]);
    expect(call.toolResults).toHaveLength(2);
    for (const r of call.toolResults) {
      expect(r).toMatchObject({ isError: true });
      expect(JSON.stringify(r)).toContain(FOLLOWUP_UNBOUND_MESSAGE);
    }
    expect(call.permissions).toEqual([{ behavior: "deny", message: FOLLOWUP_UNBOUND_MESSAGE }]);
    expect(hooks.followupRuns.size).toBe(0);
  });

  it("interrupts a follow-up turn when the followup request fails", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(async () => ({ ok: false, reason: "closed" }));
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      ...shellDone(),
      script.init(),
      script.messageStart("msg_f"),
      { waitInterrupt: [script.errorResult("error_during_execution", ["[ede_diagnostic] interrupted"])] },
      { waitInput: true },
    );
    await start(runSpec()).done;
    const call = fake.calls[0]!;
    await until(() => call.finished);
    expect(call.interrupts).toBe(1);
    expect(hooks.followupRuns.size).toBe(0);
    expect(hooks.followups).toHaveLength(1);
  });

  it("queues a human prompt behind a self-opened turn", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...shellStarted("b2"),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      script.taskNotification("b1", "completed"),
      script.tasksChanged([{ task_id: "b2", task_type: "local_bash", description: "pnpm dev" }]),
      script.init(),
      { sleep: 60 },
      ...script.textTurn("msg_f", ["b1 끝"]),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_2", ["둘째"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    await until(() => hooks.followups.length === 1);
    const second = start(spec2());
    await second.done;
    expect(finals(hooks.followupRuns.get(FOLLOW)!.emitted)).toMatchObject([{ final: { text: "b1 끝" } }]);
    expect(finals(second.emitted)).toMatchObject([{ final: { text: "둘째" } }]);
    expect(hooks.order).toEqual([
      [RUN_1, "띄웠어요"],
      [FOLLOW, "b1 끝"],
      [RUN_2, "둘째"],
    ]);
    expect(fake.calls).toHaveLength(1);
  });

  it("waits again when the cli opens a turn while the held run changes settings", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    // setModel 을 붙잡아 두고 그 사이 CLI 가 스스로 턴을 열게 한다. 턴을 여는 때는 시험이 stopTask("go") 로 고른다
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((r) => (releaseModel = r));
    let modelCalled = false;
    let q: SdkQuery | undefined;
    const query = fake.query;
    fake.query = (args) => {
      const made = query(args);
      const setModel = made.setModel.bind(made);
      made.setModel = async (model) => {
        modelCalled = true;
        await modelGate;
        return setModel(model);
      };
      q = made;
      return made;
    };
    fake.script(
      script.init(),
      ...shellStarted(),
      ...shellStarted("b2"),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      {
        waitStopTask: "go",
        emit: [
          script.taskNotification("b1", "completed"),
          script.tasksChanged([{ task_id: "b2", task_type: "local_bash", description: "pnpm dev" }]),
          script.init(),
        ],
      },
      { sleep: 80 },
      ...script.textTurn("msg_f", ["b1 끝"]),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_2", ["둘째"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    // 둘째 런은 모델이 달라 setModel 에서 멈춘다 — 그 사이 b1 이 끝나 CLI 가 스스로 턴을 연다
    const second = start(spec2({ model: "claude-other" }));
    await until(() => modelCalled);
    await q!.stopTask("go");
    await until(() => hooks.followups.length === 1);
    releaseModel();
    await second.done;
    expect(finals(hooks.followupRuns.get(FOLLOW)!.emitted)).toMatchObject([{ final: { text: "b1 끝" } }]);
    expect(finals(second.emitted)).toMatchObject([{ final: { text: "둘째" } }]);
    expect(hooks.order).toEqual([
      [RUN_1, "띄웠어요"],
      [FOLLOW, "b1 끝"],
      [RUN_2, "둘째"],
    ]);
  });

  it("a queued human run aborted while waiting closes without a prompt", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start, driver } = runner(fake, hooks);
    let releaseFollowup = () => {};
    const aborted = new Promise<void>((resolve) => (releaseFollowup = resolve));
    fake.script(
      script.init(),
      ...shellStarted(),
      ...shellStarted("b2"),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      script.taskNotification("b1", "completed"),
      script.tasksChanged([{ task_id: "b2", task_type: "local_bash", description: "pnpm dev" }]),
      script.init(),
      { waitFor: aborted },
      ...script.textTurn("msg_f", ["b1 끝"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    await until(() => hooks.followups.length === 1);
    const second = start(spec2());
    await new Promise((r) => setTimeout(r, 10));
    second.controller.abort();
    await second.done;
    releaseFollowup();
    expect(finals(second.emitted)).toMatchObject([{ final: { text: "", stopReason: "aborted" } }]);
    await until(() => finals(hooks.followupRuns.get(FOLLOW)?.emitted ?? []).length === 1);
    expect(fake.calls[0]!.prompts).toHaveLength(1);
    driver.background?.release(runSpec().start.deliver.sessionKey);
  });

  it("stopTask on a shell removes it without a follow-up", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start, driver } = runner(fake, hooks);
    fake.script(script.init(), ...shellStarted(), ...script.textTurn("msg_1", ["띄웠어요"]), {
      waitStopTask: "b1",
      emit: shellStopped(),
    });
    await start(runSpec()).done;
    const key = runSpec().start.deliver.sessionKey;
    expect(await driver.background?.stopTask(key, "nope")).toBe(false);
    expect(await driver.background?.stopTask("agent:x:dodok:channel:y", "b1")).toBe(false);
    expect(await driver.background?.stopTask(key, "b1")).toBe(true);
    const call = fake.calls[0]!;
    await until(() => call.finished);
    expect(call.controls).toEqual([{ method: "stopTask", arg: "b1" }]);
    expect(hooks.followups).toEqual([]);
    expect(hooks.tasksLog.at(-1)).toEqual([key, []]);
    expect(driver.background?.held()).toEqual([]);
  });

  it("adds a stopped-by-person note to the next human prompt of that session", async () => {
    const fake = createFakeSdk();
    const { start, driver } = runner(fake);
    fake.script(script.init(), ...shellStarted(), ...script.textTurn("msg_1", ["띄웠어요"]), {
      waitStopTask: "b1",
      emit: shellStopped(),
    });
    await start(runSpec()).done;
    const key = runSpec().start.deliver.sessionKey;
    expect(await driver.background?.stopTask(key, "b1")).toBe(true);
    await until(() => fake.calls[0]!.finished);
    // 프로세스는 닫혔다 — 다음 런은 새 프로세스(resume)로 열려도 그 줄을 받는다
    fake.script(script.init(), ...script.textTurn("msg_2", ["둘째"]));
    await start(spec2()).done;
    expect(fake.calls).toHaveLength(2);
    expect(promptText(fake.calls[0]!.prompts[0]!)).not.toContain("「종료」로 끈");
    expect(promptText(fake.calls[1]!.prompts[0]!)).toContain(`\n${stoppedByPersonNote(["pnpm dev"])}`);
    expect(stoppedByPersonNote(["pnpm dev", "훑기"])).toBe(
      "사람이 화면에서 「종료」로 끈 백그라운드 작업: pnpm dev, 훑기. 그 작업의 꺼짐 알림에는 따로 답하지 않는다.",
    );
  });

  it("does not add the note for tasks that ended on their own", async () => {
    const fake = createFakeSdk();
    const { start } = runner(fake);
    // 하나는 스스로 끝나고 하나는 CLI 가 껐다(사람의 「종료」가 아니다)
    fake.script(
      script.init(),
      script.tasksChanged([
        { task_id: "b1", task_type: "local_bash", description: "pnpm dev" },
        { task_id: "b2", task_type: "local_bash", description: "pnpm test" },
      ]),
      script.taskStarted("b1", { description: "pnpm dev" }),
      script.taskStarted("b2", { description: "pnpm test" }),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      script.taskUpdated("b1", { status: "completed" }),
      script.taskNotification("b1", "completed"),
      script.tasksChanged([{ task_id: "b2", task_type: "local_bash", description: "pnpm test" }]),
      ...shellStopped("b2"),
    );
    await start(runSpec()).done;
    await until(() => fake.calls[0]!.finished);
    fake.script(script.init(), ...script.textTurn("msg_2", ["둘째"]));
    await start(spec2()).done;
    expect(fake.calls).toHaveLength(2);
    expect(promptText(fake.calls[1]!.prompts[0]!)).not.toContain("「종료」로 끈");
  });

  it("adds the note once", async () => {
    const fake = createFakeSdk();
    const { start, driver, hooks } = runner(fake);
    fake.script(
      script.init(),
      script.tasksChanged([
        { task_id: "b1", task_type: "local_bash", description: "pnpm dev" },
        { task_id: "b2", task_type: "local_bash", description: "pnpm test" },
      ]),
      script.taskStarted("b1", { description: "pnpm dev" }),
      script.taskStarted("b2", { description: "pnpm test" }),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      {
        waitStopTask: "b1",
        emit: [
          script.taskUpdated("b1", { status: "killed" }),
          script.taskNotification("b1", "stopped"),
          script.tasksChanged([{ task_id: "b2", task_type: "local_bash", description: "pnpm test" }]),
        ],
      },
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_2", ["둘째"]),
      { waitInput: true },
      script.init(),
      ...script.textTurn("msg_3", ["셋째"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    const key = runSpec().start.deliver.sessionKey;
    expect(await driver.background?.stopTask(key, "b1")).toBe(true);
    await until(() => hooks.tasksLog.at(-1)?.[1].length === 1);
    // b2 가 남아 같은 프로세스에 이어 넣는다 — 둘째 런에만 붙는다
    await start(spec2()).done;
    await start({ ...runSpec({ runId: RUN_3 }) }).done;
    const prompts = fake.calls[0]!.prompts.map(promptText);
    expect(fake.calls).toHaveLength(1);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain(stoppedByPersonNote(["pnpm dev"]));
    expect(prompts[2]).not.toContain("「종료」로 끈");
    driver.background?.release(key);
  });

  it("release closes the process and clears tasks", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start, driver } = runner(fake, hooks);
    fake.script(script.init(), ...shellStarted(), ...script.textTurn("msg_1", ["띄웠어요"]), {
      waitInput: true,
    });
    await start(runSpec()).done;
    const key = runSpec().start.deliver.sessionKey;
    driver.background?.release(key);
    const call = fake.calls[0]!;
    await until(() => call.finished);
    expect(call.inputClosed).toBe(true);
    expect(hooks.heldLog).toEqual([
      [key, true],
      [key, false],
    ]);
    expect(hooks.tasksLog.at(-1)).toEqual([key, []]);
    expect(driver.background?.held()).toEqual([]);
    expect(hooks.followups).toEqual([]);
  });

  it("uses the origin of the first notification when two runs finish together", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk(FOLLOW_2));
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted("b1"),
      ...script.textTurn("msg_1", ["첫째"]),
      { waitInput: true },
      script.init(),
      script.tasksChanged([
        { task_id: "b1", task_type: "local_bash", description: "pnpm dev" },
        { task_id: "b2", task_type: "local_bash", description: "pnpm test" },
      ]),
      script.taskStarted("b2", { description: "pnpm test" }),
      ...script.textTurn("msg_2", ["둘째"]),
      { sleep: 10 },
      script.taskNotification("b1", "completed"),
      script.taskNotification("b2", "completed"),
      script.tasksChanged([]),
      script.init(),
      ...script.textTurn("msg_f", ["둘 다 끝"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    await start(spec2()).done;
    const call = fake.calls[0]!;
    await until(() => call.finished);
    expect(hooks.followups).toEqual([
      { sessionKey: runSpec().start.deliver.sessionKey, originRunId: RUN_1, taskIds: ["b1", "b2"] },
    ]);
    expect(finals(hooks.followupRuns.get(FOLLOW_2)!.emitted)).toMatchObject([
      { final: { text: "둘 다 끝" } },
    ]);
  });
});

describe("세션 프로세스 — 답을 쓰는 사이에 끝난 작업", () => {
  /** 2.1.291 까지는 「작업 없음」이 끝 알림보다 먼저 온다 */
  const doneOldOrder = (id = "b1"): ScriptStep[] => [
    script.tasksChanged([]),
    script.taskUpdated(id, { status: "completed" }),
    script.taskNotification(id, "completed"),
  ];
  const KEY = runSpec().start.deliver.sessionKey;
  const emptyResult = () => script.success("", { num_turns: 0 });

  it.each([
    ["새 차례", shellDone],
    ["옛 차례", doneOldOrder],
  ])("답이 끝나자마자 CLI 가 스스로 연 턴을 추가 응답으로 받는다 — %s", async (_name, done) => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...done(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      script.init(),
      ...script.textTurn("msg_f", ["다 끝났어요"]),
      { waitInput: true },
    );
    const first = start(runSpec());
    await first.done;
    await until(() => fake.calls[0]!.finished);
    expect(hooks.order).toEqual([
      [RUN_1, "띄웠어요"],
      [FOLLOW, "다 끝났어요"],
    ]);
    expect(finals(first.emitted)).toHaveLength(1);
    expect(hooks.followups).toEqual([{ sessionKey: KEY, originRunId: RUN_1, taskIds: ["b1"] }]);
    expect(hooks.heldLog).toEqual([
      [KEY, true],
      [KEY, false],
    ]);
  });

  it("쉬는 동안 「작업 없음」이 먼저 와도 끝 알림을 기다린다", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    const [empty, ...rest] = doneOldOrder();
    fake.script(
      script.init(),
      ...shellStarted(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      empty!,
      { sleep: 60 },
      ...rest,
      script.init(),
      ...script.textTurn("msg_f", ["다 끝났어요"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    await until(() => fake.calls[0]!.finished);
    expect(hooks.order.at(-1)).toEqual([FOLLOW, "다 끝났어요"]);
  });

  it("알림 뒤에 도구 결과가 왔으면 그 턴의 답이 이미 알림을 읽었다 — 기다리지 않고 닫는다", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...shellDone(),
      script.toolResult("toolu_1", "ok"),
      ...script.textTurn("msg_1", ["다 읽었어요"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    await until(() => fake.calls[0]!.finished);
    expect(hooks.heldLog).toEqual([]);
    expect(hooks.followups).toEqual([]);
  });

  it("여럿이 끝나면 추가 응답 하나다 — CLI 가 먼저 내는 빈 result 는 답이 아니다", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted("b1"),
      ...shellStarted("b2"),
      ...shellDone("b1"),
      ...shellDone("b2"),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      script.init(),
      emptyResult(),
      script.init(),
      ...script.textTurn("msg_f", ["둘 다 끝"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    await until(() => fake.calls[0]!.finished);
    expect(hooks.followups).toEqual([{ sessionKey: KEY, originRunId: RUN_1, taskIds: ["b1", "b2"] }]);
    expect(hooks.order).toEqual([
      [RUN_1, "띄웠어요"],
      [FOLLOW, "둘 다 끝"],
    ]);
  });

  it("추가 응답을 쓰는 사이에 또 끝나면 그 뒤에 하나 더 받는다", async () => {
    const fake = createFakeSdk();
    const runIds = [FOLLOW, FOLLOW_2];
    const hooks = hooksSpy(async (req) => followupOk(runIds.shift())(req));
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted("b1"),
      ...shellStarted("b2"),
      script.taskNotification("b1", "completed"),
      script.tasksChanged([{ task_id: "b2", task_type: "local_bash", description: "pnpm dev" }]),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      script.init(),
      ...shellDone("b2"),
      ...script.textTurn("msg_f", ["b1 끝"]),
      script.init(),
      ...script.textTurn("msg_g", ["b2 끝"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    await until(() => fake.calls[0]!.finished);
    expect(hooks.followups.map((f) => f.taskIds)).toEqual([["b1"], ["b2"]]);
    expect(hooks.order).toEqual([
      [RUN_1, "띄웠어요"],
      [FOLLOW, "b1 끝"],
      [FOLLOW_2, "b2 끝"],
    ]);
  });

  it("그 사이에 온 사람의 글은 추가 응답 뒤에 넣는다 — 답이 뒤바뀌지 않는다", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      ...shellStarted(),
      ...shellDone(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 40 },
      script.init(),
      ...script.textTurn("msg_f", ["다 끝났어요"]),
      { waitInput: true },
    );
    // 남은 작업이 없으니 추가 응답 뒤에 프로세스를 닫고, 사람의 글은 새로 연다
    fake.script(script.init(), ...script.textTurn("msg_2", ["둘째"]), { waitInput: true });
    await start(runSpec()).done;
    await start(spec2()).done;
    expect(hooks.order).toEqual([
      [RUN_1, "띄웠어요"],
      [FOLLOW, "다 끝났어요"],
      [RUN_2, "둘째"],
    ]);
    expect(fake.calls.map((c) => c.prompts.length)).toEqual([1, 1]);
  });

  it("CLI 가 턴을 열지 않으면 기다리는 시간 뒤에 닫고, 기다리던 사람의 글을 넣는다", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    const steps = [
      script.init(),
      ...shellStarted(),
      ...shellDone(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
    ];
    fake.script(...steps, { waitInput: true });
    await start(runSpec()).done;
    expect(hooks.heldLog).toEqual([[KEY, true]]);
    await until(() => fake.calls[0]!.finished);
    expect(hooks.heldLog.at(-1)).toEqual([KEY, false]);
    expect(hooks.followups).toEqual([]);
    fake.script(...steps, { waitInput: true }, script.init(), ...script.textTurn("msg_2", ["둘째"]), {
      waitInput: true,
    });
    await start(runSpec()).done;
    const second = start(spec2());
    await second.done;
    expect(finals(second.emitted)).toMatchObject([{ final: { text: "둘째" } }]);
  });

  it("중지한 실행 뒤에는 이어서 답하지 않는다", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    fake.script(script.init(), ...shellStarted(), ...shellDone(), {
      waitInterrupt: [
        script.errorResult("error_during_execution", []),
        script.init(),
        ...script.textTurn("msg_f", ["다 끝났어요"]),
      ],
    });
    const first = start(runSpec());
    await until(() => hooks.tasksLog.at(-1)?.[1].length === 0 && hooks.tasksLog.length > 1);
    first.controller.abort();
    await first.done;
    await until(() => fake.calls[0]!.finished);
    expect(finals(first.emitted)).toMatchObject([{ final: { text: "", stopReason: "aborted" } }]);
    expect(hooks.followups).toEqual([]);
  });

  it("끝난 실행의 사용량을 묻는 사이에 부른 도구도 추가 응답의 것이다", async () => {
    const fake = createFakeSdk();
    const hooks = hooksSpy(followupOk());
    const { start } = runner(fake, hooks);
    let answer!: () => void;
    const asked = new Promise<void>((resolve) => (answer = resolve));
    const usage = fake.contextUsage;
    fake.contextUsage = async (call) => {
      if (call.contextUsageCalls.length <= 1) await asked;
      return usage(call);
    };
    fake.script(
      script.init(),
      ...shellStarted(),
      ...shellDone(),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      script.init(),
      { callTool: { name: "post", input: { text: "소식" } } },
      ...script.textTurn("msg_f", ["다 끝났어요"]),
      { waitInput: true },
    );
    const first = start(runSpec());
    setTimeout(answer, 30);
    await first.done;
    await until(() => fake.calls[0]!.finished);
    expect(first.bridge.posts).toEqual([]);
    expect(hooks.followupRuns.get(FOLLOW)!.bridge.posts).toHaveLength(1);
  });
});

describe("세션 프로세스 — 서브에이전트 활동을 훅으로(서브에이전트 보기 스펙 5.2)", () => {
  const key = runSpec().start.deliver.sessionKey;
  const background = [{ task_id: "a1", task_type: "local_agent", description: "찾기" }];
  const text = (t: string) => script.subAssistant("tu1", [{ type: "text", text: t }]);
  const texts = (log: Hooks["subagentLog"]) =>
    log.flatMap(([, o]) =>
      o.events.flatMap((e) => (e.type === "TEXT_MESSAGE_CONTENT" ? [[o.originRunId, e.delta]] : [])),
    );

  it("턴 안·턴이 끝난 뒤·다음 런이 도는 동안 모두 띄운 런의 것으로 부른다", async () => {
    const fake = createFakeSdk();
    const { start, hooks, driver } = runner(fake);
    fake.script(
      script.init(),
      script.tasksChanged(background),
      script.agentStarted("a1", "tu1", { is_backgrounded: true }),
      text("턴 안"),
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { sleep: 10 },
      text("턴 뒤"),
      { waitInput: true },
      script.init(),
      text("다음 런 중"),
      ...script.textTurn("msg_2", ["둘째 답"]),
      { waitInput: true },
    );
    const first = start(runSpec());
    await first.done;
    await until(() => texts(hooks.subagentLog).length === 2);
    const second = start(spec2());
    await second.done;
    expect(texts(hooks.subagentLog)).toEqual([
      [RUN_1, "턴 안"],
      [RUN_1, "턴 뒤"],
      [RUN_1, "다음 런 중"],
    ]);
    expect(new Set(hooks.subagentLog.map(([k]) => k))).toEqual(new Set([key]));
    // 런의 sink 로는 서브에이전트 이벤트가 나가지 않는다
    for (const run of [first, second])
      expect(JSON.stringify(run.emitted)).not.toMatch(/SUBAGENT_|subagentRunId/);
    // 작업 목록이 같은 id 를 싣는다 — changed 가 started 보다 먼저 와도
    const started = hooks.subagentLog[0]![1].events[0] as { subagentRunId: string };
    expect(hooks.tasksLog.at(-1)).toMatchObject([
      key,
      [{ taskId: "a1", subagentRunId: started.subagentRunId }],
    ]);
    expect(fake.calls[0]!.options.forwardSubagentText).toBe(true);
    driver.background?.release(key);
    await until(() => fake.calls[0]!.finished);
  });

  it("기능이 꺼졌으면 부르지 않고, 지금처럼 시작·끝 줄만 런의 이벤트로 낸다", async () => {
    const fake = createFakeSdk();
    const hooks = { ...hooksSpy(), subagentEventsEnabled: () => false };
    const { start } = runner(fake, hooks);
    fake.script(
      script.init(),
      script.agentStarted("a1", "tu1"),
      text("속"),
      script.taskNotification("a1", "completed"),
      ...script.textTurn("msg_1", ["답"]),
    );
    const run = start(runSpec());
    await run.done;
    expect(hooks.subagentLog).toEqual([]);
    const events = run.emitted.flatMap((e) => (e.kind === "event" ? [e.event] : []));
    expect(events.filter((e) => e.type.startsWith("SUBAGENT_"))).toMatchObject([
      { type: "SUBAGENT_STARTED", name: "Explore", label: "Explore" },
      { type: "SUBAGENT_FINISHED" },
    ]);
    expect(JSON.stringify(events)).not.toContain("속");
    expect(fake.calls[0]!.options).not.toHaveProperty("forwardSubagentText");
  });

  const running = [
    script.init(),
    script.tasksChanged(background),
    script.agentStarted("a1", "tu1", { is_backgrounded: true }),
  ];
  const ends = (log: Hooks["subagentLog"]) =>
    log.flatMap(([, o]) =>
      o.events.filter((e) => e.type === "SUBAGENT_ERROR" || e.type === "SUBAGENT_FINISHED"),
    );
  const exited = {
    type: "SUBAGENT_ERROR",
    runId: RUN_1,
    message: "세션이 끝나 서브에이전트가 중지되었습니다",
    code: "process_exited",
  };

  it.each<[string, ScriptStep[], boolean]>([
    ["놓기", [{ waitInput: true }], true],
    ["놓았는데 유예 뒤 강제로 닫기", [{ hang: true }], true],
    ["붙든 CLI 가 스스로 끝남", [{ sleep: 10 }, { exit: true }], false],
    ["붙든 CLI 가 오류로 끝남", [{ sleep: 10 }, { throw: new Error("exit 1") }], false],
  ])("프로세스가 끝나면 열린 서브에이전트를 닫는다 — %s", async (_name, tail, release) => {
    const fake = createFakeSdk();
    const { start, hooks, driver } = runner(fake);
    fake.script(...running, ...script.textTurn("msg_1", ["띄웠어요"]), ...tail);
    await start(runSpec()).done;
    if (release) driver.background?.release(key);
    await until(() => ends(hooks.subagentLog).length > 0);
    await until(() => hooks.heldLog.at(-1)?.[1] === false);
    const { subagentRunId } = hooks.subagentLog[0]![1].events[0] as { subagentRunId: string };
    expect(ends(hooks.subagentLog)).toEqual([{ ...exited, subagentRunId }]);
    expect(hooks.subagentLog.at(-1)).toMatchObject([key, { originRunId: RUN_1 }]);
  });

  it("도는 턴 중에 CLI 가 끝나면 그 런의 오류보다 먼저 닫는다 — 끝난 런이면 run.event 로 갈 수 없다", async () => {
    const fake = createFakeSdk();
    const { start, hooks } = runner(fake);
    fake.script(...running, { throw: new Error("exit 1") });
    let endsAtError: number | undefined;
    const run = start(runSpec());
    const push = run.emitted.push.bind(run.emitted);
    run.emitted.push = (...items) => {
      if (items.some((x) => x.kind === "error")) endsAtError = ends(hooks.subagentLog).length;
      return push(...items);
    };
    await run.done;
    expect(run.emitted.at(-1)).toMatchObject({ kind: "error" });
    expect(endsAtError).toBe(1);
  });

  it("다음 런이 도는 동안 띄운 중첩 작업 — 목록의 원래 실행이 이벤트의 실행과 같다", async () => {
    const fake = createFakeSdk();
    const { start, hooks, driver } = runner(fake);
    fake.script(
      ...running,
      ...script.textTurn("msg_1", ["띄웠어요"]),
      { waitInput: true },
      script.init(),
      script.subAssistant("tu1", [{ type: "tool_use", id: "tu2", name: "Agent", input: {} }]),
      // 목록이 시작보다 먼저 온다 — 그때는 아직 부모를 모른다
      script.tasksChanged([...background, { task_id: "a2", task_type: "local_agent", description: "속" }]),
      script.agentStarted("a2", "tu2", { is_backgrounded: true, spawn_depth: 2 }),
      ...script.textTurn("msg_2", ["둘째 답"]),
      { waitInput: true },
    );
    await start(runSpec()).done;
    await start(spec2()).done;
    const [, nested] = hooks.subagentLog.flatMap(([, o]) =>
      o.events.flatMap((e) => (e.type === "SUBAGENT_STARTED" ? [e] : [])),
    );
    expect(nested).toMatchObject({ runId: RUN_1, parentToolCallId: "tu2" });
    const tasks = hooks.tasksLog.at(-1)![1];
    expect(tasks).toMatchObject([
      { taskId: "a1", originRunId: RUN_1 },
      {
        taskId: "a2",
        originRunId: RUN_1,
        subagentRunId: nested!.subagentRunId,
        parentSubagentRunId: tasks[0]!.subagentRunId,
      },
    ]);
    expect(tasks[0]).not.toHaveProperty("parentSubagentRunId");
    driver.background?.release(key);
    await until(() => fake.calls[0]!.finished);
  });
});
