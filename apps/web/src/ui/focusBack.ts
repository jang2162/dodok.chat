import { type RefObject, useMemo } from "react";

/**
 * 창을 닫으며 연 단추로 초점을 돌려준다. 메시지 목록은 창 뒤에서 새 글을 따라간다 — 그사이 밀려난 단추로 스크롤하면 끝에 있던 사람이
 * 끝을 잃으므로, 목록 안의 단추에는 초점만 준다
 */
export function focusBack(trigger: HTMLElement): void {
  trigger.focus({ preventScroll: trigger.closest("[data-scroller]") !== null });
}

/**
 * ui 의 창에 주는 `returnFocusRef`. ui 는 이 자리에 곧바로 `focus()` 를 불러 스크롤까지 하므로, 읽는 순간 `focusBack` 으로 먼저
 * 옮기고 빈 값을 준다. 옮길 단추가 사라졌으면 아무것도 하지 않는다
 */
export function useFocusBackRef(
  trigger: RefObject<HTMLElement | null> | undefined,
): RefObject<HTMLElement | null> {
  return useMemo(
    () => ({
      get current() {
        if (trigger?.current?.isConnected) focusBack(trigger.current);
        return null;
      },
    }),
    [trigger],
  );
}
