import type { BoardOverview, BoardOverviewGroup } from "@dodok/shared";
import { Alert, Button } from "@develma/ui";
import { type ReactNode, useState } from "react";
import { useAgents, useChannels } from "@/api/queries";
import { OpenSidebarButton } from "@/app/layout/sidebarSheet";
import { isArchived } from "@/features/agents/archived";
import { GroupHeading, MoreButton, MoreFailed, Row } from "@/features/board/BoardPanel";
import { useOverview, useOverviewItems } from "@/features/board/queries";
import { LinkButton } from "@/ui/link-button";
import { ApprovalRows, useShownApprovals } from "./ApprovalRows";
import { FirstSteps } from "./FirstSteps";
import { useHomeApprovals, usePendingApprovals } from "./queries";
import { RecentList } from "./RecentList";

/** 앱을 열면 보이는 화면 — 내가 답할 승인, 최근 대화, 여러 채널의 현황(현황판 스펙 15절)을 한데 모은다 */
export function HomePage() {
  const channels = useChannels().data;
  const approvals = useHomeApprovals();
  const overview = useOverview();
  const pending = usePendingApprovals();
  const groups = overview.data?.groups ?? [];
  const mine = groups.find((g) => g.group === "mine");
  const rest = groups.filter((g) => g.group !== "mine");
  const shown = useShownApprovals(approvals.data?.data);
  const loading = approvals.isPending || overview.isPending;
  // 다시 받지 못하면 앞서 받은 것이 남아 있다 — 그것만 보고 할 일이 없다고 하지 않는다
  const nothing = approvals.isSuccess && overview.isSuccess && shown.length === 0 && groups.length === 0;

  return (
    <div data-testid="page-home" className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
        <OpenSidebarButton />
        <h1 className="text-base font-semibold">홈</h1>
      </header>
      <div className="@container min-h-0 flex-1 overflow-y-auto">
        {channels?.length === 0 && (
          <div className="px-4">
            <FirstSteps />
          </div>
        )}
        {/* 좁으면 내가 할 것, 최근 대화, 나머지 순이다. 넓으면 최근 대화가 오른쪽 칸으로 간다 */}
        <div className="mx-auto grid w-full max-w-5xl gap-x-10 gap-y-4 px-3 py-4 @max-[52rem]:max-w-3xl @[52rem]:grid-cols-[minmax(0,1fr)_21rem] @[52rem]:grid-rows-[auto_1fr]">
          <div className="flex min-w-0 flex-col gap-2">
            {approvals.isError && (
              <Failed retry={() => void approvals.refetch()} busy={approvals.isFetching}>
                승인 요청을 불러오지 못했습니다. 서버와 연결을 확인하세요.
              </Failed>
            )}
            {overview.isError && (
              <Failed retry={() => void overview.refetch()} busy={overview.isFetching}>
                현황을 불러오지 못했습니다. 서버와 연결을 확인하세요.
              </Failed>
            )}
            {loading && (
              <p role="status" className="px-1 py-1.5 text-sm text-ui-muted">
                {/* 오프라인이면 요청을 쉬고 있다가 다시 연결될 때 부른다 */}
                {approvals.fetchStatus === "paused" || overview.fetchStatus === "paused"
                  ? "오프라인이라 승인 요청과 현황을 불러올 수 없습니다. 다시 연결되면 표시됩니다."
                  : "불러오는 중…"}
              </p>
            )}
            {nothing && channels?.length !== 0 && <Nothing />}
            <p role="status" className="sr-only">
              {pending > 0 && `승인 요청 ${pending}개`}
            </p>
            {/* 답할 승인이 먼저다(시간이 정해져 있다). 모두 답해도 결과가 남아 있는 동안은 그대로 둔다 */}
            {(mine ?? shown[0]) && (
              <Group {...(mine ?? { group: "mine", total: 0, items: [] })} more={pending}>
                {shown.length > 0 && (
                  <ApprovalRows shown={shown} listed={approvals.data?.data ?? []} pending={pending} />
                )}
              </Group>
            )}
          </div>
          <RecentList className="@[52rem]:col-start-2 @[52rem]:row-span-2 @[52rem]:row-start-1" />
          <div className="flex min-w-0 flex-col gap-4 empty:hidden">
            {rest.map((g) => (
              <Group key={g.group} {...g} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

const Failed = ({ children, retry, busy }: { children: ReactNode; retry: () => void; busy: boolean }) => (
  <Alert
    color="danger"
    action={
      <Button size="sm" color="neutral" loading={busy} onClick={retry}>
        다시 시도
      </Button>
    }
  >
    {children}
  </Alert>
);

function Nothing() {
  const agents = useAgents().data;
  if (agents?.every(isArchived))
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-12 text-center text-sm">
        <div className="flex flex-col gap-1">
          <p className="font-medium">연결한 에이전트가 없습니다</p>
          <p className="text-balance text-ui-muted">
            에이전트를 연결하면 승인 요청과 맡긴 일이 여기에 모입니다.
          </p>
        </div>
        <LinkButton size="sm" to="/settings/connection/new">
          연결 추가
        </LinkButton>
      </div>
    );
  return (
    <div className="flex flex-col items-center gap-1 px-6 py-12 text-center text-sm">
      <p className="font-medium">할 일이 없습니다</p>
      <p className="text-balance text-ui-muted">
        에이전트의 승인 요청과 채널의 ‘현황’에서 진행 중이거나 확인이 필요한 항목이 여기에 모입니다.
      </p>
    </div>
  );
}

type OverviewGroup = BoardOverview["groups"][number];
const LABEL: Record<BoardOverviewGroup, { label: string; open: boolean }> = {
  mine: { label: "내가 할 것", open: true },
  in_progress: { label: "진행 중", open: true },
  waiting: { label: "대기 중", open: true },
  others: { label: "다른 사람이 할 것", open: false },
};

function Group({
  group,
  total,
  items: first,
  nextCursor,
  more = 0,
  children,
}: OverviewGroup & {
  /** 현황판 밖의 것 */
  more?: number;
  children?: ReactNode;
}) {
  const { label, open: startOpen } = LABEL[group];
  const [open, setOpen] = useState(startOpen);
  const [all, setAll] = useState(false);
  const rest = useOverviewItems(group, open && all);
  const channels = useChannels().data;
  const items = rest.data?.pages.flatMap((p) => p.data) ?? first;
  const listId = `overview-${group}`;
  return (
    <section aria-label={label}>
      <GroupHeading
        level={2}
        label={label}
        total={total + more}
        open={open}
        listId={listId}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <div id={listId}>
          {children}
          <ul className="flex flex-col">
            {items.map((item) => (
              <li key={item.id}>
                <Row item={item} channel={channels?.find((c) => c.id === item.channelId)?.name ?? ""} />
              </li>
            ))}
          </ul>
          {rest.isError && <MoreFailed retry={() => void rest.refetch()} />}
          {(rest.data ? rest.hasNextPage : nextCursor !== undefined) && !rest.isError && (
            <MoreButton
              busy={rest.isFetchingNextPage || (all && rest.isPending)}
              onClick={() => (all ? void rest.fetchNextPage() : setAll(true))}
            />
          )}
        </div>
      )}
    </section>
  );
}
