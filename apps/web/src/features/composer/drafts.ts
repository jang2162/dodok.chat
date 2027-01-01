import type { QueryClient } from "@tanstack/react-query";
import type { JSONContent } from "@tiptap/core";
import { type MeResponse, qk } from "@/api/queries";

const draftsKey = ["composerDrafts"] as const;

/** 쓰던 글과, 스레드 작성기에서 사람이 손댄 「채널에도 보내기」(손대지 않았으면 없다 — 자동 값) */
type Draft = { doc: JSONContent; alsoInChannel?: boolean };
type Drafts = Map<string, Draft>;

/** 만료된 세션의 초안 — 그 사람이 `until` 안에 다시 로그인하면 돌려준다. 메모리에만 있어 새로고침하면 사라진다 */
let held: { userId: string; byPlace: Drafts; until: number } | undefined;

/**
 * 작성기의 초안(자리 → 초안). 작성기 안에 두면 스레드를 닫거나 채널 화면을 떠나 작성기가 내려갈 때 함께 사라진다. 전송 표지
 * (`creatingKey`)와 같은 까닭으로 QueryClient 캐시 안, gc 없음 — 세션이 끝나면 함께 지워지고, 오프라인 사본에는 담기지 않는다
 * (새로고침하면 사라진다). 작성기는 떠날 때 처음 받은 Map 에 적으므로, 로그아웃 뒤 내려가며 적은 것은 다음 사람에게 보이지 않는다
 */
export function draftsOf(qc: QueryClient): Drafts {
  const cached = qc.getQueryData<Drafts>(draftsKey);
  if (cached) return cached;
  const byPlace = takeHeld(qc.getQueryData<MeResponse>(qk.me)?.user.id) ?? new Map();
  qc.setQueryDefaults(draftsKey, { gcTime: Infinity });
  qc.setQueryData(draftsKey, byPlace);
  return byPlace;
}

/**
 * 캐시를 비우기 전에 부른다. 사본이 아니라 Map 째로 쥔다 — 작성기는 이 뒤에 내려가면서 마지막 글을 거기에 적는다.
 * 이미 비운 뒤에 또 부르면(401 은 겹쳐 온다) 쥔 것을 그대로 둔다
 */
export function holdDrafts(qc: QueryClient, until: number): void {
  const userId = qc.getQueryData<MeResponse>(qk.me)?.user.id;
  const byPlace = qc.getQueryData<Drafts>(draftsKey);
  if (userId === undefined || byPlace === undefined) return;
  held = { userId, byPlace, until };
}

/** `except` 는 남길 사람 */
export function dropHeldDrafts(except?: string): void {
  if (held === undefined || held.userId === except) return;
  held.byPlace.clear();
  held = undefined;
}

function takeHeld(userId: string | undefined): Drafts | undefined {
  if (held === undefined || userId === undefined) return undefined;
  const { byPlace, until } = held;
  if (held.userId !== userId || Date.now() >= until) {
    dropHeldDrafts();
    return undefined;
  }
  held = undefined;
  return byPlace;
}
