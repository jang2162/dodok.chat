import { Button, SearchInput, Segment, SegmentedControl } from "@develma/ui";
import { LinkButton } from "@/ui/link-button";
import type { Conversation } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { qk } from "@/api/queries";
import { ItemsContext, useItemDnd } from "@/features/grouping/dnd";
import { HideAllButton, useHideFocus } from "@/features/hide/HideButton";
import { useHide } from "@/features/hide/useHide";
import { cn } from "@/lib/utils";
import { NEW_CONVERSATION } from "@/features/messages/timeline";

import { IconTooltip } from "@/ui/icon-tooltip";
import { useConversationUnread } from "@/features/reads/useUnread";
import { WorkMark } from "@/features/work/RowMarks";
import { SessionWorkProvider, useSessionWork, useSessionWorkOf } from "@/features/work/sessionWork";
import { forgetConversations } from "./cache";
import { DATE_GROUP_LABEL, groupByDate, useToday } from "./dateGroups";
import { useConversationPermissions } from "./permissions";
import {
  useConversationActivity,
  useConversationAncestors,
  useConversationList,
  useSubsessions,
} from "./queries";
import { CreateGroupButton, SessionGroups } from "./SessionGroups";
import { arrangeSessions } from "./sessionLayout";
import { useSessionLayout, useSessionLayoutLease } from "./sessionLayoutQueries";
import { SELECTED_ROW } from "@/ui/selected";
import { openRowMenu, SessionRowMenu } from "./SessionRowMenu";
import { SubsessionStateDot } from "./SubsessionHeader";
import { useFillRest } from "./useFillRest";
import { type SessionActions, useSessionActions } from "./useSessionActions";
import { useChannelArchived } from "@/features/channels/archived";

/** 제목 검색을 서버에 묻기 전에 기다리는 시간 — 글자마다 요청이 나가지 않게 */
export const SEARCH_DEBOUNCE_MS = 250;

const TIME = new Intl.DateTimeFormat("ko-KR", { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric" });
const FULL = new Intl.DateTimeFormat("ko-KR", { dateStyle: "full", timeStyle: "short" });

/** 줄의 단추 둘(닫기·⋯)이 드러난 동안(마우스 화면) 링크 오른쪽에 비울 자리 — 제목과 읽지 않음 표시가 단추에 덮이지 않게 */
const ROOM_FOR_BUTTONS =
  "pointer-fine:group-hover/row:pr-18 pointer-fine:group-has-focus-visible/row:pr-18 pointer-fine:group-has-aria-expanded/row:pr-18";

/** 줄의 버튼들이 덮는 동안(마우스 화면) 비킨다 */
const COVERED =
  "pointer-fine:group-hover/row:hidden pointer-fine:group-has-focus-visible/row:hidden pointer-fine:group-has-aria-expanded/row:hidden";

/** 마지막 활동 — 오늘이면 시각, 아니면 날짜. covered 면 줄의 단추들이 이 자리를 덮는 동안(마우스 화면) 비킨다 */
function ActivityTime({ iso, covered }: { iso: string; covered: boolean }) {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return (
    <time
      dateTime={iso}
      title={FULL.format(d)}
      className={cn("shrink-0 text-xs text-ui-muted", covered && COVERED)}
    >
      {today ? TIME.format(d) : DAY.format(d)}
    </time>
  );
}

/**
 * 채널의 세션 목록(채널 세션 스펙 「웹」 장) — 넓은 화면은 타임라인 왼쪽 칸, 좁은 화면은 시트 안에 같은 것을 그린다(배치는 부르는 쪽).
 * 「열림/닫힘」 필터, 제목 검색(서버 `q`), 최근 활동순, 지금 세션은 `aria-current`. 「새 세션」은 만들 수 있는 사람에게만(정책·역할 —
 * `useConversationPermissions`). 읽지 않음 점·멘션 배지는 줄마다 읽음 쪽(features/reads)의 그 세션 값을 듣는다 — 현황 전·실패·끊김이면 그리지 않는다. `onPick` 은 항목·「새 세션」을 눌렀을 때 —
 * 시트를 닫으려고. 칸이 떠 있는 동안 새 글로 순서를 올린다(`useConversationActivity`).
 * 「열림」에서 검색하지 않을 때는 내 고정·그룹으로 묶는다(세션 그룹 스펙 G3·G12) — 배치를 받지 못했으면 묶지 않은 한 줄기다.
 * `byDate` 면(DM — 에이전트 DM 스펙 3.2) 줄을 날짜 묶음(오늘·어제·이번 주·이전)으로 나눠 그린다.
 * 「닫힘」에서는 다시 열 수 있는 사람(만든 사람·세션 관리자·admin 이상)의 줄마다 「제거」, 필터 옆에 「모두 제거」(비활성 항목 숨김
 * 스펙 4.4). 「모두 제거」의 수는 받아 둔 쪽의 줄만 센다 — 서버는 그 채널에서 다룰 수 있는 닫힌 세션을 모두 숨긴다
 */
export function ConversationList({
  channelId,
  conversationId,
  onPick,
  inSheet = false,
  byDate = false,
}: {
  channelId: string;
  conversationId: string;
  onPick?: () => void;
  /** 좁은 화면 시트 안 — 머리 오른쪽을 시트의 닫기 단추 자리만큼 비운다(패널 시트 머리 `PanelTabs` 와 같은 pr-12) */
  inSheet?: boolean;
  byDate?: boolean;
}) {
  const [status, setStatus] = useState<"open" | "closed">("open");
  const [input, setInput] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const next = input.trim();
    if (next === q) return;
    const timer = setTimeout(() => setQ(next), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [input, q]);
  const list = useConversationList(channelId, status, q);
  useConversationActivity(channelId);
  useSessionLayoutLease(channelId);
  const folds = useSubsessionFolds(conversationId);
  const { canCreate, canManage } = useConversationPermissions(channelId);
  const searchId = useId();
  const statusRef = useRef<HTMLDivElement>(null);
  // 줄이 모두 사라지면 고른 「닫힘」으로
  const focus = useHideFocus(() => statusRef.current?.querySelector<HTMLElement>('[aria-checked="true"]'));
  const hiding = useHide({
    one: (id) => `/conversations/${id}/hide`,
    all: `/channels/${channelId}/conversations/hide-inactive`,
    apply: (qc, ids) => forgetConversations(qc, channelId, ids),
    invalidate: [qk.channelConversationLists(channelId)],
  });
  const hideable =
    status === "closed"
      ? list.conversations.filter((c) => c.closedAt !== undefined && canManage(c)).map((c) => c.id)
      : [];
  const archived = useChannelArchived();
  const navRef = useRef<HTMLElement>(null);
  /**
   * 빠질 줄의 옆 줄로 초점을 — 누른 때의 차례를 적어 두고(답이 올 때는 줄이 이미 빠졌다) 빠진 뒤에 부를 것을 준다. 묶어 그린 차례는 화면이
   * 안다. 그 사이 다른 곳으로 간 초점은 뺏지 않는다
   */
  const leaving = (id: string) => {
    const rows = navRef.current?.querySelectorAll<HTMLElement>("[data-session]") ?? [];
    const ids = [...rows].map((el) => el.dataset.session ?? "");
    return () => {
      const at = document.activeElement;
      if (at === null || at === document.body || navRef.current?.contains(at) || at.closest("[role=dialog]"))
        focus.moveAfter(id, ids);
    };
  };
  const { actions, dialogs } = useSessionActions(conversationId, leaving);
  const hide = useLatest((id: string) => hiding.hide(id, leaving(id)));
  const work = useSessionWork(channelId, list.conversations);

  return (
    <nav
      ref={navRef}
      aria-label="세션 목록"
      data-testid="conversation-list"
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className={cn("flex items-center gap-2 px-3 pt-3", inSheet && "pr-12")}>
        <h2 className="flex-1 text-sm font-semibold">세션</h2>
        {canCreate && (
          <LinkButton
            size="sm"
            color="neutral"
            to="/c/$channelId/s/$conversationId"
            params={{ channelId, conversationId: NEW_CONVERSATION }}
            onClick={onPick}
          >
            <PlusIcon />새 세션
          </LinkButton>
        )}
      </div>
      <div className="flex flex-col gap-2 px-3 py-2">
        <div className="flex items-center gap-1">
          <div ref={statusRef}>
            <SegmentedControl
              size="sm"
              aria-label="세션 상태"
              value={status}
              onChange={(v) => setStatus(v as typeof status)}
            >
              <Segment value="open">열림</Segment>
              <Segment value="closed">닫힘</Segment>
            </SegmentedControl>
          </div>
          {status === "open" && q === "" && (
            <CreateGroupButton key={channelId} channelId={channelId} inSheet={inSheet} />
          )}
          {hideable.length > 0 && (
            <span className="ml-auto">
              <HideAllButton
                key={channelId}
                count={hideable.length}
                pending={hiding.pending}
                onHideAll={() => hiding.hideAll(hideable, () => focus.moveToHead(hideable))}
              />
            </span>
          )}
        </div>
        <label htmlFor={searchId} className="sr-only">
          세션 제목 검색
        </label>
        <SearchInput
          className="w-full"
          id={searchId}
          placeholder="제목 검색"
          value={input}
          maxLength={80}
          onChange={(e) => setInput(e.target.value)}
          onClear={() => setInput("")}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
        <SessionWorkProvider value={work}>
          <ListBody
            list={list}
            status={status}
            searching={q !== ""}
            channelId={channelId}
            conversationId={conversationId}
            onPick={onPick}
            byDate={byDate}
            rows={{
              hideable,
              hiding: hiding.pending,
              onHide: hide,
              register: focus.register,
              actions,
              canManage: (c) => !archived && canManage(c),
            }}
            folds={folds}
          />
        </SessionWorkProvider>
      </div>
      {dialogs}
    </nav>
  );
}

function ListBody({
  list,
  status,
  searching,
  channelId,
  conversationId,
  onPick,
  byDate,
  rows: rowProps,
  folds,
}: {
  rows: RowProps;
  folds: Folds;
  list: ReturnType<typeof useConversationList>;
  status: "open" | "closed";
  searching: boolean;
  channelId: string;
  conversationId: string;
  onPick?: () => void;
  byDate: boolean;
}) {
  // 자정을 넘기면 묶음(오늘·어제…)과 줄의 시각·날짜 표시를 다시 센다
  const today = useToday();
  const view = useSessionLayout(channelId).data;
  const arranged =
    view && status === "open" && !searching
      ? arrangeSessions({ layout: view.layout, known: view.conversations, listed: list.conversations })
      : undefined;
  const grouped = arranged !== undefined && (arranged.pinned.length > 0 || arranged.groups.length > 0);
  useFillRest({
    channelId,
    // 다른 상태·채널의 앞 결과를 보이는 동안이나 목록을 통째로 다시 받는 동안에는 잇지 않는다
    enabled: grouped && !list.isPlaceholderData && (!list.isFetching || list.isFetchingNextPage),
    restCount: arranged?.rest.length ?? 0,
    hasNextPage: list.hasNextPage,
    isFetchingNextPage: list.isFetchingNextPage,
    isError: list.isError,
    fetchNextPage: () => void list.fetchNextPage({ cancelRefetch: false }),
  });
  if (list.data === undefined) {
    return list.isError ? (
      <div className="flex flex-col items-start gap-2 px-1.5 text-sm text-ui-muted">
        세션 목록을 불러오지 못했습니다
        <Button size="sm" color="neutral" onClick={() => void list.refetch()}>
          다시 시도
        </Button>
      </div>
    ) : (
      <p role="status" className="px-1.5 text-sm text-ui-muted">
        불러오는 중…
      </p>
    );
  }
  if (!grouped && (arranged?.rest ?? list.conversations).length === 0) {
    return (
      <p className="px-1.5 text-sm text-ui-muted">
        {searching
          ? "검색 결과가 없습니다"
          : status === "open"
            ? "열린 세션이 없습니다"
            : "닫힌 세션이 없습니다"}
      </p>
    );
  }
  /** container 를 주면 끌 수 있는 줄이다(null 은 「기타」) */
  const items = (conversations: readonly Conversation[], container?: string | null, listId?: string) => (
    <ul id={listId} className="flex flex-col gap-0.5">
      {conversations.map((c) => {
        const row = {
          channelId,
          conversation: c,
          current: c.id === conversationId,
          currentId: conversationId,
          onPick,
          rows: rowProps,
          folds,
        };
        return container === undefined ? (
          <ConversationItem key={c.id} {...row} />
        ) : (
          <DraggableItem key={c.id} {...row} container={container} />
        );
      })}
    </ul>
  );
  const ungrouped = (rows: readonly Conversation[], container?: null) =>
    byDate
      ? groupByDate(rows, today).map(({ group, conversations }, i) => (
          // 같은 머리가 두 번 나올 수 있다(`groupByDate`) — 자리 번호를 키에 싣는다
          <div key={`${group}:${i}`} role="group" aria-label={DATE_GROUP_LABEL[group]} className="mb-1">
            <h3 aria-hidden className="px-1.5 pt-2 pb-1 text-xs font-medium text-ui-muted">
              {DATE_GROUP_LABEL[group]}
            </h3>
            {items(conversations, container)}
          </div>
        ))
      : items(rows, container);
  return (
    <>
      {arranged ? (
        <SessionGroups
          channelId={channelId}
          arranged={arranged}
          visibleWhenCollapsed={[conversationId, ...folds.ancestors]}
          renderRows={items}
          renderRest={(rows) => (
            <ItemsContext ids={rows.map((c) => c.id)} sectionId={null}>
              {ungrouped(rows, null)}
            </ItemsContext>
          )}
        />
      ) : (
        ungrouped(list.conversations)
      )}
      {list.hasNextPage && (
        <Button
          size="sm"
          color="neutral"
          buttonStyle="plain"
          className="mt-1 w-full"
          disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {list.isFetchingNextPage ? "불러오는 중…" : "더 보기"}
        </Button>
      )}
    </>
  );
}

/** 줄마다의 단추가 쓰는 것 — 동작, 바꿀 권한, 닫힌 줄의 「목록에서 제거」, 초점 자리 등록 */
type RowProps = {
  actions: SessionActions;
  canManage: (conversation: Conversation) => boolean;
  hideable: readonly string[];
  hiding: boolean;
  register: (id: string) => (el: HTMLButtonElement | null) => void;
  onHide: (id: string) => void;
};

/** 늘 같은 함수로 마지막 것을 부른다 — 줄의 `memo` 를 깨지 않게 */
function useLatest<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}

/**
 * 서브세션 줄의 펼침(서브세션 스펙 「화면」 — 부모 아래 들여 쓴 줄, 접기). 기본은 접힘이고 지금 세션의 조상(부모·조부모)은 펼친다 — 서브세션을
 * 보고 있으면 그 자리가 목록에 보이게. 누르면 그 줄만 기본값을 덮는다
 */
type Folds = {
  /** 지금 세션의 조상 */
  ancestors: readonly string[];
  expanded: (id: string) => boolean;
  toggle: (id: string) => void;
};

function useSubsessionFolds(conversationId: string): Folds {
  const ancestors = useConversationAncestors(conversationId);
  const [overrides, setOverrides] = useState<Readonly<Record<string, boolean>>>({});
  const expanded = (id: string) => overrides[id] ?? ancestors.includes(id);
  return {
    ancestors,
    expanded,
    toggle: (id) => setOverrides((prev) => ({ ...prev, [id]: !expanded(id) })),
  };
}

/** 서브세션이 있는 줄의 접기 단추 — 수는 서버가 싣는 `subsessionCount` */
function FoldButton({ conversation, folds }: { conversation: Conversation; folds: Folds }) {
  const open = folds.expanded(conversation.id);
  return (
    <IconTooltip label={`‘${conversation.title}’의 서브세션 ${conversation.subsessionCount ?? 0}개`}>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`‘${conversation.title}’의 서브세션 ${conversation.subsessionCount ?? 0}개`}
        onClick={() => folds.toggle(conversation.id)}
        className="flex size-6 shrink-0 items-center justify-center rounded-ui-sm text-ui-muted hover:bg-ui-hover hover:text-ui-fg focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
      >
        {open ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
      </button>
    </IconTooltip>
  );
}

/**
 * 한 세션 아래 서브세션 줄들 — 펼쳤을 때만 받는다(`useSubsessions`). 줄은 상태 점(진행 중·확인 필요·닫는 중·닫힘)·제목, 손자가 있으면
 * 그 아래 한 단 더. 열림·닫힘 거름과 제목 검색은 최상위 줄에만 걸고 자식은 상태와 상관없이 모두 보인다(상태는 점이 말한다)
 */
function SubsessionRows({
  channelId,
  parentId,
  currentId,
  onPick,
  folds,
  rows,
  parentOpen,
}: {
  channelId: string;
  parentId: string;
  /** 조상이 모두 열려 있다 — 아니면 서브세션을 다시 열 수 없다(서버 409) */
  parentOpen: boolean;
  rows: RowProps;
  currentId: string;
  onPick?: () => void;
  folds: Folds;
}) {
  const children = useSubsessions(channelId, parentId).data;
  if (children === undefined || children.length === 0) return null;
  return (
    <ul aria-label="서브세션" className="ml-3 flex flex-col gap-0.5 border-l pl-1.5">
      {children.map((c) => {
        const current = c.id === currentId;
        const manage = rows.canManage(c);
        const hasMenu = manage && (c.closedAt === undefined || parentOpen);
        return (
          <li key={c.id} data-subsession={c.id}>
            <div
              className={cn(
                "group/row relative flex items-center gap-0.5 rounded-ui",
                current && "bg-ui-accent-soft",
              )}
              onContextMenu={openRowMenu}
            >
              {c.subsessionCount !== undefined && <FoldButton conversation={c} folds={folds} />}
              <Link
                to="/c/$channelId/s/$conversationId"
                params={{ channelId, conversationId: c.id }}
                aria-current={current ? "page" : undefined}
                onClick={onPick}
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-2 rounded-ui px-1.5 py-1 text-sm hover:not-aria-[current=page]:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none",
                  current && SELECTED_ROW,
                  hasMenu && ROOM_FOR_BUTTONS,
                  c.subsession?.state === "closed" && "text-ui-muted",
                )}
              >
                {c.subsession && <SubsessionStateDot state={c.subsession.state} />}
                <span className="min-w-0 flex-1 truncate">{c.title}</span>
                <SessionWorkMark
                  id={c.id}
                  folded={c.subsessionCount !== undefined && !folds.expanded(c.id)}
                  covered={hasMenu}
                />
              </Link>
              {hasMenu && (
                <SessionRowMenu
                  channelId={channelId}
                  conversation={c}
                  manage={manage}
                  canReopen={parentOpen}
                  actions={rows.actions}
                />
              )}
            </div>
            {c.subsessionCount !== undefined && folds.expanded(c.id) && (
              <SubsessionRows
                channelId={channelId}
                parentId={c.id}
                currentId={currentId}
                onPick={onPick}
                folds={folds}
                rows={rows}
                parentOpen={parentOpen && c.closedAt === undefined}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** 그 세션에서 도는 일. 접힌 줄은 서브세션의 것까지 모아 보이고, 펼치면 서브세션의 줄에 보인다 */
function SessionWorkMark({ id, folded, covered }: { id: string; folded: boolean; covered: boolean }) {
  return <WorkMark work={useSessionWorkOf(id, folded)} className={cn("shrink-0", covered && COVERED)} />;
}

type ItemProps = {
  channelId: string;
  conversation: Conversation;
  current: boolean;
  currentId: string;
  onPick?: () => void;
  rows: RowProps;
  folds: Folds;
};

/** 끌 수 있는 줄(묶은 목록에서만) — 「닫힘」·검색 결과·배치를 받지 못한 목록의 줄은 `ConversationItem` 그대로다 */
function DraggableItem({ container, ...props }: ItemProps & { container: string | null }) {
  const { conversation } = props;
  return <ConversationItem {...props} dnd={useItemDnd(conversation.id, conversation.title, container)} />;
}

function ConversationItem({
  channelId,
  conversation,
  current,
  currentId,
  onPick,
  rows,
  folds,
  dnd,
}: ItemProps & { dnd?: ReturnType<typeof useItemDnd> }) {
  const mark = useConversationUnread(conversation.id);
  const unread = mark?.unread === true && !current;
  const mentions = mark?.mentions ?? 0;
  const hasChildren = conversation.subsessionCount !== undefined;
  const folded = hasChildren && !folds.expanded(conversation.id);
  // 답할 것이 있으면 언제 것인지보다 그것이 먼저다 — 좁은 칸에서 제목이 밀리지 않게 시각 자리에 둔다
  const { needsReply } = useSessionWorkOf(conversation.id, folded);
  const closed = conversation.closedAt !== undefined;
  const manage = rows.canManage(conversation);
  const hideable = rows.hideable.includes(conversation.id);
  // 배치를 받았거나 바꿀 권한이 있을 때만 「⋯」가 있다(SessionRowMenu) — 없으면 날짜가 비키지 않는다
  const hasLayout = useSessionLayout(channelId).data !== undefined;
  const hasMenu = manage || (closed ? hideable : hasLayout);
  // 재고 움직이는 것은 펼친 서브세션까지 한 덩어리지만, 손잡이는 접기 단추와 링크뿐이다 — 서브세션 줄을 끌어 부모가 딸려 오거나 메뉴의
  // 대화상자에서 글자를 긁다 끌기가 시작되지 않게
  const {
    style,
    "data-dnd-node": node,
    "data-dragging": lifted,
    "data-over": over,
    ...handle
  } = dnd?.rowProps ?? {};
  return (
    <li
      ref={dnd?.rowRef}
      style={style}
      data-session={conversation.id}
      data-dnd-node={node}
      data-dragging={lifted}
      className="data-dragging:opacity-40"
    >
      <div
        data-over={over}
        onContextMenu={openRowMenu}
        // 손가락 화면에서는 「⋯」가 링크 옆에 선다 — 고른 줄의 바탕이 그 앞에서 끊기지 않게
        className={cn(
          "group/row relative flex items-center gap-0.5 rounded-ui data-over:ring-1 data-over:ring-ui-focus",
          current && "bg-ui-accent-soft",
        )}
      >
        <div {...handle} className="flex min-w-0 flex-1 touch-manipulation items-center gap-0.5">
          {hasChildren && <FoldButton conversation={conversation} folds={folds} />}
          <Link
            to="/c/$channelId/s/$conversationId"
            params={{ channelId, conversationId: conversation.id }}
            aria-current={current ? "page" : undefined}
            data-unread={unread || undefined}
            onClick={onPick}
            className={cn(
              "flex min-w-0 flex-1 items-center gap-2 rounded-ui px-1.5 py-1.5 text-sm hover:not-aria-[current=page]:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none",
              current && SELECTED_ROW,
              hasMenu && ROOM_FOR_BUTTONS,
            )}
          >
            <span className={cn("min-w-0 flex-1 truncate", unread && "font-semibold")}>
              {conversation.title}
            </span>
            {mentions > 0 && (
              <span
                data-slot="mention-badge"
                className="shrink-0 rounded-full bg-ui-accent px-1.5 text-xs font-semibold text-ui-on-accent"
              >
                <span aria-hidden>{mentions > 99 ? "99+" : mentions}</span>
                <span className="sr-only">{`나를 멘션한 메시지 ${mentions}개`}</span>
              </span>
            )}
            {unread && mentions === 0 && (
              <span data-slot="unread-dot" className="size-2 shrink-0 rounded-full bg-ui-accent">
                <span className="sr-only">읽지 않음</span>
              </span>
            )}
            <SessionWorkMark id={conversation.id} folded={folded} covered={hasMenu} />
            {!needsReply && (
              <ActivityTime iso={conversation.lastMessageAt ?? conversation.createdAt} covered={hasMenu} />
            )}
          </Link>
        </div>
        {hasMenu && (
          <SessionRowMenu
            channelId={channelId}
            conversation={conversation}
            manage={manage}
            actions={rows.actions}
            onHide={hideable ? rows.onHide : undefined}
            hiding={rows.hiding}
            register={rows.register}
          />
        )}
      </div>
      {hasChildren && folds.expanded(conversation.id) && (
        <SubsessionRows
          channelId={channelId}
          parentId={conversation.id}
          currentId={currentId}
          onPick={onPick}
          folds={folds}
          rows={rows}
          parentOpen={!closed}
        />
      )}
    </li>
  );
}
