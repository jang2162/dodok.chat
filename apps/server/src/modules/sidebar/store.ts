import { EMPTY_SIDEBAR_LAYOUT, type SidebarLayout } from "@dodok/shared";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { channels, userSidebarLayouts } from "../../db/schema.sqlite";

// 사이드바 개인 섹션의 저장(사이드바 섹션 스펙 5장) — 사람마다 배치 한 벌, 통째로 읽고 쓴다

/** 배치의 섹션마다 keep 이 참인 id 만 남긴다 */
const filterItems = (layout: SidebarLayout, keep: (id: string) => boolean): SidebarLayout => ({
  sections: layout.sections.map((s) => ({ ...s, items: s.items.filter(keep) })),
});

const itemIds = (layout: SidebarLayout): string[] => layout.sections.flatMap((s) => s.items);

/**
 * 그 사람의 배치 — 행이 없으면 빈 배치. 지금 읽을 수 없는 채널 id 도 들어 있다(화면이 그리지 않는다). 목록에서 지운 채널 id 만 뺀다 —
 * 지우기 전에 저장한 배치에 남은 것이다. 지운 채널은 되살아나지 않으니 없는 채널과 같다(비활성 항목 숨김 스펙 4.3)
 */
export async function getSidebarLayout(db: DbOrTx, userId: string): Promise<SidebarLayout> {
  const row = await db
    .select({ layout: userSidebarLayouts.layoutJson })
    .from(userSidebarLayouts)
    .where(eq(userSidebarLayouts.userId, userId))
    .get();
  const layout = row?.layout ?? EMPTY_SIDEBAR_LAYOUT;
  const ids = itemIds(layout);
  if (ids.length === 0) return layout;
  const hidden = new Set(
    (
      await db
        .select({ id: channels.id })
        .from(channels)
        .where(and(inArray(channels.id, ids), isNotNull(channels.hiddenAt)))
        .all()
    ).map((r) => r.id),
  );
  return hidden.size === 0 ? layout : filterItems(layout, (id) => !hidden.has(id));
}

/**
 * 배치를 통째로 바꾸고 저장한 배치를 돌려준다. DB 에 없는(지워진) 채널 id 와 목록에서 지운 채널 id 를 걷는다 — 보관·잠시 접근을 잃은
 * 채널은 되살아나면 원래 섹션 자리로 돌아오도록 남긴다(B7). 그래서 읽을 수 있는지는 여기서 보지 않는다: 남는 id 는 채널 id 뿐이고
 * 화면이 지금 목록에 없는 id 를 그리지 않는다
 */
export async function saveSidebarLayout(
  db: DbOrTx,
  userId: string,
  layout: SidebarLayout,
  now: Date = new Date(),
): Promise<SidebarLayout> {
  const ids = itemIds(layout);
  const existing =
    ids.length === 0
      ? new Set<string>()
      : new Set(
          (
            await db
              .select({ id: channels.id })
              .from(channels)
              .where(and(inArray(channels.id, ids), isNull(channels.hiddenAt)))
              .all()
          ).map((r) => r.id),
        );
  const saved = filterItems(layout, (id) => existing.has(id));
  await db
    .insert(userSidebarLayouts)
    .values({ userId, layoutJson: saved, updatedAt: now })
    .onConflictDoUpdate({
      target: userSidebarLayouts.userId,
      set: { layoutJson: saved, updatedAt: now },
    })
    .run();
  return saved;
}
