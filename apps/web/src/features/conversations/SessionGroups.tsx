import {
  type Conversation,
  SESSION_LAYOUT_LIMITS,
  type SessionGroup,
  type SessionLayout,
} from "@dodok/shared";
import { useQueryClient } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { type ReactNode, type SyntheticEvent, useCallback, useId, useState } from "react";
import { toast } from "sonner";
import {
  type DndData,
  GroupDndProvider,
  ItemsContext,
  SectionsContext,
  useBaseZone,
  useSectionDnd,
} from "@/features/grouping/dnd";
import { GroupHeader, GroupNameDialog } from "@/features/grouping/GroupHeader";
import { addGroup, type Group, moveGroup, patchGroup, removeGroup } from "@/features/grouping/groups";
import { useAnyConversationUnread } from "@/features/reads/useUnread";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { type arrangeSessions, canPlace, dropSession, dropTarget, PINNED } from "./sessionLayout";
import { holdSessionLayout, useSessionLayout, useUpdateSessionLayout } from "./sessionLayoutQueries";
import { newGroupId } from "./SessionRowMenu";

// 세션 목록의 묶음 그리기와 끌어다 놓기(세션 그룹 스펙 5장 「화면」) — 고정 → 그룹 → 나머지. 무엇이 어디에 드는가는 `arrangeSessions` 가
// 정했고, 줄은 부르는 쪽(ConversationList)이 그린다

export const SESSIONS_FULL_TEXT = `세션은 ${SESSION_LAYOUT_LIMITS.sessions}개까지 묶을 수 있습니다`;

const withGroups = (l: SessionLayout, groups: Group[]): SessionLayout =>
  groups === l.groups ? l : { ...l, groups };

const HEADING =
  "rounded-md px-1.5 pt-2 pb-1 text-xs font-medium text-muted-foreground data-over:bg-sidebar-accent data-over:ring-1 data-over:ring-sidebar-ring";

/** 줄들 — container 는 끌 때의 자리(`PINNED`·그룹 id, 「나머지」는 null) */
type RenderRows = (
  conversations: readonly Conversation[],
  container: string | null,
  listId?: string,
) => ReactNode;

const idsOf = (conversations: readonly Conversation[]) => conversations.map((c) => c.id);

export function SessionGroups({
  channelId,
  arranged: { pinned, groups, rest },
  visibleWhenCollapsed,
  renderRows,
  renderRest,
}: {
  channelId: string;
  arranged: ReturnType<typeof arrangeSessions>;
  /** 접힌 그룹에서도 보일 줄(G11) — 지금 세션, 지금 세션이 서브세션이면 그 조상 */
  visibleWhenCollapsed: readonly string[];
  renderRows: RenderRows;
  /** 「나머지」의 줄들 — DM 은 날짜 묶음째 */
  renderRest: (conversations: readonly Conversation[]) => ReactNode;
}) {
  const qc = useQueryClient();
  const update = useUpdateSessionLayout(channelId);
  const [dragging, setDragging] = useState<DndData["kind"] | null>(null);
  const hold = useCallback(() => holdSessionLayout(qc, channelId), [qc, channelId]);
  const onDrop = (active: DndData, over: DndData, after: boolean) => {
    const conversation =
      active.kind === "item"
        ? [pinned, rest, ...groups.map((g) => g.conversations)].flat().find((c) => c.id === active.id)
        : undefined;
    update((l) => {
      if (active.kind === "item" && dropTarget(over) !== null && !canPlace(l, active.id)) {
        toast.error(SESSIONS_FULL_TEXT, { id: "session-layout-full" });
        return l;
      }
      return dropSession(active, over, after)(l);
    }, conversation);
  };
  const grouped = pinned.length > 0 || groups.length > 0;
  return (
    <GroupDndProvider hold={hold} onDrop={onDrop} onActiveChange={setDragging} remeasure>
      {/* 빈 「고정」은 세션을 끄는 동안에만 놓을 자리로 나타난다 */}
      {(pinned.length > 0 || dragging === "item") && <PinnedBlock pinned={pinned} renderRows={renderRows} />}
      <SectionsContext ids={groups.map((g) => g.group.id)}>
        {groups.map(({ group, conversations }, index) => (
          <GroupBlock
            key={group.id}
            channelId={channelId}
            group={group}
            index={index}
            count={groups.length}
            conversations={conversations}
            visibleWhenCollapsed={visibleWhenCollapsed}
            renderRows={renderRows}
          />
        ))}
      </SectionsContext>
      {/* 머리가 있든 없든 같은 자리의 같은 요소다 — 첫 고정·첫 그룹에 「나머지」 줄들이 새로 마운트되지 않게 */}
      <div {...(grouped ? { role: "group", "aria-label": "나머지" } : {})}>
        {grouped && <RestHeading />}
        {renderRest(rest)}
      </div>
    </GroupDndProvider>
  );
}

function PinnedBlock({ pinned, renderRows }: { pinned: readonly Conversation[]; renderRows: RenderRows }) {
  const zone = useBaseZone("고정", PINNED);
  const empty = pinned.length === 0;
  return (
    <div role="group" aria-label="고정">
      <h3
        aria-hidden
        ref={zone.ref}
        {...zone.props}
        className={cn(HEADING, empty && "mt-1 border border-dashed pb-2")}
      >
        고정
      </h3>
      {!empty && (
        <ItemsContext ids={idsOf(pinned)} sectionId={PINNED}>
          {renderRows(pinned, PINNED)}
        </ItemsContext>
      )}
    </div>
  );
}

/** 「나머지」 머리 — 놓으면 고정도 그룹도 풀린다 */
function RestHeading() {
  const zone = useBaseZone("나머지");
  return (
    <h3 aria-hidden ref={zone.ref} {...zone.props} className={HEADING}>
      나머지
    </h3>
  );
}

type HeaderProps = ReturnType<typeof useSectionDnd>["headerProps"];

/**
 * 머리의 끌기 손잡이에서 포털(메뉴·「이름 바꾸기」 대화상자)의 이벤트를 거른다 — 포털 안의 이벤트도 React 트리를 따라 머리로 올라와, 대화
 * 상자에서 글자를 긁으면 그룹이 끌린다
 */
function ownEventsOnly(props: HeaderProps): HeaderProps {
  return Object.fromEntries(
    Object.entries(props).map(([key, value]) => [
      key,
      typeof value !== "function"
        ? value
        : (e: SyntheticEvent) => {
            if (e.currentTarget.contains(e.target as Node)) (value as (e: SyntheticEvent) => void)(e);
          },
    ]),
  ) as HeaderProps;
}

function GroupBlock({
  channelId,
  group,
  index,
  count,
  conversations,
  visibleWhenCollapsed,
  renderRows,
}: {
  channelId: string;
  group: SessionGroup;
  index: number;
  count: number;
  conversations: readonly Conversation[];
  visibleWhenCollapsed: readonly string[];
  renderRows: RenderRows;
}) {
  const listId = useId();
  const update = useUpdateSessionLayout(channelId);
  const dnd = useSectionDnd(group.id, group.name, "그룹");
  const setGroups = (fn: (groups: Group[]) => Group[]) => update((l) => withGroups(l, fn(l.groups)));
  const shown = group.collapsed
    ? conversations.filter((c) => visibleWhenCollapsed.includes(c.id))
    : conversations;
  // 보이는 줄은 제 점을 그린다 — 머리의 점은 가려진 줄만 센다
  const unread = useAnyConversationUnread(idsOf(conversations.filter((c) => !shown.includes(c))));
  return (
    <div
      ref={dnd.blockRef}
      {...dnd.blockProps}
      role="group"
      aria-label={group.name}
      className="relative rounded-md data-dragging:opacity-40"
    >
      <GroupHeader
        group={group}
        index={index}
        count={count}
        unread={unread}
        listId={listId}
        noun="그룹"
        roomy
        dnd={{ ...dnd, headerProps: ownEventsOnly(dnd.headerProps) }}
        onCollapse={(collapsed) => setGroups((gs) => patchGroup(gs, group.id, { collapsed }))}
        onRename={(name) => setGroups((gs) => patchGroup(gs, group.id, { name }))}
        onMove={(to) => setGroups((gs) => moveGroup(gs, group.id, to))}
        onRemove={() => setGroups((gs) => removeGroup(gs, group.id))}
      />
      {shown.length > 0 && (
        <ItemsContext ids={idsOf(shown)} sectionId={group.id}>
          {renderRows(shown, group.id, listId)}
        </ItemsContext>
      )}
    </div>
  );
}

/** 「＋ 그룹」 — 맨 아래에 빈 그룹. 50개면 잠긴다(G13). 배치를 받지 못했으면 그리지 않는다 */
export function CreateGroupButton({ channelId, inSheet }: { channelId: string; inSheet: boolean }) {
  const layout = useSessionLayout(channelId).data?.layout;
  const update = useUpdateSessionLayout(channelId);
  const [open, setOpen] = useState(false);
  if (!layout) return null;
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label="그룹 만들기"
        disabled={layout.groups.length >= SESSION_LAYOUT_LIMITS.groups}
        onClick={() => setOpen(true)}
        // 좁은 화면은 누르는 자리 44px
        className={cn("ml-auto text-muted-foreground", inSheet && "h-11 min-w-11")}
      >
        <PlusIcon />
        그룹
      </Button>
      <GroupNameDialog
        open={open}
        onOpenChange={setOpen}
        title="새 그룹"
        submitLabel="만들기"
        onSubmit={(name) => update((l) => withGroups(l, addGroup(l.groups, name, newGroupId())))}
      />
    </>
  );
}
