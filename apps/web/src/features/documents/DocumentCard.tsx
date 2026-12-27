import type { Message } from "@dodok/shared";
import { Badge, Button } from "@develma/ui";
import { useNavigate } from "@tanstack/react-router";
import { FileTextIcon } from "lucide-react";
import { useDocument } from "./queries";

const DAY = new Intl.DateTimeFormat("ko-KR", {
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** 글에 적힌 문서 주소를 카드로 — 메시지 링크 카드와 같은 길이라 메시지의 저장 모양은 바뀌지 않는다(옛 앱에서는 보통 링크다) */
function DocumentCard({ id, message }: { id: string; message: Message }) {
  const { data: doc, isError, refetch } = useDocument(id);
  const navigate = useNavigate();
  if (doc === undefined && !isError)
    return <div aria-hidden className="h-[62px] w-full max-w-md rounded-ui border" />;
  if (!doc)
    return (
      <div
        data-slot="document-card"
        className="flex max-w-md items-center gap-2 rounded-ui border px-3 py-2 text-sm text-ui-muted"
      >
        <FileTextIcon aria-hidden className="size-4 shrink-0" />
        <span className="flex-1">
          {isError ? "문서를 불러오지 못했습니다" : "문서를 볼 수 없습니다. 삭제됐거나 권한이 없습니다."}
        </span>
        {isError && (
          <Button size="sm" color="neutral" onClick={() => void refetch()}>
            다시 시도
          </Button>
        )}
      </div>
    );
  const open = () =>
    void navigate({
      to: "/c/$channelId/s/$conversationId/d/$documentId",
      // 문서를 만든 대화가 아니라 지금 보는 대화의 패널에 연다
      params: { channelId: message.channelId, conversationId: message.conversationId, documentId: id },
    });
  return (
    <button
      type="button"
      data-slot="document-card"
      onClick={open}
      aria-label={`문서 ${doc.title} 열기`}
      className="flex w-full max-w-md items-center gap-3 rounded-ui border bg-ui-card px-3 py-2.5 text-left hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-ui bg-ui-accent-soft text-ui-accent-text">
        <FileTextIcon aria-hidden className="size-4.5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-semibold" title={doc.title}>
          <bdi>{doc.title}</bdi>
        </span>
        <span className="truncate text-xs text-ui-muted">
          {doc.version > 1 ? `버전 ${doc.version} · ` : ""}
          {DAY.format(new Date(doc.updatedAt))}
        </span>
      </span>
      {doc.shared && <Badge>공개 중</Badge>}
    </button>
  );
}

export function DocumentCards({ ids, message }: { ids: readonly string[]; message: Message }) {
  if (ids.length === 0) return null;
  return (
    <div className="my-1 flex flex-col gap-1.5">
      {ids.map((id) => (
        <DocumentCard key={id} id={id} message={message} />
      ))}
    </div>
  );
}
