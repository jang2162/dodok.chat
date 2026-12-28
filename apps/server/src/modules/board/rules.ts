import type { BoardItemStatus, BoardLeftover } from "@dodok/shared";

/**
 * 상태가 옮겨 가는 길(현황판 스펙 5.2) — 부르는 쪽(사람, 바깥 도구, 서버의 판정)이 달라도 이 표 하나다. 표에 없는 길은 없다.
 * start — 에이전트에게 맡기기, take — 사람이 직접 하기, attention — 서버가 확인 필요로, resume — 다시 실행돼 서버가 진행 중으로
 */
const MOVES = {
  start: { from: ["planned", "needs_you", "in_progress"], to: ["in_progress"] },
  take: { from: ["planned", "needs_you"], to: ["in_progress"] },
  attention: { from: ["in_progress", "needs_you"], to: ["needs_you"] },
  resume: { from: ["needs_you"], to: ["in_progress"] },
  close: { from: ["planned", "in_progress", "needs_you"], to: ["done", "canceled"] },
  reopen: { from: ["done", "canceled"], to: ["planned"] },
} as const satisfies Record<string, { from: readonly BoardItemStatus[]; to: readonly BoardItemStatus[] }>;
export type BoardMove = keyof typeof MOVES;

export const canMove = (move: BoardMove, from: BoardItemStatus): boolean =>
  (MOVES[move].from as readonly BoardItemStatus[]).includes(from);

export const isClosed = (status: BoardItemStatus): boolean => status === "done" || status === "canceled";

/** 남은 일을 한 줄로 — 화면은 details.leftovers 로 그리고, 이 글은 바깥 도구가 읽는다 */
export const leftoverText = (leftovers: readonly BoardLeftover[]): string =>
  leftovers.map((l) => (l.kind === "working" ? "실행 중인 일" : `열린 서브세션 ‘${l.title}’`)).join(", ");
