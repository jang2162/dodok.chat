import type { Message } from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import { qk } from "@/api/queries";
import { fetchThreadPage } from "@/features/threads/queries";
import { restFetchPage } from "@/realtime/subscriptions";
import { getThread, getTimeline, withThreadEdits, withTimelineEdits } from "@/realtime/timelineCache";
import {
  appendNewer,
  emptyTimeline,
  fromLatest,
  jumpAround,
  threadAround,
  threadFromPage,
  type Timeline,
} from "./timeline";

/** 결과로 가기·아래로 이어 받기·최신으로가 한 번에 받는 수(과거 페이지와 같다) */
const PAGE = 50;

/**
 * 타임라인(`threadRootId` 가 없으면 그 세션, 있으면 그 세션의 스레드)을 REST 로 받아 갈아 끼운다. 받는 사이 wire 가 고친 것은 결과에
 * 다시 얹는다(`with*Edits`) — 결과를 만드는 `next` 는 받은 **뒤의** 캐시로 계산하므로 이미 반영된 변경이 한 번 더 적용될 뿐이다.
 * `next` 가 undefined 면(캐시가 없다·그 사이 새로 시작됐다) 그대로 둔다
 */
async function replace(
  qc: QueryClient,
  channelId: string,
  conversationId: string,
  threadRootId: string | undefined,
  next: () => Promise<Timeline | undefined>,
): Promise<void> {
  let skipped = false;
  const run = async () => {
    const r = await next();
    if (r === undefined) skipped = true;
    return r ?? emptyTimeline();
  };
  if (threadRootId === undefined) {
    const t = await withTimelineEdits(qc, channelId, conversationId, run);
    if (!skipped) qc.setQueryData(qk.timeline(channelId, conversationId), t);
  } else {
    const t = await withThreadEdits(qc, channelId, conversationId, threadRootId, run);
    if (!skipped) qc.setQueryData(qk.thread(channelId, conversationId, threadRootId), t);
  }
}

const read = (qc: QueryClient, channelId: string, conversationId: string, threadRootId?: string) =>
  threadRootId === undefined
    ? getTimeline(qc, channelId, conversationId)
    : getThread(qc, channelId, conversationId, threadRootId);

/**
 * 결과로 가기(스레드·검색 스펙 5.3) — 그 seq 를 가운데 둔 페이지로 갈아 끼운다. 세션 타임라인에서 답글 seq 는 서버가 그 루트를
 * 가운데로 둔다. 받은 것이 지금 것일 때 부른다 — 그 전의 다시 받기가 최신 페이지로 다시 덮는다(`useJump`). 받은 뒤 `wanted` 가
 * 거짓이면(그 사이 다른 길로 도착했다·다른 글을 골랐다) 버린다 — 보고 있는 목록을 갈아 끼우지 않는다
 */
export async function jumpToSeq(
  qc: QueryClient,
  channelId: string,
  conversationId: string,
  seq: number,
  threadRootId?: string,
  wanted: () => boolean = () => true,
): Promise<void> {
  const q = { around: seq, limit: PAGE };
  await replace(qc, channelId, conversationId, threadRootId, async () => {
    if (threadRootId === undefined) {
      const page = await restFetchPage(conversationId, q);
      if (!wanted()) return undefined;
      const cur = getTimeline(qc, channelId, conversationId);
      return cur && jumpAround(cur, page);
    }
    const page = await fetchThreadPage(conversationId, threadRootId, q);
    if (!wanted()) return undefined;
    const cur = getThread(qc, channelId, conversationId, threadRootId);
    return cur && threadAround(cur, page.root, page);
  });
}

/**
 * 세션의 「처음 안 읽은 곳으로」 — 읽음 위치 뒤 그 세션의 첫 루트를 가운데 둔 페이지로 갈아 끼우고 true. `readSeq + 1` 을 바로 `around` 로
 * 주지 않는다: 스레드 답글은 채널 읽음을 올리지 않아 그 seq 가 옛 스레드의 늦은 답글인 일이 흔하고, 그러면 서버가 그 옛 루트를
 * 가운데 두어 읽은 창이 온다. 뒤에 루트가 없으면(안 읽은 것이 답글뿐) 최신 페이지로 새로 시작하고 false
 */
export async function jumpToFirstRootAfter(
  qc: QueryClient,
  channelId: string,
  conversationId: string,
  readSeq: number,
): Promise<boolean> {
  const first = await firstRootAfter(conversationId, readSeq);
  if (first === undefined) {
    await loadLatest(qc, channelId, conversationId);
    return false;
  }
  await jumpToSeq(qc, channelId, conversationId, first.seq);
  return true;
}

/**
 * 읽음 위치 뒤 그 세션의 첫 루트(없으면 undefined) — 위치를 바꾸지 않고 묻기만 한다. 배너의 「처음 안 읽은 곳으로」와 처음 열 때
 * 받은 목록의 맨 앞이 바로 그 루트인지(페이지 경계가 맞았는지) 가르는 데 쓴다
 */
export async function firstRootAfter(conversationId: string, readSeq: number): Promise<Message | undefined> {
  return (await restFetchPage(conversationId, { afterSeq: readSeq, limit: 1 })).messages[0];
}

/** 떨어진 창(`hasNewer`)의 아래로 이어 받기 — 가장 새 항목 뒤를 한 쪽. 더 없으면 창이 끝에 닿는다 */
export async function loadNewer(
  qc: QueryClient,
  channelId: string,
  conversationId: string,
  threadRootId?: string,
): Promise<void> {
  const newest = read(qc, channelId, conversationId, threadRootId)?.items.at(-1);
  if (!newest) return;
  const q = { afterSeq: newest.seq, limit: PAGE };
  await replace(qc, channelId, conversationId, threadRootId, async () => {
    const page =
      threadRootId === undefined
        ? await restFetchPage(conversationId, q)
        : await fetchThreadPage(conversationId, threadRootId, q);
    const cur = read(qc, channelId, conversationId, threadRootId);
    // 그 사이 타임라인이 새로 시작됐으면(최신으로·빈틈 복구) 붙이지 않는다
    if (!cur?.hasNewer || cur.items.at(-1)?.seq !== newest.seq) return undefined;
    return appendNewer(cur, page.messages, page.hasMore);
  });
}

/** 떨어진 창에서 최신으로 — 최신 페이지로 새로 시작한다. 세션의 `lastSeq` 는 내려가지 않는다(읽음이 뒤로 가지 않게) */
export async function loadLatest(
  qc: QueryClient,
  channelId: string,
  conversationId: string,
  threadRootId?: string,
): Promise<void> {
  await replace(qc, channelId, conversationId, threadRootId, async () => {
    if (threadRootId === undefined) {
      const page = await restFetchPage(conversationId, { limit: PAGE });
      const cur = getTimeline(qc, channelId, conversationId);
      if (!cur) return undefined;
      const t = fromLatest(cur, page.messages, page.hasMore);
      return { ...t, lastSeq: Math.max(t.lastSeq, cur.lastSeq) };
    }
    const page = await fetchThreadPage(conversationId, threadRootId, { limit: PAGE });
    const cur = getThread(qc, channelId, conversationId, threadRootId);
    return cur && threadFromPage(cur, page.root, page.messages, page.hasMore);
  });
}
