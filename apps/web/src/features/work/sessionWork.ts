import type { Conversation } from "@dodok/shared";
import { useQueries } from "@tanstack/react-query";
import { createContext, useContext, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { selectChannelApprovals, useApprovalStore } from "@/features/approvals/approvalStore";
import { useCanDecide } from "@/features/approvals/useDecision";
import { conversationQuery } from "@/features/conversations/queries";
import { TERMINAL, useRunStore } from "@/features/runs/runStore";
import { useWork, type Work } from "./store";

const IDLE: Work = { agentIds: [], needsReply: false };

/** 세션마다 도는 일 — `of` 는 그 세션의 것, `within` 은 서브세션의 것까지 모은 것(접힌 줄) */
export type SessionWork = { of: (id: string) => Work; within: (id: string) => Work };
const NONE: SessionWork = { of: () => IDLE, within: () => IDLE };

const SessionWorkContext = createContext<SessionWork>(NONE);
export const SessionWorkProvider = SessionWorkContext.Provider;
export const useSessionWorkOf = (id: string, folded: boolean): Work => {
  const work = useContext(SessionWorkContext);
  return folded ? work.within(id) : work.of(id);
};

/**
 * 보고 있는 채널의 일을 세션마다 나눈다. 일이 있는지와 내가 답할 차례인지는 서버가 보낸 채널의 값(`useWork`)이 정하고, 여기서는 받아 둔
 * 승인과 실행으로 그것이 어느 세션의 것인지만 찾는다 — 채널 줄과 어긋나지 않고, 금방 끝나는 실행에 깜빡이지 않고, 끊기면 함께 사라진다.
 * `listed` 는 목록에 있는 본 세션. 거기 없는 것은 서브세션일 수 있어 받아서 본 세션을 찾는다(중첩은 2단까지)
 */
export function useSessionWork(channelId: string, listed: readonly Conversation[]): SessionWork {
  const { agentIds: workingAgents, needsReply } = useWork([channelId]);
  const canDecide = useCanDecide(channelId);
  const approvals = useApprovalStore(useShallow(selectChannelApprovals(channelId)));
  const running = useRunStore(
    useShallow((s) => [
      ...new Set(
        Object.values(s.runs)
          .filter(({ state }) => state.channelId === channelId && !TERMINAL.has(state.status))
          .map(({ state }) => `${state.conversationId} ${state.agentId}`),
      ),
    ]),
  );
  const own = useMemo(() => {
    const found = new Map<string, { agentIds: string[]; needsReply: boolean }>();
    const at = (id: string) => {
      const work = found.get(id) ?? { agentIds: [], needsReply: false };
      found.set(id, work);
      return work;
    };
    for (const { approval } of approvals)
      if (needsReply && approval.status === "pending" && canDecide(approval))
        at(approval.conversationId).needsReply = true;
    for (const line of running) {
      const [conversationId, agentId] = line.split(" ") as [string, string];
      if (workingAgents.includes(agentId)) at(conversationId).agentIds.push(agentId);
    }
    return found;
  }, [approvals, running, workingAgents, needsReply, canDecide]);

  const top = new Set(listed.map((c) => c.id));
  const nested = [...own.keys()].filter((id) => !top.has(id));
  const parents = useParents(nested);
  const grandparents = useParents([...parents.values()].filter((id) => !top.has(id)));

  return useMemo(() => {
    const within = new Map<string, Work>();
    for (const [id, work] of own) {
      const parent = parents.get(id);
      const chain = [id, parent, parent && grandparents.get(parent)];
      for (const at of chain) {
        if (at === undefined) continue;
        const before = within.get(at) ?? IDLE;
        within.set(at, {
          agentIds: [...new Set([...before.agentIds, ...work.agentIds])],
          needsReply: before.needsReply || work.needsReply,
        });
      }
    }
    return { of: (id) => own.get(id) ?? IDLE, within: (id) => within.get(id) ?? IDLE };
  }, [own, parents, grandparents]);
}

/** 세션 id → 본 세션 id. 본 세션은 바뀌지 않으니 한 번만 받는다 */
function useParents(ids: readonly string[]): ReadonlyMap<string, string> {
  const pairs = useQueries({
    queries: [...new Set(ids)].map((id) => ({ ...conversationQuery(id), refetchOnMount: false })),
    combine: (results) =>
      results
        .flatMap(({ data }) =>
          data?.subsession ? [`${data.id} ${data.subsession.parentConversationId}`] : [],
        )
        .join(),
  });
  return useMemo(
    () => new Map(pairs === "" ? [] : pairs.split(",").map((pair) => pair.split(" ") as [string, string])),
    [pairs],
  );
}
