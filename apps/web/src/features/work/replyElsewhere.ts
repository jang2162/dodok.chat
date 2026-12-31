import type { Approval } from "@dodok/shared";
import { useParams } from "@tanstack/react-router";
import { useShallow } from "zustand/react/shallow";
import { selectChannelApprovals, useApprovalStore } from "@/features/approvals/approvalStore";
import { useCanDecide } from "@/features/approvals/useDecision";
import { type Work, useWorkStore } from "./store";

/**
 * 지금 화면 말고 내가 답할 것이 있는가 — 사이드바가 가려진 화면의 메뉴 버튼이 점으로 알린다. 누가 답할 수 있는지는 서버가 정한
 * `needsReply` 를 따른다. 보고 있는 채널의 것은 다른 세션의 카드일 때만 센다 — 이 세션의 것은 카드나 작성기 위 알림 줄이 보인다
 */
export function replyElsewhere(
  byChannel: Readonly<Record<string, Work>>,
  here: { channelId?: string; conversationId?: string; mine: readonly Approval[] },
): boolean {
  return Object.entries(byChannel).some(
    ([channelId, work]) =>
      work.needsReply &&
      (channelId !== here.channelId || here.mine.some((a) => a.conversationId !== here.conversationId)),
  );
}

export function useReplyElsewhere(): boolean {
  const { channelId, conversationId } = useParams({ strict: false }) as {
    channelId?: string;
    conversationId?: string;
  };
  const canDecide = useCanDecide(channelId ?? "");
  const approvals = useApprovalStore(useShallow(selectChannelApprovals(channelId ?? "")));
  const mine = approvals.map((v) => v.approval).filter((a) => a.status === "pending" && canDecide(a));
  return useWorkStore((s) => replyElsewhere(s.byChannel, { channelId, conversationId, mine }));
}
