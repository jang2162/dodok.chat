import type { RunnerApprovalRequested } from "@dodok/shared";
import { elide, SUMMARY_MAX } from "./approval-text";
import type { ApprovalOutcome } from "./sink";

// 드라이버가 만든 승인 카드를 띄우고 답을 기다린다 — Codex 와 OpenCode 가 함께 쓴다. 「항상 허용」 은 이 실행 동안 같은 것만 기억한다

export type ApprovalCardsDeps = {
  runId: string;
  sessionKey: string;
  emit: (request: RunnerApprovalRequested) => void;
  withdraw: (id: string) => void;
  waitDecision: (id: string, signal: AbortSignal) => Promise<ApprovalOutcome>;
  signal: AbortSignal;
};
export type ApprovalCard = {
  itemId: string;
  toolName: string;
  notice?: string;
  summary: string;
  args: string;
  /** 있으면 「항상 허용」 을 낸다 */
  key?: string;
};

export function createApprovalCards(deps: ApprovalCardsDeps): (card: ApprovalCard) => Promise<boolean> {
  const always = new Set<string>();
  let count = 0;

  /** 카드를 띄우고 답을 기다린다 — 허용이면 true. 답이 없으면(시간 초과, 중지, 끊김) false */
  return async function ask(card) {
    if (deps.signal.aborted) return false;
    if (card.key !== undefined && always.has(card.key)) return true;
    // 같은 항목이 두 번 물을 수 있다(붙들어 둔 셸에 글 넣기)
    const id = `${card.itemId.slice(0, 80)}:${++count}`;
    const decision = deps.waitDecision(id, deps.signal);
    const head = card.notice === undefined ? "" : `${card.notice}\n`;
    deps.emit({
      providerApprovalId: id,
      runId: deps.runId,
      sessionKey: deps.sessionKey,
      toolCallId: card.itemId,
      toolName: card.toolName,
      summary: head + elide(card.summary, SUMMARY_MAX - head.length),
      args: card.args,
      canAllowAlways: card.key !== undefined,
    });
    let outcome: ApprovalOutcome;
    try {
      outcome = await decision;
    } catch {
      deps.withdraw(id);
      return false;
    }
    if (outcome.decision === "deny") return false;
    if (outcome.decision === "allow-always" && card.key !== undefined) always.add(card.key);
    return true;
  };
}
