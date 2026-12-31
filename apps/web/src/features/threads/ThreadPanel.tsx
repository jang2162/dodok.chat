import { Button } from "@develma/ui";
import { LinkButton } from "@/ui/link-button";
import { useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";
import { ApiRequestError, NetworkError } from "@/api/http";
import { DROP_BLOCKED, FileDropZone } from "@/features/attachments/FileDropZone";
import { ArchivedNotice } from "@/features/channels/ArchivedNotice";
import { useChannelArchived } from "@/features/channels/archived";
import { ClosedNotice } from "@/features/conversations/ClosedNotice";
import { useClosedFocus, useConversationClosed } from "@/features/conversations/closed";
import { useConversationView } from "@/features/conversations/queries";
import { Composer } from "@/features/composer/Composer";
import { useSendMessage } from "@/features/composer/useSendMessage";
import { MessageList } from "@/features/messages/MessageList";
import { type PendingActions, PendingActionsContext } from "@/features/messages/pendingActions";
import { StreamingBubble } from "@/features/runs/StreamingBubble";
import { useChannelBubbles } from "@/features/runs/useChannelBubbles";
import { useTimelineState } from "@/features/messages/useTimeline";
import { isThreadMissing, touchRecentThread } from "./queries";
import { registerReplyBox } from "./threadOpener";

/**
 * 스레드 패널(`/c/$channelId/s/$conversationId/t/$rootId`, 스레드·검색 스펙 4.2) — 그 세션의 스레드. 바깥 틀(넓은 화면 오른쪽 패널 ↔ 좁은 화면 전체 시트·탭 머리·
 * 닫기)은 부모인 ChannelPage 의 `PanelTabs` 가 맡는다 — 설정·활동과 같은 자리의 탭 하나다.
 * 안쪽은 스레드마다 새로 그린다 — 다른 스레드로 옮겨도 이 라우트 컴포넌트는 남는데, 스레드에 묶인 안쪽 상태가 옮겨 간
 * 스레드로 넘어가지 않게
 */
export function ThreadPanel() {
  const { channelId, conversationId, rootId } = useParams({ strict: false }) as {
    channelId: string;
    conversationId: string;
    rootId: string;
  };
  return (
    <ThreadBody
      key={`${channelId}:${conversationId}:${rootId}`}
      channelId={channelId}
      conversationId={conversationId}
      rootId={rootId}
    />
  );
}

type ThreadProps = { channelId: string; conversationId: string; rootId: string };

function ThreadBody({ channelId, conversationId, rootId }: ThreadProps) {
  const qc = useQueryClient();
  const thread = useTimelineState(channelId, conversationId, rootId);
  // 받은 스레드만 최근으로(오프라인 사본 대상) — 없는 루트 주소가 실제 스레드를 밀어내지 않게
  const known = thread.timeline !== undefined;
  useEffect(() => {
    if (known) touchRecentThread(qc, channelId, conversationId, rootId);
  }, [known, qc, channelId, conversationId, rootId]);

  if (!known && thread.error)
    return (
      <ThreadUnavailable
        channelId={channelId}
        conversationId={conversationId}
        error={thread.error}
        onRetry={thread.refetch}
      />
    );
  return (
    <ThreadView channelId={channelId} conversationId={conversationId} rootId={rootId} loading={!known} />
  );
}

/**
 * 루트·답글 목록(스트리밍 버블·카드·첨부·승인 — 채널 목록과 같은 행), 스레드 작성기.
 * 받는 중에도 작성기는 그린다 — 「스레드에서 답하기」 뒤 곧바로 친 글이 갈 곳이 있게(받은 뒤에도 같은 작성기다).
 * 보관한 채널이면 작성기 대신 안내만(채널 보관 스펙 「웹」 절), 닫힌 세션도 안내만(「다시 열기」는 세션 작성기 자리 하나에만)
 */
function ThreadView({ channelId, conversationId, rootId, loading }: ThreadProps & { loading: boolean }) {
  const archived = useChannelArchived();
  const closed = useConversationClosed();
  const closedFocus = useClosedFocus();
  const conversation = useConversationView(conversationId).data;
  const bubbleRunIds = useChannelBubbles(channelId, conversationId, rootId);
  const { retry, discard } = useSendMessage(channelId, conversationId, rootId);
  // 쓸 수 없는 스레드에서 누른 「스레드에서 답하기」 는 여기서 끝난다 — 나중에 다시 열렸을 때 답글 칸이 뒤늦게 초점을 가져가지 않게
  const writable = !archived && !(closed && conversation !== undefined);
  useEffect(() => (writable ? undefined : registerReplyBox(rootId, () => {})), [writable, rootId]);
  // 스레드의 보내는 중 항목 — 채널 목록의 것(ChannelPage)과 따로 둔다
  const pendingActions = useMemo<PendingActions>(
    () => ({ retry: (id) => void retry(id).catch(() => undefined), discard }),
    [retry, discard],
  );
  return (
    <PendingActionsContext.Provider value={pendingActions}>
      <FileDropZone
        data-testid="thread-panel"
        className="flex min-h-0 flex-1 flex-col"
        label="스레드에 첨부"
        blocked={archived ? DROP_BLOCKED.archived : closed && conversation ? DROP_BLOCKED.closed : undefined}
      >
        {loading ? (
          <p role="status" className="min-h-0 flex-1 p-4 text-sm text-ui-muted">
            불러오는 중…
          </p>
        ) : (
          <MessageList
            channelId={channelId}
            conversationId={conversationId}
            threadRootId={rootId}
            bubbleRunIds={bubbleRunIds}
            bubbles={(runId, slots) => <StreamingBubble runId={runId} slots={slots} />}
          />
        )}
        <div data-slot="composer">
          {archived ? (
            <ArchivedNotice channelId={channelId} />
          ) : closed && conversation ? (
            <ClosedNotice
              key={conversationId}
              channelId={channelId}
              conversation={conversation}
              zone="thread"
              focusOnMount={closedFocus?.seenOpen === true}
            />
          ) : (
            <Composer
              channelId={channelId}
              conversationId={conversationId}
              threadRootId={rootId}
              loading={loading}
            />
          )}
        </div>
      </FileDropZone>
    </PendingActionsContext.Provider>
  );
}

/** 없는 루트(지운 메시지·답글 id·다른 세션)면 「찾을 수 없음」, 그 밖은 원인과 「다시 시도」 */
function ThreadUnavailable({
  channelId,
  conversationId,
  error,
  onRetry,
}: {
  channelId: string;
  conversationId: string;
  error: Error;
  onRetry: () => void;
}) {
  const cause = error instanceof NetworkError || error instanceof ApiRequestError ? error.message : undefined;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      {isThreadMissing(error) ? (
        <>
          <h3 className="font-semibold">스레드를 찾을 수 없습니다</h3>
          <p className="text-sm text-ui-muted">삭제되었거나 주소가 잘못되었습니다.</p>
          <LinkButton
            size="sm"
            color="neutral"
            to="/c/$channelId/s/$conversationId"
            params={{ channelId, conversationId }}
          >
            세션으로 돌아가기
          </LinkButton>
        </>
      ) : (
        <>
          <h3 className="font-semibold">스레드를 불러오지 못했습니다</h3>
          {cause && <p className="text-sm text-ui-muted">{cause}</p>}
          <Button size="sm" color="neutral" onClick={onRetry}>
            다시 시도
          </Button>
        </>
      )}
    </div>
  );
}
