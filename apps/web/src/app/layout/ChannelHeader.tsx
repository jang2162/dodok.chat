import type { Agent } from "@dodok/shared";
import { roleAtLeast } from "@dodok/shared";
import { UserMinusIcon, UserPlusIcon } from "lucide-react";
import { useRef } from "react";
import { useAgents, useChannel, useMembers, useRole } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { isChannelArchived } from "@/features/channels/archived";
import { ChannelIcon, isPrivateChannel } from "@/features/channels/private";
import { InviteAgentDialog, useInviteFull } from "@/features/conversations/InviteAgentDialog";
import { useSessionInvites } from "@/features/conversations/invitedAgents";
import { useConversationPermissions } from "@/features/conversations/permissions";
import { useConversationView } from "@/features/conversations/queries";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { useOpenFor } from "@/hooks/useOpenFor";
import { ConversationHeader, type HeaderFrame } from "./ConversationHeader";
import type { OverflowItem } from "./HeaderOverflow";
import type { HeaderPanel } from "./PanelTabs";
import { ParticipantsButton } from "./ParticipantsButton";

const PANELS: readonly HeaderPanel[] = ["board", "files", "activity", "settings"];
const TAG = "shrink-0 rounded-ui-sm bg-ui-sunken px-1.5 py-0.5 text-xs font-normal text-ui-muted";

/**
 * 채널 머리 — 이름(비공개·보관 표)과 주제, 참여자 단추(UI 시안 03 — 얼굴 셋 + 총인원, 누르면 사람·에이전트·초대 목록과 멘션·설정·내보내기·초대).
 * 나머지는 `ConversationHeader` 다. 이 세션에만 초대한 에이전트를 내보내는 줄은 좁은 화면의 「더 보기」 에도 있다(참여자 시트까지 가지 않게)
 */
export function ChannelHeader({
  channelId,
  conversationId,
  frame,
}: {
  channelId: string;
  /** 보고 있는 세션 — 설정 패널을 여닫아도 그 세션에 머문다 */
  conversationId: string;
  frame: HeaderFrame;
}) {
  const { canCreate } = useConversationPermissions(channelId);
  const channel = useChannel(channelId);
  const members = useMembers(channelId);
  const agents = useAgents();
  const narrow = useIsNarrow();
  const moreRef = useRef<HTMLElement | null>(null);
  // 참여자 단추 — 그 목록에서 연 초대 대화상자가 닫히면 초점이 여기로
  const participantsRef = useRef<HTMLElement | null>(null);
  const inviteReturn = useRef<HTMLElement | null>(null);
  const inviteFull = useInviteFull(channelId, conversationId);

  const byId = new Map((agents.data ?? []).map((a) => [a.id, a]));
  const channelAgents = (members.data ?? []).flatMap((m): Agent[] => {
    const agent = m.memberType === "agent" ? byId.get(m.memberId) : undefined;
    // 보관(삭제)한 에이전트는 서버 멤버 응답이 빼지만, 다른 탭의 보관 뒤 멤버를 다시 받기 전 틈에도 머리에 남지 않게
    return agent && !isArchived(agent) ? [agent] : [];
  });
  // 이 세션에만 초대한 에이전트(세션 에이전트 초대 스펙 5.4) — 「초대됨」을 달고, 얼굴 메뉴에 「세션에서 내보내기」. 새 세션 창이면 첫 글과
  // 함께 보낼 고른 것(I20 — 「제거」는 담아 둔 것만 지운다)
  const isSession = conversationId !== NEW_CONVERSATION;
  const sessionInvites = useSessionInvites(channelId, conversationId);
  const invited = sessionInvites.invited.filter((agent) => !channelAgents.some((a) => a.id === agent.id));
  const conversation = useConversationView(conversationId).data;
  const role = useRole();
  // 초대·내보내기는 채널에 에이전트를 넣고 빼는 판정과 같다(I3 — 지금은 누구나). 닫힌 세션·보관한 채널은 서버가 거절한다
  const canInvite =
    roleAtLeast(role, "member") &&
    (!isSession || (conversation !== undefined && conversation.closedAt === undefined)) &&
    channel.data !== undefined &&
    !isChannelArchived(channel.data);
  const [inviteOpen, setInviteOpen] = useOpenFor(conversationId, canInvite);

  const menu: OverflowItem[] = canInvite
    ? [
        ...(narrow
          ? invited.map((agent): OverflowItem => ({
              key: `remove:${agent.id}`,
              label: `@${agent.handle} 세션에서 내보내기`,
              icon: <UserMinusIcon />,
              disabled: sessionInvites.removing,
              onSelect: () => sessionInvites.remove(agent.id),
            }))
          : []),
        {
          key: "invite",
          label: "에이전트 초대",
          icon: <UserPlusIcon />,
          disabled: inviteFull,
          onSelect: () => {
            inviteReturn.current = moreRef.current;
            setInviteOpen(true);
          },
        },
      ]
    : [];

  return (
    <ConversationHeader
      testId="channel-header"
      channelId={channelId}
      conversationId={conversationId}
      frame={frame}
      stretch
      title={
        <h1 className="flex items-center gap-1 text-base font-semibold">
          <ChannelIcon channel={channel.data} className="size-4 shrink-0 opacity-60" />
          <span className="truncate">{channel.data?.name}</span>
          {isPrivateChannel(channel.data) && <span className={TAG}>비공개</span>}
          {channel.data && isChannelArchived(channel.data) && <span className={TAG}>보관됨</span>}
        </h1>
      }
      subtitle={
        channel.data?.topic && (
          <span className="truncate text-ui-muted" title={channel.data.topic}>
            {channel.data.topic}
          </span>
        )
      }
      canCreate={canCreate === true}
      panels={PANELS}
      menu={menu}
      moreRef={moreRef}
      tools={
        <>
          <ParticipantsButton
            channelId={channelId}
            conversationId={conversationId}
            channelAgents={channelAgents}
            invited={invited}
            canInvite={canInvite}
            inviteFull={inviteFull}
            onInvite={() => {
              inviteReturn.current = participantsRef.current;
              setInviteOpen(true);
            }}
            narrow={narrow}
            triggerRef={participantsRef}
          />
          {canInvite && (
            <InviteAgentDialog
              key={conversationId}
              channelId={channelId}
              conversationId={conversationId}
              open={inviteOpen}
              onOpenChange={setInviteOpen}
              trigger={false}
              returnFocus={inviteReturn}
            />
          )}
        </>
      }
    />
  );
}
