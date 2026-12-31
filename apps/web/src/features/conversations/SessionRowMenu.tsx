import { MenuSection, MenuSeparator } from "@develma/ui";
import { RevealButton } from "@/ui/reveal-button";
import { type Conversation, SESSION_LAYOUT_LIMITS, type SessionLayout } from "@dodok/shared";
import { CircleSlashIcon, MoreHorizontalIcon, RotateCcwIcon } from "lucide-react";
import { memo, type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { GroupNameDialog } from "@/features/grouping/GroupHeader";
import { addGroup } from "@/features/grouping/groups";
import { AppMenu, AppMenuItem } from "@/ui/app-menu";
import { copyId } from "@/features/messages/copyId";
import { canPlace, groupOf, moveToGroup, pinSession, removeFromGroup, unpinSession } from "./sessionLayout";
import { useSessionLayout, useUpdateSessionLayout } from "./sessionLayoutQueries";
import type { SessionActions } from "./useSessionActions";

/** 새 그룹 id — 클라이언트가 만든다 */
export const newGroupId = () => crypto.randomUUID();

/**
 * 메뉴로 방금 옮긴 세션 — 줄이 다른 묶음에 새로 그려지면서 메뉴와 단추가 함께 사라져 초점이 body 로 떨어진다. 새로 그려진 그 줄의 단추가
 * 이어받는다. 자리가 바뀌지 않은 때(고정한 세션을 그룹에서 빼기)의 것이 나중 일에 쓰이지 않게 잠깐만 유효하다
 */
let moved: { id: string; until: number } | undefined;
const MOVED_MS = 1_000;

/** 줄의 우클릭(키보드의 메뉴 키도) — 그 줄의 「⋯」를 연다. 터치의 길게 누르기는 끌기라 두고, 메뉴가 없는 줄은 브라우저의 것을 연다 */
export function openRowMenu(e: MouseEvent<HTMLElement>) {
  if (window.matchMedia("(pointer: coarse)").matches) return;
  const trigger = e.currentTarget.querySelector<HTMLElement>("[data-row-menu] [aria-haspopup]");
  if (!trigger) return;
  e.preventDefault();
  trigger.click();
}

/**
 * 세션 줄 오른쪽의 단추들 — 「세션 닫기」(닫힌 줄은 「다시 열기」)와 「⋯」. 마우스 화면에서는 줄에 올리거나 초점이 갈 때 날짜 자리를
 * 덮고(줄이 `relative` 와 `group/row` 를 갖는다), 터치 화면에서는 제목이 짧아지지 않게 「⋯」만 날짜 옆에 늘 보인다 — 닫기는 그 안에도 있다.
 * 메뉴(세션 그룹 스펙 5장 「화면」): 이름 바꾸기, 고정·고정 풀기, 그룹으로 옮기기(다른 그룹들·새 그룹…), 그룹에서 빼기, ID 복사, 닫기. 이름·닫기·다시
 * 열기는 바꿀 권한이 있을 때만(`manage`), 고정과 그룹은 배치를 받은 열린 최상위 세션만(빈 배치로 서버의 배치를 덮지 않게). 담을 것이 없으면
 * 그리지 않는다.
 * `memo` — 세션이 수백이면 글 하나가 올 때마다 그 수만큼 다시 그려진다. ui 0.10 부터 닫힌 메뉴의 안쪽은 다시 그리지 않지만, 0.10.1 에서
 * 빼고 잰 값이 같다고 할 만큼 고르지 않아 남긴다
 */
export const SessionRowMenu = memo(function SessionRowMenu({
  channelId,
  conversation,
  manage,
  canReopen = manage,
  actions,
  onHide,
  hiding = false,
  register,
}: {
  channelId: string;
  conversation: Conversation;
  /** 이름을 바꾸고 닫고 다시 열 수 있다 */
  manage: boolean;
  /** 본 세션이 닫힌 서브세션은 다시 열 수 없다 */
  canReopen?: boolean;
  actions: SessionActions;
  /** 닫힌 줄의 「목록에서 제거」 */
  onHide?: ((id: string) => void) | undefined;
  hiding?: boolean;
  /** 줄이 빠진 뒤 초점이 갈 자리로 「⋯」를 적어 둔다(`useHideFocus`) */
  register?: (id: string) => (el: HTMLButtonElement | null) => void;
}) {
  const layoutNow = useSessionLayout(channelId).data?.layout;
  const update = useUpdateSessionLayout(channelId);
  const [creating, setCreating] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { id, title } = conversation;
  useEffect(() => {
    if (moved?.id !== id || performance.now() > moved.until) return;
    moved = undefined;
    if (document.activeElement === document.body) trigger.current?.focus();
  }, [id]);
  const setTrigger = useCallback(
    (el: HTMLButtonElement | null) => {
      trigger.current = el;
      register?.(id)(el);
    },
    [register, id],
  );
  const closed = conversation.closedAt !== undefined;
  const sub = conversation.subsession !== undefined;
  const layout = closed || sub ? undefined : layoutNow;
  const reopenable = closed && canReopen;
  if (!layout && !(closed ? reopenable || onHide : manage)) return null;
  const closeLabel = sub ? "서브세션 닫기" : "세션 닫기";
  const change = (fn: (l: SessionLayout) => SessionLayout) => {
    moved = { id, until: performance.now() + MOVED_MS };
    update(fn, conversation);
  };
  const current = layout && groupOf(layout, id);
  const locked = !layout || !canPlace(layout, id);
  const idLabel = sub ? "서브세션 ID" : "세션 ID";
  const copy = <AppMenuItem onAction={() => void copyId(idLabel, id)}>{idLabel} 복사</AppMenuItem>;
  return (
    <>
      <span
        data-row-menu
        className="absolute top-1/2 right-1 flex -translate-y-1/2 opacity-0 group-hover/row:opacity-100 group-has-focus-visible/row:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:static pointer-coarse:translate-y-0 pointer-coarse:opacity-100"
      >
        {(closed ? reopenable : manage) && (
          <RevealButton
            className="contents"
            buttonClassName="flex pointer-coarse:hidden"
            size="sm"
            {...(closed
              ? {
                  label: `${title} 다시 열기`,
                  tooltip: "다시 열기",
                  icon: <RotateCcwIcon />,
                  onClick: () => actions.reopen(conversation),
                }
              : {
                  label: `${title} ${closeLabel}`,
                  tooltip: closeLabel,
                  icon: <CircleSlashIcon />,
                  onClick: () => actions.close(conversation, trigger.current),
                })}
          />
        )}
        <AppMenu
          trigger={
            <RevealButton
              className="contents"
              buttonClassName="flex pointer-coarse:size-11"
              label={`${title} 메뉴`}
              size="sm"
              icon={<MoreHorizontalIcon />}
              ref={setTrigger}
            />
          }
          className="max-w-64 min-w-40 pointer-coarse:**:[[role=menuitem]]:min-h-11"
        >
          {!closed && manage && (
            <AppMenuItem onSelect={() => actions.rename(conversation, trigger.current)}>
              이름 바꾸기…
            </AppMenuItem>
          )}
          {layout && (
            <>
              {manage && <MenuSeparator />}
              {layout.pinned.includes(id) ? (
                <AppMenuItem onSelect={() => change((l) => unpinSession(l, id))}>고정 해제</AppMenuItem>
              ) : (
                <AppMenuItem isDisabled={locked} onSelect={() => change((l) => pinSession(l, id))}>
                  상단에 고정
                </AppMenuItem>
              )}
              <MenuSeparator />
              <MenuSection label="그룹으로 이동">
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
                  <AppMenuItem onSelect={() => change((l) => removeFromGroup(l, id))}>
                    그룹에서 제거
                  </AppMenuItem>
                </>
              )}
            </>
          )}
          {!closed && <MenuSeparator />}
          {!closed && copy}
          {!closed && manage && (
            <>
              <MenuSeparator />
              <AppMenuItem color="danger" onSelect={() => actions.close(conversation, trigger.current)}>
                {closeLabel}
              </AppMenuItem>
            </>
          )}
          {reopenable && <AppMenuItem onSelect={() => actions.reopen(conversation)}>다시 열기</AppMenuItem>}
          {closed && onHide && (
            <AppMenuItem isDisabled={hiding} onSelect={() => onHide(id)}>
              목록에서 제거
            </AppMenuItem>
          )}
          {closed && <MenuSeparator />}
          {closed && copy}
        </AppMenu>
      </span>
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
