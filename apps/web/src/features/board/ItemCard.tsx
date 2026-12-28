import { findBoardItemLinks, type Message } from "@dodok/shared";
import { Button } from "@develma/ui";
import { useNavigate } from "@tanstack/react-router";
import { ListTodoIcon } from "lucide-react";
import { useMemo } from "react";
import { stateText } from "./labels";
import { useNames } from "./parts";
import { useBoardItem } from "./queries";

/** 글에 적힌 항목 주소를 카드로(문서 카드와 같은 길). 못 읽는 항목은 제목도 번호도 드러내지 않는다 */
function ItemCard({ id, message }: { id: string; message: Message }) {
  const { data: item, isError, refetch } = useBoardItem(id);
  const { name } = useNames();
  const navigate = useNavigate();
  if (item === undefined && !isError)
    return <div aria-hidden className="h-[62px] w-full max-w-md rounded-ui border" />;
  if (!item)
    return (
      <div
        data-slot="board-item-card"
        className="flex max-w-md items-center gap-2 rounded-ui border px-3 py-2 text-sm text-ui-muted"
      >
        <ListTodoIcon aria-hidden className="size-4 shrink-0" />
        <span className="flex-1">
          {isError
            ? "항목을 불러오지 못했습니다"
            : "항목을 볼 수 없습니다. 권한이 없거나 주소가 잘못됐습니다."}
        </span>
        {isError && (
          <Button size="sm" color="neutral" onClick={() => void refetch()}>
            다시 시도
          </Button>
        )}
      </div>
    );
  const open = () =>
    void (item.channelId === message.channelId
      ? navigate({
          to: "/c/$channelId/s/$conversationId/board/$itemId",
          params: { channelId: item.channelId, conversationId: message.conversationId, itemId: id },
        })
      : navigate({
          to: "/c/$channelId/board/$itemId",
          params: { channelId: item.channelId, itemId: id },
        }));
  return (
    <button
      type="button"
      data-slot="board-item-card"
      onClick={open}
      aria-label={`현황판 ${item.number ?? ""}번 ${item.title} 열기`}
      className="flex w-full max-w-md items-center gap-3 rounded-ui border bg-ui-card px-3 py-2.5 text-left hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-ui bg-ui-accent-soft text-ui-accent-text">
        <ListTodoIcon aria-hidden className="size-4.5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-semibold" title={item.title}>
          <bdi>{item.title}</bdi>
        </span>
        <span className="truncate text-xs text-ui-muted">
          {[
            item.number === null ? "" : `${item.number}번`,
            stateText(item),
            item.assignee ? name(item.assignee) : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
    </button>
  );
}

export function ItemCards({ message }: { message: Message }) {
  const shown = message.kind === "normal" && message.deletedAt === undefined;
  const links = useMemo(
    () => (shown ? findBoardItemLinks(message.bodyMd, window.location.origin) : []),
    [shown, message.bodyMd],
  );
  if (links.length === 0) return null;
  return (
    <div className="my-1 flex flex-col gap-1.5">
      {links.map(({ itemId }) => (
        <ItemCard key={itemId} id={itemId} message={message} />
      ))}
    </div>
  );
}
