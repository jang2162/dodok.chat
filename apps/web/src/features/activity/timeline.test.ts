import { type Run, type RunEventType, type RunState, RUN_EVENT_TYPES } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { AGENT, CH, RUN, RUN2, runEvent, runState, textDelta, uid } from "../../../test/fixtures";
import {
  activitySummaryLabel,
  approvalOutcomeLabel,
  countRuns,
  filterRuns,
  freezeDurations,
  hasFlowingDuration,
  HELD_SETTINGS,
  isHeldSettingsEvent,
  isTimelineEvent,
  isTruncated,
  keepTimelineEvents,
  mergeRunEvents,
  mergeRuns,
  REASONING_TRUNCATED,
  reuseRows,
  runDurationMs,
  runStatusTone,
  runSummaryLabel,
  splitByOwner,
  summarizeActivity,
  summarizeRun,
  toActivityRows,
  toolNameByCallId,
  UNKNOWN_TOOL,
  withoutText,
} from "./timeline";

const APPROVAL = uid(301);
const SUB = uid(401);

describe("toActivityRows", () => {
  it("툴 호출은 시작·인자·결과·끝을 한 행으로 접는다", () => {
    const rows = toActivityRows([
      runEvent({ type: "TOOL_CALL_START", seq: 1, toolCallId: "t1", toolCallName: "Read" }),
      runEvent({ type: "TOOL_CALL_ARGS", seq: 2, toolCallId: "t1", delta: '{"path":' }),
      runEvent({ type: "TOOL_CALL_ARGS", seq: 3, toolCallId: "t1", delta: '"README.md"}' }),
      runEvent({
        type: "TOOL_CALL_RESULT",
        seq: 4,
        toolCallId: "t1",
        content: "ok",
        ok: true,
        durationMs: 12,
      }),
      runEvent({ type: "TOOL_CALL_END", seq: 5, toolCallId: "t1" }),
    ]);
    expect(rows).toEqual([
      {
        kind: "tool",
        key: "tool:t1",
        toolCallId: "t1",
        name: "Read",
        args: '{"path":"README.md"}',
        result: "ok",
        ok: true,
        durationMs: 12,
        state: "done",
      },
    ]);
  });

  it("끝나지 않은 툴은 running", () => {
    const rows = toActivityRows([
      runEvent({ type: "TOOL_CALL_START", seq: 1, toolCallId: "t1", toolCallName: "Write" }),
      runEvent({ type: "TOOL_CALL_ARGS", seq: 2, toolCallId: "t1", delta: "{}" }),
    ]);
    expect(rows).toEqual([
      { kind: "tool", key: "tool:t1", toolCallId: "t1", name: "Write", args: "{}", state: "running" },
    ]);
  });

  it("결과만 와도 끝난 것으로 본다(END 가 없는 경로)", () => {
    const rows = toActivityRows([
      runEvent({ type: "TOOL_CALL_START", seq: 1, toolCallId: "t1", toolCallName: "Read" }),
      runEvent({ type: "TOOL_CALL_RESULT", seq: 2, toolCallId: "t1", content: "boom", ok: false }),
    ]);
    expect(rows[0]).toMatchObject({ state: "done", ok: false, result: "boom" });
  });

  it("시작을 못 본 툴도 행으로 남는다(이름은 모름)", () => {
    const rows = toActivityRows([
      runEvent({ type: "TOOL_CALL_RESULT", seq: 7, toolCallId: "t9", content: "ok", ok: true }),
    ]);
    expect(rows).toEqual([
      {
        kind: "tool",
        key: "tool:t9",
        toolCallId: "t9",
        name: UNKNOWN_TOOL,
        result: "ok",
        ok: true,
        state: "done",
      },
    ]);
  });

  it("텍스트 델타는 행이 되지 않는다", () => {
    expect(
      toActivityRows([
        textDelta(1, "안녕"),
        runEvent({ type: "TEXT_MESSAGE_START", seq: 2, messageId: "m", role: "assistant" }),
        runEvent({ type: "TEXT_MESSAGE_REPLACE", seq: 3, messageId: "m", text: "다시" }),
        runEvent({ type: "TEXT_MESSAGE_END", seq: 4, messageId: "m" }),
        runEvent({ type: "RUN_QUEUED", seq: 5 }),
        runEvent({ type: "STATE_SNAPSHOT", seq: 6, snapshot: runState() }),
      ]),
    ).toEqual([]);
  });

  it("승인·단계·서브에이전트·오류는 순서대로 행이 된다", () => {
    const rows = toActivityRows([
      runEvent({ type: "STEP_STARTED", seq: 1, stepName: "계획" }),
      runEvent({ type: "TOOL_CALL_START", seq: 2, toolCallId: "t1", toolCallName: "Write" }),
      runEvent({
        type: "APPROVAL_REQUESTED",
        seq: 3,
        approvalId: APPROVAL,
        kind: "plugin",
        title: "Write 실행",
        severity: "warning",
        allowedDecisions: ["allow-once", "deny"],
        toolCallId: "t1",
        expiresAt: "2027-01-15T08:02:00.000Z",
      }),
      runEvent({ type: "SUBAGENT_STARTED", seq: 4, subagentRunId: SUB, label: "조사" }),
      runEvent({ type: "RUN_ERROR", seq: 5, message: "Gateway 연결 끊김", code: "GATEWAY" }),
      runEvent({ type: "STEP_FINISHED", seq: 6, stepName: "계획" }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["step", "tool", "approval", "subagent", "error"]);
    expect(rows[0]).toEqual({ kind: "step", key: "step:1", name: "계획", state: "finished" });
    expect(rows[2]).toMatchObject({ kind: "approval", approvalId: APPROVAL, toolCallId: "t1" });
    expect(rows[3]).toMatchObject({ kind: "subagent", name: "조사", state: "started" });
    expect(rows[4]).toEqual({ kind: "error", key: "error:5", message: "Gateway 연결 끊김" });
  });

  it("서브에이전트 오류는 그 행에 붙는다", () => {
    const rows = toActivityRows([
      runEvent({ type: "SUBAGENT_STARTED", seq: 1, subagentRunId: SUB, name: "조사" }),
      runEvent({ type: "SUBAGENT_ERROR", seq: 2, subagentRunId: SUB, message: "실패" }),
    ]);
    expect(rows).toEqual([
      {
        kind: "subagent",
        key: `subagent:${SUB}`,
        subagentRunId: SUB,
        name: "조사",
        state: "error",
        message: "실패",
      },
    ]);
  });

  const requested = (over: Record<string, unknown> = {}) =>
    runEvent({
      type: "APPROVAL_REQUESTED",
      seq: 1,
      approvalId: APPROVAL,
      kind: "plugin",
      title: "Write 실행",
      severity: "warning",
      allowedDecisions: ["allow-once", "deny"],
      expiresAt: "2027-01-15T08:02:00.000Z",
      ...over,
    });
  const resolved = (over: Record<string, unknown> = {}) =>
    runEvent({
      type: "APPROVAL_RESOLVED",
      seq: 2,
      approvalId: APPROVAL,
      decision: "allow-once",
      reason: "user",
      ...over,
    });

  it("요구와 확정은 한 승인 행으로 접힌다", () => {
    const rows = toActivityRows([requested(), resolved()]);
    expect(rows).toEqual([
      {
        kind: "approval",
        key: `approval:${APPROVAL}`,
        approvalId: APPROVAL,
        title: "Write 실행",
        decision: "allow-once",
        reason: "user",
      },
    ]);
  });

  it("툴 행과 잇는 열쇠는 승인 레코드다 — 이벤트에 toolCallId 가 없어도 이어진다(Ruling 2)", () => {
    const events = [
      runEvent({ type: "TOOL_CALL_START", seq: 1, toolCallId: "t1", toolCallName: "Write" }),
      requested({ seq: 2 }), // 실물 요구 짝 순서에서는 toolCallId 가 빈다(p2-t6 어긋남 C)
    ];
    expect(toActivityRows(events)[1]).not.toHaveProperty("toolCallId");
    const rows = toActivityRows(events, { approval: () => ({ toolCallId: "t1" }) });
    expect(rows[1]).toMatchObject({ kind: "approval", toolCallId: "t1" });
    expect(toolNameByCallId(rows).get("t1")).toBe("Write");
  });

  it("레코드가 있으면 이벤트의 toolCallId 보다 레코드를 쓴다", () => {
    const rows = toActivityRows([requested({ toolCallId: "stale" })], {
      approval: () => ({ toolCallId: "t1" }),
    });
    expect(rows[0]).toMatchObject({ toolCallId: "t1" });
  });

  it("확정만 본 승인도 행이 된다 — 제목은 레코드에서", () => {
    const rows = toActivityRows([resolved({ decision: "deny", reason: "timeout" })], {
      approval: () => ({ title: "Write 실행", toolCallId: "t1" }),
    });
    expect(rows).toEqual([
      {
        kind: "approval",
        key: `approval:${APPROVAL}`,
        approvalId: APPROVAL,
        title: "Write 실행",
        toolCallId: "t1",
        decision: "deny",
        reason: "timeout",
      },
    ]);
  });

  // Ruling 3 — 중지 때 RUN_ABORTED 와 APPROVAL_RESOLVED 의 순서는 보장되지 않는다(경주)
  it("중지 때 RUN_ABORTED 와 APPROVAL_RESOLVED 는 어느 순서로 와도 같은 행이 된다", () => {
    const abort = runEvent({ type: "RUN_ABORTED", seq: 3, by: "user" });
    const cancel = resolved({ seq: 4, decision: "deny", reason: "run-aborted" });
    const before = toActivityRows([requested(), abort, cancel]);
    const after = toActivityRows([requested(), { ...cancel, seq: 3 }, { ...abort, seq: 4 }]);
    expect(before).toEqual(after);
    expect(before).toEqual([
      {
        kind: "approval",
        key: `approval:${APPROVAL}`,
        approvalId: APPROVAL,
        title: "Write 실행",
        decision: "deny",
        reason: "run-aborted",
      },
    ]);
  });
});

describe("toActivityRows — 추론", () => {
  const start = (seq: number, messageId = "r1") =>
    runEvent({ type: "REASONING_MESSAGE_START", seq, messageId });
  const content = (seq: number, delta: string, messageId = "r1") =>
    runEvent({ type: "REASONING_MESSAGE_CONTENT", seq, messageId, delta });
  const end = (seq: number, messageId = "r1") => runEvent({ type: "REASONING_MESSAGE_END", seq, messageId });

  it("START·CONTENT×2·END 는 글을 이은 추론 행 하나(done)", () => {
    expect(toActivityRows([start(1), content(2, "테스트 실패 "), content(3, "원인부터"), end(4)])).toEqual([
      { kind: "reasoning", key: "reasoning:1", text: "테스트 실패 원인부터", state: "done" },
    ]);
  });

  it("END 전이면 running, START/END 만 오면 빈 글", () => {
    expect(toActivityRows([start(1), content(2, "생각")])[0]).toMatchObject({ state: "running" });
    expect(toActivityRows([start(1), end(2)])).toEqual([
      { kind: "reasoning", key: "reasoning:1", text: "", state: "done" },
    ]);
  });

  it("도구와 섞이면 시간 순 — 같은 messageId 가 END 뒤에 다시 오면 새 덩이", () => {
    const rows = toActivityRows([
      start(1),
      content(2, "먼저"),
      end(3),
      runEvent({ type: "TOOL_CALL_START", seq: 4, toolCallId: "t1", toolCallName: "Read" }),
      runEvent({ type: "TOOL_CALL_RESULT", seq: 5, toolCallId: "t1", content: "ok", ok: true }),
      start(6),
      content(7, "다음"),
      end(8),
    ]);
    expect(rows.map((r) => [r.kind, r.key])).toEqual([
      ["reasoning", "reasoning:1"],
      ["tool", "tool:t1"],
      ["reasoning", "reasoning:6"],
    ]);
    expect(rows[2]).toMatchObject({ text: "다음" });
  });

  it("잘림 표시(CUSTOM reasoning_truncated)는 그 앞 추론 덩이에 붙는다", () => {
    const rows = toActivityRows([
      start(1),
      content(2, "아주 긴"),
      runEvent({ type: "CUSTOM", seq: 3, name: REASONING_TRUNCATED, value: { maxChars: 20000 } }),
      end(4),
    ]);
    expect(rows).toEqual([
      { kind: "reasoning", key: "reasoning:1", text: "아주 긴", state: "done", truncated: true },
    ]);
  });

  it("다른 CUSTOM 은 행도 표시도 아니다", () => {
    const rows = toActivityRows([start(1), runEvent({ type: "CUSTOM", seq: 2, name: "뭔가" }), end(3)]);
    expect(rows[0]).not.toHaveProperty("truncated");
    expect(isTimelineEvent(runEvent({ type: "CUSTOM", seq: 2, name: "뭔가" }))).toBe(false);
    expect(isTimelineEvent(runEvent({ type: "CUSTOM", seq: 2, name: REASONING_TRUNCATED }))).toBe(true);
  });

  it("D6 설정 표시(CUSTOM dodok.held_settings)는 활동 기록에 남지만 행도 활동 시간도 아니다", () => {
    const held = runEvent({ type: "CUSTOM", seq: 1, name: HELD_SETTINGS, ts: "2027-01-15T08:00:00.000Z" });
    expect(isTimelineEvent(held)).toBe(true);
    expect(isHeldSettingsEvent(held)).toBe(true);
    const tool = [
      runEvent({
        type: "TOOL_CALL_START",
        seq: 2,
        toolCallId: "t",
        toolCallName: "Read",
        ts: "2027-01-15T08:00:10.000Z",
      }),
      runEvent({ type: "TOOL_CALL_END", seq: 3, toolCallId: "t", ts: "2027-01-15T08:00:12.000Z" }),
    ];
    const rows = toActivityRows([held, ...tool]);
    expect(rows.map((r) => r.kind)).toEqual(["tool"]);
    expect(summarizeActivity(rows, [held, ...tool]).durationMs).toBe(2_000);
  });
});

describe("서브에이전트 안의 활동은 본 실행의 것이 아니다(서브에이전트 보기 스펙 5.4)", () => {
  const NESTED = uid(402);
  const at = (s: number) => `2027-01-15T08:00:${String(s).padStart(2, "0")}.000Z`;
  const events = [
    runEvent({ type: "TOOL_CALL_START", seq: 1, ts: at(0), toolCallId: "a1", toolCallName: "Agent" }),
    runEvent({ type: "SUBAGENT_STARTED", seq: 2, ts: at(0), subagentRunId: SUB, name: "Explore" }),
    runEvent({ type: "REASONING_MESSAGE_START", seq: 3, subagentRunId: SUB, messageId: "sr" }),
    runEvent({ type: "REASONING_MESSAGE_CONTENT", seq: 4, subagentRunId: SUB, messageId: "sr", delta: "속" }),
    runEvent({ type: "TOOL_CALL_START", seq: 5, subagentRunId: SUB, toolCallId: "x1", toolCallName: "Grep" }),
    runEvent({ type: "TEXT_MESSAGE_START", seq: 6, subagentRunId: SUB, messageId: "sm", role: "assistant" }),
    runEvent({ type: "TEXT_MESSAGE_CONTENT", seq: 7, subagentRunId: SUB, messageId: "sm", delta: "속글" }),
    runEvent({
      type: "SUBAGENT_STARTED",
      seq: 8,
      subagentRunId: NESTED,
      parentSubagentRunId: SUB,
      name: "Plan",
    }),
    runEvent({ type: "SUBAGENT_FINISHED", seq: 9, subagentRunId: NESTED }),
    runEvent({ type: "TOOL_CALL_RESULT", seq: 10, ts: at(5), toolCallId: "a1", content: "ok", ok: true }),
    // 답이 끝난 뒤 백그라운드로 이어진 것
    runEvent({ type: "TOOL_CALL_END", seq: 11, ts: at(50), subagentRunId: SUB, toolCallId: "x1" }),
    runEvent({ type: "SUBAGENT_FINISHED", seq: 12, ts: at(55), subagentRunId: SUB }),
  ];

  it("본 타임라인의 행은 도구 하나와 최상위 서브에이전트 하나뿐이다", () => {
    const rows = toActivityRows(events);
    expect(rows.map((r) => r.key)).toEqual(["tool:a1", `subagent:${SUB}`]);
    expect(rows[1]).toMatchObject({ name: "Explore", state: "finished" });
  });

  it("요약의 추론·도구 수에도, 걸린 시간에도 들지 않는다", () => {
    expect(summarizeActivity(toActivityRows(events), events)).toEqual({
      reasoning: false,
      tools: 1,
      durationMs: 5_000,
    });
    expect(summarizeRun(events)).toEqual({ reasoning: 0, tools: 1, toolNames: ["Agent"], answers: 0 });
  });

  it("서브에이전트의 글과 상한 표지는 활동 기록에 남고, 본 답의 글은 남지 않는다", () => {
    const truncated = runEvent({
      type: "CUSTOM",
      seq: 20,
      subagentRunId: SUB,
      name: "dodok.subagent.truncated",
    });
    expect(keepTimelineEvents([...events, truncated, textDelta(21, "본 답")]).map((e) => e.seq)).toEqual([
      1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 20,
    ]);
  });

  it("withoutText 는 생각·서브에이전트 글을 빼고 오류 문구를 비운다 — 걷을 것이 없으면 같은 배열", () => {
    const error = runEvent({
      type: "SUBAGENT_ERROR",
      seq: 20,
      subagentRunId: SUB,
      message: "마지막 글",
      code: "failed",
    });
    const out = withoutText([...events, error]);
    expect(out.map((e) => e.seq)).toEqual([1, 2, 3, 5, 6, 8, 9, 10, 11, 12, 20]);
    expect(out.at(-1)).toMatchObject({ message: "", code: "failed" });
    expect(withoutText(out)).toBe(out);
  });
});

describe("summarizeActivity · activitySummaryLabel", () => {
  const at = (s: number) => `2027-01-15T08:00:${String(s).padStart(2, "0")}.000Z`;
  const events = [
    runEvent({ type: "REASONING_MESSAGE_START", seq: 1, messageId: "r", ts: at(0) }),
    runEvent({ type: "REASONING_MESSAGE_END", seq: 2, messageId: "r", ts: at(1) }),
    ...[1, 2, 3, 4].flatMap((n) => [
      runEvent({
        type: "TOOL_CALL_START",
        seq: n * 10,
        toolCallId: `t${n}`,
        toolCallName: "Read",
        ts: at(n),
      }),
      runEvent({
        type: "TOOL_CALL_RESULT",
        seq: n * 10 + 1,
        toolCallId: `t${n}`,
        content: "ok",
        ts: at(n + 8),
      }),
    ]),
    // 답 글은 시간에 들지 않는다
    runEvent({ type: "TEXT_MESSAGE_CONTENT", seq: 99, messageId: "m", delta: "답", ts: at(40) }),
  ];

  it("추론·도구 4·12초", () => {
    const summary = summarizeActivity(toActivityRows(events), events);
    expect(summary).toEqual({ reasoning: true, tools: 4, durationMs: 12_000 });
    expect(activitySummaryLabel(summary)).toBe("활동 · 추론 · 도구 4 · 12초");
  });

  it("추론이 없으면 「추론」이 빠지고, 시간을 모르면 시간이 빠진다", () => {
    const tools = events.slice(2);
    expect(activitySummaryLabel(summarizeActivity(toActivityRows(tools)))).toBe("활동 · 도구 4");
  });

  it("도는 행이 있으면 시간은 빠진다(흐르는 중)", () => {
    const running = events.slice(0, 3);
    expect(summarizeActivity(toActivityRows(running), running)).toEqual({ reasoning: true, tools: 1 });
  });

  it("아직 안 받은 요약은 「활동」만", () => {
    expect(activitySummaryLabel(undefined)).toBe("활동");
  });
});

// 종류 목록이 두 곳에 산다 — `TIMELINE_TYPES`(미리 거르기)와 `toActivityRows` 의 switch(행 만들기).
// 새 이벤트 종류가 생겼을 때 한쪽만 고치면 여기서 깨진다
describe("타임라인이 받는 종류", () => {
  /** shared 가 종류를 늘리면 이 표가 타입으로 먼저 깨진다 — 그때 양쪽을 같이 보게 된다 */
  const SAMPLE: Record<RunEventType, Record<string, unknown>> = {
    RUN_QUEUED: {},
    RUN_STARTED: { threadId: CH, agentId: AGENT, sessionKey: "agent:dev:dodok:channel:c" },
    RUN_FINISHED: { messageIds: [] },
    RUN_ERROR: { message: "터졌다" },
    RUN_ABORTED: { by: "user" },
    STATE_SNAPSHOT: { snapshot: runState() },
    TEXT_MESSAGE_START: { messageId: "m", role: "assistant" },
    TEXT_MESSAGE_CONTENT: { messageId: "m", delta: "가" },
    TEXT_MESSAGE_REPLACE: { messageId: "m", text: "다시" },
    TEXT_MESSAGE_END: { messageId: "m" },
    REASONING_MESSAGE_START: { messageId: "r" },
    REASONING_MESSAGE_CONTENT: { messageId: "r", delta: "생각" },
    REASONING_MESSAGE_END: { messageId: "r" },
    TOOL_CALL_START: { toolCallId: "t1", toolCallName: "Read" },
    TOOL_CALL_ARGS: { toolCallId: "t1", delta: "{}" },
    TOOL_CALL_END: { toolCallId: "t1" },
    TOOL_CALL_RESULT: { toolCallId: "t1", content: "ok" },
    STEP_STARTED: { stepName: "계획" },
    STEP_FINISHED: { stepName: "계획" },
    SUBAGENT_STARTED: { subagentRunId: SUB, name: "조사" },
    SUBAGENT_FINISHED: { subagentRunId: SUB },
    SUBAGENT_ERROR: { subagentRunId: SUB, message: "실패" },
    APPROVAL_REQUESTED: {
      approvalId: APPROVAL,
      kind: "plugin",
      title: "Write 실행",
      severity: "warning",
      allowedDecisions: ["allow-once", "deny"],
      expiresAt: "2027-01-15T08:02:00.000Z",
    },
    APPROVAL_RESOLVED: { approvalId: APPROVAL, decision: "allow-once", reason: "user" },
    CUSTOM: { name: "뭔가" },
  };

  it("미리 거르는 종류와 행이 되는 종류가 같다", () => {
    const kept: RunEventType[] = [];
    const rowed: RunEventType[] = [];
    for (const type of RUN_EVENT_TYPES) {
      const event = runEvent({ type, seq: 1, ...SAMPLE[type] });
      if (isTimelineEvent(event)) kept.push(type);
      if (toActivityRows([event]).length > 0) rowed.push(type);
    }
    expect(rowed).toEqual(kept);
    expect(kept.length).toBeGreaterThan(0);
  });
});

describe("isTruncated", () => {
  it("Gateway 의 잘림 표시를 알아본다", () => {
    expect(isTruncated('{"path":"a"} … …[+120 chars hidden]… …')).toBe(true);
    expect(isTruncated('{"path":"a"}')).toBe(false);
    expect(isTruncated(undefined)).toBe(false);
  });
});

describe("keepTimelineEvents", () => {
  it("행이 되지 않는 이벤트(텍스트 델타 등)를 버린다", () => {
    const tool = runEvent({ type: "TOOL_CALL_START", seq: 2, toolCallId: "t1", toolCallName: "Read" });
    expect(keepTimelineEvents([textDelta(1, "가"), tool, textDelta(3, "나")])).toEqual([tool]);
  });

  it("버릴 것이 없으면 같은 배열을 그대로 돌려준다", () => {
    const events = [runEvent({ type: "TOOL_CALL_END", seq: 1, toolCallId: "t1" })];
    expect(keepTimelineEvents(events)).toBe(events);
  });

  it("남긴 것만으로 만든 행이 원본으로 만든 행과 같다", () => {
    const events = [
      textDelta(1, "가"),
      runEvent({ type: "TOOL_CALL_START", seq: 2, toolCallId: "t1", toolCallName: "Read" }),
      runEvent({ type: "RUN_FINISHED", seq: 3, messageIds: [] }),
    ];
    expect(toActivityRows(keepTimelineEvents(events))).toEqual(toActivityRows(events));
  });
});

describe("approvalOutcomeLabel", () => {
  it("확정 전이면 없다", () => {
    expect(approvalOutcomeLabel({})).toBeUndefined();
  });

  it("만료는 decision 이 아니라 reason 으로 가른다(경로마다 decision 이 다르다)", () => {
    expect(approvalOutcomeLabel({ decision: "deny", reason: "timeout" })).toBe("만료됨");
    expect(approvalOutcomeLabel({ reason: "timeout" })).toBe("만료됨");
  });

  it("취소·허용·거절", () => {
    expect(approvalOutcomeLabel({ reason: "run-aborted" })).toBe("취소됨");
    expect(approvalOutcomeLabel({ decision: "allow-once", reason: "user" })).toBe("허용됨");
    expect(approvalOutcomeLabel({ decision: "allow-always", reason: "user" })).toBe("허용됨");
    expect(approvalOutcomeLabel({ decision: "deny", reason: "user" })).toBe("거절됨");
    expect(approvalOutcomeLabel({ decision: "deny", reason: "no-route" })).toBe("처리 실패");
  });
});

describe("mergeRunEvents", () => {
  const e = (seq: number) => textDelta(seq, `d${seq}`);

  it("seq 로 합치고 중복은 한 번만 남긴다", () => {
    expect(mergeRunEvents([e(1), e(2)], [e(2), e(3)]).map((x) => x.seq)).toEqual([1, 2, 3]);
  });

  it("늦게 온 옛 이벤트도 자리를 찾아 끼운다", () => {
    expect(mergeRunEvents([e(1), e(3)], [e(2)]).map((x) => x.seq)).toEqual([1, 2, 3]);
  });

  it("보탤 것이 없으면 같은 배열을 그대로 돌려준다(다시 그리지 않게)", () => {
    const base = [e(1)];
    expect(mergeRunEvents(base, [])).toBe(base);
    expect(mergeRunEvents([], base)).toBe(base);
  });

  it("먼저 온 쪽(REST 바탕)이 이긴다", () => {
    const rest = runEvent({ type: "TOOL_CALL_ARGS", seq: 1, toolCallId: "t1", delta: "rest" });
    const live = runEvent({ type: "TOOL_CALL_ARGS", seq: 1, toolCallId: "t1", delta: "live" });
    expect(mergeRunEvents([rest], [live])[0]).toBe(rest);
  });
});

describe("mergeRuns", () => {
  const run = (id: string, over: Partial<Run> = {}): Run => ({
    id,
    channelId: CH,
    conversationId: CH,
    agentId: AGENT,
    triggerKind: "mention",
    rootMessageId: uid(9),
    relayDepth: 0,
    sessionKey: "agent:dev:dodok:channel:c",
    status: "done",
    hasCanonical: true,
    createdAt: "2027-01-15T08:00:00.000Z",
    startedAt: "2027-01-15T08:00:01.000Z",
    endedAt: "2027-01-15T08:00:05.000Z",
    ...over,
  });

  it("실시간 상태가 REST 값을 덮는다", () => {
    const merged = mergeRuns([run(RUN, { status: "streaming" })], [runState({ id: RUN, status: "done" })]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: RUN, status: "done", createdAt: "2027-01-15T08:00:00.000Z" });
  });

  it("REST 에 없는 새 런도 목록에 든다 — 최신(uuid v7 큰 것)이 앞", () => {
    const merged = mergeRuns([run(RUN)], [runState({ id: RUN2, status: "streaming" })]);
    expect(merged.map((r) => r.id)).toEqual([RUN2, RUN]);
  });

  it("실시간이 싣지 않는 열은 REST 값이 남는다", () => {
    const live: RunState = runState({ id: RUN, status: "done" });
    const merged = mergeRuns([run(RUN, { endedAt: "2027-01-15T08:00:05.000Z" })], [live]);
    expect(merged[0]?.endedAt).toBe("2027-01-15T08:00:05.000Z");
  });
});

describe("hasFlowingDuration", () => {
  const started = { startedAt: "2027-01-15T08:00:00.000Z" };
  const ended = { ...started, endedAt: "2027-01-15T08:00:12.000Z" };

  it("아직 안 끝난 런이 있을 때만 참", () => {
    expect(hasFlowingDuration([started])).toBe(true);
    expect(hasFlowingDuration([ended, started])).toBe(true);
  });

  /** 전부 끝났으면 1초 틱이 돌 까닭이 없다 — 값이 더 안 바뀌는데 초마다 목록을 다시 그린다(브라우저 검증 D7) */
  it("끝난 런만 있으면 거짓 — 목록이 비었을 때도", () => {
    expect(hasFlowingDuration([ended])).toBe(false);
    expect(hasFlowingDuration([ended, ended])).toBe(false);
    expect(hasFlowingDuration([])).toBe(false);
  });

  /** 아직 시작 전인 런(대기 중)은 소요를 안 보인다 — 흐를 것이 없다 */
  it("시작 전인 런만 있으면 거짓", () => {
    expect(hasFlowingDuration([{}])).toBe(false);
  });

  /**
   * 더는 진행 중이 아닌 줄 아는 자리값(`frozenAt`)은 흐르지 않는다 — 그런 줄만 남으면 틱이 멈춘다(p2-t14 리뷰 §A.2:
   * 자리값 하나 때문에 1초 `setInterval` 이 영원히 돌았다)
   */
  it("더 안 흐른다고 표시한 런은 끝난 시각이 없어도 흐르지 않는다", () => {
    const frozen = { ...started, frozenAt: "2027-01-15T08:00:25.000Z" };
    expect(hasFlowingDuration([frozen])).toBe(false);
    expect(hasFlowingDuration([frozen, ended])).toBe(false);
    // 진짜 진행 중인 런이 곁에 있으면 여전히 흐른다
    expect(hasFlowingDuration([frozen, started])).toBe(true);
  });
});

describe("freezeDurations", () => {
  const STOPPED = "2027-01-15T08:00:25.000Z";
  const live = (id: string, over: Partial<RunState> = {}) =>
    runState({ id, status: "awaiting_approval", startedAt: "2027-01-15T08:00:00.000Z", ...over });

  it("더는 진행 중이 아닌 줄 아는 런에 멈춘 시각을 단다 — 상태 글자는 마지막으로 본 그대로다", () => {
    const [run] = freezeDurations([live(RUN)], new Map([[RUN, STOPPED]]));
    expect(run).toMatchObject({ id: RUN, status: "awaiting_approval", frozenAt: STOPPED });
    expect(run?.endedAt).toBeUndefined();
  });

  it("끝난 시각을 아는 줄(서버 사실이 덮었다)과 목록 밖 런은 그대로 둔다", () => {
    const ended = live(RUN, { status: "done", endedAt: "2027-01-15T08:00:21.000Z" });
    const other = live(RUN2);
    const out = freezeDurations([ended, other], new Map([[RUN, STOPPED]]));
    expect(out[0]).toBe(ended);
    expect(out[1]).toBe(other);
  });
});

describe("runDurationMs", () => {
  it("끝난 런은 시작~끝, 진행 중이면 시작~지금", () => {
    expect(
      runDurationMs(
        { startedAt: "2027-01-15T08:00:00.000Z", endedAt: "2027-01-15T08:00:12.000Z" },
        Date.parse("2027-01-15T09:00:00.000Z"),
      ),
    ).toBe(12_000);
    expect(
      runDurationMs({ startedAt: "2027-01-15T08:00:00.000Z" }, Date.parse("2027-01-15T08:00:03.000Z")),
    ).toBe(3_000);
    expect(runDurationMs({}, 0)).toBeUndefined();
  });

  it("더 안 흐른다고 표시한 런은 시작~멈춘 시각 — 끝난 시각을 알면 그쪽이 이긴다", () => {
    const frozen = { startedAt: "2027-01-15T08:00:00.000Z", frozenAt: "2027-01-15T08:00:25.000Z" };
    expect(runDurationMs(frozen, Date.parse("2027-01-15T09:00:00.000Z"))).toBe(25_000);
    expect(runDurationMs({ ...frozen, endedAt: "2027-01-15T08:00:21.000Z" }, 0)).toBe(21_000);
  });
});

describe("filterRuns · countRuns", () => {
  const STATUSES = [
    "queued",
    "streaming",
    "tool",
    "awaiting_approval",
    "finalizing",
    "done",
    "error",
    "aborted",
  ] as const;
  const runs = STATUSES.map((status, i) => runState({ id: uid(600 + i), status }));
  const statuses = (f: Parameters<typeof filterRuns>[1]) => filterRuns(runs, f).map((r) => r.status);

  it("진행 중 = 끝나지 않은 모든 상태(finalizing 포함), 승인 대기 = awaiting_approval, 실패 = error", () => {
    expect(statuses("all")).toEqual(STATUSES);
    expect(statuses("running")).toEqual(["queued", "streaming", "tool", "awaiting_approval", "finalizing"]);
    expect(statuses("approval")).toEqual(["awaiting_approval"]);
    expect(statuses("failed")).toEqual(["error"]);
  });

  it("사람이 멈춘 aborted 는 실패가 아니다 — 전체에만 든다", () => {
    const aborted = [runState({ status: "aborted" })];
    expect(countRuns(aborted)).toEqual({ all: 1, running: 0, approval: 0, failed: 0 });
  });

  it("칩마다 수 — 거른 결과의 길이와 같다", () => {
    expect(countRuns(runs)).toEqual({ all: 8, running: 5, approval: 1, failed: 1 });
    for (const f of ["all", "running", "approval", "failed"] as const)
      expect(countRuns(runs)[f]).toBe(filterRuns(runs, f).length);
  });

  it("「진행 중」에는 백그라운드 작업이 남은 끝난 런도 든다 — 다른 칩은 그대로", () => {
    const done = runs.find((r) => r.status === "done")!;
    const background = new Set([done.id]);
    expect(filterRuns(runs, "running", background).map((r) => r.status)).toEqual([
      "queued",
      "streaming",
      "tool",
      "awaiting_approval",
      "finalizing",
      "done",
    ]);
    expect(countRuns(runs, background)).toEqual({ all: 8, running: 6, approval: 1, failed: 1 });
  });

  it("전체는 받은 목록을 그대로(순서 유지), 빈 목록이면 빈 목록", () => {
    expect(filterRuns(runs, "all")).toBe(runs);
    expect(filterRuns([], "failed")).toEqual([]);
    expect(countRuns([])).toEqual({ all: 0, running: 0, approval: 0, failed: 0 });
  });
});

describe("runStatusTone", () => {
  it("진행 중 넷은 running, 나머지는 제 빛깔", () => {
    expect((["queued", "streaming", "tool", "finalizing"] as const).map(runStatusTone)).toEqual([
      "running",
      "running",
      "running",
      "running",
    ]);
    expect(runStatusTone("awaiting_approval")).toBe("approval");
    expect(runStatusTone("done")).toBe("done");
    expect(runStatusTone("error")).toBe("error");
    expect(runStatusTone("aborted")).toBe("aborted");
  });
});

describe("summarizeRun · runSummaryLabel", () => {
  it("추론·도구(이름은 처음 나온 순, 겹치면 한 번)·답을 센다 — 텍스트 델타는 답 수에 안 든다", () => {
    const summary = summarizeRun([
      runEvent({ type: "REASONING_MESSAGE_START", seq: 1, messageId: "r" }),
      runEvent({ type: "REASONING_MESSAGE_END", seq: 2, messageId: "r" }),
      runEvent({ type: "REASONING_MESSAGE_START", seq: 3, messageId: "r" }),
      runEvent({ type: "TOOL_CALL_START", seq: 4, toolCallId: "a", toolCallName: "Read" }),
      runEvent({ type: "TOOL_CALL_START", seq: 5, toolCallId: "b", toolCallName: "Bash" }),
      runEvent({ type: "TOOL_CALL_START", seq: 6, toolCallId: "c", toolCallName: "Read" }),
      runEvent({ type: "TOOL_CALL_RESULT", seq: 7, toolCallId: "z", content: "x" }),
      runEvent({ type: "TEXT_MESSAGE_START", seq: 8, messageId: "m", role: "assistant" }),
      textDelta(9, "가"),
      textDelta(10, "나"),
    ]);
    expect(summary).toEqual({
      reasoning: 2,
      tools: 4,
      toolNames: ["Read", "Bash", UNKNOWN_TOOL],
      answers: 1,
    });
    expect(runSummaryLabel(summary)).toBe(`생각 2 · 도구 4(Read, Bash, ${UNKNOWN_TOOL}) · 답 1`);
  });

  it("0 인 것은 빠지고, 다 0 이면 줄이 없다", () => {
    expect(runSummaryLabel({ reasoning: 0, tools: 0, toolNames: [], answers: 2 })).toBe("답 2");
    expect(runSummaryLabel(summarizeRun([]))).toBeUndefined();
  });
});

describe("splitByOwner · reuseRows — 바뀌지 않은 것은 참조가 그대로다", () => {
  const [A, B, C] = [uid(401), uid(402), uid(403)];
  const start = (seq: number, subagentRunId: string, over: Record<string, unknown> = {}) =>
    runEvent({ type: "SUBAGENT_STARTED", seq, subagentRunId, name: "Explore", ...over });
  const tool = (seq: number, subagentRunId?: string) =>
    runEvent({
      type: "TOOL_CALL_START",
      seq,
      toolCallId: `t${seq}`,
      toolCallName: "Read",
      ...(subagentRunId && { subagentRunId }),
    });
  const EVENTS = [
    tool(1),
    start(2, A),
    start(3, B),
    tool(4, A),
    start(5, C, { parentSubagentRunId: A }),
    tool(6, C),
    tool(7, B),
    runEvent({ type: "SUBAGENT_FINISHED", seq: 8, subagentRunId: C }),
    runEvent({ type: "SUBAGENT_ERROR", seq: 9, subagentRunId: A, message: "x" }),
    // 시작을 못 본 것의 끝은 본 실행에 선다
    runEvent({ type: "SUBAGENT_FINISHED", seq: 10, subagentRunId: uid(409) }),
  ];

  it("나눈 것만으로 접어도 전체로 접은 것과 같다", () => {
    const { main, bySubagent } = splitByOwner(EVENTS);
    expect(toActivityRows(main)).toEqual(toActivityRows(EVENTS));
    expect(toActivityRows(main)).toHaveLength(4);
    for (const id of [A, B, C]) {
      const opts = { subagentRunId: id };
      expect(toActivityRows(bySubagent.get(id) ?? [], opts)).toEqual(toActivityRows(EVENTS, opts));
    }
  });

  it("새 이벤트의 주인만 목록이 바뀐다 — 중첩의 끝은 부모의 목록도 바꾼다", () => {
    const before = splitByOwner(EVENTS.slice(0, 7));
    const inner = splitByOwner([...EVENTS.slice(0, 7), tool(11, B)], before);
    expect(inner.main).toBe(before.main);
    expect(inner.bySubagent.get(A)).toBe(before.bySubagent.get(A));
    expect(inner.bySubagent.get(C)).toBe(before.bySubagent.get(C));
    expect(inner.bySubagent.get(B)).toHaveLength(3);
    const ended = splitByOwner(EVENTS.slice(0, 8), before);
    expect(ended.bySubagent.get(A)).not.toBe(before.bySubagent.get(A));
    expect(ended.main).toBe(before.main);
  });

  it("reuseRows 는 바뀐 행만 새 객체로 — 합친 줄은 안의 도구까지 본다", () => {
    const rows = (over: Record<string, unknown> = {}) => [
      { key: "a", text: "하나" },
      { key: "b", text: "둘", tool: { toolCallId: "t", ...over } },
    ];
    const prev = rows();
    expect(reuseRows(prev, rows())).toBe(prev);
    const next = reuseRows(prev, rows({ result: "ok" }));
    expect(next[0]).toBe(prev[0]);
    expect(next[1]).toEqual({ key: "b", text: "둘", tool: { toolCallId: "t", result: "ok" } });
    expect(reuseRows(prev, prev.slice(0, 1))).toEqual([prev[0]]);
  });
});
