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
  waitingOnMax: 200,
  introMax: 2_000,
  questionsMax: 5,
  optionsMin: 2,
  optionsMax: 5,
  promptMax: 500,
  optionLabelMax: 120,
  optionDetailMax: 300,
  answerMax: 2_000,
  /** 한 질문 묶음에 답할 사람 */
  askToMax: 5,
} as const;
/** 담당 봇이 현황판마다 하루에 스스로 실행되는 수. 사람의 답으로 이어지는 실행은 세지 않는다 */
export const BOARD_WAKES_PER_DAY = 20;
/** 시키지 않았는데 에이전트가 스스로 올리는 것에만 건다. 시켜서 추가하는 것은 세지 않는다 */
export const BOARD_SELF_ADD_LIMITS = {
  /** 실행 하나에 */
  perRun: 3,
  /** 받지 않은 제안이 이만큼 쌓이면 더 올리지 않는다 */
  pending: 10,
  /** 사람이 지운 것과 제목이 같으면 이 날수 동안 다시 올리지 않는다 */
  removedDays: 30,
} as const;
/** 에이전트가 스스로 추가 — 현황판마다. suggest 는 제안으로, add 는 바로 항목으로 */
export const BoardSelfAdd = z.enum(["off", "suggest", "add"]);
export type BoardSelfAdd = z.infer<typeof BoardSelfAdd>;
/** 둘러보기의 때 — twice 는 오전 9시와 오후 6시, daily 는 오전 9시(조직의 시간대) */
export const BoardScan = z.enum(["off", "h2", "h4", "twice", "daily"]);
export type BoardScan = z.infer<typeof BoardScan>;
/** 시키지 않은 것을 올린 까닭 — self 는 하던 일에서, scan 은 둘러보기에서 */
export const BoardItemOrigin = z.enum(["self", "scan"]);
export type BoardItemOrigin = z.infer<typeof BoardItemOrigin>;
/** 다시 확인할 때를 정하지 않았을 때와 가장 먼 때 */
export const BOARD_WAIT_DEFAULT_DAYS = 3;
export const BOARD_WAIT_MAX_DAYS = 366;
/** 묶음마다 처음 보이는 수 */
export const BOARD_GROUP_PREVIEW = 5;
export const BOARD_PAGE_SIZE = 20;
export const BOARD_PAGE_MAX = 100;
/** 상세에 싣는 기록의 수 — 최근 것부터 */
export const BOARD_ACTIVITIES_MAX = 200;

/** suggested — 사람 없이 실행된 담당 봇이 남긴 일. 사람이 받아들이면 번호를 받고 planned 가 된다 */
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
 * 「확인 필요」의 이유. question — 질문 묶음이 있거나, 에이전트가 정상으로 멈추고 답을 기다린다. review — 결과가 왔거나, 기다리던 것을 다시
 * 확인할 때가 됐다(waitingOn 이 있다). stalled — 실패, 중지, 한도, 서버 다시 시작처럼 정상으로 끝나지 않았다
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

/** 봇의 질문 하나. 모든 질문에 직접 입력으로도 답할 수 있다 */
export const BoardQuestion = z.object({
  id: z.string(),
  prompt: z.string(),
  options: z.array(z.object({ id: z.string(), label: z.string(), detail: z.string().optional() })),
  /** 봇이 추천하는 선택지 */
  recommended: z.string().optional(),
});
export type BoardQuestion = z.infer<typeof BoardQuestion>;
/** 답을 기다리는 질문 묶음 — 항목마다 하나. 답은 한 번에 받는다 */
export const BoardQuestionSet = z.object({
  id: Id,
  agentId: Id,
  /** 답할 사람. 관리자도 답할 수 있다 */
  askedTo: z.array(Id),
  questions: z.array(BoardQuestion),
  createdAt: IsoDateTime,
});
export type BoardQuestionSet = z.infer<typeof BoardQuestionSet>;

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
  /** 에이전트가 스스로 올린 것 — 누가 어디서. 받아들인 뒤에도 남는다 */
  origin: z
    .object({ kind: BoardItemOrigin, agentId: Id, conversationTitle: z.string().optional() })
    .optional(),
  /** 기다리는 것 — 대기 중이거나, 다시 확인할 때가 되어 「확인 필요」로 온 항목 */
  waitingOn: z.string().optional(),
  /** 다시 확인할 때 — 대기 중일 때만 */
  wakeAt: IsoDateTime.optional(),
  /** 답을 기다리는 질문 묶음 */
  asking: z.object({ agentId: Id, count: z.int().min(1), askedTo: z.array(Id) }).optional(),
  /** 내가 본 뒤 다른 사람이나 에이전트가 움직였다 */
  unread: z.boolean(),
  /** 무엇이든 바뀔 때마다 오른다 */
  version: z.int().min(1),
  lastActivityAt: IsoDateTime,
});
export type BoardItemSummary = z.infer<typeof BoardItemSummary>;

export const ProjectPrState = z.enum(["open", "merged", "closed"]);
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
  z.object({
    kind: z.literal("url"),
    id: Id,
    url: z.string(),
    title: z.string(),
    /** 연결한 프로젝트의 PR 이면 마지막으로 읽은 상태 */
    pr: z.object({ number: z.int(), state: ProjectPrState }).optional(),
  }),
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
  // 여기부터 0.7.0
  "suggested",
  "accepted",
  "asked",
  "answered",
  "resent",
  "waiting",
  "due",
  "wake_failed",
  // 여기부터 0.9.0
  "tree_removed",
  "tree_kept",
]);
export type BoardActivityKind = z.infer<typeof BoardActivityKind>;
export const BoardActivity = z.object({
  seq: z.int().min(1),
  kind: BoardActivityKind,
  /** 없으면 서버가 판정한 것 */
  by: BoardActor.optional(),
  /** 댓글, 닫을 때의 결과나 이유, 멈춘 까닭, 질문과 답, 기다리는 것 */
  text: z.string().optional(),
  /** 맡은 에이전트 */
  agentId: Id.optional(),
  forced: z.boolean().optional(),
  createdAt: IsoDateTime,
});
export type BoardActivity = z.infer<typeof BoardActivity>;

/** git 이 무시하는 파일 가운데 이름을 보내는 수 */
export const BOARD_TREE_IGNORED_NAMES = 10;
export const BoardTreeStatus = z.object({
  /** 시작한 커밋 뒤의 커밋 */
  commits: z.int().min(0),
  /** 그 가운데 원격에 없는 것. 받은 원격이 없으면 null */
  unpushed: z.int().min(0).nullable(),
  /** 커밋하지 않은 파일(추적하지 않는 것 포함) */
  changed: z.int().min(0),
  /** 어느 브랜치에도 없는 커밋이 있다 */
  lost: z.boolean(),
  /** git 이 무시하는 빌드 결과(dist 등) — 묻지 않고 함께 지우고, 지웠다고 이름을 적는다. 설치한 패키지(node_modules 등)는 여기에도 없다 */
  built: z.object({
    names: z.array(z.string().max(100)).max(BOARD_TREE_IGNORED_NAMES),
    count: z.int().min(0),
  }),
  /** 지우면 함께 사라지는, git 이 무시하는 것 가운데 다시 만들 수 있는지 모르는 것 */
  ignored: z.object({
    names: z.array(z.string().max(100)).max(BOARD_TREE_IGNORED_NAMES),
    count: z.int().min(0),
    /** 이 목록의 지문 — 사람이 보고 지우기로 한 그 목록인지 지울 때 견준다 */
    key: z.string().max(64),
  }),
});
export type BoardTreeStatus = z.infer<typeof BoardTreeStatus>;
/** 지우지 않은 까닭 — 알 수 없으면(git_failed) 남긴다 */
export const BoardTreeKept = z.enum([
  "in_use",
  "locked",
  "dirty",
  "lost",
  "ignored",
  "nested",
  "branch_changed",
  "not_ours",
  "git_failed",
]);
export type BoardTreeKept = z.infer<typeof BoardTreeKept>;
/** 이 항목의 일을 한 워크트리 — 마지막 것 */
export const BoardTree = z.object({
  branch: z.string(),
  /** removing 은 지울 수 있을 때를 기다리는 것도. kept 는 까닭(reason)이 있어 남긴 것 */
  state: z.enum(["active", "removing", "kept", "removed"]),
  reason: BoardTreeKept.optional(),
  status: BoardTreeStatus.optional(),
  checkedAt: IsoDateTime.optional(),
  /** 러너의 이름 */
  runner: z.string(),
  /** 커밋이 없어 브랜치도 지웠다 */
  branchDeleted: z.boolean(),
  /** 폴더를 두고 목록에서만 뺐다 */
  folderKept: z.boolean(),
  /** 보는 사람이 직접 지울 수 있다(맡긴 사람, 러너의 소유자, 관리자) */
  mayRemove: z.boolean(),
});
export type BoardTree = z.infer<typeof BoardTree>;

export const BoardItemDetail = BoardItemSummary.extend({
  description: z.string(),
  doneMeans: z.string(),
  /** 제목, 설명, 완료 조건이 바뀔 때만 오른다 — 맡기기 전에 본 글이 그대로인지 가른다 */
  contentVersion: z.int().min(1),
  contentUpdatedBy: BoardActor,
  contentUpdatedAt: IsoDateTime,
  /** 물은 글, 결과, 멈춘 까닭 */
  attentionText: z.string().optional(),
  /** 질문이 오기 전에 온 결과 — 답할 때 본다 */
  priorResult: z.string().optional(),
  result: z.string().optional(),
  closeReason: z.string().optional(),
  forced: z.boolean(),
  question: BoardQuestionSet.optional(),
  /** 답은 저장했지만 에이전트를 실행하지 못했다 — 이 묶음의 답을 다시 보낼 수 있다 */
  unsentAnswer: z.object({ questionSetId: Id, askedTo: z.array(Id) }).optional(),
  links: z.array(BoardLink),
  tree: BoardTree.optional(),
  /** 맡은 실행이 아직 시작하지 않았다 — 이때부터 러너의 순서를 기다린다 */
  queuedSince: IsoDateTime.optional(),
  /** 오래된 것이 앞 */
  activities: z.array(BoardActivity),
  /** 싣지 않은 앞의 기록 수 */
  earlierActivities: z.int().min(0),
});
export type BoardItemDetail = z.infer<typeof BoardItemDetail>;

/** 읽은 커밋과 PR 의 수. 넘는 것은 개수로만 안다 */
export const PROJECT_COMMITS_MAX = 20;
export const PROJECT_PRS_MAX = 20;
/** 한 번에 번호로 물어보는, 항목에 연결한 PR 의 수 */
export const PROJECT_PRS_WATCHED = 10;
const ProjectText = z.string().max(300);
export const ProjectPr = z.object({
  number: z.int().min(1),
  title: ProjectText,
  url: z.url({ protocol: /^https$/ }).max(500),
  state: ProjectPrState,
  draft: z.boolean(),
  checks: z.enum(["pass", "fail", "pending", "none"]),
  updatedAt: IsoDateTime,
  /** 병합되거나 닫힌 때 */
  endedAt: IsoDateTime.optional(),
});
export type ProjectPr = z.infer<typeof ProjectPr>;
/**
 * 러너가 읽은 저장소의 지금(현황판 3단계). 경로, 파일 이름, 원격 주소, 오류 원문은 담지 않는다. 글은 모두 남이 쓴 것이다 — 화면은 글자
 * 그대로 보이고 에이전트에게는 인용으로만 준다
 */
export const ProjectStatus = z.object({
  /** 브랜치에 있지 않으면 null */
  branch: ProjectText.nullable(),
  /** 바뀐 파일의 수 — 셀 수 없는 저장소(필터)면 null */
  changed: z.int().min(0).nullable(),
  /** 어느 원격 브랜치에도 없는 커밋 — 원격이 없으면 null. 최근 것부터 */
  unpushed: z
    .object({
      count: z.int().min(0),
      commits: z.array(z.object({ title: ProjectText, at: IsoDateTime })).max(PROJECT_COMMITS_MAX),
      /** commits 에 다 싣지 못했을 때 그 가운데 가장 오래된 것 */
      oldest: z.object({ title: ProjectText, at: IsoDateTime }).optional(),
    })
    .nullable(),
  /** 원격을 마지막으로 받은 때 — unpushed 는 이때를 기준으로 센 것이다 */
  fetchedAt: IsoDateTime.optional(),
});
export type ProjectStatus = z.infer<typeof ProjectStatus>;
/** PR 을 읽지 못한 까닭 */
export const ProjectPrError = z.enum(["gh_missing", "gh_auth", "no_remote", "failed"]);
export type ProjectPrError = z.infer<typeof ProjectPrError>;
/** 프로젝트를 읽지 못한 까닭. offline 과 outdated 는 서버가 안다 */
export const ProjectError = z.enum(["offline", "outdated", "not_git", "missing", "git_missing", "failed"]);
export type ProjectError = z.infer<typeof ProjectError>;

/** 현황판 하나에 연결하는 프로젝트의 수 */
export const BOARD_PROJECTS_MAX = 5;
/** 화면에 싣는 커밋과 열린 PR 의 수 — 나머지는 수로만 */
export const BOARD_PROJECT_COMMITS_SHOWN = 5;
export const BOARD_PROJECT_PRS_SHOWN = 10;
/** 현황을 열었을 때 이보다 오래됐으면 새로 읽는다 */
export const PROJECT_FRESH_MS = 10 * 60_000;
export const BoardProjectTree = z.object({
  branch: z.string(),
  itemId: Id,
  number: z.int().min(1).nullable(),
  assignee: BoardActor.optional(),
  /** 항목의 상태 */
  status: BoardItemStatus,
  attentionReason: BoardAttentionReason.optional(),
  state: z.enum(["active", "removing", "kept"]),
  reason: BoardTreeKept.optional(),
  changed: z.int().min(0).optional(),
});
export type BoardProjectTree = z.infer<typeof BoardProjectTree>;
export const BoardProject = z.object({
  /** 연결의 id */
  id: Id,
  projectId: Id,
  name: z.string(),
  runner: z.string(),
  includePrs: z.boolean(),
  status: ProjectStatus.optional(),
  /** 열린 것만 */
  prs: z.object({ total: z.int().min(0), items: z.array(ProjectPr) }).optional(),
  /** status 를 읽은 때 */
  fetchedAt: IsoDateTime.optional(),
  /** 마지막으로 물은 때 — 실패했어도 */
  triedAt: IsoDateTime.optional(),
  error: ProjectError.optional(),
  prError: ProjectPrError.optional(),
  /** 이 현황판의 항목이 쓰는 워크트리. 다른 채널의 것은 수만 */
  trees: z.array(BoardProjectTree),
  otherTrees: z.int().min(0),
});
export type BoardProject = z.infer<typeof BoardProject>;

export const Board = z.object({
  id: Id,
  channelId: Id,
  /** 맡긴 일의 서브세션이 모이는 세션 */
  conversationId: Id,
  /** 결과와 대기를 이어받는 봇. 없으면 사람이 확인한다 */
  managerAgentId: Id.optional(),
  selfAdd: BoardSelfAdd,
  scan: BoardScan,
  createdAt: IsoDateTime,
});
export type Board = z.infer<typeof Board>;
/** GET /channels/:id/board — 빈 묶음은 싣지 않는다 */
export const BoardView = z.object({
  board: Board.nullable(),
  groups: z.array(z.object({ group: BoardGroup, total: z.int().min(1), items: z.array(BoardItemSummary) })),
  /** 이 사람이 볼 차례인 항목의 수 */
  myTurn: z.int().min(0),
  projects: z.array(BoardProject),
  /** 이 사람이 자기 러너의 프로젝트를 연결할 수 있다 — 관리자가 아니어도 설정을 연다 */
  mayConnect: z.boolean(),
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

/** 여러 채널의 현황의 묶음 — 이 순서로 보인다. others 는 확인이 필요하지만 내 차례가 아닌 것 */
export const BoardOverviewGroup = z.enum(["mine", "in_progress", "waiting", "others"]);
export type BoardOverviewGroup = z.infer<typeof BoardOverviewGroup>;
/** GET /board-items/overview — 읽을 수 있고 보관하지 않은 채널의 것만. 빈 묶음은 싣지 않는다. 나머지는 /overview/:group?cursor= 로 */
export const BoardOverview = z.object({
  groups: z.array(
    z.object({
      group: BoardOverviewGroup,
      total: z.int().min(1),
      items: z.array(BoardItemSummary),
      nextCursor: z.string().optional(),
    }),
  ),
});
export type BoardOverview = z.infer<typeof BoardOverview>;
export const BoardOverviewQuery = z.object({ cursor: z.string().max(300).optional() });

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

/** 새 워크트리에서 할 수 없는 까닭 */
export const BoardTreeUnavailable = z.enum(["not_git", "is_worktree", "offline", "outdated", "full"]);
export type BoardTreeUnavailable = z.infer<typeof BoardTreeUnavailable>;
/** 어디서 할까 — auto 는 프로젝트가 비어 있으면 거기서, 다른 일을 하고 있으면 새 워크트리에서 */
export const BoardPlace = z.enum(["auto", "project", "worktree"]);
export type BoardPlace = z.infer<typeof BoardPlace>;
/** 한 프로젝트에 두는 현황판의 워크트리 */
export const BOARD_TREES_MAX = 5;

/** GET /board-items/:id/brief — 맡기기 전에 보는 것. 글은 에이전트가 받을 그대로다 */
export const BoardItemBrief = z.object({
  brief: z.string(),
  contentVersion: Version,
  updatedBy: BoardActor,
  updatedAt: IsoDateTime,
  /** 보는 사람이 아닌 사람이 쓰거나 고친 적이 있다 — 마지막에 내가 고쳤어도 남의 글이 남아 있을 수 있다 */
  othersWrote: z.boolean(),
  /** 프로젝트의 폴더를 쓸 수 없어 맡겨도 실패하는 에이전트 */
  gone: z.array(z.object({ agentId: Id, issue: z.enum(["not_found", "not_directory", "outside_root"]) })),
  /** 다른 항목을 하고 있어 지금 맡길 수 없는 에이전트와 그 항목의 번호 */
  busy: z.array(z.object({ agentId: Id, number: z.int().min(1).nullable() })),
  /** 에이전트마다 새 워크트리에서 할 수 있는가. 없는 에이전트는 자리를 고르지 않는다(봇, OpenClaw) */
  places: z.array(
    z.object({
      agentId: Id,
      /** 프로젝트의 지금 브랜치 — 읽은 적이 있으면 */
      from: z.string().optional(),
      changed: z.int().min(0).optional(),
      tree: z.discriminatedUnion("ok", [
        z.object({
          ok: z.literal(true),
          branch: z.string(),
          /** 남아 있는 워크트리에서 이어 한다 */
          resumes: z.boolean(),
        }),
        z.object({ ok: z.literal(false), why: BoardTreeUnavailable }),
      ]),
      /** 새 워크트리에서 할 때 맡기는 글의 끝에 붙는 글 */
      note: z.string().optional(),
    }),
  ),
});
export type BoardItemBrief = z.infer<typeof BoardItemBrief>;
// POST /board-items/:id/start
export const BoardItemStartBody = z
  .object({ agentId: Id, contentVersion: Version, place: BoardPlace.default("auto") })
  .strict();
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
    /** 화면에서 본, git 이 무시하는 파일의 목록의 지문 — 워크트리와 함께 지우기로 한 것. 도구에는 없다 */
    treeIgnoredKey: z.string().max(64).optional(),
  })
  .strict();
export type BoardItemCloseBody = z.infer<typeof BoardItemCloseBody>;
// POST /board-items/:id/tree/remove — 남은 워크트리를 직접 지운다
export const BoardTreeRemoveBody = z.object({ ignoredKey: z.string().max(64).nullable() }).strict();
// POST /board-items/:id/reopen
export const BoardItemReopenBody = z.object({ version: Version }).strict();
// POST /board-items/:id/wait — 대기 중으로. wakeAt 이 없으면 BOARD_WAIT_DEFAULT_DAYS 뒤 오전 9시
export const BoardItemWaitBody = z
  .object({
    version: Version,
    waitingOn: z.string().trim().min(1).max(BOARD_LIMITS.waitingOnMax),
    wakeAt: IsoDateTime.optional(),
  })
  .strict();
export type BoardItemWaitBody = z.infer<typeof BoardItemWaitBody>;
/** POST /board-items/:id/accept — 제안을 예정으로 */
export const BoardItemAcceptBody = BoardItemReopenBody;
// POST /board-items/:id/read — 어디까지 봤나(기록의 seq)
export const BoardItemReadBody = z.object({ seq: Version }).strict();
// PATCH /boards/:id
export const BoardPatchBody = z
  .object({
    managerAgentId: Id.nullable().optional(),
    selfAdd: BoardSelfAdd.optional(),
    scan: BoardScan.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: "변경할 값이 없습니다" });
export type BoardPatchBody = z.infer<typeof BoardPatchBody>;
/** GET /boards/:id/settings — 설정 창을 열 때만 받는다 */
export const BoardSettings = z.object({
  /** 옛 버전이라 못 하는 에이전트. board 는 현황판을 아예 쓰지 못하고, selfAdd 는 스스로 추가하지 못한다 */
  outdated: z.array(
    z.object({
      agentId: Id,
      lacks: z.enum(["board", "selfAdd"]),
      via: z.enum(["runner", "gateway"]),
      /** 러너나 Gateway 의 이름 */
      name: z.string(),
    }),
  ),
  /** 이 사람이 연결할 수 있는 자기 러너의 프로젝트. 이 채널의 에이전트가 쓰는 것이 먼저 */
  connectable: z.array(z.object({ projectId: Id, name: z.string(), runner: z.string() })),
});
export type BoardSettings = z.infer<typeof BoardSettings>;
// POST /boards/:id/projects — 이미 연결했으면 PR 을 읽을지만 바꾼다
export const BoardProjectBody = z.strictObject({ projectId: Id, includePrs: z.boolean() });
export type BoardProjectBody = z.infer<typeof BoardProjectBody>;
/** POST /boards/:id/refresh — auto 면 오래된 것만(PROJECT_FRESH_MS) */
export const BoardRefreshBody = z.strictObject({ auto: z.boolean().default(false) });

/** 에이전트가 묻는 질문 — 선택지의 id 는 서버가 짓는다 */
export const BoardQuestionInput = z.strictObject({
  prompt: z.string().trim().min(1).max(BOARD_LIMITS.promptMax),
  options: z
    .array(
      z.strictObject({
        label: z.string().trim().min(1).max(BOARD_LIMITS.optionLabelMax),
        detail: z.string().trim().max(BOARD_LIMITS.optionDetailMax).optional(),
        recommended: z.boolean().optional(),
      }),
    )
    .min(BOARD_LIMITS.optionsMin)
    .max(BOARD_LIMITS.optionsMax),
});
export type BoardQuestionInput = z.infer<typeof BoardQuestionInput>;
// POST /board-questions/:id/answer — 모든 질문의 답을 한 번에
export const BoardAnswer = z
  .strictObject({
    questionId: z.string().max(20),
    optionId: z.string().max(20).optional(),
    text: z.string().trim().min(1).max(BOARD_LIMITS.answerMax).optional(),
  })
  .refine((a) => (a.optionId === undefined) !== (a.text === undefined), {
    message: "선택지와 직접 입력 가운데 하나로 답하세요",
  });
export type BoardAnswer = z.infer<typeof BoardAnswer>;
export const BoardAnswerBody = z
  .object({ answers: z.array(BoardAnswer).min(1).max(BOARD_LIMITS.questionsMax) })
  .strict();
export type BoardAnswerBody = z.infer<typeof BoardAnswerBody>;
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
  z.object({ kind: z.literal("question") }),
  z.object({ kind: z.literal("waiting"), waitingOn: z.string() }),
  /** 연결한 프로젝트의 열린 PR */
  z.object({ kind: z.literal("pr"), number: z.int() }),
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

/**
 * 새 워크트리에서 할 때 맡기는 글의 끝에 붙는다. 커밋하지 않으면 결과가 브랜치에 남지 않고 워크트리도 지우지 못한다
 */
export const boardTreeNote = (branch: string): string =>
  `이 일은 새 워크트리(브랜치 ${branch})에서 합니다. 바꾼 것은 이 브랜치에 커밋하고, push와 병합은 하지 마세요.`;

/**
 * 스스로 추가해도 되는 채널에서 턴마다 싣는 줄. 고치려면 여기 한 곳만 — 언제 올리는지가 이 글로 정해진다. 도구의 칸을 모르는 옛 러너와
 * 플러그인에는 서버가 싣지 않는다
 */
export const boardSelfAddFact = (mode: Exclude<BoardSelfAdd, "off">): string =>
  "현황: 이 채널에는 일의 목록(현황판)이 있습니다. 이번 일을 마치면서 하지 않고 남긴 결과물이나 사람이 정해야 할 것이 분명히 있으면, " +
  `답하기 전에 create_board_items 를 onOwnInitiative: true 로 한 번 불러 남기세요(${BOARD_SELF_ADD_LIMITS.perRun}개까지, ${
    mode === "suggest" ? "제안이 되고 사람이 받아야 항목이 됩니다" : "바로 항목이 됩니다"
  }). ` +
  // 진짜 모델이 남은 일을 찾고도 답에만 적었다(2026-12-29)
  "답에 아직 남았다거나 다른 사람이 해야 한다고 적을 일이 바로 그것입니다. 답에만 적지 마세요. " +
  "그런 일이 없는 때가 대부분입니다. 방금 끝낸 일, 하던 일의 다음 순서, 잡담이나 짧은 질문에서 나온 것은 남기지 마세요. " +
  "사람이 추가해 달라고 한 것은 onOwnInitiative 없이 추가하세요.";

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

const PR_URL = /^https:\/\/([^/@:?#]+)\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/;
/** PR 의 주소를 하나로 맞춘다 — 뒤에 붙은 /files 나 #… 을 걷는다. PR 이 아니면 undefined */
export function prOfUrl(url: string): { key: string; repo: string; number: number } | undefined {
  const m = PR_URL.exec(url);
  if (!m) return undefined;
  const repo = `${m[1]}/${m[2]}`.toLowerCase();
  return { key: `${repo}/${Number(m[3])}`, repo, number: Number(m[3]) };
}
