import type { SidebarSection } from "@dodok/shared";
import type { ReactNode } from "react";
import type { useSectionDnd } from "@/features/grouping/dnd";
import { GroupHeader, GroupNameDialog } from "@/features/grouping/GroupHeader";
import { moveSection, removeSection, renameSection, setCollapsed } from "./layout";
import { useUpdateSidebar } from "./queries";

/** 섹션 머리(사이드바 섹션 스펙 5장 「웹」) — 공용 머리에 사이드바의 저장을 물린다. 지우면 안의 것은 기본 절로 돌아간다(B7) */
export function SectionHeader({
  section,
  ...rest
}: {
  section: SidebarSection;
  index: number;
  count: number;
  unread: boolean;
  /** 접었을 때 이름 줄의 끝 — 안의 채널에서 도는 일 */
  marks: ReactNode;
  listId: string;
  dnd: Pick<ReturnType<typeof useSectionDnd>, "headerRef" | "headerProps" | "handleRef" | "handleProps">;
}) {
  const update = useUpdateSidebar();
  return (
    <GroupHeader
      {...rest}
      group={section}
      noun="섹션"
      removeNote="섹션만 삭제되고, 안의 채널과 대화는 그대로 남습니다."
      onCollapse={(collapsed) => update((l) => setCollapsed(l, section.id, collapsed))}
      onRename={(name) => update((l) => renameSection(l, section.id, name))}
      onMove={(index) => update((l) => moveSection(l, section.id, index))}
      onRemove={() => update((l) => removeSection(l, section.id))}
    />
  );
}

export { GroupNameDialog as SectionNameDialog };
