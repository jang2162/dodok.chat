import { Button, MenuSeparator, TextInput } from "@develma/ui";
import { RevealButton } from "@/ui/reveal-button";
import { Field } from "@/ui/field";
import { SIDEBAR_LIMITS } from "@dodok/shared";
import { ChevronDownIcon, ChevronRightIcon, MoreHorizontalIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { cn } from "@/lib/utils";
import { AppMenu, AppMenuItem } from "@/ui/app-menu";
import { useAfterClose } from "@/ui/useAfterClose";

import type { useSectionDnd } from "./dnd";
import type { Group } from "./groups";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/** 묶음을 만드는 버튼에 붙인다 — 마지막 묶음을 지우면 초점이 여기로 온다. 값은 머리의 `noun` 과 같다 */
export const GROUP_CREATE_ATTR = "data-group-create";

/** 이 묶음을 지운 뒤 초점이 갈 자리 — 다음 묶음의 머리, 없으면 앞, 그것도 없으면 만들기 버튼 */
function focusAfterRemove(handle: HTMLElement | null, noun: string): HTMLElement | null {
  // 사이드바와 세션 목록은 한 화면에 함께 있다 — 만들기 버튼까지 든 가장 가까운 조상 안에서만 찾는다
  const create = `[${GROUP_CREATE_ATTR}="${noun}"]`;
  let root = handle?.parentElement ?? null;
  while (root && !root.querySelector(create)) root = root.parentElement;
  if (!handle || !root) return null;
  const handles = [...root.querySelectorAll<HTMLElement>(`[data-group-handle="${noun}"]`)];
  const at = handles.indexOf(handle);
  return handles[at + 1] ?? handles[at - 1] ?? root.querySelector<HTMLElement>(create);
}

/**
 * 묶음 머리(사이드바 개인 섹션·세션 그룹) — 이름(누르면 접기·펴기), 접혔을 때 안 읽은 것이 있으면 점, 「⋯」(이름 바꾸기·위로·아래로·
 * 지우기 — 확인을 거친다). 저장은 부르는 쪽이 한다
 */
export function GroupHeader({
  group,
  index,
  count,
  unread,
  marks,
  listId,
  noun,
  removeNote,
  dnd,
  roomy = false,
  onCollapse,
  onRename,
  onMove,
  onRemove,
}: {
  group: Group;
  index: number;
  count: number;
  /** 접힌 묶음 안에 안 읽은 것이 있는가 */
  unread: boolean;
  /** 접힌 묶음의 이름 줄 끝에 보일 것 */
  marks?: ReactNode;
  /** 접고 펴는 목록의 id(aria-controls) */
  listId: string;
  /** 「섹션」·「그룹」 — 메뉴와 대화상자의 이름 */
  noun: string;
  /** 지우기 확인의 본문 — 무엇이 없어지고 무엇이 남는지 */
  removeNote: string;
  /** 끌어다 놓기 — 머리 전체가 마우스·터치 손잡이이자 항목을 놓는 자리, 키보드는 이름 단추에서 스페이스 */
  dnd: Pick<ReturnType<typeof useSectionDnd>, "headerRef" | "headerProps" | "handleRef" | "handleProps">;
  /** 터치 화면에서 누르는 자리를 44px 로(세션 그룹) — 사이드바는 줄 높이가 촘촘해 쓰지 않는다 */
  roomy?: boolean;
  onCollapse: (collapsed: boolean) => void;
  onRename: (name: string) => void;
  onMove: (index: number) => void;
  onRemove: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const handle = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const afterClose = useAfterClose(removing);
  const Chevron = group.collapsed ? ChevronRightIcon : ChevronDownIcon;
  const showDot = group.collapsed && unread;
  return (
    <div
      ref={dnd.headerRef}
      {...dnd.headerProps}
      className="group/section flex touch-manipulation items-center gap-1 rounded-ui pt-2 pr-1 pl-1 data-over:bg-ui-hover data-over:ring-1 data-over:ring-ui-focus"
    >
      <button
        ref={(el) => {
          handle.current = el;
          dnd.handleRef(el);
        }}
        {...dnd.handleProps}
        data-group-handle={noun}
        type="button"
        aria-expanded={!group.collapsed}
        aria-controls={listId}
        onClick={() => onCollapse(!group.collapsed)}
        // 스페이스는 끌기 들기·놓기다 — 단추의 스페이스 누르기(keyup 의 클릭)로 접히지 않게. 접기는 엔터·클릭
        onKeyUp={(e) => {
          if (e.code === "Space") e.preventDefault();
        }}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1 rounded-ui px-1 py-0.5 text-left text-xs font-medium text-ui-muted outline-none hover:text-ui-fg focus-visible:ring-2 focus-visible:ring-ui-focus",
          roomy && "pointer-coarse:min-h-11",
        )}
      >
        <Chevron className="size-3.5 shrink-0" aria-hidden />
        <span className={cn("truncate", showDot && "font-semibold text-ui-fg")}>{group.name}</span>
        {showDot && (
          <>
            <span data-section-unread aria-hidden className="size-1.5 shrink-0 rounded-full bg-ui-fg" />
            <span className="sr-only"> (안 읽음)</span>
          </>
        )}
        {group.collapsed && marks}
      </button>
      <AppMenu
        trigger={
          <RevealButton
            label={`${group.name} ${noun} 메뉴`}
            size="sm"
            icon={<MoreHorizontalIcon />}
            className="opacity-0 group-hover/section:opacity-100 has-focus-visible:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:opacity-100"
            buttonClassName={cn("flex text-ui-muted", roomy && "pointer-coarse:size-11")}
          />
        }

        className={cn(roomy && "pointer-coarse:**:[[role=menuitem]]:min-h-11")}
      >
        <AppMenuItem onSelect={() => setRenaming(true)}>이름 바꾸기</AppMenuItem>
        <AppMenuItem isDisabled={index === 0} onSelect={() => onMove(index - 1)}>
          위로 이동
        </AppMenuItem>
        <AppMenuItem isDisabled={index === count - 1} onSelect={() => onMove(index + 1)}>
          아래로 이동
        </AppMenuItem>
        <MenuSeparator />
        <AppMenuItem
          color="danger"
          onSelect={() => {
            // 메뉴가 닫히며 초점이 「⋯」로 돌아온 뒤다
            returnFocus.current = document.activeElement as HTMLElement | null;
            setRemoving(true);
          }}
        >
          삭제
        </AppMenuItem>
      </AppMenu>
      <GroupNameDialog
        open={renaming}
        onOpenChange={setRenaming}
        title={`${noun} 이름 바꾸기`}
        submitLabel="저장"
        initial={group.name}
        onSubmit={onRename}
      />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`‘${group.name}’ ${noun}을 삭제할까요?`}
        description={removeNote}
        confirmLabel="삭제"
        destructive
        returnFocus={returnFocus}
        onConfirm={() => {
          // 지우면 이 머리가 대화상자와 함께 사라진다 — 닫힌 뒤에 초점부터 옮기고 지운다
          const next = focusAfterRemove(handle.current, noun);
          returnFocus.current = next;
          afterClose(() => {
            next?.focus();
            onRemove();
          });
          setRemoving(false);
        }}
      />
    </div>
  );
}

/** 묶음 이름 대화상자 — 만들기·이름 바꾸기가 함께 쓴다. 이름은 앞뒤 공백을 깎아 1~40자(섹션·그룹의 상한이 같다) */
export function GroupNameDialog({
  open,
  onOpenChange,
  title,
  submitLabel,
  initial = "",
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  submitLabel: string;
  initial?: string;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState(initial);
  // 열 때마다 처음 값에서 시작한다
  useEffect(() => {
    if (open) setName(initial);
  }, [open, initial]);
  const trimmed = name.trim();
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!trimmed) return;
    onSubmit(trimmed);
    onOpenChange(false);
  }
  return (
    <AppDialog open={open} onOpenChange={onOpenChange} title={title}>
      <form onSubmit={submit} className="grid gap-4">
        <Field label="이름">
          <TextInput
            value={name}
            maxLength={SIDEBAR_LIMITS.nameMax}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <DialogActions>
          <Button type="submit" disabled={!trimmed}>
            {submitLabel}
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}
