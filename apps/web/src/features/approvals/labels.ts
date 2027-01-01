import type { Approval, ApprovalDecision, ApprovalReason } from "@dodok/shared";

/** 버튼 차례와 글. `allowedDecisions` 에 있는 것만 그린다 — 목록 밖 값은 Gateway 가 조용히 거절로 확정한다(스파이크 4.4) */
const DECISIONS = [
  { decision: "deny", label: "거부" },
  { decision: "allow-once", label: "이번만 허용" },
  { decision: "allow-always", label: "항상 허용" },
] as const;

const DECISION_LABEL: Record<ApprovalDecision, string> = {
  "allow-once": "이번만 허용",
  "allow-always": "항상 허용",
  deny: "거부",
};

/**
 * 확인 카드(`dodok_control`)의 버튼 — 한 번의 바꾸기를 허용하는 것이라 「이번만」이 붙지 않고, 「항상 허용」은 서버가 받지 않는다
 * (제어 MCP 스펙 「확인 카드」 장). `allowedDecisions` 에 실려 와도 이 목록 밖이면 그리지 않는다
 */
const CONTROL_DECISIONS = [
  { decision: "deny", label: "거부" },
  { decision: "allow-once", label: "허용" },
] as const;

/** 이 승인에 낼 버튼 */
export const choicesOf = (a: Pick<Approval, "kind" | "allowedDecisions">) =>
  (a.kind === "dodok_control" ? CONTROL_DECISIONS : DECISIONS).filter((d) =>
    a.allowedDecisions.includes(d.decision),
  );

const CONTROL_DECISION_LABEL: Partial<Record<ApprovalDecision, string>> = {
  "allow-once": "허용",
  deny: "거부",
};

/**
 * 결과 한 줄에 덧붙이는 까닭 — 「왜 내 답이 아닌 것으로 닫혔나」가 안 보이는 것만(설계 6장 「만료됨(연결 끊김)」).
 * `user`(내가 눌렀다)·`timeout`(카운트다운이 다 됐다)은 이미 화면에 있으므로 적지 않는다
 */
export const REASON_NOTE: Partial<Record<ApprovalReason, string>> = {
  "no-route": "연결 끊김",
  "gateway-restart": "Gateway 재시작",
  "run-aborted": "실행 종료",
  "malformed-verdict": "지원하지 않는 선택",
  "storage-corrupt": "Gateway 저장소 오류",
};

/** 무엇을 골랐는가 */
export const decisionLabel = (kind: Approval["kind"], decision: ApprovalDecision): string =>
  (kind === "dodok_control" && CONTROL_DECISION_LABEL[decision]) || DECISION_LABEL[decision];
