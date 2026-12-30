import {
  type Agent,
  type Approval,
  type ApprovalPlace,
  approvalRefusal,
  type Channel,
  type ChannelMember,
  type Person,
} from "@dodok/shared";
import type { MeResponse } from "@/api/queries";
import { isPrivateChannel } from "@/features/channels/private";

type Me = (Pick<MeResponse, "role"> & { user?: Pick<MeResponse["user"], "id"> }) | undefined;
/** 승인의 채널 — `kind` 가 없는 옛 사본과 넘기지 않은 것은 공개 채널로 본다 */
type Place = Partial<Pick<Channel, "kind" | "visibility">> & Pick<Channel, "dmOwnerId">;
/** 비공개 채널에서만 보는 것 — 그 에이전트의 지금 값과, 받아 둔 그 채널의 참여자 */
export type ApprovalSeats = {
  agent?: Pick<Agent, "enabled" | "archivedAt" | "dmAccess"> | undefined;
  members?: readonly ChannelMember[] | undefined;
};

const placeOf = (channel: Place | undefined): ApprovalPlace => {
  const kind = channel?.kind ?? "channel";
  if (kind === "dm" || kind === "direct") return kind;
  if (kind !== "channel") return "unknown";
  return isPrivateChannel({ kind, visibility: channel?.visibility ?? "public" }) ? "private" : "public";
};

/**
 * 이 승인을 내가 결정할 수 있는가 — 카드의 버튼, 작성기 위 알림 줄, 탭 안 알림(`realtime/handlers` 의 `approval.requested`)이 같은 것을
 * 본다. 규칙의 표는 서버와 함께 쓰는 shared `approvalRefusal` 이고, 막는 것은 서버다. 승인 이벤트는 워크스페이스 방으로 오므로 이것을
 * 건너뛰면 남의 확인 카드 알림이 관리자 모두에게 뜬다. 탭 안 알림은 어느 캐시에도 없는 채널(종류를 모른다)이면 이 함수를 부르지 않고
 * 알리지 않는다 — `channel` 이 없을 때 공개 채널로 보는 이 기본값으로 새지 않게
 */
export function canDecideApproval(
  approval: Pick<Approval, "kind" | "requestedBy">,
  me: Me,
  channel?: Place,
  { agent, members }: ApprovalSeats = {},
): boolean {
  const id = me?.user?.id;
  return (
    approvalRefusal({
      place: placeOf(channel),
      approval,
      who: { id, role: me?.role },
      dmOwnerId: channel?.dmOwnerId,
      agent: agent && { active: agent.enabled && agent.archivedAt === null, dmAccess: agent.dmAccess },
      channelAdmin: members?.some((m) => m.memberType === "user" && m.memberId === id && m.channelAdmin),
    }) === null
  );
}

/** 비공개 채널의 이 승인을 결정할 수 있는 참여자 — 참여자나 사람 목록을 아직 못 받았으면 undefined */
export function privateDeciders(
  approval: Pick<Approval, "kind" | "requestedBy">,
  channel: Place,
  seats: ApprovalSeats,
  people: readonly Person[] | undefined,
): Person[] | undefined {
  if (seats.members === undefined || people === undefined) return undefined;
  const here = new Set(seats.members.flatMap((m) => (m.memberType === "user" ? [m.memberId] : [])));
  return people.filter(
    (p) =>
      here.has(p.id) &&
      p.deactivatedAt === null &&
      canDecideApproval(approval, { role: p.role, user: p } as Me, channel, seats),
  );
}

/** 결정할 수 없는 사람에게 보일 말 — 누구를 기다리는지, 아무도 없으면 할 일 */
export function privateWaitingText(deciders: readonly Person[] | undefined): string {
  if (deciders === undefined) return "승인할 수 있는 참여자가 결정합니다";
  const names = deciders.map((p) => `@${p.handle}`);
  if (names.length === 0) return "이 채널에는 승인할 수 있는 사람이 없습니다. 관리자를 초대하세요.";
  return names.length > 3
    ? `${names.slice(0, 2).join(", ")} 외 ${names.length - 2}명이 결정합니다`
    : `${names.join(", ")} 님이 결정합니다`;
}
