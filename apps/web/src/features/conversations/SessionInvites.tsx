import { UserMinusIcon, UserPlusIcon, XIcon } from "lucide-react";
import type { OverflowItem } from "@/app/layout/HeaderOverflow";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { Button } from "@/ui/button";
import { IconTooltip } from "@/ui/icon-tooltip";
import { useSessionInvites } from "./invitedAgents";
import { useInviteFull } from "./InviteAgentDialog";
import { useConversationView } from "./queries";

/**
 * DM·그룹 DM 머리에서 초대할 수 있나(세션 에이전트 초대 I14) — 쓸 수 있는 DM(`writable` — 읽기 전용이 아니고 세션이 있는 묶음)이고, 세션이
 * 닫히지 않았거나 새 세션 창이다. 누가(주인·사람 참여자)는 그 화면을 볼 수 있는 사람이라 따로 보지 않는다 — 서버가 다시 본다
 */
export function useCanInviteHere(conversationId: string, writable: boolean): boolean {
  const conversation = useConversationView(conversationId).data;
  if (!writable) return false;
  if (conversationId === NEW_CONVERSATION) return true;
  return conversation !== undefined && conversation.closedAt === undefined;
}

/**
 * DM·그룹 DM 머리의 초대 줄(넓은 화면) — 초대한 에이전트마다 「@핸들 초대됨」 알약(누를 수 있으면 「세션에서 내보내기」, 새 세션 창이면
 * 「빼기」)과 「에이전트 초대」 단추. 대화상자는 머리가 쥔다(좁은 화면 「더 보기」와 같은 것을 연다)
 */
export function SessionInvitePills({
  channelId,
  conversationId,
  canInvite,
  onInvite,
}: {
  channelId: string;
  conversationId: string;
  canInvite: boolean;
  onInvite: () => void;
}) {
  const { invited, isNew, remove, removing } = useSessionInvites(channelId, conversationId);
  const full = useInviteFull(channelId, conversationId);
  if (invited.length === 0 && !canInvite) return null;
  return (
    <div className="flex min-w-0 shrink items-center gap-1" aria-label="이 세션에만 초대" role="group">
      {invited.map((agent) => (
        <span
          key={agent.id}
          className="flex shrink-0 items-center gap-0.5 rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
        >
          @{agent.handle}
          <span className="sr-only">,</span> 초대됨
          {canInvite && (
            <IconTooltip label={isNew ? "초대 빼기" : "세션에서 내보내기"} disabled={removing}>
              <button
                type="button"
                className="ml-0.5 rounded-full p-0.5 hover:bg-muted"
                aria-label={isNew ? `@${agent.handle} 초대 빼기` : `@${agent.handle} 세션에서 내보내기`}
                disabled={removing}
                onClick={() => remove(agent.id)}
              >
                <XIcon className="size-3" />
              </button>
            </IconTooltip>
          )}
        </span>
      ))}
      {canInvite && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="에이전트 초대"
          title="에이전트 초대"
          disabled={full}
          onClick={onInvite}
        >
          <UserPlusIcon />
        </Button>
      )}
    </div>
  );
}

/** 좁은 화면 「더 보기」 메뉴의 초대 줄 — 채널 머리와 같은 꼴(내보내기 줄들, 그다음 「에이전트 초대」) */
export function useSessionInviteOverflow(
  channelId: string,
  conversationId: string,
  canInvite: boolean,
  onInvite: () => void,
): OverflowItem[] {
  const { invited, isNew, remove, removing } = useSessionInvites(channelId, conversationId);
  const full = useInviteFull(channelId, conversationId);
  if (!canInvite) return [];
  return [
    ...invited.map((agent): OverflowItem => ({
      key: `remove:${agent.id}`,
      label: isNew ? `@${agent.handle} 초대 빼기` : `@${agent.handle} 세션에서 내보내기`,
      icon: <UserMinusIcon />,
      disabled: removing,
      onSelect: () => remove(agent.id),
    })),
    { key: "invite", label: "에이전트 초대", icon: <UserPlusIcon />, disabled: full, onSelect: onInvite },
  ];
}
