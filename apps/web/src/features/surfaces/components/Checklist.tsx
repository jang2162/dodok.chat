import {
  type ChecklistState,
  CHECKLIST_STATES,
  resolveValue,
  type SurfaceComponentOf,
  toText,
} from "@dodok/shared";
import { CheckIcon, CircleIcon, LoaderIcon, type LucideIcon, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ViewProps } from "../registry";

/** 데이터에서 온 항목들 — 배열이 아니거나 객체가 아닌 칸은 건너뛴다 */
export function itemsOf(items: unknown, data: ViewProps<never>["data"]): Record<string, unknown>[] {
  const list = resolveValue(items, data);
  if (!Array.isArray(list)) return [];
  return list.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null);
}

/** `shown` 이면 상태를 글로도 보인다 — 끝난 것과 남은 것은 아이콘으로 충분하고, 낭독기는 모두 읽는다 */
const STATE: Record<ChecklistState, { Icon: LucideIcon; text: string; className: string; shown?: true }> = {
  pending: { Icon: CircleIcon, text: "대기", className: "text-ui-muted" },
  running: {
    Icon: LoaderIcon,
    text: "진행 중",
    className: "text-ui-accent-text motion-safe:animate-spin",
    shown: true,
  },
  done: { Icon: CheckIcon, text: "완료", className: "text-ui-success-text" },
  failed: { Icon: XIcon, text: "실패", className: "text-ui-danger-text", shown: true },
};

export function SurfaceChecklist({ c, data }: ViewProps<SurfaceComponentOf<"Checklist">>) {
  const items = itemsOf(c.items, data);
  if (items.length === 0) return null;
  return (
    <ul role="list" className="flex min-w-0 flex-col gap-1.5 text-sm">
      {items.map((item, i) => {
        const state = CHECKLIST_STATES.find((s) => s === item.state) ?? "pending";
        const { Icon, text, className, shown } = STATE[state];
        return (
          <li key={i} className="flex items-start gap-2">
            {/* 글이 여러 줄이어도 첫 줄에 맞춘다 */}
            <span className="flex h-lh shrink-0 items-center">
              <Icon aria-hidden className={cn("size-4", className)} />
            </span>
            <span className={cn("min-w-0 flex-1 wrap-break-word", state === "pending" && "text-ui-muted")}>
              {toText(item.label)}
            </span>
            <span
              className={
                shown
                  ? cn(
                      "shrink-0 text-xs leading-5",
                      state === "failed" ? "text-ui-danger-text" : "text-ui-muted",
                    )
                  : "sr-only"
              }
            >
              {text}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
