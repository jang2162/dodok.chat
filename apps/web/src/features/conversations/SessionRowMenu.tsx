import { MenuSection, MenuSeparator } from "@develma/ui";
import { RevealButton } from "@/ui/reveal-button";
import { type Conversation, SESSION_LAYOUT_LIMITS, type SessionLayout } from "@dodok/shared";
import { MoreHorizontalIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { GroupNameDialog } from "@/features/grouping/GroupHeader";
import { addGroup } from "@/features/grouping/groups";
import { AppMenu, AppMenuItem } from "@/ui/app-menu";
import { canPlace, groupOf, moveToGroup, pinSession, removeFromGroup, unpinSession } from "./sessionLayout";
import { useSessionLayout, useUpdateSessionLayout } from "./sessionLayoutQueries";

/** 새 그룹 id — 클라이언트가 만든다 */
export const newGroupId = () => crypto.randomUUID();

/**
 * 메뉴로 방금 옮긴 세션 — 줄이 다른 묶음에 새로 그려지면서 메뉴와 단추가 함께 사라져 초점이 body 로 떨어진다. 새로 그려진 그 줄의 단추가
 * 이어받는다. 자리가 바뀌지 않은 때(고정한 세션을 그룹에서 빼기)의 것이 나중 일에 쓰이지 않게 잠깐만 유효하다
 */
let moved: { id: string; until: number } | undefined;
const MOVED_MS = 1_000;

/**
 * 세션 줄의 「⋯」(세션 그룹 스펙 5장 「화면」) — 고정·고정 풀기, 그룹으로 옮기기(다른 그룹들·새 그룹…), 그룹에서 빼기. 마우스 화면에서는
 * 줄에 올리거나 초점이 갈 때 날짜 자리를 덮고(줄이 `relative` 와 `group/row` 를 갖는다), 터치 화면에서는 날짜 옆에 늘 보인다. 배치를
 * 받지 못했으면 그리지 않는다(빈 배치로 서버의 배치를 덮지 않게).
 * `memo` — ui 0.9.0 의 메뉴는 부모가 그려질 때마다 닫힌 채로도 통째로 다시 그려진다. 세션이 수백이면 글 하나가 올 때마다 그 수만큼이다.
 * TODO(@develma/ui 0.10.0): 닫힌 메뉴가 가벼워지면 다시 재고 지운다
 */
export const SessionRowMenu = memo(function SessionRowMenu({
  channelId,
  conversation,
}: {
  channelId: string;
  conversation: Conversation;
}) {
  const layout = useSessionLayout(channelId).data?.layout;
  const update = useUpdateSessionLayout(channelId);
  const [creating, setCreating] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { id, title } = conversation;
  useEffect(() => {
    if (moved?.id !== id || performance.now() > moved.until) return;
    moved = undefined;
    if (document.activeElement === document.body) trigger.current?.focus();
  }, [id]);
  if (!layout) return null;
  const change = (fn: (l: SessionLayout) => SessionLayout) => {
    moved = { id, until: performance.now() + MOVED_MS };
    update(fn, conversation);
  };
  const current = groupOf(layout, id);
  const locked = !canPlace(layout, id);
  return (
    <>
      <AppMenu
        trigger={
          <RevealButton
            label={`${title} 메뉴`}
            size="sm"
            icon={<MoreHorizontalIcon />}
            ref={trigger}
            className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-hover/row:opacity-100 group-has-focus-visible/row:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:static pointer-coarse:translate-y-0 pointer-coarse:opacity-100"
            buttonClassName="flex pointer-coarse:size-11"
          />
        }
        className="max-w-64 pointer-coarse:**:[[role=menuitem]]:min-h-11"
      >
        {layout.pinned.includes(id) ? (
          <AppMenuItem onSelect={() => change((l) => unpinSession(l, id))}>고정 풀기</AppMenuItem>
        ) : (
          <AppMenuItem isDisabled={locked} onSelect={() => change((l) => pinSession(l, id))}>
            상단에 고정
          </AppMenuItem>
        )}
        <MenuSeparator />
        <MenuSection label="그룹으로 옮기기">
          {layout.groups
            .filter((g) => g.id !== current)
            .map((g) => (
              <AppMenuItem
                key={g.id}
                isDisabled={locked}
                onSelect={() => change((l) => moveToGroup(l, id, g.id))}
              >
                <span className="truncate">{g.name}</span>
              </AppMenuItem>
            ))}
          <AppMenuItem
            isDisabled={locked || layout.groups.length >= SESSION_LAYOUT_LIMITS.groups}
            onSelect={() => setCreating(true)}
          >
            새 그룹…
          </AppMenuItem>
        </MenuSection>
        {current !== undefined && (
          <>
            <MenuSeparator />
            <AppMenuItem onSelect={() => change((l) => removeFromGroup(l, id))}>그룹에서 빼기</AppMenuItem>
          </>
        )}
      </AppMenu>
      <GroupNameDialog
        open={creating}
        onOpenChange={setCreating}
        title="새 그룹"
        submitLabel="만들기"
        onSubmit={(name) => {
          const gid = newGroupId();
          change((l) => moveToGroup({ ...l, groups: addGroup(l.groups, name, gid) }, id, gid));
        }}
      />
    </>
  );
});
