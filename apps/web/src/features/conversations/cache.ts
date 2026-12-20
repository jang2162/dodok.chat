import type { Conversation, ConversationList, Message, RunState, SessionLayoutView } from "@dodok/shared";
import type { InfiniteData, QueryClient, QueryKey } from "@tanstack/react-query";
import { qk, refetchLatest } from "@/api/queries";

/** 세션 목록 칸의 캐시 모양 — 쪽 묶음. 쪽 매개변수는 서버 커서(첫 쪽은 undefined) */
export type ConversationPages = InfiniteData<ConversationList, string | undefined>;

/** 목록 순서의 기준 — 서버 목록 REST 와 같다(최근 활동 = 마지막 메시지, 없으면 만든 때) */
const activityOf = (c: Conversation) => Date.parse(c.lastMessageAt ?? c.createdAt);

/** 최근 활동순, 같으면 id 내림차순(서버 `listConversations` 의 정렬과 같다) */
export function byActivity(a: Conversation, b: Conversation): number {
  return activityOf(b) - activityOf(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/**
 * 쪽들을 화면 목록으로 — 펼치고(같은 id 는 앞 것), 상태·제목 검색어로 거르고, 최근 활동순으로. 실시간 반영(`applyConversation`·
 * `noteConversationActivity`)은 쪽 안 자리만 고치거나 첫 쪽 앞에 넣으므로, 순서·거름은 여기 한 곳에서 다시 맞춘다
 */
export function visibleConversations(
  pages: ConversationPages | undefined,
  status: "open" | "closed",
  q: string,
): Conversation[] {
  const seen = new Set<string>();
  const needle = q.toLowerCase();
  const out: Conversation[] = [];
  for (const page of pages?.pages ?? []) {
    for (const c of page.conversations) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      if ((c.closedAt !== undefined) !== (status === "closed")) continue;
      if (needle !== "" && !c.title.toLowerCase().includes(needle)) continue;
      out.push(c);
    }
  }
  return out.sort(byActivity);
}

/**
 * 한 세션의 서브세션(직계 자식) 목록 캐시(`GET …/conversations?status=all&parentId=`) — 연 순서(만든 때, 같으면 id). 세션 목록 칸의
 * 쪽 묶음(`qk.conversationList`)과 앞머리를 나누지 않는다: 모양이 다르다(배열 하나)
 */
export const subsessionKeys = {
  of: (channelId: string, parentId: string) => ["subsessions", channelId, parentId] as const,
  channel: (channelId: string) => ["subsessions", channelId] as const,
  all: ["subsessions"] as const,
};

/**
 * 자식 목록을 받는 상한(`useSubsessions`) — 한 번에 여는 대상은 10개라 보통 한 쪽에 든다. 끝없이 따라가지 않게. 이만큼 든 목록은 서버보다
 * 모자랄 수 있다
 */
export const SUBSESSION_LIST_MAX = 200;

/** 서브세션 목록의 순서 — 연 순서(앵커 글의 대상 줄과 같다) */
export function byOpened(a: Conversation, b: Conversation): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * 받아 둔 자식 목록들을 고친다. `fn` 은 바꿀 것이 없으면 받은 배열을 그대로 돌려준다. 받은 때와 낡음 표시는 그대로 둔다 — 줄 하나를 고친
 * 것이 목록 전체를 새로 받은 것으로 읽히지 않게
 */
function editSubsessions(
  qc: QueryClient,
  queryKey: QueryKey,
  fn: (list: Conversation[]) => Conversation[],
): void {
  for (const [key, list] of qc.getQueriesData<Conversation[]>({ queryKey })) {
    const next = list && fn(list);
    if (next === list) continue;
    const state = qc.getQueryState(key);
    qc.setQueryData(key, next, { updatedAt: state?.isInvalidated ? 0 : state?.dataUpdatedAt });
  }
}

/** 마침 받는 중이던 자식 목록만 새로 받는다 — 방금 온 변화 전의 응답이 늦게 와 덮지 않게 */
const reloadArriving = (qc: QueryClient, queryKey: QueryKey): void =>
  refetchLatest(qc, { queryKey, fetchStatus: "fetching" });

/** 자식 목록에서 그 세션만 고치는 변경 — 없으면 그대로 */
const editChild =
  (id: string, fn: (c: Conversation) => Conversation) =>
  (list: Conversation[]): Conversation[] =>
    list.some((c) => c.id === id) ? list.map((c) => (c.id === id ? fn(c) : c)) : list;

/**
 * 끝나지 않은 런의 wire `run.state` — 런이 선 서브세션은 「확인 필요」가 아니라 「진행 중」이다(서버 `hydrateSubsessions` 와 같은 규칙).
 * 서버는 막 열었거나 다시 연 서브세션을 런이 서기 전의 상태(확인 필요)로 알리고, 그 뒤 첫 런이 설 때는 `conversation.updated` 를 내지
 * 않는다. 런이 끝나 「확인 필요」가 되는 쪽은 `conversation.updated` 로 온다
 */
export function noteSubsessionRun(
  qc: QueryClient,
  run: Pick<RunState, "channelId" | "conversationId" | "status">,
): void {
  const start = (c: Conversation): Conversation =>
    c.subsession?.state === "needs_attention" ? { ...c, subsession: { ...c.subsession, state: "open" } } : c;
  const lists = subsessionKeys.channel(run.channelId);
  editSubsessions(qc, lists, editChild(run.conversationId, start));
  // 받는 중인 목록에 그 세션이 있는지는 아직 모른다 — 런이 설 때 한 번만 새로 받는다
  if (run.status === "queued") reloadArriving(qc, lists);
  const key = qk.conversation(run.conversationId);
  const conversation = qc.getQueryData<Conversation>(key);
  const started = conversation && start(conversation);
  if (started !== conversation) qc.setQueryData(key, started);
}

/** 쪽 묶음에서 그 세션을 고친다 — 없으면 undefined(손대지 않았다) */
function patchPages(
  pages: ConversationPages,
  id: string,
  fn: (c: Conversation) => Conversation,
): ConversationPages | undefined {
  let found = false;
  const next = pages.pages.map((page) =>
    page.conversations.some((c) => c.id === id)
      ? {
          ...page,
          conversations: page.conversations.map((c) => {
            if (c.id !== id) return c;
            found = true;
            return fn(c);
          }),
        }
      : page,
  );
  return found ? { ...pages, pages: next } : undefined;
}

/** 배치와 함께 받은 세션(세션 고정·그룹)에서 그 세션을 고친다 — 거기 없으면 false(손대지 않았다) */
function patchPlaced(
  qc: QueryClient,
  channelId: string,
  id: string,
  fn: (c: Conversation) => Conversation,
): boolean {
  const key = qk.sessionLayout(channelId);
  const view = qc.getQueryData<SessionLayoutView>(key);
  if (!view?.conversations.some((c) => c.id === id)) return false;
  qc.setQueryData<SessionLayoutView>(key, {
    ...view,
    conversations: view.conversations.map((c) => (c.id === id ? fn(c) : c)),
  });
  return true;
}

/** 목록에서 지운 세션을 그 채널의 목록 칸과 배치에서 뺀다 — 서버도 저장된 배치에서 빼고 준다 */
export function forgetConversations(qc: QueryClient, channelId: string, ids: readonly string[]): void {
  const keep = (id: string) => !ids.includes(id);
  qc.setQueriesData<ConversationPages>(
    { queryKey: qk.channelConversationLists(channelId) },
    (data) =>
      data && {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          conversations: page.conversations.filter((c) => keep(c.id)),
        })),
      },
  );
  qc.setQueryData<SessionLayoutView>(
    qk.sessionLayout(channelId),
    (view) =>
      view && {
        layout: {
          pinned: view.layout.pinned.filter(keep),
          groups: view.layout.groups.map((g) => ({ ...g, items: g.items.filter(keep) })),
        },
        conversations: view.conversations.filter((c) => keep(c.id)),
      },
  );
}

/**
 * wire `conversation.created`·`conversation.updated`(제목·닫기·다시 열기 — 계획 판정 PS12)와 우리 PATCH 응답. 세션 하나 캐시를 갈아
 * 끼우고, 그 채널의 목록 칸마다 자리를 고친다 — 없으면 첫 쪽 앞에 넣는다(다른 탭이 만든 세션, 닫혀서 닫힘 목록에 새로 드는 세션). 고정·그룹에 든 줄도 고친다.
 * 어느 목록에 보일지는 `visibleConversations` 가 상태로 가른다. `/c/<채널>` 넘김이 쓰는 첫 쪽(`qk.conversations`)은 낡은 것으로만 둔다 —
 * 그 넘김은 늘 다시 받는다
 */
export function applyConversation(qc: QueryClient, conversation: Conversation): void {
  qc.setQueryData(qk.conversation(conversation.id), conversation);
  // 자식 수가 받아 둔 자식 목록과 다르면 다시 받는다 — 목록에서 지운 서브세션은 부모의 수로만 알려 온다. 상한까지만 견준다: 넘친 목록은
  // 다시 받아도 늘 모자란다
  const children = subsessionKeys.of(conversation.channelId, conversation.id);
  const count = qc.getQueryData<Conversation[]>(children)?.length;
  const upToMax = (n: number) => Math.min(n, SUBSESSION_LIST_MAX);
  if (count !== undefined && upToMax(count) !== upToMax(conversation.subsessionCount ?? 0))
    void qc.invalidateQueries({ queryKey: children, exact: true });
  // 서브세션은 최상위 목록에 들지 않는다(서버 목록도 최상위만) — 받아 둔 부모의 자식 목록만 고친다. 받은 적 없으면 펼칠 때 받는다
  if (conversation.subsession) {
    const siblings = subsessionKeys.of(conversation.channelId, conversation.subsession.parentConversationId);
    const known = qc.getQueryData<Conversation[]>(siblings);
    // 목록에 없는 닫힌 서브세션은 목록에서 지운 것일 수 있다(지운 뒤에도 이름은 바뀐다) — 이벤트로는 알 수 없어 넣지 않고 서버에 묻는다.
    // 상한을 채운 목록은 물어도 답이 같아 그대로 둔다
    if (known && conversation.subsession.state === "closed" && !known.some((c) => c.id === conversation.id)) {
      if (known.length < SUBSESSION_LIST_MAX) refetchLatest(qc, { queryKey: siblings, exact: true });
      return;
    }
    editSubsessions(qc, siblings, (list) =>
      list.some((c) => c.id === conversation.id)
        ? list.map((c) => (c.id === conversation.id ? conversation : c))
        : [...list, conversation].sort(byOpened),
    );
    reloadArriving(qc, siblings);
    return;
  }
  patchPlaced(qc, conversation.channelId, conversation.id, () => conversation);
  for (const [key, pages] of qc.getQueriesData<ConversationPages>({
    queryKey: qk.channelConversationLists(conversation.channelId),
  })) {
    if (!pages) continue;
    const patched = patchPages(pages, conversation.id, () => conversation);
    const [first, ...rest] = pages.pages;
    qc.setQueryData<ConversationPages>(
      key,
      patched ??
        (first
          ? {
              ...pages,
              pages: [{ ...first, conversations: [conversation, ...first.conversations] }, ...rest],
            }
          : pages),
    );
  }
  void qc.invalidateQueries({ queryKey: ["conversations", conversation.channelId], refetchType: "none" });
}

/**
 * 새 글이 그 세션의 활동 시각을 올린다(목록 순서 — 계획 판정 PS12: 서버는 메시지마다 `conversation.updated` 를 내지 않는다). 시스템
 * 메시지는 올리지 않는다(판정 PS11 — 서버 `touchConversation` 과 같다), 스레드 답글은 올린다. 검색어 없는 열림 목록에 그 세션이 없으면
 * (더 옛 쪽에 있었다) 그 채널의 목록을 다시 받게 한다 — 올라온 세션을 맨 위에 보이려고. 고정·그룹과 함께 받은 세션은 이미 화면에 있어 다시 받지 않는다. 다만 그 세션이 받은 적 없는 서브세션(접힌 부모의
 * 자식)일 수도 있다 — 글에는 서브세션 표지가 없다. resolve 를 주면 그 세션을 먼저 받아(세션 하나 캐시에 남아 다음 글부터는 위에서 걸린다)
 * 서브세션이 아닐 때만 다시 받는다. 받지 못하면 예전처럼 다시 받는다
 */
export function noteConversationActivity(
  qc: QueryClient,
  message: Message,
  resolve?: (conversationId: string) => Promise<Conversation>,
): void {
  if (message.kind === "system") return;
  const bump = (c: Conversation): Conversation => {
    const later =
      c.lastMessageAt === undefined || Date.parse(message.createdAt) > Date.parse(c.lastMessageAt);
    return {
      ...c,
      ...(later ? { lastMessageAt: message.createdAt } : {}),
      lastSeq: Math.max(c.lastSeq, message.seq),
    };
  };
  // 서브세션의 글 — 받아 둔 자식 목록의 그 줄만 올리고, 최상위 목록에 없다고 다시 받지 않는다(거기 들 일이 없다)
  const lists = subsessionKeys.channel(message.channelId);
  editSubsessions(qc, lists, editChild(message.conversationId, bump));
  const child =
    qc.getQueryData<Conversation>(qk.conversation(message.conversationId))?.subsession !== undefined ||
    qc
      .getQueriesData<Conversation[]>({ queryKey: lists })
      .some(([, list]) => list?.some((c) => c.id === message.conversationId));
  if (child) return;
  const placed = patchPlaced(qc, message.channelId, message.conversationId, bump);
  let missing = false;
  for (const [key, pages] of qc.getQueriesData<ConversationPages>({
    queryKey: qk.channelConversationLists(message.channelId),
  })) {
    if (!pages) continue;
    const patched = patchPages(pages, message.conversationId, bump);
    if (patched) qc.setQueryData(key, patched);
    // 닫힘 목록·제목 검색 목록에 없는 것은 당연하다(글은 열린 세션에 쓰고, 검색에 맞지 않으면 다시 받아도 없다 — 태스크 6 리뷰 L3)
    else if (!placed && key[2] === "open" && key[3] === "") missing = true;
  }
  if (!missing) return;
  const refetch = () =>
    void qc.invalidateQueries({ queryKey: qk.channelConversationLists(message.channelId) });
  if (resolve === undefined) return refetch();
  resolve(message.conversationId).then((c) => {
    if (c.subsession === undefined) refetch();
  }, refetch);
}
