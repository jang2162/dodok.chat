import { type Conversation, SessionLayout, SessionLayoutView } from "@dodok/shared";
import { type QueryClient, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { api } from "@/api/http";
import { qk } from "@/api/queries";
import { createLayoutSync, type LayoutSync } from "@/features/grouping/layoutSync";

// 세션 고정과 그룹의 배치(세션 그룹 스펙 G2) — GET·PUT /channels/:id/session-layout. 저장·되돌리기·끌기 중 미루기는 grouping/layoutSync,
// 다른 탭·기기의 저장은 wire `me.sessionLayout` 으로 온다(`receiveSessionLayout`). 캐시에는 배치와 함께 받은 세션(`conversations`)도
// 든다 — 제목·닫힘·새 글은 ./cache 가 목록과 같은 이벤트로 고친다

export const SESSION_LAYOUT_SAVE_FAILED_TEXT = "세션 그룹을 저장하지 못했습니다";

const pathOf = (channelId: string) => `/channels/${channelId}/session-layout`;
const fetchView = async (channelId: string) =>
  SessionLayoutView.parse(await api<unknown>("GET", pathOf(channelId)));

/**
 * 저절로 낡지 않는다 — wire·다시 붙기가 고치고, 칸을 떠났거나(`useSessionLayoutLease`) 저장이 받기를 취소했으면 다시 받는다. 실패하면 묶지
 * 않은 목록을 그린다(무엇도 사라지지 않는다)
 */
const sessionLayoutQuery = (qc: QueryClient, channelId: string) =>
  queryOptions({
    queryKey: qk.sessionLayout(channelId),
    queryFn: () => syncOf(channelId).load(qc, viewOf(qc, channelId), () => fetchView(channelId)),
    staleTime: () => (syncOf(channelId).isStale(qc) ? 0 : Number.POSITIVE_INFINITY),
    meta: { silent: true },
  });
export const useSessionLayout = (channelId: string) =>
  useQuery(sessionLayoutQuery(useQueryClient(), channelId));

/**
 * 목록 칸이 그 채널을 떠날 때 배치를 낡은 것으로 둔다 — 제목·닫힘·새 글은 보고 있는 채널의 것만 온다(채널 룸). 돌아오면 다시 받는다.
 * 목록 칸에서 한 번만 부른다(줄마다 부르면 줄이 사라질 때마다 낡는다)
 */
export function useSessionLayoutLease(channelId: string): void {
  const qc = useQueryClient();
  useEffect(() => () => syncOf(channelId).expire(qc), [qc, channelId]);
}

const viewOf = (qc: QueryClient, channelId: string) =>
  qc.getQueryData<SessionLayoutView>(qk.sessionLayout(channelId));

/** 받은 세션에 더한다 — 이미 아는 세션은 이벤트가 고쳐 온 값을 그대로 둔다. 배치는 건드리지 않는다 */
function learn(qc: QueryClient, channelId: string, conversations: readonly Conversation[]): void {
  qc.setQueryData<SessionLayoutView>(qk.sessionLayout(channelId), (prev) => {
    const fresh = conversations.filter((c) => !prev?.conversations.some((x) => x.id === c.id));
    return prev && fresh.length > 0 ? { ...prev, conversations: [...prev.conversations, ...fresh] } : prev;
  });
}

/** 저장 상태는 채널마다 따로다 — 한 채널의 응답·실패가 다른 채널의 배치를 바꾸지 않는다 */
const syncs = new Map<string, LayoutSync<SessionLayout>>();
function syncOf(channelId: string): LayoutSync<SessionLayout> {
  let sync = syncs.get(channelId);
  if (!sync) {
    const queryKey = qk.sessionLayout(channelId);
    sync = createLayoutSync<SessionLayout>({
      queryKey,
      path: pathOf(channelId),
      parse: (body) => SessionLayout.parse(body),
      read: (qc) => viewOf(qc, channelId)?.layout,
      write: (qc, layout) =>
        void qc.setQueryData<SessionLayoutView>(queryKey, (prev) => prev && { ...prev, layout }),
      failedText: SESSION_LAYOUT_SAVE_FAILED_TEXT,
      toastId: "session-layout-save",
    });
    syncs.set(channelId, sync);
  }
  return sync;
}

/**
 * 배치 바꾸기 — 낙관적으로 그리고 저장한다. conversation 을 주면 저장 전에 받은 세션에 더한다: 옮긴 줄이 곧바로 그려지고, 첫 쪽에
 * 없던 세션을 나중에 빼도 「나머지」에 보인다
 */
export function useUpdateSessionLayout(
  channelId: string,
): (change: (l: SessionLayout) => SessionLayout, conversation?: Conversation) => void {
  const qc = useQueryClient();
  const update = syncOf(channelId).useUpdate();
  return useCallback(
    (change, conversation) => {
      if (conversation) learn(qc, channelId, [conversation]);
      update(change);
    },
    [qc, channelId, update],
  );
}

/** 끌기 중에 다른 탭의 배치를 미룬다 — 돌려준 함수로 푼다 */
export const holdSessionLayout = (qc: QueryClient, channelId: string): (() => void) =>
  syncOf(channelId).hold(qc);

/**
 * wire `me.sessionLayout` — 저장·끌기 중이면 미루고, 아니면 바로 그린다. 받은 적 없는 채널이면 무시한다(열 때 받는다). 이 탭이 모르는
 * 세션이 들어 있으면 다시 받아 그 세션만 더한다 — 배치는 wire 가 준 것이 정본이라 끌기·저장 중에도 손에 든 배치가 밀려나지 않는다.
 * 받지 못하면 그 줄만 그리지 않는다(열림 목록에는 남아 있다)
 */
export function receiveSessionLayout(qc: QueryClient, channelId: string, layout: SessionLayout): void {
  const view = viewOf(qc, channelId);
  if (!view) return;
  syncOf(channelId).receive(qc, layout);
  const known = new Set(view.conversations.map((c) => c.id));
  if ([...layout.pinned, ...layout.groups.flatMap((g) => g.items)].every((id) => known.has(id))) return;
  fetchView(channelId).then(
    (fresh) => learn(qc, channelId, fresh.conversations),
    () => undefined,
  );
}
