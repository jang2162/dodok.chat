import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { Slot } from "radix-ui";
import { IconTooltip } from "./icon-tooltip";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-all outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none aria-invalid:border-destructive aria-invalid:ring-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        // 주 버튼의 비활성은 흐린 강조색 대신 회색 — 눌러도 되는 것처럼 보이지 않게(UI 점검 스펙 U8). `disabled` 와 초점을 지키려 `aria-disabled` 로만 잠근 것 둘 다. 나머지는 투명도 50%
        default:
          "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-active focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:bg-secondary disabled:text-muted-foreground aria-disabled:bg-secondary aria-disabled:text-muted-foreground aria-disabled:hover:bg-secondary aria-disabled:active:bg-secondary",
        destructive:
          "bg-destructive text-white disabled:opacity-50 hover:bg-destructive/90 focus-visible:ring-destructive focus-visible:ring-offset-2 focus-visible:ring-offset-background dark:bg-destructive/60",
        outline:
          "border border-input bg-background shadow-xs disabled:opacity-50 hover:bg-accent hover:text-accent-foreground dark:bg-input/15 dark:hover:bg-input/25",
        secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50",
        ghost: "disabled:opacity-50 hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50",
        link: "text-primary-ink underline-offset-4 hover:underline disabled:opacity-50",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 rounded-md px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 rounded-md px-3 has-[>svg]:px-2.5",
        lg: "h-10 rounded-md px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

type Named = { title?: string; "aria-label"?: string };

/**
 * 아이콘 크기(`size="icon…"`)면 이름이 툴팁으로 뜬다 — 글은 `tooltip`, `title`, `aria-label` 순이고 `asChild` 면 안쪽 요소의 것이다.
 * 이름이 `sr-only` 글뿐이면 `tooltip` 으로 준다. `tooltip={false}` 면 뜨지 않는다.
 */
function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  tooltip,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    tooltip?: string | false;
  }) {
  const Comp = asChild ? Slot.Root : "button";
  const base = {
    "data-slot": "button",
    "data-variant": variant,
    "data-size": size,
    className: cn(buttonVariants({ variant, size, className })),
  };
  if (!size?.startsWith("icon") || tooltip === false) return <Comp {...base} {...props} />;

  const inner = asChild && React.isValidElement<Named>(props.children) ? props.children : null;
  const named: Named = inner ? { ...props, ...inner.props } : props;
  // 브라우저 설명은 툴팁과 겹쳐 뜨므로 뗀다. 이름이 그것뿐이던 단추는 이름으로 옮긴다
  const name: Named = named.title
    ? { title: undefined, "aria-label": named["aria-label"] ?? named.title }
    : {};
  return (
    <IconTooltip label={tooltip ?? named.title ?? named["aria-label"]} disabled={props.disabled}>
      <Comp {...base} {...props} {...name}>
        {inner ? React.cloneElement(inner, name) : props.children}
      </Comp>
    </IconTooltip>
  );
}

export { Button, buttonVariants };
