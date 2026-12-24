import { useCallback, useEffect, useRef } from "react";

/**
 * 메뉴·팝오버에서 고른 동작을 닫힌 **뒤에** 부른다. 바로 부르면 그 동작이 연 대화상자가 사라질 메뉴 줄을 돌아올 자리로 기억하거나,
 * 닫히는 상자가 작성기로 간 초점을 되가져간다. 닫히는 상자는 다음 그림부터 초점을 가두지 않는다
 */
export function useAfterClose(open: boolean): (run: () => void) => void {
  const pending = useRef<(() => void) | null>(null);
  useEffect(() => {
    const run = pending.current;
    if (open || !run) return;
    pending.current = null;
    requestAnimationFrame(run);
  }, [open]);
  return useCallback((run) => {
    pending.current = run;
  }, []);
}
