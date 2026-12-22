import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";

/** 아래에서 이만큼 안이면 「끝에 붙어 있다」 — 새 행을 따라간다(메시지 목록과 같은 규칙) */
const STICK_PX = 40;

/** 스크롤 영역이 끝에 붙어 있는 동안 새 내용(`content`)을 따라 내려간다. 스스로 위로 올린 사람은 끌어내리지 않는다 */
export function useStickToEnd(content: unknown): { ref: RefObject<HTMLDivElement | null>; onScroll(): void } {
  const ref = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [content]);
  const onScroll = useCallback(() => {
    const el = ref.current;
    if (el) stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
  }, []);
  return { ref, onScroll };
}
