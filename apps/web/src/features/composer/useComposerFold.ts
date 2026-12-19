import { type HTMLAttributes, useCallback, useEffect, useRef, useState } from "react";

/** 손을 뗀 뒤 click 을 기다리는 시간 — 누른 채 밖으로 끌면 click 이 오지 않는다 */
const CLICK_WAIT_MS = 500;

/**
 * 초점이 아직 작성기의 것인가 — 상자 안이거나, 상자 안 단추가 연 팝오버(포털이라 DOM 으로는 밖이다) 안. 잠긴 단추(보낸 뒤의 「보내기」)에
 * 남은 초점은 치지 않는다 — 브라우저가 `blur` 없이 거둔다
 */
function keepsFocus(box: Element, target: EventTarget | null): boolean {
  if (!(target instanceof Element) || target.matches(":disabled")) return false;
  if (box.contains(target)) return true;
  return Array.from(box.querySelectorAll("[aria-controls]")).some((trigger) =>
    document.getElementById(trigger.getAttribute("aria-controls") ?? "")?.contains(target),
  );
}

/**
 * 좁은 화면의 빈 작성기를 한 줄로 접을지(대화 화면 다듬기 스펙 4.3). `busy` 는 글·첨부·링크 카드·함께 초대·「채널에도 보내기」 중
 * 하나라도 있음. 펼침은 입력의 초점에만 반응하고, 그 초점이 작성기 밖으로 나가면 접는다.
 * 터치에서는 단추의 `click` 보다 입력의 `blur` 가 먼저 올 수 있다(`relatedTarget` 없이) — 그때 접으면 단추가 손가락 밑에서 달아나 눌리지
 * 않으므로, 상자를 누르고 있는 동안은 `click` 이 끝난 뒤로 미룬다
 */
export function useComposerFold({ narrow, busy }: { narrow: boolean; busy: boolean }): {
  folded: boolean;
  onEditorFocus: () => void;
  boxProps: Pick<HTMLAttributes<HTMLElement>, "onBlurCapture" | "onPointerDownCapture">;
} {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLElement | null>(null);
  /** 누르는 중이면 그 기다림을 걷는 함수 */
  const press = useRef<(() => void) | null>(null);

  const settle = useCallback(() => {
    if (press.current || !box.current) return;
    if (!keepsFocus(box.current, document.activeElement)) setOpen(false);
  }, []);

  useEffect(() => () => press.current?.(), []);
  // 보내서 비면 「보내기」가 잠기며 초점이 이벤트 없이 사라진다 — 비는 순간 다시 본다
  useEffect(() => {
    if (!busy) settle();
  }, [busy, settle]);

  return {
    folded: narrow && !busy && !open,
    onEditorFocus: useCallback(() => setOpen(true), []),
    boxProps: {
      onBlurCapture: (e) => {
        box.current = e.currentTarget;
        if (!press.current && !keepsFocus(e.currentTarget, e.relatedTarget)) setOpen(false);
      },
      onPointerDownCapture: (e) => {
        box.current = e.currentTarget;
        press.current?.();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finishIn = (ms: number) => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            stop();
            settle();
          }, ms);
        };
        const onUp = () => finishIn(CLICK_WAIT_MS);
        // click 바로 안에서 접지 않는다 — label 을 누르면 그 뒤의 기본 동작이 체크에 click 을 넘기는데, 접혀 체크가 사라지면 켜지지 않는다
        const onDone = () => finishIn(0);
        const stop = () => {
          press.current = null;
          clearTimeout(timer);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onDone);
          window.removeEventListener("click", onDone);
        };
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onDone);
        window.addEventListener("click", onDone);
        press.current = stop;
      },
    },
  };
}
