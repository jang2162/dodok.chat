import type { Approval } from "@dodok/shared";
import { useCallback } from "react";
import {
  useCachedAgents,
  useCachedChannel,
  useCachedMe,
  useCachedMembers,
  useCachedPeople,
} from "@/api/queries";
import { isPrivateChannel } from "@/features/channels/private";
import { useDmView } from "@/features/dms/context";
import { canDecideApproval, privateDeciders, privateWaitingText } from "./decider";

type Asked = Pick<Approval, "kind" | "requestedBy" | "agentId">;

/** 이 채널의 승인을 내가 결정할 수 있는가 — 받아 둔 값만 읽는다. 역할, DM 허용, 참여자가 바뀌면 실시간 이벤트가 그 값을 고친다 */
export function useCanDecide(channelId: string): (approval: Asked) => boolean {
  const me = useCachedMe();
  const dm = useDmView()?.channel;
  const cached = useCachedChannel(channelId);
  const agents = useCachedAgents();
  const members = useCachedMembers(channelId);
  const channel = dm ?? cached;
  return useCallback(
    (approval) =>
      canDecideApproval(approval, me, channel, {
        agent: agents?.find((a) => a.id === approval.agentId),
        members,
      }),
    [me, channel, agents, members],
  );
}

/** 비공개 채널의 도구 승인에서 결정할 수 없는 사람에게 보일 말 — 그 밖의 자리면 undefined */
export function usePrivateWaiting(channelId: string, approval: Asked | undefined): string | undefined {
  const channel = useCachedChannel(channelId);
  const agents = useCachedAgents();
  const members = useCachedMembers(channelId);
  const people = useCachedPeople();
  if (!approval || !channel || !isPrivateChannel(channel) || approval.kind === "dodok_control")
    return undefined;
  const agent = agents?.find((a) => a.id === approval.agentId);
  return privateWaitingText(
    agents === undefined ? undefined : privateDeciders(approval, channel, { agent, members }, people),
  );
}
