import { randomUUID } from "node:crypto";
import {
  type RunEventBody,
  SUBAGENT_BLOCK_MAX,
  SUBAGENT_EVENTS_MAX,
  SUBAGENT_TRUNCATED_EVENT,
} from "@dodok/shared";
import type { PathMasker } from "../../mask";
import { createTextStream } from "../../text-stream";
import { SUBAGENT_ERROR_MAX, TOOL_RESULT_MAX } from "../claude/stream-map";
import { editsOf } from "../codex/stream-map";
import type { OpenCodeEvent } from "./server";

// 서버의 이벤트 → 우리 활동과 최종 답, 그리고 실행이 끝났는지. 도구의 이름과 인자는 화면이 아는 꼴로 낸다(apps/web activity/toolView.ts).
// 서브에이전트는 자기 세션에서 돌고 이벤트의 sessionID 로 가른다. 맡긴 쪽은 먼저 끝났다가 맡은 쪽이 끝나면 다시 깨어난다

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const count = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0);

type Call = { id: string; name: string; args: unknown };

/** `*** Begin Patch` 꼴의 글을 파일마다 */
export function patchCalls(id: string, patch: string): Call[] {
  const calls: Call[] = [];
  for (const part of patch.split(/^(?=\*\*\* (?:Add|Update|Delete) File: )/m)) {
    const head = /^\*\*\* (Add|Update|Delete) File: (.+)\n?/.exec(part);
    if (!head) continue;
    const file_path = head[2]!.trim();
    const body = part.slice(head[0].length).replace(/^\*\*\* End Patch[\s\S]*$/m, "");
    // 승인 카드는 부른 번호로 이 줄을 찾는다 — 첫 파일이 그 번호를 갖는다
    const call = calls.length === 0 ? id : `${id}:${calls.length}`;
    if (head[1] === "Add")
      calls.push({
        id: call,
        name: "Write",
        args: { file_path, content: body.replace(/^\+/gm, "").replace(/\n$/, "") },
      });
    else if (head[1] === "Delete") calls.push({ id: call, name: "Delete", args: { file_path } });
    else {
      const moved = /^\*\*\* Move to: (.+)$/m.exec(body)?.[1]?.trim();
      calls.push({
        id: call,
        name: "MultiEdit",
        args: { file_path, ...(moved === undefined ? {} : { moved_to: moved }), edits: editsOf(body) },
      });
    }
  }
  return calls.length > 0 ? calls : [{ id, name: "patch", args: { patchText: patch } }];
}

function callsOf(id: string, name: string, input: Record<string, unknown>): Call[] {
  const one = (as: string, args: object): Call[] => [{ id, name: as, args }];
  const file_path = text(input.path) ?? "";
  switch (name) {
    case "shell": {
      const { command, description: _, workdir, ...options } = input;
      return one("Shell", { command, ...(workdir === undefined ? {} : { cwd: workdir }), ...options });
    }
    case "read":
      return one("Read", { file_path });
    case "write":
      return one("Write", { file_path, content: input.content });
    case "edit":
      return one("Edit", {
        file_path,
        old_string: input.oldString,
        new_string: input.newString,
        ...(input.replaceAll === true ? { replace_all: true } : {}),
      });
    case "patch":
      return patchCalls(id, text(input.patchText) ?? "");
    case "glob":
    case "grep":
      return one(name === "glob" ? "Glob" : "Grep", input);
    case "subagent":
      return one("Agent", { description: input.description, prompt: input.prompt });
    default:
      return one(name.startsWith("dodok_") ? `mcp__dodok__${name.slice(6)}` : name, input);
  }
}

const NOT_APPROVED = "승인되지 않아 실행하지 않았습니다";
/** 맡은 쪽이 끝난 뒤 맡긴 쪽이 깨어나기를 기다리는 시간 — 재니 30ms 안이었다 */
const WAKE_GRACE_MS = 2_000;

export type OpenCodeUsage = {
  inputTokens: number;
  outputTokens: number;
  contextTokens?: number;
  contextWindow?: number;
};
type Sub = { id: string; parentId: string | undefined; count: number; truncated: boolean };

export function createOpenCodeMapper(o: {
  runId: string;
  /** 이 실행의 세션 */
  root: string;
  mask: PathMasker;
  contextWindow?: number | undefined;
  /** 묻지 않고 거절한 까닭 — 부른 번호로 */
  refusalOf: (callId: string) => string | undefined;
  /** 서버가 서브에이전트의 소속을 안다 — 모르면 그 활동이 본 답에 섞이므로 내지 않는다 */
  subagents: boolean;
  emit: (event: RunEventBody) => void;
  now?: () => number;
}): {
  onEvent(event: OpenCodeEvent): void;
  answer(): string;
  usage(): OpenCodeUsage | undefined;
  /** 실행이 끝났다 — 맡긴 일까지. 실패했으면 그 오류 */
  readonly settled: Promise<{ error?: unknown }>;
  /** 아직 도는 서브에이전트를 멈춘 것으로 닫는다 */
  close(): void;
} {
  const { runId, root, mask, emit } = o;
  const now = o.now ?? Date.now;
  const stream = createTextStream({ runId, mask, emit });
  const names = new Map<string, string>();
  const calls = new Map<string, { made: Call[]; began: number }>();
  /** 도는 서브에이전트 — 세션 번호로 */
  const subs = new Map<string, Sub>();
  const active = new Set<string>();
  const inbox = new Set<unknown>();
  let answer: string[] = [];
  let usage: OpenCodeUsage | undefined;
  let result: { error?: unknown } | undefined;
  let wake: NodeJS.Timeout | undefined;
  let owed = false;
  let settle!: (r: { error?: unknown }) => void;
  const settled = new Promise<{ error?: unknown }>((resolve) => (settle = resolve));

  /** 맡긴 일이 모두 끝나고, 그 결과를 읽은 뒤의 답까지 나왔나 */
  function check() {
    clearTimeout(wake);
    if (result === undefined || active.size > 0 || inbox.size > 0) return;
    const done = result;
    if (!owed) return settle(done);
    wake = setTimeout(() => settle(done), WAKE_GRACE_MS);
  }

  /** 서브에이전트 안의 활동은 끝난 블록만 통째로 낸다. 상한을 넘으면 한 번 알리고 버린다 */
  function inside(sub: Sub, events: RunEventBody[]) {
    if (!o.subagents || sub.truncated) return;
    // 표지 자리 하나를 남긴다 — 서버도 같은 상한으로 센다
    if (sub.count + events.length > SUBAGENT_EVENTS_MAX - 1) {
      sub.truncated = true;
      emit({ type: "CUSTOM", runId, name: SUBAGENT_TRUNCATED_EVENT, subagentRunId: sub.id });
      return;
    }
    sub.count += events.length;
    for (const event of events) emit({ ...event, subagentRunId: sub.id } as RunEventBody);
  }
  const out = (session: string, events: RunEventBody[]) => {
    const sub = subs.get(session);
    if (session === root) for (const event of events) emit(event);
    else if (sub) inside(sub, events);
  };

  function block(kind: "text" | "reasoning", session: string, data: Record<string, unknown>, step: string) {
    const id = `${text(data.assistantMessageID) ?? ""}:${kind}:${String(data.ordinal ?? 0)}`;
    const whole = text(data.text);
    if (session === root) {
      if (step === "started") stream.begin(id, kind);
      else if (step === "delta") stream.push(id, kind, text(data.delta) ?? "");
      else {
        stream.begin(id, kind);
        stream.end(id, whole);
        if (kind === "text" && whole?.trim()) answer.push(whole.trim());
      }
      return;
    }
    const sub = subs.get(session);
    const delta = mask(whole ?? "").slice(0, SUBAGENT_BLOCK_MAX);
    if (step !== "ended" || !sub || delta === "") return;
    const at = { runId, messageId: `${sub.id}:${id}` };
    inside(
      sub,
      kind === "text"
        ? [
            { type: "TEXT_MESSAGE_START", ...at, role: "assistant" },
            { type: "TEXT_MESSAGE_CONTENT", ...at, delta },
            { type: "TEXT_MESSAGE_END", ...at },
          ]
        : [
            { type: "REASONING_MESSAGE_START", ...at },
            { type: "REASONING_MESSAGE_CONTENT", ...at, delta },
            { type: "REASONING_MESSAGE_END", ...at },
          ],
    );
  }

  function finished(session: string, data: Record<string, unknown>, key: string, failed: boolean) {
    const call = calls.get(key);
    calls.delete(key);
    names.delete(key);
    if (!call) return;
    const metadata = record(data.metadata);
    const code = metadata.exit;
    const error = record(data.error);
    let content: string;
    if (error.type === "permission.rejected") content = o.refusalOf(text(data.id) ?? "") ?? NOT_APPROVED;
    else if (failed) content = mask(text(error.message) ?? "");
    else {
      const parts = (Array.isArray(data.content) ? data.content : []).map((c) => text(record(c).text) ?? "");
      const bad = typeof code === "number" && code !== 0;
      // 종료 코드는 앞에 둔다 — 길면 뒤가 잘린다
      content = `${bad ? `Exit code ${code}\n` : ""}${mask(parts.filter((p) => !bad || !/^Exit code: \d+$/.test(p)).join(""))}`;
    }
    const ok = !failed && (typeof code !== "number" || code === 0);
    out(
      session,
      call.made.map((c) => ({
        type: "TOOL_CALL_RESULT",
        runId,
        toolCallId: c.id,
        content: content.slice(0, TOOL_RESULT_MAX),
        ok,
        durationMs: Math.max(0, Math.round(now() - call.began)),
      })),
    );
  }

  function measure(session: string, data: Record<string, unknown>) {
    const tokens = record(data.tokens);
    const cache = record(tokens.cache);
    const input = count(tokens.input) + count(cache.read) + count(cache.write);
    const output = count(tokens.output) + count(tokens.reasoning);
    if (input + output === 0) return;
    usage = {
      ...usage,
      inputTokens: (usage?.inputTokens ?? 0) + input,
      outputTokens: (usage?.outputTokens ?? 0) + output,
      ...(session === root && o.contextWindow !== undefined
        ? { contextTokens: input, contextWindow: o.contextWindow }
        : {}),
    };
  }

  function subStarted(parent: string, callId: string, session: string) {
    if (subs.has(session)) return;
    const args = record(calls.get(JSON.stringify([parent, callId]))?.made[0]?.args);
    const name = mask(text(args.description) ?? "").slice(0, 200) || "subagent";
    const sub: Sub = { id: randomUUID(), parentId: subs.get(parent)?.id, count: 1, truncated: false };
    subs.set(session, sub);
    if (o.subagents)
      emit({
        type: "SUBAGENT_STARTED",
        runId,
        subagentRunId: sub.id,
        name,
        parentToolCallId: callId,
        ...(sub.parentId === undefined ? {} : { parentSubagentRunId: sub.parentId }),
        background: true,
      });
  }
  function subEnded(session: string, failure: { message: string; code: string } | undefined) {
    const sub = subs.get(session);
    if (!sub) return;
    subs.delete(session);
    if (!o.subagents) return;
    emit(
      failure === undefined
        ? { type: "SUBAGENT_FINISHED", runId, subagentRunId: sub.id }
        : { type: "SUBAGENT_ERROR", runId, subagentRunId: sub.id, ...failure },
    );
  }

  return {
    settled,
    onEvent({ type, data }) {
      const session = text(data.sessionID);
      if (session === undefined) return;
      const key = JSON.stringify([session, data.id]);
      const part = /^session\.(text|reasoning)\.(started|delta|ended)$/.exec(type);
      if (part) return block(part[1] as "text" | "reasoning", session, data, part[2]!);
      switch (type) {
        case "session.step.started":
          if (session === root) answer = [];
          return;
        case "session.step.ended":
          return measure(session, data);
        case "session.tool.input.started":
          return void names.set(key, text(data.name) ?? "");
        case "session.tool.called": {
          const id = text(data.id);
          if (id === undefined || calls.has(key)) return;
          const made = callsOf(id, names.get(key) ?? "", record(data.input));
          calls.set(key, { made, began: now() });
          return out(
            session,
            made.flatMap((c): RunEventBody[] => [
              { type: "TOOL_CALL_START", runId, toolCallId: c.id, toolCallName: c.name },
              { type: "TOOL_CALL_ARGS", runId, toolCallId: c.id, delta: mask.json(JSON.stringify(c.args)) },
              { type: "TOOL_CALL_END", runId, toolCallId: c.id },
            ]),
          );
        }
        case "session.tool.progress": {
          const child = text(record(data.metadata).sessionID);
          if (child !== undefined && names.get(key) === "subagent")
            subStarted(session, text(data.id) ?? "", child);
          return;
        }
        case "session.tool.success":
        case "session.tool.failed":
          return finished(session, data, key, type === "session.tool.failed");
        case "session.inbox.enqueued":
          if (session === root) {
            inbox.add(data.inboxID);
            owed = false;
          }
          return;
        case "session.inbox.delivered":
        case "session.inbox.cancelled":
          if (session === root) inbox.delete(data.inboxID);
          return check();
        case "session.execution.started":
          active.add(session);
          if (session === root) {
            owed = false;
            result = undefined;
          }
          return;
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted": {
          active.delete(session);
          const error = record(data.error);
          const failed = !type.endsWith("succeeded");
          if (session === root) {
            result = failed ? { error: data.error } : {};
            // 실패한 실행은 맡긴 일을 기다리지 않는다
            if (failed) return settle(result);
          } else {
            owed = true;
            subEnded(
              session,
              failed
                ? {
                    message: mask(text(error.message) ?? "중단되었습니다").slice(0, SUBAGENT_ERROR_MAX),
                    code: (text(error.type) || type.split(".").at(-1)!).slice(0, 64),
                  }
                : undefined,
            );
          }
          return check();
        }
      }
    },
    /** 채널에 남는 것은 마지막 단계의 글이다 */
    answer: () => answer.join("\n\n"),
    usage: () => usage,
    close() {
      clearTimeout(wake);
      for (const session of subs.keys())
        subEnded(session, { message: "실행이 끝나 중단되었습니다", code: "stopped" });
    },
  };
}
