import { Button } from "@develma/ui";
import type { SubsessionState } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronRightIcon, CornerLeftUpIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { previewOf } from "@/features/messages/bundles";
import { MessageBody } from "@/features/messages/MessageBody";
import { useAuthors } from "@/features/messages/useAuthors";
import { ItemLink } from "@/features/board/parts";
import { useOpenFor } from "@/hooks/useOpenFor";
import { cn } from "@/lib/utils";
import { CloseSubsessionDialog } from "./CloseSubsessionDialog";
import { useCanCloseConversation } from "./ConversationTitle";
import { useConversationView } from "./queries";

/** 머리의 「결과 · …」 줄 — 결과는 마크다운이라 표시(`**`·`` ` ``·목록 머리 등)를 걷은 평문으로, 줄은 이어 한 줄로 */
function resultPreview(
  resultText: string,
  mention: (kind: "a" | "u", id: string) => string | undefined,
): string {
  return previewOf(resultText, mention, Number.MAX_SAFE_INTEGER).replaceAll("\n", " ");
}

/** 서브세션 상태의 글 — 목록의 점·머리·앵커 글의 대상 줄이 함께 쓴다(서브세션 스펙 「화면」) */
export const SUBSESSION_STATE_LABEL: Record<SubsessionState, string> = {
  open: "진행 중",
  needs_attention: "확인 필요",
  closing: "닫는 중",
  closed: "닫힘",
};

const DOT_TONE: Record<SubsessionState, string> = {
  open: "bg-ui-accent",
  needs_attention: "bg-ui-warn-text",
  closing: "bg-ui-muted/60",
  closed: "border border-ui-muted/60",
};

/** 상태 점 — 색만으로 가르지 않게 글은 스크린 리더에 싣는다(`label` 이면 옆에 글도 보인다) */
export function SubsessionStateDot({ state, label = false }: { state: SubsessionState; label?: boolean }) {
  return (
    <span data-state={state} className="inline-flex shrink-0 items-center gap-1">
      <span aria-hidden className={cn("size-2 rounded-full", DOT_TONE[state])} />
      <span className={label ? "text-xs text-ui-muted" : "sr-only"}>{SUBSESSION_STATE_LABEL[state]}</span>
    </span>
  );
}

/**
 * 서브세션 머리(서브세션 스펙 「화면」) — 세션 화면 위 한 줄: 「↖ 본 세션 『제목』」 링크 · 상태 · 브리프 펼치기 · 「닫기」. 제목은 채널
 * 머리가 이미 그린다. 서브세션이 아니면(최상위 세션·새 세션 창) 아무것도 그리지 않는다. 「닫기」는 머리의 「세션 닫기」와 같은 판정
 * (`useCanCloseConversation`)과 같은 결과 대화상자
 */
export function SubsessionHeader({
  channelId,
  conversationId,
}: {
  channelId: string;
  conversationId: string;
}) {
  const conversation = useConversationView(conversationId).data;
  const sub = conversation?.subsession;
  const parent = useConversationView(sub?.parentConversationId ?? conversationId).data;
  const canClose = useCanCloseConversation(channelId, conversationId);
  const { mention } = useAuthors();
  const [brief, setBrief] = useState(false);
  const [closing, setClosing] = useOpenFor(conversationId, canClose);
  const opener = useRef<HTMLButtonElement>(null);
  const briefId = useId();
  if (!conversation || !sub) return null;
  const parentTitle = parent?.id === sub.parentConversationId ? parent.title : undefined;
  return (
    <div
      data-testid="subsession-header"
      className="flex flex-col gap-1 border-b bg-ui-sunken/30 px-4 py-1.5 text-sm"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Link
          to="/c/$channelId/s/$conversationId"
          params={{ channelId: conversation.channelId, conversationId: sub.parentConversationId }}
          className="flex min-w-0 items-center gap-1 text-ui-muted hover:text-ui-fg hover:underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
        >
          <CornerLeftUpIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">본 세션 ‘{parentTitle ?? "…"}’</span>
        </Link>
        <SubsessionStateDot state={sub.state} label />
        {sub.boardItem && (
          <ItemLink
            channelId={channelId}
            conversationId={conversationId}
            item={sub.boardItem}
            className="max-md:hidden"
          />
        )}
        <Button
          size="sm"
          color="neutral"
          buttonStyle="plain"
          aria-expanded={brief}
          aria-controls={briefId}
          onClick={() => setBrief((v) => !v)}
        >
          {brief ? <ChevronDownIcon /> : <ChevronRightIcon />}
          요청 내용
        </Button>
        <span className="flex-1" />
        {canClose && (
          <Button size="sm" color="neutral" ref={opener} onClick={() => setClosing(true)}>
            닫기
          </Button>
        )}
      </div>
      {/* 좁은 화면에서는 한 줄에 다 들어가지 않아 아래 줄에 둔다 */}
      {sub.boardItem && (
        <ItemLink
          channelId={channelId}
          conversationId={conversationId}
          item={sub.boardItem}
          className="md:hidden"
        />
      )}
      <div id={briefId} hidden={!brief} className="max-h-60 overflow-y-auto">
        {brief && <MessageBody bodyMd={sub.brief} />}
      </div>
      {sub.resultText !== undefined && conversation.closedAt !== undefined && (
        <p className="text-xs text-ui-muted">
          <span className="font-medium">결과</span> · {resultPreview(sub.resultText, mention)}
        </p>
      )}
      <CloseSubsessionDialog
        key={conversation.id}
        conversation={conversation}
        open={closing}
        onOpenChange={setClosing}
        returnFocus={opener}
      />
    </div>
  );
}
