/**
 * 앱이 직접 그리는 목록 줄(사이드바·세션·설정 탭·연결 트리)의 고른 모양과 올린 모양 — ui 의 목록·탭·메뉴와 같은 옅은 강조색이다.
 * 줄마다 색을 따로 적지 않고 여기서만 정한다
 */
export const SELECTED_ROW = "bg-ui-accent-soft font-semibold text-ui-accent-text";
export const HOVER_ROW = "hover:bg-ui-hover";

/** 라우터의 `Link` 줄 — 지금 화면이면 라우터가 `aria-current="page"` 를 단다 */
export const NAV_ROW =
  "rounded-ui outline-none hover:not-aria-[current=page]:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus aria-[current=page]:bg-ui-accent-soft aria-[current=page]:font-semibold aria-[current=page]:text-ui-accent-text";
