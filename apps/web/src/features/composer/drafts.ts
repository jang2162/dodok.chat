import type { QueryClient } from "@tanstack/react-query";
import type { JSONContent } from "@tiptap/core";

const draftsKey = ["composerDrafts"] as const;

/**
 * 작성기의 초안(자리 → 문서). 작성기 안에 두면 스레드를 닫거나 채널 화면을 떠나 작성기가 내려갈 때 함께 사라진다. 전송 표지
 * (`creatingKey`)와 같은 까닭으로 QueryClient 캐시 안, gc 없음 — 로그아웃·401 이 함께 지우고, 오프라인 사본에는 담기지 않는다
 * (새로고침하면 사라진다). 작성기는 떠날 때 처음 받은 Map 에 적으므로, 로그아웃 뒤 내려가며 적은 것은 다음 사람에게 보이지 않는다
 */
export function draftsOf(qc: QueryClient): Map<string, JSONContent> {
  const held = qc.getQueryData<Map<string, JSONContent>>(draftsKey);
  if (held) return held;
  const byPlace = new Map<string, JSONContent>();
  qc.setQueryDefaults(draftsKey, { gcTime: Infinity });
  qc.setQueryData(draftsKey, byPlace);
  return byPlace;
}
