import { Badge } from "@develma/ui";
import { Link } from "@tanstack/react-router";
import { HouseIcon } from "lucide-react";
import { useMyTurnTotal } from "@/features/board/queries";
import { usePendingApprovals } from "./queries";

/** 사이드바의 「홈」 — 옆의 수는 내가 할 것이다: 답할 승인과 내 차례인 항목 */
export function HomeLink({ onNavigate }: { onNavigate?: (() => void) | undefined }) {
  const total = (useMyTurnTotal().data ?? 0) + usePendingApprovals();
  return (
    <Link
      to="/"
      activeOptions={{ exact: true }}
      onClick={() => onNavigate?.()}
      className="mt-1 flex h-8 items-center gap-2 rounded-ui px-2 text-sm text-ui-fg/80 outline-none hover:not-aria-[current=page]:bg-ui-hover hover:not-aria-[current=page]:text-ui-fg focus-visible:ring-2 focus-visible:ring-ui-focus aria-[current=page]:bg-ui-accent-soft aria-[current=page]:font-semibold aria-[current=page]:text-ui-accent-text"
    >
      <HouseIcon className="size-4 shrink-0 opacity-70" aria-hidden />
      <span className="flex-1">홈</span>
      {total > 0 && (
        <Badge color="warn">
          {total > 99 ? "99+" : total}
          <span className="sr-only">개, 내가 할 것</span>
        </Badge>
      )}
    </Link>
  );
}
