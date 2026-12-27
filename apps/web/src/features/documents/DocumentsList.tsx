import type { DocumentSummary } from "@dodok/shared";
import { Badge, Button } from "@develma/ui";
import { Link, useParams } from "@tanstack/react-router";
import { FileTextIcon } from "lucide-react";
import { useAuthors } from "@/features/messages/useAuthors";
import { useConversationNames } from "@/features/search/conversationNames";
import { useDocuments } from "./queries";

const DAY = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric" });

/** 파일함의 「문서」 칸 — 패널에서는 그 대화 옆에, 전체 화면에서는 문서 전체 화면으로 연다 */
export function DocumentsList({
  channelId,
  q,
  wide,
  onClear,
}: {
  channelId: string | undefined;
  q: string;
  wide: boolean;
  onClear: () => void;
}) {
  const query = useDocuments(channelId, q);
  const items = query.data?.pages.flatMap((p) => p.data) ?? [];
  const { author } = useAuthors();
  const nameOf = useConversationNames({ includeArchived: true });
  const at = useParams({ strict: false }) as { conversationId?: string };
  if (query.isPending)
    return (
      <p role="status" className="px-4 py-3 text-sm text-ui-muted">
        불러오는 중…
      </p>
    );
  if (query.isLoadingError)
    return (
      <div className="flex flex-col items-start gap-2 px-4 py-3">
        <p role="alert" className="text-sm text-ui-danger-text">
          문서를 불러오지 못했습니다. 서버와 연결을 확인하세요.
        </p>
        <Button size="sm" color="neutral" onClick={() => void query.refetch()}>
          다시 시도
        </Button>
      </div>
    );
  if (items.length === 0)
    return (
      <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-sm text-ui-muted">
        {q ? (
          <>
            <p>검색 결과가 없습니다</p>
            <Button size="sm" color="neutral" onClick={onClear}>
              필터 초기화
            </Button>
          </>
        ) : (
          <>
            <p className="font-medium text-ui-fg">문서가 없습니다</p>
            <p>
              {query.data.pages[0]?.agentsPublish
                ? "에이전트에게 ‘문서로 정리해 줘’라고 요청하거나, 파일이나 메시지에서 ‘문서로 만들기’를 누르세요."
                : "에이전트에게 HTML이나 마크다운 파일을 요청한 뒤, 그 파일에서 ‘문서로 만들기’를 누르세요. 메시지로도 만들 수 있습니다."}
            </p>
          </>
        )}
      </div>
    );
  const row = (d: DocumentSummary) => {
    const place = wide ? (nameOf(d.channelId) ?? "") : d.conversationTitle;
    const inner = (
      <>
        <FileTextIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-ui-muted" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">
              <bdi>{d.title}</bdi>
            </span>
            {d.shared && <Badge>공개 중</Badge>}
          </span>
          <span className="truncate text-xs text-ui-muted">
            {[
              author({ authorType: d.author.type, authorId: d.author.id }).name,
              DAY.format(new Date(d.updatedAt)),
              d.version > 1 ? `버전 ${d.version}` : "",
              d.channelArchived ? "보관됨" : "",
              place,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
      </>
    );
    const cls =
      "flex gap-2.5 px-4 py-2.5 hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none focus-visible:ring-inset";
    return wide || !at.conversationId || !channelId ? (
      <Link to="/d/$documentId" params={{ documentId: d.id }} search={{}} className={cls}>
        {inner}
      </Link>
    ) : (
      <Link
        to="/c/$channelId/s/$conversationId/d/$documentId"
        params={{ channelId, conversationId: at.conversationId, documentId: d.id }}
        search={{}}
        className={cls}
      >
        {inner}
      </Link>
    );
  };
  return (
    <>
      <ul className="divide-y">
        {items.map((d) => (
          <li key={d.id}>{row(d)}</li>
        ))}
      </ul>
      {query.isFetchNextPageError && (
        <p role="alert" className="px-4 py-2 text-sm text-ui-danger-text">
          문서를 더 불러오지 못했습니다. 서버와 연결을 확인하세요.
        </p>
      )}
      {query.hasNextPage && (
        <div className="flex justify-center py-3">
          <Button
            size="sm"
            color="neutral"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            더 보기
          </Button>
        </div>
      )}
    </>
  );
}
