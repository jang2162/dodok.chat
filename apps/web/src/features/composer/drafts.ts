import type { QueryClient } from "@tanstack/react-query";
import type { JSONContent } from "@tiptap/core";

const draftsKey = ["composerDrafts"] as const;

/** 쓰던 글과, 스레드 작성기에서 사람이 손댄 「채널에도 보내기」(손대지 않았으면 없다 — 자동 값) */
type Draft = { doc: JSONContent; alsoInChannel?: boolean };

/**
 * 작성기의 초안(자리 → 초안). 작성기 안에 두면 스레드를 닫거나 채널 화면을 떠나 작성기가 내려갈 때 함께 사라진다. 전송 표지
 * (`creatingKey`)와 같은 까닭으로 QueryClient 캐시 안, gc 없음 — 로그아웃·401 이 함께 지우고, 오프라인 사본에는 담기지 않는다
 * (새로고침하면 사라진다). 작성기는 떠날 때 처음 받은 Map 에 적으므로, 로그아웃 뒤 내려가며 적은 것은 다음 사람에게 보이지 않는다
 */
export function draftsOf(qc: QueryClient): Map<string, Draft> {
  const held = qc.getQueryData<Map<string, Draft>>(draftsKey);
  if (held) return held;
  const byPlace = new Map<string, Draft>();
  qc.setQueryDefaults(draftsKey, { gcTime: Infinity });
  qc.setQueryData(draftsKey, byPlace);
  return byPlace;
}
