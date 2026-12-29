import { isChannelLike } from "../../auth/channel-access";
import {
  BOARD_LIMITS,
  type BoardActor,
  type BoardItemCloseBody,
  type BoardItemCreateBody,
  type BoardItemOrigin,
  type BoardPatchBody,
  type BoardItemPatchBody,
  type BoardItemWaitBody,
  type BoardLeftover,
  BOARD_WAIT_DEFAULT_DAYS,
  BOARD_WAIT_MAX_DAYS,
  type BoardAttentionReason,
  type BoardLinkBody,
  findDocumentLinks,
} from "@dodok/shared";
import { and, asc, count, eq, inArray, max, ne, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { ChannelReader } from "../../auth/channel-access";
import { changed, type Db, type DbOrTx, one, sole } from "../../db/client";
import { roleOf } from "../../auth/roles";
import {
  boardItemActivities,
  boardItemLinks,
  boardItemReads,
  boardItems,
  boardQuestions,
  boards,
  boardWakes,
  documents,
  messages,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import type { ServerBus } from "../../realtime/bus";
import { oneLine, visibleText } from "../../util/one-line";
import { getAgent, isAgentActive } from "../agents/service";
import { nextRunAt } from "../automations/schedule";
import { assertChannelWritable, listMembers } from "../channels/service";
import { createConversation, getConversation } from "../conversations/store";
import { getOpsSettings } from "../ops/settings";
import { descendantsOf, hydrateSubsession } from "../subsessions/store";
import { workingConversations } from "../subsessions/working";
import { matchPrs, trustedPrs } from "./pr-links";
import { projectsOf } from "./project-store";
import { canMove, isClosed, leftoverText } from "./rules";
import { nextScan } from "./scan-times";
import { cancelRemoval, closeTrees, type TreeRunners } from "./trees";
import {
  type BoardItem,
  type BoardRow,
  boardById,
  boardOfChannel,
  currentConversation,
  hasLiveWake,
  insertActivity,
  itemDetail,
  linksOf,
  markClosedSeen,
  type NewActivity,
  openQuestion,
  readableBoard,
  readableItem,
  updateItem,
} from "./store";

/** 읽고, 따지고, 쓰는 것이 한 구역이다 — 쓰는 함수가 스스로 잡으므로 부르는 쪽이 잊어도 두 요청이 섞이지 않는다 */
export type BoardDeps = {
  db: Db;
  bus: ServerBus;
  /** 웹 오리진(PUBLIC_URL) — 문서 주소로 추가한 링크를 문서로 잇는다 */
  appOrigin?: string;
  /** 넣어 둔 깨우기를 지금 실행하게 한다 — 이 구역이 저장된 뒤에 돈다(wakes.ts) */
  kick?: () => void;
  /** 러너의 워크트리를 만들고 지우는 길. 없으면 나란히 할 수 없다 */
  trees?: TreeRunners | null;
  /** 지워 달라고 적은 워크트리를 지금 본다 — 이 구역이 저장된 뒤에 돈다(trees.ts) */
  kickTrees?: () => void;
  now?: () => Date;
};
export const nowOf = (deps: Pick<BoardDeps, "now">): Date => (deps.now ?? (() => new Date()))();

/**
 * 요청하는 쪽. `reader` 는 읽을 수 있는 채널(사람 id, 또는 도구의 범위), `by` 는 기록에 남는 이, `userId` 는 권한을 쓰는 사람 — 사람 없이
 * 깨어난 봇이면 없다. `run` 은 채널 안 에이전트의 도구 호출일 때만
 */
export type BoardCaller = {
  reader: ChannelReader;
  by: BoardActor;
  userId: string | null;
  run?: { id: string; rootMessageId: string; conversationId: string };
};

/** 현황판 세션의 이름 — 맡긴 일의 서브세션이 이 아래에 모인다 */
export const BOARD_SESSION_TITLE = "현황판";

export async function boardChanged(deps: BoardDeps, item: { channelId: string; id?: string }): Promise<void> {
  await deps.bus.emit("board.changed", {
    channelId: item.channelId,
    ...(item.id === undefined ? {} : { itemId: item.id }),
  });
}

/**
 * 저장하고, 기록을 남기고, 알린다 — 항목을 바꾸는 모든 길이 여기로 온다. 구역 안에서 부른다. 상태가 바뀌면 앞 상태가 남긴 것도 여기서
 * 거둔다: 아직 실행하지 않은 깨우기와, 질문을 벗어났으면 답하지 않은 묶음
 */
export async function apply(
  deps: BoardDeps,
  item: BoardItem,
  patch: Parameters<typeof updateItem>[2],
  /** null 이면 기록 없이 — 같은 일을 이미 적었다 */
  activity: NewActivity | null,
): Promise<BoardItem> {
  const at = nowOf(deps);
  const next = await deps.db.tx(async (tx) => {
    if (patch.status !== undefined) {
      await tx
        .update(boardWakes)
        .set({ status: "canceled" })
        .where(and(eq(boardWakes.itemId, item.id), eq(boardWakes.status, "scheduled")));
      if (patch.status === "waiting") await markClosedSeen(tx, item.id);
      if (patch.attentionReason !== "question")
        await tx
          .update(boardQuestions)
          .set({ status: "superseded" })
          .where(and(eq(boardQuestions.itemId, item.id), eq(boardQuestions.status, "open")));
    }
    const row = await updateItem(tx, item, { ...patch, lastActivityAt: at });
    if (activity) await insertActivity(tx, item.id, activity, at);
    return row;
  });
  await boardChanged(deps, next);
  return next;
}

/** 다시 시작하거나 끝난 항목에 앞의 「확인 필요」와 「대기 중」이 남지 않게 */
export const SETTLED = {
  attentionReason: null,
  attentionText: null,
  evidenceLostAt: null,
  waitingOn: null,
  wakeAt: null,
  priorResult: null,
} as const;

/**
 * 이 항목을 확인할 사람 — 맡긴 사람, 직접 하는 사람, 항목을 추가한 사람, 현황판을 만든 사람 가운데 지금도 멤버인 첫 사람. 아무도 맡기지 않은
 * 항목에 봇이 묻거나 확인할 때가 되어도 부를 사람이 있게
 */
export async function ownerOf(deps: BoardDeps, item: BoardItem): Promise<string | null> {
  const { db } = deps;
  const board = await boardById(db, item.boardId);
  const made = await one(
    db
      .select({ id: boardItemActivities.actorId })
      .from(boardItemActivities)
      .where(and(eq(boardItemActivities.itemId, item.id), eq(boardItemActivities.actorType, "user")))
      .orderBy(asc(boardItemActivities.seq))
      .limit(1),
  );
  for (const id of [
    item.sponsorUserId,
    item.assigneeType === "user" ? item.assigneeId : null,
    made?.id,
    board.createdBy,
  ])
    if (id && (await roleOf(db, item.workspaceId, id)) !== undefined) return id;
  return null;
}

/** 사람을 부른다 — 「확인 필요」로 옮기고 그 사람에게 알린다. `skip` 은 이미 다른 알림을 받았거나 스스로 한 사람 */
export async function needsYou(
  deps: BoardDeps,
  item: BoardItem,
  over: {
    reason: BoardAttentionReason;
    text: string | null;
    /** 확인할 때가 된 것 — 기다리던 것을 계속 보인다 */
    keepWaitingOn?: boolean;
    /** 알림을 누르면 이 대화 옆에 열린다. 없으면 현황판 세션 */
    conversationId?: string;
    skip?: readonly string[];
    activity?: NewActivity | null;
  },
): Promise<void> {
  if (!canMove("attention", item.status)) return;
  const { reason, text } = over;
  const next = await apply(
    deps,
    item,
    {
      ...SETTLED,
      status: "needs_you",
      attentionReason: reason,
      attentionText: text,
      sponsorUserId: await ownerOf(deps, item),
      ...(over.keepWaitingOn ? { waitingOn: item.waitingOn } : {}),
    },
    over.activity === undefined
      ? { kind: reason, ...(reason === "stalled" && text !== null ? { text } : {}) }
      : over.activity,
  );
  if (next.sponsorUserId === null || over.skip?.includes(next.sponsorUserId)) return;
  await callPerson(deps, next, next.sponsorUserId, over.conversationId);
}
export async function callPerson(
  deps: BoardDeps,
  item: BoardItem,
  userId: string,
  conversationId?: string,
): Promise<void> {
  await deps.bus.emit("board.attention", {
    channelId: item.channelId,
    itemId: item.id,
    number: item.number,
    conversationId: conversationId ?? (await boardById(deps.db, item.boardId)).conversationId,
    userId,
  });
}

/** 쓰려는 항목 — 못 읽으면 404 가 먼저, 보관한 채널이면 409 */
export async function writableItem(deps: BoardDeps, caller: BoardCaller, itemId: string): Promise<BoardItem> {
  const item = await readableItem(deps.db, caller.reader, itemId);
  await assertChannelWritable(deps.db, item.channelId);
  return item;
}

export async function conflict(
  deps: BoardDeps,
  caller: BoardCaller,
  item: BoardItem,
  message = "다른 곳에서 먼저 변경했습니다",
) {
  return apiError("CONFLICT", message, { item: await itemDetail(deps.db, item, caller.userId) });
}

/** 남은 일 — 있으면 닫지 못한다. 부른 실행이 이 항목 때문에 깨어난 것이면 자기 자신은 세지 않는다 */
export async function leftoversOf(
  deps: BoardDeps,
  item: BoardItem,
  caller?: BoardCaller,
): Promise<BoardLeftover[]> {
  const out: BoardLeftover[] = [];
  const links = await linksOf(deps.db, item.id);
  const ids = links.flatMap((l) => (l.conversationId === null ? [] : [l.conversationId]));
  if (
    (await workingConversations(deps.db, ids)).size > 0 ||
    (await hasLiveWake(deps.db, item.id, caller?.run?.rootMessageId))
  )
    out.push({ kind: "working" });
  for (const id of ids) {
    const c = await getConversation(deps.db, id);
    if (c && c.closedAt === undefined) out.push({ kind: "subsession", title: c.title });
  }
  if (await openQuestion(deps.db, item.id)) out.push({ kind: "question" });
  if (item.status === "waiting") out.push({ kind: "waiting", waitingOn: item.waitingOn ?? "" });
  for (const pr of (await trustedPrs(deps.db, item.boardId, links)).values())
    if (pr.state === "open") out.push({ kind: "pr", number: pr.number });
  return out;
}

const titleOf = (raw: string): string => {
  const title = oneLine(raw, BOARD_LIMITS.titleMax);
  if (title === "") throw apiError("VALIDATION", "제목을 입력하세요");
  return title;
};

/** 채널에 현황판을 만든다 — 맡긴 일이 모일 세션도 함께. 일반 채널에만 둔다. 읽기와 역할은 부르는 쪽이 봤다 */
export async function createBoard(deps: BoardDeps, channelId: string, userId: string): Promise<BoardRow> {
  return deps.db.section(async () => {
    const channel = await assertChannelWritable(deps.db, channelId);
    if (!isChannelLike(channel)) throw apiError("VALIDATION", "현황판은 채널에만 만들 수 있습니다");
    if (await boardOfChannel(deps.db, channelId)) throw apiError("CONFLICT", "이미 현황판이 있습니다");
    const board = await deps.db.tx(async (tx) => {
      const session = await openBoardSession(deps, channelId, userId);
      return sole(
        tx
          .insert(boards)
          .values({
            id: uuidv7(),
            channelId,
            conversationId: session,
            createdBy: userId,
            createdAt: nowOf(deps),
          })
          .returning(),
      );
    });
    await announceSession(deps, board.conversationId);
    await boardChanged(deps, { channelId });
    return board;
  });
}

export async function openBoardSession(deps: BoardDeps, channelId: string, userId: string): Promise<string> {
  const session = await createConversation(deps.db, {
    channelId,
    title: BOARD_SESSION_TITLE,
    titleSource: "user",
    createdBy: { type: "user", id: userId },
    createdAt: nowOf(deps),
  });
  return session.id;
}
export async function announceSession(deps: BoardDeps, conversationId: string): Promise<void> {
  const conversation = await getConversation(deps.db, conversationId);
  if (conversation) await deps.bus.emit("conversation.created", { conversation });
}

/** 번호는 구역 안에서 하나씩 — 같은 번호가 둘이 되지 않는다 */
async function nextNumber(db: DbOrTx, boardId: string): Promise<number> {
  const { lastNumber } = await boardById(db, boardId);
  await db
    .update(boards)
    .set({ lastNumber: lastNumber + 1 })
    .where(eq(boards.id, boardId));
  return lastNumber + 1;
}

export type AddAs = { suggested?: boolean; origin?: { kind: BoardItemOrigin; runId: string } };

export async function addItem(
  deps: BoardDeps,
  caller: BoardCaller,
  boardId: string,
  input: BoardItemCreateBody,
  /** 제안으로 — 번호가 없고, 사람이 받아들일 때 받는다. `origin` 은 시키지 않았는데 올린 것 */
  { suggested = false, origin }: AddAs = {},
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const { db } = deps;
    const board = await readableBoard(db, caller.reader, boardId);
    await assertChannelWritable(db, board.channelId);
    const title = titleOf(input.title);
    if (input.messageId !== undefined) await assertMessageOf(db, input.messageId, board.channelId);
    const at = nowOf(deps);
    const item = await db.tx(async (tx) => {
      const number = suggested ? null : await nextNumber(tx, board.id);
      const row = await sole(
        tx
          .insert(boardItems)
          .values({
            id: uuidv7(),
            boardId: board.id,
            number,
            title,
            description: visibleText(input.description).trim(),
            doneMeans: visibleText(input.doneMeans).trim(),
            status: suggested ? "suggested" : "planned",
            contentUpdatedByType: caller.by.type,
            contentUpdatedById: caller.by.id,
            contentUpdatedAt: at,
            lastActivityAt: at,
            createdAt: at,
            ...(origin === undefined
              ? {}
              : { origin: origin.kind, originAgentId: caller.by.id, originRunId: origin.runId }),
          })
          .returning(),
      );
      if (input.messageId !== undefined)
        await tx.insert(boardItemLinks).values({
          id: uuidv7(),
          itemId: row.id,
          kind: "message",
          messageId: input.messageId,
          createdAt: at,
        });
      await insertActivity(tx, row.id, { kind: suggested ? "suggested" : "created", by: caller.by }, at);
      return { ...row, channelId: board.channelId };
    });
    await boardChanged(deps, item);
    return item;
  });
}

/** 여러 개를 한 번에 — 하나라도 안 되면 모두 없던 일이 된다 */
export async function addItems(
  deps: BoardDeps,
  caller: BoardCaller,
  boardId: string,
  inputs: readonly BoardItemCreateBody[],
  as: AddAs = {},
): Promise<BoardItem[]> {
  return deps.db.section(async () =>
    deps.db.tx(async () => {
      const out: BoardItem[] = [];
      for (const input of inputs) out.push(await addItem(deps, caller, boardId, input, as));
      return out;
    }),
  );
}

/** 다른 채널의 메시지는 없는 메시지와 같다 */
async function assertMessageOf(db: Db, messageId: string, channelId: string): Promise<void> {
  const row = await one(
    db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, messageId), eq(messages.channelId, channelId))),
  );
  if (!row) throw apiError("NOT_FOUND", "메시지를 찾을 수 없습니다");
}

/** 글을 고치거나 직접 하기로 한다. 읽은 글(contentVersion)이 그대로일 때만 */
export async function editItem(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  input: BoardItemPatchBody,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    let item = await writableItem(deps, caller, itemId);
    if (input.contentVersion !== item.contentVersion) throw await conflict(deps, caller, item);
    const title = input.title === undefined ? item.title : titleOf(input.title);
    const description =
      input.description === undefined ? item.description : visibleText(input.description).trim();
    const doneMeans = input.doneMeans === undefined ? item.doneMeans : visibleText(input.doneMeans).trim();
    const edited = title !== item.title || description !== item.description || doneMeans !== item.doneMeans;
    if (edited) {
      if (isClosed(item.status)) throw apiError("CONFLICT", "닫힌 항목입니다. 다시 연 뒤 수정하세요");
      const renamed = title !== item.title;
      item = await apply(
        deps,
        item,
        {
          title,
          description,
          doneMeans,
          contentVersion: item.contentVersion + 1,
          contentUpdatedByType: caller.by.type,
          contentUpdatedById: caller.by.id,
          contentUpdatedAt: nowOf(deps),
        },
        { kind: "edited", by: caller.by },
      );
      if (renamed) await refreshSubsessions(deps, item.id);
    }
    if (input.status === "in_progress") {
      if (!canMove("take", item.status)) throw apiError("CONFLICT", "이미 진행 중이거나 닫힌 항목입니다");
      if ((await leftoversOf(deps, item)).some((l) => l.kind === "working"))
        throw apiError("CONFLICT", "에이전트가 실행 중입니다. 먼저 서브세션에서 중지하세요");
      item = await apply(
        deps,
        item,
        {
          ...SETTLED,
          status: "in_progress",
          assigneeType: "user",
          assigneeId: caller.by.id,
          sponsorUserId: null,
        },
        { kind: "taken", by: caller.by },
      );
    }
    return item;
  });
}

/** 서브세션 머리의 항목 링크가 새 제목을 보이게 */
export async function refreshSubsessions(deps: BoardDeps, itemId: string): Promise<void> {
  for (const link of await linksOf(deps.db, itemId)) {
    const c = link.conversationId === null ? undefined : await getConversation(deps.db, link.conversationId);
    if (c) await deps.bus.emit("conversation.updated", { conversation: await hydrateSubsession(deps.db, c) });
  }
}

export async function addComment(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  text: string,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    return apply(deps, item, {}, { kind: "comment", by: caller.by, text });
  });
}

/** 같은 채널의 문서 주소면 문서로, 아니면 주소로. 서버가 주소를 열어 보지 않는다 */
export async function addLink(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  input: BoardLinkBody,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const { db } = deps;
    const item = await writableItem(deps, caller, itemId);
    const n = await one(
      db.select({ n: count() }).from(boardItemLinks).where(eq(boardItemLinks.itemId, item.id)),
    );
    if ((n?.n ?? 0) >= BOARD_LIMITS.linksMax)
      throw apiError("VALIDATION", `링크는 ${BOARD_LIMITS.linksMax}개까지 추가할 수 있습니다`);
    const [documentId] = deps.appOrigin === undefined ? [] : findDocumentLinks(input.url, deps.appOrigin);
    const own =
      documentId === undefined
        ? undefined
        : await one(
            db
              .select({ id: documents.id })
              .from(documents)
              .where(and(eq(documents.id, documentId), eq(documents.channelId, item.channelId))),
          );
    const title = oneLine(input.title ?? "", BOARD_LIMITS.linkTitleMax);
    const added = await changed(
      db
        .insert(boardItemLinks)
        .values({
          id: uuidv7(),
          itemId: item.id,
          createdAt: nowOf(deps),
          ...(own
            ? { kind: "document" as const, documentId: own.id }
            : { kind: "url" as const, url: input.url, title: title === "" ? null : title }),
        })
        .onConflictDoNothing(),
    );
    if (added === 0) return item;
    // 이미 읽은 PR 이면 상태를 바로 안다. 지금 병합돼 있던 것은 기다리던 때가 아니다
    await matchPrs(db, item.boardId, { wake: false, now: nowOf(deps) });
    return apply(deps, item, {}, { kind: "link_added", by: caller.by });
  });
}

/** 서브세션 연결은 지우지 않는다 — 맡긴 일을 잃어버린다 */
export async function removeLink(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  linkId: string,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    const removed = await changed(
      deps.db
        .delete(boardItemLinks)
        .where(
          and(
            eq(boardItemLinks.id, linkId),
            eq(boardItemLinks.itemId, item.id),
            inArray(boardItemLinks.kind, ["url", "document", "message"]),
          ),
        ),
    );
    if (removed === 0) throw apiError("NOT_FOUND", "링크를 찾을 수 없습니다");
    return apply(deps, item, {}, { kind: "link_removed", by: caller.by });
  });
}

/** 닫기 — 남은 일이 있으면 막는다. 강제로 닫아도 실행 중인 일은 멈추지 않는다 */
export async function closeItem(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  input: BoardItemCloseBody,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    if (input.version !== item.version) throw await conflict(deps, caller, item);
    if (!canMove("close", item.status)) throw apiError("CONFLICT", "이미 닫힌 항목입니다");
    const leftovers = await leftoversOf(deps, item, caller);
    if (leftovers.length > 0 && !input.force)
      throw apiError("CONFLICT", `남은 일이 있어 닫을 수 없습니다: ${leftoverText(leftovers)}`, {
        leftovers,
      });
    const forced = leftovers.length > 0;
    const isResult = input.status === "done" && !forced;
    await closeTrees(
      deps,
      item,
      input.treeIgnoredKey ?? null,
      caller.by.type === "user" ? caller.userId : null,
    );
    return apply(
      deps,
      item,
      {
        ...SETTLED,
        status: input.status,
        result: isResult ? input.text : null,
        closeReason: isResult ? null : input.text,
        forced,
        closedAt: nowOf(deps),
      },
      { kind: input.status, by: caller.by, text: input.text, forced },
    );
  });
}

/** 다시 열기 — 예정으로 돌아간다. 앞의 결과와 담당은 기록에 남는다 */
export async function reopenItem(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  version: number,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    if (version !== item.version) throw await conflict(deps, caller, item);
    if (!canMove("reopen", item.status)) throw apiError("CONFLICT", "이미 열린 항목입니다");
    await cancelRemoval(deps, item.id);
    return apply(
      deps,
      item,
      {
        ...SETTLED,
        status: "planned",
        // 제거한 제안을 다시 열면 이때 번호를 받는다
        number: item.number ?? (await nextNumber(deps.db, item.boardId)),
        assigneeType: null,
        assigneeId: null,
        sponsorUserId: null,
        result: null,
        closeReason: null,
        forced: false,
        closedAt: null,
      },
      { kind: "reopened", by: caller.by },
    );
  });
}

/** 제안을 예정으로 — 이때 번호를 준다 */
export async function acceptItem(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  version: number,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    if (version !== item.version) throw await conflict(deps, caller, item);
    if (!canMove("accept", item.status)) throw apiError("CONFLICT", "이미 처리한 제안입니다");
    return apply(
      deps,
      item,
      { ...SETTLED, status: "planned", number: await nextNumber(deps.db, item.boardId) },
      { kind: "accepted", by: caller.by },
    );
  });
}

const DAY_MS = 24 * 60 * 60_000;
/** 며칠 뒤의 오전 9시 — 조직의 시간대로 */
async function defaultWakeAt(deps: BoardDeps, workspaceId: string): Promise<Date> {
  const { timeZone } = await getOpsSettings(deps.db, workspaceId);
  const now = nowOf(deps);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" });
  const [hour = 0, minute = 0] = clock.format(now).split(":").map(Number);
  const midnight = now.getTime() - (hour * 60 + minute) * 60_000 + BOARD_WAIT_DEFAULT_DAYS * DAY_MS;
  return nextRunAt({ repeat: "daily", time: "09:00" }, timeZone, new Date(midnight));
}

/** 부른 실행이 이 항목을 맡은 서브세션 안인가 — 자기가 돌고 있어 「실행 중」 인 것은 막을 까닭이 아니다 */
async function isOwnWork(deps: BoardDeps, item: BoardItem, caller: BoardCaller): Promise<boolean> {
  const current = currentConversation(await linksOf(deps.db, item.id));
  if (caller.run === undefined || current === undefined) return false;
  const at = caller.run.conversationId;
  return at === current || (await descendantsOf(deps.db, current)).some((c) => c.id === at);
}

/** 대기 중으로 — 기다리는 것과 다시 확인할 때를 함께 적고, 깨우기를 같은 구역에서 넣는다 */
export async function waitItem(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  input: BoardItemWaitBody,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    if (input.version !== item.version) throw await conflict(deps, caller, item);
    if (!canMove("wait", item.status))
      throw apiError(
        "CONFLICT",
        isClosed(item.status) ? "닫힌 항목입니다. 다시 연 뒤 변경하세요" : "먼저 예정에 추가하세요",
      );
    if (
      (await leftoversOf(deps, item, caller)).some((l) => l.kind === "working") &&
      !(await isOwnWork(deps, item, caller))
    )
      throw apiError("CONFLICT", "에이전트가 실행 중입니다. 먼저 서브세션에서 중지하세요");
    const waitingOn = oneLine(input.waitingOn, BOARD_LIMITS.waitingOnMax);
    if (waitingOn === "") throw apiError("VALIDATION", "기다리는 것을 입력하세요");
    const now = nowOf(deps);
    const wakeAt =
      input.wakeAt === undefined ? await defaultWakeAt(deps, item.workspaceId) : new Date(input.wakeAt);
    if (wakeAt <= now) throw apiError("VALIDATION", "다시 확인할 때는 지금보다 뒤여야 합니다");
    if (wakeAt.getTime() - now.getTime() > BOARD_WAIT_MAX_DAYS * DAY_MS)
      throw apiError("VALIDATION", "다시 확인할 때는 1년 안이어야 합니다");
    const next = await apply(
      deps,
      item,
      {
        ...SETTLED,
        status: "waiting",
        waitingOn,
        wakeAt,
        sponsorUserId: (await ownerOf(deps, item)) ?? caller.userId,
      },
      { kind: "waiting", by: caller.by, text: waitingOn },
    );
    await insertWake(deps, next, { kind: "due", dueAt: wakeAt });
    return next;
  });
}

/** 깨우기 한 줄을 넣는다 — 상태를 바꾸는 구역 안에서, 상태를 바꾼 뒤에(apply 가 앞의 것을 거둔다) */
export async function insertWake(
  deps: BoardDeps,
  item: BoardItem,
  wake: Pick<typeof boardWakes.$inferInsert, "kind" | "conversationId" | "questionId"> & { dueAt?: Date },
): Promise<void> {
  const now = nowOf(deps);
  await deps.db.insert(boardWakes).values({
    id: uuidv7(),
    boardId: item.boardId,
    itemId: item.id,
    status: "scheduled",
    createdAt: now,
    ...wake,
    dueAt: wake.dueAt ?? now,
  });
  if (wake.kind !== "due") deps.kick?.();
}

/** 이 사람이 항목의 기록을 어디까지 봤나 */
export async function readItem(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
  seq: number,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const item = await readableItem(deps.db, caller.reader, itemId);
    const last = await one(
      deps.db
        .select({ seq: max(boardItemActivities.seq) })
        .from(boardItemActivities)
        .where(eq(boardItemActivities.itemId, item.id)),
    );
    if (caller.userId !== null)
      await deps.db
        .insert(boardItemReads)
        .values({ userId: caller.userId, itemId: item.id, seq: Math.min(seq, last?.seq ?? 0) })
        .onConflictDoUpdate({
          target: [boardItemReads.workspaceId, boardItemReads.userId, boardItemReads.itemId],
          set: { seq: sql`greatest(${boardItemReads.seq}, excluded.last_read_activity_seq)` },
        });
    return item;
  });
}

/** 담당 봇 — 이 채널의 켜진 에이전트 하나. 봇 하나는 현황판 하나만 맡는다. 관리자인지는 부르는 쪽이 봤다 */
/** 현황판의 설정 — 준 것만 바꾼다. 역할은 부르는 쪽이 봤다 */
export async function patchBoard(
  deps: BoardDeps,
  caller: BoardCaller,
  boardId: string,
  { managerAgentId, selfAdd, scan }: BoardPatchBody,
): Promise<BoardRow> {
  return deps.db.section(async () => {
    const { db } = deps;
    const board = await readableBoard(db, caller.reader, boardId);
    await assertChannelWritable(db, board.channelId);
    if (managerAgentId != null) await assertManager(deps, board, managerAgentId);
    const manager = managerAgentId === undefined ? board.managerAgentId : managerAgentId;
    if (scan !== undefined && scan !== "off") {
      if (manager === null) throw apiError("VALIDATION", "담당 봇을 정해야 둘러보기를 켤 수 있습니다");
      if ((await projectsOf(db, board.id)).length === 0)
        throw apiError("VALIDATION", "프로젝트를 연결해야 둘러보기를 켤 수 있습니다");
    }
    // 담당 봇이 없으면 둘러볼 봇도 없다
    const nextScanning = manager === null ? "off" : scan;
    const zone = async () => (await getOpsSettings(db, board.workspaceId)).timeZone;
    const changes = {
      ...(managerAgentId === undefined ? {} : { managerAgentId }),
      ...(selfAdd === undefined ? {} : { selfAdd }),
      ...(nextScanning === undefined || nextScanning === board.scan
        ? {}
        : {
            scan: nextScanning,
            nextScanAt: nextScan(nextScanning, await zone(), nowOf(deps)),
            ...(nextScanning === "off" ? { scanSeen: [] } : {}),
          }),
    };
    if (Object.keys(changes).length === 0) return board;
    const next = await sole(db.update(boards).set(changes).where(eq(boards.id, board.id)).returning());
    await boardChanged(deps, { channelId: board.channelId });
    return next;
  });
}
export const setManager = (
  deps: BoardDeps,
  caller: BoardCaller,
  boardId: string,
  managerAgentId: string | null,
): Promise<BoardRow> => patchBoard(deps, caller, boardId, { managerAgentId });

async function assertManager(deps: BoardDeps, board: BoardRow, agentId: string): Promise<void> {
  const { db } = deps;
  const agent = await getAgent(db, agentId);
  const here = (await listMembers(db, board.channelId)).some(
    (m) => m.memberType === "agent" && m.memberId === agentId,
  );
  if (!agent || !here) throw apiError("VALIDATION", "이 채널의 에이전트만 담당 봇이 될 수 있습니다");
  if (!isAgentActive(agent)) throw apiError("VALIDATION", "꺼져 있는 에이전트입니다");
  const other = await one(
    db
      .select({ id: boards.id })
      .from(boards)
      .where(and(eq(boards.managerAgentId, agentId), ne(boards.id, board.id))),
  );
  if (other) throw apiError("CONFLICT", "이미 다른 채널의 현황판을 담당하는 에이전트입니다");
}
