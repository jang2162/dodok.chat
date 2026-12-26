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
 * 받는다. 쓰던 채널 작성기를 떠나는 것은 `ui/leaveEditor` 가 맡는다.
 * 새 탭·새 창으로 여는 누름은 이 화면을 바꾸지 않으므로 두고 간다
 */
export function useNoteThreadOpener(
  rootId: string,
  { reply = false }: { reply?: boolean } = {},
): (e: MouseEvent<HTMLElement>) => void {
  const note = useOpenThreadFrom(rootId, { reply });
  return (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    note(e.currentTarget);
  };
}

/** `useNoteThreadOpener` 의 링크 아닌 것 — 메뉴 항목처럼 스스로 옮겨 가는 자리가 제 단추를 적는다 */
export function useOpenThreadFrom(
  rootId: string,
  { reply = false }: { reply?: boolean } = {},
): (el: HTMLElement) => void {
  const ref = useContext(ThreadOpenerContext);
  return (el) => {
    if (ref) ref.current = { rootId, el };
    wantedReply = undefined;
    if (!reply) return;
    const focusBox = replyBoxes.get(rootId);
    if (focusBox) focusBox();
    else wantedReply = rootId;
  };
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
