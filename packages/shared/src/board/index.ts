import { z } from "zod";
import { Id, IsoDateTime } from "../common";

// 현황판 — 채널마다 하나 있는 일의 목록(현황판 스펙). 항목은 결과물이나 결정 하나이고 세션보다 오래 남는다. 상태는 서버가 실제 실행을
// 보고 판정한다

export const BOARD_LIMITS = {
  titleMax: 120,
  // 설명과 완료 조건은 맡길 때 서브세션의 요청 내용(SUBSESSION_BRIEF_MAX) 하나에 함께 들어간다
  descriptionMax: 6_000,
  doneMeansMax: 1_500,
  resultMax: 8_000,
  reasonMax: 1_000,
  commentMax: 4_000,
  linkTitleMax: 200,
  linksMax: 50,
  /** 도구로 한 번에 추가하는 수 */
  createMax: 20,
} as const;
/** 묶음마다 처음 보이는 수 */
export const BOARD_GROUP_PREVIEW = 5;
export const BOARD_PAGE_SIZE = 20;
export const BOARD_PAGE_MAX = 100;
/** 상세에 싣는 기록의 수 — 최근 것부터 */
export const BOARD_ACTIVITIES_MAX = 200;

/** suggested(제안)와 waiting(대기 중)은 뒤 단계의 것이다 — 서버가 아직 만들지 않지만, 그때 옛 화면이 모르는 값을 만나지 않게 먼저 둔다 */
export const BoardItemStatus = z.enum([
  "suggested",
  "planned",
  "in_progress",
  "waiting",
  "needs_you",
  "done",
  "canceled",
]);
export type BoardItemStatus = z.infer<typeof BoardItemStatus>;
/**
 * 「확인 필요」의 이유. question — 에이전트가 정상으로 멈추고 답을 기다린다. review — 서브세션이 결과와 함께 닫혔다. stalled — 실패, 중지,
 * 한도, 서버 다시 시작처럼 정상으로 끝나지 않았다
 */
export const BoardAttentionReason = z.enum(["question", "review", "stalled"]);
export type BoardAttentionReason = z.infer<typeof BoardAttentionReason>;

/** 목록의 묶음 — 이 순서로 보인다 */
export const BoardGroup = z.enum(["needs_you", "in_progress", "waiting", "suggested", "planned", "closed"]);
export type BoardGroup = z.infer<typeof BoardGroup>;
export const BOARD_GROUP_STATUSES: Record<BoardGroup, readonly BoardItemStatus[]> = {
  needs_you: ["needs_you"],
  in_progress: ["in_progress"],
  waiting: ["waiting"],
  suggested: ["suggested"],
  planned: ["planned"],
  closed: ["done", "canceled"],
};

export const BoardActor = z.object({ type: z.enum(["user", "agent"]), id: Id });
export type BoardActor = z.infer<typeof BoardActor>;

export const BoardItemSummary = z.object({
  id: Id,
  boardId: Id,
  channelId: Id,
  /** 채널 안의 번호 — 「12번」. 제안에는 없다 */
  number: z.int().min(1).nullable(),
  title: z.string(),
  status: BoardItemStatus,
  attentionReason: BoardAttentionReason.optional(),
  /** 맡은 에이전트가 도구 승인을 기다린다 */
  approvalPending: z.boolean(),
  assignee: BoardActor.optional(),
  /** 에이전트에게 맡긴 사람 — 「확인 필요」는 이 사람의 차례다 */
  sponsorId: Id.optional(),
  /** 무엇이든 바뀔 때마다 오른다 */
  version: z.int().min(1),
  lastActivityAt: IsoDateTime,
});
export type BoardItemSummary = z.infer<typeof BoardItemSummary>;

export const BoardLink = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("conversation"),
    id: Id,
    conversationId: Id,
    title: z.string(),
    state: z.enum(["open", "needs_attention", "closing", "closed"]),
  }),
  z.object({ kind: z.literal("document"), id: Id, documentId: Id, title: z.string() }),
  z.object({
    kind: z.literal("message"),
    id: Id,
    messageId: Id,
    conversationId: Id,
    threadRootId: Id.optional(),
  }),
  z.object({ kind: z.literal("url"), id: Id, url: z.string(), title: z.string() }),
]);
export type BoardLink = z.infer<typeof BoardLink>;

export const BoardActivityKind = z.enum([
  "created",
  "edited",
  "comment",
  "started",
  "taken",
  "question",
  "review",
  "stalled",
  "resumed",
  "done",
  "canceled",
  "reopened",
  "link_added",
  "link_removed",
]);
export type BoardActivityKind = z.infer<typeof BoardActivityKind>;
export const BoardActivity = z.object({
  seq: z.int().min(1),
  kind: BoardActivityKind,
  /** 없으면 서버가 판정한 것 */
  by: BoardActor.optional(),
  /** 댓글, 닫을 때의 결과나 이유, 멈춘 까닭 */
  text: z.string().optional(),
  /** 맡은 에이전트 */
  agentId: Id.optional(),
  forced: z.boolean().optional(),
  createdAt: IsoDateTime,
});
export type BoardActivity = z.infer<typeof BoardActivity>;

export const BoardItemDetail = BoardItemSummary.extend({
  description: z.string(),
  doneMeans: z.string(),
  /** 제목, 설명, 완료 조건이 바뀔 때만 오른다 — 맡기기 전에 본 글이 그대로인지 가른다 */
  contentVersion: z.int().min(1),
  contentUpdatedBy: BoardActor,
  contentUpdatedAt: IsoDateTime,
  /** 물은 글, 결과, 멈춘 까닭 */
  attentionText: z.string().optional(),
  result: z.string().optional(),
  closeReason: z.string().optional(),
  forced: z.boolean(),
  links: z.array(BoardLink),
  /** 오래된 것이 앞 */
  activities: z.array(BoardActivity),
  /** 싣지 않은 앞의 기록 수 */
  earlierActivities: z.int().min(0),
});
export type BoardItemDetail = z.infer<typeof BoardItemDetail>;

export const Board = z.object({
  id: Id,
  channelId: Id,
  /** 맡긴 일의 서브세션이 모이는 세션 */
  conversationId: Id,
  createdAt: IsoDateTime,
});
export type Board = z.infer<typeof Board>;
/** GET /channels/:id/board — 빈 묶음은 싣지 않는다 */
export const BoardView = z.object({
  board: Board.nullable(),
  groups: z.array(z.object({ group: BoardGroup, total: z.int().min(1), items: z.array(BoardItemSummary) })),
  /** 이 사람이 볼 차례인 항목의 수 */
  myTurn: z.int().min(0),
});
export type BoardView = z.infer<typeof BoardView>;

// GET /boards/:id/items
export const BoardItemsQuery = z.object({
  group: BoardGroup.optional(),
  q: z.string().trim().min(1).max(100).optional(),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(BOARD_PAGE_MAX).default(BOARD_PAGE_SIZE),
});
export type BoardItemsQuery = z.infer<typeof BoardItemsQuery>;
export const BoardItemList = z.object({
  data: z.array(BoardItemSummary),
  nextCursor: z.string().optional(),
});
export type BoardItemList = z.infer<typeof BoardItemList>;

const Title = z.string().trim().min(1).max(BOARD_LIMITS.titleMax);
const Description = z.string().trim().max(BOARD_LIMITS.descriptionMax);
const DoneMeans = z.string().trim().max(BOARD_LIMITS.doneMeansMax);
const Version = z.int().min(1);

// POST /boards/:id/items
export const BoardItemCreateBody = z
  .object({
    title: Title,
    description: Description.default(""),
    doneMeans: DoneMeans.default(""),
    /** 이 메시지로 만든 항목 — 원본으로 연결한다. 같은 채널의 것만 */
    messageId: Id.optional(),
  })
  .strict();
export type BoardItemCreateBody = z.infer<typeof BoardItemCreateBody>;

// PATCH /board-items/:id
export const BoardItemPatchBody = z
  .object({
    /** 고치려는 글을 읽은 판(contentVersion) — 댓글이나 서버의 판정이 끼어도 쓰던 글이 충돌하지 않게 version 과 따로 본다 */
    contentVersion: Version,
    title: Title.optional(),
    description: Description.optional(),
    doneMeans: DoneMeans.optional(),
    /** 「직접 하기」 — 담당이 이 사람이 된다 */
    status: z.literal("in_progress").optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 1, { message: "변경할 값이 없습니다" });
export type BoardItemPatchBody = z.infer<typeof BoardItemPatchBody>;

/** GET /board-items/:id/brief — 맡기기 전에 보는 것. 글은 에이전트가 받을 그대로다 */
export const BoardItemBrief = z.object({
  brief: z.string(),
  contentVersion: Version,
  updatedBy: BoardActor,
  updatedAt: IsoDateTime,
  /** 보는 사람이 아닌 사람이 쓰거나 고친 적이 있다 — 마지막에 내가 고쳤어도 남의 글이 남아 있을 수 있다 */
  othersWrote: z.boolean(),
  /** 다른 항목을 하고 있어 지금 맡길 수 없는 에이전트와 그 항목의 번호 */
  busy: z.array(z.object({ agentId: Id, number: z.int().min(1).nullable() })),
});
export type BoardItemBrief = z.infer<typeof BoardItemBrief>;
// POST /board-items/:id/start
export const BoardItemStartBody = z.object({ agentId: Id, contentVersion: Version }).strict();
export type BoardItemStartBody = z.infer<typeof BoardItemStartBody>;

// POST /board-items/:id/close
export const BoardItemCloseBody = z
  .object({
    version: Version,
    status: z.enum(["done", "canceled"]),
    /** 완료면 결과, 취소나 강제로 닫기면 이유 */
    text: z.string().trim().min(1).max(BOARD_LIMITS.resultMax),
    /** 남은 일이 있어도 닫는다 — 실행 중인 일은 멈추지 않는다 */
    force: z.boolean().default(false),
  })
  .strict();
export type BoardItemCloseBody = z.infer<typeof BoardItemCloseBody>;
// POST /board-items/:id/reopen
export const BoardItemReopenBody = z.object({ version: Version }).strict();
// POST /board-items/:id/comments
export const BoardCommentBody = z
  .object({ text: z.string().trim().min(1).max(BOARD_LIMITS.commentMax) })
  .strict();
// POST /board-items/:id/links
export const BoardLinkUrl = z
  .url({ protocol: /^https$/, message: "https://로 시작하는 주소를 입력하세요" })
  .max(2048);
export const BoardLinkBody = z
  .object({ url: BoardLinkUrl, title: z.string().trim().max(BOARD_LIMITS.linkTitleMax).optional() })
  .strict();
export type BoardLinkBody = z.infer<typeof BoardLinkBody>;

/** 닫지 못하게 하는 남은 일 — CONFLICT 의 details.leftovers */
export const BoardLeftover = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("working") }),
  z.object({ kind: z.literal("subsession"), title: z.string() }),
]);
export type BoardLeftover = z.infer<typeof BoardLeftover>;

/** 완료 조건이 있을 때 맡기는 글의 끝에 붙인다. 고치려면 여기 한 곳만 */
export const BOARD_BRIEF_CLOSING =
  "일을 마치면 서브세션을 닫으면서 결과에 완료 조건마다 충족했는지와 확인한 방법을 적으세요. " +
  "답을 받으면 이어서 할 수 있을 때는 닫지 말고 물으세요. " +
  "직접 할 수 없는 일만 남았으면 무엇이 남았고 누가 해야 하는지 적고 닫으세요.";

/** 맡은 에이전트가 받는 글 — 맡기기 창이 보이는 것과 같다 */
export function boardBrief(item: {
  number: number | null;
  title: string;
  description: string;
  doneMeans: string;
}): string {
  return [
    item.number === null ? item.title : `${item.title} (현황판 ${item.number}번)`,
    item.description,
    ...(item.doneMeans === "" ? [] : [`완료 조건\n${item.doneMeans}`, BOARD_BRIEF_CLOSING]),
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

/** 항목의 주소(오리진 없음) — 세션이 없다. 최근 세션 옆에 열린다 */
export const boardItemPath = (channelId: string, itemId: string): string => `/c/${channelId}/board/${itemId}`;

/** 한 글에서 카드로 그리는 항목의 수 */
export const BOARD_LINKS_MAX = 5;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const BOARD_LINK = new RegExp(`^/c/(${UUID})(?:/s/${UUID})?/board/(${UUID})(?![0-9a-z-])`);

/** 본문에서 같은 오리진의 항목 주소를 나온 순서대로, 같은 항목은 한 번. 문서 카드와 같은 길이다(findDocumentLinks) */
export function findBoardItemLinks(text: string, origin: string): { channelId: string; itemId: string }[] {
  const base = origin.replace(/\/+$/, "").toLowerCase();
  if (base === "") return [];
  const lower = text.toLowerCase();
  const found: { channelId: string; itemId: string }[] = [];
  for (let at = lower.indexOf(base); at !== -1; at = lower.indexOf(base, at + base.length)) {
    const [, channelId, itemId] =
      BOARD_LINK.exec(lower.slice(at + base.length, at + base.length + 140)) ?? [];
    if (channelId && itemId && !found.some((f) => f.itemId === itemId)) found.push({ channelId, itemId });
    if (found.length >= BOARD_LINKS_MAX) break;
  }
  return found;
}
