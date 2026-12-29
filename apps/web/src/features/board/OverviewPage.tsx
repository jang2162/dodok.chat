import type { BoardOverview, BoardOverviewGroup } from "@dodok/shared";
import { Alert, Badge, Button } from "@develma/ui";
import { Link } from "@tanstack/react-router";
import { ListTodoIcon } from "lucide-react";
import { useState } from "react";
import { useChannels } from "@/api/queries";
import { OpenSidebarButton } from "@/app/layout/sidebarSheet";
import { GroupHeading, MoreButton, MoreFailed, Row } from "./BoardPanel";
import { useMyTurnTotal, useOverview, useOverviewItems } from "./queries";

const LABEL: Record<BoardOverviewGroup, { label: string; open: boolean }> = {
  mine: { label: "내가 할 것", open: true },
  in_progress: { label: "진행 중", open: true },
  waiting: { label: "대기 중", open: true },
  others: { label: "다른 사람이 할 것", open: false },
};

function Group({ group, total, items: first, nextCursor }: BoardOverview["groups"][number]) {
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
        total={total}
        open={open}
        listId={listId}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <>
          <ul id={listId} className="flex flex-col">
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
        </>
      )}
    </section>
  );
}

/** 사이드바의 「현황」 — 읽을 수 있는 채널의 항목을 내가 할 것부터 모은다(현황판 스펙 15절) */
export function OverviewPage() {
  const { data, isPending, refetch } = useOverview();
  return (
    <div data-testid="page-board" className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
        <OpenSidebarButton />
        <h1 className="text-base font-semibold">현황</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-3 py-3">
          {isPending ? (
            <p role="status" className="px-1 py-3 text-sm text-ui-muted">
              불러오는 중…
            </p>
          ) : !data ? (
            <Alert
              color="danger"
              action={
                <Button size="sm" color="neutral" onClick={() => void refetch()}>
                  다시 시도
                </Button>
              }
            >
              현황을 불러오지 못했습니다. 서버와 연결을 확인하세요.
            </Alert>
          ) : data.groups.length === 0 ? (
            <div className="flex flex-col items-center gap-1 px-6 py-16 text-center text-sm">
              <p className="font-medium">할 일이 없습니다</p>
              <p className="text-ui-muted">
                채널의 ‘현황’에서 진행 중이거나 확인이 필요한 항목이 여기에 모입니다.
              </p>
            </div>
          ) : (
            data.groups.map((g) => <Group key={g.group} {...g} />)
          )}
        </div>
      </div>
    </div>
  );
}

export function OverviewLink({ onNavigate }: { onNavigate?: (() => void) | undefined }) {
  const total = useMyTurnTotal().data ?? 0;
  return (
    <Link
      to="/board"
      onClick={() => onNavigate?.()}
      className="mt-1 flex h-8 items-center gap-2 rounded-ui px-2 text-sm text-ui-fg/80 outline-none hover:not-aria-[current=page]:bg-ui-hover hover:not-aria-[current=page]:text-ui-fg focus-visible:ring-2 focus-visible:ring-ui-focus aria-[current=page]:bg-ui-accent-soft aria-[current=page]:font-semibold aria-[current=page]:text-ui-accent-text"
    >
      <ListTodoIcon className="size-4 shrink-0 opacity-70" aria-hidden />
      <span className="flex-1">현황</span>
      {total > 0 && (
        <Badge color="warn">
          {total > 99 ? "99+" : total}
          <span className="sr-only">개, 내가 할 것</span>
        </Badge>
      )}
    </Link>
  );
}
