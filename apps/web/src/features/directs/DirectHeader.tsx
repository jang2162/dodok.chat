import type { Channel, DirectSummary } from "@dodok/shared";
import { UsersIcon } from "lucide-react";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { ConversationHeader, type HeaderFrame } from "@/app/layout/ConversationHeader";
import type { OverflowItem } from "@/app/layout/HeaderOverflow";
import type { HeaderPanel } from "@/app/layout/PanelTabs";
import { InviteAgentDialog } from "@/features/conversations/InviteAgentDialog";
import { useConversationPermissions } from "@/features/conversations/permissions";
import {
  SessionInvitePills,
  useCanInviteHere,
  useSessionInviteOverflow,
} from "@/features/conversations/SessionInvites";
import { isDeactivated } from "@/features/members/deactivated";
import { useOpenProfile } from "@/features/profile/openProfile";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { useOpenFor } from "@/hooks/useOpenFor";
import { AppDialog } from "@/ui/app-dialog";
import { DmAgentAvatar, GroupAvatars, PersonPresenceAvatar } from "./DirectRow";
import { directNames, directPeer, isLoneGroup, isOneStream, personName } from "./queries";

const WITH_SESSIONS: readonly HeaderPanel[] = ["files", "activity"];
const ONE_STREAM: readonly HeaderPanel[] = ["files"];

/**
 * 사람 DM·그룹 DM 머리(사람 간 DM 스펙 「화면」). 1:1 은 상대 아바타·접속 점·이름·상태 메시지 — 누르면 상대 프로필. 그룹은 인원수와 이름
 * 나열 — 누르면 참여자 목록(각 줄에서 프로필, 좁은 화면은 「더 보기」 의 「참여자」 도 같은 목록). 나머지는 `ConversationHeader` 이고, 한 줄기(에이전트
 * 없음)는 세션 것과 활동이 없다(계획 판정 PH4). 채널 설정·주제·지시·멤버 칸은 없다(채널 관리는 서버 VALIDATION).
 * `direct` 는 목록의 요약(아직 못 받았으면 undefined — 이름 없이 그린다)
 */
export function DirectHeader({
  channel,
  direct,
  conversationId,
  frame,
}: {
  channel: Channel;
  direct: DirectSummary | undefined;
  conversationId: string;
  frame: HeaderFrame;
}) {
  const sessions = direct !== undefined && !isOneStream(direct);
  const { canCreate } = useConversationPermissions(channel.id);
  const peer = direct && directPeer(direct);
  const narrow = useIsNarrow();
  const [participantsOpen, setParticipantsOpen] = useOpenFor(channel.id);
  const moreRef = useRef<HTMLElement | null>(null);
  const participantsReturn = useRef<HTMLElement | null>(null);
  // 이 세션에만 초대(세션 에이전트 초대 I14) — 세션이 있는 그룹 DM 에서 사람 참여자 누구나, 내가 DM 을 열 수 있는 에이전트를
  const canInvite = useCanInviteHere(conversationId, sessions);
  const [inviteOpen, setInviteOpen] = useOpenFor(conversationId, canInvite);
  const inviteOverflow = useSessionInviteOverflow(channel.id, conversationId, canInvite, () =>
    setInviteOpen(true),
  );
  const menu: OverflowItem[] = narrow
    ? [
        ...(direct && !peer
          ? [
              {
                key: "participants",
                label: "참여자",
                icon: <UsersIcon />,
                onSelect: () => {
                  participantsReturn.current = moreRef.current;
                  setParticipantsOpen(true);
                },
              },
            ]
          : []),
        ...inviteOverflow,
      ]
    : [];
  const title =
    direct &&
    (peer ? (
      <PeerTitle peer={peer} />
    ) : (
      <GroupTitle
        direct={direct}
        open={participantsOpen}
        onOpenChange={(next) => {
          // 제목 단추로 열면 그 단추로 돌아간다 — 「더 보기」에서 연 때만 돌아갈 자리를 정한다
          if (next) participantsReturn.current = null;
          setParticipantsOpen(next);
        }}
        returnFocus={participantsReturn}
      />
    ));

  return (
    <ConversationHeader
      testId="direct-header"
      channelId={channel.id}
      conversationId={conversationId}
      frame={frame}
      title={title}
      sessions={sessions}
      canCreate={canCreate === true}
      panels={sessions ? WITH_SESSIONS : ONE_STREAM}
      menu={menu}
      moreRef={moreRef}
      tools={
        <>
          {!narrow && sessions && (
            <SessionInvitePills
              channelId={channel.id}
              conversationId={conversationId}
              canInvite={canInvite}
              onInvite={() => setInviteOpen(true)}
            />
          )}
          {canInvite && (
            <InviteAgentDialog
              key={conversationId}
              channelId={channel.id}
              conversationId={conversationId}
              open={inviteOpen}
              onOpenChange={setInviteOpen}
              trigger={false}
              dmOnly
              {...(narrow ? { returnFocus: moreRef } : {})}
            />
          )}
        </>
      }
    />
  );
}

/** 1:1 머리 — 누르면 상대 프로필(세션 화면이 아니면 누를 수 없다 — `useOpenProfile`) */
function PeerTitle({ peer }: { peer: DirectSummary["users"][number] }) {
  const openProfile = useOpenProfile();
  const name = personName(peer);
  const body = (
    <>
      <PersonPresenceAvatar person={peer} size="default" />
      <span className="min-w-0 text-left">
        <span className="block truncate text-base font-semibold">
          {name}
          {isDeactivated(peer) && <span className="ml-1 text-xs font-normal text-ui-muted">(비활성)</span>}
        </span>
        {peer.statusMessage && (
          <span className="block truncate text-xs text-ui-muted">
            {peer.statusMessage.emoji && <span className="mr-1">{peer.statusMessage.emoji}</span>}
            {peer.statusMessage.text}
          </span>
        )}
      </span>
    </>
  );
  return (
    <h1 className="flex min-w-0 items-center">
      {openProfile ? (
        <button
          type="button"
          aria-label={`${name} 프로필`}
          onClick={() => openProfile({ kind: "user", id: peer.id })}
          className="flex min-w-0 items-center gap-2 rounded-ui outline-none focus-visible:ring-2 focus-visible:ring-ui-focus"
        >
          {body}
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-2">{body}</span>
      )}
    </h1>
  );
}

/** 그룹 머리 — 누르면 참여자 목록(나를 뺀 사람·에이전트, 각 줄에서 프로필) */
function GroupTitle({
  direct,
  open,
  onOpenChange: setOpen,
  returnFocus,
}: {
  direct: DirectSummary;
  /** 열림은 머리가 쥔다 — 좁은 화면 「더 보기」의 「참여자」도 같은 목록을 연다 */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 「더 보기」에서 열었을 때 닫으면 초점이 돌아갈 자리 — 비었으면 제목 단추로 */
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const openProfile = useOpenProfile();
  // Safari 는 누른 단추에 초점을 주지 않아 ui 가 돌아갈 자리를 모른다
  const titleButton = useRef<HTMLButtonElement>(null);
  const [backTo] = useState(() => ({
    get current() {
      return returnFocus?.current ?? titleButton.current;
    },
  }));
  const names = directNames(direct);
  const row = (
    key: string,
    avatar: ReactNode,
    label: string,
    target: { kind: "user" | "agent"; id: string },
  ) => (
    <li key={key}>
      <button
        type="button"
        disabled={!openProfile}
        onClick={() => {
          setOpen(false);
          openProfile?.(target);
        }}
        className="flex w-full items-center gap-2 rounded-ui px-2 py-1.5 text-left text-sm outline-none hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus"
      >
        {avatar}
        <span className="truncate">{label}</span>
      </button>
    </li>
  );
  return (
    <>
      <h1 className="flex min-w-0 items-center">
        <button
          ref={titleButton}
          type="button"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
          aria-label={`참여자: ${names}`}
          className="flex min-w-0 items-center gap-2 rounded-ui outline-none focus-visible:ring-2 focus-visible:ring-ui-focus"
        >
          <GroupAvatars direct={direct} />
          <span className="truncate text-base font-semibold">
            {names}
            {isLoneGroup(direct) && <span className="ml-1 text-xs font-normal text-ui-muted">(그룹)</span>}
          </span>
        </button>
      </h1>
      <AppDialog open={open} onOpenChange={setOpen} title="참여자" returnFocus={backTo}>
        <ul className="flex max-h-80 flex-col gap-1 overflow-y-auto">
          {direct.users.map((p) =>
            row(
              `u:${p.id}`,
              <PersonPresenceAvatar person={p} />,
              isDeactivated(p) ? `${personName(p)} (비활성)` : personName(p),
              { kind: "user", id: p.id },
            ),
          )}
          {direct.agents.map((a) =>
            row(`a:${a.id}`, <DmAgentAvatar agent={a} />, `${a.name} @${a.handle}`, {
              kind: "agent",
              id: a.id,
            }),
          )}
        </ul>
      </AppDialog>
    </>
  );
}
