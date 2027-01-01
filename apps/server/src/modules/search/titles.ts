import { TITLE_SEARCH_LIMIT, type TitleSearchResult } from "@dodok/shared";
import type { DbOrTx } from "../../db/client";
import { apiError } from "../../http/errors";
import { findConversations } from "../conversations/service";
import { type DocumentViewer, listDocuments } from "../documents/service";

/** 세션과 문서를 이름으로 — 범위는 두 모듈의 읽기 판정이 정한다 */
export async function searchTitles(
  db: DbOrTx,
  viewer: DocumentViewer,
  q: string,
): Promise<TitleSearchResult> {
  const needle = q.normalize("NFC");
  if (needle.includes("\0")) throw apiError("VALIDATION", "검색어에 NUL 문자를 사용할 수 없습니다");
  const documents = await listDocuments(db, viewer, { q: needle, limit: TITLE_SEARCH_LIMIT });
  return {
    conversations: await findConversations(db, viewer.userId, needle, TITLE_SEARCH_LIMIT),
    documents: { data: documents.data, more: documents.nextCursor !== undefined },
  };
}
