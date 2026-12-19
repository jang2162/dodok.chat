import * as React from "react";
import { cn } from "@/lib/utils";
import { Tooltip as TooltipPrimitive } from "radix-ui";

const HasProvider = React.createContext(false);

/** 위에 `TooltipProvider` 가 있는가 — Radix 는 공급자 없이 그리면 예외를 던진다 */
function useHasTooltipProvider(): boolean {
  return React.useContext(HasProvider);
}

function TooltipProvider({
  delayDuration = 0,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <HasProvider.Provider value={true}>
      <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />
    </HasProvider.Provider>
  );
}

function Tooltip({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

function TooltipTrigger({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipContent({
  className,
  sideOffset = 0,
  passThrough = false,
  style,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & {
  /** 툴팁이 아래 것을 누르지 못하게 가리지 않는다 */
  passThrough?: boolean;
}) {
  const content = (
    <TooltipPrimitive.Content
      data-slot="tooltip-content"
      sideOffset={sideOffset}
      // 대화상자가 열려 있으면 Radix 가 인라인 `pointer-events: auto` 를 주므로 클래스로는 못 이긴다
      style={passThrough ? { ...style, pointerEvents: "none" } : style}
      className={cn(
        "z-50 w-fit origin-(--radix-tooltip-content-transform-origin) animate-in rounded-md bg-foreground px-3 py-1.5 text-xs text-balance text-background fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
        className,
      )}
      {...props}
    >
      {children}
      <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground" />
    </TooltipPrimitive.Content>
  );
  // 자리를 잡는 Radix 의 바깥 상자에는 손이 닿지 않는다 — 상속으로 통과시키는 겉 하나를 더 둔다
  return (
    <TooltipPrimitive.Portal>
      {passThrough ? <div className="pointer-events-none">{content}</div> : content}
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, useHasTooltipProvider };
