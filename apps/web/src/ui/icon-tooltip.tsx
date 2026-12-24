import { Tooltip } from "@develma/ui";
import type { ReactElement } from "react";
import { Focusable } from "react-aria-components";

export const ICON_TOOLTIP_DELAY_MS = 300;

/**
 * 보이는 글이 없는 앱의 단추·링크를 툴팁으로 감싼다. ui 의 `IconButton` 은 스스로 띄우므로 쓰지 않는다.
 * `label` 이 없으면 자식 그대로, `disabled` 면 뜨지 않는다
 */
export function IconTooltip({
  label,
  disabled = false,
  children,
}: {
  label: string | undefined;
  disabled?: boolean;
  children: ReactElement;
}): ReactElement {
  if (!label) return children;
  return (
    <Tooltip content={label} delay={ICON_TOOLTIP_DELAY_MS} closeDelay={0} isDisabled={disabled}>
      <Focusable>{children as ReactElement<React.DOMAttributes<Element>, string>}</Focusable>
    </Tooltip>
  );
}
