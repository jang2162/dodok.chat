const FOCUS_KEYS = new Set(["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);

let byKeyboard = false;

if (typeof window !== "undefined") {
  // 캡처 단계의 window — 이 입력으로 초점이 옮겨 가기 전에, 도중에 전파를 막는 자리가 있어도 먼저 안다
  window.addEventListener("keydown", (e) => (byKeyboard = FOCUS_KEYS.has(e.key)), true);
  window.addEventListener("pointerdown", () => (byKeyboard = false), true);
}

/**
 * 마지막 입력이 초점을 옮기는 키(Tab·화살표·Home·End)였는가. 다른 키와 포인터는 거짓으로 되돌린다.
 * `:focus-visible` 로는 가르지 못한다 — 메뉴를 Esc 로 닫아 초점이 단추로 돌아온 것도 거기서는 참이다
 */
export function focusMovedByKeyboard(): boolean {
  return byKeyboard;
}
