import { randomUUID } from "node:crypto";
import {
  type RunEventBody,
  SUBAGENT_BLOCK_MAX,
  SUBAGENT_EVENTS_MAX,
  SUBAGENT_TRUNCATED_EVENT,
} from "@dodok/shared";
import type { SubagentOut } from "../../driver";
import type { PathMasker } from "../../mask";
import type { SdkMessage } from "./sdk";
import { SUBAGENT_ERROR_MAX, TOOL_RESULT_MAX, toolResultText } from "./stream-map";

// SDK 의 서브에이전트 메시지 → 소속 칸(subagentRunId)이 붙은 RunEvent(서브에이전트 보기 스펙 5.2). 세션 프로세스 하나에 하나 —
// 백그라운드 서브에이전트는 띄운 런(stream-map 의 매퍼)보다 오래 산다.
// - 서브에이전트 안은 parent_tool_use_id(띄운 도구 호출)를 단 assistant·user 로 온다. SDK 는 블록마다 메시지를 따로 내고
//   message.id 는 같으므로 블록 인덱스만으로는 이벤트의 messageId 가 겹친다
// - 부모 서브에이전트는 task_started 에 실리지 않는다 — 부모 안에서 본 도구 호출 id 와 견줘 안다
// - 이벤트의 런은 언제나 그 서브에이전트를 띄운 런이다. 어느 프레임으로 보낼지는 연결이 정한다

const TEXT_MAX = 200;

export type { SubagentOut };
/** 이벤트에 실린 그 서브에이전트의 id 와 실행, 중첩이면 부모 */
export type SubagentRef = { subagentRunId: string; originRunId: string; parentSubagentRunId?: string };
export type SubagentMapper = {
  /** 세션 프로세스의 모든 SDK 메시지 — 서브에이전트와 무관하면 [] */
  map(m: SdkMessage, currentRunId: string | undefined): SubagentOut[];
  /** BackgroundTask 에 실을 값 — 도는 서브에이전트만 */
  subagentOf(taskId: string): SubagentRef | undefined;
  /** 도는 서브에이전트를 모두 SUBAGENT_ERROR 로 닫고 비운다 — 프로세스가 끝나면 CLI 는 끝 알림을 내지 않는다(ADR 0007 5.11 질문 5) */
  closeAll(reason: { message: string; code: string }): SubagentOut[];
};

type Subagent = {
  id: string;
  originRunId: string;
  /** 시작할 때 정한다 — 부모가 먼저 끝나면 목록에서 빠져 다시 찾을 수 없다 */
  parentId: string | undefined;
  toolUseId: string | undefined;
  /** 낸 이벤트 수 — 시작부터 센다 */
  count: number;
  truncated: boolean;
  /** 글·생각 블록 순번 */
  blocks: number;
  /** 이 안에서 본 도구 호출 — id → 시작 시각. 중첩 서브에이전트의 부모를 찾는 데도 쓴다 */
  tools: Map<string, number>;
};

type Block = {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
};

// SDK 메시지 유니온은 크고 판본마다 필드가 는다 — 쓰는 필드만 느슨하게 읽는다
type Loose = {
  type?: string;
  subtype?: string;
  parent_tool_use_id?: string | null;
  message?: { id?: string; content?: unknown };
  task_id?: string;
  task_type?: string;
  tool_use_id?: string;
  description?: string;
  subagent_type?: string;
  is_backgrounded?: boolean;
  spawn_depth?: number;
  ambient?: boolean;
  status?: string;
  summary?: string;
};

export function createSubagentMapper(o: {
  now: () => number;
  mask: PathMasker;
  newId?: () => string;
}): SubagentMapper {
  const newId = o.newId ?? randomUUID;
  // 도는 서브에이전트만 — 끝나면 셋 다에서 뺀다
  const byTask = new Map<string, Subagent>();
  const byToolUse = new Map<string, Subagent>();
  // 턴이 없을 때 시작한 것은 마지막으로 돌던 런의 것으로 본다(tasks.ts 와 같다)
  let lastRunId: string | undefined;

  const parentOf = (x: Loose): Subagent | undefined => {
    if (x.tool_use_id === undefined || x.spawn_depth === 1) return undefined;
    for (const s of byTask.values()) if (s.tools.has(x.tool_use_id)) return s;
    return undefined;
  };

  function started(x: Loose): SubagentOut[] {
    if (!x.task_id || x.task_type !== "local_agent" || x.ambient || byTask.has(x.task_id)) return [];
    const parent = parentOf(x);
    const originRunId = parent?.originRunId ?? lastRunId;
    if (originRunId === undefined) return [];
    const s: Subagent = {
      id: newId(),
      originRunId,
      parentId: parent?.id,
      toolUseId: x.tool_use_id,
      count: 1,
      truncated: false,
      blocks: 0,
      tools: new Map(),
    };
    byTask.set(x.task_id, s);
    if (s.toolUseId !== undefined) byToolUse.set(s.toolUseId, s);
    const text = (t: string) => o.mask(t).slice(0, TEXT_MAX);
    return [
      {
        originRunId,
        events: [
          {
            type: "SUBAGENT_STARTED",
            runId: originRunId,
            subagentRunId: s.id,
            name: text(x.subagent_type || x.description || "subagent"),
            ...(x.description ? { description: text(x.description) } : {}),
            ...(parent ? { parentSubagentRunId: parent.id } : {}),
            ...(s.toolUseId === undefined ? {} : { parentToolCallId: s.toolUseId }),
            ...(x.is_backgrounded ? { background: true } : {}),
          },
        ],
      },
    ];
  }

  function ended(x: Loose): SubagentOut[] {
    const s = x.task_id ? byTask.get(x.task_id) : undefined;
    if (!s) return [];
    byTask.delete(x.task_id!);
    if (s.toolUseId !== undefined && byToolUse.get(s.toolUseId) === s) byToolUse.delete(s.toolUseId);
    const head = { runId: s.originRunId, subagentRunId: s.id };
    if (x.status === "completed")
      return [{ originRunId: s.originRunId, events: [{ type: "SUBAGENT_FINISHED", ...head }] }];
    const code = x.status || "error";
    const message = o.mask(x.summary || code).slice(0, SUBAGENT_ERROR_MAX);
    return [{ originRunId: s.originRunId, events: [{ type: "SUBAGENT_ERROR", ...head, message, code }] }];
  }

  /** 블록 하나 → 이벤트 묶음. 묶음은 통째로 나가거나 통째로 버려진다 */
  function assistantBlock(s: Subagent, b: Block, apiMessageId: string): RunEventBody[] {
    const head = { runId: s.originRunId, subagentRunId: s.id };
    const messageId = () => `${s.id}:${apiMessageId}:${s.blocks++}`;
    if (b.type === "text") {
      const delta = o.mask(b.text ?? "").slice(0, SUBAGENT_BLOCK_MAX);
      if (!delta) return [];
      const id = { ...head, messageId: messageId() };
      return [
        { type: "TEXT_MESSAGE_START", ...id, role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", ...id, delta },
        { type: "TEXT_MESSAGE_END", ...id },
      ];
    }
    if (b.type === "thinking") {
      // 요약이 비면 본 답처럼 START/END 만
      const delta = o.mask(b.thinking ?? "").slice(0, SUBAGENT_BLOCK_MAX);
      const id = { ...head, messageId: messageId() };
      return [
        { type: "REASONING_MESSAGE_START", ...id },
        ...(delta ? [{ type: "REASONING_MESSAGE_CONTENT" as const, ...id, delta }] : []),
        { type: "REASONING_MESSAGE_END", ...id },
      ];
    }
    if (b.type === "tool_use" && b.id) {
      s.tools.set(b.id, o.now());
      const id = { ...head, toolCallId: b.id };
      return [
        { type: "TOOL_CALL_START", ...id, toolCallName: b.name ?? "" },
        { type: "TOOL_CALL_ARGS", ...id, delta: o.mask.json(JSON.stringify(b.input ?? {})) },
        { type: "TOOL_CALL_END", ...id },
      ];
    }
    return [];
  }

  function userBlock(s: Subagent, b: Block): RunEventBody[] {
    if (b.type !== "tool_result" || !b.tool_use_id) return [];
    const at = s.tools.get(b.tool_use_id);
    return [
      {
        type: "TOOL_CALL_RESULT",
        runId: s.originRunId,
        toolCallId: b.tool_use_id,
        content: toolResultText(b.content, o.mask).slice(0, TOOL_RESULT_MAX),
        ok: !b.is_error,
        ...(at === undefined ? {} : { durationMs: Math.max(0, Math.round(o.now() - at)) }),
        subagentRunId: s.id,
      },
    ];
  }

  function inner(s: Subagent, x: Loose): SubagentOut[] {
    if (!Array.isArray(x.message?.content)) return [];
    const events: RunEventBody[] = [];
    for (const b of x.message.content as Block[]) {
      // 잘린 뒤에도 만들어 본다 — 중첩 서브에이전트의 부모를 알려면 도구 호출 id 를 기억해야 한다
      const group = x.type === "assistant" ? assistantBlock(s, b, x.message.id ?? "") : userBlock(s, b);
      if (group.length === 0 || s.truncated) continue;
      // 표지 자리 하나를 남긴다 — 서버도 같은 상한으로 세어 넘는 것을 버리므로 표지까지 상한 안에 들어야 한다
      if (s.count + group.length > SUBAGENT_EVENTS_MAX - 1) {
        s.truncated = true;
        events.push({
          type: "CUSTOM",
          runId: s.originRunId,
          name: SUBAGENT_TRUNCATED_EVENT,
          subagentRunId: s.id,
        });
        continue;
      }
      s.count += group.length;
      events.push(...group);
    }
    return events.length > 0 ? [{ originRunId: s.originRunId, events }] : [];
  }

  return {
    map(m, currentRunId) {
      if (currentRunId !== undefined) lastRunId = currentRunId;
      const x = m as unknown as Loose;
      if (x.type === "system") {
        if (x.subtype === "task_started") return started(x);
        return x.subtype === "task_notification" ? ended(x) : [];
      }
      if ((x.type !== "assistant" && x.type !== "user") || !x.parent_tool_use_id) return [];
      const s = byToolUse.get(x.parent_tool_use_id);
      return s ? inner(s, x) : [];
    },
    subagentOf(taskId) {
      const s = byTask.get(taskId);
      if (!s) return undefined;
      return {
        subagentRunId: s.id,
        originRunId: s.originRunId,
        ...(s.parentId === undefined ? {} : { parentSubagentRunId: s.parentId }),
      };
    },
    closeAll({ message, code }) {
      const out = [...byTask.values()].map(({ id, originRunId }): SubagentOut => ({
        originRunId,
        events: [{ type: "SUBAGENT_ERROR", runId: originRunId, subagentRunId: id, message, code }],
      }));
      byTask.clear();
      byToolUse.clear();
      lastRunId = undefined;
      return out;
    },
  };
}
