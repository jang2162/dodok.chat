import { describe, expect, it } from "vitest";
import { WIRE_CLIENT_FEATURES } from "../src/common";
import { BackgroundTask } from "../src/domain";
import {
  RUN_EVENT_TYPES,
  RunEvent,
  SUBAGENT_BLOCK_MAX,
  SUBAGENT_EVENTS_MAX,
  SUBAGENT_TRUNCATED_EVENT,
  subagentRunIdOf,
} from "../src/events";
import {
  RUNNER_SERVER_FEATURES,
  RunEventBodySchema,
  RunnerCapability,
  RunnerSubagentEvents,
} from "../src/runner";

const RUN = "01a09fc9-d204-7551-89d6-38544d07a101";
const AP = "01a09fc9-d204-7551-89d6-38544d07a105";
const SUB = "01a09fc9-d204-7551-89d6-38544d07a104";
const base = { runId: RUN, seq: 1, ts: "2026-09-14T00:00:00Z" };

describe("RunEvent", () => {
  it("이벤트 종류 목록", () => {
    expect(RUN_EVENT_TYPES).toEqual([
      "RUN_QUEUED",
      "RUN_STARTED",
      "RUN_FINISHED",
      "RUN_ERROR",
      "RUN_ABORTED",
      "STATE_SNAPSHOT",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_REPLACE",
      "TEXT_MESSAGE_END",
      "REASONING_MESSAGE_START",
      "REASONING_MESSAGE_CONTENT",
      "REASONING_MESSAGE_END",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
      "STEP_STARTED",
      "STEP_FINISHED",
      "SUBAGENT_STARTED",
      "SUBAGENT_FINISHED",
      "SUBAGENT_ERROR",
      "APPROVAL_REQUESTED",
      "APPROVAL_RESOLVED",
      "CUSTOM",
    ]);
  });

  it.each([
    { type: "RUN_QUEUED" },
    {
      type: "RUN_STARTED",
      threadId: "01a09fc9-d204-7551-89d6-38544d07a102",
      agentId: "01a09fc9-d204-7551-89d6-38544d07a103",
      sessionKey: "agent:x:dodok:channel:y",
    },
    { type: "RUN_FINISHED", messageIds: [] },
    { type: "RUN_ERROR", message: "boom" },
    { type: "RUN_ABORTED", by: "user" },
    { type: "TEXT_MESSAGE_START", messageId: "gw-1", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "gw-1", delta: "안녕" },
    { type: "TEXT_MESSAGE_REPLACE", messageId: "gw-1", text: "전체" },
    { type: "TEXT_MESSAGE_END", messageId: "gw-1" },
    { type: "REASONING_MESSAGE_START", messageId: "r-0" },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "r-0", delta: "생각" },
    { type: "REASONING_MESSAGE_END", messageId: "r-0" },
    { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "exec" },
    { type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: "{" },
    { type: "TOOL_CALL_END", toolCallId: "t1" },
    { type: "TOOL_CALL_RESULT", toolCallId: "t1", content: "ok", ok: true, durationMs: 12 },
    { type: "STEP_STARTED", stepName: "compact" },
    { type: "STEP_FINISHED", stepName: "compact" },
    { type: "SUBAGENT_STARTED", subagentRunId: SUB, name: "Explore" },
    { type: "SUBAGENT_FINISHED", subagentRunId: "01a09fc9-d204-7551-89d6-38544d07a104" },
    { type: "SUBAGENT_ERROR", subagentRunId: "01a09fc9-d204-7551-89d6-38544d07a104", message: "x" },
    {
      // 승인 스파이크 3.2 의 원본 프레임 값
      type: "APPROVAL_REQUESTED",
      approvalId: AP,
      kind: "plugin",
      title: "claude-cli native tool: Write",
      severity: "warning",
      allowedDecisions: ["allow-once", "deny"],
      toolCallId: "toolu_018ohZoiNMZwidAe7fWsWSam",
      expiresAt: "2026-09-20T09:51:47.988Z",
    },
    { type: "APPROVAL_RESOLVED", approvalId: AP, decision: "allow-once", reason: "user" },
    { type: "CUSTOM", name: "openclaw.agent.lifecycle", value: { phase: "start" } },
    { type: "CUSTOM", name: "openclaw.agent.lifecycle" },
  ])("$type 파싱", (payload) => {
    expect(RunEvent.safeParse({ ...base, ...payload }).success).toBe(true);
  });

  it("REASONING_MESSAGE_CONTENT 의 빈 delta 는 거절", () => {
    expect(
      RunEvent.safeParse({ ...base, type: "REASONING_MESSAGE_CONTENT", messageId: "r-0", delta: "" }).success,
    ).toBe(false);
  });

  it("STATE_SNAPSHOT은 RunState를 담는다", () => {
    const snapshot = {
      id: RUN,
      channelId: "01a09fc9-d204-7551-89d6-38544d07a102",
      conversationId: "01a09fc9-d204-7551-89d6-38544d07a102",
      agentId: "01a09fc9-d204-7551-89d6-38544d07a103",
      status: "streaming",
      relayDepth: 0,
      hasCanonical: false,
    };
    expect(RunEvent.safeParse({ ...base, type: "STATE_SNAPSHOT", snapshot }).success).toBe(true);
  });

  it("APPROVAL_RESOLVED 는 decision 과 reason 을 함께 싣는다(만료는 deny + timeout)", () => {
    const e = RunEvent.parse({
      ...base,
      type: "APPROVAL_RESOLVED",
      approvalId: AP,
      decision: "deny",
      reason: "timeout",
    });
    expect(e.type === "APPROVAL_RESOLVED" && e.reason).toBe("timeout");
  });

  it("승인 이벤트는 옛 결정 값과 빠진 필드를 거부한다", () => {
    const resolved = { ...base, type: "APPROVAL_RESOLVED", approvalId: AP };
    expect(RunEvent.safeParse({ ...resolved, decision: "approved", reason: "user" }).success).toBe(false);
    expect(RunEvent.safeParse({ ...resolved, decision: "deny" }).success).toBe(false); // reason 필수
    const requested = {
      ...base,
      type: "APPROVAL_REQUESTED",
      approvalId: AP,
      kind: "plugin",
      title: "claude-cli native tool: Write",
      severity: "warning",
      allowedDecisions: ["allow-once", "deny"],
    };
    expect(RunEvent.safeParse(requested).success).toBe(false); // expiresAt 필수
    expect(
      RunEvent.safeParse({ ...requested, expiresAt: "2026-09-20T09:51:47.988Z", allowedDecisions: [] })
        .success,
    ).toBe(false);
  });

  it("모르는 type, seq 0, 빈 delta는 거부", () => {
    expect(RunEvent.safeParse({ ...base, type: "NOPE" }).success).toBe(false);
    expect(RunEvent.safeParse({ ...base, seq: 0, type: "RUN_QUEUED" }).success).toBe(false);
    expect(
      RunEvent.safeParse({ ...base, type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "" }).success,
    ).toBe(false);
  });
});

describe("서브에이전트 소속 칸(서브에이전트 보기 스펙 S6·S13·S18)", () => {
  it.each([
    { type: "TEXT_MESSAGE_START", messageId: "m", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "글" },
    { type: "TEXT_MESSAGE_END", messageId: "m" },
    { type: "REASONING_MESSAGE_START", messageId: "r" },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "r", delta: "생각" },
    { type: "REASONING_MESSAGE_END", messageId: "r" },
    { type: "TOOL_CALL_START", toolCallId: "t", toolCallName: "Read" },
    { type: "TOOL_CALL_ARGS", toolCallId: "t", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "t" },
    { type: "TOOL_CALL_RESULT", toolCallId: "t", content: "ok" },
    { type: "STEP_STARTED", stepName: "s" },
    { type: "STEP_FINISHED", stepName: "s" },
    { type: "CUSTOM", name: SUBAGENT_TRUNCATED_EVENT },
  ])("$type 이 subagentRunId 를 칸째 남긴다", (payload) => {
    const plain = RunEvent.parse({ ...base, ...payload });
    expect(plain).not.toHaveProperty("subagentRunId");
    expect(subagentRunIdOf(plain)).toBeUndefined();
    const e = RunEvent.parse({ ...base, ...payload, subagentRunId: SUB });
    expect(e).toMatchObject({ subagentRunId: SUB });
    expect(subagentRunIdOf(e)).toBe(SUB);
    // 러너가 보내는 몸도 같다
    expect(RunEventBodySchema.parse({ runId: RUN, ...payload, subagentRunId: SUB })).toMatchObject({
      subagentRunId: SUB,
    });
    expect(RunEvent.safeParse({ ...base, ...payload, subagentRunId: "x" }).success).toBe(false);
  });

  it("옛 SUBAGENT_STARTED 의 label 을 name 으로 읽는다", () => {
    const old = { type: "SUBAGENT_STARTED", runId: RUN, subagentRunId: SUB, label: "Explore" };
    expect(RunEvent.parse({ ...base, ...old })).toMatchObject({ name: "Explore", label: "Explore" });
    expect(RunEventBodySchema.parse(old)).toMatchObject({ name: "Explore" });
    // 옛 계약에는 label 상한이 없었다
    expect(RunEventBodySchema.parse({ ...old, label: "x".repeat(300) })).toMatchObject({
      name: "x".repeat(200),
    });
    // 둘 다 있으면 name 이 정본
    expect(RunEventBodySchema.parse({ ...old, name: "Plan" })).toMatchObject({ name: "Plan" });
    // 옛 러너는 종류와 설명이 모두 비면 label 도 싣지 않았다 — 하나가 막히면 그 실행의 재생 전체가 실패한다
    const { label: _, ...bare } = old;
    expect(RunEventBodySchema.parse(bare)).toMatchObject({ name: "subagent" });
    expect(RunEvent.parse({ ...base, ...bare })).toMatchObject({ name: "subagent" });
  });

  it("수명 이벤트의 subagentRunId 는 소속이 아니다", () => {
    const started = RunEvent.parse({
      ...base,
      type: "SUBAGENT_STARTED",
      subagentRunId: SUB,
      name: "Explore",
      description: "찾기",
      parentSubagentRunId: AP,
      parentToolCallId: "toolu_1",
      background: true,
    });
    expect(started).toMatchObject({ parentSubagentRunId: AP, parentToolCallId: "toolu_1", background: true });
    expect(subagentRunIdOf(started)).toBeUndefined();
    const error = { ...base, type: "SUBAGENT_ERROR", subagentRunId: SUB, message: "x" };
    expect(RunEvent.parse({ ...error, code: "failed" })).toMatchObject({ code: "failed" });
    expect(RunEvent.safeParse({ ...error, code: "c".repeat(65) }).success).toBe(false);
  });

  it("subagent.events — 1~200개, 소속 붙은 것과 SUBAGENT_* 만", () => {
    const inner = { type: "TOOL_CALL_END", runId: RUN, toolCallId: "t", subagentRunId: SUB };
    const frame = (events: unknown[]) => ({
      sessionKey: "agent:a:dodok:channel:c",
      originRunId: RUN,
      events,
    });
    const ok = (events: unknown[]) => RunnerSubagentEvents.safeParse(frame(events)).success;
    expect(ok([])).toBe(false);
    expect(ok([inner])).toBe(true);
    expect(ok(Array.from({ length: 200 }, () => inner))).toBe(true);
    expect(ok(Array.from({ length: 201 }, () => inner))).toBe(false);
    expect(ok([{ type: "SUBAGENT_FINISHED", runId: RUN, subagentRunId: SUB }])).toBe(true);
    expect(ok([{ ...inner, subagentRunId: undefined }])).toBe(false);
    expect(ok([{ type: "RUN_ABORTED", runId: RUN, by: "user" }])).toBe(false);
  });

  it("작업 목록의 subagentRunId·능력·기능·상한", () => {
    const task = {
      taskId: "a1",
      kind: "subagent",
      description: "찾기",
      startedAt: base.ts,
      originRunId: RUN,
    };
    expect(BackgroundTask.parse(task)).toEqual(task);
    expect(BackgroundTask.parse({ ...task, subagentRunId: SUB })).toMatchObject({ subagentRunId: SUB });
    const nested = { ...task, subagentRunId: SUB, parentSubagentRunId: AP };
    expect(BackgroundTask.parse(nested)).toEqual(nested);
    expect(BackgroundTask.safeParse({ ...task, parentSubagentRunId: "부모" }).success).toBe(false);
    expect(RunnerCapability.safeParse("subagentEvents").success).toBe(true);
    expect(RUNNER_SERVER_FEATURES).toContain("subagentEvents");
    expect(WIRE_CLIENT_FEATURES).toEqual(["subagentAttribution"]);
    expect([SUBAGENT_EVENTS_MAX, SUBAGENT_BLOCK_MAX]).toEqual([2000, 8000]);
  });
});
