import {
  BOARD_LIMITS,
  type BoardActor,
  type BoardItemCloseBody,
  type BoardItemCreateBody,
  type BoardItemPatchBody,
  type BoardLeftover,
  type BoardLinkBody,
  findDocumentLinks,
} from "@dodok/shared";
import { and, count, eq, inArray } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { ChannelReader } from "../../auth/channel-access";
import { changed, type Db, one, sole } from "../../db/client";
import { boardItemLinks, boardItems, boards, documents, messages } from "../../db/schema";
import { apiError } from "../../http/errors";
import type { ServerBus } from "../../realtime/bus";
import { oneLine, visibleText } from "../../util/one-line";
import { assertChannelWritable } from "../channels/service";
import { createConversation, getConversation } from "../conversations/store";
import { hydrateSubsession } from "../subsessions/store";
import { workingConversations } from "../subsessions/working";
import { canMove, isClosed, leftoverText } from "./rules";
import {
  type BoardItem,
  type BoardRow,
  boardOfChannel,
  insertActivity,
  itemDetail,
  linksOf,
  type NewActivity,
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
  now?: () => Date;
};
export const nowOf = (deps: Pick<BoardDeps, "now">): Date => (deps.now ?? (() => new Date()))();

/** 요청하는 쪽 — `reader` 는 읽을 수 있는 채널(사람 id, 또는 바깥 도구의 범위), `by` 는 기록에 남는 사람 */
export type BoardCaller = { reader: ChannelReader; by: BoardActor & { type: "user" } };

/** 현황판 세션의 이름 — 맡긴 일의 서브세션이 이 아래에 모인다 */
export const BOARD_SESSION_TITLE = "현황판";

export async function boardChanged(deps: BoardDeps, item: { channelId: string; id?: string }): Promise<void> {
  await deps.bus.emit("board.changed", {
    channelId: item.channelId,
    ...(item.id === undefined ? {} : { itemId: item.id }),
  });
}

/** 저장하고, 기록을 남기고, 알린다 — 항목을 바꾸는 모든 길이 여기로 온다. 구역 안에서 부른다 */
export async function apply(
  deps: BoardDeps,
  item: BoardItem,
  patch: Parameters<typeof updateItem>[2],
  activity: NewActivity,
): Promise<BoardItem> {
  const at = nowOf(deps);
  const next = await deps.db.tx(async (tx) => {
    const row = await updateItem(tx, item, { ...patch, lastActivityAt: at });
    await insertActivity(tx, item.id, activity, at);
    return row;
  });
  await boardChanged(deps, next);
  return next;
}

/** 다시 시작하거나 끝난 항목에 앞의 「확인 필요」가 남지 않게 */
export const SETTLED = { attentionReason: null, attentionText: null, evidenceLostAt: null } as const;

/** 쓰려는 항목 — 못 읽으면 404 가 먼저, 보관한 채널이면 409 */
export async function writableItem(deps: BoardDeps, caller: BoardCaller, itemId: string): Promise<BoardItem> {
  const item = await readableItem(deps.db, caller.reader, itemId);
  await assertChannelWritable(deps.db, item.channelId);
  return item;
}

async function conflict(deps: BoardDeps, item: BoardItem) {
  return apiError("CONFLICT", "다른 곳에서 먼저 변경했습니다", { item: await itemDetail(deps.db, item) });
}

/** 남은 일 — 있으면 닫지 못한다 */
export async function leftoversOf(deps: BoardDeps, item: BoardItem): Promise<BoardLeftover[]> {
  const out: BoardLeftover[] = [];
  const ids = (await linksOf(deps.db, item.id)).flatMap((l) =>
    l.conversationId === null ? [] : [l.conversationId],
  );
  if ((await workingConversations(deps.db, ids)).size > 0) out.push({ kind: "working" });
  for (const id of ids) {
    const c = await getConversation(deps.db, id);
    if (c && c.closedAt === undefined) out.push({ kind: "subsession", title: c.title });
  }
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
    if (channel.kind !== "channel") throw apiError("VALIDATION", "현황판은 채널에만 만들 수 있습니다");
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

export async function addItem(
  deps: BoardDeps,
  caller: BoardCaller,
  boardId: string,
  input: BoardItemCreateBody,
): Promise<BoardItem> {
  return deps.db.section(async () => {
    const { db } = deps;
    const board = await readableBoard(db, caller.reader, boardId);
    await assertChannelWritable(db, board.channelId);
    const title = titleOf(input.title);
    if (input.messageId !== undefined) await assertMessageOf(db, input.messageId, board.channelId);
    const at = nowOf(deps);
    const item = await db.tx(async (tx) => {
      // 번호는 구역 안에서 하나씩 — 같은 번호가 둘이 되지 않는다
      const { number } = await sole(
        tx
          .update(boards)
          .set({ lastNumber: board.lastNumber + 1 })
          .where(eq(boards.id, board.id))
          .returning({ number: boards.lastNumber }),
      );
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
            status: "planned",
            contentUpdatedByType: caller.by.type,
            contentUpdatedById: caller.by.id,
            contentUpdatedAt: at,
            lastActivityAt: at,
            createdAt: at,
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
      await insertActivity(tx, row.id, { kind: "created", by: caller.by }, at);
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
): Promise<BoardItem[]> {
  return deps.db.section(async () =>
    deps.db.tx(async () => {
      const out: BoardItem[] = [];
      for (const input of inputs) out.push(await addItem(deps, caller, boardId, input));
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
    if (input.contentVersion !== item.contentVersion) throw await conflict(deps, item);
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
    return added === 0 ? item : apply(deps, item, {}, { kind: "link_added", by: caller.by });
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
    if (input.version !== item.version) throw await conflict(deps, item);
    if (!canMove("close", item.status)) throw apiError("CONFLICT", "이미 닫힌 항목입니다");
    const leftovers = await leftoversOf(deps, item);
    if (leftovers.length > 0 && !input.force)
      throw apiError("CONFLICT", `남은 일이 있어 닫을 수 없습니다: ${leftoverText(leftovers)}`, {
        leftovers,
      });
    const forced = leftovers.length > 0;
    const isResult = input.status === "done" && !forced;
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
    if (version !== item.version) throw await conflict(deps, item);
    if (!canMove("reopen", item.status)) throw apiError("CONFLICT", "이미 열린 항목입니다");
    return apply(
      deps,
      item,
      {
        ...SETTLED,
        status: "planned",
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
