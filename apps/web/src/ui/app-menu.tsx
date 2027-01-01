import { Menu, MenuItem, type MenuItemProps, type MenuProps } from "@develma/ui";
import { createContext, use, useCallback, useRef } from "react";

type Pick = (run: () => void) => void;
const PickContext = createContext<Pick>((run) => run());

const PLACEMENT = { start: "bottom start", end: "bottom end" } as const;
export const alignedPlacement = (align: keyof typeof PLACEMENT) => PLACEMENT[align];

/**
 * 이 앱의 메뉴 — ui 의 `Menu` 에 「고른 동작은 메뉴가 닫히고 초점이 트리거로 돌아온 뒤에」(`AppMenuItem` 의 `onSelect`)를 더한 것.
 * 그 동작이 연 대화상자는 트리거를 돌아올 자리로 기억하고, 작성기로 간 초점을 닫히는 메뉴가 되가져가지 않는다
 */
export function AppMenu({
  align = "end",
  ...props
}: Omit<MenuProps, "isOpen" | "defaultOpen" | "placement" | "onAfterClose"> & { align?: "start" | "end" }) {
  const picked = useRef<(() => void) | null>(null);
  const pick = useCallback<Pick>((run) => {
    picked.current = run;
  }, []);
  return (
    <PickContext value={pick}>
      <Menu
        {...props}
        placement={alignedPlacement(align)}
        onAfterClose={() => {
          const run = picked.current;
          picked.current = null;
          run?.();
        }}
      />
    </PickContext>
  );
}

/** `onSelect` 는 닫힌 뒤에, `onAction` 은 누른 그 자리에서(클립보드처럼 누름 안에서만 되는 일) */
export function AppMenuItem({ onSelect, ...props }: MenuItemProps & { onSelect?: () => void }) {
  const pick = use(PickContext);
  return <MenuItem {...props} {...(onSelect ? { onAction: () => pick(onSelect) } : {})} />;
}
