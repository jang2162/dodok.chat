import { EMPTY_SIDEBAR_LAYOUT, SIDEBAR_LIMITS, type SidebarLayout } from "@dodok/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { readableChannelSql } from "../../auth/channel-access";
import { type DbOrTx, one } from "../../db/client";
import { channels, userSidebarLayouts } from "../../db/schema";

// 사이드바 개인 섹션의 저장(사이드바 섹션 스펙 5장) — 사람마다 배치 한 벌. 밖으로는 읽을 수 있는 채널의 자리만 나간다

/** 배치의 섹션마다 keep 이 참인 id 만 남긴다 */
const filterItems = (layout: SidebarLayout, keep: (id: string) => boolean): SidebarLayout => ({
  sections: layout.sections.map((s) => ({ ...s, items: s.items.filter(keep) })),
});

const itemIds = (layout: SidebarLayout): string[] => layout.sections.flatMap((s) => s.items);

async function storedLayout(db: DbOrTx, userId: string): Promise<SidebarLayout> {
  const row = await one(
    db
      .select({ layout: userSidebarLayouts.layoutJson })
      .from(userSidebarLayouts)
      .where(eq(userSidebarLayouts.userId, userId)),
  );
  return row?.layout ?? EMPTY_SIDEBAR_LAYOUT;
}

/** 채널 id 마다 그 사람이 지금 읽을 수 있는가. 없는 채널과 목록에서 지운 채널은 되살아나지 않으므로 들어 있지 않다 */
async function readability(
  db: DbOrTx,
  userId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, boolean>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: channels.id, readable: sql<boolean>`(${readableChannelSql(userId)})` })
    .from(channels)
    .where(and(inArray(channels.id, [...new Set(ids)]), isNull(channels.hiddenAt)));
  return new Map(rows.map((r) => [r.id, r.readable]));
}

/** 그 사람의 배치 — 행이 없으면 빈 배치. 지금 읽을 수 있는 채널의 자리만 준다 */
export async function getSidebarLayout(db: DbOrTx, userId: string): Promise<SidebarLayout> {
  const layout = await storedLayout(db, userId);
  const channel = await readability(db, userId, itemIds(layout));
  return filterItems(layout, (id) => channel.get(id) === true);
}

/**
 * 배치를 통째로 바꾸고, 읽을 수 있는 채널의 자리만 돌려준다. 새로 넣는 것은 읽을 수 있는 채널만 받는다. 전에 넣어 둔 채널을 잠시 읽을 수
 * 없게 됐으면 화면은 그 자리를 모르고 빼고 보내므로, 저장된 자리를 되찾아 둔다 — 다시 읽게 되면 그 자리로 돌아온다(B7). 섹션을 지웠으면
 * 그 안의 자리도 없어진다
 */
export async function saveSidebarLayout(
  db: DbOrTx,
  userId: string,
  layout: SidebarLayout,
  now: Date = new Date(),
): Promise<SidebarLayout> {
  const before = await storedLayout(db, userId);
  const held = new Set(itemIds(before));
  const channel = await readability(db, userId, [...itemIds(layout), ...held]);
  const saved = filterItems(layout, (id) => channel.get(id) === true || (channel.has(id) && held.has(id)));
  const placed = new Set(itemIds(saved));
  for (const { id: sectionId, items } of before.sections) {
    const target = saved.sections.find((s) => s.id === sectionId);
    if (!target) continue;
    items.forEach((id, i) => {
      if (channel.get(id) !== false || placed.has(id) || target.items.length >= SIDEBAR_LIMITS.items) return;
      // 앞에 있던 것 가운데 아직 이 섹션에 있는 가장 가까운 것의 뒤. 없으면 맨 앞
      const previous = items.slice(0, i).findLast((other) => target.items.includes(other));
      target.items.splice(previous === undefined ? 0 : target.items.indexOf(previous) + 1, 0, id);
      placed.add(id);
    });
  }
  await db
    .insert(userSidebarLayouts)
    .values({ userId, layoutJson: saved, updatedAt: now })
    .onConflictDoUpdate({
      target: [userSidebarLayouts.workspaceId, userSidebarLayouts.userId],
      set: { layoutJson: saved, updatedAt: now },
    });
  return filterItems(saved, (id) => channel.get(id) === true);
}
