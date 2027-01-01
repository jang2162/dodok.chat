import type { HomeApprovals, RecentConversations } from "@dodok/shared";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import { api } from "@/api/http";
import { refetchEvery } from "@/api/refetchEvery";
import { SETTLED, useApprovalStore } from "@/features/approvals/approvalStore";

export const HOME = ["home"] as const;
const APPROVALS = [...HOME, "approvals"] as const;
/** 이름과 시각뿐이라 오프라인 사본에도 담는다(pwa/persist) */
export const RECENT = [...HOME, "conversations"] as const;

/** 내가 지금 답할 수 있는 승인 — 누가 답할 수 있는지는 서버가 정한다 */
const approvalsQuery = queryOptions({
  queryKey: APPROVALS,
  queryFn: async () => api<HomeApprovals>("GET", "/home/approvals"),
  meta: { silent: true },
});
export const useHomeApprovals = () => useQuery(approvalsQuery);

export const useRecentConversations = ({ enabled = true } = {}) =>
  useQuery({
    enabled,
    queryKey: RECENT,
    queryFn: async () => (await api<RecentConversations>("GET", "/home/conversations")).data,
    meta: { silent: true },
  });

/** 답을 기다리는 승인의 수. 방금 끝난 것은 목록을 다시 받기 전에도 뺀다 */
export function usePendingApprovals(): number {
  const { data } = useHomeApprovals();
  const settled = useApprovalStore(
    useShallow((s) =>
      (data?.data ?? []).filter(({ approval: { channelId, id } }) => {
        const status = s.byChannel[channelId]?.[id]?.approval.status;
        return status !== undefined && SETTLED.has(status);
      }),
    ),
  ).length;
  return Math.max(0, (data?.total ?? 0) - settled);
}

/** 실시간 — 승인이 생겼거나 끝났거나, 답할 수 있는 사람이 바뀌었다 */
export const homeApprovalsChanged = refetchEvery(APPROVALS, 1_000);
/** 실시간 — 어느 대화에 글이 왔거나 세션이 바뀌었다 */
export const recentConversationsChanged = refetchEvery(RECENT, 3_000);
