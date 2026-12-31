import type { ChecklistState } from "@dodok/shared";
import { CheckIcon, CircleIcon, LoaderIcon, type LucideIcon, XIcon } from "lucide-react";

/** `Checklist` 와 `Table` 이 함께 쓰는 상태의 이름 */
export const STATE_TEXT: Record<ChecklistState, string> = {
  pending: "대기",
  running: "진행 중",
  done: "완료",
  failed: "실패",
};
export const STATE_ICON: Record<ChecklistState, { Icon: LucideIcon; className: string }> = {
  pending: { Icon: CircleIcon, className: "text-ui-muted" },
  running: { Icon: LoaderIcon, className: "text-ui-accent-text motion-safe:animate-spin" },
  done: { Icon: CheckIcon, className: "text-ui-success-text" },
  failed: { Icon: XIcon, className: "text-ui-danger-text" },
};
