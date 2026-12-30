import type { Agent } from "@dodok/shared";
import { useMemo } from "react";
import { useAgents, useCachedChannel, useMe, useMembers, usePeople } from "@/api/queries";
import { isPrivateChannel } from "@/features/channels/private";
import { useDmView } from "@/features/dms/context";
import { type MentionCandidate, mentionCandidates } from "./mentions";

/**
 * 이 자리 작성기의 @ 후보 — 작성기와 글 고치기 편집기가 같은 것을 쓴다. 에이전트 DM 은 초대가 있는 세션에서만 후보가 있고 그 세션의
 * 에이전트(DM 에이전트 + 초대)만 토큰이 된다(세션 에이전트 초대 스펙 I16, 사람은 글자). 사람 DM·그룹 DM(`direct`)은 참여자(채널 멤버
 * 행)와 초대만 — 서버는 참여자가 아닌 토큰을 중화한다(사람 간 DM 계획 판정 PH6). `invited` 는 그 세션에 초대한 에이전트(I14)
 */
export function useMentionCandidates(channelId: string, invited: readonly Agent[]): MentionCandidate[] {
  const members = useMembers(channelId);
  const agents = useAgents();
  const me = useMe();
  const people = usePeople();
  const dmView = useDmView();
  const isPrivate = isPrivateChannel(useCachedChannel(channelId));
  const dmKind = dmView?.kind;
  const dmAgentId = dmView?.channel.dmAgentId;
  return useMemo(() => {
    if (dmKind === "dm") {
      if (invited.length === 0) return [];
      const agentIds = new Set([dmAgentId, ...invited.map((a) => a.id)]);
      return mentionCandidates(members.data, agents.data, me.data, people.data, invited).filter(
        (c) => c.kind === "agent" && agentIds.has(c.id.slice(2)),
      );
    }
    const all = mentionCandidates(members.data, agents.data, me.data, people.data, invited);
    // 비공개 채널도 참여자만 — 멘션으로 들어오지 않아 서버가 남의 토큰을 중화한다
    if (dmKind === undefined && !isPrivate) return all;
    const participants = new Set([
      ...(members.data ?? []).map((m) => `${m.memberType === "agent" ? "a" : "u"}:${m.memberId}`),
      ...invited.map((a) => `a:${a.id}`),
    ]);
    return all.filter((c) => participants.has(c.id));
  }, [dmKind, isPrivate, dmAgentId, members.data, agents.data, me.data, people.data, invited]);
}
