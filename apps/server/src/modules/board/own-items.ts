import type { BoardSelfAdd } from "@dodok/shared";
import { eq, inArray } from "drizzle-orm";
import { type DbOrTx, one } from "../../db/client";
import { boardItems, boards } from "../../db/schema";

// 메시지와 실행 쪽이 부르는 것만 — 현황판의 서비스가 그 둘을 부르므로 따로 둔다

/** 이 실행에 「스스로 올려도 된다」 고 알릴 것인가 — 사람이 시킨 실행에만 */
export async function selfAddFor(
  db: DbOrTx,
  run: { channelId: string },
  requestedBy: string | null,
): Promise<Exclude<BoardSelfAdd, "off"> | undefined> {
  if (requestedBy === null) return undefined;
  const mode = (
    await one(db.select({ selfAdd: boards.selfAdd }).from(boards).where(eq(boards.channelId, run.channelId)))
  )?.selfAdd;
  return mode === undefined || mode === "off" ? undefined : mode;
}

/** 글마다 그 아래에 보일 항목 — 채널을 읽는 사람에게만 가는 글에 붙는다. 제목은 싣지 않는다 */
export async function ownItemsOf(db: DbOrTx, messageIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (messageIds.length === 0) return out;
  for (const r of await db
    .select({ id: boardItems.id, messageId: boardItems.originMessageId })
    .from(boardItems)
    .where(inArray(boardItems.originMessageId, [...messageIds]))
    .orderBy(boardItems.createdAt, boardItems.id))
    if (r.messageId !== null) out.set(r.messageId, [...(out.get(r.messageId) ?? []), r.id]);
  return out;
}
