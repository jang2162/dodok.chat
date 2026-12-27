import { z } from "zod";
import { Id, IsoDateTime } from "../common";

// 문서 — 에이전트나 사람이 만든 웹 형식의 글(문서 스펙). 첨부와 다르다: 주소가 그대로인 채 버전이 쌓이고, 서버가 정리해 갇힌 틀에서
// 그린다. `artifact://` 는 첨부를 가리키는 주소라 이 기능의 이름으로 쓰지 않는다

export const DOCUMENT_LIMITS = {
  titleMax: 120,
  noteMax: 200,
  sourceMaxBytes: 5 * 1024 * 1024,
  versionsMax: 50,
} as const;
export const DOCUMENT_PAGE_SIZE = 50;
export const DOCUMENT_PAGE_MAX = 100;

export const DocumentFormat = z.enum(["html", "markdown"]);
export type DocumentFormat = z.infer<typeof DocumentFormat>;

/** 정리하면서 지운 것의 종류 — 화면이 「표시하지 않은 내용」 으로 알린다. 문구는 화면이 갖는다 */
export const DocumentRemovedKind = z.enum(["script", "frame", "image", "media", "form", "css", "other"]);
export type DocumentRemovedKind = z.infer<typeof DocumentRemovedKind>;
export const DocumentRemoved = z.partialRecord(DocumentRemovedKind, z.int().min(1));
export type DocumentRemoved = z.infer<typeof DocumentRemoved>;

export const DocumentAuthor = z.object({ type: z.enum(["user", "agent"]), id: Id });
export type DocumentAuthor = z.infer<typeof DocumentAuthor>;

export const DocumentSummary = z.object({
  id: Id,
  channelId: Id,
  conversationId: Id,
  conversationTitle: z.string(),
  title: z.string(),
  /** 최신 버전 */
  version: z.int().min(1),
  /** 최신 버전을 올린 쪽 */
  author: DocumentAuthor,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  channelArchived: z.boolean(),
  /** 지금 링크로 공개 중인가 */
  shared: z.boolean(),
});
export type DocumentSummary = z.infer<typeof DocumentSummary>;

export const DocumentVersion = z.object({
  version: z.int().min(1),
  title: z.string(),
  author: DocumentAuthor,
  note: z.string().optional(),
  /** 원문의 바이트 */
  size: z.int().min(0),
  createdAt: IsoDateTime,
  removed: DocumentRemoved,
});
export type DocumentVersion = z.infer<typeof DocumentVersion>;

/** 공개 기간(일) — 무기한은 없다 */
export const DOCUMENT_LINK_DAYS = [1, 7, 30] as const;
export type DocumentLinkDays = (typeof DOCUMENT_LINK_DAYS)[number];

/** 지금 열리는 공개 링크 */
export const DocumentLink = z.object({
  /** 공개한 버전 — 새 버전을 올려도 바뀌지 않는다 */
  version: z.int().min(1),
  expiresAt: IsoDateTime,
  /** 로그인 없이 여는 주소(오리진 없음) — 공개를 켤 수 있는 사람에게만 */
  path: z.string().optional(),
});
export type DocumentLink = z.infer<typeof DocumentLink>;

/** 이 사람이 공개를 켤 수 있는가 — 못 켜면 까닭. `off` 는 워크스페이스가 허용하지 않은 것 */
export const DocumentLinkState = z.enum(["available", "not_allowed", "archived", "off"]);
export type DocumentLinkState = z.infer<typeof DocumentLinkState>;

/** PUT /documents/:id/link — `days` 를 주면 새 주소로 공개하고, 없으면 지금 링크가 보이는 버전만 바꾼다 */
export const DocumentLinkBody = z
  .object({ version: z.int().min(1), days: z.literal(DOCUMENT_LINK_DAYS).optional() })
  .strict();
export type DocumentLinkBody = z.infer<typeof DocumentLinkBody>;

export const DocumentDetail = DocumentSummary.extend({
  /** 최신이 앞 */
  versions: z.array(DocumentVersion).min(1),
  /** 삭제할 수 있는가 — 문서를 요청한 사람과 관리자 */
  canDelete: z.boolean(),
  link: DocumentLink.optional(),
  linkState: DocumentLinkState,
});
export type DocumentDetail = z.infer<typeof DocumentDetail>;

// GET /documents
export const DocumentListQuery = z.object({
  /** 주면 그 대화 하나 — 읽을 수 없으면 404 */
  channelId: Id.optional(),
  q: z.string().trim().min(1).max(100).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(DOCUMENT_PAGE_MAX).default(DOCUMENT_PAGE_SIZE),
});
export type DocumentListQuery = z.infer<typeof DocumentListQuery>;
export const DocumentList = z.object({
  data: z.array(DocumentSummary),
  nextCursor: z.string().optional(),
  /** 목록이 비었을 때만 — 여기에 지금 문서를 직접 만들 수 있는(문서 도구를 가진 연결의) 에이전트가 있는가 */
  agentsPublish: z.boolean().optional(),
});
export type DocumentList = z.infer<typeof DocumentList>;

// POST /documents/from-attachment
export const DocumentFromAttachmentBody = z.object({ attachmentId: Id }).strict();
// POST /documents/from-message
export const DocumentFromMessageBody = z.object({ messageId: Id }).strict();
export const DocumentCreated = z.object({ documentId: Id, version: z.int().min(1) });
export type DocumentCreated = z.infer<typeof DocumentCreated>;

/** 문서로 만들 수 있는 파일 — 서버와 화면이 같은 규칙으로 가른다 */
export function documentFormatOf(fileName: string): DocumentFormat | undefined {
  if (/\.html?$/i.test(fileName)) return "html";
  if (/\.(?:md|markdown)$/i.test(fileName)) return "markdown";
  return undefined;
}

/** 전체 화면의 주소(오리진 없음) */
export const documentPath = (id: string): string => `/d/${id}`;

/** 한 글에서 카드로 그리는 문서의 수 */
export const DOCUMENT_LINKS_MAX = 5;
const DOCUMENT_LINK = /^\/d\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-z-])/i;

/**
 * 본문에서 같은 오리진의 문서 주소를 찾아 문서 id(소문자)를 나온 순서대로, 같은 id 는 한 번 돌려준다. 메시지 링크 카드와 같은 길이라
 * 메시지의 저장 모양이 바뀌지 않는다
 */
export function findDocumentLinks(text: string, origin: string): string[] {
  const base = origin.replace(/\/+$/, "").toLowerCase();
  if (base === "") return [];
  const lower = text.toLowerCase();
  const found: string[] = [];
  for (let at = lower.indexOf(base); at !== -1; at = lower.indexOf(base, at + base.length)) {
    const id = DOCUMENT_LINK.exec(lower.slice(at + base.length, at + base.length + 60))?.[1];
    if (id !== undefined && !found.includes(id)) found.push(id);
    if (found.length >= DOCUMENT_LINKS_MAX) break;
  }
  return found;
}
