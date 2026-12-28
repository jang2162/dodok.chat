import { useCallback, useState } from "react";

/**
 * 대상 하나(세션·채널)에 매인 창의 열림. 세션 화면은 세션을 옮겨도 다시 마운트되지 않아, 참·거짓으로 쥐면 다음 세션에서도 열린 채다 —
 * 그 확인은 엉뚱한 세션을 닫거나 고친다. 그래서 누구를 위해 열었는지를 쥐고, 대상이 바뀌거나 그 일을 할 수 없게 되면(`available`) 잊는다.
 * 잊지 않으면 돌아오거나 다시 열었을 때 또 뜬다.
 *
 * 닫기는 자기 대상의 것만 닫는다 — 늦게 온 응답이 그 사이 다른 대상에서 연 창을 닫지 않게
 */
export function useOpenFor(target: string, available = true): [boolean, (open: boolean) => void] {
  const [openFor, setOpenFor] = useState<string>();
  const open = available && openFor === target;
  if (openFor !== undefined && !open) setOpenFor(undefined);
  const setOpen = useCallback(
    (next: boolean) => setOpenFor((prev) => (next ? target : prev === target ? undefined : prev)),
    [target],
  );
  return [open, setOpen];
}
