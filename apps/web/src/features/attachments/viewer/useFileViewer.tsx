import { type ReactNode, useCallback, useRef, useState } from "react";
import { FileViewer } from "./FileViewer";
import type { FileSource } from "./source";

/**
 * 파일 보기 창의 상태 — 연 단추를 쥐고 있다가 닫을 때 돌려준다. 메시지 첨부·file 블록·파일함·작성기 칩이 같이 쓴다.
 * `onTriggerGone` 은 연 단추가 없어진 채 닫혀 초점을 잃었을 때
 */
export function useFileViewer(
  sources: readonly FileSource[],
  { onTriggerGone }: { onTriggerGone?: () => void } = {},
): {
  open: (id: string, trigger: HTMLElement) => void;
  viewer: ReactNode;
} {
  const [shown, setShown] = useState<string | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const open = useCallback((id: string, el: HTMLElement) => {
    trigger.current = el;
    setShown(id);
  }, []);
  const source = shown === null ? undefined : sources.find((s) => s.id === shown);
  // 보던 파일이 빠졌다 — 창만 걷고 상태를 남기면 그 파일이 돌아올 때 저절로 열린다
  if (shown !== null && !source) setShown(null);
  const viewer = source ? (
    <FileViewer
      source={source}
      onClose={() => setShown(null)}
      trigger={trigger.current}
      onTriggerGone={onTriggerGone}
    />
  ) : null;
  return { open, viewer };
}
