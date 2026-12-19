import { type FocusEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";

/** 손을 뗀 뒤 click 을 기다리는 시간 — 누른 채 밖으로 끌면 click 이 오지 않는다 */
const CLICK_WAIT_MS = 500;

/** 접으면 사라지는 단추를 감싼 요소에 붙인다 */
export const UNFOLDED_ONLY = { "data-unfolded-only": "" } as const;

/** `target` 이 `root` 안이거나, `root` 안 단추가 연 팝오버(포털이라 DOM 으로는 밖이다) 안인가 */
function owns(root: Element, target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (root.contains(target)) return true;
  return Array.from(root.querySelectorAll("[aria-controls]")).some((trigger) =>
    document.getElementById(trigger.getAttribute("aria-controls") ?? "")?.contains(target),
  );
}

/** 초점이 아직 작성기의 것인가. 잠긴 단추(보낸 뒤의 「보내기」)에 남은 초점은 치지 않는다 — 브라우저가 `blur` 없이 거둔다 */
const keepsFocus = (box: Element, target: EventTarget | null) =>
  owns(box, target) && !(target as Element).matches(":disabled");

/** 접으면 사라지는 단추에 초점이 있는가 */
const onVanishing = (box: Element, target: EventTarget | null) =>
  Array.from(box.querySelectorAll("[data-unfolded-only]")).some((el) => owns(el, target));

/**
 * 좁은 화면의 빈 작성기를 한 줄로 접을지(대화 화면 다듬기 스펙 4.3). `busy` 는 글·첨부·링크 카드·함께 초대·「채널에도 보내기」 중
 * 하나라도 있음. 펼침은 입력의 초점에만 반응하고, 그 초점이 작성기 밖으로 나가면 접는다. 접으면 사라지는 단추에 초점이 있는 동안은
 * 접지 않는다 — 초점이 body 로 떨어진다.
 * 터치에서는 단추의 `click` 보다 입력의 `blur` 가 먼저 온다 — 그때 접으면 작성기 안의 단추도, 맨 아래에 붙은 목록의 단추도 손가락 밑에서
 * 달아나 눌리지 않는다. 그래서 화면 어디든 누르고 있는 동안은 `click` 이 끝난 뒤로 미룬다
 */
export function useComposerFold({ narrow, busy }: { narrow: boolean; busy: boolean }): {
  folded: boolean;
  onEditorFocus: () => void;
  boxProps: {
    ref: RefObject<HTMLDivElement | null>;
    onBlurCapture: (e: FocusEvent) => void;
  };
} {
  const [open, setOpen] = useState(false);
  /** 접으면 사라지는 단추에 초점이 있다 */
  const [held, setHeld] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  /** 누르는 중이면 그 기다림을 걷는 함수 */
  const press = useRef<(() => void) | null>(null);
  const folded = narrow && !busy && !open && !held;

  /** 초점이 `target` 으로 갔다 — 누르는 중이면 그 누름이 끝날 때 다시 본다 */
  const moved = useCallback((target: EventTarget | null) => {
    if (press.current || !box.current) return;
    if (!keepsFocus(box.current, target)) setOpen(false);
    setHeld(onVanishing(box.current, target));
  }, []);

  const foldable = narrow && !folded;
  // 누른 곳이 전파를 막아도 듣도록 모두 capture 로 받는다
  useEffect(() => {
    if (!foldable) return;
    const onDown = () => {
      press.current?.();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finishIn = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          stop();
          moved(document.activeElement);
        }, ms);
      };
      const onUp = () => finishIn(CLICK_WAIT_MS);
      // click 바로 안에서 접지 않는다 — label 을 누르면 그 뒤의 기본 동작이 체크에 click 을 넘기는데, 접혀 체크가 사라지면 켜지지 않는다
      const onDone = () => finishIn(0);
      const stop = () => {
        press.current = null;
        clearTimeout(timer);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onDone, true);
        window.removeEventListener("click", onDone, true);
      };
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onDone, true);
      window.addEventListener("click", onDone, true);
      press.current = stop;
    };
    const onFocusIn = (e: globalThis.FocusEvent) => moved(e.target);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("focusin", onFocusIn, true);
      press.current?.();
    };
  }, [foldable, moved]);

  // 초점 이벤트 없이 바뀌는 둘 — 보내서 비면 「보내기」가 잠기며 초점이 사라지고, 폭이 바뀌면 기다리던 누름을 버린다
  useEffect(() => {
    if (!busy) moved(document.activeElement);
  }, [busy, narrow, moved]);

  return {
    folded,
    onEditorFocus: useCallback(() => setOpen(true), []),
    boxProps: {
      ref: box,
      // 갈 곳이 있으면 도착한 뒤(focusin)에 본다 — 옮겨 가는 도중에 접어 요소를 지우면 폰 스레드 시트의 초점 가둠이 초점을 시트로 가져간다
      onBlurCapture: (e) => {
        if (!e.relatedTarget) moved(null);
      },
    },
  };
}
