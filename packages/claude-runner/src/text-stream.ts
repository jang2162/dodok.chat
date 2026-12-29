import type { RunEventBody } from "@dodok/shared";
import type { PathMasker } from "./mask";

// 조각으로 오는 글과 추론을 활동으로 낸다 — Codex 와 OpenCode 가 함께 쓴다

type Open = { kind: "text" | "reasoning"; pending: string; seen: string };
export type TextStream = {
  begin(id: string, kind: Open["kind"]): void;
  push(id: string, kind: Open["kind"], delta: string): void;
  /** whole 이 있으면 조각으로 오지 않은 나머지를 채운다 */
  end(id: string, whole: string | undefined): void;
  /** 열려 있고 이미 낸 글이 있나 */
  seen(id: string): boolean;
};

export function createTextStream(o: {
  runId: string;
  mask: PathMasker;
  emit: (event: RunEventBody) => void;
}): TextStream {
  const { runId, mask, emit } = o;
  const open = new Map<string, Open>();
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

  return { begin, push, end, seen: (id) => (open.get(id)?.seen ?? "") !== "" };
}
