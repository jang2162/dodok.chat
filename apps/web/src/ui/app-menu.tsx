import { Menu, MenuItem, type MenuItemProps, type MenuProps } from "@develma/ui";
import { createContext, use, useMemo, useRef, useState } from "react";
import { focusBack } from "./focusBack";
import { useAfterClose } from "./useAfterClose";

type Pick = (run: () => void, returnFocus: boolean) => void;
const PickContext = createContext<Pick>((run) => run());

// ui 0.9.0 의 타입은 네 방향뿐이지만 react-aria 는 맞춤까지 받는다. TODO(@develma/ui 0.10.0): 타입에 들어오면 이 변환을 지운다
const PLACEMENT = { start: "bottom start", end: "bottom end" } as const;
export const alignedPlacement = (align: keyof typeof PLACEMENT) => PLACEMENT[align] as "bottom";

/**
 * 이 앱의 메뉴 — ui 의 `Menu` 에 「고른 동작은 메뉴가 닫히고 초점이 트리거로 돌아온 뒤에」(`AppMenuItem` 의 `onSelect`)를 더한 것.
 * `trigger` 는 ui 의 단추거나 react-aria 의 `Button` 이어야 한다. 열린 동안 트리거는 `aria-expanded` 가 참이다
 */
export function AppMenu({
  align = "end",
  onOpenChange,
  ...props
}: Omit<MenuProps, "isOpen" | "defaultOpen" | "placement"> & { align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const later = useAfterClose(open);
  const pick = useMemo<Pick>(
    () => (run, returnFocus) =>
      later(() => {
        const trigger = wrap.current?.querySelector<HTMLElement>("[aria-haspopup]");
        if (returnFocus && trigger) focusBack(trigger);
        run();
      }),
    [later],
  );
  return (
    <span ref={wrap} className="contents">
      <PickContext value={pick}>
        <Menu
          {...props}
          placement={alignedPlacement(align)}
          isOpen={open}
          onOpenChange={(next) => {
            setOpen(next);
            onOpenChange?.(next);
          }}
        />
      </PickContext>
    </span>
  );
}

/** `onSelect` 는 닫힌 뒤에, `onAction` 은 누른 그 자리에서(클립보드처럼 누름 안에서만 되는 일). `returnFocus={false}` 는 초점을 제가 옮기는 동작 */
export function AppMenuItem({
  onSelect,
  returnFocus = true,
  ...props
}: MenuItemProps & { onSelect?: () => void; returnFocus?: boolean }) {
  const pick = use(PickContext);
  return <MenuItem {...props} {...(onSelect ? { onAction: () => pick(onSelect, returnFocus) } : {})} />;
}
