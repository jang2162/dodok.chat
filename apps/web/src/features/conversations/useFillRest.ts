import { useEffect, useRef } from "react";

/** 「나머지」가 이보다 적으면 더 받는다 */
const REST_MIN = 10;
/** 한 번에 잇는 쪽 수 — 처음 받은 쪽까지 센다(세션 그룹 스펙 「세션이 사라지지 않게」) */
const PAGES_MAX = 5;

/**
 * 받은 쪽의 세션이 고정·그룹에 많이 들어 「나머지」가 비면 다음 쪽을 저절로 받는다. 다섯 쪽까지만 잇고 그 뒤는 「더 보기」다. 실패하면
 * 멈춘다(「더 보기」가 다시 시도다). 「나머지」가 한 번 차면 다음에 다시 비었을 때 새로 센다
 */
export function useFillRest({
  channelId,
  enabled,
  restCount,
  hasNextPage,
  isFetchingNextPage,
  isError,
  fetchNextPage,
}: {
  channelId: string;
  enabled: boolean;
  restCount: number;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
  fetchNextPage: () => void;
}): void {
  const filled = useRef({ channelId, pages: 1 });
  const latest = useRef(fetchNextPage);
  latest.current = fetchNextPage;
  useEffect(() => {
    if (filled.current.channelId !== channelId || (enabled && restCount >= REST_MIN))
      filled.current = { channelId, pages: 1 };
    if (!enabled || restCount >= REST_MIN || !hasNextPage || isFetchingNextPage || isError) return;
    if (filled.current.pages >= PAGES_MAX) return;
    filled.current.pages += 1;
    latest.current();
  }, [channelId, enabled, restCount, hasNextPage, isFetchingNextPage, isError]);
}
