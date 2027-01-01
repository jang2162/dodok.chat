import type { LocalTokenStatus } from "@dodok/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/http";
import { qk } from "@/api/queries";

/** 0.21 까지 쓰던 로컬 토큰 — 소유자만 본다 */
export const useLocalToken = (enabled: boolean) =>
  useQuery({
    queryKey: qk.localToken,
    queryFn: () => api<LocalTokenStatus>("GET", "/local-token"),
    enabled,
  });

export function useRevokeLocalToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>("DELETE", "/local-token"),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.localToken }),
  });
}
