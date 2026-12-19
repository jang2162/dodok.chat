import type { SidebarLayout } from "@dodok/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback } from "react";
import { type DndData, GroupDndProvider } from "@/features/grouping/dnd";
import { dropIndex } from "@/features/grouping/groups";
import { moveItem, moveSection } from "./layout";
import { holdSidebar, useUpdateSidebar } from "./queries";

// 사이드바 개인 섹션의 끌어다 놓기(사이드바 섹션 스펙 B5) — 끌기 자체는 grouping/dnd, 여기는 놓은 자리를 사이드바 배치로 옮기는 것만.
// container·sectionId 가 null 이면 기본 절(「채널」·「다이렉트 메시지」)

/**
 * 놓은 자리 → 배치 바꾸기. 놓을 수 없는 자리면 받은 배치 그대로. `after` 는 같은 목록에서 아래로 옮겼는가(그 항목·섹션 뒤에 놓는다 — 끌던
 * 동안 그 줄이 위로 비켜섰다). 자리는 놓을 때의 배치(끌기 중 온 다른 탭의 배치일 수 있다)에서 놓은 줄을 찾아 정한다
 */
export function dropChange(
  active: DndData,
  over: DndData,
  after = false,
): (layout: SidebarLayout) => SidebarLayout {
  return (layout) => {
    if (active.kind === "section") {
      if (over.kind !== "section") return layout;
      const ids = layout.sections.map((s) => s.id);
      const index = dropIndex(ids, active.id, over.id, after);
      return index === undefined ? layout : moveSection(layout, active.id, index);
    }
    if (active.kind !== "item") return layout;
    if (over.kind === "zone")
      return moveItem(
        layout,
        active.id,
        over.sectionId === null ? null : { sectionId: over.sectionId, index: Infinity },
      );
    if (over.kind === "section") return moveItem(layout, active.id, { sectionId: over.id, index: Infinity });
    if (over.container === null) return moveItem(layout, active.id, null);
    const section = layout.sections.find((s) => s.id === over.container);
    const index = dropIndex(section?.items ?? [], active.id, over.id, after);
    return index === undefined ? layout : moveItem(layout, active.id, { sectionId: over.container, index });
  };
}

/** 섹션들과 기본 두 절을 감싼다 — 한 판 위에서 섹션 사이·기본 절로 옮긴다 */
export function SidebarDndProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const update = useUpdateSidebar();
  const hold = useCallback(() => holdSidebar(qc), [qc]);
  const onDrop = useCallback(
    (active: DndData, over: DndData, after: boolean) => update(dropChange(active, over, after)),
    [update],
  );
  return (
    <GroupDndProvider hold={hold} onDrop={onDrop}>
      {children}
    </GroupDndProvider>
  );
}
