import { z } from "zod";
import { Id, IsoDateTime } from "../common";
import {
  ApprovalDecision,
  ApprovalKind,
  ApprovalReason,
  ApprovalSeverity,
  RunState,
  RunUsage,
} from "../domain";

const base = { runId: Id, seq: z.int().min(1), ts: IsoDateTime };

function ev<T extends string, S extends Record<string, z.ZodType>>(type: T, shape: S) {
  return z.object({ type: z.literal(type), ...base, ...shape });
}

/** 서브에이전트 하나가 저장하는 이벤트 상한(서브에이전트 보기 스펙 S11) — 러너와 서버가 같은 값을 쓴다. 시작·표지까지 센 수다 */
export const SUBAGENT_EVENTS_MAX = 2000;
/** 서브에이전트 글·생각 블록 하나의 상한(글자) */
export const SUBAGENT_BLOCK_MAX = 8000;
/** 상한에 닿은 서브에이전트에 한 번 붙는 `CUSTOM` 의 name(소속 칸이 있다) — 「이후 활동은 생략됨」 */
export const SUBAGENT_TRUNCATED_EVENT = "dodok.subagent.truncated";

const SUBAGENT_NAME_MAX = 200;
// AG-UI 1.0 의 소속 칸(서브에이전트 보기 스펙 S6) — 있으면 본 답이 아니라 그 서브에이전트 안의 활동이다
const attributed = { subagentRunId: Id.optional() };

const RunEventUnion = z.discriminatedUnion("type", [
  // 런 수명
  // dodok 확장. heldSlots — 러너 자리를 쥔 붙든 프로세스 수(백그라운드 작업 스펙 D7). 그 까닭으로 기다릴 때만 있다
  ev("RUN_QUEUED", { position: z.int().optional(), heldSlots: z.int().min(0).optional() }),
  ev("RUN_STARTED", {
    threadId: Id, // channelId
    agentId: Id,
    sessionKey: z.string(),
    providerRunId: z.string().optional(),
  }),
  ev("RUN_FINISHED", {
    messageIds: z.array(Id),
    usage: RunUsage.optional(),
    stopReason: z.string().optional(),
  }),
  ev("RUN_ERROR", {
    message: z.string(),
    code: z.string().optional(),
    detail: z.record(z.string(), z.unknown()).optional(),
  }),
  ev("RUN_ABORTED", { by: z.enum(["user", "gateway"]) }), // dodok 확장 (타임아웃은 RUN_ERROR code TIMEOUT)
  ev("STATE_SNAPSHOT", { snapshot: RunState }), // 상태 전이마다
  // 텍스트
  ev("TEXT_MESSAGE_START", { messageId: z.string(), role: z.literal("assistant"), ...attributed }),
  ev("TEXT_MESSAGE_CONTENT", { messageId: z.string(), delta: z.string().min(1), ...attributed }),
  ev("TEXT_MESSAGE_REPLACE", { messageId: z.string(), text: z.string() }), // dodok 확장
  ev("TEXT_MESSAGE_END", { messageId: z.string(), ...attributed }),
  // 추론(AG-UI 이름) — 화면 표시용. thinking 이 비거나 요약만 오는 모델은 START/END 만 온다
  ev("REASONING_MESSAGE_START", { messageId: z.string(), ...attributed }),
  ev("REASONING_MESSAGE_CONTENT", { messageId: z.string(), delta: z.string().min(1), ...attributed }),
  ev("REASONING_MESSAGE_END", { messageId: z.string(), ...attributed }),
  // 툴
  ev("TOOL_CALL_START", {
    toolCallId: z.string(),
    toolCallName: z.string(),
    parentMessageId: z.string().optional(),
    ...attributed,
  }),
  ev("TOOL_CALL_ARGS", { toolCallId: z.string(), delta: z.string(), ...attributed }),
  ev("TOOL_CALL_END", { toolCallId: z.string(), ...attributed }),
  ev("TOOL_CALL_RESULT", {
    toolCallId: z.string(),
    content: z.string(),
    ok: z.boolean().optional(),
    durationMs: z.int().optional(),
    ...attributed,
  }),
  // 단계·서브에이전트
  ev("STEP_STARTED", { stepName: z.string(), ...attributed }),
  ev("STEP_FINISHED", { stepName: z.string(), ...attributed }),
  ev("SUBAGENT_STARTED", {
    subagentRunId: Id,
    providerRunId: z.string().optional(),
    /** 서브에이전트 종류, 없으면 설명 */
    name: z.string().max(SUBAGENT_NAME_MAX),
    description: z.string().max(200).optional(),
    /** 서브에이전트가 띄운 서브에이전트면 그 부모 */
    parentSubagentRunId: Id.optional(),
    /** 이 서브에이전트를 띄운 도구 호출 */
    parentToolCallId: z.string().max(200).optional(),
    background: z.boolean().optional(), // dodok 확장 — 시작할 때 백그라운드였다
    /** 옛 꼴 — 저장된 기록·옛 러너가 name 대신 싣고, 소속 칸을 모르는 클라이언트에게 보낼 때 함께 싣는다(S18) */
    label: z.string().optional(),
  }),
  ev("SUBAGENT_FINISHED", { subagentRunId: Id }),
  ev("SUBAGENT_ERROR", { subagentRunId: Id, message: z.string(), code: z.string().max(64).optional() }),
  // 승인 (dodok 확장)
  ev("APPROVAL_REQUESTED", {
    approvalId: Id,
    kind: ApprovalKind,
    title: z.string().max(200),
    severity: ApprovalSeverity,
    allowedDecisions: z.array(ApprovalDecision).min(1),
    toolCallId: z.string().max(200).optional(),
    expiresAt: IsoDateTime,
  }),
  // 만료는 따로 두지 않는다 — Gateway 가 주는 대로 decision "deny" + reason "timeout" 으로 정규화한다(스파이크 5.2)
  ev("APPROVAL_RESOLVED", {
    approvalId: Id,
    decision: ApprovalDecision,
    reason: ApprovalReason,
    decidedBy: Id.optional(),
  }),
  // 미분류
  ev("CUSTOM", { name: z.string(), value: z.unknown().optional(), ...attributed }),
]);

/** 옛 러너는 종류와 설명이 모두 비면 label 도 싣지 않았다 — 그 기록 하나가 실행의 재생 전체를 막지 않게 이 이름으로 읽는다 */
const LEGACY_SUBAGENT_NAME = "subagent";

/** 옛 SUBAGENT_STARTED(label 만 실림)를 name 으로 읽는다(S18) */
export function readLegacySubagentName(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const e = raw as { type?: unknown; name?: unknown; label?: unknown };
  if (e.type !== "SUBAGENT_STARTED" || e.name !== undefined) return raw;
  if (e.label === undefined) return { ...e, name: LEGACY_SUBAGENT_NAME };
  return typeof e.label === "string" ? { ...e, name: e.label.slice(0, SUBAGENT_NAME_MAX) } : raw;
}

// 변형마다 preprocess 를 걸면 discriminatedUnion 이 type 을 못 읽는다 — 유니온 바깥에 걸고 options 를 그대로 드러낸다
export const RunEvent = Object.assign(z.preprocess(readLegacySubagentName, RunEventUnion), {
  options: RunEventUnion.options,
});
export type RunEvent = z.infer<typeof RunEvent>;
export type RunEventType = RunEvent["type"];

export const RUN_EVENT_TYPES = RunEvent.options.map((o) => o.shape.type.value) as RunEventType[];

/** 서브에이전트의 수명 이벤트 — 그 subagentRunId 는 소속이 아니라 자기 id 다 */
export const isSubagentLifecycle = (e: { type: string }): boolean =>
  e.type === "SUBAGENT_STARTED" || e.type === "SUBAGENT_FINISHED" || e.type === "SUBAGENT_ERROR";

/** 그 이벤트가 어느 서브에이전트 안의 활동인가. 본 답의 이벤트와 수명 이벤트(SUBAGENT_*)는 undefined */
export const subagentRunIdOf = (e: { type: RunEventType; subagentRunId?: string }): string | undefined =>
  isSubagentLifecycle(e) ? undefined : e.subagentRunId;

// 계약 스펙 5.1 — 런 상태머신 입력 신호. 서버 오케스트레이터(machine.ts)와 어댑터(AdapterEvent)가 함께 쓴다.
export type RunSignal =
  | { kind: "gateway_started" } // chat.send 응답 runStarted 또는 첫 agent 이벤트
  | { kind: "text_delta" }
  | { kind: "tool_start" }
  | { kind: "tool_end"; openTools: number }
  | { kind: "approval_requested" }
  // 거절이면 곧바로 tool 로 돌아가 오류 결과를 기다린다. resumeTo 는 승인을 요구하기 직전의 런 상태(설계 4.3 「직전 상태로 복귀」)
  | { kind: "approval_resolved"; decision: ApprovalDecision; resumeTo?: "streaming" | "tool" }
  | { kind: "gateway_final" } // chat state: final
  | { kind: "canonical_received" } // 브리지 outbound.message 도착
  | { kind: "final_timeout" } // finalizing 상한(기본 10s)
  // connectionClosed — 어댑터가 연결을 닫으며(OpenClaw Gateway 끄기·삭제·주소/토큰 변경) 닫은 런. Gateway 안의 런은 멈추라고
  // 했지만(chat.abort, 최선 노력) 그 런의 정본이 늦게 올 수 있다
  | { kind: "gateway_error"; code: string; message: string; connectionClosed?: true }
  | { kind: "gateway_aborted" }
  | { kind: "abort_requested" }
  | { kind: "queue_timeout" }
  | { kind: "run_timeout" };
