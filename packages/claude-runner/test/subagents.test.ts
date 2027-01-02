import {
  RunEventBodySchema,
  SUBAGENT_BLOCK_MAX,
  SUBAGENT_EVENTS_MAX,
  SUBAGENT_TRUNCATED_EVENT,
  type RunEventBody,
} from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { LONG_COMMAND_NOTE, LONG_COMMAND_REASON } from "../src/approval-text";
import type { SdkMessage } from "../src/drivers/claude/sdk";
import { TOOL_RESULT_MAX } from "../src/drivers/claude/stream-map";
import { createSubagentMapper } from "../src/drivers/claude/subagents";
import { createPathMasker } from "../src/mask";
import { script, sdkMsg } from "./helpers/fake-query";

const R1 = "0192f000-0000-7000-8000-00000000a001";
const R2 = "0192f000-0000-7000-8000-00000000a002";
const ROOT = "/home/u/repo";
/** newId 가 주는 n 번째(1부터) 서브에이전트 id */
const S = (n: number) => `0192f000-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;

function setup() {
  let n = 0;
  const clock = { t: 1000 };
  const m = createSubagentMapper({
    now: () => clock.t,
    mask: createPathMasker([ROOT]),
    newId: () => S(++n),
  });
  /** 이벤트만 — 계약에 맞는지도 본다 */
  const events = (msg: SdkMessage, run: string | undefined = R1): RunEventBody[] => {
    const out = m.map(msg, run).flatMap((o) => {
      for (const e of o.events) expect(e.runId).toBe(o.originRunId);
      return o.events;
    });
    for (const e of out) expect(RunEventBodySchema.safeParse(e).success).toBe(true);
    return out;
  };
  return { m, events, clock };
}

const { agentStarted, subAssistant, subToolResult } = script;
const inner = (e: RunEventBody) => ("subagentRunId" in e ? e.subagentRunId : undefined);

describe("createSubagentMapper — 서브에이전트 메시지를 소속 붙은 이벤트로(서브에이전트 보기 스펙 5.2)", () => {
  it("시작 — SUBAGENT_STARTED 하나, 원래 실행은 지금 런", () => {
    const { m } = setup();
    expect(m.map(agentStarted("t1", "tu1"), R1)).toEqual([
      {
        originRunId: R1,
        events: [
          {
            type: "SUBAGENT_STARTED",
            runId: R1,
            subagentRunId: S(1),
            name: "Explore",
            description: "찾기",
            parentToolCallId: "tu1",
          },
        ],
      },
    ]);
    expect(m.subagentOf("t1")).toEqual({ subagentRunId: S(1), originRunId: R1 });
    expect(m.subagentOf("b1")).toBeUndefined();
    // 같은 작업의 시작이 다시 와도 하나다
    expect(m.map(agentStarted("t1", "tu1"), R1)).toEqual([]);
  });

  it("시작 — 종류가 없으면 설명이 이름, 백그라운드 표시, 셸·활동 아닌 작업은 내지 않는다", () => {
    const { events } = setup();
    expect(
      events(agentStarted("t1", "tu1", { subagent_type: undefined, is_backgrounded: true })),
    ).toMatchObject([{ name: "찾기", background: true }]);
    expect(events(script.taskStarted("b1", { tool_use_id: "tu2" }))).toEqual([]);
    expect(events(agentStarted("t3", "tu3", { ambient: true }))).toEqual([]);
  });

  it("안 메시지 — 도구·글·생각이 subagentRunId 를 달고 나간다", () => {
    const { events, clock } = setup();
    events(agentStarted("t1", "tu1"));
    expect(
      events(
        subAssistant("tu1", [
          { type: "tool_use", id: "x1", name: "Read", input: { file_path: `${ROOT}/a.ts` } },
        ]),
      ),
    ).toEqual([
      { type: "TOOL_CALL_START", runId: R1, toolCallId: "x1", toolCallName: "Read", subagentRunId: S(1) },
      {
        type: "TOOL_CALL_ARGS",
        runId: R1,
        toolCallId: "x1",
        delta: '{"file_path":"a.ts"}',
        subagentRunId: S(1),
      },
      { type: "TOOL_CALL_END", runId: R1, toolCallId: "x1", subagentRunId: S(1) },
    ]);
    clock.t += 1200;
    expect(events(subToolResult("tu1", "x1", "ok"))).toEqual([
      {
        type: "TOOL_CALL_RESULT",
        runId: R1,
        toolCallId: "x1",
        content: "ok",
        ok: true,
        durationMs: 1200,
        subagentRunId: S(1),
      },
    ]);
    // 러너가 막은 명령은 본 답의 활동과 같은 까닭을 보인다
    const blocked = { ...script.toolResult("x2", LONG_COMMAND_NOTE, true), parent_tool_use_id: "tu1" };
    expect(events(blocked as SdkMessage)).toMatchObject([{ ok: false, content: LONG_COMMAND_REASON }]);
    const text = events(subAssistant("tu1", [{ type: "text", text: "확인했어요" }], "msg_a"));
    expect(text.map((e) => e.type)).toEqual([
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
    ]);
    expect(text[1]).toMatchObject({ delta: "확인했어요" });
    const thinking = events(subAssistant("tu1", [{ type: "thinking", thinking: "먼저 본다" }], "msg_a"));
    expect(thinking.map((e) => e.type)).toEqual([
      "REASONING_MESSAGE_START",
      "REASONING_MESSAGE_CONTENT",
      "REASONING_MESSAGE_END",
    ]);
    expect([...text, ...thinking].map(inner)).toEqual(Array(6).fill(S(1)));
  });

  it("블록마다 메시지가 따로 와도(message.id 는 같다) messageId 가 겹치지 않는다", () => {
    const { events } = setup();
    events(agentStarted("t1", "tu1"));
    const ids = ["하나", "둘"].map((text) => {
      const out = events(subAssistant("tu1", [{ type: "text", text }], "msg_a"));
      const set = new Set(out.map((e) => (e as { messageId: string }).messageId));
      expect(set.size).toBe(1);
      return [...set][0];
    });
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain("msg_a");
  });

  it("맡긴 글(user 의 text)·빈 글·부분 스트림은 내지 않는다", () => {
    const { events } = setup();
    events(agentStarted("t1", "tu1"));
    const prompt = { type: "user", parent_tool_use_id: "tu1" };
    expect(events(sdkMsg({ ...prompt, message: { role: "user", content: "찾아 줘" } }))).toEqual([]);
    expect(
      events(sdkMsg({ ...prompt, message: { role: "user", content: [{ type: "text", text: "찾아 줘" }] } })),
    ).toEqual([]);
    expect(events(subAssistant("tu1", [{ type: "text", text: "" }]))).toEqual([]);
    expect(events({ ...script.textDelta(0, "속"), parent_tool_use_id: "tu1" } as SdkMessage)).toEqual([]);
  });

  it("동시 둘 — 번갈아 와도 각 이벤트가 자기 서브에이전트의 것이다", () => {
    const { events } = setup();
    events(agentStarted("t1", "tu1"));
    events(agentStarted("t2", "tu2"));
    const use = (id: string) => [{ type: "tool_use", id, name: "Read", input: {} }];
    const out = [
      subAssistant("tu1", use("x1")),
      subAssistant("tu2", use("y1")),
      subToolResult("tu2", "y1", "둘"),
      subAssistant("tu1", [{ type: "text", text: "하나" }]),
      subToolResult("tu1", "x1", "하나"),
      subAssistant("tu2", [{ type: "text", text: "둘" }]),
    ].map((msg) => [...new Set(events(msg).map(inner))]);
    expect(out).toEqual([[S(1)], [S(2)], [S(2)], [S(1)], [S(1)], [S(2)]]);
  });

  it("중첩 — 부모 안에서 띄운 도구 호출로 부모를 알고, 원래 실행은 부모의 것이다", () => {
    const { m, events } = setup();
    events(agentStarted("t1", "tu1"));
    events(subAssistant("tu1", [{ type: "tool_use", id: "tu9", name: "Agent", input: {} }]));
    // 다음 런이 도는 중에 시작해도 부모의 원래 실행
    expect(m.map(agentStarted("t9", "tu9", { spawn_depth: 2 }), R2)).toMatchObject([
      {
        originRunId: R1,
        events: [
          {
            type: "SUBAGENT_STARTED",
            subagentRunId: S(2),
            parentSubagentRunId: S(1),
            parentToolCallId: "tu9",
          },
        ],
      },
    ]);
    expect(events(subAssistant("tu9", [{ type: "text", text: "속의 속" }])).map(inner)).toEqual(
      Array(3).fill(S(2)),
    );
    // 부모가 먼저 끝나도 부모를 안다
    const ref = { subagentRunId: S(2), originRunId: R1, parentSubagentRunId: S(1) };
    expect(m.subagentOf("t9")).toEqual(ref);
    events(script.taskNotification("t1"));
    expect(m.subagentOf("t9")).toEqual(ref);
  });

  it("실행 뒤 — 턴이 끝났거나 다음 런이 돌아도 원래 실행의 것이다", () => {
    const { m, events } = setup();
    events(agentStarted("t1", "tu1", { is_backgrounded: true }));
    const text = () => subAssistant("tu1", [{ type: "text", text: "계속" }]);
    expect(m.map(text(), undefined).map((o) => o.originRunId)).toEqual([R1]);
    expect(m.map(text(), R2).map((o) => o.originRunId)).toEqual([R1]);
    expect(m.map(script.taskNotification("t1"), undefined)).toEqual([
      { originRunId: R1, events: [{ type: "SUBAGENT_FINISHED", runId: R1, subagentRunId: S(1) }] },
    ]);
  });

  it("턴이 없을 때 처음 보는 서브에이전트는 마지막으로 돌던 런의 것, 런을 본 적이 없으면 버린다", () => {
    const { m, events } = setup();
    expect(m.map(agentStarted("t0", "tu0"), undefined)).toEqual([]);
    events(script.init());
    expect(m.map(agentStarted("t1", "tu1"), undefined).map((o) => o.originRunId)).toEqual([R1]);
  });

  it("끝 — 완료는 FINISHED, 실패·중지는 code 를 단 ERROR(가린 앞 300자)", () => {
    const { m, events } = setup();
    events(agentStarted("t1", "tu1"));
    events(agentStarted("t2", "tu2"));
    events(agentStarted("t3", "tu3"));
    expect(events(script.taskNotification("t1", "completed"))).toEqual([
      { type: "SUBAGENT_FINISHED", runId: R1, subagentRunId: S(1) },
    ]);
    const [failed] = events(
      script.taskNotification("t2", "failed", { summary: `${ROOT}/x 실패 ${"z".repeat(400)}` }),
    );
    expect(failed).toMatchObject({
      type: "SUBAGENT_ERROR",
      subagentRunId: S(2),
      code: "failed",
      message: expect.stringMatching(/^x 실패 z+$/),
    });
    expect((failed as { message: string }).message).toHaveLength(300);
    expect(events(script.taskNotification("t3", "stopped"))).toMatchObject([{ code: "stopped" }]);
    // 끝난 뒤의 안 메시지·두 번째 알림은 버린다
    expect(events(subAssistant("tu1", [{ type: "text", text: "늦음" }]))).toEqual([]);
    expect(events(script.taskNotification("t1", "completed"))).toEqual([]);
    expect(m.subagentOf("t1")).toBeUndefined();
  });

  it("상한 — 표지 한 번 뒤 안 이벤트는 멈추고, 중첩 시작과 끝은 나간다. 저장되는 수는 상한 안이다", () => {
    const { events } = setup();
    // 도구 결과 하나(이벤트 1개)로 묶음 셋의 배수를 어긋나게 해 표지 자리가 남는지 본다
    const all = [...events(agentStarted("t1", "tu1")), ...events(subToolResult("tu1", "x0", "ok"))];
    for (let i = 0; i < SUBAGENT_EVENTS_MAX; i++)
      all.push(...events(subAssistant("tu1", [{ type: "text", text: `글 ${i}` }])));
    const marker = {
      type: "CUSTOM",
      runId: R1,
      name: SUBAGENT_TRUNCATED_EVENT,
      subagentRunId: S(1),
    };
    expect(all.filter((e) => e.type === "CUSTOM")).toEqual([marker]);
    expect(all.at(-1)).toEqual(marker);
    // 서버도 같은 상한으로 세어 버린다 — 표지까지 그 안에 들어야 한다. 블록을 반으로 자르지도 않는다
    expect(all.length).toBeLessThanOrEqual(SUBAGENT_EVENTS_MAX);
    expect(all.length).toBeGreaterThan(SUBAGENT_EVENTS_MAX - 5);
    expect(all.at(-2)?.type).toBe("TEXT_MESSAGE_END");
    expect(events(subAssistant("tu1", [{ type: "tool_use", id: "tu9", name: "Agent", input: {} }]))).toEqual(
      [],
    );
    expect(events(agentStarted("t9", "tu9", { spawn_depth: 2 }))).toMatchObject([
      { type: "SUBAGENT_STARTED", parentSubagentRunId: S(1) },
    ]);
    // 다른 서브에이전트의 상한은 따로다
    expect(events(subAssistant("tu9", [{ type: "text", text: "된다" }]))).toHaveLength(3);
    expect(events(script.taskNotification("t1"))).toMatchObject([{ type: "SUBAGENT_FINISHED" }]);
  });

  it("가림 — 글·생각·인자·결과·이름의 경로를 가리고, 블록과 결과를 자른다", () => {
    const { events } = setup();
    expect(events(agentStarted("t1", "tu1", { description: `${ROOT}/src 보기` }))).toMatchObject([
      { description: "src 보기" },
    ]);
    // 종류가 없으면 이름이 설명에서 온다
    expect(
      events(agentStarted("t2", "tu2", { subagent_type: undefined, description: `${ROOT}/lib 보기` })),
    ).toMatchObject([{ name: "lib 보기" }]);
    const out = events(
      subAssistant("tu1", [
        { type: "thinking", thinking: `${ROOT}/a.ts 를 본다` },
        { type: "text", text: `${ROOT}/b.ts 와 /etc/passwd` },
        { type: "tool_use", id: "x1", name: "Bash", input: { command: `cat ${ROOT}/c.ts` } },
      ]),
    );
    out.push(...events(subToolResult("tu1", "x1", `${ROOT}/c.ts: ${"y".repeat(TOOL_RESULT_MAX)}`)));
    const all = JSON.stringify(out);
    expect(all).not.toContain(ROOT);
    expect(all).not.toContain("/etc/passwd");
    const result = out.at(-1) as { content: string };
    expect(result.content).toMatch(/^c\.ts: y+$/);
    expect(result.content).toHaveLength(TOOL_RESULT_MAX);
    const long = "가".repeat(SUBAGENT_BLOCK_MAX + 10);
    const cut = events(
      subAssistant("tu1", [
        { type: "text", text: long },
        { type: "thinking", thinking: long },
      ]),
    );
    expect(cut.flatMap((e) => ("delta" in e ? [e.delta.length] : []))).toEqual([
      SUBAGENT_BLOCK_MAX,
      SUBAGENT_BLOCK_MAX,
    ]);
  });

  it("모르는 부모·본 답의 메시지에는 []", () => {
    const { m, events } = setup();
    expect(m.map(subAssistant("tuX", [{ type: "text", text: "누구" }]), R1)).toEqual([]);
    events(agentStarted("t1", "tu1"));
    for (const x of script.textTurn("msg_1", ["본 답"])) expect(m.map(x, R1)).toEqual([]);
  });

  it("closeAll — 도는 것마다 자기 원래 실행의 ERROR 하나, 이미 끝난 것은 빼고 비운다", () => {
    const { m, events } = setup();
    events(agentStarted("t1", "tu1"));
    events(agentStarted("t2", "tu2"));
    events(agentStarted("t3", "tu3"), R2);
    events(script.taskNotification("t1"));
    const out = m.closeAll({ message: "끝났습니다", code: "process_exited" });
    const error = { type: "SUBAGENT_ERROR", message: "끝났습니다", code: "process_exited" };
    expect(out).toEqual([
      { originRunId: R1, events: [{ ...error, runId: R1, subagentRunId: S(2) }] },
      { originRunId: R2, events: [{ ...error, runId: R2, subagentRunId: S(3) }] },
    ]);
    for (const e of out.flatMap((o) => o.events)) expect(RunEventBodySchema.safeParse(e).success).toBe(true);
    expect(m.closeAll({ message: "끝났습니다", code: "process_exited" })).toEqual([]);
    expect(m.map(subAssistant("tu2", [{ type: "text", text: "뒤" }]), R1)).toEqual([]);
    expect(m.subagentOf("t2")).toBeUndefined();
  });
});
