import { IconButton, SystemIcon } from "@develma/ui";
import type { ReactNode, RefObject } from "react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { cn } from "@/lib/utils";
import { Closed } from "./closed";
import { FocusFirst } from "./app-dialog-focus";

const SIDE = {
  left: "inset-y-0 left-0 h-full border-r data-entering:-translate-x-full data-exiting:-translate-x-full",
  right: "inset-y-0 right-0 h-full border-l data-entering:translate-x-full data-exiting:translate-x-full",
} as const;

/**
 * 좁은 화면에서 옆에서 나오는 화면 조각(채널 목록·세션 목록·오른쪽 패널) — 제 머리와 여백을 가진 화면을 통째로 담는다. ui 의
 * `Drawer` 는 본문에 여백을 두고 제목 줄을 그려 담을 수 없다. TODO(@develma/ui 0.10.0): `Drawer flush` 가 나오면 그것으로 바꾼다
 */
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
  side: keyof typeof SIDE;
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
    <ModalOverlay
      isOpen={open}
      onOpenChange={onOpenChange}
      isDismissable
      className="fixed inset-0 z-50 bg-(--ui-scrim) transition-opacity duration-200 data-entering:opacity-0 data-exiting:opacity-0 motion-reduce:transition-none"
    >
      <Modal
        className={cn(
          "fixed bg-ui-bg text-ui-fg shadow-lg transition-transform duration-200 motion-reduce:transition-none",
          SIDE[side],
          className,
        )}
      >
        <Dialog aria-label={title} className="flex h-full flex-col outline-none" {...props}>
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
          <Closed run={onClosed} />
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
