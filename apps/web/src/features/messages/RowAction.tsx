import type { IconButtonProps } from "@develma/ui";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { RevealButton } from "@/ui/reveal-button";

/**
 * 메시지 행의 오른쪽 위에 뜨는 동작 단추 — 마우스를 올리거나 행 안에 초점이 있을 때, 연 메뉴가 떠 있을 때 보이고, 마우스가 없는
 * 기기에서는 늘 보인다. 자리(`right-*`)는 부르는 쪽이 정한다
 */
export function RowAction({
  label,
  icon,
  slot,
  className,
  quiet = false,
  compact = false,
  ...props
}: Omit<IconButtonProps, "label" | "icon" | "size" | "buttonStyle"> & {
  label: string;
  icon: ReactNode;
  slot: string;
  className?: string | undefined;
  /** 글마다 늘 보이는 자리(좁은 화면) — 테두리 없이 흐리게 둔다 */
  quiet?: boolean | undefined;
  /** 머리 줄이 없는 이어진 메시지 — 행이 한 줄(27px)이라 버튼도 그만큼만 차지한다. 크면 위아래 행의 것과 겹쳐 엉뚱한 글의 메뉴가 열린다 */
  compact?: boolean | undefined;
}) {
  return (
    <RevealButton
      {...props}
      label={label}
      icon={icon}
      size="sm"
      buttonStyle={quiet ? "plain" : "outline"}
      data-slot={slot}
      buttonClassName={cn("flex", quiet && "text-ui-muted", compact && "h-[1.6875rem] min-h-0")}
      className={cn(
        "absolute opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 has-aria-expanded:opacity-100 [@media(hover:none)]:opacity-100",
        compact ? "top-0" : "top-1",
        className,
      )}
    />
  );
}
