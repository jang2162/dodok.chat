import type { BackgroundTask } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { RUN, RUN2, runEvent, textDelta, uid } from "../../../test/fixtures";
import {
  activeWork,
  countWork,
  joinSubagentTools,
  subagentLive,
  subagentsOf,
  subagentStatus,
  toSubagentRows,
} from "./subagents";
import { toActivityRows } from "./timeline";

const [S1, S2, S3] = [uid(401), uid(402), uid(403)];
const started = (seq: number, subagentRunId: string, over: Record<string, unknown> = {}) =>
  runEvent({ type: "SUBAGENT_STARTED", seq, subagentRunId, name: "Explore", ...over });

describe("subagentsOf", () => {
  it("시작 순서로, 끝·오류·상한 표지를 반영한다", () => {
    const list = subagentsOf([
      started(1, S1, { description: "찾기", parentToolCallId: "a1", background: true }),
      started(2, S2, { parentSubagentRunId: S1, name: "Plan" }),
      started(3, S3),
      runEvent({ type: "CUSTOM", seq: 4, subagentRunId: S3, name: "dodok.subagent.truncated" }),
      runEvent({ type: "SUBAGENT_FINISHED", seq: 5, subagentRunId: S1 }),
      runEvent({ type: "SUBAGENT_ERROR", seq: 6, subagentRunId: S2, message: "터졌다", code: "failed" }),
    ]);
    expect(list).toMatchObject([
      {
        subagentRunId: S1,
        runId: RUN,
        name: "Explore",
        description: "찾기",
        parentToolCallId: "a1",
        background: true,
        state: "finished",
        truncated: false,
        legacy: false,
      },
      {
        subagentRunId: S2,
        name: "Plan",
        parentSubagentRunId: S1,
        state: "error",
        message: "터졌다",
        code: "failed",
      },
      { subagentRunId: S3, state: "running", truncated: true, background: false },
    ]);
  });

  it("label 만 있는 옛 기록은 name 으로 읽고 옛 것으로 표시한다", () => {
    const [info] = subagentsOf([
      runEvent({ type: "SUBAGENT_STARTED", seq: 1, subagentRunId: S1, label: "조사" }),
    ]);
    expect(info).toMatchObject({ name: "조사", legacy: true });
  });
});

describe("toSubagentRows", () => {
  const events = [
    started(1, S1),
    started(2, S2),
    runEvent({ type: "REASONING_MESSAGE_START", seq: 3, subagentRunId: S1, messageId: "r" }),
    runEvent({ type: "REASONING_MESSAGE_CONTENT", seq: 4, subagentRunId: S1, messageId: "r", delta: "먼저" }),
    runEvent({ type: "REASONING_MESSAGE_END", seq: 5, subagentRunId: S1, messageId: "r" }),
    runEvent({ type: "TOOL_CALL_START", seq: 6, subagentRunId: S2, toolCallId: "y1", toolCallName: "Bash" }),
    runEvent({ type: "TOOL_CALL_START", seq: 7, subagentRunId: S1, toolCallId: "x1", toolCallName: "Read" }),
    runEvent({
      type: "TOOL_CALL_RESULT",
      seq: 8,
      subagentRunId: S1,
      toolCallId: "x1",
      content: "ok",
      ok: true,
    }),
    started(9, S3, { parentSubagentRunId: S1, name: "Plan" }),
    runEvent({ type: "TEXT_MESSAGE_CONTENT", seq: 10, subagentRunId: S1, messageId: "m", delta: "확인했다" }),
    textDelta(11, "본 답"),
    runEvent({ type: "TOOL_CALL_START", seq: 12, toolCallId: "main", toolCallName: "Edit" }),
  ];

  it("그 서브에이전트의 생각·도구·중첩 시작·글만 시간 순으로 — 동시에 도는 다른 것과 본 실행의 것은 없다", () => {
    expect(toSubagentRows(events, S1)).toMatchObject([
      { kind: "reasoning", text: "먼저", state: "done" },
      { kind: "tool", name: "Read", result: "ok", ok: true },
      { kind: "subagent", subagentRunId: S3, name: "Plan", state: "started" },
      { kind: "text", text: "확인했다" },
    ]);
    expect(toSubagentRows(events, S2).map((r) => r.key)).toEqual(["tool:y1"]);
  });
});

describe("subagentStatus", () => {
  const task = (subagentRunId?: string): BackgroundTask => ({
    taskId: "t",
    kind: "subagent",
    description: "찾기",
    startedAt: "2027-01-15T08:00:00.000Z",
    originRunId: RUN,
    ...(subagentRunId && { subagentRunId }),
  });
  it.each([
    ["도는 실행에서 안 끝났으면 도는 중", { state: "running" }, true, [], "running"],
    ["끝난 실행이어도 작업 목록에 있으면 도는 중", { state: "running" }, false, [task(S1)], "running"],
    ["끝난 실행에서 목록에도 없으면 모른다", { state: "running" }, false, [], "unknown"],
    ["목록의 다른 서브에이전트는 세지 않는다", { state: "running" }, false, [task(S2), task()], "unknown"],
    ["목록에 있으면 오류가 있어도 도는 중", { state: "error", code: "failed" }, false, [task(S1)], "running"],
    ["stopped 는 중지됨", { state: "error", code: "stopped" }, true, [], "stopped"],
    ["모르는 code 는 실패", { state: "error", code: "새것" }, true, [], "failed"],
    ["끝났으면 끝난 것", { state: "finished" }, true, [], "finished"],
    ["끝을 봤으면 목록에 아직 있어도 끝난 것", { state: "finished" }, true, [task(S1)], "finished"],
  ] as const)("%s", (_why, info, runActive, tasks, expected) => {
    expect(subagentStatus({ subagentRunId: S1, ...info }, { runActive, tasks })).toBe(expected);
  });

  it("상한에 닿았거나 돌지 않으면 결과 없는 도구를 도는 중으로 그리지 않는다", () => {
    expect(subagentLive("running", false)).toBe(true);
    expect(subagentLive("running", true)).toBe(false);
    expect(subagentLive("finished", false)).toBe(false);
    expect(subagentLive("unknown", false)).toBe(false);
  });
});

describe("joinSubagentTools", () => {
  const agent = (seq: number, id = "a1") =>
    runEvent({ type: "TOOL_CALL_START", seq, toolCallId: id, toolCallName: "Agent" });
  const read = (seq: number) =>
    runEvent({ type: "TOOL_CALL_START", seq, toolCallId: "r1", toolCallName: "Read" });
  const join = (...events: ReturnType<typeof read>[]) => joinSubagentTools(toActivityRows(events));

  it("Agent 줄과 그 서브에이전트를 먼저 나온 자리의 한 줄로 — 어느 쪽이 먼저 와도 같다", () => {
    const sub = { parentToolCallId: "a1" };
    for (const rows of [
      join(agent(1), read(2), started(3, S1, sub)),
      join(started(1, S1, sub), read(2), agent(3)),
    ]) {
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ kind: "subagent", subagentRunId: S1, tool: { toolCallId: "a1" } });
      expect(rows[1]).toMatchObject({ kind: "tool", name: "Read" });
    }
  });

  it("짝이 없으면 각자 한 줄이다", () => {
    expect(join(agent(1), started(2, S1), started(3, S2, { parentToolCallId: "없음" }))).toMatchObject([
      { kind: "tool" },
      { kind: "subagent", subagentRunId: S1 },
      { kind: "subagent", subagentRunId: S2 },
    ]);
  });
});

describe("activeWork", () => {
  const task = (taskId: string, over: Partial<BackgroundTask> = {}): BackgroundTask => ({
    taskId,
    kind: "subagent",
    description: "찾기",
    startedAt: "2027-01-15T08:00:00.000Z",
    originRunId: RUN,
    ...over,
  });

  it("같은 서브에이전트가 실행과 작업 목록에 다 있으면 한 줄이고, 잘못 닫힌 기록이어도 작업이 있으면 남는다", () => {
    const events = [
      started(1, S1),
      runEvent({ type: "SUBAGENT_ERROR", seq: 2, subagentRunId: S1, message: "x", code: "runner_restarted" }),
    ];
    expect(activeWork([events], [])).toEqual([]);
    expect(activeWork([events], [task("t", { subagentRunId: S1 })])).toMatchObject([
      { subagentRunId: S1, background: true },
    ]);
  });

  it("subagentRunId 없는 작업은 같은 실행에서 이름이 맞는 하나와만 짝지어 두 번 세지 않는다", () => {
    const events = [started(1, S1), started(2, S2)];
    const items = activeWork([events], [task("t", { subagentType: "Explore" })]);
    expect(countWork(items)).toEqual({ subagent: 2, shell: 0, other: 0 });
    expect(items.filter((i) => i.subagentRunId === undefined)).toHaveLength(1);
    // 새 러너도 첫 목록에는 id 와 종류가 없다 — 설명으로 짝짓는다
    const described = [started(1, S1, { description: "조사" })];
    expect(activeWork([described], [task("t", { description: "조사" })])).toHaveLength(1);
    // 이름이 맞지 않으면 다른 것이다
    expect(activeWork([events], [task("t", { subagentType: "Plan" })])).toHaveLength(3);
  });

  it("이름이 같아도 다른 실행의 작업과는 짝짓지 않는다", () => {
    const items = activeWork([[started(1, S1)]], [task("t", { subagentType: "Explore", originRunId: RUN2 })]);
    expect(items.map((i) => i.runId).sort()).toEqual([RUN, RUN2]);
  });

  describe("중첩(스펙 S15) — 부모가 도는 동안 세지 않고, 부모가 끝났는데 아직 돌면 센다", () => {
    const ids = (...args: Parameters<typeof activeWork>) => activeWork(...args).map((i) => i.subagentRunId);
    const child = { parentSubagentRunId: S1 };
    const done = (seq: number) => runEvent({ type: "SUBAGENT_FINISHED", seq, subagentRunId: S1 });

    it("도는 실행의 전경 중첩 — 부모를 이벤트로 안다", () => {
      const events = [started(1, S1), started(2, S2, child)];
      expect(ids([events], [])).toEqual([S1]);
      expect(ids([[...events, done(3)]], [])).toEqual([S2]);
    });

    it("끝난 실행의 백그라운드 중첩 — 부모를 작업 목록의 칸으로 안다", () => {
      const nested = task("t2", { subagentRunId: S2, ...child });
      expect(ids([], [task("t1", { subagentRunId: S1 }), nested])).toEqual([S1]);
      expect(ids([], [nested])).toEqual([S2]);
    });

    it("부모는 도는 실행에, 중첩은 작업 목록에 — 칸과 이벤트 어느 쪽으로 알아도 같다", () => {
      const parent = started(1, S1);
      expect(ids([[parent]], [task("t", { subagentRunId: S2, ...child })])).toEqual([S1]);
      expect(ids([[parent, started(2, S2, child)]], [task("t", { subagentRunId: S2 })])).toEqual([S1]);
      expect(ids([[parent, done(2)]], [task("t", { subagentRunId: S2, ...child })])).toEqual([S2]);
    });
  });
});
