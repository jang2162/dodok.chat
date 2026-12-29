import { Alert, IconButton } from "@develma/ui";
import {
  type Agent,
  type ChannelMember,
  MAX_INVITED_AGENTS,
  type Person,
  type TeamRole,
} from "@dodok/shared";
import { UserPlusIcon } from "lucide-react";
import { type RefObject, useState } from "react";
import { ApiRequestError } from "@/api/http";
import { formError } from "@/api/formErrors";
import { useAgents, useMembers, usePeople, useRole } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { canOpenDm } from "@/features/dms/queries";
import { useInviteAgent, useNewSessionInvites, useSessionInvites } from "./invitedAgents";
import { AppDialog } from "@/ui/app-dialog";

/** 고를 줄의 연결 이름 — OpenClaw 는 Gateway, 러너는 러너 토큰 이름. 모르면 없다 */
function connectionName(agent: Agent): string | undefined {
  if (agent.provider === "openclaw") return agent.gateway?.name;
  return agent.runner?.label;
}

/**
 * 초대가 꽉 찼는가(8) — 머리 단추와 좁은 화면 메뉴 줄을 잠근다. 새 세션 창이면 고른 수로 센다
 */
export function useInviteFull(channelId: string, conversationId: string): boolean {
  return useSessionInvites(channelId, conversationId).invitedIds.length >= MAX_INVITED_AGENTS;
}

/**
 * 이 세션에 초대할 수 있는 에이전트(이름순) — 그 채널에도 이 세션에도 없고 보관하지 않은 것. `people` 을 주면 DM·그룹 DM 이다: 사람 참여자
 * 모두(나 포함)가 DM 을 열 수 있는 에이전트만(I15, 서버 everyoneMayDm)
 */
export function sessionInviteCandidates({
  agents,
  members,
  people,
  myRole,
  invitedIds,
}: {
  agents: readonly Agent[];
  members: readonly ChannelMember[];
  people?: readonly Person[];
  myRole: TeamRole | undefined;
  invitedIds: readonly string[];
}): Agent[] {
  const taken = new Set([
    ...members.filter((m) => m.memberType === "agent").map((m) => m.memberId),
    ...invitedIds,
  ]);
  const roleById = new Map(people?.map((p) => [p.id, p.role]));
  const roles = [
    myRole,
    ...members.filter((m) => m.memberType === "user").map((m) => roleById.get(m.memberId)),
  ];
  return agents
    .filter(
      (a) =>
        !isArchived(a) && !taken.has(a.id) && (people === undefined || roles.every((r) => canOpenDm(a, r))),
    )
    .sort((a, b) => a.name.localeCompare(b.name, "ko"));
}

/**
 * 세션 머리의 「에이전트 초대」(세션 에이전트 초대 스펙 5.4) — 그 채널(DM·그룹 DM 이면 그 DM)에 없고 보관되지 않았고 이 세션에 아직 초대하지
 * 않은 에이전트를 이름순으로 보이고, 고르면 바로 초대한다. DM·그룹 DM 이면(`dmOnly`) 사람 참여자 모두(나 포함 — 그룹 DM 을 열 때와 같다)가
 * DM 을 열 수 있는 에이전트만(I15 — `canOpenDm`, 서버도 403). 새 세션 창이면 고른 것을 그 창에 담아 두고(`useNewSessionInvites`) 첫 글과 함께 보낸다(I20). 초대가 이미 8이면 단추를
 * 잠근다(서버도 400)
 */
export function InviteAgentDialog({
  channelId,
  conversationId,
  open: controlledOpen,
  onOpenChange,
  trigger = true,
  returnFocus,
  dmOnly = false,
}: {
  channelId: string;
  conversationId: string;
  /** DM·그룹 DM — 사람 참여자 모두가 DM 을 열 수 있는 에이전트만 고른다 */
  dmOnly?: boolean;
  /** 좁은 화면 「더 보기」에서 열 때 — 열림을 머리가 쥔다 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 거짓이면 머리 단추 없이 대화상자만(좁은 화면) */
  trigger?: boolean;
  /** 트리거 없이 열었을 때 닫으면 초점이 돌아갈 자리(좁은 화면 「더 보기」) */
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlledOpen ?? ownOpen;
  const setOpen = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };
  const [error, setError] = useState<string>();
  const members = useMembers(channelId);
  const agents = useAgents();
  const role = useRole();
  const session = useSessionInvites(channelId, conversationId);
  const invite = useInviteAgent(conversationId);
  const addPending = useNewSessionInvites((st) => st.add);
  const people = usePeople();
  const candidates = sessionInviteCandidates({
    agents: agents.data ?? [],
    members: members.data ?? [],
    ...(dmOnly ? { people: people.data ?? [] } : {}),
    myRole: role,
    invitedIds: session.invitedIds,
  });
  const full = session.invitedIds.length >= MAX_INVITED_AGENTS;

  function pick(agent: Agent) {
    setError(undefined);
    // 새 세션 창 — 세션이 아직 없다. 고른 것을 담아 두고 첫 글과 함께 보낸다
    if (session.isNew) {
      addPending(channelId, agent.id);
      setOpen(false);
      return;
    }
    invite.mutate(agent.id, {
      onSuccess: () => setOpen(false),
      onError: (e) =>
        setError(formError(e) ?? (e instanceof ApiRequestError ? e.message : "초대하지 못했습니다")),
    });
  }

  return (
    <>
      {trigger && (
        <IconButton
          label="에이전트 초대"
          size="sm"
          icon={<UserPlusIcon />}
          disabled={full}
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
        />
      )}
      <AppDialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setError(undefined);
        }}
        title="에이전트 초대"
        returnFocus={returnFocus}
      >
        {agents.data === undefined || members.data === undefined || (dmOnly && people.data === undefined) ? (
          <p role="status" className="text-sm text-ui-muted">
            불러오는 중…
          </p>
        ) : candidates.length === 0 ? (
          <p className="text-sm text-ui-muted">초대할 에이전트가 없습니다</p>
        ) : (
          <ul aria-label="초대할 에이전트" className="flex max-h-80 flex-col gap-1 overflow-y-auto">
            {candidates.map((agent) => {
              const connection = connectionName(agent);
              return (
                <li key={agent.id}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-ui px-2 py-2 text-left text-sm outline-none hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus disabled:opacity-50"
                    disabled={invite.isPending}
                    onClick={() => pick(agent)}
                  >
                    <span className="font-medium">{agent.name}</span>
                    <span className="text-ui-muted">@{agent.handle}</span>
                    {connection && <span className="ml-auto text-xs text-ui-muted">{connection}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {error !== undefined && (
          <Alert color="danger" live="assertive" className="mt-3">
            {error}
          </Alert>
        )}
      </AppDialog>
    </>
  );
}
