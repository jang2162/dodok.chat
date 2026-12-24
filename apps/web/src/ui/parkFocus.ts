/** 맡아 둔 자리의 표지 — 초점이 여기 있으면 아무도 갖지 않은 것이다 */
export const PARKED_ATTR = "data-parked-focus";

/** 창이 닫히며 연 자리로 초점을 되돌리는 동안보다 조금 길게 */
const PARK_MS = 100;

/**
 * 초점을 잠깐 맡아 둔다 — 창을 닫은 뒤 초점을 받을 자리(도착한 메시지 행)가 아직 그려지지 않았을 때, 닫히는 창이 연 자리(작성기)로
 * 초점을 되돌리지 않게. 자리가 생기면 그쪽이 가져가고, 끝내 안 생기면 초점은 문서로 돌아간다
 */
export function parkFocus(): void {
  const spot = document.createElement("span");
  spot.tabIndex = -1;
  spot.setAttribute(PARKED_ATTR, "");
  spot.className = "sr-only";
  document.body.append(spot);
  spot.focus({ preventScroll: true });
  setTimeout(() => spot.remove(), PARK_MS);
}
