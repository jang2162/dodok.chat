import {
  type BoardAnswerBody,
  type BoardGroup,
  type BoardItemBrief,
  type BoardItemCloseBody,
  type BoardItemCreateBody,
  type BoardItemDetail,
  type BoardItemList,
  type BoardItemPatchBody,
  type BoardItemStartBody,
  type BoardOverview,
  type BoardOverviewGroup,
  type BoardItemWaitBody,
  BoardLeftover,
  type BoardLinkBody,
  type BoardPatchBody,
  type BoardProjectBody,
  type BoardSettings,
  type BoardView,
} from "@dodok/shared";
import {
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import { api, ApiRequestError, NetworkError } from "@/api/http";
import { useChannel } from "@/api/queries";

const VIEW = (channelId: string) => ["board", "view", channelId] as const;
const ITEM = (id: string) => ["board", "item", id] as const;
const LISTS = ["board", "items"] as const;
/** 여러 채널의 현황과 사이드바의 숫자 */
const OVERVIEW = ["board", "overview"] as const;

const viewQuery = (channelId: string) =>
  queryOptions({
    queryKey: VIEW(channelId),
    queryFn: async () => api<BoardView>("GET", `/channels/${channelId}/board`),
    meta: { silent: true },
  });

/** 채널의 현황판 — 묶음마다 앞의 몇 개와 개수. 현황판은 일반 채널에만 있어 DM 에서는 묻지 않는다 */
export function useBoardView(channelId: string) {
  const channel = useChannel(channelId).data;
  return useQuery({ ...viewQuery(channelId), enabled: channel?.kind === "channel" });
}

/** 메시지마다 있는 메뉴가 쓴다 — 머리가 받아 둔 것만 보고 스스로 묻지 않는다 */
export const useKnownBoard = (channelId: string) =>
  useQuery({ ...viewQuery(channelId), enabled: false }).data?.board ?? undefined;

/** 받아 둔 현황판 — 없는 채널이면 null, 아직 받지 않았으면 undefined */
export const cachedBoard = (qc: QueryClient, channelId: string): BoardView["board"] | undefined =>
  qc.getQueryData(viewQuery(channelId).queryKey)?.board;

/** 묶음의 나머지나 찾은 것 — 쪽은 커서로 잇는다 */
export const useBoardItems = (
  boardId: string,
  { group, q }: { group?: BoardGroup; q?: string },
  enabled: boolean,
) =>
  useInfiniteQuery({
    queryKey: [...LISTS, boardId, group ?? "", q ?? ""] as const,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams({
        ...(group ? { group } : {}),
        ...(q ? { q } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }).toString();
      return api<BoardItemList>("GET", `/boards/${boardId}/items${params ? `?${params}` : ""}`);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    enabled,
    meta: { silent: true },
  });

/** 항목 하나 — 없거나 못 읽으면 null. 둘을 가르지 않는다 */
const itemQuery = (id: string) =>
  queryOptions({
    queryKey: ITEM(id),
    queryFn: async (): Promise<BoardItemDetail | null> => {
      try {
        return await api<BoardItemDetail>("GET", `/board-items/${id}`);
      } catch (e) {
        if (e instanceof ApiRequestError && (e.status === 404 || e.status === 400)) return null;
        throw e;
      }
    },
    meta: { silent: true },
  });
export const useBoardItem = (id: string) =>
  useQuery({
    ...itemQuery(id),
    // 실행이 시작한 것은 항목의 상태가 바뀌지 않아 실시간으로 오지 않는다 — 순서를 기다리는 동안만 다시 묻는다
    refetchInterval: ({ state }) => (state.data?.queuedSince === undefined ? false : 5_000),
  });
export const useBoardItemsById = (ids: readonly string[]) => useQueries({ queries: ids.map(itemQuery) });

export const useOverview = () =>
  useQuery({
    queryKey: [...OVERVIEW, "groups"] as const,
    queryFn: async () => api<BoardOverview>("GET", "/board-items/overview"),
    meta: { silent: true },
  });
export const useOverviewItems = (group: BoardOverviewGroup, enabled: boolean) =>
  useInfiniteQuery({
    queryKey: [...OVERVIEW, "group", group] as const,
    queryFn: async ({ pageParam }) =>
      api<BoardItemList>(
        "GET",
        `/board-items/overview/${group}${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    enabled,
    meta: { silent: true },
  });
/** 사이드바의 숫자 — 내가 할 것 */
export const useMyTurnTotal = () =>
  useQuery({
    queryKey: [...OVERVIEW, "my-turn"] as const,
    queryFn: async () => (await api<{ total: number }>("GET", "/board-items/my-turn")).total,
    meta: { silent: true },
  });

/** 에이전트가 받을 글 — 서버가 만든 그대로 보인다. 창을 열 때마다 새로 받는다 */
export const useBrief = (id: string) =>
  useQuery({
    queryKey: [...ITEM(id), "brief"] as const,
    queryFn: async () => api<BoardItemBrief>("GET", `/board-items/${id}/brief`),
    staleTime: 0,
    gcTime: 0,
    meta: { silent: true },
  });

const OVERVIEW_EVERY_MS = 3_000;
const waiting = new WeakMap<QueryClient, { again: boolean }>();
/** 읽을 수 있는 모든 채널의 변경이 여기로 온다. 에이전트가 바쁘면 줄지어 와서, 곧바로 한 번 받고 그 뒤로는 3초에 한 번까지만 받는다 */
function overviewChanged(qc: QueryClient): void {
  const held = waiting.get(qc);
  if (held) {
    held.again = true;
    return;
  }
  const mine = { again: false };
  waiting.set(qc, mine);
  void qc.invalidateQueries({ queryKey: OVERVIEW });
  setTimeout(() => {
    waiting.delete(qc);
    if (mine.again) overviewChanged(qc);
  }, OVERVIEW_EVERY_MS);
}

/** 실시간 — 바뀌었다는 것만 온다. 보고 있는 것만 다시 받는다 */
export function boardChanged(qc: QueryClient, p: { channelId: string; itemId?: string | undefined }): void {
  void qc.invalidateQueries({ queryKey: VIEW(p.channelId) });
  void qc.invalidateQueries({ queryKey: LISTS });
  overviewChanged(qc);
  if (p.itemId !== undefined) void qc.invalidateQueries({ queryKey: ITEM(p.itemId) });
}

/** 바뀐 상세를 곧바로 — 먼저 와 있던 더 새것은 덮지 않는다 */
function put(qc: QueryClient, item: BoardItemDetail): void {
  qc.setQueryData(itemQuery(item.id).queryKey, (held) => (held && held.version > item.version ? held : item));
  void qc.invalidateQueries({ queryKey: VIEW(item.channelId) });
  void qc.invalidateQueries({ queryKey: LISTS });
  overviewChanged(qc);
}

function useChange<V>(send: (v: V) => Promise<BoardItemDetail>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: send,
    meta: { silent: true },
    onSuccess: (item) => put(qc, item),
    // 다른 곳에서 먼저 바뀌었으면 지금의 것을 바로 보인다 — 다시 누르면 된다
    onError: (e) => {
      const now = conflictItem(e);
      if (now) put(qc, now);
    },
  });
}

export function useCreateBoard(channelId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => api<BoardView>("POST", `/channels/${channelId}/board`),
    onSuccess: (view) => qc.setQueryData(VIEW(channelId), view),
    // 그사이 다른 관리자가 만들었다
    onError: () => void qc.invalidateQueries({ queryKey: VIEW(channelId) }),
  });
}
export const useAddItem = (boardId: string) =>
  useChange(async (body: z.input<typeof BoardItemCreateBody>) =>
    api<BoardItemDetail>("POST", `/boards/${boardId}/items`, body),
  );
export const useEditItem = (id: string) =>
  useChange(async (body: BoardItemPatchBody) => api<BoardItemDetail>("PATCH", `/board-items/${id}`, body));
export const useStartItem = (id: string) =>
  useChange(async (body: BoardItemStartBody) =>
    api<BoardItemDetail>("POST", `/board-items/${id}/start`, body),
  );
export const useCloseItem = (id: string) =>
  useChange(async (body: BoardItemCloseBody) =>
    api<BoardItemDetail>("POST", `/board-items/${id}/close`, body),
  );
export const useReopenItem = (id: string) =>
  useChange(async (version: number) =>
    api<BoardItemDetail>("POST", `/board-items/${id}/reopen`, { version }),
  );
export const useWaitItem = (id: string) =>
  useChange(async (body: BoardItemWaitBody) => api<BoardItemDetail>("POST", `/board-items/${id}/wait`, body));
/** 워크트리의 지금 상태를 읽는다. 읽지 못하면 앞의 것이 남는다 */
export const useRefreshTree = (id: string) =>
  useChange<void>(async () => api<BoardItemDetail>("POST", `/board-items/${id}/tree/refresh`));
/** 남긴 워크트리를 지운다 — 본 목록의 지문과 함께 */
export const useRemoveTree = (id: string) =>
  useChange(async (ignoredKey: string | null) =>
    api<BoardItemDetail>("POST", `/board-items/${id}/tree/remove`, { ignoredKey }),
  );
/** 제안을 예정으로 */
export const useAcceptItem = (id: string) =>
  useChange(async (version: number) =>
    api<BoardItemDetail>("POST", `/board-items/${id}/accept`, { version }),
  );
export const useAnswerQuestions = () =>
  useChange(async ({ questionSetId, ...body }: BoardAnswerBody & { questionSetId: string }) =>
    api<BoardItemDetail>("POST", `/board-questions/${questionSetId}/answer`, body),
  );
export type AnswerQuestions = ReturnType<typeof useAnswerQuestions>;
/** 저장한 답을 에이전트에게 다시 보낸다 */
export const useResendAnswer = () =>
  useChange(async (questionSetId: string) =>
    api<BoardItemDetail>("POST", `/board-questions/${questionSetId}/resend`),
  );
/** 상세를 보고 있는 동안 — 보인 기록까지 읽은 것으로. 실패해도 화면을 막지 않는다. 점이 남을 뿐이다 */
export const useReadItem = (id: string) =>
  useChange(async (seq: number) => api<BoardItemDetail>("POST", `/board-items/${id}/read`, { seq }));
export function usePatchBoard(boardId: string, channelId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: BoardPatchBody) => api<BoardView>("PATCH", `/boards/${boardId}`, body),
    meta: { silent: true },
    onSuccess: (view) => qc.setQueryData(VIEW(channelId), view),
  });
}
const useProjectChange = <V>(boardId: string, channelId: string, send: (v: V) => Promise<BoardView>) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: send,
    meta: { silent: true },
    onSuccess: (view) => {
      qc.setQueryData(VIEW(channelId), view);
      void qc.invalidateQueries({ queryKey: ["board", "settings", boardId] });
    },
  });
};
/** 연결하거나, 이미 연결했으면 PR 읽기를 바꾼다 */
export const useConnectProject = (boardId: string, channelId: string) =>
  useProjectChange(boardId, channelId, async (body: BoardProjectBody) =>
    api<BoardView>("POST", `/boards/${boardId}/projects`, body),
  );
export const useDisconnectProject = (boardId: string, channelId: string) =>
  useProjectChange(boardId, channelId, async (linkId: string) =>
    api<BoardView>("DELETE", `/boards/${boardId}/projects/${linkId}`),
  );
/** 프로젝트를 새로 읽는다 — auto 면 오래된 것만 */
export const useRefreshProjects = (boardId: string, channelId: string) =>
  useProjectChange(boardId, channelId, async (auto: boolean) =>
    api<BoardView>("POST", `/boards/${boardId}/refresh`, { auto }),
  );
/** 설정 창이 열려 있는 동안만 — 러너가 붙고 업데이트되면 달라진다 */
export const useBoardSettings = (boardId: string) =>
  useQuery({
    queryKey: ["board", "settings", boardId] as const,
    queryFn: async () => api<BoardSettings>("GET", `/boards/${boardId}/settings`),
    staleTime: 0,
    gcTime: 0,
    meta: { silent: true },
  });
export const useAddComment = (id: string) =>
  useChange(async (text: string) => api<BoardItemDetail>("POST", `/board-items/${id}/comments`, { text }));
export const useAddLink = (id: string) =>
  useChange(async (body: BoardLinkBody) => api<BoardItemDetail>("POST", `/board-items/${id}/links`, body));
export const useRemoveLink = (id: string) =>
  useChange(async (linkId: string) => api<BoardItemDetail>("DELETE", `/board-items/${id}/links/${linkId}`));

/** 다른 곳에서 먼저 고쳤을 때 서버가 함께 주는 지금의 항목 */
export const conflictItem = (e: unknown): BoardItemDetail | undefined =>
  e instanceof ApiRequestError && e.code === "CONFLICT"
    ? (e.details?.item as BoardItemDetail | undefined)
    : undefined;
/** 닫지 못하게 하는 남은 일 */
export function leftoversOf(e: unknown): BoardLeftover[] {
  if (!(e instanceof ApiRequestError) || e.code !== "CONFLICT") return [];
  return z.array(BoardLeftover).safeParse(e.details?.leftovers).data ?? [];
}
export const failText = (e: unknown, what: string): string =>
  e instanceof ApiRequestError && e.code !== "INTERNAL"
    ? `${what}. ${e.message}`
    : e instanceof NetworkError
      ? `${what}. 서버와 연결을 확인하고 다시 시도하세요.`
      : `${what}. 다시 시도하세요.`;
