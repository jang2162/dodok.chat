import type { BoardItemDetail, Message } from "@dodok/shared";
import { Button } from "@develma/ui";
import { Link } from "@tanstack/react-router";
import { ListTodoIcon } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { useChannelArchived } from "@/features/channels/archived";
import { toast } from "@/ui/toast";
import { stateText } from "./labels";
import { failText, useAcceptItem, useBoardItemsById, useCloseItem } from "./queries";

/** 요청하지 않았는데 에이전트가 현황에 올린 것 — 그 답 아래에서 받거나 지운다. 못 읽는 항목은 아무것도 드러내지 않는다 */
export function OwnItems({ ids, message }: { ids: readonly string[]; message: Message }) {
  const items = useBoardItemsById(ids).flatMap((q) => (q.data ? [q.data] : []));
  if (items.length === 0) return null;
  // 받은 뒤에도 제안이었던 것은 제안이라고 적는다
  const suggested = items.some((i) => i.activities.some((a) => a.kind === "suggested"));
  const title = suggested ? `현황에 제안 ${items.length}개` : `현황에 ${items.length}개 추가함`;
  return (
    <section aria-label={title} className="my-1 w-full max-w-md rounded-ui border bg-ui-card">
      <h4 className="flex items-center gap-2 px-3 pt-2.5 pb-1 text-sm font-semibold">
        <ListTodoIcon aria-hidden className="size-4 text-ui-muted" />
        {title}
      </h4>
      <ul>
        {items.map((item) => (
          <Row key={item.id} item={item} conversationId={message.conversationId} />
        ))}
      </ul>
    </section>
  );
}

function Row({ item, conversationId }: { item: BoardItemDetail; conversationId: string }) {
  const accept = useAcceptItem(item.id);
  const remove = useCloseItem(item.id);
  const archived = useChannelArchived();
  const link = useRef<HTMLAnchorElement>(null);
  // 누른 버튼이 사라진다 — 초점을 그 줄에 둔다
  const done = {
    onSuccess: () => link.current?.focus(),
    onError: (e: unknown) => toast.error(failText(e, "변경하지 못했습니다")),
  };
  const busy = accept.isPending || remove.isPending;
  // 아무도 손대지 않은 것만 여기서 지운다 — 그 뒤의 일은 항목에서
  const fresh = item.status === "suggested" || (item.status === "planned" && item.version === 1);
  let end: ReactNode;
  if (fresh && !archived)
    end = (
      <span className="flex gap-2">
        {item.status === "suggested" && (
          <Button
            size="sm"
            color="neutral"
            aria-label={`예정에 추가: ${item.title}`}
            loading={accept.isPending}
            disabled={busy}
            onClick={() => accept.mutate(item.version, done)}
          >
            예정에 추가
          </Button>
        )}
        <Button
          size="sm"
          color="neutral"
          buttonStyle="plain"
          aria-label={`제거: ${item.title}`}
          loading={remove.isPending}
          disabled={busy}
          onClick={() =>
            remove.mutate(
              {
                version: item.version,
                status: "canceled",
                text: item.status === "suggested" ? "제안을 제거했습니다" : "항목을 제거했습니다",
                force: false,
              },
              done,
            )
          }
        >
          제거
        </Button>
      </span>
    );
  else if (!fresh)
    end = (
      <span className="text-sm text-ui-muted">
        {item.status === "planned"
          ? "예정에 추가함"
          : item.status === "canceled" && item.number === null
            ? "제거함"
            : stateText(item)}
      </span>
    );
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t px-3 py-2 first:border-t-0">
      <Link
        ref={link}
        to="/c/$channelId/s/$conversationId/board/$itemId"
        params={{ channelId: item.channelId, conversationId, itemId: item.id }}
        className="min-w-0 flex-1 basis-44 rounded-ui text-sm leading-snug wrap-anywhere hover:underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
      >
        <bdi>{item.title}</bdi>{" "}
        {item.number !== null && <span className="text-ui-muted">{item.number}번</span>}
      </Link>
      {end}
    </li>
  );
}
