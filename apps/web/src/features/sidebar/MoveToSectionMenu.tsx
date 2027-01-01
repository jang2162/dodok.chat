import { MenuSection, MenuSeparator } from "@develma/ui";
import { RevealButton } from "@/ui/reveal-button";
import { SIDEBAR_LIMITS } from "@dodok/shared";
import { MoreHorizontalIcon } from "lucide-react";
import { memo, type ReactNode, useState } from "react";
import { AppMenu, AppMenuItem } from "@/ui/app-menu";
import { useItemDnd } from "@/features/grouping/dnd";
import { copyId } from "@/features/messages/copyId";
import { addSection, moveItem, sectionOf } from "./layout";
import { useSidebarLayout, useUpdateSidebar } from "./queries";
import { SectionNameDialog } from "./SectionHeader";

export type SidebarRowKind = "channel" | "dm";

/** 새 섹션 id — 클라이언트가 만든다(사이드바 섹션 스펙 5장 「계약」) */
export const newSectionId = () => crypto.randomUUID();

/**
 * 사이드바 한 줄(채널·DM)의 「⋯」 — 「섹션으로 이동」: 다른 섹션들 / 새 섹션… / 섹션에서 빼기(B5). 옮기면 그 섹션의 맨 아래(B6).
 * 「채널 ID 복사」는 채널에만 있다 — DM 에서 쓰는 것은 그 안의 세션 ID 다
 * 배치를 아직 못 받았으면 그리지 않는다(빈 배치로 서버의 배치를 덮지 않게)
 */
export const MoveToSectionMenu = memo(function MoveToSectionMenu({
  itemId,
  label,
  kind,
}: {
  itemId: string;
  label: string;
  kind: SidebarRowKind;
}) {
  const layout = useSidebarLayout().data;
  const update = useUpdateSidebar();
  const [creating, setCreating] = useState(false);
  if (!layout) return null;
  const current = sectionOf(layout, itemId);
  const targets = layout.sections.filter((s) => s.id !== current);
  const full = layout.sections.length >= SIDEBAR_LIMITS.sections;
  return (
    <>
      <AppMenu
        trigger={
          <RevealButton
            label={`${label} 메뉴`}
            size="sm"
            icon={<MoreHorizontalIcon />}
            className="shrink-0 opacity-0 group-hover/row:opacity-100 has-focus-visible:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:opacity-100"
          />
        }
      >
        <MenuSection label="섹션으로 이동">
          {targets.map((s) => (
            <AppMenuItem
              key={s.id}
              onSelect={() => update((l) => moveItem(l, itemId, { sectionId: s.id, index: Infinity }))}
            >
              <span className="truncate">{s.name}</span>
            </AppMenuItem>
          ))}
          <AppMenuItem isDisabled={full} onSelect={() => setCreating(true)}>
            새 섹션…
          </AppMenuItem>
        </MenuSection>
        {current !== undefined && (
          <>
            <MenuSeparator />
            <AppMenuItem onSelect={() => update((l) => moveItem(l, itemId, null))}>섹션에서 제거</AppMenuItem>
          </>
        )}
        {kind === "channel" && (
          <>
            <MenuSeparator />
            <AppMenuItem onAction={() => void copyId("채널 ID", itemId)}>채널 ID 복사</AppMenuItem>
          </>
        )}
      </AppMenu>
      <SectionNameDialog
        open={creating}
        onOpenChange={setCreating}
        title="새 섹션"
        submitLabel="만들기"
        onSubmit={(name) => {
          const id = newSectionId();
          update((l) => moveItem(addSection(l, name, id), itemId, { sectionId: id, index: 0 }));
        }}
      />
    </>
  );
});

/**
 * 사이드바 한 줄 틀 — 링크 옆에 「⋯」, 줄 전체가 끌린다(키보드는 링크에서 스페이스). 기본 두 절(`container` null)과 섹션이 함께 쓴다.
 * 고른 줄과 올린 줄의 바탕은 링크가 아니라 여기서 칠한다 — 링크에 칠하면 「⋯」 자리 앞에서 끊긴다
 */
export function SidebarRow({
  itemId,
  label,
  kind,
  container,
  children,
}: {
  itemId: string;
  label: string;
  kind: SidebarRowKind;
  container: string | null;
  children: ReactNode;
}) {
  const dnd = useItemDnd(itemId, label, container);
  return (
    <div
      ref={dnd.rowRef}
      {...dnd.rowProps}
      className="group/row relative flex touch-manipulation items-center gap-0.5 rounded-ui hover:not-has-aria-[current=page]:bg-ui-hover has-aria-[current=page]:bg-ui-accent-soft data-dragging:opacity-40 data-over:ring-1 data-over:ring-ui-focus"
    >
      <div className="min-w-0 flex-1">{children}</div>
      <MoveToSectionMenu itemId={itemId} label={label} kind={kind} />
    </div>
  );
}
