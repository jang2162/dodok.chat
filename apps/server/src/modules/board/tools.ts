import {
  type AnyExternalControlTool,
  BoardCommentBody,
  BoardItemCloseBody,
  BoardItemPatchBody,
  BoardItemReopenBody,
  type BoardItemsQuery,
  BoardItemWaitBody,
} from "@dodok/shared";
import type { z } from "zod";
import { apiError } from "../../http/errors";
import { parsePayload } from "../../http/validate";
import {
  type AddAs,
  addComment,
  addItems,
  type BoardCaller,
  type BoardDeps,
  closeItem,
  editItem,
  reopenItem,
  waitItem,
} from "./service";
import { type BoardItem, boardOfChannel, itemDetail, listItems, readableItem, toBoard } from "./store";

/**
 * 바깥 `/mcp` 의 현황판 도구(현황판 스펙 5.7) — 화면과 같은 함수를 부른다. 맡기기와 강제로 닫기는 받지 않는다: 에이전트가 받을 글을 사람이
 * 읽고 정하는 일이다. 읽을 수 있는 채널인지는 부르는 쪽(control/handlers.ts)과 `caller.reader` 가 본다
 */
type InputOf<N extends AnyExternalControlTool["name"]> = z.output<
  Extract<AnyExternalControlTool, { name: N }>["input"]
>;

export async function listBoardItems(
  deps: BoardDeps,
  caller: BoardCaller,
  { channelId, ...q }: Pick<BoardItemsQuery, "group" | "q" | "cursor" | "limit"> & { channelId: string },
) {
  const board = await boardOfChannel(deps.db, channelId);
  if (!board) return { board: null };
  return { board: toBoard(board), ...(await listItems(deps.db, board, caller.userId, q)) };
}

export async function getBoardItem(deps: BoardDeps, caller: BoardCaller, itemId: string) {
  return itemDetail(deps.db, await readableItem(deps.db, caller.reader, itemId), caller.userId);
}

export async function createBoardItems(
  deps: BoardDeps,
  caller: BoardCaller,
  { channelId, items }: InputOf<"create_board_items">,
  as: AddAs = {},
) {
  const board = await boardOfChannel(deps.db, channelId);
  if (!board)
    throw apiError("NOT_FOUND", "이 채널에는 현황판이 없습니다. 관리자가 화면에서 만들 수 있습니다");
  const made = await addItems(deps, caller, board.id, items, as);
  return { items: made.map(brief) };
}
export const brief = ({ id, number, title, status }: BoardItem) => ({ id, number, title, status });

export async function updateBoardItem(
  deps: BoardDeps,
  caller: BoardCaller,
  { itemId, action, ...fields }: InputOf<"update_board_item">,
) {
  // 동작에 없는 칸은 버리지 않고 거절한다 — 모델이 「바꿨다」고 믿지 않게
  const item =
    action === "edit"
      ? await editItem(deps, caller, itemId, parsePayload(BoardItemPatchBody, { ...fields }))
      : action === "comment"
        ? await addComment(deps, caller, itemId, parsePayload(BoardCommentBody, fields).text)
        : action === "close"
          ? await closeItem(deps, caller, itemId, parsePayload(BoardItemCloseBody, fields))
          : action === "wait"
            ? await waitItem(deps, caller, itemId, parsePayload(BoardItemWaitBody, fields))
            : await reopenItem(deps, caller, itemId, parsePayload(BoardItemReopenBody, fields).version);
  return itemDetail(deps.db, item, caller.userId);
}
