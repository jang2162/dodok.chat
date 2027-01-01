import type { Channel, DirectSummary, DmSummary, RecentConversation } from "@dodok/shared";
import type { Query, QueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "@/api/http";
import { qk, refetchLatest } from "@/api/queries";
import { useBackgroundTaskStore } from "@/features/activity/useBackgroundTasks";
import { useApprovalStore } from "@/features/approvals/approvalStore";
import { draftsOf } from "@/features/composer/drafts";
import { RECENT } from "@/features/home/queries";
import { useUnread } from "@/features/reads/useUnread";
import { useRunStore } from "@/features/runs/runStore";
import { dropDrafts } from "@/features/surfaces/drafts";
import { isRegularChannel } from "@/features/dms/queries";
import { isChannelArchived } from "./archived";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { noteForgotten, noteLost } from "./private";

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
    if (known && isRegularChannel(known) && !isChannelArchived(known)) noteLost(id, known.name);
  }
  for (const queryKey of [qk.channels, qk.archivedChannels]) {
    qc.setQueryData<Channel[]>(queryKey, drop);
    // 받는 중이던 목록은 빠지기 전의 답일 수 있다
    if (qc.isFetching({ queryKey, exact: true }) > 0) refetchLatest(qc, { queryKey, exact: true });
  }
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
        (head === "timeline" || head === "thread") &&
        channelId === id &&
        typeof conversationId === "string" &&
        // 새 세션 창의 이름은 모든 채널이 함께 쓴다
        conversationId !== NEW_CONVERSATION
          ? [conversationId]
          : [],
      );
    const ids = new Set([id, ...sessions]);
    noteForgotten(id, ids);
    const drafts = draftsOf(qc);
    for (const place of drafts.keys())
      if ([...ids].some((part) => place.includes(part))) drafts.delete(place);
    const predicate = (query: Query) => holds(query, ids, id);
    qc.removeQueries({ predicate, type: "inactive" });
    // invalidate 는 실패해도 옛 데이터를 남겨 화면이 그대로다 — 비우고 다시 받는다
    void qc.resetQueries({ predicate });
  }
  dropDrafts(gone);
  useUnread.getState().forgetChannels(gone);
  useApprovalStore.getState().forgetChannels(gone);
  useBackgroundTaskStore.getState().forgetChannels(gone);
  useRunStore.getState().forgetChannels(gone);
}

/** 이 탭이나 저장한 사본에 무엇이 남아 있을 수 있는 채널 — 최근 목록에만 있어도 사본에는 글이 있다(pwa/persist `carryOver`) */
function knownChannels(qc: QueryClient): Set<string> {
  const lists = [qk.channels, qk.archivedChannels].flatMap((key) => qc.getQueryData<Channel[]>(key) ?? []);
  const maps = [qk.recentConversations, qk.recentThreads].flatMap((key) =>
    Object.keys(qc.getQueryData<Record<string, unknown>>(key) ?? {}),
  );
  const cached = qc
    .getQueryCache()
    .getAll()
    .flatMap(({ queryKey: [head, id] }) =>
      (head === "channel" || head === "timeline") && typeof id === "string" ? [id] : [],
    );
  return new Set([
    ...lists.map((c) => c.id),
    ...(qc.getQueryData<string[]>(qk.recentChannels) ?? []),
    // 열어 본 적 없는 채널도 홈의 최근 대화에는 세션의 이름이 있다
    ...(qc.getQueryData<RecentConversation[]>(RECENT) ?? []).map((c) => c.channelId),
    ...maps,
    ...cached,
  ]);
}

/**
 * 붙은 뒤 — 연결이 없던 사이(앱을 닫아 둔 사이도) 빠진 채널은 `channel.hidden` 을 받지 못했다. 아는 채널 가운데 어느 목록에도 없는 것을
 * 하나씩 물어, 서버가 없다고 답한 것만 지운다. 목록에 없다는 것만으로 지우지 않는다 — DM 이 목록에 없을 수 있고, 목록을 받는 사이 다시
 * 초대됐을 수 있다. 받지 못하면 그대로 둔다(다음에 붙을 때 다시 본다)
 */
export async function dropLostChannels(qc: QueryClient): Promise<void> {
  const known = knownChannels(qc);
  if (known.size === 0) return;
  const channels = async (path: string) => (await api<{ channels: Channel[] }>("GET", path)).channels;
  const [live, archived, dms, directs] = await Promise.all([
    channels("/channels"),
    channels("/channels?archived=1"),
    api<{ dms: DmSummary[] }>("GET", "/dms"),
    api<{ directs: DirectSummary[] }>("GET", "/directs"),
  ]);
  for (const { id } of [
    ...live,
    ...archived,
    ...dms.dms.map((d) => d.channel),
    ...directs.directs.map((d) => d.channel),
  ])
    known.delete(id);
  const lost = await Promise.all(
    [...known].map((id) =>
      api("GET", `/channels/${id}`).then(
        () => [],
        (e: unknown) => (e instanceof ApiRequestError && e.status === 404 ? [id] : []),
      ),
    ),
  );
  if (lost.some((ids) => ids.length > 0)) forgetChannels(qc, lost.flat());
}
