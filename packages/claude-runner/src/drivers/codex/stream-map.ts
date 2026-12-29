import type { RunEventBody } from "@dodok/shared";
import type { PathMasker } from "../../mask";
import { TOOL_RESULT_MAX, toolResultText } from "../claude/stream-map";

// app-server 의 알림 → 우리 활동과 최종 답. 알림의 모양은 판마다 는다 — 아는 칸만 읽고 모르는 항목은 버린다.
// 도구의 이름과 인자는 화면이 아는 꼴로 낸다(apps/web activity/toolView.ts): 명령은 Shell, 파일 변경은 파일마다 Write·MultiEdit·Delete

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;

/** `/bin/zsh -lc '…'` 의 안쪽. 셸의 따옴표를 풀어 낱말이 정확히 하나일 때만 — 아니면 그대로 */
export function innerCommand(line: string): string {
  const m = /^\S*\/(?:ba|z|da)?sh -l?c ([\s\S]+)$/.exec(line);
  if (!m) return line;
  const word =
    /^(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s'"\\])+$/.test(m[1]!) &&
    [...m[1]!.matchAll(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])|([^\s'"\\])/g)]
      .map(([, single, double, escaped, plain]) =>
        single !== undefined
          ? single
          : double !== undefined
            ? double.replace(/\\([$`"\\])/g, "$1")
            : (escaped ?? plain),
      )
      .join("");
  return word === false ? line : word;
}

/** 통합 diff 의 덩이마다 앞뒤 글 */
export function editsOf(diff: string): { old_string: string; new_string: string }[] {
  const edits: { before: string[]; after: string[] }[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) {
      edits.push({ before: [], after: [] });
      continue;
    }
    const at = edits.at(-1);
    // 파일 끝의 줄바꿈이 없다는 표시(`\ No newline…`)와 덩이 앞의 머리말은 버린다
    if (!at || !/^[ +-]/.test(line)) continue;
    if (line[0] !== "+") at.before.push(line.slice(1));
    if (line[0] !== "-") at.after.push(line.slice(1));
  }
  return edits.map((e) => ({ old_string: e.before.join("\n"), new_string: e.after.join("\n") }));
}

type Call = { id: string; name: string; args: unknown };

function callsOf(item: Record<string, unknown>, workdirPath: (p: string) => string): Call[] {
  const id = text(item.id);
  if (id === undefined) return [];
  switch (item.type) {
    case "commandExecution": {
      const cwd = text(item.cwd);
      const place = cwd === undefined ? "." : workdirPath(cwd);
      return [
        {
          id,
          name: "Shell",
          args: { command: innerCommand(text(item.command) ?? ""), ...(place === "." ? {} : { cwd }) },
        },
      ];
    }
    case "fileChange":
      return (Array.isArray(item.changes) ? item.changes : []).map((raw, i): Call => {
        const change = record(raw);
        const kind = record(change.kind);
        const diff = text(change.diff) ?? "";
        const file_path = text(change.path) ?? "";
        // 승인 카드는 항목의 번호로 이 줄을 찾는다 — 첫 파일이 그 번호를 갖는다
        const call = i === 0 ? id : `${id}:${i}`;
        if (kind.type === "add") return { id: call, name: "Write", args: { file_path, content: diff } };
        if (kind.type === "delete") return { id: call, name: "Delete", args: { file_path } };
        const moved = text(kind.move_path);
        return {
          id: call,
          name: "MultiEdit",
          args: { file_path, ...(moved === undefined ? {} : { moved_to: moved }), edits: editsOf(diff) },
        };
      });
    case "mcpToolCall":
      return [{ id, name: `mcp__${text(item.server)}__${text(item.tool)}`, args: item.arguments ?? {} }];
    case "imageView":
      return [{ id, name: "ViewImage", args: { path: item.path } }];
    default:
      return [];
  }
}

const NOT_APPROVED = "승인되지 않아 실행하지 않았습니다";

export type CodexUsage = {
  inputTokens: number;
  outputTokens: number;
  contextTokens?: number;
  contextWindow?: number;
};

export function createCodexMapper(o: {
  runId: string;
  threadId: string;
  mask: PathMasker;
  /** 묻지 않고 거절한 까닭 — 항목의 번호로 */
  refusalOf: (itemId: string) => string | undefined;
  emit: (event: RunEventBody) => void;
}): {
  onNotification(method: string, params: unknown): void;
  /** 채널에 올릴 답 */
  answer(): string;
  usage(): CodexUsage | undefined;
} {
  const { runId, mask, emit } = o;
  type Open = { kind: "text" | "reasoning"; pending: string; seen: string };
  const open = new Map<string, Open>();
  const calls = new Map<string, Call[]>();
  const messages: { text: string; phase: unknown; async: boolean }[] = [];
  let base: { input: number; output: number } | undefined;
  let usage: CodexUsage | undefined;

  const TYPE = { text: "TEXT_MESSAGE", reasoning: "REASONING_MESSAGE" } as const;
  /** 글을 낸 말 */
  const said = new Set<string>();
  const say = (messageId: string, kind: Open["kind"], delta: string) => {
    if (!delta) return;
    // 화면은 실행의 글을 말의 번호와 상관없이 이어 붙인다 — 새 말이면 줄을 띄운다
    const gap = kind === "text" && said.size > 0 && !said.has(messageId) ? "\n\n" : "";
    if (kind === "text") said.add(messageId);
    emit({ type: `${TYPE[kind]}_CONTENT`, runId, messageId, delta: gap + delta });
  };
  function begin(id: string, kind: Open["kind"]): Open {
    const known = open.get(id);
    if (known) return known;
    const made: Open = { kind, pending: "", seen: "" };
    open.set(id, made);
    emit(
      kind === "text"
        ? { type: "TEXT_MESSAGE_START", runId, messageId: id, role: "assistant" }
        : { type: "REASONING_MESSAGE_START", runId, messageId: id },
    );
    return made;
  }
  /** 델타 둘에 걸친 경로를 가리려고 꼬리를 쥔다 */
  function push(id: string, kind: Open["kind"], delta: string) {
    const at = begin(id, kind);
    at.seen += delta;
    const all = at.pending + delta;
    const cut = mask.safeCut(all);
    at.pending = all.slice(cut);
    say(id, kind, mask(all.slice(0, cut)));
  }
  function end(id: string, whole: string | undefined) {
    const at = open.get(id);
    if (!at) return;
    // 델타 없이 오는 글(묻는 도구)과 놓친 꼬리
    if (whole !== undefined && whole.startsWith(at.seen)) at.pending += whole.slice(at.seen.length);
    say(id, at.kind, mask(at.pending));
    emit({ type: `${TYPE[at.kind]}_END`, runId, messageId: id });
    open.delete(id);
  }

  function start(item: Record<string, unknown>) {
    const id = text(item.id);
    if (id === undefined) return;
    if (item.type === "agentMessage") begin(id, "text");
    else if (item.type === "reasoning") begin(id, "reasoning");
    else {
      if (calls.has(id)) return;
      const made = callsOf(item, (p) => mask.path(p));
      calls.set(id, made);
      for (const call of made) {
        emit({ type: "TOOL_CALL_START", runId, toolCallId: call.id, toolCallName: call.name });
        emit({
          type: "TOOL_CALL_ARGS",
          runId,
          toolCallId: call.id,
          delta: mask.json(JSON.stringify(call.args)),
        });
        emit({ type: "TOOL_CALL_END", runId, toolCallId: call.id });
      }
    }
  }

  function resultOf(item: Record<string, unknown>): { ok: boolean; content: string } {
    const ok = item.status === "completed";
    if (item.status === "declined")
      return { ok: false, content: o.refusalOf(text(item.id) ?? "") ?? NOT_APPROVED };
    switch (item.type) {
      case "commandExecution": {
        const output = mask(text(item.aggregatedOutput) ?? "");
        const code = item.exitCode;
        return {
          ok: ok && (code === 0 || code == null),
          content: typeof code === "number" && code !== 0 ? `Exit code ${code}\n${output}` : output,
        };
      }
      case "mcpToolCall": {
        const error = text(record(item.error).message);
        return {
          ok: ok && error === undefined,
          content: error === undefined ? toolResultText(record(item.result).content, mask) : mask(error),
        };
      }
      case "fileChange":
        return { ok, content: ok ? "" : "파일을 변경하지 못했습니다" };
      default:
        return { ok: true, content: "" };
    }
  }

  function complete(item: Record<string, unknown>) {
    const id = text(item.id);
    if (id === undefined) return;
    start(item);
    if (item.type === "agentMessage") {
      const whole = text(item.text) ?? "";
      messages.push({ text: whole, phase: item.phase, async: item.delivery === "async" });
      return end(id, whole);
    }
    if (item.type === "reasoning") return end(id, undefined);
    const made = calls.get(id) ?? [];
    calls.delete(id);
    if (made.length === 0) return;
    const { ok, content } = resultOf(item);
    const durationMs = count(item.durationMs);
    for (const call of made)
      emit({
        type: "TOOL_CALL_RESULT",
        runId,
        toolCallId: call.id,
        content: content.slice(0, TOOL_RESULT_MAX),
        ok,
        ...(durationMs === undefined ? {} : { durationMs }),
      });
  }

  /** `total` 은 이어 온 대화까지 더한 값이라 이 턴의 첫 호출 앞을 뺀다 */
  function measure(raw: unknown) {
    const all = record(raw);
    const [total, last] = [record(all.total), record(all.last)];
    const [input, output] = [count(total.inputTokens), count(total.outputTokens)];
    const [lastInput, lastOutput] = [count(last.inputTokens), count(last.outputTokens)];
    if (input === undefined || output === undefined || lastInput === undefined || lastOutput === undefined)
      return;
    base ??= { input: input - lastInput, output: output - lastOutput };
    const window = count(all.modelContextWindow);
    usage = {
      inputTokens: Math.max(0, input - base.input),
      outputTokens: Math.max(0, output - base.output),
      ...(window === undefined || window < 1 ? {} : { contextTokens: lastInput, contextWindow: window }),
    };
  }

  let turnId: string | undefined;
  return {
    onNotification(method, params) {
      const p = record(params);
      if (p.threadId !== o.threadId) return;
      switch (method) {
        case "turn/started":
          turnId = text(record(p.turn).id);
          return;
        case "item/started":
          return start(record(p.item));
        case "item/completed":
          return complete(record(p.item));
        case "item/agentMessage/delta":
        case "item/reasoning/summaryTextDelta": {
          const [id, delta] = [text(p.itemId), text(p.delta)];
          if (id && delta) push(id, method === "item/agentMessage/delta" ? "text" : "reasoning", delta);
          return;
        }
        case "item/reasoning/summaryPartAdded": {
          const id = text(p.itemId);
          if (id && open.get(id)?.seen) push(id, "reasoning", "\n\n");
          return;
        }
        case "thread/tokenUsage/updated":
          // 이어 연 스레드는 앞 턴의 값을 먼저 알린다
          if (turnId !== undefined && p.turnId === turnId) measure(p.tokenUsage);
          return;
      }
    },
    /**
     * 채널에 남는 것은 마지막 답이다. 실행 도중 사람에게 보낸 말과 물음(답을 기다리지 않는 도구)은 버리면 아무도 못 보므로 앞에 붙인다.
     * 답이라고 표시한 글이 없으면 마지막 글이 답이다
     */
    answer() {
      const marked = messages.some((m) => !m.async && isAnswer(m.phase));
      const last = messages.filter((m) => !m.async).at(-1);
      return messages
        .filter((m) => m.async || (marked ? isAnswer(m.phase) : m === last))
        .map((m) => m.text.trim())
        .filter((t) => t !== "")
        .join("\n\n");
    },
    usage: () => usage,
  };
}
const isAnswer = (phase: unknown) => phase === "final_answer" || phase === "partial_answer";
