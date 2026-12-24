import { type RefObject, useEffect, useRef } from "react";

const FIRST = "input:not([type=hidden]), textarea, select, button, a[href], [tabindex]:not([tabindex='-1'])";

/**
 * 창이 열리면 본문의 첫 칸(없으면 첫 단추)에 초점을 준다 — react-aria 는 `autoFocus` 가 없으면 창 자체에 준다. 안에서 `autoFocus` 나
 * 효과로 이미 초점을 준 자리가 있으면 건드리지 않는다
 */
export function FocusFirst({ target }: { target?: RefObject<HTMLElement | null> | undefined }) {
  const marker = useRef<HTMLSpanElement>(null);
  const initial = useRef(target);
  useEffect(() => {
    const dialog = marker.current?.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
    const body = marker.current?.parentElement;
    if (!dialog || !body) return;
    if (initial.current?.current) return initial.current.current.focus();
    if (dialog !== document.activeElement && dialog.contains(document.activeElement)) return;
    const first = [...body.querySelectorAll<HTMLElement>(FIRST)].find(
      (el) => !el.matches(":disabled") && el.closest('[hidden], [aria-hidden="true"], [inert]') === null,
    );
    first?.focus();
  }, []);
  return <span ref={marker} hidden />;
}
