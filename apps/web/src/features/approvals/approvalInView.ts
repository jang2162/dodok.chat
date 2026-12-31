import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** 「보기」로 간 카드가 다 들어왔는가 — 결정 단추가 카드 아래쪽에 있으므로 아래 끝으로 본다. 1px 는 소수 자리 배치의 어긋남 */
export function approvalInView(
  card: { top: number; bottom: number },
  view: { top: number; bottom: number },
): boolean {
  return card.bottom > view.top + 1 && card.bottom <= view.bottom + 1;
}

/**
 * 결정 단추가 절반 넘게 보이는가(단추가 두 줄로 접히면 아랫줄). 카드의 아래 끝으로 보면 여백만 잘려도 알림 줄이 떠, 그 줄이 줄인
 * 화면만큼 보이던 단추가 가려진다
 */
export function decisionInView(card: HTMLElement, view: { top: number; bottom: number }): boolean {
  const last = [...card.querySelectorAll('[data-slot="approval-decisions"] button')].at(-1);
  if (!last) return approvalInView(card.getBoundingClientRect(), view);
  const { top, bottom } = last.getBoundingClientRect();
  const middle = (top + bottom) / 2;
  return middle > view.top && middle < view.bottom;
}

/**
 * 화면 밖인 것을 처음 본 때와 이만큼 뒤, 두 번 다 화면 밖이면 알린다(그 사이는 보지 않는다). 끝에 붙어 있어도 카드는 몇 프레임 잘린다 —
 * 새 카드가 재어지고 끝으로 다시 맞춰질 때, 그리고 카드 위의 다른 버블이 길어져 카드가 아래로 밀릴 때. 그때마다 알림 줄이 떴다 사라지지 않게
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
        return !card || !decisionInView(card, view);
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
