import { type QueryClient, type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/http";

/**
 * 「목록에서 지우기」 두 요청(비활성 항목 숨김 스펙 4.3) — 한 건 `POST <one(id)>`, 모두 `POST <all>`. 성공하면 `apply` 가 캐시에서 그 줄을
 * 곧바로 빼고(초점을 옮길 수 있게), 끝나면 `invalidate` 를 다시 받는다. 실패는 전역 토스트
 */
export function useHide({
  one,
  all,
  apply,
  invalidate,
}: {
  one: (id: string) => string;
  all: string;
  /** 지운 줄 id 들을 캐시에서 뺀다(모두 지우기는 지금 보이는 비활성 줄 전부) */
  apply: (qc: QueryClient, ids: readonly string[]) => void;
  invalidate: readonly QueryKey[];
}) {
  const qc = useQueryClient();
  const refresh = () => {
    for (const queryKey of invalidate) void qc.invalidateQueries({ queryKey });
  };
  const single = useMutation({
    mutationFn: (id: string) => api<{ ok: true }>("POST", one(id)),
    onSettled: refresh,
  });
  const bulk = useMutation({
    mutationFn: (_ids: readonly string[]) => api<{ hidden: number }>("POST", all),
    onSettled: refresh,
  });
  return {
    hide: (id: string, onDone?: () => void) =>
      single.mutate(id, {
        onSuccess: () => {
          apply(qc, [id]);
          onDone?.();
        },
      }),
    hideAll: (ids: readonly string[], onDone?: () => void) =>
      bulk.mutate(ids, {
        onSuccess: () => {
          apply(qc, ids);
          onDone?.();
        },
      }),
    pending: single.isPending || bulk.isPending,
  };
}
