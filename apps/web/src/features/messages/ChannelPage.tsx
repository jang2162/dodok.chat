import { Button } from "@develma/ui";
import { LinkButton } from "@/ui/link-button";
import { useQueryClient } from "@tanstack/react-query";
import { useMyTurnCount } from "@/features/board/parts";
import { Outlet, useMatch, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { type FocusEvent, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiRequestError, NetworkError } from "@/api/http";
import { useChannel } from "@/api/queries";
import { ChannelHeader } from "@/app/layout/ChannelHeader";
import type { HeaderFrame } from "@/app/layout/ConversationHeader";
import { PanelTabs, type ThreadMain, usePanelTab } from "@/app/layout/PanelTabs";
import { useSidebarSheetOpen } from "@/app/layout/sidebarSheet";
import { useTalkFit } from "@/app/layout/useLayoutWidths";
import { selectPendingCount, useApprovalStore } from "@/features/approvals/approvalStore";
import { DROP_BLOCKED, FileDropZone } from "@/features/attachments/FileDropZone";
import { ArchivedNotice } from "@/features/channels/ArchivedNotice";
import { ChannelArchivedContext, isChannelArchived } from "@/features/channels/archived";
import { SubagentPill } from "@/features/activity/SubagentPill";
import { Composer } from "@/features/composer/Composer";
import { TypingIndicator } from "@/features/composer/TypingIndicator";
import { useSendMessage } from "@/features/composer/useSendMessage";
import { CannotCreateNotice, ClosedNotice } from "@/features/conversations/ClosedNotice";
import { SubsessionHeader } from "@/features/conversations/SubsessionHeader";
import { canOpenSubsessionIn, SubsessionOpenContext } from "@/features/conversations/OpenSubsessionDialog";
import {
  ClosedFocusContext,
  type ClosedZone,
  ConversationClosedContext,
} from "@/features/conversations/closed";
import { ConversationList } from "@/features/conversations/ConversationList";
import { NewSessionGuide } from "@/features/conversations/NewSessionGuide";
import { useConversationPermissions } from "@/features/conversations/permissions";
import { useConversation, useSessionChannelGuard } from "@/features/conversations/queries";
import { DirectHeader } from "@/features/directs/DirectHeader";
import { directTitle, isDirectChannel, isOneStream, useDirect } from "@/features/directs/queries";
import { type DmView, DmViewContext } from "@/features/dms/context";
import { DmHeader } from "@/features/dms/DmHeader";
import { DmReadOnlyNotice } from "@/features/dms/DmNotices";
import { isDmChannel, useDm } from "@/features/dms/queries";
import { captureEntryRead } from "@/features/reads/entryRead";
import { StreamingBubble } from "@/features/runs/StreamingBubble";
import { useChannelBubbles } from "@/features/runs/useChannelBubbles";
import { type ThreadOpener, ThreadOpenerContext, useThreadOpenSearch } from "@/features/threads/threadOpener";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { touchRecentChannel, touchRecentConversation } from "@/pwa/persist";
import { useChannelSubscription } from "@/realtime/WireProvider";
import { Sheet } from "@/ui/sheet";
import { useLostChannels } from "@/features/channels/private";
import { OutsiderNotice } from "@/features/channels/OutsiderNotice";
import { ChannelLoading, ChannelLost, ChannelUnavailable } from "./ChannelStatus";
import { requestJump } from "./jumpTarget";
import { useMessageLinkEntry } from "./messageLink";
import { MessageList } from "./MessageList";
import { SubsessionParentContext } from "./SubsessionAnchor";
import { type PendingActions, PendingActionsContext } from "./pendingActions";
import { NEW_CONVERSATION, type Timeline } from "./timeline";
import { timelineQuery, useTimelineState } from "./useTimeline";

/**
 * 세션 목록을 어디에 둘지 — 넓은 화면은 옆 칸(처음엔 펼침), 휴대폰은 시트(처음엔 닫힘). 넓은 화면이라도 옆 칸을 두면 대화가 `TALK_MIN` 보다
 * 좁아지는 동안은(오른쪽 패널을 열었거나 창이 좁다) 저절로 접고, 부르면 시트로 연다. 사람이 펼쳐 둔 것은 기억하므로 자리가 나면 돌아온다
 */
function useSessionList(sessions: boolean, panelRef: RefObject<HTMLAnchorElement | null>) {
  const narrow = useIsNarrow();
  const [wanted, setWanted] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(false);
  const { railFits, labels, tight } = useTalkFit(wanted && sessions);
  const inSheet = narrow || !railFits;
  // 자리가 나면 시트는 닫아 둔다 — 다시 좁아졌을 때 저절로 열려 있지 않게
  const [wasSheet, setWasSheet] = useState(inSheet);
  if (wasSheet !== inSheet) {
    setWasSheet(inSheet);
    setSheetOpen(false);
  }
  const railShown = sessions && wanted && !inSheet;
  const open = inSheet && sheetOpen;
  const opener = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLButtonElement>(null);
  const onToggleList = useCallback(
    (el: HTMLElement) => {
      opener.current = el;
      if (inSheet) setSheetOpen((v) => !v);
      else setWanted((v) => !v);
    },
    [inSheet],
  );
  // 목록 안에 있던 초점은 목록이 접히며 떨어진다 — 여닫기 버튼이 받는다. 화면에서 떼어 낸 요소는 React 에 blur 를 알리지 않으므로 표시가 남아 있다
  const focusInRail = useRef(false);
  useEffect(() => {
    if (railShown || !focusInRail.current) return;
    focusInRail.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) listRef.current?.focus();
  }, [railShown]);
  const frame: HeaderFrame = {
    railShown,
    listOpen: railShown || open,
    onToggleList,
    listRef,
    panelRef,
    labels,
    tight,
  };
  return {
    frame,
    railShown,
    railFocus: {
      onFocus: () => void (focusInRail.current = true),
      onBlur: () => void (focusInRail.current = false),
    },
    sheet: {
      used: inSheet && sessions,
      open,
      setOpen: setSheetOpen,
      onClosed: () => (opener.current?.isConnected ? opener.current : listRef.current)?.focus(),
    },
  };
}

/**
 * 세션 화면(`/c/<채널>/s/<대화>` — 채널 세션 계획 판정 PS6): 헤더 · 세션 목록(넓은 화면은 왼쪽 접히는 칸, 좁은 화면은 시트) · 그 세션의
 * 메시지 목록(루트만) · 작성기 · 오른쪽 패널(`PanelTabs` 틀 + 탭 내용 `<Outlet/>` — 설정·활동·스레드). 채널 머리·설정·활동 패널은 채널 단위
 * 그대로다. 새 세션 창(`NEW_CONVERSATION`)은 빈 목록에 작성기만 — 첫 보내기가 세션을 만든다(만들 수 없는 사람에게는 안내).
 * 닫힌 세션은 작성기 자리에 안내(`ClosedNotice`)를 두고, 그 아래(카드·스레드 패널)에는 `ConversationClosedContext` 로 알린다. 안내를 그리는
 * 동안에도 작성기는 숨긴 채 남겨 둔다 — 넣은 첨부가 이 인스턴스에 있다(초안은 내려가도 남는다, `draftsOf`).
 * 채널이 확인되기 전(목록의 자리값 포함)에는 그 안을 그리지 않는다 — 없는 채널에서 멤버·메시지 조회가 나가
 * 전역 토스트가 화면 안 문구와 겹치지 않게. 불러오지 못하면(없는 채널·없는 세션 등) 화면 안에 알린다(`useChannel` 은 silent).
 * DM 채널(`kind === "dm"`)이면 같은 자리를 DM 꼴로 그린다(에이전트 DM 계획 판정 PD2) — 머리는 `DmHeader`, 오른쪽 패널은 활동 탭만(설정·스레드
 * 없음), 작성기 자리는 읽기 전용 사유가 있으면 그 줄, 세션 목록은 날짜 묶음, 빈 DM 은 첫 안내. 아래(메시지·카드·작성기·활동)는
 * `DmViewContext` 로 안다.
 * 스레드 탭을 메인 보기(`?view=main`, UI 시안 06)로 연 넓은 화면이면 세션 칸(머리·세션 목록·목록·작성기)을 숨기고 `PanelTabs` 가 그 자리를
 * 스레드로 채운다 — 숨길 뿐 내리지 않는다(세션 초안·목록 자리가 그대로). ←·Esc 는 세션으로 돌아가 원글로 가서 초점을 준다.
 * 사람 DM·그룹 DM(`kind === "direct"` — 사람 간 DM 스펙 「화면」)도 같은 자리에 그린다 — 머리는 `DirectHeader`, 설정 탭 없음, 스레드는 연다.
 * 에이전트가 있는 그룹은 채널처럼 세션 목록·활동 탭이 있고 세션이 하나도 없으면 그룹 DM 첫 안내, 한 줄기(에이전트 없음)는 세션 목록·활동이
 * 없다(채널 주소는 그 하나뿐인 대화로 넘겨진다 — 계획 판정 PH4). 읽기 전용(1:1 상대 비활성)은 에이전트 DM 과 같은 사유 줄
 */
export function ChannelPage() {
  // 라우트 id 문자열에 기대지 않는다(레이아웃 id 가 바뀌어도 안전)
  const { channelId, conversationId, rootId, kind, id, runId, subagentRunId, documentId } = useParams({
    strict: false,
  }) as {
    channelId: string;
    conversationId: string;
    rootId?: string;
    kind?: string;
    id?: string;
    runId?: string;
    subagentRunId?: string;
    documentId?: string;
  };
  // 오른쪽 패널의 탭 머리는 여기서 그린다 — 탭을 옮겨도 머리의 링크가 죽지 않아야 초점이 살아남는다(D3)
  const routeTab = usePanelTab();
  // 좁은 화면에서 패널은 시트로 뜬다 — 닫히면 초점을 연 자리(헤더의 설정 링크)로 돌려준다(D14)
  const settingsRef = useRef<HTMLAnchorElement>(null);
  // 칩·「스레드에서 답하기」로 연 스레드는 닫으면 그 자리로 초점을 돌려준다(p4t-c1, m5)
  const threadOpenerRef = useRef<ThreadOpener>(null);
  // 구분선의 기준을 세션에 들어갈 때 한 번 잡는다(`captureEntryRead` — 읽음 위치는 세션마다 따로). 채널·세션을 옮겨도 이 페이지는
  // 다시 마운트되지 않는다 — 그래서 첫 값만 잡지 않고 세션이 바뀌면 렌더 중에 다시 잡는다(같은 채널 안에서 옮겨도)
  const [entry, setEntry] = useState(() => ({ conversationId, seq: captureEntryRead(conversationId) }));
  if (entry.conversationId !== conversationId)
    setEntry({ conversationId, seq: captureEntryRead(conversationId) });
  const entryReadSeq = entry.conversationId === conversationId ? entry.seq : undefined;
  useChannelSubscription(channelId);
  const channel = useChannel(channelId);
  const lost = useLostChannels((s) => s.names[channelId]);
  const dmChannel = isDmChannel(channel.data) ? channel.data : undefined;
  // DM 의 읽기 전용 사유·첫 안내는 DM 목록에서(채널이 아니면 부르지 않는다)
  const dm = useDm(channelId, dmChannel !== undefined);
  const directChannel = isDirectChannel(channel.data) ? channel.data : undefined;
  const direct = useDirect(channelId, directChannel !== undefined);
  const summary = dm ?? direct;
  const readOnly = summary?.readOnlyReason ?? null;
  // 세션으로 나뉘는가 — 채널·에이전트 DM·에이전트가 있는 그룹 DM. 그룹 DM 은 요약을 받기 전에는 나누지 않는다(세션 목록이 번쩍이지 않게)
  const sessions = directChannel === undefined || (direct !== undefined && !isOneStream(direct));
  const dmView = useMemo<DmView | null>(
    () =>
      dmChannel
        ? { kind: "dm", channel: dmChannel, readOnly }
        : directChannel
          ? { kind: "direct", channel: directChannel, readOnly }
          : null,
    [dmChannel, directChannel, readOnly],
  );
  // 에이전트 DM 에는 채널 설정·스레드가 없다(계획 판정 PD2·스펙 결정 7) — 그 주소로 와도 패널을 그리지 않는다. 활동·파일 탭만 연다.
  // 사람 DM·그룹 DM 에는 설정 탭이 없고, 활동 탭은 세션이 있을 때만(런은 에이전트가 있는 그룹에만 있다). 파일 탭은 세 종류 모두
  const tab = dmChannel
    ? routeTab === "activity" || routeTab === "files" || routeTab === "document" || routeTab === "subagent"
      ? routeTab
      : undefined
    : directChannel &&
        (routeTab === "settings" || ((routeTab === "activity" || routeTab === "subagent") && !sessions))
      ? undefined
      : routeTab;
  // 활동 탭 머리의 「승인 대기 N」 — 그 채널의 미해결 승인 수(재설계 스펙 목표 5). 패널이 닫혀 있으면 머리가 없어 그리지 않는다
  const pendingApprovals = useApprovalStore(selectPendingCount(channelId));
  const myTurn = useMyTurnCount(channelId);
  const badges = useMemo(() => ({ activity: pendingApprovals, board: myTurn }), [pendingApprovals, myTurn]);
  // 스레드 메인 보기 — 넓은 화면에서 스레드 탭이 주소의 `view=main` 으로 열렸다(좁은 화면은 늘 시트). 라우터는 검증한 값을 위 라우트의
  // 원문 검색 값 위에 덧씌울 뿐 원문 키를 지우지 않으므로(`?view=split` 도 남는다) 판정은 여기서 "main" 과 견준다
  const view = useMatch({ from: "/app/c/$channelId/s/$conversationId/t/$rootId", shouldThrow: false })?.search
    .view;
  const boardView = (useSearch({ strict: false }) as { view?: string }).view;
  const isWide = !useIsNarrow();
  const boardMain = isWide && tab === "board" && boardView === "main";
  const threadMain = boardMain || (isWide && tab === "thread" && rootId !== undefined && view === "main");

  // 좁은 화면에서 패널 시트는 타임라인을 통째로 덮는다 — 덮인 채널 목록은 끝이 보이는 것이 아니다(읽음을 보내지 않는다).
  // 왼쪽 사이드바 시트도 같다(AppShell 이 연 채로 둔다). 스레드 메인 보기도 세션 목록을 숨긴다
  const sidebarSheetOpen = useSidebarSheetOpen();
  const covered = (useIsNarrow() && tab !== undefined) || sidebarSheetOpen || threadMain;
  // 읽기 전용 사유 줄이 초점을 받는 것은 이 화면에서 쓸 수 있던 DM 이 읽기 전용이 됐을 때만(`DmReadOnlyNotice` 의 focusOnMount)
  const [seenWritable, setSeenWritable] = useState<string>();
  if (summary && readOnly === null && seenWritable !== channelId) setSeenWritable(channelId);
  const session = useTimelineState(channelId, conversationId);
  const known = channel.data !== undefined;
  // 주소의 채널과 세션의 채널이 다르면 그 세션의 채널로 바꿔 간다(태스크 5 리뷰 L1) — 확인되기 전에는 최근 본 세션으로 남기지 않는다.
  // 세션은 채널과 함께 받는다(닫힘을 카드·작성기가 곧바로 알게) — 아래 자리는 다시 받지 않고 읽는다(`useConversationView`)
  const conversation = useConversation(conversationId);
  const belongs = useSessionChannelGuard(channelId, conversationId, conversation.data);
  const closed = conversation.data !== undefined && conversation.data.closedAt !== undefined;
  // 멤버는 채널이 확인된 뒤에 부른다 — 위 주석의 까닭에 더해, 먼저 받아 두면 확인 뒤 마운트되는 머리·목록·작성기의 관찰자가 낡은
  // 값(staleTime 0)을 한 번 더 받는다(태스크 6 리뷰 L1)
  const { canCreate } = useConversationPermissions(channelId, { enabled: known });
  const cannotCreate = conversationId === NEW_CONVERSATION && canCreate === false;
  // 메시지 행의 「서브세션 열기」 — 여기서 한 번 가린다(행마다 채널·멤버를 읽지 않게)
  const subsessionOpenable = canOpenSubsessionIn(conversation.data, canCreate);
  // 사람이 연 앵커 글(시스템 글)을 찾으려면 이 세션에 서브세션이 있다는 것만 알면 된다 — 없으면 글마다 자식 목록을 묻지 않는다
  const subsessionParent = conversation.data?.subsessionCount === undefined ? undefined : conversationId;
  // 닫힌 안내가 초점을 받는 것은 이 화면에서 열린 채 보던 세션이 닫혔을 때만(`ClosedNotice` 의 focusOnMount)
  const [seenOpen, setSeenOpen] = useState<string>();
  if (conversation.data && !closed && seenOpen !== conversationId) setSeenOpen(conversationId);
  // 두 안내(세션 작성기·스레드 패널) 가운데 어느 쪽이 초점을 가져갈지 — 마지막으로 초점을 가졌던 자리(`ClosedFocusContext`).
  // 패널은 좁은 화면에서 포털(시트)이지만 React 이벤트는 컴포넌트 나무를 따라 올라와 여기서 함께 잡힌다
  const focusZone = useRef<ClosedZone>("main");
  const onFocusZone = (e: FocusEvent) => {
    focusZone.current = (e.target as Element).closest('[data-testid="thread-panel"]') ? "thread" : "main";
  };
  const closedFocus = useMemo(
    () => ({ zone: focusZone, seenOpen: seenOpen === conversationId }),
    [seenOpen, conversationId],
  );
  const { frame, railShown, railFocus, sheet } = useSessionList(sessions, settingsRef);
  const composerSlot = useRef<HTMLDivElement>(null);
  const focusComposer = useCallback(() => {
    requestAnimationFrame(() =>
      composerSlot.current?.querySelector<HTMLElement>('[role="textbox"]')?.focus(),
    );
  }, []);
  // 읽기 전용 DM 이 다시 쓸 수 있게 되면(되살리기·켜기·허용) 사유 줄이 사라진다 — 그 줄에 있던 초점이 body 로 떨어졌으면 돌아온 작성기로.
  // 다른 곳에 초점이 있으면 뺏지 않는다(`DmReadOnlyNotice` 의 focusOnMount 와 짝). 채널을 옮겨도 이 화면은 그대로라 같은 채널일 때만
  // 견준다 — 읽기 전용 DM 에서 다른 채널로 옮긴 것은 되살리기가 아니다
  const prevReadOnly = useRef({ channelId, readOnly });
  useEffect(() => {
    const was = prevReadOnly.current;
    prevReadOnly.current = { channelId, readOnly };
    const active = document.activeElement;
    if (
      was.channelId === channelId &&
      was.readOnly !== null &&
      readOnly === null &&
      (active === null || active === document.body)
    )
      focusComposer();
  }, [channelId, readOnly, focusComposer]);
  // 닫힌 세션을 이 화면에서 다시 열면(알림의 「되돌리기」, 목록의 「다시 열기」) 같은 까닭으로 작성기로 — 닫힘 안내에 있던 초점이 떨어진다
  const prevClosed = useRef({ conversationId, closed });
  useEffect(() => {
    const was = prevClosed.current;
    prevClosed.current = { conversationId, closed };
    const active = document.activeElement;
    if (
      was.conversationId === conversationId &&
      was.closed &&
      !closed &&
      (active === null || active === document.body)
    )
      focusComposer();
  }, [conversationId, closed, focusComposer]);
  // 확인된 채널만 최근 본 채널로(오프라인 사본 대상, 스펙 4장) — 없는 채널 주소가 실제 채널을 밀어내지 않게.
  // 세션은 받은 것만 그 채널의 마지막으로 본 세션으로(사본이 채널마다 그 세션 하나만 담는다) — 새 세션 창은 남길 것이 없다
  const qc = useQueryClient();
  const navigate = useNavigate();
  // 스레드 메인 보기의 ←·Esc — 세션으로 옮긴 뒤 원글로 가서 그 행이 초점을 받는다(검색 결과로 가기와 같은 길). 원글 seq 는 받아 둔
  // 스레드에서 — 아직 못 받았으면 세션으로만 간다
  const backFromThread = useCallback(() => {
    if (rootId === undefined) return;
    const thread = qc.getQueryData<Timeline>(timelineQuery(qc, channelId, conversationId, rootId).queryKey);
    const root = thread?.items.find((m) => m.id === rootId);
    void navigate({ to: "/c/$channelId/s/$conversationId", params: { channelId, conversationId } }).then(
      () => {
        if (root) requestJump({ conversationId, messageId: rootId, seq: root.seq }, { focus: true });
      },
    );
  }, [qc, navigate, channelId, conversationId, rootId]);
  // `?m=` 메시지 링크로 들어왔으면 그 메시지로 간다(메시지 링크 스펙)
  useMessageLinkEntry();
  const sessionKnown = conversationId !== NEW_CONVERSATION && session.timeline !== undefined;
  useEffect(() => {
    if (known) touchRecentChannel(qc, channelId);
  }, [known, qc, channelId]);
  useEffect(() => {
    if (known && sessionKnown && belongs) touchRecentConversation(qc, channelId, conversationId);
  }, [known, sessionKnown, belongs, qc, channelId, conversationId]);
  const bubbleRunIds = useChannelBubbles(channelId, conversationId);
  const { retry, discard } = useSendMessage(channelId, conversationId);
  // 보내는 중 항목의 「다시 보내기」·「삭제」(태스크 7 PendingItem 이 읽는다). 실패는 항목 상태(failed)로 보인다
  const pendingActions = useMemo<PendingActions>(
    () => ({ retry: (id) => void retry(id).catch(() => undefined), discard }),
    [retry, discard],
  );

  const toSession = useNavigate();
  const { view: threadView } = useThreadOpenSearch();
  const openThreadId = tab === "thread" ? rootId : undefined;
  const threads = useMemo(
    () => ({
      openId: openThreadId,
      open: (id: string) =>
        void navigate({
          to: "/c/$channelId/s/$conversationId/t/$rootId",
          params: { channelId, conversationId, rootId: id },
          search: { view: threadView },
        }),
    }),
    [openThreadId, navigate, channelId, conversationId, threadView],
  );
  const threadMainHead = useMemo<ThreadMain | undefined>(() => {
    if (!channel.data || dmChannel) return undefined;
    return {
      channelLabel: directChannel ? (direct ? directTitle(direct) : "") : `# ${channel.data.name}`,
      sessionTitle: conversation.data?.title,
      onBack: boardMain
        ? () =>
            void toSession({ to: "/c/$channelId/s/$conversationId", params: { channelId, conversationId } })
        : backFromThread,
    };
  }, [
    boardMain,
    toSession,
    channelId,
    conversationId,
    channel.data,
    dmChannel,
    directChannel,
    direct,
    conversation.data?.title,
    backFromThread,
  ]);

  if (!channel.data) {
    return (
      <div data-testid="page-channel" className="flex min-h-0 flex-1 flex-col">
        {lost !== undefined ? (
          <ChannelLost name={lost} />
        ) : channel.isError ? (
          <ChannelUnavailable
            error={channel.error}
            retrying={channel.isFetching}
            onRetry={() => void channel.refetch()}
          />
        ) : (
          <ChannelLoading />
        )}
      </div>
    );
  }
  // 보관한 채널은 읽기만(채널 보관 스펙 「웹」 절) — 작성기 자리에 안내, 카드·스레드 패널·설정 패널은 컨텍스트로 안다.
  // 다른 탭이 보관하면 wire `channel.updated` 가 이 채널 캐시를 바꿔 같은 화면이 그대로 읽기 전용이 된다.
  // 닫힘도 같다 — 다른 탭·다른 사람이 닫으면 wire `conversation.updated` 가 세션 캐시를 바꾼다(Review Focus 2)
  const archived = isChannelArchived(channel.data);
  // 세션이 없다(주소가 틀렸다·다른 워크스페이스) — 목록·작성기 대신 안내. 그 밖의 실패는 「다시 시도」
  const sessionError = session.timeline === undefined ? session.error : null;
  const list = (onPick?: () => void) => (
    <ConversationList
      channelId={channelId}
      conversationId={conversationId}
      onPick={onPick}
      inSheet={onPick !== undefined}
      byDate={dmChannel !== undefined}
    />
  );
  // 작성기 자리의 안내 — 보관 → DM 읽기 전용 → 닫힘 → 만들 수 없음 순. 안내가 있으면 작성기는 숨긴다(초안을 잃지 않게 — 위 주석)
  const notice = archived ? (
    <ArchivedNotice channelId={channelId} unarchive />
  ) : dmView && readOnly !== null ? (
    <DmReadOnlyNotice key={channelId} reason={readOnly} focusOnMount={seenWritable === channelId} />
  ) : closed && conversation.data ? (
    <ClosedNotice
      key={conversationId}
      channelId={channelId}
      conversation={conversation.data}
      reopen
      focusOnMount={seenOpen === conversationId}
      zone="main"
      onReopened={focusComposer}
    />
  ) : cannotCreate ? (
    <CannotCreateNotice />
  ) : undefined;
  const guide =
    conversationId === NEW_CONVERSATION && dmView === null && notice === undefined ? (
      <NewSessionGuide channelId={channelId} />
    ) : undefined;
  const dropLabel =
    conversationId === NEW_CONVERSATION
      ? "새 세션에 첨부"
      : dmView || !conversation.data?.title
        ? "이 대화에 첨부"
        : `‘${conversation.data.title}’에 첨부`;
  const dropBlocked = archived
    ? DROP_BLOCKED.archived
    : readOnly !== null
      ? DROP_BLOCKED.other
      : closed
        ? DROP_BLOCKED.closed
        : cannotCreate
          ? DROP_BLOCKED.other
          : undefined;
  return (
    <div
      data-testid="page-channel"
      data-kind={dmView?.kind}
      className="flex min-h-0 flex-1"
      onFocusCapture={onFocusZone}
    >
      <DmViewContext.Provider value={dmView}>
        <ChannelArchivedContext.Provider value={archived}>
          <ConversationClosedContext.Provider value={closed}>
            <SubsessionOpenContext.Provider value={subsessionOpenable}>
              <SubsessionParentContext.Provider value={subsessionParent}>
                <ClosedFocusContext.Provider value={closedFocus}>
                  <PendingActionsContext.Provider value={pendingActions}>
                    <ThreadOpenerContext.Provider value={threadOpenerRef}>
                      <section hidden={threadMain} className="flex min-w-0 flex-1 flex-col">
                        {directChannel ? (
                          <DirectHeader
                            channel={directChannel}
                            direct={direct}
                            conversationId={conversationId}
                            frame={frame}
                          />
                        ) : dmChannel ? (
                          <DmHeader channel={dmChannel} conversationId={conversationId} frame={frame} />
                        ) : (
                          <ChannelHeader
                            channelId={channelId}
                            conversationId={conversationId}
                            frame={frame}
                          />
                        )}
                        <div className="flex min-h-0 flex-1">
                          {railShown && (
                            <div
                              data-testid="conversation-pane"
                              {...railFocus}
                              className="flex w-60 shrink-0 flex-col border-r"
                            >
                              {list()}
                            </div>
                          )}
                          <FileDropZone
                            className="flex min-w-0 flex-1 flex-col"
                            label={dropLabel}
                            blocked={dropBlocked}
                          >
                            {sessionError ? (
                              <ConversationUnavailable
                                channelId={channelId}
                                error={sessionError}
                                onRetry={session.refetch}
                              />
                            ) : (
                              <>
                                <SubsessionHeader channelId={channelId} conversationId={conversationId} />
                                <MessageList
                                  channelId={channelId}
                                  conversationId={conversationId}
                                  covered={covered || sheet.open}
                                  entryReadSeq={entryReadSeq}
                                  threads={threads}
                                  bubbleRunIds={bubbleRunIds}
                                  emptyView={guide}
                                  bubbles={(runId, slots) => <StreamingBubble runId={runId} slots={slots} />}
                                />
                                <SubagentPill channelId={channelId} conversationId={conversationId} />
                                <div data-slot="composer" ref={composerSlot}>
                                  {notice}
                                  <div hidden={notice !== undefined}>
                                    <TypingIndicator conversationId={conversationId} />
                                    <Composer channelId={channelId} conversationId={conversationId} />
                                    <OutsiderNotice channelId={channelId} timeline={session.timeline} />
                                  </div>
                                </div>
                              </>
                            )}
                          </FileDropZone>
                        </div>
                      </section>
                    </ThreadOpenerContext.Provider>
                  </PendingActionsContext.Provider>
                  {sheet.used && (
                    <Sheet
                      open={sheet.open}
                      onOpenChange={sheet.setOpen}
                      side="start"
                      title="세션 목록"
                      className="w-80 max-w-[85vw]"
                      // 트리거 없이 연 시트다 — 연 버튼으로(패널 시트와 같은 수법, D14)
                      onClosed={sheet.onClosed}
                    >
                      {list(() => sheet.setOpen(false))}
                    </Sheet>
                  )}
                  {tab && (
                    <PanelTabs
                      channelId={channelId}
                      conversationId={conversationId}
                      rootId={tab === "thread" ? rootId : undefined}
                      profile={tab === "profile" && kind && id ? { kind, id } : undefined}
                      subagent={
                        tab === "subagent" && runId && subagentRunId ? { runId, subagentRunId } : undefined
                      }
                      documentId={tab === "document" ? documentId : undefined}
                      active={tab}
                      badges={badges}
                      view={threadMain ? "main" : "panel"}
                      main={threadMainHead}
                      openerRef={settingsRef}
                      threadOpenerRef={threadOpenerRef}
                      only={
                        dmChannel
                          ? ["activity", "files", "document", "profile", "subagent"]
                          : directChannel
                            ? sessions
                              ? ["activity", "files", "document", "thread", "profile", "subagent"]
                              : ["files", "document", "thread", "profile"]
                            : undefined
                      }
                    >
                      <Outlet />
                    </PanelTabs>
                  )}
                </ClosedFocusContext.Provider>
              </SubsessionParentContext.Provider>
            </SubsessionOpenContext.Provider>
          </ConversationClosedContext.Provider>
        </ChannelArchivedContext.Provider>
      </DmViewContext.Provider>
    </div>
  );
}

/** 세션을 받지 못했다 — 없는 세션(404·주소의 id 가 UUID 가 아님)이면 「찾을 수 없음」과 채널로 가는 길, 그 밖은 원인과 「다시 시도」 */
function ConversationUnavailable({
  channelId,
  error,
  onRetry,
}: {
  channelId: string;
  error: Error;
  onRetry: () => void;
}) {
  const notFound = error instanceof ApiRequestError && (error.status === 404 || error.code === "VALIDATION");
  const cause = error instanceof NetworkError || error instanceof ApiRequestError ? error.message : undefined;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      {notFound ? (
        <>
          <h2 className="text-lg font-semibold">세션을 찾을 수 없습니다</h2>
          <p className="text-sm text-ui-muted">삭제되었거나 주소가 잘못되었습니다.</p>
          <LinkButton size="sm" color="neutral" to="/c/$channelId" params={{ channelId }}>
            채널로 돌아가기
          </LinkButton>
        </>
      ) : (
        <>
          <h2 className="text-lg font-semibold">세션을 불러오지 못했습니다</h2>
          {cause && <p className="text-sm text-ui-muted">{cause}</p>}
          <Button size="sm" color="neutral" onClick={onRetry}>
            다시 시도
          </Button>
        </>
      )}
    </div>
  );
}
