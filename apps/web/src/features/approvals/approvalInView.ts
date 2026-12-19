import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** 결정 단추가 카드 아래쪽에 있으므로 아래 끝이 보이는지로 판정한다. 1px 는 소수 자리 배치의 어긋남 */
export function approvalInView(
  card: { top: number; bottom: number },
  view: { top: number; bottom: number },
): boolean {
  return card.bottom > view.top + 1 && card.bottom <= view.bottom + 1;
}

/**
 * 카드가 이만큼 줄곧 화면 밖일 때만 알린다 — 끝에 붙어 있어도 새 카드가 재어지고 끝으로 다시 맞춰지기까지 몇 프레임은 잘려 있다.
 * 그 사이에 알림 줄이 떴다 사라지지 않게
 */
const SHOW_DELAY_MS = 200;

export const findApprovalCard = (root: HTMLElement | null, id: string): HTMLElement | null =>
  root?.querySelector<HTMLElement>(`[data-approval-id="${id}"]`) ?? null;

/**
 * `ids` 가운데 카드가 스크롤 영역 밖인 것(대화 화면 다듬기 스펙 4.1 알림 줄). 가상 목록이 그리지 않은 카드는 문서에 없으므로 화면 밖이다.
 * 목록이 다시 그려질 때마다(행·크기 변화) 스스로 재고, 다시 그려지지 않는 변화(스크롤·영역 크기)는 부르는 쪽이 `measure` 로 알린다 —
 * 어느 쪽이든 한 프레임에 한 번만 잰다
 */
export function useOffscreenApprovals(
  scrollRef: RefObject<HTMLElement | null>,
  ids: readonly string[],
): { offscreen: readonly string[]; measure: () => void } {
  const [offscreen, setOffscreen] = useState<readonly string[]>([]);
  const latest = useRef({ ids, offscreen });
  useLayoutEffect(() => {
    latest.current = { ids, offscreen };
  });
  const raf = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const measure = useCallback(() => {
    const none = () => latest.current.ids.length === 0 && latest.current.offscreen.length === 0;
    if (raf.current !== 0 || none()) return;
    const outside = (): string[] => {
      const el = scrollRef.current;
      if (!el) return [];
      const view = el.getBoundingClientRect();
      return latest.current.ids.filter((id) => {
        const card = findApprovalCard(el, id);
        return !card || !approvalInView(card.getBoundingClientRect(), view);
      });
    };
    const commit = (next: readonly string[]) =>
      setOffscreen((prev) =>
        prev.length === next.length && prev.every((id, i) => id === next[i]) ? prev : next,
      );
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      const now = outside();
      const shown = now.filter((id) => latest.current.offscreen.includes(id));
      commit(shown);
      if (shown.length < now.length && timer.current === undefined)
        timer.current = setTimeout(() => {
          timer.current = undefined;
          commit(outside());
        }, SHOW_DELAY_MS);
    });
  }, [scrollRef]);

  useEffect(measure);
  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      clearTimeout(timer.current);
      raf.current = 0;
      timer.current = undefined;
    },
    [],
  );
  return { offscreen, measure };
}
