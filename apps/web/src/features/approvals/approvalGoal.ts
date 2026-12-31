import { create } from "zustand";

/** 알림 줄의 「보기」 로 연 스레드에서 찾아갈 카드 — 그 스레드의 목록이 카드를 그리게 되면 가져가고 지운다 */
export const useApprovalGoal = create<{ id?: string }>()(() => ({}));
