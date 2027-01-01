import type { SearchQuery, SearchResult, TitleSearchResult } from "@dodok/shared";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "@/api/http";

/** 입력이 이만큼 멈춘 뒤에 부른다 — 서버 상한이 사용자당 분당 60 이다(스레드·검색 스펙 5.2) */
export const SEARCH_DEBOUNCE_MS = 300;
/** 서버 `SearchQuery` 의 `q` 하한 — 코드 포인트로 센다(zod 4 와 같다) */
export const SEARCH_MIN_CHARS = 2;

/** 메시지의 필터 — 비어 있으면 그 조건을 싣지 않는다 */
export type SearchFilters = Pick<SearchQuery, "channelId" | "authorType" | "from" | "to">;

export const searchLength = (q: string): number => [...q.trim()].length;

export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return debounced;
}

function searchPath(q: string, filters: SearchFilters, cursor: string | undefined): string {
  const params = new URLSearchParams({ q });
  for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
  if (cursor !== undefined) params.set("cursor", cursor);
  return `/search?${params}`;
}

/**
 * `GET /api/v1/search`(스레드·검색 스펙 5.2) — `q` 는 디바운스가 끝난 검색어다(`useDebounced`). 2글자 미만이면 부르지 않는다.
 * 쪽은 커서로 잇는다(2글자 검색은 `limited` 라 커서가 없다). 오류는 대화상자가 그 안에 그린다(`silent`) — 되풀이하지 않는다:
 * 429 는 되풀이해도 같은 한도이고, 그 밖은 입력을 고치면 새로 부른다
 */
export function useSearch(q: string, filters: SearchFilters) {
  const enabled = searchLength(q) >= SEARCH_MIN_CHARS;
  const query = useInfiniteQuery({
    queryKey: ["search", q, filters] as const,
    queryFn: ({ pageParam }) => api<SearchResult>("GET", searchPath(q, filters, pageParam)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    enabled,
    retry: false,
    // 결과는 그때의 것이다 — 닫았다 다시 열면 새로 찾는다
    gcTime: 0,
    meta: { silent: true },
  });
  return {
    ...query,
    enabled,
    hits: query.data?.pages.flatMap((p) => p.hits) ?? [],
    limited: query.data?.pages[0]?.limited === true,
  };
}

/**
 * `GET /search/titles` — 세션과 문서를 이름으로. 한 글자부터 찾는다. 글자를 더 치는 동안은 앞의 답을 그대로 준다 — 맞지 않는 것은 화면이
 * 거른다. 오류는 화면이 그 안에 그린다
 */
export const useTitleSearch = (q: string) =>
  useQuery({
    queryKey: ["search", "titles", q] as const,
    queryFn: async () => api<TitleSearchResult>("GET", `/search/titles?${new URLSearchParams({ q })}`),
    enabled: q !== "",
    placeholderData: q === "" ? undefined : keepPreviousData,
    retry: false,
    gcTime: 0,
    meta: { silent: true },
  });
