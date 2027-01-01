import type { QueryClient } from "@tanstack/react-query";
import { draftsOf, dropHeldDrafts, holdDrafts } from "@/features/composer/drafts";
import { dropDrafts, dropDraftsOfOthers } from "@/features/surfaces/drafts";

/**
 * 세션이 끝난 꼴. `left` 는 로그아웃처럼 사람이 떠난 것이라 그 사람의 것을 모두 지운다. `expired` 는 401 — 같은 사람이 곧 다시 로그인할 수
 * 있어 쓰던 글과 이 기기의 푸시 구독을 둔다
 */
export type SessionEnd = "left" | "expired";

const resets = new Set<(how: SessionEnd) => void>();

/** 세션이 끝날 때 부를 정리(소켓 끊기·런 스토어 비우기 등). 캐시를 비우기 전에 부른다. 해제 함수를 돌려준다 */
export function registerSessionReset(fn: (how: SessionEnd) => void): () => void {
  resets.add(fn);
  return () => {
    resets.delete(fn);
  };
}

export function resetClientState(queryClient: QueryClient, how: SessionEnd = "left"): void {
  for (const fn of resets) fn(how);
  if (how === "expired") holdDrafts(queryClient, awaitReturn());
  else dropWork();
  queryClient.clear();
}

/** 만료된 세션의 쓰던 글을 두는 시간 */
export const WORK_HOLD_MS = 30 * 60_000;
let waiting: { until: number; timer: ReturnType<typeof setInterval> } | undefined;

/**
 * 만료된 세션의 사람이 다시 로그인하기를 기다린다. 시간이 지나면 꺼내지 않아도 지운다. 이미 기다리는 중이면 늘리지 않는다.
 * 잠든 기기에서는 타이머가 밀리므로 1분마다 벽시계로 본다
 */
export function awaitReturn(): number {
  waiting ??= {
    until: Date.now() + WORK_HOLD_MS,
    timer: setInterval(() => {
      if (waiting && Date.now() >= waiting.until) dropWork();
    }, 60_000),
  };
  return waiting.until;
}

function stopWaiting(): void {
  clearInterval(waiting?.timer);
  waiting = undefined;
}

function dropWork(): void {
  stopWaiting();
  dropHeldDrafts();
  dropDrafts();
}

/** 로그인했다 — 그 사람이 쓰던 것은 돌려주고 다른 사람의 것은 지운다 */
export function returnWork(queryClient: QueryClient, userId: string): void {
  stopWaiting();
  draftsOf(queryClient);
  dropDraftsOfOthers(userId);
}

/** 로그아웃한 탭에서 아무도 로그인하지 않았다면 null */
type SignedIn = string | null;
let tabs: BroadcastChannel | undefined;

/** 이 브라우저의 로그인이 바뀌었다 — 쿠키는 탭이 함께 쓴다. 로그인·로그아웃한 탭이 부른다 */
export const tellTabs = (userId: SignedIn): void => tabs?.postMessage(userId);

/** 다른 탭이 알린 것을 받는다. 해제 함수를 돌려준다 */
export function joinTabs(onChange: (userId: SignedIn) => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel("dodok.session");
  channel.onmessage = (e: MessageEvent<SignedIn>) => onChange(e.data);
  tabs = channel;
  return () => {
    channel.close();
    if (tabs === channel) tabs = undefined;
  };
}

/** 로그인 화면의 탭에 남은 것 — 다른 탭에서 그 사람이 로그인했으면 두고, 아니면 지운다 */
export function keepWorkOf(userId: SignedIn): void {
  if (userId === null) return dropWork();
  dropHeldDrafts(userId);
  dropDraftsOfOthers(userId);
}

const unauthorized = new Set<() => void>();

/**
 * Query 밖 REST(과거 페이지·빈틈 이어 받기)의 401 을 받을 곳 — App 이 마운트 동안 createApp 의 onUnauthorized 를
 * 등록한다(next·「이미 /login 이면 생략」이 그쪽에 있다). 해제 함수를 돌려준다
 */
export function registerUnauthorized(fn: () => void): () => void {
  unauthorized.add(fn);
  return () => {
    unauthorized.delete(fn);
  };
}

/** Query 밖 REST 401(스펙 8장 「REST 401 → 로그인」). 토스트는 부른 쪽이 내지 않는다 */
export function notifyUnauthorized(): void {
  for (const fn of unauthorized) fn();
}
