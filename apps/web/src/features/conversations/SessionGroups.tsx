import {
  type Conversation,
  SESSION_LAYOUT_LIMITS,
  type SessionGroup,
  type SessionLayout,
} from "@dodok/shared";
import { PlusIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import { GroupHeader, GroupNameDialog } from "@/features/grouping/GroupHeader";
import { addGroup, type Group, moveGroup, patchGroup, removeGroup } from "@/features/grouping/groups";
import { useAnyConversationUnread } from "@/features/reads/useUnread";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import type { arrangeSessions } from "./sessionLayout";
import { useSessionLayout, useUpdateSessionLayout } from "./sessionLayoutQueries";
import { newGroupId } from "./SessionRowMenu";

// 세션 목록의 묶음 그리기(세션 그룹 스펙 5장 「화면」) — 고정 → 그룹 → 나머지. 무엇이 어디에 드는가는 `arrangeSessions` 가 정했고, 줄은
// 부르는 쪽(ConversationList)이 그린다

/** Task 5 가 끌어다 놓기를 물릴 때까지의 빈 손잡이 */
const NO_DND = {
  headerRef: () => undefined,
  headerProps: {},
  handleRef: () => undefined,
  handleProps: {},
} as unknown as ComponentProps<typeof GroupHeader>["dnd"];

const withGroups = (l: SessionLayout, groups: Group[]): SessionLayout =>
  groups === l.groups ? l : { ...l, groups };

const HEADING = "px-1.5 pt-2 pb-1 text-xs font-medium text-muted-foreground";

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
  renderRows: (conversations: readonly Conversation[], listId?: string) => ReactNode;
  /** 「나머지」의 줄들 — DM 은 날짜 묶음째 */
  renderRest: (conversations: readonly Conversation[]) => ReactNode;
}) {
  if (pinned.length === 0 && groups.length === 0) return renderRest(rest);
  return (
    <>
      {pinned.length > 0 && (
        <div role="group" aria-label="고정">
          <h3 aria-hidden className={HEADING}>
            고정
          </h3>
          {renderRows(pinned)}
        </div>
      )}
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
      <div role="group" aria-label="나머지">
        <h3 aria-hidden className={HEADING}>
          나머지
        </h3>
        {renderRest(rest)}
      </div>
    </>
  );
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
  renderRows: (conversations: readonly Conversation[], listId?: string) => ReactNode;
}) {
  const listId = useId();
  const update = useUpdateSessionLayout(channelId);
  const setGroups = (fn: (groups: Group[]) => Group[]) => update((l) => withGroups(l, fn(l.groups)));
  const shown = group.collapsed
    ? conversations.filter((c) => visibleWhenCollapsed.includes(c.id))
    : conversations;
  // 보이는 줄은 제 점을 그린다 — 머리의 점은 가려진 줄만 센다
  const unread = useAnyConversationUnread(conversations.filter((c) => !shown.includes(c)).map((c) => c.id));
  return (
    <div role="group" aria-label={group.name} className="relative rounded-md">
      <GroupHeader
        group={group}
        index={index}
        count={count}
        unread={unread}
        listId={listId}
        noun="그룹"
        roomy
        dnd={NO_DND}
        onCollapse={(collapsed) => setGroups((gs) => patchGroup(gs, group.id, { collapsed }))}
        onRename={(name) => setGroups((gs) => patchGroup(gs, group.id, { name }))}
        onMove={(to) => setGroups((gs) => moveGroup(gs, group.id, to))}
        onRemove={() => setGroups((gs) => removeGroup(gs, group.id))}
      />
      {shown.length > 0 && renderRows(shown, listId)}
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
