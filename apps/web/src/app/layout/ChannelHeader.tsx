import { IconButton } from "@develma/ui";
import { LinkIconButton } from "@/ui/link-button";
import { type Agent, roleAtLeast } from "@dodok/shared";
import { useMatchRoute, useNavigate } from "@tanstack/react-router";
import {
  CircleSlashIcon,
  FolderIcon,
  ListTodoIcon,
  ListIcon,
  SettingsIcon,
  SquarePenIcon,
  UserMinusIcon,
  UserPlusIcon,
} from "lucide-react";
import { type RefObject, useRef } from "react";
import { useAgents, useChannel, useMembers, useRole } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { ChannelIcon, isPrivateChannel } from "@/features/channels/private";
import { isChannelArchived } from "@/features/channels/archived";
import {
  CloseConversationButton,
  CloseConversationDialog,
  ConversationTitle,
  useCanCloseConversation,
} from "@/features/conversations/ConversationTitle";
import { InviteAgentDialog, useInviteFull } from "@/features/conversations/InviteAgentDialog";
import { useSessionInvites } from "@/features/conversations/invitedAgents";
import { useConversationPermissions } from "@/features/conversations/permissions";
import { useCloseSession } from "@/features/conversations/useCloseSession";
import { useConversationView } from "@/features/conversations/queries";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { useMyTurnCount } from "@/features/board/parts";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { useOpenFor } from "@/hooks/useOpenFor";
import { cn } from "@/lib/utils";
import { HeaderOverflow, type OverflowItem } from "./HeaderOverflow";
import { ParticipantsButton } from "./ParticipantsButton";
import { BoardTabLink, FilesTabLink } from "./PanelTabs";
import { OpenSidebarButton } from "./sidebarSheet";

/**
 * 채널 헤더(스펙 2.4): 이름(보관한 채널이면 「보관됨」), 지금 세션 제목(채널 세션 스펙 「웹」 장 — 권한이 있으면 눌러 이름 바꾸기)·주제,
 * 참여자 단추(UI 시안 03 — 얼굴 셋 + 총인원, 누르면 사람·에이전트·초대 목록과 멘션·설정·내보내기·초대), 「새 세션」(만들 수 있는 사람에게만)·「세션 닫기」, 설정 패널 여닫기.
 * 좁은 화면이면 왼쪽에 「채널 목록 열기」, 오른쪽 단추들은 「더 보기」 메뉴 하나로(스펙 2026-11-19 U6 — 주제는 숨기고, 참여자 단추는
 * 시트로 연다. 초대·초대한 에이전트 내보내기는 메뉴 줄에도 남는다). `settingsRef` 는 그 설정 링크 — 좁은 화면 시트가 닫히면
 * 초점이 여기로 돌아온다(브라우저 검증 D14). `onToggleList` 를 주면 「세션 목록」 여닫기 단추를 그린다 — `listRef` 는 그 단추(좁은 화면
 * 시트가 닫히면 초점이 여기로 돌아온다)
 */
export function ChannelHeader({
  channelId,
  conversationId,
  settingsRef,
  listOpen = false,
  onToggleList,
  listRef,
}: {
  channelId: string;
  /** 보고 있는 세션 — 설정 패널을 여닫아도 그 세션에 머문다 */
  conversationId: string;
  settingsRef?: RefObject<HTMLAnchorElement | null>;
  listOpen?: boolean;
  onToggleList?: () => void;
  listRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { canCreate } = useConversationPermissions(channelId);
  const channel = useChannel(channelId);
  const members = useMembers(channelId);
  const agents = useAgents();
  const matchRoute = useMatchRoute();
  const params = { channelId, conversationId };
  const settingsOpen = Boolean(matchRoute({ to: "/c/$channelId/s/$conversationId/settings", params }));
  const filesOpen = Boolean(matchRoute({ to: "/c/$channelId/s/$conversationId/files", params }));
  const narrow = useIsNarrow();
  const navigate = useNavigate();
  // 「더 보기」 단추 — 메뉴에서 연 확인 대화상자가 닫히면 초점이 여기로
  const moreRef = useRef<HTMLElement | null>(null);
  // 참여자 단추 — 그 목록에서 연 초대 대화상자가 닫히면 초점이 여기로
  const participantsRef = useRef<HTMLElement | null>(null);
  const inviteReturn = useRef<HTMLElement | null>(null);
  const canClose = useCanCloseConversation(channelId, conversationId);
  const closing = useCloseSession(conversationId, canClose && narrow, moreRef);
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

  const myTurn = useMyTurnCount(channelId);
  const canNew = canCreate && conversationId !== NEW_CONVERSATION;
  // 데스크톱 단추와 같은 순서·같은 이름, 되돌릴 수 없는 「세션 닫기」만 구분선 아래 맨 끝
  const overflow: OverflowItem[] = [
    ...(canInvite
      ? invited.map((agent): OverflowItem => ({
          key: `remove:${agent.id}`,
          label: `@${agent.handle} 세션에서 내보내기`,
          icon: <UserMinusIcon />,
          disabled: sessionInvites.removing,
          onSelect: () => sessionInvites.remove(agent.id),
        }))
      : []),
    ...(canInvite
      ? [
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
      : []),
    ...(canNew
      ? [
          {
            key: "new",
            label: "새 세션",
            icon: <SquarePenIcon />,
            onSelect: () =>
              void navigate({
                to: "/c/$channelId/s/$conversationId",
                params: { channelId, conversationId: NEW_CONVERSATION },
              }),
          },
        ]
      : []),
    {
      key: "board",
      label: myTurn > 0 ? `현황 (내 차례 ${myTurn})` : "현황",
      icon: <ListTodoIcon />,
      onSelect: () => void navigate({ to: "/c/$channelId/s/$conversationId/board", params }),
    },
    {
      key: "files",
      label: "파일",
      icon: <FolderIcon />,
      onSelect: () =>
        void navigate({
          to: filesOpen ? "/c/$channelId/s/$conversationId" : "/c/$channelId/s/$conversationId/files",
          params,
        }),
    },
    {
      key: "settings",
      label: "채널 설정",
      icon: <SettingsIcon />,
      onSelect: () =>
        void navigate({
          to: settingsOpen ? "/c/$channelId/s/$conversationId" : "/c/$channelId/s/$conversationId/settings",
          params,
        }),
    },
    ...(canClose
      ? [
          {
            key: "close",
            label: "세션 닫기",
            icon: <CircleSlashIcon />,
            destructive: true,
            separatorBefore: true,
            onSelect: closing.close,
          },
        ]
      : []),
  ];

  return (
    <header data-testid="channel-header" className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
      <OpenSidebarButton />
      {onToggleList && (
        <IconButton
          label="세션 목록"
          size="sm"
          icon={<ListIcon />}
          ref={listRef}
          className={cn(narrow && "size-11")}
          aria-expanded={listOpen}
          onClick={onToggleList}
        />
      )}
      <div className="min-w-0 flex-1">
        <h1 className="flex items-center gap-1 text-base font-semibold">
          <ChannelIcon channel={channel.data} className="size-4 shrink-0 opacity-60" />
          <span className="truncate">{channel.data?.name}</span>
          {isPrivateChannel(channel.data) && (
            <span className="shrink-0 rounded-ui-sm bg-ui-sunken px-1.5 py-0.5 text-xs font-normal text-ui-muted">
              비공개
            </span>
          )}
          {channel.data && isChannelArchived(channel.data) && (
            <span className="shrink-0 rounded-ui-sm bg-ui-sunken px-1.5 py-0.5 text-xs font-normal text-ui-muted">
              보관됨
            </span>
          )}
        </h1>
        <div className="flex min-w-0 items-center gap-1 text-xs">
          <ConversationTitle channelId={channelId} conversationId={conversationId} />
          {!narrow && channel.data?.topic && (
            <>
              {(!isSession || conversation) && (
                <span aria-hidden className="shrink-0 text-ui-muted">
                  ·
                </span>
              )}
              <span className="truncate text-ui-muted" title={channel.data.topic}>
                {channel.data.topic}
              </span>
            </>
          )}
        </div>
      </div>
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
      {narrow && (
        <>
          <HeaderOverflow items={overflow} triggerRefs={[settingsRef, moreRef]} />
          {canClose && <CloseConversationDialog {...closing.dialog} />}
        </>
      )}
      {!narrow && canNew && (
        <LinkIconButton
          label="새 세션"
          size="sm"
          icon={<SquarePenIcon />}
          to="/c/$channelId/s/$conversationId"
          params={{ channelId, conversationId: NEW_CONVERSATION }}
        />
      )}
      {!narrow && (
        <>
          <CloseConversationButton channelId={channelId} conversationId={conversationId} />
          <BoardTabLink channelId={channelId} conversationId={conversationId} />
          <FilesTabLink channelId={channelId} conversationId={conversationId} />
          <LinkIconButton
            label="채널 설정"
            size="sm"
            icon={<SettingsIcon />}
            ref={settingsRef}
            to={settingsOpen ? "/c/$channelId/s/$conversationId" : "/c/$channelId/s/$conversationId/settings"}
            params={params}
            aria-expanded={settingsOpen}
          />
        </>
      )}
    </header>
  );
}
