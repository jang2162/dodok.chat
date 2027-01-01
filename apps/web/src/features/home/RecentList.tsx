import { Alert, Badge, Button } from "@develma/ui";
import type { RecentConversation } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import { shortTime } from "@/features/board/parts";
import { useConversationUnread } from "@/features/reads/useUnread";
import { useConversationPlace } from "@/features/search/conversationNames";
import { cn } from "@/lib/utils";
import { COUNT_BADGE } from "@/ui/countBadge";
import { useHomeApprovals, useRecentConversations } from "./queries";

/** 나란히 설 때와 위아래로 설 때 보이는 수. 좁으면 그 아래에 진행 중인 일이 있다 */
const MAX = 9;
const ONLY_WIDE = "@max-[52rem]:nth-[n+6]:hidden";

/** 최근에 글이 온 대화 — 어느 채널에 있었는지 몰라도 이어서 연다 */
export function RecentList({ className }: { className?: string }) {
  const { data, isError, isFetching, refetch } = useRecentConversations();
  const waiting = new Set(useHomeApprovals().data?.data.map((e) => e.approval.conversationId));
  if (data?.length === 0 || (!data && !isError)) return null;
  return (
    <section aria-label="최근 대화" className={cn("flex min-w-0 flex-col gap-1", className)}>
      <h2 className="px-2 py-1.5 text-sm font-semibold">최근 대화</h2>
      {data ? (
        <ul className="flex flex-col">
          {data.slice(0, MAX).map((c) => (
            <li key={c.id} className={ONLY_WIDE}>
              <RecentRow conversation={c} waiting={waiting.has(c.id)} />
            </li>
          ))}
        </ul>
      ) : (
        <Alert
          color="danger"
          action={
            <Button size="sm" color="neutral" loading={isFetching} onClick={() => void refetch()}>
              다시 시도
            </Button>
          }
        >
          최근 대화를 불러오지 못했습니다.
        </Alert>
      )}
    </section>
  );
}

function RecentRow({ conversation: c, waiting }: { conversation: RecentConversation; waiting: boolean }) {
  const mark = useConversationUnread(c.id);
  const mentions = mark?.mentions ?? 0;
  const { title, place } = useConversationPlace()(c);
  return (
    <Link
      to="/c/$channelId/s/$conversationId"
      params={{ channelId: c.channelId, conversationId: c.id }}
      className="flex min-w-0 flex-col gap-0.5 rounded-ui px-2 py-2 hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none focus-visible:ring-inset"
    >
      <span className="flex min-w-0 items-start gap-2">
        <span className={cn("min-w-0 flex-1 truncate text-sm leading-snug", mark?.unread && "font-semibold")}>
          {title}
        </span>
        {waiting && <Badge color="warn">답 필요</Badge>}
      </span>{" "}
      <span className="flex min-w-0 items-center gap-2 text-xs text-ui-muted">
        <span className="min-w-0 flex-1 truncate">
          <bdi className="text-ui-fg/80">{place}</bdi>
        </span>
        {mentions > 0 ? (
          <span className={COUNT_BADGE}>
            <span aria-hidden>{mentions > 99 ? "99+" : mentions}</span>
            <span className="sr-only">나를 멘션한 메시지 {mentions}개</span>
          </span>
        ) : (
          mark?.unread && (
            <span className="size-2 shrink-0 rounded-full bg-ui-accent">
              <span className="sr-only">읽지 않음</span>
            </span>
          )
        )}
        <time dateTime={c.lastMessageAt} className="shrink-0">
          {shortTime(c.lastMessageAt)}
        </time>
      </span>
    </Link>
  );
}
