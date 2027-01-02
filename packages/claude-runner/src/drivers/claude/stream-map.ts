import { randomUUID } from "node:crypto";
import type { ErrorCode, RunEventBody } from "@dodok/shared";
import { LONG_COMMAND_NOTE, LONG_COMMAND_REASON } from "../../approval-text";
import { NO_MASK, type PathMasker } from "../../mask";
import { ABORTED_STOP_REASON } from "../../sink";
import type { SdkMessage } from "./sdk";

// SDK 스트림 → RunEvent. 대응표의 정본은 ADR 0007 「설계에 주는 제약과 추천」 4 의 `RunEvent` 대응 표 —
// 여기서 달라진 것만 적는다:
// - 도구 인자는 델타마다가 아니라 블록이 끝날 때 한 번에 낸다(OpenClaw 경로도 인자를 한 번에 싣는다). 델타 조각에
//   걸친 호스트 경로를 가리려면 전체 글이 있어야 한다
// - 러너는 수명 변형(RUN_*)을 내지 않는다(조율자 판정 R1) — interrupt 로 끝난 턴은 `final`(text 빈 글·stopReason
//   "aborted", 러너를 끄느라 멈췄으면 "runner_shutdown"), result 의 오류는 `error`(run.error)로. 러너 어댑터가 run.event 의 수명 변형을 허용 목록으로 거른다(태스크 3)
// - 답 글 델타는 마지막 공백 뒤 꼬리를 쥐었다가 다음 델타·블록 끝에서 가려 낸다 — 델타 둘에 걸친 경로를 가리려면
//   이어 붙여야 한다(mask.ts safeCut)
// - 서브에이전트는 `subagents.ts` — 여기서는 서브에이전트 안(parent_tool_use_id 가 있는) 스트림을 버린다. 서브에이전트 활동을 모르는
//   서버에 붙었을 때만(legacySubagents) 시작·끝 줄을 여기서 낸다
// - thinking 블록은 REASONING_MESSAGE_*(id 는 「API 메시지 id:thinking:블록 인덱스」)로 — 글은 답 글처럼 꼬리를 쥐었다
//   가려 낸다. 빈 델타·signature_delta·redacted_thinking 은 내지 않는다(요약이 비면 START/END 만 간다)

export { ABORTED_STOP_REASON };

/** 도구 결과는 OpenClaw 경로(openclaw-adapter gateway/events.ts TOOL_RESULT_MAX)와 같은 길이로 자른다 */
export const TOOL_RESULT_MAX = 2000;
const ERROR_MESSAGE_MAX = 2000;
/** SUBAGENT_ERROR 의 글 — 알림 summary 는 서브에이전트의 마지막 글 전체라 앞만 싣는다 */
export const SUBAGENT_ERROR_MAX = 300;

/** 그 프롬프트 턴의 result — 런 비용(costUsd)은 세션 누적값의 차이라 run.ts 가 계산한다 */
export type RunnerRunFinalBody = {
  text: string;
  stopReason: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    /** 그 턴 마지막 API 호출의 입력+캐시 토큰 — 상태 줄의 컨텍스트 %(세션 설정 스펙 5.6) */
    contextTokens?: number;
    contextWindow?: number;
  };
  totalCostUsd?: number;
};

export type MapItem = {
  event?: RunEventBody;
  final?: RunnerRunFinalBody;
  error?: { code: ErrorCode; message: string };
};

// 로그인이 안 됐거나 풀린 CLI 가 내는 글. 표지가 있으면 PROVIDER_AUTH(카드 문구 「러너의 Claude Code 로그인을 확인하세요」)
const AUTH_FAILURE =
  /authentication[_ ]failed|not logged in|invalid api key|please run \/login|oauth token has expired|\b401\b/i;
export const isAuthFailureText = (text: string): boolean => AUTH_FAILURE.test(text);

type Block =
  | { kind: "text"; pending: string }
  | { kind: "reasoning"; id: string; pending: string }
  | { kind: "tool"; id: string; args: string }
  | { kind: "other" };

// SDK 메시지 유니온은 크고 판본마다 필드가 는다 — 쓰는 필드만 느슨하게 읽는다
type Loose = {
  type?: string;
  subtype?: string;
  parent_tool_use_id?: string | null;
  error?: string;
  event?: {
    type?: string;
    index?: number;
    message?: { id?: string };
    content_block?: { type?: string; id?: string; name?: string };
    delta?: { type?: string; text?: string; thinking?: string; partial_json?: string };
  };
  message?: { content?: unknown; model?: string; usage?: Loose["usage"] };
  // result
  is_error?: boolean;
  num_turns?: number;
  result?: string;
  stop_reason?: string | null;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  };
  errors?: string[];
  // system/task_*
  task_id?: string;
  task_type?: string;
  description?: string;
  subagent_type?: string;
  status?: string;
  summary?: string;
  modelUsage?: Record<string, { contextWindow?: number } | undefined>;
};

export function toolResultText(content: unknown, mask: PathMasker): string {
  if (typeof content === "string") return mask(content);
  if (!Array.isArray(content))
    return content === undefined || content === null ? "" : JSON.stringify(mask.value(content));
  return content
    .map((b: { type?: string; text?: string }) =>
      b?.type === "text" ? mask(b.text ?? "") : `[${b?.type ?? "?"}]`,
    )
    .join("\n");
}

/** 활동의 그 줄에 보일 결과. 러너가 막은 명령은 에이전트에게 준 글이 결과로 오므로 사람이 읽을 까닭으로 바꾼다 */
export function shownResult(b: { content?: unknown; is_error?: boolean }, mask: PathMasker): string {
  const text = toolResultText(b.content, mask);
  return b.is_error && text === LONG_COMMAND_NOTE ? LONG_COMMAND_REASON : text.slice(0, TOOL_RESULT_MAX);
}

// result.usage 는 그 턴 API 호출의 합(ADR 0007 4.8) — 입력은 캐시 쓰기·읽기까지 더한 처리량
function usageOf(u: Loose["usage"]): RunnerRunFinalBody["usage"] {
  if (!u) return undefined;
  const inputTokens =
    u.input_tokens === undefined
      ? undefined
      : u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  return { inputTokens, outputTokens: u.output_tokens };
}

/** 본 스레드의 마지막 assistant 메시지 — 그 usage 가 마지막 API 호출의 것이다(result.usage 는 턴의 합이라 컨텍스트 크기가 아니다) */
type LastCall = { model?: string; usage?: Loose["usage"] };

/**
 * 컨텍스트 사용량 — 마지막 호출의 input + cache_creation + cache_read, 창 크기는 result.modelUsage 의 그 모델(그 키가 없고 모델이 하나뿐이면
 * 그것). 둘 중 하나라도 모르면 싣지 않는다
 */
function contextOf(r: Loose, last: LastCall): { contextTokens: number; contextWindow: number } | undefined {
  const u = last.usage;
  if (!u || u.input_tokens === undefined) return undefined;
  const entries = Object.entries(r.modelUsage ?? {});
  const entry =
    (last.model === undefined ? undefined : r.modelUsage?.[last.model]) ??
    (entries.length === 1 ? entries[0]?.[1] : undefined);
  const contextWindow = entry?.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) || contextWindow < 1)
    return undefined;
  return {
    contextTokens: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    contextWindow,
  };
}

function finalOf(r: Loose, text: string, stopReason: string, last: LastCall = {}): RunnerRunFinalBody {
  const context = contextOf(r, last);
  const summed = usageOf(r.usage);
  const usage = summed || context ? { ...summed, ...context } : undefined;
  return {
    text,
    stopReason,
    ...(usage ? { usage } : {}),
    ...(typeof r.total_cost_usd === "number" ? { totalCostUsd: r.total_cost_usd } : {}),
  };
}

export function createStreamMapper(
  now: () => number,
  /** command — 명령 런(에이전트 명령 C13·C17). 모델 없이 끝난 result(num_turns 0)도 런의 끝이다 */
  /**
   * legacySubagents — 서버가 기능 subagentEvents 를 알리지 않았다(서브에이전트 보기 스펙 S13). 그때는 이 런이 도는 동안의 SUBAGENT_* 를
   * 여기서 내고 옛 서버가 읽는 label 도 싣는다. newId — 그 subagentRunId(시험이 바꿔 끼운다)
   */
  opts: {
    runId: string;
    mask?: PathMasker;
    command?: boolean;
    legacySubagents?: boolean;
    newId?: () => string;
  },
): { map(m: SdkMessage): MapItem[]; markInterrupted(stopReason?: string): void } {
  const { runId } = opts;
  const mask = opts.mask ?? NO_MASK;
  let messageId = "";
  let textStarted = false;
  let blocks = new Map<number, Block>();
  const toolStartedAt = new Map<string, number>();
  let interrupted = false;
  let interruptStopReason = ABORTED_STOP_REASON;
  let authFailed = false;
  let lastCall: LastCall = {};
  // 서브에이전트 작업 id → 그 런 이벤트의 subagentRunId
  const subagents = new Map<string, string>();
  const newId = opts.newId ?? randomUUID;

  const errorItem = (code: ErrorCode, message: string): MapItem => ({
    error: { code, message: mask(message).slice(0, ERROR_MESSAGE_MAX) },
  });

  const content = (delta: string): MapItem[] =>
    delta ? [{ event: { type: "TEXT_MESSAGE_CONTENT", runId, messageId, delta } }] : [];

  const reasoning = (id: string, delta: string): MapItem[] =>
    delta ? [{ event: { type: "REASONING_MESSAGE_CONTENT", runId, messageId: id, delta } }] : [];

  // 쥔 꼬리를 모두 가려 낸다 — 블록 끝·API 메시지 끝
  function flushText(): MapItem[] {
    const out: MapItem[] = [];
    for (const b of blocks.values()) {
      if (b.kind !== "text" || !b.pending) continue;
      out.push(...content(mask(b.pending)));
      b.pending = "";
    }
    return out;
  }

  function mapStream(e: NonNullable<Loose["event"]>): MapItem[] {
    switch (e.type) {
      case "message_start":
        messageId = e.message?.id ?? "";
        textStarted = false;
        blocks = new Map();
        return [];
      case "content_block_start": {
        const b = e.content_block;
        const index = e.index ?? -1;
        if (b?.type === "text") {
          blocks.set(index, { kind: "text", pending: "" });
          if (textStarted) return [];
          textStarted = true;
          return [{ event: { type: "TEXT_MESSAGE_START", runId, messageId, role: "assistant" } }];
        }
        if (b?.type === "thinking") {
          const id = `${messageId}:thinking:${index}`;
          blocks.set(index, { kind: "reasoning", id, pending: "" });
          return [{ event: { type: "REASONING_MESSAGE_START", runId, messageId: id } }];
        }
        if (b?.type === "tool_use" && b.id) {
          blocks.set(index, { kind: "tool", id: b.id, args: "" });
          toolStartedAt.set(b.id, now());
          return [
            {
              event: {
                type: "TOOL_CALL_START",
                runId,
                toolCallId: b.id,
                toolCallName: b.name ?? "",
                ...(messageId ? { parentMessageId: messageId } : {}),
              },
            },
          ];
        }
        blocks.set(index, { kind: "other" });
        return [];
      }
      case "content_block_delta": {
        const block = blocks.get(e.index ?? -1);
        const d = e.delta;
        if (block?.kind === "text" && d?.type === "text_delta" && d.text) {
          const text = block.pending + d.text;
          const cut = mask.safeCut(text);
          block.pending = text.slice(cut);
          return content(mask(text.slice(0, cut)));
        }
        if (block?.kind === "reasoning" && d?.type === "thinking_delta" && d.thinking) {
          const text = block.pending + d.thinking;
          const cut = mask.safeCut(text);
          block.pending = text.slice(cut);
          return reasoning(block.id, mask(text.slice(0, cut)));
        }
        if (block?.kind === "tool" && d?.type === "input_json_delta") block.args += d.partial_json ?? "";
        return [];
      }
      case "content_block_stop": {
        const block = blocks.get(e.index ?? -1);
        if (block?.kind === "text") {
          const out = content(mask(block.pending));
          block.pending = "";
          return out;
        }
        if (block?.kind === "reasoning") {
          const out = reasoning(block.id, mask(block.pending));
          block.pending = "";
          return [...out, { event: { type: "REASONING_MESSAGE_END", runId, messageId: block.id } }];
        }
        if (block?.kind !== "tool") return [];
        return [
          ...(block.args
            ? [
                {
                  event: {
                    type: "TOOL_CALL_ARGS",
                    runId,
                    toolCallId: block.id,
                    delta: mask.json(block.args),
                  },
                } as const,
              ]
            : []),
          { event: { type: "TOOL_CALL_END", runId, toolCallId: block.id } },
        ];
      }
      case "message_stop": {
        if (!textStarted) return [];
        textStarted = false;
        return [...flushText(), { event: { type: "TEXT_MESSAGE_END", runId, messageId } }];
      }
      default:
        return [];
    }
  }

  function mapToolResults(content: unknown): MapItem[] {
    if (!Array.isArray(content)) return [];
    const out: MapItem[] = [];
    for (const b of content as Array<{
      type?: string;
      tool_use_id?: string;
      content?: unknown;
      is_error?: boolean;
    }>) {
      if (b?.type !== "tool_result" || !b.tool_use_id) continue;
      const started = toolStartedAt.get(b.tool_use_id);
      toolStartedAt.delete(b.tool_use_id);
      out.push({
        event: {
          type: "TOOL_CALL_RESULT",
          runId,
          toolCallId: b.tool_use_id,
          content: shownResult(b, mask),
          ok: !b.is_error,
          ...(started === undefined ? {} : { durationMs: Math.max(0, Math.round(now() - started)) }),
        },
      });
    }
    return out;
  }

  function mapTask(x: Loose): MapItem[] {
    if (!x.task_id) return [];
    if (x.subtype === "task_started" && x.task_type === "local_agent") {
      if (subagents.has(x.task_id)) return [];
      const subagentRunId = newId();
      subagents.set(x.task_id, subagentRunId);
      const name = mask(x.subagent_type || x.description || "subagent").slice(0, 200);
      return [
        {
          event: {
            type: "SUBAGENT_STARTED",
            runId,
            subagentRunId,
            name,
            label: name,
          },
        },
      ];
    }
    if (x.subtype === "task_notification") {
      const subagentRunId = subagents.get(x.task_id);
      if (!subagentRunId) return [];
      subagents.delete(x.task_id);
      if (x.status === "completed") return [{ event: { type: "SUBAGENT_FINISHED", runId, subagentRunId } }];
      const message = mask(x.summary || x.status || "error").slice(0, SUBAGENT_ERROR_MAX);
      return [{ event: { type: "SUBAGENT_ERROR", runId, subagentRunId, message } }];
    }
    return [];
  }

  function mapResult(r: Loose): MapItem[] {
    // resume 직후 앞 프로세스의 백그라운드 셸 알림과 함께 프롬프트와 무관한 빈 result 가 먼저 온다(ADR 0007 4.3) —
    // 런의 끝으로 읽으면 답이 비고 진짜 턴이 버려진다. 명령 런은 다르다 — CLI 가 모델 없이 처리한 명령(`/context`·`/compact`)은
    // num_turns 0 result 하나로 끝난다(스파이크 4절). 그 result 를 버리면 런이 「응답 중」으로 남는다
    if (r.subtype === "success" && r.num_turns === 0 && !opts.command) return [];
    if (r.subtype === "success") {
      // API 오류로 끝난 턴도 success 로 온다 — result 가 오류 글이다
      if (r.is_error) {
        const text = r.result ?? "";
        return [
          errorItem(authFailed || isAuthFailureText(text) ? "PROVIDER_AUTH" : "INTERNAL", text || "error"),
        ];
      }
      // 답은 result 글이다 — assistant 메시지 글은 모으지 않는다. `/compact` 는 앞 턴 글을 assistant 로 다시 내고 result 는 빈 글이다
      // (local_command — 스파이크 4절). 빈 글이면 서버가 「`/이름` 완료」 한 줄로 닫는다
      return [{ final: finalOf(r, mask(r.result ?? ""), r.stop_reason ?? "end_turn", lastCall) }];
    }
    if (interrupted && r.subtype === "error_during_execution") {
      return [{ final: finalOf(r, "", interruptStopReason, lastCall) }];
    }
    const text = (r.errors ?? []).join("; ") || r.subtype || "error";
    return [errorItem(authFailed || isAuthFailureText(text) ? "PROVIDER_AUTH" : "INTERNAL", text)];
  }

  return {
    /** stopReason — interrupt 로 끝난 턴의 final 에 실을 값(러너 종료면 runner_shutdown, 기본 aborted) */
    markInterrupted: (stopReason: string = ABORTED_STOP_REASON) => {
      interrupted = true;
      interruptStopReason = stopReason;
    },
    map(m) {
      const x = m as unknown as Loose;
      if (x.parent_tool_use_id) return [];
      switch (x.type) {
        case "stream_event":
          return x.event ? mapStream(x.event) : [];
        case "user":
          return mapToolResults(x.message?.content);
        case "assistant":
          if (x.error === "authentication_failed") authFailed = true;
          if (x.message?.usage) lastCall = { model: x.message.model, usage: x.message.usage };
          return [];
        case "result":
          return mapResult(x);
        case "system":
          return opts.legacySubagents ? mapTask(x) : [];
        default:
          // system/*(thinking_tokens·status·init…)·tool_progress·rate_limit_event 등은 버린다(스펙 4.3)
          return [];
      }
    },
  };
}
