import { IconButton, MenuSeparator } from "@develma/ui";
import { EllipsisIcon } from "lucide-react";
import { Fragment, type ReactNode, type RefObject, useCallback, useRef } from "react";
import { cn } from "@/lib/utils";
import { AppMenu, AppMenuItem } from "@/ui/app-menu";

export type OverflowItem = {
  key: string;
  /** 데스크톱 단추의 접근 이름 그대로 */
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  /** 되돌릴 수 없는 동작(「세션 닫기」) — 붉은 글 */
  destructive?: boolean;
  separatorBefore?: boolean;
  /** 누른 그 자리에서 한다 — 클립보드처럼 누름 안에서만 되는 일 */
  immediate?: boolean;
};

/**
 * 대화 머리의 「더 보기」. `large` 면(좁은 화면) 단추·줄이 44px 이다.
 *
 * 고른 동작은 메뉴가 다 닫히고 초점이 「더 보기」로 돌아온 **뒤에** 부른다(`AppMenuItem` 의 `onSelect`). 대화상자를 여는 동작이면 그 대화상자가
 * 「더 보기」를 연 자리로 기억해 닫을 때 초점을 여기로 돌려준다 — 바로 부르면 대화상자가 사라질 메뉴 줄을 기억해 초점이 `<body>` 로
 * 떨어지거나, 닫히는 메뉴가 열린 대화상자에서 초점을 뺏는다. `triggerRefs` 는 이 단추를 함께 가리킬 ref(패널을 닫으면 초점이 돌아올
 * 자리 — 데스크톱에서는 「채널 설정」·「활동」 링크가 하던 일)
 */
export function HeaderOverflow({
  items,
  large = false,
  triggerRefs = [],
}: {
  items: readonly OverflowItem[];
  large?: boolean;
  triggerRefs?: ReadonlyArray<RefObject<HTMLElement | null> | undefined>;
}) {
  const refsKey = useRef(triggerRefs);
  refsKey.current = triggerRefs;
  const setTrigger = useCallback((el: HTMLButtonElement | null) => {
    for (const r of refsKey.current) if (r) r.current = el;
  }, []);
  if (items.length === 0) return null;
  return (
    <AppMenu
      trigger={
        <IconButton
          label="더 보기"
          size="sm"
          icon={<EllipsisIcon />}
          ref={setTrigger}
          className={cn(large && "size-11")}
        />
      }
      className="min-w-48"
    >
      {items.map((item) => (
        <Fragment key={item.key}>
          {item.separatorBefore && <MenuSeparator />}
          <AppMenuItem
            icon={item.icon}
            className={cn(large && "min-h-11")}
            color={item.destructive ? "danger" : "default"}
            isDisabled={item.disabled ?? false}
            {...(item.immediate ? { onAction: item.onSelect } : { onSelect: item.onSelect })}
          >
            {item.label}
          </AppMenuItem>
        </Fragment>
      ))}
    </AppMenu>
  );
}
