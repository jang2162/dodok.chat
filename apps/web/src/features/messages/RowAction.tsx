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
  ...props
}: Omit<IconButtonProps, "label" | "icon" | "size"> & {
  label: string;
  icon: ReactNode;
  slot: string;
  className?: string | undefined;
}) {
  return (
    <RevealButton
      {...props}
      label={label}
      icon={icon}
      size="sm"
      buttonStyle="outline"
      data-slot={slot}
      className={cn(
        "absolute top-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 has-aria-expanded:opacity-100 [@media(hover:none)]:opacity-100",
        className,
      )}
    />
  );
}
