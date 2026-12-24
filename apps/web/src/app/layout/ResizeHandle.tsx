import { ResizeHandle as UiResizeHandle } from "@develma/ui";
import { type PointerEvent, type RefObject, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import type { Range } from "./useLayoutWidths";

/**
 * 칸 경계의 끌기 손잡이 — ui 의 손잡이를 경계 위에 얹는다. ui 는 최소·최대에서 멈춘 값만 주는데 사이드바는 최소보다 더 끌면 접히므로,
 * 끄는 동안의 너비는 바깥에서 재어 `onDrag` 로 넘긴다(범위는 저장소가 지킨다). 키보드와 두 번 누르기는 ui 의 값 그대로 `onSet`.
 * `grow` 는 오른쪽으로 끌 때 늘어나는가 — 사이드바는 오른쪽(+1), 패널은 왼쪽(-1)이 늘어난다
 */
export function ResizeHandle({
  label,
  value,
  range,
  grow,
  onDrag,
  onCommit,
  onSet,
  className,
  ref,
}: {
  label: string;
  /** 지금 그린 너비 */
  value: number;
  range: Range;
  grow: 1 | -1;
  /** `start` 는 끌기 시작 때 너비 */
  onDrag: (raw: number, start: number) => void;
  onCommit: () => void;
  /** 키보드·더블클릭 — 바로 저장한다 */
  onSet: (value: number) => void;
  className?: string;
  ref?: RefObject<HTMLElement | null>;
}) {
  // `moved` — 단순 클릭은 저장값을 건드리지 않는다: `value` 는 창에 맞춰 줄인 그린 값일 수 있어 그대로 적으면 저장된 너비가 줄어든다
  const drag = useRef<{ x: number; value: number; id: number; moved: boolean } | null>(null);
  const finish = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved) onCommit();
  };
  // 끄는 중에 사라지면(사이드바가 접혔다) 놓기가 오지 않는다 — 그때까지를 저장한다
  const finishRef = useRef(finish);
  finishRef.current = finish;
  useEffect(() => () => finishRef.current(), []);
  const onEnd = (e: PointerEvent) => {
    if (drag.current?.id === e.pointerId) finish();
  };
  return (
    <div
      ref={(el) => {
        if (ref) ref.current = el?.querySelector<HTMLElement>('[role="separator"]') ?? null;
      }}
      className={cn("absolute inset-y-0 z-10 flex", className)}
      onPointerDownCapture={(e) => {
        if (e.button === 0) drag.current = { x: e.clientX, value, id: e.pointerId, moved: false };
      }}
      onPointerMoveCapture={(e) => {
        const d = drag.current;
        if (d?.id !== e.pointerId || (!d.moved && e.clientX === d.x)) return;
        d.moved = true;
        onDrag(d.value + (e.clientX - d.x) * grow, d.value);
      }}
      onPointerUp={onEnd}
      onPointerCancel={onEnd}
      onLostPointerCapture={onEnd}
    >
      <UiResizeHandle
        label={label}
        value={value}
        minValue={range.min}
        maxValue={range.max}
        defaultValue={range.initial}
        panel={grow === 1 ? "start" : "end"}
        onChange={(next) => {
          if (!drag.current) onSet(next);
        }}
      />
    </div>
  );
}
