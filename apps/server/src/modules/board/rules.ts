import type { BoardItemStatus, BoardLeftover } from "@dodok/shared";

/**
 * 상태가 옮겨 가는 길(현황판 스펙 5.2) — 부르는 쪽(사람, 바깥 도구, 서버의 판정)이 달라도 이 표 하나다. 표에 없는 길은 없다.
 * start — 에이전트에게 맡기기, take — 사람이 직접 하기, attention — 서버가 확인 필요로, resume — 다시 실행돼 서버가 진행 중으로, ask — 봇이
 * 질문 묶음을 올리기, answer — 답이 와서 봇이 이어 하기, wait — 바깥의 것을 기다리기, accept — 제안을 예정으로
 */
const MOVES = {
  start: { from: ["planned", "waiting", "needs_you"], to: ["in_progress"] },
  take: { from: ["planned", "waiting", "needs_you"], to: ["in_progress"] },
  attention: { from: ["in_progress", "waiting", "needs_you"], to: ["needs_you"] },
  resume: { from: ["waiting", "needs_you"], to: ["in_progress"] },
  ask: { from: ["planned", "in_progress", "waiting", "needs_you"], to: ["needs_you"] },
  answer: { from: ["needs_you"], to: ["in_progress"] },
  wait: { from: ["planned", "in_progress", "waiting", "needs_you"], to: ["waiting"] },
  accept: { from: ["suggested"], to: ["planned"] },
  close: { from: ["suggested", "planned", "in_progress", "waiting", "needs_you"], to: ["done", "canceled"] },
  reopen: { from: ["done", "canceled"], to: ["planned"] },
} as const satisfies Record<string, { from: readonly BoardItemStatus[]; to: readonly BoardItemStatus[] }>;
export type BoardMove = keyof typeof MOVES;

export const canMove = (move: BoardMove, from: BoardItemStatus): boolean =>
  (MOVES[move].from as readonly BoardItemStatus[]).includes(from);

export const isClosed = (status: BoardItemStatus): boolean => status === "done" || status === "canceled";

/** 남은 일을 한 줄로 — 화면은 details.leftovers 로 그리고, 이 글은 바깥 도구가 읽는다 */
export const leftoverText = (leftovers: readonly BoardLeftover[]): string =>
  leftovers
    .map((l) => {
      switch (l.kind) {
        case "working":
          return "실행 중인 일";
        case "subsession":
          return `열린 서브세션 ‘${l.title}’`;
        case "question":
          return "답하지 않은 질문";
        case "waiting":
          return `기다리는 것 ‘${l.waitingOn}’`;
        case "pr":
          return `열린 PR ${l.number}`;
      }
    })
    .join(", ");
