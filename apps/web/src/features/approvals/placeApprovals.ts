import type { Approval, Message } from "@dodok/shared";
import type { Bundle } from "@/features/messages/bundles";

/** 승인마다 하나뿐인 자리(대화 화면 다듬기 스펙 4.1) — 목록·묶음·버블은 이 결과만 읽는다 */
export type ApprovalPlaces = {
  /** 묶음 줄의 런 id → 승인. 따라온 런의 승인은 그 줄의 런 id 아래 */
  byLane: ReadonlyMap<string, readonly Approval[]>;
  /** 보이는 버블의 런 id → 승인 */
  byBubble: ReadonlyMap<string, readonly Approval[]>;
  /** 메시지 id → 확정된 승인 */
  byMessage: ReadonlyMap<string, readonly Approval[]>;
  /** 목록 행으로 남는 승인 */
  list: readonly Approval[];
};

/** 이른 것부터. 같은 시각이면 id 순(uuid v7 = 생성 순) */
const byAge = (a: Approval, b: Approval): number =>
  a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1;

/**
 * 승인 카드의 자리를 정한다 — 묶음 줄 → 보이는 버블 → (확정된 것만) 그 런의 첫 글 → 목록 순서로 맞는 첫 자리 하나.
 * 대기 중인 승인은 글 아래에 두지 않는다 — 런이 도는 중이면 버블이 있고, 없으면 놓치지 않게 목록 맨 아래가 낫다
 */
export function placeApprovals({
  approvals,
  messages,
  bubbleRunIds,
  bundles,
}: {
  approvals: readonly Approval[];
  messages: readonly Message[];
  bubbleRunIds: readonly string[];
  bundles?: ReadonlyMap<string, Bundle>;
}): ApprovalPlaces {
  const byLane = new Map<string, Approval[]>();
  const byBubble = new Map<string, Approval[]>();
  const byMessage = new Map<string, Approval[]>();
  const list: Approval[] = [];
  const laneOf = new Map<string, string>();
  for (const bundle of bundles?.values() ?? [])
    for (const lane of bundle.lanes)
      for (const runId of [lane.runId, ...lane.followRunIds]) laneOf.set(runId, lane.runId);
  const bubbles = new Set(bubbleRunIds);
  const firstMessage = new Map<string, Message>();
  for (const m of messages) {
    if (m.authorType !== "agent" || m.runId === undefined) continue;
    const first = firstMessage.get(m.runId);
    if (!first || m.seq < first.seq) firstMessage.set(m.runId, m);
  }
  const put = (places: Map<string, Approval[]>, key: string, a: Approval) => {
    const here = places.get(key);
    if (here) here.push(a);
    else places.set(key, [a]);
  };
  for (const a of [...approvals].sort(byAge)) {
    const lane = a.runId === undefined ? undefined : laneOf.get(a.runId);
    const message =
      a.runId === undefined || a.status === "pending" ? undefined : firstMessage.get(a.runId)?.id;
    if (lane !== undefined) {
      put(byLane, lane, a);
      list.push(a); // 묶음 줄이 아직 카드를 그리지 않는다
    } else if (a.runId !== undefined && bubbles.has(a.runId)) put(byBubble, a.runId, a);
    else if (message !== undefined) put(byMessage, message, a);
    else list.push(a);
  }
  return { byLane, byBubble, byMessage, list };
}
