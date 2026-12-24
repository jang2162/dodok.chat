import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { AppDialog } from "./app-dialog";

/**
 * 화면을 거의 채우는 보기 창(이미지, 파일). 머리에 이름과 도구가 한 줄로 서므로 ui 의 제목 줄을 쓰지 않고 `header` 를 받는다.
 * TODO(@develma/ui 0.10.0): `Dialog size="window"` 와 `headerEnd` 가 나오면 크기 클래스를 지운다
 */
export function ViewerDialog({
  name,
  describedBy,
  header,
  onClose,
  onClosed,
  onKeyDown,
  initialFocus,
  children,
}: {
  /** 창의 이름 */
  name: string;
  /** 머리 안의 설명 요소 id */
  describedBy?: string;
  header: ReactNode;
  onClose: () => void;
  onClosed: () => void;
  onKeyDown?: (e: KeyboardEvent) => void;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  return (
    <AppDialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      aria-label={name}
      {...(describedBy ? { describedBy } : {})}
      showCloseButton={false}
      onClosed={onClosed}
      {...(initialFocus ? { initialFocus } : {})}
      size="xl"
      className="max-w-none"
    >
      {/* 창의 바깥 틈과 안쪽 여백을 뺀 높이 */}
      <div
        // 그림이나 빈 곳을 누른 초점이 창이 아니라 여기에 머물러야 키를 계속 받는다
        tabIndex={-1}
        className="flex h-[calc(100dvh-5rem)] flex-col gap-2 outline-none"
        onKeyDown={onKeyDown}
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">{header}</div>
        {children}
      </div>
    </AppDialog>
  );
}
