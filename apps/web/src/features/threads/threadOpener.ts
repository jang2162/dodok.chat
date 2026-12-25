import { createContext, type MouseEvent, type RefObject, useContext } from "react";
import { useLayout } from "@/app/layout/useLayoutWidths";
import type { ThreadSearch } from "@/app/router";
import { useIsNarrow } from "@/hooks/useIsNarrow";

/** 스레드를 연 자리 — 칩 또는 행의 「스레드에서 답하기」 */
export type ThreadOpener = { rootId: string; el: HTMLElement };

/**
 * 채널 화면(ChannelPage)이 하나 두는 「스레드를 연 자리」. 스레드를 닫으면 초점을 여기로 돌려준다(p4t-c1, m5) —
 * 주소·검색·푸시로 연 스레드는 적지 않는다(그때는 헤더의 「채널 설정」, D14)
 */
export const ThreadOpenerContext = createContext<RefObject<ThreadOpener | null> | null>(null);

/**
 * 링크의 onClick — 누른 요소를 그 스레드를 연 자리로 적는다(Enter 도 click 이다). `reply` 면(「스레드에서 답하기」) 답글 칸이 초점을
 * 받는다. 어느 쪽이든 쓰던 채널 작성기에서는 떠난다(`leaveEditor`) — 이어 친 글이 채널로 나가지 않게.
 * 새 탭·새 창으로 여는 누름은 이 화면을 바꾸지 않으므로 두고 간다
 */
export function useNoteThreadOpener(
  rootId: string,
  { reply = false }: { reply?: boolean } = {},
): (e: MouseEvent<HTMLElement>) => void {
  const ref = useContext(ThreadOpenerContext);
  return (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (ref) ref.current = { rootId, el: e.currentTarget };
    leaveEditor(e.currentTarget);
    wantedReply = undefined;
    if (!reply) return;
    const focusBox = replyBoxes.get(rootId);
    if (focusBox) focusBox();
    else wantedReply = rootId;
  };
}

/**
 * 초점을 `el` 로 옮기고 편집기에 남은 선택도 걷는다. Safari(WebKit)는 초점이 링크에 있어도 선택이 편집기 안에 남아 있으면 친 글자를
 * 그 편집기에 넣고 초점까지 되돌린다. 편집기는 제 커서를 따로 기억해, 다시 초점을 받으면 그 자리로 돌아간다
 */
function leaveEditor(el: HTMLElement): void {
  el.focus({ preventScroll: true });
  const selection = document.getSelection();
  const at = selection?.anchorNode;
  const holder = at instanceof Element ? at : at?.parentElement;
  if (holder?.closest('[contenteditable="true"]')) selection?.removeAllRanges();
}

/** 그려져 있는 답글 칸(루트 id → 초점 주기)과, 아직 그려지지 않아 기다리는 루트 */
const replyBoxes = new Map<string, () => void>();
let wantedReply: string | undefined;

/** 답글 칸이 그려지는 동안 사람이 다른 입력 칸으로 옮겨 쓰기 시작했는가 — 그러면 초점을 뺏지 않는다 */
const writingElsewhere = () =>
  document.activeElement?.matches('input, textarea, select, [contenteditable="true"]') ?? false;

/**
 * 답글 칸을 등록한다 — 그 스레드를 「스레드에서 답하기」 로 열어 기다리는 중이면 초점을 준다. 같은 틱의 끝에 준다: 개발 모드
 * (StrictMode)는 막 그린 편집기를 한 번 떼었다 붙여, 곧바로 준 초점은 사라진다
 */
export function registerReplyBox(rootId: string, focus: () => void): () => void {
  replyBoxes.set(rootId, focus);
  queueMicrotask(() => {
    if (wantedReply !== rootId || replyBoxes.get(rootId) !== focus) return;
    wantedReply = undefined;
    if (!writingElsewhere()) focus();
  });
  return () => {
    if (replyBoxes.get(rootId) === focus) replyBoxes.delete(rootId);
  };
}

/**
 * 스레드를 여는 링크의 검색 값 — 이 기기에서 마지막으로 고른 보기가 메인이면 `view=main` 을 싣는다(UI 시안 06). 보기는 주소가 정하고
 * 라우터는 바꿔 쓰지 않으므로(뒤로 가기가 기록 그대로 열리게) 기억은 여는 자리에서만 적용된다. 좁은 화면은 늘 시트라 싣지 않는다
 */
export function useThreadOpenSearch(): ThreadSearch {
  const { threadView } = useLayout();
  const narrow = useIsNarrow();
  return threadView === "main" && !narrow ? { view: "main" } : {};
}
