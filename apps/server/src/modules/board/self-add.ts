import {
  BOARD_SELF_ADD_LIMITS,
  type BoardItemCreateBody,
  type BoardItemOrigin,
  type BoardItemStatus,
} from "@dodok/shared";
import { and, count, desc, eq, gte, isNotNull, isNull, notInArray, or } from "drizzle-orm";
import { one } from "../../db/client";
import { boardItems, messages } from "../../db/schema";
import { apiError } from "../../http/errors";
import { getMessage } from "../messages/service";
import { TERMINAL_STATUSES } from "../runs/machine";
import { getRun } from "../runs/store";
import { addItems, type BoardCaller, type BoardDeps, nowOf } from "./service";
import { type BoardItem, type BoardRow, boardOfChannel } from "./store";

// 에이전트가 시키지 않았는데 올리는 것(현황판 스펙 14절) — 자질구레한 일이 쌓이지 않게 하는 규칙과, 올린 것을 답 아래에 보이는 자리

export type Skipped = {
  title: string;
  reason: "already_on_board" | "removed_before" | "run_limit" | "too_many_suggestions";
};

/** 띄어쓰기, 대소문자, 문장 부호만 다른 제목은 같은 제목이다 */
const sameTitle = (title: string): string =>
  title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
const CLOSED: BoardItemStatus[] = ["done", "canceled"];

/** 올릴 것만 고른다 — 넘거나 겹치는 것은 까닭과 함께 돌려준다. 모델이 한 번에 알아듣게 던지지 않는다 */
async function sift(
  deps: BoardDeps,
  board: BoardRow,
  runId: string,
  inputs: readonly BoardItemCreateBody[],
): Promise<{ take: BoardItemCreateBody[]; skipped: Skipped[] }> {
  const { db } = deps;
  const since = new Date(nowOf(deps).getTime() - BOARD_SELF_ADD_LIMITS.removedDays * 24 * 60 * 60_000);
  const rows = await db
    .select({ title: boardItems.title, status: boardItems.status, runId: boardItems.originRunId })
    .from(boardItems)
    .where(
      and(
        eq(boardItems.boardId, board.id),
        or(
          notInArray(boardItems.status, CLOSED),
          eq(boardItems.originRunId, runId),
          // 사람이 지운 제안과, 바로 항목으로 올렸다가 지운 것
          and(
            eq(boardItems.status, "canceled"),
            gte(boardItems.closedAt, since),
            or(isNull(boardItems.number), isNotNull(boardItems.origin)),
          ),
        ),
      ),
    );
  const open = new Set(rows.filter((r) => !CLOSED.includes(r.status)).map((r) => sameTitle(r.title)));
  const removed = new Set(rows.filter((r) => r.status === "canceled").map((r) => sameTitle(r.title)));
  let mine = rows.filter((r) => r.runId === runId).length;
  let pending = rows.filter((r) => r.status === "suggested").length;
  const take: BoardItemCreateBody[] = [];
  const skipped: Skipped[] = [];
  for (const input of inputs) {
    const key = sameTitle(input.title);
    const reason: Skipped["reason"] | undefined = open.has(key)
      ? "already_on_board"
      : removed.has(key)
        ? "removed_before"
        : mine >= BOARD_SELF_ADD_LIMITS.perRun
          ? "run_limit"
          : pending >= BOARD_SELF_ADD_LIMITS.pending
            ? "too_many_suggestions"
            : undefined;
    if (reason) {
      skipped.push({ title: input.title, reason });
      continue;
    }
    open.add(key);
    mine += 1;
    pending += 1;
    take.push(input);
  }
  return { take, skipped };
}

/** 스스로 올린다 — 채널의 설정이 정한 모양으로. `wake` 는 사람 없이 깨어난 담당 봇이고, 그때는 늘 제안이다 */
export async function addOwn(
  deps: BoardDeps,
  caller: BoardCaller & { run: NonNullable<BoardCaller["run"]> },
  channelId: string,
  inputs: readonly BoardItemCreateBody[],
  wake?: { scan: boolean },
): Promise<{ items: BoardItem[]; skipped: Skipped[] }> {
  return deps.db.section(async () => {
    const board = await boardOfChannel(deps.db, channelId);
    if (!board) throw apiError("NOT_FOUND", "이 채널에는 현황판이 없습니다. 스스로 추가하지 않습니다");
    // 둘러보기는 따로 켠 것이라 제안을 올리는 것이 그 일이다
    if (board.selfAdd === "off" && !wake?.scan)
      throw apiError(
        "FORBIDDEN",
        "이 채널은 요청받지 않은 항목을 받지 않습니다. 추가하지 말고 답에만 적으세요",
      );
    const { take, skipped } = await sift(deps, board, caller.run.id, inputs);
    const kind: BoardItemOrigin = wake?.scan ? "scan" : "self";
    const items = await addItems(deps, caller, board.id, take, {
      suggested: wake !== undefined || board.selfAdd !== "add",
      origin: { kind, runId: caller.run.id },
    });
    return { items, skipped };
  });
}

/**
 * 올린 것을 그 실행의 마지막 글 아래에 둔다 — 실행이 끝난 뒤, 그리고 끝난 뒤에 늦게 온 글에. 도구를 부른 때에는 답이 아직 없다. 한 번 정하면
 * 옮기지 않는다
 */
export async function placeOwn(deps: BoardDeps, runId: string): Promise<void> {
  const { db } = deps;
  await db.section(async () => {
    const waiting = await one(
      db
        .select({ n: count() })
        .from(boardItems)
        .where(and(eq(boardItems.originRunId, runId), isNull(boardItems.originMessageId))),
    );
    if (!waiting?.n) return;
    const run = await getRun(db, runId);
    if (!run || !TERMINAL_STATUSES.has(run.status)) return;
    const last = await one(
      db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.runId, runId), eq(messages.kind, "normal"), isNull(messages.deletedAt)))
        .orderBy(desc(messages.seq))
        .limit(1),
    );
    if (!last) return;
    await db
      .update(boardItems)
      .set({ originMessageId: last.id })
      .where(and(eq(boardItems.originRunId, runId), isNull(boardItems.originMessageId)));
    const message = await getMessage(db, last.id);
    if (message) await deps.bus.emit("message.updated", { message });
  });
}
