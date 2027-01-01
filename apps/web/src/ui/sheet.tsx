import { Drawer, IconButton, SystemIcon } from "@develma/ui";
import type { ReactNode, RefObject } from "react";
import { cn } from "@/lib/utils";
import { FocusFirst } from "./app-dialog-focus";

/** 좁은 화면에서 옆에서 나오는 화면 조각(채널 목록·세션 목록·오른쪽 패널) — ui 의 `Drawer` 에 제 머리와 여백을 가진 화면을 통째로 담는다 */
export function Sheet({
  open,
  onOpenChange,
  side,
  title,
  className,
  closeButton = true,
  onClosed,
  initialFocus,
  children,
  ...props
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: "start" | "end";
  /** 화면 읽기가 읽는 이름 */
  title: string;
  className?: string;
  /** 오른쪽 위의 닫기 단추. 담은 화면이 제 닫기 단추를 가지면 끈다 */
  closeButton?: boolean;
  /** 닫힌 뒤 — 초점을 돌려준다 */
  onClosed: () => void;
  initialFocus?: RefObject<HTMLElement | null> | undefined;
  children: ReactNode;
  "data-testid"?: string;
  "data-panel-tab"?: string;
}) {
  return (
    <Drawer
      isOpen={open}
      onOpenChange={onOpenChange}
      onAfterClose={onClosed}
      placement={side}
      aria-label={title}
      isDismissable
      flush
      showCloseButton={false}
      // ui 의 서랍은 안쪽 창이 내용만큼만 커진다 — 목록 아래의 줄과 작성기가 화면 끝에 붙게 늘린다
      className={cn("bg-ui-bg *:grow", className)}
    >
      <div className="relative flex min-h-0 flex-1 flex-col" {...props}>
        {children}
        {closeButton && (
          <IconButton
            label="닫기"
            icon={<SystemIcon name="close" />}
            size="sm"
            buttonStyle="plain"
            className="absolute top-2 right-2"
            onClick={() => onOpenChange(false)}
          />
        )}
        <FocusFirst target={initialFocus} />
      </div>
    </Drawer>
  );
}
