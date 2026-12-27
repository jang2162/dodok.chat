import type { DocumentDetail, DocumentLinkBody, DocumentList } from "@dodok/shared";
import { queryOptions, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiUrl, ApiRequestError } from "@/api/http";

const LISTS = ["documents", "list"] as const;

/** 문서 하나 — 못 읽거나 없으면 null. 카드는 그 사정을 한 줄로, 패널과 전체 화면은 빈 화면으로 그린다 */
export const documentQuery = (id: string) =>
  queryOptions({
    queryKey: ["documents", "one", id] as const,
    queryFn: async (): Promise<DocumentDetail | null> => {
      try {
        return await api<DocumentDetail>("GET", `/documents/${id}`);
      } catch (e) {
        if (e instanceof ApiRequestError && (e.status === 404 || e.status === 400)) return null;
        throw e;
      }
    },
    refetchOnMount: "always",
    retry: false,
    meta: { silent: true },
  });
export const useDocument = (id: string) => useQuery(documentQuery(id));

/** 최근에 고친 순. 쪽은 커서로 잇는다 */
export const useDocuments = (channelId: string | undefined, q: string) =>
  useInfiniteQuery({
    queryKey: [...LISTS, channelId ?? "", q] as const,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({
        ...(channelId ? { channelId } : {}),
        ...(q ? { q } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }).toString();
      return api<DocumentList>("GET", `/documents${params ? `?${params}` : ""}`);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    refetchOnMount: "always",
    meta: { silent: true },
  });

export function useMakeDocument() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (from: { attachmentId: string } | { messageId: string }) =>
      api<{ documentId: string }>(
        "POST",
        "attachmentId" in from ? "/documents/from-attachment" : "/documents/from-message",
        from,
      ),
    meta: { silent: true },
    onSuccess: () => void qc.invalidateQueries({ queryKey: LISTS }),
  });
}

export function useDeleteDocument(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>("DELETE", `/documents/${id}`),
    meta: { silent: true },
    onSuccess: () => {
      // 글에 남은 카드가 바로 「볼 수 없습니다」 로 바뀐다
      qc.setQueryData(documentQuery(id).queryKey, null);
      void qc.invalidateQueries({ queryKey: LISTS });
    },
  });
}

/** 링크로 공개하거나(본문) 멈춘다(null). 응답이 바뀐 상세다 */
export function useShareDocument(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (share: DocumentLinkBody | null) =>
      share === null
        ? api<DocumentDetail>("DELETE", `/documents/${id}/link`)
        : api<DocumentDetail>("PUT", `/documents/${id}/link`, share),
    meta: { silent: true },
    onSuccess: (doc) => {
      qc.setQueryData(documentQuery(id).queryKey, doc);
      void qc.invalidateQueries({ queryKey: LISTS });
    },
  });
}

/** 틀이 여는 주소 — 응답이 스스로 갇힌다(서버의 DOCUMENT_CSP). 새 탭으로 열면 인쇄할 수 있다 */
export const documentContentUrl = (id: string, version: number): string =>
  apiUrl(`/documents/${id}/versions/${version}/content`);
