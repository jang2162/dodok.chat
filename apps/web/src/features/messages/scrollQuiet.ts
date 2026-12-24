import { createContext, startTransition, use, useEffect, useState } from "react";

/** 마지막 스크롤 뒤 이만큼 잠잠하면 멈춘 것으로 본다 */
const QUIET_MS = 120;

/** 목록이 굴러가는 중인가 — 목록 하나에 하나. 다시 그리지 않고 물어보고, 멈추면 한 번 알려 준다 */
export class ScrollQuiet {
  #last = -Infinity;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #waiting = new Set<() => void>();

  noteScroll(): void {
    this.#last = performance.now();
    this.#timer ??= setTimeout(this.#check, QUIET_MS);
  }

  /** 단추가 늘 보이는 손가락 화면에서는 늦게 만들면 튀어나와 보이므로 늘 멈춘 것으로 친다 */
  get moving(): boolean {
    return performance.now() - this.#last < QUIET_MS && !window.matchMedia("(hover: none)").matches;
  }

  onQuiet(run: () => void): () => void {
    this.#waiting.add(run);
    this.#timer ??= setTimeout(this.#check, QUIET_MS);
    return () => this.#waiting.delete(run);
  }

  readonly #check = () => {
    const left = QUIET_MS - (performance.now() - this.#last);
    this.#timer = left > 0 ? setTimeout(this.#check, left) : undefined;
    if (this.#timer !== undefined) return;
    const runs = [...this.#waiting];
    this.#waiting.clear();
    startTransition(() => {
      for (const run of runs) run();
    });
  };
}

export const ScrollQuietContext = createContext<ScrollQuiet | null>(null);

/**
 * 굴러가는 동안 새로 생긴 줄이면 멈출 때까지 false. 메시지마다 메뉴와 툴팁이 달린 단추가 셋이라, 빠르게 굴리면 지나갈 줄의 단추를 만드는
 * 데 프레임을 쓴다. 한 번 참이 되면 그대로다. ui 0.10.1 에서도 이것을 빼면 WebKit 에서 빠지는 프레임이 0.6% 에서 6.4% 가 된다
 */
export function useSettled(): boolean {
  const quiet = use(ScrollQuietContext);
  const [settled, setSettled] = useState(() => !quiet?.moving);
  useEffect(() => {
    if (settled || !quiet) return;
    return quiet.onQuiet(() => setSettled(true));
  }, [settled, quiet]);
  return settled;
}
