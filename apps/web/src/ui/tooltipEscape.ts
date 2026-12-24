/**
 * 툴팁이 떠 있어도 Esc 한 번에 창·메뉴·작성 중인 칸까지 닫히게 한다. ui 의 툴팁은 문서의 캡처 단계에서 Esc 를 받아 제 것만 닫고
 * 전파를 끊는다. 그래서 그 단계 동안만 `stopPropagation` 을 듣지 않게 하고, 문서를 지나면 되돌린다. 툴팁은 그대로 닫힌다.
 * TODO(@develma/ui): 툴팁이 Esc 를 넘겨주면 지운다
 */
export function passEscapeThroughTooltip(): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !document.querySelector('[role="tooltip"]')) return;
    e.stopPropagation = () => {};
    // 지금 더하는 것이 문서 캡처의 마지막 차례다
    document.addEventListener("keydown", () => Reflect.deleteProperty(e, "stopPropagation"), {
      capture: true,
      once: true,
    });
  };
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
