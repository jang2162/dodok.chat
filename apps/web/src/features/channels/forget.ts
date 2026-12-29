import type { Channel } from "@dodok/shared";
import type { Query, QueryClient } from "@tanstack/react-query";
import { api } from "@/api/http";
import { qk } from "@/api/queries";
import { useBackgroundTaskStore } from "@/features/activity/useBackgroundTasks";
import { useApprovalStore } from "@/features/approvals/approvalStore";
import { draftsOf } from "@/features/composer/drafts";
import { useUnread } from "@/features/reads/useUnread";
import { useRunStore } from "@/features/runs/runStore";
import { isChannelArchived } from "./archived";
import { noteLost } from "./private";

/** 채널마다 줄 하나인 목록 — 통째로 버리지 않고 그 줄만 뺀다. 나머지는 채널의 것이 없거나 값이 곧 다시 온다 */
const KEPT = new Set<unknown>([
  "me",
  "channels",
  "archivedChannels",
  "people",
  "agents",
  "sidebar",
  "recentThreads",
]);

/** 그 채널의 것이 들어 있는 쿼리 — 키에 채널이나 그 세션의 id 가 있거나, 받아 둔 값 안에 채널 id 가 있다(검색, 파일함, 링크 카드, 현황) */
function holds(query: Query, ids: ReadonlySet<string>, channelId: string): boolean {
  if (query.queryKey.length === 1 && KEPT.has(query.queryKey[0])) return false;
  if (query.queryKey.some((part) => typeof part === "string" && ids.has(part))) return true;
  const { data } = query.state;
  return data !== undefined && (JSON.stringify(data) ?? "").includes(channelId);
}

/**
 * 더는 볼 수 없는 채널(wire `channel.hidden` — 누가 지웠거나, 비공개 채널에서 빠졌거나, 비공개로 바뀌었다)을 이 탭에서 지운다. 목록에서
 * 빼고, 받아 둔 글과 파일 목록, 쓰던 글까지 버린다. 오프라인 사본은 이 캐시를 옮겨 적은 것이라 다음 저장 때 함께 빠진다. 지금 보는
 * 상세는 비우고 다시 받는다(404 로 화면이 바뀐다). 목록을 아직 안 받았으면 만들지 않는다
 */
export function forgetChannels(qc: QueryClient, channelIds: readonly string[]): void {
  const gone = new Set(channelIds);
  const drop = (list: Channel[] | undefined) => list && list.filter((c) => !gone.has(c.id));
  for (const id of gone) {
    const known =
      qc.getQueryData<Channel[]>(qk.channels)?.find((c) => c.id === id) ??
      qc.getQueryData<Channel>(qk.channel(id));
    // 보관한 채널을 지운 것은 「찾을 수 없음」 이 맞다 — 살아 있던 채널이 사라졌으면 못 보게 된 것이다
    if (known && !isChannelArchived(known)) noteLost(id, known.name);
  }
  qc.setQueryData<Channel[]>(qk.channels, drop);
  qc.setQueryData<Channel[]>(qk.archivedChannels, drop);
  qc.setQueryData<string[]>(qk.recentChannels, (list) => list?.filter((id) => !gone.has(id)));
  for (const key of [qk.recentConversations, qk.recentThreads])
    qc.setQueryData<Record<string, unknown>>(
      key,
      (map) => map && Object.fromEntries(Object.entries(map).filter(([id]) => !gone.has(id))),
    );
  for (const id of gone) {
    const sessions = qc
      .getQueryCache()
      .getAll()
      .flatMap(({ queryKey: [head, channelId, conversationId] }) =>
        (head === "timeline" || head === "thread") && channelId === id && typeof conversationId === "string"
          ? [conversationId]
          : [],
      );
    const ids = new Set([id, ...sessions]);
    const drafts = draftsOf(qc);
    for (const place of drafts.keys())
      if ([...ids].some((part) => place.includes(part))) drafts.delete(place);
    const predicate = (query: Query) => holds(query, ids, id);
    qc.removeQueries({ predicate, type: "inactive" });
    // invalidate 는 실패해도 옛 데이터를 남겨 화면이 그대로다 — 비우고 다시 받는다
    void qc.resetQueries({ predicate });
  }
  useUnread.getState().forgetChannels(gone);
  useApprovalStore.getState().forgetChannels(gone);
  useBackgroundTaskStore.getState().forgetChannels(gone);
  useRunStore.getState().forgetChannels(gone);
}

/**
 * 다시 붙은 뒤 — 끊긴 사이 빠진 채널은 `channel.hidden` 을 받지 못했다. 목록을 다시 받아, 알던 채널이 살아 있는 목록에도 보관 목록에도
 * 없으면 지운다. 받지 못하면 그대로 둔다(다음에 붙을 때 다시 본다)
 */
export async function dropLostChannels(qc: QueryClient): Promise<void> {
  const before = qc.getQueryData<Channel[]>(qk.channels);
  if (before === undefined) return;
  const get = async (path: string) => (await api<{ channels: Channel[] }>("GET", path)).channels;
  const [live, archived] = await Promise.all([get("/channels"), get("/channels?archived=1")]);
  const readable = new Set([...live, ...archived].map((c) => c.id));
  forgetChannels(
    qc,
    before.flatMap((c) => (readable.has(c.id) ? [] : [c.id])),
  );
  qc.setQueryData<Channel[]>(qk.channels, live);
}
