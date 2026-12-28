import type { AgentBoardToolName, AnyAgentBoardTool } from "@dodok/shared";
import type { z } from "zod";
import { apiError } from "../../http/errors";
import { askQuestions } from "./questions";
import type { BoardCaller, BoardDeps } from "./service";
import { itemDetail, itemNotFound, readableItem } from "./store";
import { createBoardItems, listBoardItems, updateBoardItem } from "./tools";

/**
 * 채널 안 에이전트의 현황판 도구(현황판 스펙 5.7) — 그 실행이 도는 채널의 현황판만 다룬다. 다른 채널의 항목은 요청한 사람이 읽을 수 있어도 없는
 * 항목과 같다: 시킨 글이 아니라 읽은 글의 지시일 수 있다
 */
export type AgentBoardCaller = BoardCaller & {
  run: NonNullable<BoardCaller["run"]>;
  channelId: string;
  /** 사람 없이 깨어난 담당 봇 — 닫지 못하고, 추가는 제안이 된다 */
  unattended: boolean;
};
type InputOf<N extends AgentBoardToolName> = z.output<Extract<AnyAgentBoardTool, { name: N }>["input"]>;

async function assertHere(deps: BoardDeps, caller: AgentBoardCaller, itemId: string): Promise<void> {
  const item = await readableItem(deps.db, caller.reader, itemId);
  if (item.channelId !== caller.channelId) throw itemNotFound();
}

export const AGENT_BOARD: {
  [N in AgentBoardToolName]: (
    deps: BoardDeps,
    caller: AgentBoardCaller,
    input: InputOf<N>,
  ) => Promise<unknown>;
} = {
  list_board_items: async (deps, caller, input) =>
    listBoardItems(deps, caller, { ...input, channelId: caller.channelId }),
  get_board_item: async (deps, caller, { itemId }) => {
    await assertHere(deps, caller, itemId);
    return itemDetail(deps.db, await readableItem(deps.db, caller.reader, itemId), caller.userId);
  },
  create_board_items: async (deps, caller, { items }) =>
    createBoardItems(
      deps,
      caller,
      {
        channelId: caller.channelId,
        items: items.map((i) => ({ description: "", doneMeans: "", ...i })),
      },
      caller.unattended,
    ),
  update_board_item: async (deps, caller, input) => {
    await assertHere(deps, caller, input.itemId);
    if (caller.unattended && input.action === "close")
      throw apiError("FORBIDDEN", "사람이 요청한 실행에서만 닫을 수 있습니다. 확인한 것을 댓글로 남기세요");
    return updateBoardItem(deps, caller, input);
  },
  ask_board_questions: async (deps, caller, { itemId, intro, askTo, ...input }) => {
    await assertHere(deps, caller, itemId);
    const item = await askQuestions(deps, caller, itemId, {
      ...input,
      ...(intro === undefined ? {} : { intro }),
      ...(askTo === undefined ? {} : { askTo }),
    });
    return itemDetail(deps.db, item, caller.userId);
  },
};
