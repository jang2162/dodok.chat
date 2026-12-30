import { type Message, type SentField, SurfaceInteractionValues } from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import type { Timeline } from "@/features/messages/timeline";

// 폼으로 보낸 값의 사본(A2UI 스펙 5부 「보낸 값이 가는 길」). 보낸 사람이 삭제하면 `message.updated` 로 비워진 글이 오지만, 그때 붙어 있지
// 않던 사본은 모른다. 그런 사본에서는 값을 가려 두고, 다시 받은 뒤에 보인다 — 삭제한 값이 잠깐이라도 비치지 않게

/** 누른 기록 하나에서 보낸 값의 상태. 폼이 아니면 undefined */
export type SentForm =
  | { state: "shown"; fields: SentField[] }
  | { state: "erased" }
  /** 이 사본이 낡아 가려 두었다 */
  | { state: "withheld" };

export function sentFormOf(values: Record<string, unknown>): SentForm | undefined {
  if (values.withheld === true) return { state: "withheld" };
  const parsed = SurfaceInteractionValues.safeParse(values);
  if (!parsed.success) return undefined;
  if (parsed.data.erased) return { state: "erased" };
  return parsed.data.fields && { state: "shown", fields: parsed.data.fields as SentField[] };
}

/** 보낸 값을 뺀 글. 뺄 것이 없으면 받은 글 그대로 */
export function withholdSent(m: Message): Message {
  if (!m.interactions.some((ix) => sentFormOf(ix.values)?.state === "shown")) return m;
  return {
    ...m,
    interactions: m.interactions.map((ix) =>
      sentFormOf(ix.values)?.state === "shown"
        ? { ...ix, values: { name: ix.values.name, context: {}, withheld: true } }
        : ix,
    ),
  };
}

export function withholdIn(t: Timeline): Timeline {
  const items = t.items.map(withholdSent);
  return items.some((m, i) => m !== t.items[i]) ? { ...t, items } : t;
}

/** 이 탭이 그 채널의 변경을 받지 못하게 될 때(떠남), 받지 못했을 때(다시 붙음 — 채널을 주지 않으면 모두) */
export function withholdCached(qc: QueryClient, channelId?: string): void {
  for (const head of ["timeline", "thread"])
    qc.setQueriesData<Timeline>(
      { queryKey: channelId === undefined ? [head] : [head, channelId] },
      (t) => t && withholdIn(t),
    );
}
