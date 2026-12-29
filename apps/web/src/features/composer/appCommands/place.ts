import {
  type Agent,
  type ChannelMember,
  type Channel,
  type Conversation,
  type DirectSummary,
  type Person,
  roleAtLeast,
  TeamRole,
} from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import { type MeResponse, qk } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { cachedBoard } from "@/features/board/queries";
import { isPrivateChannel } from "@/features/channels/private";
import {
  canCreateConversation,
  canManageConversation,
  isSessionManagerOf,
} from "@/features/conversations/permissions";
import { sessionInviteCandidates } from "@/features/conversations/InviteAgentDialog";
import { isOneStream } from "@/features/directs/queries";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { inviteCandidates } from "@/features/settings/InviteMembersDialog";
import { APP_COMMANDS, type AppCommandName, type AppCommandRow, startsLike } from "./catalog";
import type { InviteScope } from "./node";

/** 작성기의 자리 */
export type Place = {
  channelId: string;
  conversationId: string;
  threadRootId: string | undefined;
  /** DM 이면 그 종류 — 일반 채널이면 undefined */
  dmKind: "dm" | "direct" | undefined;
  /** 이 세션에 초대한 에이전트. 새 세션 창이면 고른 것 */
  invitedIds: readonly string[];
};

/** 나와 내 역할 — 모르는 역할은 없는 것으로(`useRole` 과 같다) */
function meOf(qc: QueryClient) {
  const me = qc.getQueryData<MeResponse>(qk.me);
  return { id: me?.user.id, role: TeamRole.safeParse(me?.role).data };
}

/**
 * 받아 둔 것만 읽는다 — 채널 머리와 목록이 이미 받았고, 목록은 칠 때마다 다시 계산되므로 구독하지 않는다. 아직 없는 값은 막지 않는
 * 쪽으로 읽는다: 판정은 서버가 한다
 */
const read = (qc: QueryClient, { channelId, conversationId }: Place) => ({
  me: meOf(qc),
  channel: qc.getQueryData<Channel>(qk.channel(channelId)),
  members: qc.getQueryData<ChannelMember[]>(qk.members(channelId)),
  agents: (qc.getQueryData<Agent[]>(qk.agents) ?? []).filter((a) => !isArchived(a)),
  people: qc.getQueryData<Person[]>(qk.people) ?? [],
  conversation: qc.getQueryData<Conversation>(qk.conversation(conversationId)),
  direct: qc.getQueryData<DirectSummary[]>(qk.directs)?.find((d) => d.channel.id === channelId),
});

/** 이 자리에서 부를 수 있는 에이전트 — 채널에 있는 것, 그 세션에 초대한 것 순. 꺼진 것은 뺀다 */
export function agentsHere(qc: QueryClient, place: Place): Agent[] {
  const { members, agents } = read(qc, place);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const ids = new Set([
    ...(members ?? []).filter((m) => m.memberType === "agent").map((m) => m.memberId),
    ...place.invitedIds,
  ]);
  return [...ids].flatMap((id) => byId.get(id) ?? []).filter((a) => a.enabled);
}

/** 설정을 바꿀 수 있는(러너) 에이전트 */
export function runnersHere(qc: QueryClient, place: Place): Agent[] {
  // 새 세션 창에서 고르기만 한 에이전트는 아직 설정 칸이 없다(AgentSettingsBar)
  const isNew = place.conversationId === NEW_CONVERSATION;
  return agentsHere(qc, isNew ? { ...place, invitedIds: [] } : place).filter((a) => a.provider === "runner");
}

/**
 * 이 자리의 dodok 명령(dodok 명령 설계 5.1·5.2). 그 자리에 없는 기능은 빼고, 있는데 이 사람이 쓸 수 없으면 까닭(`off`)을 붙인다
 */
export function appCommandsAt(qc: QueryClient, place: Place): AppCommandRow[] {
  const { me, channel, members, conversation, direct } = read(qc, place);
  // 에이전트 없는 사람 DM 은 세션도 실행도 없다. 요약을 못 받았어도 같게 본다
  if (place.dmKind === "direct" && (!direct || isOneStream(direct))) return [];
  const isChannel = place.dmKind === undefined;
  const isNew = place.conversationId === NEW_CONVERSATION;
  // 스레드에서는 세션 전체를 바꾸는 명령을 내지 않는다
  const session = place.threadRootId === undefined && !isNew;
  const manager = isSessionManagerOf(members, me.id);
  const manages =
    conversation === undefined ||
    place.dmKind === "direct" ||
    canManageConversation(me.role, conversation, me.id, manager);
  const canCreate = !isChannel || !channel || canCreateConversation(me.role, channel.sessionPolicy, manager);
  const notMine = manages ? undefined : "세션을 만든 사람과 관리자만 사용 가능";
  const shown: Record<AppCommandName, false | { off?: string | undefined }> = {
    invite: {},
    todo: isChannel && { off: cachedBoard(qc, place.channelId) === null ? "현황판 없음" : undefined },
    new: session && { off: canCreate ? undefined : "세션 관리자만 사용 가능" },
    rename: session && { off: notMine },
    close: session && { off: notMine },
    topic: isChannel && place.threadRootId === undefined && {},
    model: runnersHere(qc, place).length > 0 && {},
    stop: {},
  };
  return APP_COMMANDS.flatMap((command): AppCommandRow[] => {
    const at = shown[command.name];
    if (at === false) return [];
    const description =
      command.name === "invite" && !isChannel
        ? "에이전트 초대"
        : command.name === "stop" && place.threadRootId !== undefined
          ? "이 스레드의 실행 모두 중지"
          : command.description;
    return [{ ...command, description, ...(at.off === undefined ? {} : { off: at.off }) }];
  });
}

/** 초대할 대상 한 줄 — `key` 는 멘션 노드의 id 꼴(`u:…`·`a:…`) */
export type InviteTarget = {
  key: string;
  kind: "user" | "agent";
  id: string;
  name: string;
  handle: string;
  avatarUrl: string | undefined;
  /** 에이전트의 연결 이름 */
  connection: string | undefined;
};

/**
 * `/invite` 의 대상. 사람은 늘 채널에 들어가므로 일반 채널에만 있다. 에이전트는 고른 곳에 아직 없는 것 — 이 세션에 초대해 둔 에이전트도
 * 채널에는 초대할 수 있다. DM 에서는 화면의 「에이전트 초대」 창과 같은 조건이다
 */
export function inviteTargets(qc: QueryClient, place: Place, scope: InviteScope): InviteTarget[] {
  const { me, members, agents, people } = read(qc, place);
  if (!members) return [];
  const agentRow = (a: Agent): InviteTarget => ({
    key: `a:${a.id}`,
    kind: "agent",
    id: a.id,
    name: a.name,
    handle: a.handle,
    avatarUrl: a.avatarUrl,
    connection: a.provider === "openclaw" ? a.gateway?.name : a.runner?.label,
  });
  if (place.dmKind !== undefined) {
    return sessionInviteCandidates({
      agents,
      members,
      people,
      myRole: me.role,
      invitedIds: place.invitedIds,
    }).map(agentRow);
  }
  const invited = new Set(scope === "session" ? place.invitedIds : []);
  return inviteCandidates(members, people, agents).flatMap((c): InviteTarget[] => {
    if (c.kind === "agent") return invited.has(c.id) ? [] : [agentRow(c.agent)];
    const { id, name, handle, person } = c;
    return [
      { key: `u:${id}`, kind: "user", id, name, handle, avatarUrl: person.avatarUrl, connection: undefined },
    ];
  });
}

/** 핸들·이름의 앞부분, 또는 그 안의 글자 */
export const matchTargets = (targets: readonly InviteTarget[], query: string): InviteTarget[] => {
  const q = query.normalize("NFC").toLowerCase();
  return targets.filter((t) =>
    [t.handle, t.name].some((s) => startsLike(s, q) || s.normalize("NFC").toLowerCase().includes(q)),
  );
};

/** 손으로 끝까지 친 핸들인가 — 칩이 아니어도 실행된다(`useRunAppCommand` 의 invite 와 같은 비교) */
export const isTypedTarget = (targets: readonly InviteTarget[], query: string): boolean => {
  const q = query.normalize("NFC").toLowerCase();
  return targets.some((t) => t.handle.normalize("NFC").toLowerCase() === q);
};

/** 비공개 채널인가 — 초대 목록이 앞의 대화가 보인다고 알린다 */
export const isPrivateAt = (qc: QueryClient, place: Place): boolean =>
  isPrivateChannel(read(qc, place).channel);

/** 채널에 초대할 수 없는 까닭 — 서버의 판정(멤버면 누구나, `authorizeChannelMemberAdd`)과 같다 */
export const channelInviteOff = (qc: QueryClient): string | undefined =>
  roleAtLeast(meOf(qc).role, "member") ? undefined : "권한 없음";
