import type { SidebarLayout } from "@dodok/shared";
import * as groups from "@/features/grouping/groups";

// 사이드바 개인 섹션의 배치 바꾸기(사이드바 섹션 스펙 B2·B6·B7) — 순수 함수. 받은 배치를 고치지 않고 새 배치를 돌려준다.
// 없는 섹션 id·항목 id 를 받으면 그대로 돌려준다(낡은 메뉴·끌기에서 와도 배치를 깨지 않게)

const hasSection = (layout: SidebarLayout, id: string) => layout.sections.some((s) => s.id === id);

/** 어느 섹션에든 든 채널 id — 기본 두 절이 이것을 빼고 그린다 */
export function sectionedIds(layout: SidebarLayout): Set<string> {
  return new Set(layout.sections.flatMap((s) => s.items));
}

/** 그 항목이 든 섹션 id — 없으면 undefined */
export function sectionOf(layout: SidebarLayout, itemId: string): string | undefined {
  return layout.sections.find((s) => s.items.includes(itemId))?.id;
}

/**
 * 항목을 섹션의 index 자리로 옮긴다(다른 섹션에서 왔으면 거기서 뺀다 — 한 항목은 한 섹션에만, B2). index 는 옮긴 뒤 목록의 자리이고
 * 넘치면 맨 아래. `to` 가 null 이면 섹션에서 뺀다(기본 절로)
 */
export function moveItem(
  layout: SidebarLayout,
  itemId: string,
  to: { sectionId: string; index: number } | null,
): SidebarLayout {
  // 섹션에 없는 것을 빼면 바뀌는 것이 없다 — 저장하지 않게 같은 배치를 돌려준다
  if (to ? !hasSection(layout, to.sectionId) : sectionOf(layout, itemId) === undefined) return layout;
  return {
    sections: groups.moveItem(layout.sections, itemId, to && { groupId: to.sectionId, index: to.index }),
  };
}

/** 새 섹션은 맨 아래, 빈 채 펼친 채 */
export const addSection = (layout: SidebarLayout, name: string, id: string): SidebarLayout => ({
  sections: groups.addGroup(layout.sections, name, id),
});

export const renameSection = (layout: SidebarLayout, id: string, name: string): SidebarLayout => ({
  sections: groups.patchGroup(layout.sections, id, { name }),
});

export const setCollapsed = (layout: SidebarLayout, id: string, collapsed: boolean): SidebarLayout => ({
  sections: groups.patchGroup(layout.sections, id, { collapsed }),
});

/** 섹션을 지운다 — 안의 항목은 섹션에서 빠질 뿐이라 기본 절의 지금 순서 자리로 돌아간다(B7) */
export const removeSection = (layout: SidebarLayout, id: string): SidebarLayout => ({
  sections: groups.removeGroup(layout.sections, id),
});

/** 섹션을 index 자리로(옮긴 뒤 목록의 자리, 넘치면 맨 아래) */
export const moveSection = (layout: SidebarLayout, id: string, index: number): SidebarLayout =>
  hasSection(layout, id) ? { sections: groups.moveGroup(layout.sections, id, index) } : layout;
