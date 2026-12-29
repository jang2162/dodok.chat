import type { BoardActivity, BoardAttentionReason, BoardGroup, BoardItemStatus } from "@dodok/shared";

/** 상태는 코드 값으로 가르고 보이는 말은 여기서만 꺼낸다 */
export const GROUPS: { id: BoardGroup; label: string; open: boolean }[] = [
  { id: "needs_you", label: "확인 필요", open: true },
  { id: "in_progress", label: "진행 중", open: true },
  { id: "waiting", label: "대기 중", open: true },
  { id: "suggested", label: "제안", open: false },
  { id: "planned", label: "예정", open: false },
  { id: "closed", label: "닫힘", open: false },
];
const STATUS_LABEL: Record<BoardItemStatus, string> = {
  suggested: "제안",
  planned: "예정",
  in_progress: "진행 중",
  waiting: "대기 중",
  needs_you: "확인 필요",
  done: "완료",
  canceled: "취소",
};
const ATTENTION_LABEL: Record<BoardAttentionReason, string> = {
  question: "질문",
  review: "결과 확인",
  stalled: "멈춤",
};
/** 기다리던 것을 다시 확인할 때가 되어 사람에게 온 항목 */
export const isDue = (item: { status: BoardItemStatus; waitingOn?: string | undefined }): boolean =>
  item.status === "needs_you" && item.waitingOn !== undefined;
export const stateText = (item: {
  status: BoardItemStatus;
  attentionReason?: BoardAttentionReason | undefined;
  waitingOn?: string | undefined;
}): string =>
  isDue(item) && item.attentionReason === "review"
    ? "다시 확인"
    : item.status === "needs_you" && item.attentionReason
      ? ATTENTION_LABEL[item.attentionReason]
      : STATUS_LABEL[item.status];
export const isClosed = (item: { status: BoardItemStatus }): boolean =>
  item.status === "done" || item.status === "canceled";

/** 기록 한 줄. 댓글은 따로 그린다 */
export function activityText(a: BoardActivity, agent: string): string {
  const forced = a.forced ? "강제로 " : "";
  switch (a.kind) {
    case "created":
      return "항목을 추가했습니다";
    case "edited":
      return "내용을 수정했습니다";
    case "started":
      return `${agent}에게 맡겼습니다`;
    case "taken":
      return "직접 하기로 했습니다";
    case "question":
      return "에이전트가 답을 기다립니다";
    case "review":
      return "에이전트가 결과를 보냈습니다";
    case "stalled":
      return `멈췄습니다. ${a.text ?? ""}`.trim();
    case "resumed":
      return "에이전트가 다시 시작했습니다";
    case "done":
      return `완료로 ${forced}닫았습니다`;
    case "canceled":
      return `취소로 ${forced}닫았습니다`;
    case "reopened":
      return "다시 열었습니다";
    case "link_added":
      return "연결을 추가했습니다";
    case "link_removed":
      return "연결을 제거했습니다";
    case "suggested":
      return "제안했습니다";
    case "accepted":
      return "예정에 추가했습니다";
    case "asked":
      // 질문마다 한 줄이다(서버의 askQuestions)
      return `질문 ${(a.text ?? "").split("\n").length}개를 등록했습니다`;
    case "answered":
      return "질문에 답했습니다";
    case "resent":
      return "저장된 답을 다시 보냈습니다";
    case "waiting":
      return `대기 중으로 변경했습니다. ${a.text ?? ""}`.trim();
    case "due":
      return "다시 확인할 때가 됐습니다";
    case "wake_failed":
      return a.text ?? "에이전트를 실행하지 못했습니다";
    case "tree_removed":
      return `워크트리를 삭제했습니다. ${a.text ?? ""}`.trim();
    case "tree_kept":
      return `워크트리를 남겼습니다. ${a.text ?? ""}`.trim();
    case "comment":
      return a.text ?? "";
  }
}
