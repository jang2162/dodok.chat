/**
 * 창을 닫으며 연 단추로 초점을 돌려준다. 메시지 목록은 창 뒤에서 새 글을 따라간다 — 그사이 밀려난 단추로 스크롤하면 끝에 있던 사람이
 * 끝을 잃으므로, 목록 안의 단추에는 초점만 준다
 */
export function focusBack(trigger: HTMLElement): void {
  trigger.focus({ preventScroll: trigger.closest("[data-scroller]") !== null });
}
