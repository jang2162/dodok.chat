import { Badge, IconButton } from "@develma/ui";
import { Link, useMatchRoute, useNavigate } from "@tanstack/react-router";
import {
  ChevronDownIcon,
  CircleSlashIcon,
  CopyIcon,
  ListIcon,
  PencilIcon,
  SquarePenIcon,
} from "lucide-react";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { useMyTurnCount } from "@/features/board/parts";
import { useChannelArchived } from "@/features/channels/archived";
import {
  CloseConversationDialog,
  ConversationTitle,
  RenameDialog,
  NEW_SESSION_TITLE,
  useCanCloseConversation,
} from "@/features/conversations/ConversationTitle";
import { useConversationPermissions } from "@/features/conversations/permissions";
import { useConversationView } from "@/features/conversations/queries";
import { useCloseSession } from "@/features/conversations/useCloseSession";
import { copyId } from "@/features/messages/copyId";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { useOpenFor } from "@/hooks/useOpenFor";
import { cn } from "@/lib/utils";
import { IconTooltip } from "@/ui/icon-tooltip";
import { LinkIconButton } from "@/ui/link-button";
import { HeaderOverflow, type OverflowItem } from "./HeaderOverflow";
import { type HeaderPanel, panelTabOf } from "./PanelTabs";
import { OpenSidebarButton } from "./sidebarSheet";

/** 세션 화면이 머리에 넘기는 것 — 세션 목록과 폭. 채널·에이전트 DM·그룹 DM 의 머리가 그대로 이어 준다 */
export type HeaderFrame = {
  /** 세션 목록이 옆에 펼쳐져 있다 */
  railShown: boolean;
  /** 세션 목록이 보인다 — 옆이든 시트든 */
  listOpen: boolean;
  /** 누른 버튼을 넘긴다 — 시트가 닫히면 초점이 그리로 돌아간다 */
  onToggleList: (opener: HTMLElement) => void;
  /** 늘 있는 여닫기 버튼 — 펼쳐 둔 목록이 저절로 접혔을 때 초점이 갈 자리 */
  listRef: RefObject<HTMLButtonElement | null>;
  /** 패널을 닫으면 초점이 돌아올 자리 — 마지막으로 연 패널의 버튼(좁은 화면은 「더 보기」) */
  panelRef: RefObject<HTMLAnchorElement | null>;
  /** 패널 버튼에 이름까지 보인다 */
  labels: boolean;
  /** 패널이 열려 자리가 없다 — 패널의 탭이 같은 일을 하므로 버튼을 걷는다 */
  tight: boolean;
};

/**
 * 대화 머리 — 채널, 에이전트 DM, 그룹 DM 이 같은 것을 쓴다. 왼쪽부터 메뉴(사이드바가 가려졌을 때)·세션 목록·제목 두 줄·`tools`·패널 버튼·「더 보기」.
 *
 * - 둘째 줄은 지금 세션이다. 목록이 옆에 펼쳐져 있으면 글자이고, 접혀 있으면(좁은 창·휴대폰) 누르면 목록이 열린다. 이름 바꾸기·ID 복사·닫기는
 *   「더 보기」 에 있다.
 * - 패널 버튼은 패널의 탭과 같은 차례·같은 그림이다. 휴대폰에서는 「더 보기」 의 맨 위로 간다.
 * - 새 세션은 목록이 펼쳐져 있으면 그 안의 버튼이 맡는다.
 */
export function ConversationHeader({
  testId,
  channelId,
  conversationId,
  frame,
  title,
  stretch = false,
  subtitle,
  leading,
  tools,
  panels,
  menu = [],
  sessions = true,
  canCreate,
  moreRef: given,
}: {
  testId: string;
  channelId: string;
  conversationId: string;
  frame: HeaderFrame;
  /** 첫 줄(`h1`) */
  title: ReactNode;
  /** 첫 줄이 글자뿐이라 세션 바꾸기의 누르는 자리를 거기까지 넓힌다 */
  stretch?: boolean;
  /** 둘째 줄의 세션 제목 뒤에 — 자리가 있을 때만 */
  subtitle?: ReactNode;
  /** 제목 앞(아바타) — 넓은 화면에만 */
  leading?: ReactNode;
  tools?: ReactNode;
  panels: readonly HeaderPanel[];
  /** 「더 보기」 에 더 둘 것 */
  menu?: readonly OverflowItem[];
  /** 거짓이면 세션이 없는 한 줄기 대화 */
  sessions?: boolean;
  canCreate: boolean;
  moreRef?: RefObject<HTMLElement | null>;
}) {
  const narrow = useIsNarrow();
  const navigate = useNavigate();
  const own = useRef<HTMLElement | null>(null);
  const moreRef = given ?? own;
  const { railShown } = frame;
  const isSession = sessions && conversationId !== NEW_CONVERSATION;
  const conversation = useConversationView(sessions ? conversationId : NEW_CONVERSATION).data;
  const archived = useChannelArchived();
  const { canManage } = useConversationPermissions(channelId);
  const canRename = isSession && conversation !== undefined && !archived && canManage(conversation);
  const [renaming, setRenaming] = useOpenFor(conversationId, canRename);
  const canClose = useCanCloseConversation(channelId, conversationId) && sessions;
  const closing = useCloseSession(conversationId, canClose, moreRef);
  const myTurn = useMyTurnCount(channelId);
  const { open, last } = useOpenPanel(panels, { channelId, conversationId });
  const params = { channelId, conversationId };
  const toPanel = (id: HeaderPanel) =>
    open === id ? ("/c/$channelId/s/$conversationId" as const) : panelTabOf(id).to;

  const idLabel = conversation?.subsession ? "서브세션 ID" : "세션 ID";
  const groups: OverflowItem[][] = [
    narrow
      ? panels.map((id) => {
          const { icon: Icon, label, title: name } = panelTabOf(id);
          return {
            key: id,
            label: id === "board" && myTurn > 0 ? `${label} (내 차례 ${myTurn})` : name,
            icon: <Icon />,
            onSelect: () => void navigate({ to: toPanel(id), params }),
          };
        })
      : [],
    [
      ...menu,
      ...(canRename
        ? [
            {
              key: "rename",
              label: "세션 이름 바꾸기",
              icon: <PencilIcon />,
              onSelect: () => setRenaming(true),
            },
          ]
        : []),
      ...(isSession && conversation
        ? [
            {
              key: "copy",
              label: `${idLabel} 복사`,
              icon: <CopyIcon />,
              immediate: true,
              onSelect: () => void copyId(idLabel, conversation.id),
            },
          ]
        : []),
    ],
    canClose
      ? [
          {
            key: "close",
            label: "세션 닫기",
            icon: <CircleSlashIcon />,
            destructive: true,
            onSelect: closing.close,
          },
        ]
      : [],
  ];
  const items = groups
    .filter((g) => g.length > 0)
    .flatMap((g, n) => g.map((item, k) => (n > 0 && k === 0 ? { ...item, separatorBefore: true } : item)));

  return (
    <header
      data-testid={testId}
      className={cn("flex h-14 shrink-0 items-center border-b", narrow ? "gap-1 pr-1 pl-2" : "gap-2 px-4")}
    >
      <OpenSidebarButton />
      {sessions && !narrow && (
        <IconButton
          label="세션 목록"
          size="sm"
          icon={<ListIcon />}
          ref={frame.listRef}
          aria-expanded={frame.listOpen}
          onClick={(e) => frame.onToggleList(e.currentTarget as HTMLElement)}
        />
      )}
      {!narrow && leading}
      <div className="relative isolate min-w-0 flex-1">
        {title}
        {sessions && (
          <div className="flex min-w-0 items-center gap-1 text-xs">
            {railShown ? (
              <ConversationTitle conversationId={conversationId} />
            ) : (
              <button
                type="button"
                ref={narrow ? frame.listRef : undefined}
                aria-label={`세션 목록, ${conversation?.title ?? NEW_SESSION_TITLE}`}
                aria-expanded={frame.listOpen}
                onClick={(e) => frame.onToggleList(e.currentTarget)}
                className={cn(
                  "flex max-w-full min-w-0 items-center gap-1 rounded-ui-sm outline-none",
                  stretch
                    ? "after:absolute after:-inset-x-1.5 after:-inset-y-1 after:-z-10 after:rounded-ui hover:after:bg-ui-hover focus-visible:after:ring-2 focus-visible:after:ring-ui-focus"
                    : "hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus",
                )}
              >
                <ConversationTitle conversationId={conversationId} />
                <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-ui-muted" />
              </button>
            )}
            {!narrow && !frame.tight && subtitle && (
              <>
                {(!isSession || conversation) && (
                  <span aria-hidden className="shrink-0 text-ui-muted">
                    ·
                  </span>
                )}
                {subtitle}
              </>
            )}
          </div>
        )}
      </div>
      {sessions && canCreate && isSession && !railShown && (
        <LinkIconButton
          label="새 세션"
          size="sm"
          icon={<SquarePenIcon />}
          className={cn(narrow && "size-11")}
          to="/c/$channelId/s/$conversationId"
          params={{ channelId, conversationId: NEW_CONVERSATION }}
        />
      )}
      {tools}
      {!narrow && !frame.tight && (
        <nav aria-label="패널 열기" className="flex shrink-0 items-center gap-0.5">
          {panels.map((id) => (
            <PanelLink
              key={id}
              id={id}
              to={toPanel(id)}
              params={params}
              open={open === id}
              count={id === "board" ? myTurn : 0}
              labelled={frame.labels}
              ref={id === last ? frame.panelRef : undefined}
            />
          ))}
        </nav>
      )}
      <HeaderOverflow
        items={items}
        large={narrow}
        triggerRefs={narrow ? [frame.panelRef, moreRef] : [moreRef]}
      />
      {canClose && <CloseConversationDialog {...closing.dialog} />}
      {conversation && canRename && (
        <RenameDialog
          key={conversation.id}
          conversation={conversation}
          open={renaming}
          onOpenChange={setRenaming}
          returnFocus={moreRef}
        />
      )}
    </header>
  );
}

/** 지금 열린 패널과, 닫으면 초점을 돌려줄 버튼(마지막으로 연 것, 없으면 맨 끝) */
function useOpenPanel(
  panels: readonly HeaderPanel[],
  params: { channelId: string; conversationId: string },
): { open: HeaderPanel | undefined; last: HeaderPanel | undefined } {
  const matchRoute = useMatchRoute();
  const open = panels.find((id) => matchRoute({ to: panelTabOf(id).to, params, fuzzy: id === "board" }));
  const [last, setLast] = useState(open);
  if (open !== undefined && open !== last) setLast(open);
  return { open, last: last !== undefined && panels.includes(last) ? last : panels.at(-1) };
}

function PanelLink({
  id,
  to,
  params,
  open,
  count,
  labelled,
  ref,
}: {
  id: HeaderPanel;
  to: "/c/$channelId/s/$conversationId" | ReturnType<typeof panelTabOf>["to"];
  params: { channelId: string; conversationId: string };
  open: boolean;
  count: number;
  labelled: boolean;
  ref?: RefObject<HTMLAnchorElement | null> | undefined;
}) {
  const { icon: Icon, label, title, badge } = panelTabOf(id);
  const name = count > 0 ? `${title}, ${badge} ${count}` : title;
  // 늘 감싼다 — 이름이 보이고 안 보이고에 따라 벗기면 링크가 새로 만들어져 초점을 잃는다
  return (
    <IconTooltip label={name} disabled={labelled}>
      <Link
        to={to}
        params={params as never}
        ref={ref}
        aria-label={name}
        aria-expanded={open}
        // 라우터가 다는 `aria-current` 는 패널을 닫는 주소에도 붙는다 — 열림은 `aria-expanded` 가 말한다
        activeProps={{ "aria-current": undefined }}
        className={cn(
          "flex h-(--ui-h-sm) min-w-(--ui-h-sm) items-center justify-center gap-1.5 rounded-ui px-2 text-sm whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ui-focus",
          open ? "bg-ui-accent-soft font-semibold text-ui-accent-text" : "hover:bg-ui-hover",
        )}
      >
        <Icon aria-hidden className="size-4 shrink-0" />
        {labelled && label}
        {count > 0 && (
          <Badge color="warn" aria-hidden>
            {count}
          </Badge>
        )}
      </Link>
    </IconTooltip>
  );
}
