import { EMPTY_SESSION_LAYOUT, type SessionLayout, type SessionLayoutView } from "@dodok/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { type DbOrTx, one } from "../../db/client";
import { conversations, userSessionLayouts } from "../../db/schema";
import { rowToConversation } from "../conversations/store";
import { hydrateSubsessions } from "../subsessions/store";

// 세션 고정과 그룹의 저장(세션 그룹 스펙 5장) — 사람·채널마다 배치 한 벌, 통째로 읽고 쓴다. 채널을 읽을 수 있는지는 부르는 쪽이 본다

/** 배치에 둘 수 있는 세션의 행 — 그 채널의 최상위 세션이고 목록에서 지우지 않은 것. 닫힌 세션은 남는다(G6) */
async function placeableRows(db: DbOrTx, channelId: string, layout: SessionLayout) {
  const ids = [...new Set([...layout.pinned, ...layout.groups.flatMap((g) => g.items)])];
  if (ids.length === 0) return [];
  return db
    .select()
    .from(conversations)
    .where(
      and(
        inArray(conversations.id, ids),
        eq(conversations.channelId, channelId),
        isNull(conversations.parentConversationId),
        isNull(conversations.hiddenAt),
      ),
    );
}

/** 배치에서 keep 에 있는 세션만 남긴다 — 빈 그룹은 그대로 둔다 */
const keepSessions = (layout: SessionLayout, keep: ReadonlySet<string>): SessionLayout => ({
  pinned: layout.pinned.filter((id) => keep.has(id)),
  groups: layout.groups.map((g) => ({ ...g, items: g.items.filter((id) => keep.has(id)) })),
});

/** 그 사람의 그 채널 배치와 거기 든 세션 — 행이 없으면 빈 배치. 저장한 뒤 목록에서 지운 세션은 양쪽에서 뺀다 */
export async function getSessionLayout(
  db: DbOrTx,
  userId: string,
  channelId: string,
): Promise<SessionLayoutView> {
  const stored = (
    await one(
      db
        .select({ layout: userSessionLayouts.layoutJson })
        .from(userSessionLayouts)
        .where(and(eq(userSessionLayouts.userId, userId), eq(userSessionLayouts.channelId, channelId))),
    )
  )?.layout;
  if (stored === undefined) return { layout: EMPTY_SESSION_LAYOUT, conversations: [] };
  const rows = await placeableRows(db, channelId, stored);
  return {
    layout: keepSessions(stored, new Set(rows.map((r) => r.id))),
    conversations: await hydrateSubsessions(db, rows.map(rowToConversation)),
  };
}

/** 배치를 통째로 바꾸고 저장한 배치를 돌려준다. 둘 수 없는 세션 id(placeableRows)는 말없이 걷는다 */
export async function saveSessionLayout(
  db: DbOrTx,
  userId: string,
  channelId: string,
  layout: SessionLayout,
  now: Date = new Date(),
): Promise<SessionLayout> {
  const saved = keepSessions(layout, new Set((await placeableRows(db, channelId, layout)).map((r) => r.id)));
  await db
    .insert(userSessionLayouts)
    .values({ userId, channelId, layoutJson: saved, updatedAt: now })
    .onConflictDoUpdate({
      target: [userSessionLayouts.workspaceId, userSessionLayouts.userId, userSessionLayouts.channelId],
      set: { layoutJson: saved, updatedAt: now },
    });
  return saved;
}
