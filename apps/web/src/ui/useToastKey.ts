import { useEffect } from "react";

const TOASTS = '[data-react-aria-top-layer] [role="alertdialog"]';

/**
 * F6 — 떠 있는 알림의 첫 단추(「되돌리기」)로 가고, 다시 누르면 있던 자리로 돌아온다. 초점이 있는 동안 알림은 사라지지 않는다. react-aria 의
 * 랜드마크가 하는 일이지만 ui 0.12 의 알림 영역은 거기 등록되지 않는다(등록할 때 요소가 아직 없다) — 고쳐지면 그쪽이 먼저 받아 여기까지 오지 않는다
 */
export function useToastKey(): void {
  useEffect(() => {
    let from: HTMLElement | null = null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "F6" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const at = document.activeElement as HTMLElement | null;
      const inside = at?.closest(TOASTS) != null;
      const to = inside ? from : document.querySelector<HTMLElement>(`${TOASTS} button`);
      if (!to?.isConnected) return;
      e.preventDefault();
      if (!inside) from = at;
      to.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}
