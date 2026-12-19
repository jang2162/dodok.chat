import type { Conversation, ConversationList, Message, SessionLayoutView } from "@dodok/shared";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { qk } from "@/api/queries";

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

/** 서브세션 목록의 순서 — 연 순서(앵커 글의 대상 줄과 같다) */
export function byOpened(a: Conversation, b: Conversation): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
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
  // 서브세션은 최상위 목록에 들지 않는다(서버 목록도 최상위만) — 받아 둔 부모의 자식 목록만 고친다. 받은 적 없으면 펼칠 때 받는다
  if (conversation.subsession) {
    qc.setQueryData<Conversation[]>(
      subsessionKeys.of(conversation.channelId, conversation.subsession.parentConversationId),
      (prev) =>
        prev &&
        (prev.some((c) => c.id === conversation.id)
          ? prev.map((c) => (c.id === conversation.id ? conversation : c))
          : [...prev, conversation].sort(byOpened)),
    );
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
  let child =
    qc.getQueryData<Conversation>(qk.conversation(message.conversationId))?.subsession !== undefined;
  for (const [key, list] of qc.getQueriesData<Conversation[]>({
    queryKey: subsessionKeys.channel(message.channelId),
  })) {
    if (!list?.some((c) => c.id === message.conversationId)) continue;
    child = true;
    qc.setQueryData<Conversation[]>(
      key,
      list.map((c) => (c.id === message.conversationId ? bump(c) : c)),
    );
  }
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
