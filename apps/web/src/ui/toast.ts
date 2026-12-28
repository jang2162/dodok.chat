import { toast as uiToast, type ToastContent } from "@develma/ui";
import type { ReactNode } from "react";

export type ToastOptions = {
  /** 같은 `id` 가 떠 있으면 그 자리의 글을 바꾼다 */
  id?: string;
  description?: ReactNode;
  /** 저절로 닫힐 때까지(ms). 실패는 ui 가 닫지 않고 사람이 닫는다 */
  duration?: number;
  action?: { label: string; onClick: () => void };
};

const DURATION_MS = 4000;
const UNDO_MS = 8000;

const show =
  (color?: ToastContent["color"]) =>
  (title: string, { duration = DURATION_MS, action, ...rest }: ToastOptions = {}): string =>
    uiToast(
      {
        ...rest,
        title,
        ...(color ? { color } : {}),
        ...(action ? { action: { label: action.label, onPress: action.onClick } } : {}),
      },
      Number.isFinite(duration) ? { timeout: duration } : {},
    );

/** 앱의 알림 — ui 의 토스트를 「글 하나 + 꼴」로 부른다. 자리는 `UIProvider` 가 둔다 */
export const toast = Object.assign(show(), {
  info: show("info"),
  success: show("success"),
  warning: show("warn"),
  error: show("danger"),
  /** 막 한 일을 되돌리는 단추 — 정말 되돌릴 수 있을 때만. 여럿이 함께 떠 저마다 자기 일을 되돌린다 */
  undo: (title: string, onUndo: () => void): string =>
    uiToast.undo({ title, label: "되돌리기", timeout: UNDO_MS, onUndo }),
  dismiss: (id: string) => uiToast.close(id),
  clear: () => uiToast.clear(),
});
