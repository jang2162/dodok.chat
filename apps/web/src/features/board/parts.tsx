import type { BoardActor, BoardItemSummary } from "@dodok/shared";
import { Badge } from "@develma/ui";
import { Link } from "@tanstack/react-router";
import { ListTodoIcon } from "lucide-react";
import { useChannel } from "@/api/queries";
import { isChannelArchived } from "@/features/channels/archived";
import { useAuthors } from "@/features/messages/useAuthors";
import { cn } from "@/lib/utils";
import { IdentityAvatar } from "@/ui/identity-avatar";
import { stateText } from "./labels";
import { useBoardView } from "./queries";

const TIME = new Intl.DateTimeFormat("ko-KR", { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric" });
const FULL = new Intl.DateTimeFormat("ko-KR", {
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
export const fullTime = (iso: string) => FULL.format(new Date(iso));
export const shortTime = (iso: string) => {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? TIME.format(d) : DAY.format(d);
};

/** 이름 — 에이전트는 `@핸들`, 사람은 이름 */
export function useNames() {
  const { author } = useAuthors();
  const of = (who: BoardActor) => author({ authorType: who.type, authorId: who.id });
  return {
    author: of,
    name: (who: BoardActor) => {
      const a = of(who);
      return who.type === "agent" && a.handle ? `@${a.handle}` : a.name;
    },
  };
}
export function Face({ who }: { who: BoardActor }) {
  const a = useNames().author(who);
  return (
    <IdentityAvatar
      kind={who.type === "agent" ? "agent" : "person"}
      id={who.id}
      name={a.name}
      size={24}
      aria-hidden
      {...(a.handle ? { handle: a.handle } : {})}
      {...(a.avatarUrl ? { avatarUrl: a.avatarUrl } : {})}
    />
  );
}

/** 내 차례인 항목의 수 — 탭과 머리 버튼의 숫자. 보관한 채널에서는 할 수 있는 일이 없다 */
export function useMyTurnCount(channelId: string): number {
  const view = useBoardView(channelId).data;
  const channel = useChannel(channelId).data;
  return channel && isChannelArchived(channel) ? 0 : (view?.myTurn ?? 0);
}

/** 예외만 배지로 — 확인 필요의 이유와 승인 대기 */
export function StateBadge({ item }: { item: BoardItemSummary }) {
  if (item.status === "needs_you") return <Badge color="warn">{stateText(item)}</Badge>;
  if (item.approvalPending) return <Badge color="warn">승인 대기</Badge>;
  return null;
}

export const itemName = (item: { number: number | null; title: string }) =>
  item.number === null ? item.title : `${item.number}번 ${item.title}`;

/** 다른 화면에서 항목으로 가는 링크 — 서브세션 머리에 둔다 */
export function ItemLink({
  channelId,
  conversationId,
  item,
  className,
}: {
  channelId: string;
  conversationId: string;
  item: { id: string; number: number | null; title: string };
  className?: string;
}) {
  return (
    <Link
      to="/c/$channelId/s/$conversationId/board/$itemId"
      params={{ channelId, conversationId, itemId: item.id }}
      className={cn(
        "flex min-w-0 items-center gap-1 text-ui-muted hover:text-ui-fg hover:underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none",
        className,
      )}
    >
      <ListTodoIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{itemName(item)}</span>
    </Link>
  );
}
