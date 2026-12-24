/**
 * 화면 읽기에 한 번 알린다. ui 의 `Field` 는 오류를 칸의 설명으로만 잇고 라이브 영역에 두지 않아, 초점이 다른 곳(제출 단추)에 있으면
 * 서버가 거절한 까닭이 읽히지 않는다. 영역은 문서에 하나만 두고 읽을 때가 지나면 비운다
 */
const CLEAR_MS = 3000;
let region: HTMLElement | undefined;
let clear: ReturnType<typeof setTimeout> | undefined;

/** 첫 알림이 묻히지 않게 비어 있는 채로 미리 둔다 */
export function ensureAnnouncer(): HTMLElement {
  if (!region?.isConnected) {
    region = document.createElement("div");
    region.setAttribute("aria-live", "polite");
    // 창이 열리면 react-aria 가 바깥을 `inert` 로 막는다 — 이 표시가 있는 것은 남겨 둔다
    region.setAttribute("data-live-announcer", "true");
    region.className = "sr-only";
    document.body.append(region);
  }
  return region;
}

export function announce(text: string): void {
  const el = ensureAnnouncer();
  clearTimeout(clear);
  el.textContent = text;
  clear = setTimeout(() => {
    el.textContent = "";
  }, CLEAR_MS);
}
