import type { ReactNode, RefObject } from "react";
import { AppDialog } from "./app-dialog";

/** 크게 보는 창(그림, 파일, 표) — 안을 오가도 크기가 그대로고, 화면 가득 키울 수 있다. 좁은 화면에서는 화면을 채운다 */
export function ViewerDialog({
  name,
  position,
  describedBy,
  tools,
  onClose,
  onClosed,
  initialFocus,
  children,
}: {
  /** 창의 이름 */
  name: string;
  /** 이름 옆의 쪽 번호나 개수 */
  position?: ReactNode;
  /** 머리 안의 설명 요소 id */
  describedBy?: string;
  /** 머리의 도구 — 좁으면 이름 아래 줄로 간다 */
  tools?: ReactNode;
  onClose: () => void;
  onClosed: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  return (
    <AppDialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      aria-label={name}
      title={
        <span className="flex min-w-0 items-baseline gap-2">
          {/* 남이 지은 이름 — 방향 제어 문자가 옆의 번호 순서를 뒤집지 못하게 격리한다 */}
          <bdi className="truncate" title={name}>
            {name}
          </bdi>
          {position}
        </span>
      }
      headerEnd={tools}
      {...(describedBy ? { describedBy } : {})}
      onClosed={onClosed}
      {...(initialFocus ? { initialFocus } : {})}
      size="window"
      isMaximizable
      flush
    >
      {children}
    </AppDialog>
  );
}
