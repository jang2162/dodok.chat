import { isChannelLike } from "../../auth/channel-access";
import { type AgentBoardToolName, type AnyAgentBoardTool, BOARD_LIMITS, roleAtLeast } from "@dodok/shared";
import type { z } from "zod";
import { and, eq, gte } from "drizzle-orm";
import { one } from "../../db/client";
import { messages, runs } from "../../db/schema";
import { createSystemMessage } from "../messages/service";
import { getRun } from "../runs/store";
import { roleOf } from "../../auth/roles";
import { apiError } from "../../http/errors";
import { oneLine } from "../../util/one-line";
import { assertChannelWritable } from "../channels/service";
import { askQuestions } from "./questions";
import { addOwn } from "./self-add";
import { type BoardCaller, type BoardDeps, createBoard } from "./service";
import { boardOfChannel, itemDetail, itemNotFound, readableItem } from "./store";
import { brief, createBoardItems, listBoardItems, updateBoardItem } from "./tools";

/**
 * 채널 안 에이전트의 현황판 도구(현황판 스펙 5.7) — 그 실행이 도는 채널의 현황판만 다룬다. 다른 채널의 항목은 요청한 사람이 읽을 수 있어도 없는
 * 항목과 같다: 시킨 글이 아니라 읽은 글의 지시일 수 있다
 */
export type AgentBoardCaller = BoardCaller & {
  run: NonNullable<BoardCaller["run"]>;
  channelId: string;
  /** 사람 없이 깨어난 담당 봇 — 닫지 못하고, 추가는 제안이 된다 */
  unattended: boolean;
  /** 둘러보기로 깨어났다 */
  scan: boolean;
};
type InputOf<N extends AgentBoardToolName> = z.output<Extract<AnyAgentBoardTool, { name: N }>["input"]>;

async function assertHere(deps: BoardDeps, caller: AgentBoardCaller, itemId: string): Promise<void> {
  const item = await readableItem(deps.db, caller.reader, itemId);
  if (item.channelId !== caller.channelId) throw itemNotFound();
}

async function assertMayCreateBoard(deps: BoardDeps, channelId: string, userId: string): Promise<void> {
  const channel = await assertChannelWritable(deps.db, channelId);
  if (!isChannelLike(channel)) throw apiError("VALIDATION", "현황판은 채널에만 만들 수 있습니다");
  if (!roleAtLeast(await roleOf(deps.db, channel.workspaceId, userId), "admin"))
    throw apiError(
      "NOT_FOUND",
      "이 채널에는 현황판이 없고, 관리자만 만들 수 있습니다. 요청한 사람에게 관리자가 현황판을 만든 뒤 다시 요청하라고 알리세요",
    );
}

/**
 * 시킨 항목을 넣을 현황판이 없다 — 관리자가 시켰으면 만들어도 되는지 카드로 묻는다. 관리자가 아니면 던져 까닭을 알린다. 스스로 올리는 것에는
 * 묻지 않는다
 */
export async function needsBoard(
  deps: BoardDeps,
  { channelId, userId, run }: Pick<AgentBoardCaller, "channelId" | "userId" | "run">,
  input: InputOf<"create_board_items">,
): Promise<boolean> {
  if (userId === null || input.onOwnInitiative || (await boardOfChannel(deps.db, channelId))) return false;
  try {
    await assertMayCreateBoard(deps, channelId, userId);
  } catch (err) {
    // 에이전트의 답에 맡기지 않고 사람에게도 알린다 — 되풀이해 불러도 한 번만
    if ((err as { body?: { code?: string } }).body?.code === "NOT_FOUND") await tellNoBoard(deps, run);
    throw err;
  }
  return true;
}
const NO_BOARD = "이 채널에는 현황판이 없습니다. 관리자가 만들 수 있습니다. 만들면 다시 요청하세요.";
async function tellNoBoard(deps: BoardDeps, run: AgentBoardCaller["run"]): Promise<void> {
  const said = await one(
    deps.db
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(runs, eq(runs.id, run.id))
      .where(
        and(
          eq(messages.conversationId, run.conversationId),
          eq(messages.kind, "system"),
          eq(messages.bodyMd, NO_BOARD),
          gte(messages.createdAt, runs.createdAt),
        ),
      )
      .limit(1),
  );
  if (said) return;
  const threadRootId = (await getRun(deps.db, run.id))?.threadRootId;
  await createSystemMessage(deps.db, deps.bus, {
    conversationId: run.conversationId,
    kind: "info",
    bodyMd: NO_BOARD,
    systemMeta: { kind: "info" },
    ...(threadRootId === undefined ? {} : { threadRootId }),
  });
}
const CARD_MAX = 500;
const AUDIENCE = "항목은 이 채널을 볼 수 있는 모두에게 보입니다.";
export const boardCard = (input: InputOf<"create_board_items">) => ({
  want: `이 채널에 현황판을 만들고 항목 ${input.items.length}개를 추가하려 합니다`,
  /** 카드에 들어가는 만큼 — 못 적은 것은 몇 개인지 */
  summary(): string {
    const lines = ["추가할 항목"];
    let left = CARD_MAX - AUDIENCE.length - 30;
    for (const [i, { title }] of input.items.entries()) {
      const line = `${i + 1}. ${oneLine(title, BOARD_LIMITS.titleMax)}`;
      left -= line.length + 1;
      if (left < 0) {
        lines.push(`그 밖에 ${input.items.length - i}개`);
        break;
      }
      lines.push(line);
    }
    return `${lines.join("\n")}\n\n${AUDIENCE}`;
  },
});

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
  create_board_items: async (deps, caller, { items: raw, onOwnInitiative }) => {
    const { channelId } = caller;
    const items = raw.map((i) => ({ description: "", doneMeans: "", ...i }));
    if (caller.unattended || onOwnInitiative) {
      const wake = caller.unattended ? { scan: caller.scan } : undefined;
      const { items: made, skipped } = await addOwn(deps, caller, channelId, items, wake);
      return { items: made.map(brief), ...(skipped.length > 0 ? { skipped } : {}) };
    }
    if (caller.userId === null || (await boardOfChannel(deps.db, channelId)))
      return createBoardItems(deps, caller, { channelId, items });
    // 요청한 관리자가 카드에서 허용했다(needsBoard) — 만들고 추가하는 것이 한 번에 되거나 안 된다
    return deps.db.tx(async () => {
      if (!(await boardOfChannel(deps.db, channelId))) {
        await assertMayCreateBoard(deps, channelId, caller.userId!);
        await createBoard(deps, channelId, caller.userId!);
      }
      return createBoardItems(deps, caller, { channelId, items });
    });
  },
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
