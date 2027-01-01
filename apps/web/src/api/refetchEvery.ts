import type { QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * 바뀌었다는 것만 오는 자료를 다시 받는 함수. 에이전트가 바쁘면 줄지어 와서, 곧바로 한 번 받고 그 뒤로는 `ms` 에 한 번까지만 받는다.
 * 떠 있는 것만 다시 부르고 나머지는 낡은 것으로 둔다
 */
export function refetchEvery(queryKey: QueryKey, ms: number): (qc: QueryClient) => void {
  const waiting = new WeakMap<QueryClient, { again: boolean }>();
  return function changed(qc) {
    const held = waiting.get(qc);
    if (held) {
      held.again = true;
      return;
    }
    const mine = { again: false };
    waiting.set(qc, mine);
    void qc.invalidateQueries({ queryKey });
    setTimeout(() => {
      waiting.delete(qc);
      if (mine.again) changed(qc);
    }, ms);
  };
}
