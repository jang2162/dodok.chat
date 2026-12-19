import {
  type ComponentProps,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  cloneElement,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Slot, Tooltip as TooltipPrimitive } from "radix-ui";
import { flushSync } from "react-dom";
import { focusMovedByKeyboard } from "./lastInput";
import { Tooltip, TooltipContent, TooltipProvider, useHasTooltipProvider } from "./tooltip";

export const ICON_TOOLTIP_DELAY_MS = 300;

/**
 * Radix 가 문서에 내는 두 이벤트 이름 — 공개 API 가 아니다. 앞의 이름이 바뀌면 icon-tooltip.test.tsx 의 disabled·Esc 시험이 깨진다.
 * 앞의 것은 떠 있는 툴팁을 모두 닫는다. `open` 만 거짓으로 바꾸면 공급자가 닫힌 것을 몰라, 한참 뒤의 다음 툴팁이 지연 없이 뜬다.
 * 뒤의 것은 층들이 누가 맨 위인지 다시 보게 한다. 툴팁이 떼일 때 Radix 도 스스로 내지만 React 가 그 갱신을 같은 키 이벤트 안에
 * 처리한다는 보장이 없어(우선순위가 낮다) `flushSync` 로 한 번 더 낸다 — 빼도 시험은 통과한다
 */
const RADIX_TOOLTIP_OPEN = "tooltip.open";
const RADIX_LAYERS_CHANGED = "dismissableLayer.update";

function closeTooltips(): void {
  document.dispatchEvent(new CustomEvent(RADIX_TOOLTIP_OPEN));
}

/**
 * 자식 하나(보이는 글이 없는 단추·링크)를 툴팁으로 감싼다. `label` 이 없으면 자식 그대로, `disabled` 면 뜨지 않는다.
 * 공용 `Button` 은 아이콘 크기면 스스로 이것을 쓴다 — 손으로 감싸는 것은 `Button` 을 쓰지 않는 단추뿐이다.
 * 감싼 단추의 `title` 은 지운다(브라우저 설명과 겹쳐 뜬다)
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
  const hasProvider = useHasTooltipProvider();
  if (!label) return children;
  const tooltip = (
    <LabelTooltip label={label} disabled={disabled}>
      {children}
    </LabelTooltip>
  );
  return hasProvider ? tooltip : <TooltipProvider>{tooltip}</TooltipProvider>;
}

/**
 * Radix 가 단추에 얹는 자기 열림 상태와 설명을 뗀다 — 감싼 것이 메뉴·팝오버의 Trigger 면 그쪽의 `data-state` 를 이겨
 * 열린 모양이 죽는다. 값을 undefined 로 주는 것으로는 안 된다(그 undefined 가 이긴다)
 */
function Untouched({
  "data-state": _state,
  "aria-describedby": _describedBy,
  ...props
}: ComponentProps<typeof Slot.Root> & { "data-state"?: string }) {
  return <Slot.Root {...props} />;
}

function LabelTooltip({
  label,
  disabled,
  children,
}: {
  label: string;
  disabled: boolean;
  children: ReactElement;
}): ReactElement {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // 누른 뒤 떠날 때까지 숨긴다 — Radix 는 지연 중에 누른 것과 preventDefault 된 pointerdown·클릭(메뉴 여는 단추·라우터 Link)으로는
  // 닫지 않아, 길게 누르거나 끄는 동안 뜨고 누른 뒤에도 남는다
  const [pressed, setPressed] = useState(false);
  const shown = open && !pressed && !disabled;
  // 이름과 다른 글만 설명으로 잇는다 — 같으면 화면 읽기가 두 번 읽는다
  const [describes, setDescribes] = useState(false);

  useLayoutEffect(() => {
    const el = trigger.current;
    setDescribes(shown && el !== null && label !== (el.getAttribute("aria-label") ?? el.textContent.trim()));
  }, [shown, label]);

  // 떠 있는 채 disabled 가 되면 pointerleave 를 믿을 수 없어 스스로 닫는다. 내용은 이 커밋에서 떼이지만 Radix 의 듣는 자리는
  // passive 정리까지 남아 있어 layout 단계의 이벤트를 듣는다
  useLayoutEffect(() => {
    if (!disabled || !open) return;
    closeTooltips();
    setOpen(false);
  }, [disabled, open]);

  // 떠 있는 채 단추가 떼일 때도 같다. 떼이는 순간의 값이 필요해 ref 로 본다
  const shownRef = useRef(false);
  useLayoutEffect(() => {
    shownRef.current = shown;
  }, [shown]);
  useLayoutEffect(
    () => () => {
      if (shownRef.current) closeTooltips();
    },
    [],
  );

  // Esc — Radix 는 맨 위 층 하나에만 Esc 를 준다. 툴팁도 층이라 그냥 두면 대화상자 대신 툴팁이 먹고 preventDefault 까지 한다.
  // Radix 가 듣는 document 캡처보다 먼저 툴팁을 치우고 아래 층이 제가 맨 위인 것을 알게 해, 같은 Esc 가 그 층까지 간다
  useEffect(() => {
    if (!shown) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      flushSync(closeTooltips);
      flushSync(() => document.dispatchEvent(new CustomEvent(RADIX_LAYERS_CHANGED)));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [shown]);

  const dismiss = () => {
    if (shown) closeTooltips();
  };
  // 클릭이 아니라 키에서 닫는다 — 받은 onClick 으로 제 동작을 덮어쓰는 단추(Streamdown)가 있어 클릭에 기대지 않는다
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") dismiss();
  };
  const onFocus = (e: FocusEvent) => {
    // 메뉴·대화상자를 닫아 돌아온 초점, 대화상자가 열리며 온 초점, 클릭으로 간 초점. Radix 는 preventDefault 를 보고 열지 않는다
    if (focusMovedByKeyboard()) setPressed(false);
    else e.preventDefault();
  };
  const child = children as ReactElement<{ "aria-describedby"?: string }>;

  return (
    <Tooltip open={open} onOpenChange={setOpen} delayDuration={ICON_TOOLTIP_DELAY_MS} disableHoverableContent>
      {/* ui 의 `TooltipTrigger` 는 data-slot 까지 얹는다 */}
      <TooltipPrimitive.Trigger
        asChild
        ref={trigger}
        onFocus={onFocus}
        onPointerMove={(e) => {
          // 무언가를 끌거나 글을 긁으며 지나갈 때 놓을 자리를 덮지 않게
          if (disabled || e.buttons !== 0) e.preventDefault();
        }}
        onPointerDown={() => {
          dismiss();
          setPressed(true);
        }}
        onPointerLeave={() => setPressed(false)}
        onKeyDown={onKeyDown}
      >
        <Untouched>
          {describes && !child.props["aria-describedby"]
            ? cloneElement(child, { "aria-describedby": id })
            : child}
        </Untouched>
      </TooltipPrimitive.Trigger>
      {/* 닫히는 애니메이션 없이 곧바로 뗀다 — 메뉴를 열거나 화면을 옮긴 뒤까지 남지 않게 */}
      {shown && (
        <TooltipContent id={id} passThrough collisionPadding={4} className="max-w-xs">
          {label}
        </TooltipContent>
      )}
    </Tooltip>
  );
}
