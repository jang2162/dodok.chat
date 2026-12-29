import { useSeat } from "@/features/channels/private";
import type { BoardActor, BoardGroup, BoardItemSummary, BoardView } from "@dodok/shared";
import { Alert, Button, IconButton, TextInput } from "@develma/ui";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronRightIcon, PlusIcon, SettingsIcon } from "lucide-react";
import { useDeferredValue, useRef, useState } from "react";
import { useCanManage, useMe } from "@/api/queries";
import { useChannelArchived } from "@/features/channels/archived";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { cn } from "@/lib/utils";
import { SELECTED_ROW } from "@/ui/selected";
import { BoardSettingsDialog } from "./BoardSettings";
import { ItemDialog } from "./dialogs";
import { ItemView } from "./ItemView";
import { GROUPS } from "./labels";
import { shortTime, StateBadge, useNames } from "./parts";
import { Projects, RefreshProjects } from "./Projects";
import { useBoardItems, useBoardView, useCreateBoard } from "./queries";

/** 이만큼 넘게 쌓이면 찾기 칸을 보인다 */
const SEARCH_FROM = 20;

type At = {
  channelId: string;
  conversationId: string;
  currentId?: string | undefined;
  view?: "main";
};

/** 줄의 둘째 줄 — 지금 누가 무엇을 하거나 기다리는지 한마디 */
function lineOf(item: BoardItemSummary, me: string | undefined, name: (who: BoardActor) => string): string {
  if (item.asking)
    return me !== undefined && item.asking.askedTo.includes(me)
      ? `${name({ type: "agent", id: item.asking.agentId })}의 질문 ${item.asking.count}개`
      : `${item.asking.askedTo.map((id) => name({ type: "user", id })).join(", ")} 님의 답을 기다리는 중`;
  if (item.waitingOn !== undefined)
    return item.wakeAt ? `${item.waitingOn} · ${shortTime(item.wakeAt)}에 확인` : item.waitingOn;
  if (item.status === "canceled") return "취소";
  if (item.status === "suggested" && item.origin) {
    const { kind, agentId, conversationTitle } = item.origin;
    const from = kind === "scan" ? "둘러보기" : conversationTitle && `대화 ‘${conversationTitle}’`;
    return [name({ type: "agent", id: agentId }), from].filter(Boolean).join(" · ");
  }
  return item.assignee ? name(item.assignee) : "";
}

/** 항목 한 줄. `at` 이 없으면 여러 채널의 현황이라 채널 이름을 앞에 적고, 누르면 그 채널에서 연다 */
export function Row({ item, at, channel }: { item: BoardItemSummary; at?: At; channel?: string }) {
  const { name } = useNames();
  const current = item.id === at?.currentId;
  const me = useMe().data?.user.id;
  const who = lineOf(item, me, name);
  const meta = [item.number === null ? "" : `${item.number}번`, who].filter(Boolean).join(" · ");
  const link = at
    ? ({
        to: "/c/$channelId/s/$conversationId/board/$itemId",
        params: { channelId: at.channelId, conversationId: at.conversationId, itemId: item.id },
        search: at.view ? { view: at.view } : {},
      } as const)
    : ({
        to: "/c/$channelId/board/$itemId",
        params: { channelId: item.channelId, itemId: item.id },
      } as const);
  return (
    <Link
      {...link}
      className={cn(
        "flex min-w-0 flex-col gap-0.5 rounded-ui px-2 py-2 hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none focus-visible:ring-inset",
        current && SELECTED_ROW,
      )}
    >
      <span className="flex min-w-0 items-start gap-2">
        <span className="line-clamp-2 min-w-0 flex-1 text-sm leading-snug wrap-anywhere">{item.title}</span>
        <StateBadge item={item} />
      </span>
      <span className="flex min-w-0 items-center gap-2 text-xs text-ui-muted">
        <span className="min-w-0 flex-1 truncate">
          {channel !== undefined && (
            <span className="text-ui-fg/80">
              #<bdi>{channel}</bdi> ·{" "}
            </span>
          )}
          {meta}
        </span>
        {item.unread && !current && (
          <span className="size-2 shrink-0 rounded-full bg-ui-accent">
            <span className="sr-only">읽지 않음</span>
          </span>
        )}
        <span className="shrink-0">{shortTime(item.lastActivityAt)}</span>
      </span>
    </Link>
  );
}

const Rows = ({ id, items, at }: { id?: string; items: BoardItemSummary[]; at: At }) => (
  <ul id={id} className="flex flex-col">
    {items.map((item) => (
      <li key={item.id}>
        <Row item={item} at={at} />
      </li>
    ))}
  </ul>
);

/** 묶음의 머리 — 누르면 접고 편다 */
export function GroupHeading({
  level,
  label,
  total,
  open,
  listId,
  onToggle,
}: {
  level: 2 | 3;
  label: string;
  total: number;
  open: boolean;
  listId: string;
  onToggle: () => void;
}) {
  const Icon = open ? ChevronDownIcon : ChevronRightIcon;
  const Heading = `h${level}` as const;
  return (
    <Heading>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={onToggle}
        className="flex w-full items-center gap-1 rounded-ui px-1 py-1.5 text-left text-sm font-semibold hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none [@media(hover:none)]:min-h-11"
      >
        <Icon aria-hidden className="size-4 text-ui-muted" />
        {label}
        <span className="font-normal text-ui-muted tabular-nums">{total}</span>
      </button>
    </Heading>
  );
}

export const MoreButton = ({ busy, onClick }: { busy: boolean; onClick: () => void }) => (
  <Button size="sm" color="neutral" buttonStyle="plain" className="w-full" loading={busy} onClick={onClick}>
    더 보기
  </Button>
);
export const MoreFailed = ({ retry }: { retry: () => void }) => (
  <Alert
    color="danger"
    action={
      <Button size="sm" color="neutral" onClick={retry}>
        다시 시도
      </Button>
    }
  >
    항목을 불러오지 못했습니다.
  </Alert>
);

function Group({
  boardId,
  group,
  label,
  first,
  total,
  startOpen,
  at,
}: {
  boardId: string;
  group: BoardGroup;
  label: string;
  first: BoardItemSummary[];
  total: number;
  startOpen: boolean;
  at: At;
}) {
  const [open, setOpen] = useState(startOpen);
  const [all, setAll] = useState(false);
  const rest = useBoardItems(boardId, { group }, open && all);
  const items = rest.data?.pages.flatMap((p) => p.data) ?? first;
  const listId = `board-${group}`;
  return (
    <section aria-label={label}>
      <GroupHeading
        level={3}
        label={label}
        total={total}
        open={open}
        listId={listId}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <>
          <Rows id={listId} items={items} at={at} />
          {rest.isError && <MoreFailed retry={() => void rest.refetch()} />}
          {(rest.data ? rest.hasNextPage : total > first.length) && !rest.isError && (
            <MoreButton
              busy={rest.isFetchingNextPage || (all && rest.isPending)}
              onClick={() => (all ? void rest.fetchNextPage() : setAll(true))}
            />
          )}
        </>
      )}
    </section>
  );
}

function Found({ boardId, q, at }: { boardId: string; q: string; at: At }) {
  const query = useBoardItems(boardId, { q }, true);
  if (query.isError) return <MoreFailed retry={() => void query.refetch()} />;
  if (query.isPending) return <Loading />;
  const items = query.data.pages.flatMap((p) => p.data);
  if (items.length === 0)
    return <p className="px-4 py-8 text-center text-sm text-ui-muted">검색 결과가 없습니다</p>;
  return (
    <>
      <Rows items={items} at={at} />
      {query.hasNextPage && (
        <MoreButton busy={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} />
      )}
    </>
  );
}

const Loading = () => (
  <p role="status" className="px-4 py-3 text-sm text-ui-muted">
    불러오는 중…
  </p>
);

function BoardList({
  board,
  view: { groups, projects, mayConnect },
  writable,
  at,
}: {
  board: NonNullable<BoardView["board"]>;
  view: BoardView;
  writable: boolean;
  at: At;
}) {
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [setting, setSetting] = useState(false);
  const settings = useRef<HTMLButtonElement>(null);
  const manage = useCanManage();
  const settable = writable && (manage || mayConnect);
  const [text, setText] = useState("");
  const q = useDeferredValue(text.trim());
  const add = useRef<HTMLButtonElement>(null);
  const count = groups.reduce((n, g) => n + g.total, 0);
  return (
    <div className="flex flex-col gap-2 px-3 py-3">
      {writable && (
        <div className="flex items-center justify-between gap-1">
          <Button
            ref={add}
            size="sm"
            color="neutral"
            startIcon={<PlusIcon />}
            onClick={() => setAdding(true)}
          >
            항목 추가
          </Button>
          <span className="flex items-center gap-1">
            <RefreshProjects boardId={board.id} channelId={at.channelId} projects={projects} />
            {settable && (
              <IconButton
                ref={settings}
                label="현황판 설정"
                size="sm"
                icon={<SettingsIcon />}
                onClick={() => setSetting(true)}
              />
            )}
          </span>
        </div>
      )}
      <Projects projects={projects} at={{ channelId: at.channelId, conversationId: at.conversationId }} />
      {(count > SEARCH_FROM || text !== "") && (
        <TextInput
          type="search"
          aria-label="항목 검색"
          placeholder="제목 검색"
          maxLength={100}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      )}
      {q !== "" ? (
        <Found boardId={board.id} q={q} at={at} />
      ) : count === 0 ? (
        <p className="px-4 py-8 text-center text-sm font-medium">항목이 없습니다</p>
      ) : (
        GROUPS.map(({ id, label, open }) => {
          const g = groups.find((x) => x.group === id);
          return (
            g && (
              <Group
                key={id}
                boardId={board.id}
                group={id}
                label={label}
                first={g.items}
                total={g.total}
                startOpen={open || g.items.some((i) => i.id === at.currentId)}
                at={at}
              />
            )
          );
        })
      )}
      {setting && (
        <BoardSettingsDialog
          board={board}
          projects={projects}
          manage={manage}
          open
          onOpenChange={setSetting}
          returnFocus={settings}
        />
      )}
      {adding && (
        <ItemDialog
          boardId={board.id}
          open
          onOpenChange={setAdding}
          returnFocus={add}
          onAdded={(item) =>
            void navigate({
              to: "/c/$channelId/s/$conversationId/board/$itemId",
              params: { channelId: at.channelId, conversationId: at.conversationId, itemId: item.id },
              search: at.view ? { view: at.view } : {},
            })
          }
        />
      )}
    </div>
  );
}

/** 현황판이 아직 없다 — 관리자는 만들고, 멤버는 누가 만들 수 있는지 안다 */
function NoBoard({ channelId, archived }: { channelId: string; archived: boolean }) {
  const admin = useSeat(channelId).canManage;
  const create = useCreateBoard(channelId);
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-10 text-center text-sm">
      <p className="font-medium">현황판이 없습니다</p>
      {!archived &&
        (admin ? (
          <>
            <p className="text-ui-muted">항목은 이 채널을 볼 수 있는 모두에게 보입니다.</p>
            <Button size="sm" loading={create.isPending} onClick={() => create.mutate()}>
              만들기
            </Button>
          </>
        ) : (
          <p className="text-ui-muted">관리자가 만들 수 있습니다.</p>
        ))}
    </div>
  );
}

/** 「현황」 탭 — 목록과 상세. `view=main` 이면 가운데 칸에서 목록 옆에 상세를 둔다 */
export function BoardPanel() {
  const { channelId, conversationId, itemId } = useParams({ strict: false }) as {
    channelId: string;
    conversationId: string;
    itemId?: string;
  };
  const { view } = useSearch({ strict: false }) as { view?: string };
  const narrow = useIsNarrow();
  const archived = useChannelArchived();
  const query = useBoardView(channelId);
  const main = view === "main" && !narrow;
  if (query.isPending) return <Loading />;
  if (query.isLoadingError)
    return (
      <div className="p-3">
        <Alert
          color="danger"
          action={
            <Button size="sm" color="neutral" onClick={() => void query.refetch()}>
              다시 시도
            </Button>
          }
        >
          현황을 불러오지 못했습니다. 서버와 연결을 확인하세요.
        </Alert>
      </div>
    );
  const { board } = query.data;
  if (!board) return <NoBoard channelId={channelId} archived={archived} />;
  const detail = itemId !== undefined && (
    <ItemView
      key={itemId}
      channelId={channelId}
      conversationId={conversationId}
      itemId={itemId}
      writable={!archived}
      wide={main}
    />
  );
  if (!main && detail) return detail;
  const list = (
    <BoardList
      // 채널을 옮기면 열어 둔 추가와 설정 창이 옮겨 간 현황판의 것이 되지 않게
      key={board.id}
      board={board}
      view={query.data}
      writable={!archived}
      at={{ channelId, conversationId, currentId: itemId, ...(main ? { view: "main" as const } : {}) }}
    />
  );
  if (!main) return list;
  return (
    <div className="flex min-h-0 flex-1">
      <div className="w-96 shrink-0 overflow-y-auto border-r">{list}</div>
      <div className="min-w-0 flex-1 overflow-y-auto">
        {detail || <p className="px-6 py-10 text-center text-sm text-ui-muted">항목을 선택하세요</p>}
      </div>
    </div>
  );
}
