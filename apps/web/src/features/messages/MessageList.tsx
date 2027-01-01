import { Button } from "@develma/ui";
import type { Approval, Message } from "@dodok/shared";
import {
  defaultRangeExtractor,
  measureElement,
  observeElementOffset,
  type Range,
  useVirtualizer,
} from "@tanstack/react-virtual";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import {
  type FocusEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type QueryObserverResult, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import { useMe } from "@/api/queries";
import { ApprovalBar } from "@/features/approvals/ApprovalBar";
import { ApprovalCard } from "@/features/approvals/ApprovalCard";
import { useChannelArchived } from "@/features/channels/archived";
import { useApprovalGoal } from "@/features/approvals/approvalGoal";
import { approvalInView, findApprovalCard, useOffscreenApprovals } from "@/features/approvals/approvalInView";
import { selectChannelApprovals, useApprovalStore } from "@/features/approvals/approvalStore";
import { useCanDecide } from "@/features/approvals/useDecision";
import { type ApprovalPlaces, placeApprovals } from "@/features/approvals/placeApprovals";
import { useReadAtEnd } from "@/features/reads/readSender";
import { useUnread } from "@/features/reads/useUnread";
import { BubbleOrigin } from "@/features/runs/BubbleOrigin";
import { planBubbles } from "@/features/runs/bubblePhase";
import { type RunRoot, selectChannelRuns, useRunStore } from "@/features/runs/runStore";
import type { BubbleSlots } from "@/features/runs/StreamingBubble";
import { PARKED_ATTR } from "@/ui/parkFocus";
import { SEARCH_DIALOG_ATTR } from "@/features/search/openSearch";
import { threadQuery } from "@/features/threads/queries";
import { cn } from "@/lib/utils";
import { type Bundle, type BundleRun, bundleIndex, bundlesUnder, computeBundles, laneKey } from "./bundles";
import { useBundleExpansion } from "./bundleExpansion";
import { groupRows, type Row } from "./groupRows";
import { firstRootAfter, jumpToFirstRootAfter, loadLatest } from "./jump";
import { MessageErrorBoundary } from "./MessageErrorBoundary";
import { MessageItem } from "./MessageItem";
import { PendingItem } from "./PendingItem";
import { ReplyBundle } from "./ReplyBundle";
import { SystemCard } from "./SystemCard";
import { HIGHLIGHT_MS, listKey, useJumpStore } from "./jumpTarget";
import { ScrollQuiet, ScrollQuietContext } from "./scrollQuiet";
import { useAuthors } from "./useAuthors";
import { type Aim, rowHolds, useHoldAim, useJump } from "./useJump";
import { useNewerPages } from "./useNewerPages";
import { reportPageError, useOlderPages } from "./useOlderPages";
import { NEW_CONVERSATION, type Timeline } from "./timeline";
import { conversationTimelineQuery, useTimelineState } from "./useTimeline";

/** 하단에서 이만큼 안이면 「맨 아래에 붙어 있다」 — 새 행을 따라간다(스펙 5.5) */
const STICK_PX = 80;
/** 첫 붙임 — 총 높이가 이만큼 연속 프레임 그대로면 측정이 끝난 것으로 본다 */
const SETTLE_FRAMES = 3;
/** 그래도 이 시간을 넘기면 놓는다 — 끝없이 붙들지 않는다 */
const SETTLE_MAX_MS = 1_000;
/** 이 중 하나라도 오면 사용자가 스크롤을 잡은 것이다 — 첫 붙임을 그만둔다 */
const HANDS_ON = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
/** 손을 댄 뒤 이만큼 안에 위로 움직였으면 사람이 올린 것이다 — 손을 뗀 뒤 관성으로 움직이는 시간을 넉넉히 덮는다 */
const HANDS_MS = 3_000;
/** 손가락을 뗀 뒤 관성이 멎었는지 이만큼마다 본다 — virtual-core 가 멎은 것으로 보는 시간(150ms)과 같다 */
const GLIDE_CHECK_MS = 150;
/** 안 읽은 채널을 열 때 「새 메시지」 구분선이 뷰포트 위에서 이만큼 아래에 선다 — 앞 메시지 한두 줄(머리가 있는 줄 약 60px × 2)이 위에 남아 어디서 이어지는지 보인다 */
const UNREAD_CONTEXT_PX = 128;
/** 이어 받기를 기다리며 읽음을 붙잡는 가장 긴 시간 — 응답이 끝내 안 오면 놓는다 */
const AWAIT_UNREAD_MAX_MS = 5_000;
const NO_RUNS: readonly string[] = [];
const NO_BUNDLES: ReadonlyMap<string, Bundle> = new Map();
const NO_ITEMS: readonly Message[] = [];
const NO_IDS: readonly string[] = [];
/** 메인이 받은 스레드 타임라인들의 메시지를 하나로 — 모듈 함수라 결과가 같으면 같은 배열(useQueries combine) */
const threadItemsOf = (results: QueryObserverResult<Timeline>[]): readonly Message[] =>
  results.flatMap((r) => r.data?.items ?? NO_ITEMS);
/** 그 스레드 타임라인들의 에이전트 메시지가 만든 runId — 메인 묶음 줄 안 스트리밍 버블을 그 메시지가 오면 거둔다 */
const messageRunIdsOf = (items: readonly Message[]): Set<string> =>
  new Set(items.flatMap((m) => (m.authorType === "agent" && m.runId ? [m.runId] : [])));
const DAY = new Intl.DateTimeFormat("ko-KR", { dateStyle: "full" });

export type MessageListProps = {
  channelId: string;
  /** 그 채널의 세션 — 목록·버블·승인 카드는 이 세션의 것만(채널 세션 계획 판정 PS6·PS7). 새 세션 창이면 `NEW_CONVERSATION` */
  conversationId: string;
  /** 스레드 패널이면 그 루트 — 루트·답글과 그 스레드의 버블·승인 카드만 그린다. 없으면 세션 타임라인(루트만) */
  threadRootId?: string;
  /** 좁은 화면의 패널 시트가 이 목록을 덮고 있다 — 끝이 보이는 것으로 치지 않는다(읽음을 보내지 않는다) */
  covered?: boolean;
  /** 세션에 들어갈 때 잡은 읽음 위치(`captureEntryRead`) — 없으면 「새 메시지」 구분선도 배너도 없고 끝에서 연다. 있으면 구분선이 받은 행 안일 때 그 선에서 연다(0 이면 끝에서). 스레드 패널은 넘기지 않는다 */
  entryReadSeq?: number;
  /** 태스크 8: 보일 스트리밍 버블의 runId(순서대로) 와 그 버블. `slots` 는 목록이 버블 안에 넣는 것(부른 글 줄·승인 카드) */
  bubbleRunIds?: readonly string[];
  bubbles?: (runId: string, slots?: BubbleSlots) => ReactNode;
  /** 세션 화면이 넘긴다 — 닫아 둔 스레드의 카드를 알림 줄로 알리고, 「보기」 가 그 스레드를 연다. `openId` 는 옆에 열린 스레드 */
  threads?: { openId?: string; open: (rootId: string) => void };
  /** 처음 재기 전의 스크롤 영역 크기(jsdom 테스트용) */
  initialRect?: { width: number; height: number };
  /** 메시지가 없을 때의 문구 — 없으면 채널의 것(멘션을 권한다). DM 은 멘션이 없어 따로 준다(첫 안내 등) */
  emptyText?: string;
  /** 빈 목록에 안내 대신 그릴 것(새 세션 창) */
  emptyView?: ReactNode;
};

/**
 * 결과로 가기가 초점을 가져와도 되는가 — 초점이 떨어졌거나(닫힌 대화상자와 함께 사라졌다) 닫히는 검색 대화상자 안이거나, 이 목록을
 * 품은 시트(좁은 화면의 스레드 패널)가 열리며 준 자리(탭 링크 — 입력 칸은 아니다)일 때. 받는 동안 사람이 작성기 등으로 옮긴 초점은
 * 가져오지 않는다
 */
function focusIsFree(doc: Document, list: HTMLElement): boolean {
  const active = doc.activeElement;
  if (
    active === null ||
    active === doc.body ||
    // Safari 는 누른 단추가 아니라 창에 초점을 둔다
    active.matches(
      `[${PARKED_ATTR}], [role="dialog"]:has([${SEARCH_DIALOG_ATTR}]), [role="dialog"]:has([${SEARCH_DIALOG_ATTR}]) *`,
    )
  )
    return true;
  if (
    active.matches(
      'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
    )
  )
    return false;
  return active.closest('[role="dialog"]')?.contains(list) === true;
}

/**
 * 행에서 연 대화상자가 아직 떠 있고 초점이 다른 데로 가지 않았는가. `last` 는 목록이 마지막으로 초점을 본 요소다. 창 안에서
 * 누른 단추가 잠기거나 사라지면 초점이 body 로 빠지는데, 그때도 창은 떠 있다
 */
function inRowWindow(list: HTMLElement | null, last: Element | null): boolean {
  if (!last || list?.contains(last)) return false;
  const active = last.ownerDocument.activeElement;
  const win = last.closest('[role="dialog"], [role="alertdialog"]');
  if (!win) return false;
  return (
    win.contains(active) ||
    (active === last.ownerDocument.body && win.isConnected && !win.closest("[data-exiting]"))
  );
}

/** 세션 메시지 목록(스펙 5.5)·스레드 패널의 목록. 스크롤 위치·「새 메시지」 칩은 세션·스레드마다 새로 시작한다 */
export function MessageList(props: MessageListProps) {
  return (
    <ChannelMessages
      key={`${props.channelId}:${props.conversationId}:${props.threadRootId ?? ""}`}
      {...props}
    />
  );
}

function ChannelMessages({
  channelId,
  conversationId,
  threadRootId,
  covered = false,
  entryReadSeq,
  bubbleRunIds = NO_RUNS,
  bubbles,
  threads,
  initialRect,
  emptyText,
  emptyView,
}: MessageListProps) {
  const { timeline, ready } = useTimelineState(channelId, conversationId, threadRootId);
  const archived = useChannelArchived();
  // 승인 카드는 스토어에서 바로 읽는다(설계 5.3) — 카드 안은 `ApprovalCard` 가 스스로 구독하므로 여기는 행 자리만 본다.
  // 그 세션의 승인만(계획 판정 PS7), 스레드 런의 승인은 그 스레드에만(런의 소속으로 가른다, 판정 R3′)
  const approvals = useApprovalStore(useShallow(selectChannelApprovals(channelId)));
  const runThreads = useRunStore((s) => s.threads);
  const approvalFacts = useMemo(
    () =>
      approvals
        .map((v) => v.approval)
        .filter(
          (a) =>
            a.conversationId === conversationId &&
            (a.runId === undefined ? undefined : runThreads[a.runId]) === threadRootId,
        ),
    [approvals, runThreads, conversationId, threadRootId],
  );
  const me = useMe().data?.user.id;
  // 답 묶음(설계 「정한 것」). 런의 루트는 저장소의 `roots`(run.state 로 메시지보다 먼저 알고, 메시지 없는 런도 줄이 서게 한다. 지운
  // 런도 남는다)와 메시지의 runRoot 로 안다. 스레드 안에서 여럿을 부른 글(채널에도 보낸 답글)은 메인에서도 그 자리에서 펼친다 — 메인은
  // 그 스레드 타임라인을 받아 줄의 내용으로 쓴다(부른 글 기준 설계 2026-11-26 덧붙임). 스레드 패널은 루트 글의 묶음(세션 타임라인 쪽 답 —
  // 그 캐시를 읽기만 한다)과 스레드 답글의 묶음(`threadReplies`)을 그린다. 펼침 상태는 화면마다 따로(`laneKey`)
  const inThreadList = threadRootId !== undefined;
  const runRoots = useRunStore((s) => s.roots);
  const timelineItems = timeline?.items;
  const qc = useQueryClient();
  const sessionCache = useQuery({
    ...conversationTimelineQuery(qc, channelId, conversationId),
    enabled: false,
  }).data;
  const sessionItems = threadRootId === undefined ? timelineItems : sessionCache?.items;
  const alsoIds = useMemo(
    () => new Set((sessionItems ?? []).flatMap((m) => (m.alsoInChannel ? [m.id] : []))),
    [sessionItems],
  );
  const conversationRuns = useMemo(
    (): RunRoot[] =>
      Object.values(runRoots).filter((r) => r.channelId === channelId && r.conversationId === conversationId),
    [runRoots, channelId, conversationId],
  );
  /** 세션 런 + 채널에도 보낸 답글이 부른 스레드 런 — 메인의 첫 판정(어느 스레드를 받을지)과 패널의 루트 글 묶음이 쓴다 */
  const sessionRuns = useMemo(
    () =>
      conversationRuns.filter(
        (r) =>
          r.threadRootId === undefined ||
          alsoIds.has(r.rootMessageId) ||
          (r.triggerMessageId !== undefined && alsoIds.has(r.triggerMessageId)),
      ),
    [conversationRuns, alsoIds],
  );
  // 메인 — 채널에도 보낸 답글의 묶음이 있는 스레드들을 받는다(그 줄의 답은 그 스레드에 있다)
  const mainThreadKey = useMemo(() => {
    if (inThreadList || !timelineItems) return "";
    const first = computeBundles(timelineItems, sessionRuns);
    return [...new Set([...first.values()].flatMap((b) => (b.threadRootId ? [b.threadRootId] : [])))]
      .sort()
      .join(",");
  }, [inThreadList, timelineItems, sessionRuns]);
  const mainThreadIds = useMemo(
    () => (mainThreadKey === "" ? NO_IDS : mainThreadKey.split(",")),
    [mainThreadKey],
  );
  const mainThreadItems = useQueries({
    queries: mainThreadIds.map((id) => threadQuery(qc, channelId, conversationId, id)),
    combine: threadItemsOf,
  });
  const bundleRuns = useMemo((): BundleRun[] => {
    const threads = new Set(inThreadList ? [threadRootId] : mainThreadIds);
    return conversationRuns.filter(
      (r) =>
        r.threadRootId === undefined ||
        threads.has(r.threadRootId) ||
        alsoIds.has(r.rootMessageId) ||
        (r.triggerMessageId !== undefined && alsoIds.has(r.triggerMessageId)),
    );
  }, [conversationRuns, inThreadList, threadRootId, mainThreadIds, alsoIds]);
  const bundleItems = useMemo((): readonly Message[] | undefined => {
    if (!timelineItems) return undefined;
    // 메인은 세션 글이, 패널은 스레드 쪽 글(새로 받은 rootRuns)이 이긴다
    const extra = inThreadList ? (sessionItems ?? NO_ITEMS) : mainThreadItems;
    if (extra.length === 0) return timelineItems;
    const own = new Set(timelineItems.map((m) => m.id));
    return [...timelineItems, ...extra.filter((m) => !own.has(m.id))];
  }, [inThreadList, timelineItems, sessionItems, mainThreadItems]);
  const bundles = useMemo(() => {
    if (!bundleItems || !timelineItems) return NO_BUNDLES;
    if (!inThreadList) {
      // 받은 스레드 글은 줄의 내용으로만 — 바깥 루트가 메인 창에 없는 묶음은 뺀다(루트가 불러온 범위 밖이면 묶지 않는다). 바깥이 빠진
      // 하위 묶음은 메인 창의 글이 루트라 맨 바깥 묶음으로 선다
      const kept = bundlesUnder(
        computeBundles(bundleItems, bundleRuns),
        new Set(timelineItems.map((m) => m.id)),
      );
      for (const [id, b] of kept)
        if (b.parent && !kept.has(b.parent.rootId)) {
          const { parent: _, ...top } = b;
          kept.set(id, top);
        }
      return kept;
    }
    if (!timelineItems.some((m) => m.id === threadRootId)) return NO_BUNDLES;
    const all = computeBundles(bundleItems, bundleRuns, { threadReplies: true });
    return bundlesUnder(all, new Set(timelineItems.map((m) => m.id)));
  }, [bundleItems, bundleRuns, inThreadList, threadRootId, timelineItems]);
  const messagesById = useMemo(
    () =>
      new Map([...(sessionItems ?? []), ...mainThreadItems, ...(timelineItems ?? [])].map((m) => [m.id, m])),
    [sessionItems, mainThreadItems, timelineItems],
  );
  // 메인 묶음 줄 안 스레드 런의 스트리밍 버블 — 목록의 버블(`bubbleRunIds`)은 세션 런만이라 받은 스레드의 런은 여기서 본다. 줄 밖 행으로는
  // 세우지 않는다(groupRows 에 넘기지 않는다). 숨김·정리는 그 스레드를 연 패널(`useChannelBubbles`)이 맡는다
  const threadRunMessages = useMemo(() => messageRunIdsOf(mainThreadItems), [mainThreadItems]);
  const threadBubbleIds = useRunStore(
    useShallow((s) => {
      if (mainThreadIds.length === 0) return NO_RUNS;
      const threads = new Set(mainThreadIds);
      const views = selectChannelRuns(channelId)(s).filter(
        (v) =>
          v.state.conversationId === conversationId &&
          v.threadRootId !== undefined &&
          threads.has(v.threadRootId),
      );
      return planBubbles(views, threadRunMessages, Date.now()).visible;
    }),
  );
  const bubbleSet = useMemo(
    () => new Set([...bubbleRunIds, ...threadBubbleIds]),
    [bubbleRunIds, threadBubbleIds],
  );
  const bundled = useMemo(() => bundleIndex(bundles), [bundles]);
  const places = useMemo(
    () =>
      placeApprovals({
        approvals: approvalFacts,
        messages: timelineItems ?? NO_ITEMS,
        bubbleRunIds,
        bundles,
      }),
    [approvalFacts, timelineItems, bubbleRunIds, bundles],
  );
  /** 부른 글 줄을 눌렀다 — 이 목록만 그 글로 간다(`requestJump` 는 스레드 글이면 세션 목록까지 루트로 옮긴다) */
  const toOrigin = useCallback(
    (messageId: string, seq: number) =>
      useJumpStore.setState({ targets: { [listKey(conversationId, threadRootId)]: { messageId, seq } } }),
    [conversationId, threadRootId],
  );
  const bubbleTriggers = useRunStore(
    useShallow((s) => bubbleRunIds.map((id) => s.runs[id]?.triggerMessageId)),
  );
  // 버블마다 넣을 것을 묶어 둔다 — 스크롤로 목록이 다시 그려질 때마다 새 객체면 `StreamingBubble` 의 memo 가 듣지 않는다.
  // 부른 글 줄은 어느 글에 답하는지 헷갈릴 때만(스펙 4.1) — 버블이 둘 이상이거나 부른 글이 목록의 마지막 글이 아닐 때. 묶음 안 글은
  // 루트 자리에 있으므로 마지막 글로 치지 않는다
  const bubbleSlots = useMemo(() => {
    const several = bubbleRunIds.filter((id) => !bundled.byRun.has(id)).length > 1;
    const last = timelineItems?.findLast((m) => !bundled.byMessage.has(m.id));
    return new Map(
      bubbleRunIds.map((runId, i): [string, BubbleSlots] => {
        const trigger = bubbleTriggers[i];
        const message = trigger === undefined ? undefined : timelineItems?.find((m) => m.id === trigger);
        const approvals = places.byBubble.get(runId);
        return [
          runId,
          {
            origin: message && (several || message !== last) && (
              <BubbleOrigin message={message} onJump={(id) => toOrigin(id, message.seq)} />
            ),
            approvals: approvals && (
              <RunApprovals approvalIds={approvals.map((a) => a.id)} channelId={channelId} />
            ),
          },
        ];
      }),
    );
  }, [bubbleRunIds, bubbleTriggers, timelineItems, bundled, places, channelId, toOrigin]);
  /**
   * 처음 열 때 받은 목록의 맨 앞이 읽음 위치보다 뒤면(배너 조건) 그 맨 앞이 바로 첫 안 읽은 루트인지 서버에 묻는다(`firstRootAfter`) —
   * 페이지 경계가 우연히 맞았으면 배너 대신 구분선에서 연다. `done` 이 되기 전에는 첫 위치를 잡지 않고 자리표시를 그린다.
   * `first` 는 답의 seq(없음·실패·시간 초과면 undefined)
   */
  const [probe, setProbe] = useState<{ done: boolean; first?: number }>({ done: false });
  const firstSeq = timeline?.items[0]?.seq;
  const settledReadSeq = probe.first !== undefined && probe.first === firstSeq ? probe.first - 1 : undefined;
  const rows = useMemo(
    () =>
      timeline
        ? groupRows(timeline, bubbleRunIds, approvalFacts, undefined, {
            entryReadSeq,
            me,
            settledReadSeq,
            bundles,
            places,
          })
        : [],
    [timeline, bubbleRunIds, approvalFacts, entryReadSeq, me, settledReadSeq, bundles, places],
  );
  // 구분선이 있는 채널은 처음 위치를 정하기 전까지 끝 보임으로 치지 않는다 — 첫 렌더의 `stuck`(true) 가 읽음 요청을 먼저 내보내지 않게.
  // 읽은 자리가 0 인 채널(새 멤버가 처음 여는 채널 등)은 끝에서 연다(사용자 결정) — 기록 전체가 안 읽음이라 구분선에서 열면
  // 첫 구독 한 쪽(루트 200개)에 다 드는 채널은 맨 첫 글에서 열린다
  const entryTracked = threadRootId === undefined && entryReadSeq !== undefined && entryReadSeq > 0;
  const [entryHold, setEntryHold] = useState(entryTracked);
  /**
   * 캐시가 낡은 채로 열렸다 — 서버가 아는 최신 seq(없으면 undefined). 이어 받기가 거기까지 닿을 때까지 읽음을 붙잡고 끝 보임으로
   * 치지 않는다: 구분선이 캐시에 이미 있어도 이어 받을 글이 붙기 전의 끝 보임으로 보내면 받지 않은 글까지 읽음이 된다.
   * `pin` 이 지금 값을 보므로 ref 로도 든다
   */
  const [awaitSeq, setAwaitSeqState] = useState<number>();
  const awaitRef = useRef<number | undefined>(undefined);
  const setAwaitSeq = useCallback((seq: number | undefined) => {
    awaitRef.current = seq;
    setAwaitSeqState(seq);
  }, []);
  // 마운트 때 캐시가 없었으면 첫 응답이 최신 쪽이라 이어 받을 것이 없다 — 그 `lastSeq` 는 루트만의 최대라 채널의 끝이 답글이면
  // 서버가 아는 최신에 끝내 닿지 못하므로 기다리지 않는다
  const [cachedAtMount] = useState(timeline !== undefined);
  /** 기다리는 동안 사용자가 스크롤을 잡았다 — 그 뒤로는 구분선으로 겨누지 않는다 */
  const awaitTouched = useRef(false);
  /** 기다리는 동안 사용자가 끝으로 갔다(칩·보내기) — 다 받으면 구분선이 아니라 끝으로 */
  const awaitToEnd = useRef(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [quiet] = useState(() => new ScrollQuiet());
  // 작성기 위 알림 줄 — 내가 결정할 수 있는 대기 승인 가운데 카드가 화면 밖인 것. 판정은 카드의 단추와 같다(`ApprovalCard`)
  const canDecide = useCanDecide(channelId);
  const decidable = useMemo(
    () => approvalFacts.filter((a) => a.status === "pending" && canDecide(a)),
    [approvalFacts, canDecide],
  );
  const decidableIds = useMemo(() => decidable.map((a) => a.id), [decidable]);
  const { offscreen, measure: measureApprovals } = useOffscreenApprovals(scrollRef, decidableIds);
  /** 승인 → 그 카드가 있는 닫아 둔 스레드 */
  const closedThreads = useMemo(() => {
    const found = new Map<Approval, string>();
    if (!threads) return found;
    for (const { approval: a } of approvals) {
      const root = a.runId === undefined ? undefined : runThreads[a.runId];
      if (a.conversationId !== conversationId || root === undefined || root === threads.openId) continue;
      if (a.status === "pending" && canDecide(a)) found.set(a, root);
    }
    return found;
  }, [threads, approvals, runThreads, conversationId, canDecide]);
  const barApprovals = useMemo(
    () => [...decidable.filter((a) => offscreen.includes(a.id)), ...closedThreads.keys()],
    [decidable, offscreen, closedThreads],
  );
  // 결과로 가기로 받은 떨어진 창(timeline.ts `Timeline` 의 `hasNewer`)
  const hasNewer = timeline?.hasNewer === true;
  const getItemKey = useCallback((i: number) => rows[i]?.key ?? i, [rows]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const bundledRef = useRef(bundled);
  bundledRef.current = bundled;
  /**
   * 초점이 든 행의 key — 범위 밖으로 밀려나도 그 행은 늘 그린다. 지우면 그 안의 초점이 body 로 떨어진다(새 글이 몰려 들어오거나
   * 스크롤해도). 행에서 연 대화상자에 초점이 있어도 그렇다 — 그 행이 그리므로 함께 사라진다. 행은 절대 위치라 범위 밖에 하나 더
   * 그려도 자리가 맞다
   */
  const focusedKey = useRef<string | undefined>(undefined);
  /** 그 초점을 마지막으로 받은 요소 */
  const focusedEl = useRef<Element | null>(null);
  /** 초점이 든 승인 카드 — 카드가 자리를 옮기면(버블 → 그 런의 글 등) 새로 그려지므로 옮겨 간 카드로 초점을 돌려준다 */
  const focusedApproval = useRef<string | undefined>(undefined);
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    const key = focusedKey.current;
    if (key === undefined) return indexes;
    const index = rowsRef.current.findIndex((r) => r.key === key);
    if (index < 0 || indexes.includes(index)) return indexes;
    return [...indexes, index].sort((a, b) => a - b);
  }, []);
  const [stuck, setStuckState] = useState(true);
  // 끝에 붙어 있는지 — ResizeObserver 콜백은 다시 그려지길 기다리지 않으므로 지금 값을 ref 로도 들고 있는다
  const stuckRef = useRef(true);
  /**
   * 끝에 둔 사람 — 스스로 위로 올리거나 다른 글로 가기 전까지다. `stuckRef` 는 끝에서 80px 안이면 참이라, 조금 올려 읽는 사람과 목록이
   * 덜 내려간 것을 가르지 못한다. virtual-core 는 새 행을 어림한 높이로 붙였다가 재면서 그 차이만큼 끝에 못 미치고, 그 틈을 계속 지킨다
   */
  const pinned = useRef(true);
  /**
   * 사람이 목록에 마지막으로 손을 댄 때 — 스스로 올린 것과 내용이 바뀌어 올라간 것을 가른다. 끝에 닿았다고 지우지 않는다: 스크롤 막대를
   * 잡고 있는 동안 글이 늘어 끝에 다시 맞춰지면 그 뒤에 올린 것을 놓친다(막대를 끄는 동안과 놓을 때는 이벤트가 오지 않는다)
   */
  const handsAt = useRef(Number.NEGATIVE_INFINITY);
  const noteStuck = useCallback((next: boolean) => {
    stuckRef.current = next;
    setStuckState(next);
  }, []);
  const setStuck = useCallback(
    (next: boolean) => {
      pinned.current = next;
      noteStuck(next);
    },
    [noteStuck],
  );
  // 사람이 스스로 끝을 떠났는가. `stuckRef` 는 내용이 늘거나 줄며 온 scroll 이벤트에도 잠깐 false 가 된다(iOS 에서는 virtual-core 가 끝
  // 맞추기를 스크롤이 멎을 때까지 미룬다) — 내용은 그대로인데 위로 움직였거나, 어느 행으로 갔거나, 안 읽은 자리로
  // 열어 끝이 아닌 곳에 섰을 때만 떠난 것이다
  const leftEnd = useRef(false);
  const lastScroll = useRef({ top: 0, height: 0 });
  // 카드가 버블(이나 목록 행)에서 글의 행으로 옮겨 가는 그리기 — 카드만큼 짧아진 목록을 카드가 재어지기 전에 보면 virtual-core 는
  // 「끝에 가깝다」고 보고 늘어난 만큼 끝으로 끌고 간다. 끝을 떠난 사람이면 그 그리기 동안 끝으로 치지 않고,
  // 읽던 자리는 아래 효과가 지킨다
  const drawnPlaces = useRef(places);
  /** 어느 글로 간 뒤 그 글을 화면에 붙들고 있다(`useHoldAim`) */
  const [aim, setAim] = useState<Aim>();
  const landing =
    leftEnd.current && drawnPlaces.current !== places ? landedOn(drawnPlaces.current, places) : NO_RUNS;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 64,
    overscan: 8,
    getItemKey,
    rangeExtractor,
    // 채팅 모드: 앞에 붙는 행(과거 페이지)은 보던 행을 기준으로 자리를 지키고, 끝에 붙어 있으면 새 행·자라는 행을 따라간다
    anchorTo: "end",
    // 떨어진 창에서는 따라가지 않는다 — 아래로 이어 받은 행을 따라 내려가면 또 아래 끝이라 다음 쪽이 연달아 불린다.
    // 이어 받기를 기다리는 동안도 — 받는 글을 따라 내려가면 구분선을 지나쳐 보지 않은 글이 끝 보임에 든다
    // 숨은 목록(`scrollHeight` 0)도 — virtual-core 는 늘 끝이라고 읽는다. 끝에 있던 사람은 다시 보일 때 아래 ResizeObserver 가 끝에 붙인다
    followOnAppend: !hasNewer && awaitSeq === undefined && scrollRef.current?.scrollHeight !== 0,
    // 어느 글을 붙드는 동안에도 끝으로 치지 않는다 — 끝 가까운 글로 간 뒤 아래 글이 늦게 커지면 끝을 따라 그 글이 밀려 나간다
    // 스스로 올려 둔 사람도 내가 답할 카드가 있는 동안에는 — 카드만큼 끌고 가면 읽던 글을 놓치고 단추는 여전히 화면 밖이다. 알림 줄이 알린다
    scrollEndThreshold:
      landing.length > 0 || aim !== undefined || (decidable.length > 0 && !pinned.current) ? -1 : STICK_PX,
    // 잰 크기를 ResizeObserver 콜백 안에서 바로 반영하면 같은 프레임에 또 배치가 바뀌어
    // 「ResizeObserver loop completed with undelivered notifications」 가 난다(브라우저 검증 결함 4 — 개발 모드에서
    // Vite 오버레이를 띄워 진짜 오류를 가린다). 한 프레임 미루면 사라진다. 끝에 붙어 있는 동안에는
    // `scrollToEnd` 가 프레임마다 다시 겨누므로 한 프레임 늦은 반영이 보이지 않는다
    useAnimationFrameWithResizeObserver: true,
    // 한 프레임 미룬 값은 그 사이 카드가 붙으면 낡는다(답과 런의 끝이 잇달아 온다) — 카드가 든 행은 지금 높이를 잰다.
    // 낡은 값이 들어가면 카드가 옮겨 갈 때(`landing`) 맞춘 자리가 도로 틀어진다.
    // 스레드를 크게 보는 동안 이 목록은 숨는다(`display: none`) — 그때 오는 크기 0 을 받으면 다시 보일 때 그 행들이 빈다. 행은 폭이
    // 목록 전체라 폭 0 이 숨은 것이다(높이 0 은 내용 없는 행일 수 있다)
    measureElement: (el, entry, instance) => {
      if (entry?.borderBoxSize?.[0]?.inlineSize === 0) {
        const index = instance.indexFromElement(el);
        return instance.measurementsCache[index]?.size ?? instance.options.estimateSize(index);
      }
      const now = entry && el.querySelector("[data-approval-id]") ? (el as HTMLElement).offsetHeight : 0;
      return now || measureElement(el, entry, instance);
    },
    // 숨은 목록의 scrollTop 은 0 으로 읽힌다. virtual-core 는 마지막 scroll 조금 뒤에 자리를 한 번 더 읽으므로, 스크롤 직후에 숨으면
    // 맨 위에 있다고 안다. 다시 보일 때 브라우저는 scroll 이벤트 없이 자리를 되살려, 화면과 다른 곳의 행이 그려진 채로 남는다
    observeElementOffset: (instance, report) =>
      observeElementOffset(instance, (offset, isScrolling) =>
        report(
          instance.scrollElement?.scrollHeight === 0 ? (instance.scrollOffset ?? offset) : offset,
          isScrolling,
        ),
      ),
    ...(initialRect ? { initialRect } : {}),
  });

  const [unseen, setSeen] = useUnseen(timeline, stuck, stuckRef, bundled.byMessage);
  const older = useOlderPages(channelId, conversationId, threadRootId);
  const newer = useNewerPages(channelId, conversationId, threadRootId, hasNewer);

  /** 첫 붙임이 겨누는 곳 — 안 읽은 곳(「새 메시지」 행)이면 true, 아니면 맨 아래 */
  const aimUnread = useRef(false);
  /** 다시 겨눌 때 올린다 — 행 수가 그대로여도(이어 받기 기다림이 시간으로 끝날 때) 첫 붙임 효과를 다시 돌린다 */
  const [aimNonce, setAimNonce] = useState(0);

  const positioned = useRef(false);
  /** 첫 붙임을 놓을 시각(performance.now 기준). 0 이면 끝났거나 사용자가 잡았다 — 효과가 다시 돌아도 되살아나지 않는다 */
  const settleUntil = useRef(0);
  /** 알림 줄의 「보기」로 가는 중인 승인 — 그 카드가 그려져 화면에 들 때까지 아래 효과가 이어 간다 */
  const [goingTo, setGoingTo] = useState<string>();
  const placeAim = useHoldAim(scrollRef, virtualizer, rowsRef, bundledRef, aim, setAim);
  /** 어느 행으로 간다 — 끝에 붙어 있지 않으므로 첫 붙임·끝 따라가기·이어 받은 뒤의 겨누기를 멈춘다 */
  const leaveEnd = useCallback(() => {
    settleUntil.current = 0;
    aimUnread.current = false;
    if (awaitRef.current !== undefined) {
      awaitTouched.current = true;
      awaitToEnd.current = false;
    }
    setStuck(false);
    leftEnd.current = true;
  }, [setStuck]);
  // 결과로 가기(스레드·검색 스펙 5.3) — 그 행(`messageId` 가 묶음 안이면 묶음 안의 그 글)을 가운데로 놓고 자리가 잡힐 때까지 붙든다
  const arrive = useCallback(
    (index: number, messageId?: string) => {
      const key = rowsRef.current[index]?.key;
      if (key === undefined) return;
      leaveEnd();
      setGoingTo(undefined);
      const next: Aim = { key, messageId };
      const el = scrollRef.current;
      const before = el?.scrollTop;
      placeAim(next);
      setAim(next);
      // 옮겨지지 않았으면 scroll 이벤트가 오지 않는다 — 끝에서 제자리로 갔으면 여전히 끝이라 새 글을 따라간다.
      // 높이가 아직 0 인 목록(막 열리는 스레드 시트, 숨은 목록)은 늘 끝으로 읽히므로 치지 않는다
      if (
        !el ||
        el.clientHeight === 0 ||
        el.scrollTop !== before ||
        hasNewer ||
        awaitRef.current !== undefined
      )
        return;
      if (el.scrollHeight - el.scrollTop - el.clientHeight > STICK_PX) return;
      setStuck(true);
      leftEnd.current = false;
    },
    [leaveEnd, placeAim, hasNewer, setStuck],
  );
  const jump = useJump(
    channelId,
    conversationId,
    threadRootId,
    timeline,
    ready,
    rows,
    arrive,
    bundles,
    bundled.byMessage,
  );
  const toApproval = useCallback(
    (approvalId: string) => {
      const lane = [...places.byLane].find(([, list]) => list.some((a) => a.id === approvalId))?.[0];
      const rootId = lane === undefined ? undefined : bundledRef.current.byRun.get(lane);
      const index = rowsRef.current.findIndex((r) => {
        if (r.kind === "approval") return r.approvalId === approvalId;
        if (r.kind === "bundle") return r.rootId === rootId;
        return (r.kind === "bubble" || r.kind === "message") && r.approvalIds.includes(approvalId);
      });
      if (index < 0) return;
      leaveEnd();
      setAim(undefined);
      virtualizer.scrollToIndex(index, { align: "center" });
      setGoingTo(approvalId);
    },
    [leaveEnd, virtualizer, places],
  );
  const goToApproval = (approvalId: string) => {
    const root = [...closedThreads].find(([a]) => a.id === approvalId)?.[1];
    if (root === undefined) return toApproval(approvalId);
    useApprovalGoal.setState({ id: approvalId });
    threads?.open(root);
  };
  const goal = useApprovalGoal((s) => s.id);
  const goalHere = timeline !== undefined && decidable.some((a) => a.id === goal) ? goal : undefined;
  useEffect(() => {
    if (goalHere === undefined) return;
    useApprovalGoal.setState({ id: undefined });
    toApproval(goalHere);
  }, [goalHere, toApproval]);
  useEffect(() => {
    const el = scrollRef.current;
    const win = el?.ownerDocument.defaultView;
    if (goingTo === undefined || !el || !win) return;
    const until = win.performance.now() + HIGHLIGHT_MS;
    let raf = 0;
    const tick = () => {
      const card = findApprovalCard(el, goingTo);
      const inView = () =>
        card !== null && approvalInView(card.getBoundingClientRect(), el.getBoundingClientRect());
      if (card && card === el.ownerDocument.activeElement && inView()) return setGoingTo(undefined);
      if (card) {
        // 화면보다 긴 카드는 단추가 있는 아래 끝을 보인다
        const tall = card.getBoundingClientRect().height > el.clientHeight;
        card.scrollIntoView({ block: tall ? "end" : "nearest" });
        card.focus({ preventScroll: true });
        // 행 가운데를 겨누던 것을 여기서 놓는다 — 남겨 두면 알림 줄이 사라져 영역이 커지는 순간 다시 행 가운데로 끌고 간다
        virtualizer.scrollToOffset(el.scrollTop);
      }
      if (win.performance.now() > until) setGoingTo(undefined);
      else raf = win.requestAnimationFrame(tick);
    };
    raf = win.requestAnimationFrame(tick);
    return () => win.cancelAnimationFrame(raf);
  }, [goingTo, virtualizer]);
  const highlighted = jump.highlighted;
  const bundleView = useMemo(
    (): BundleView => ({
      channelId,
      bundles,
      messagesById,
      bubbleRunIds: bubbleSet,
      bubbles,
      approvalsByLane: places.byLane,
      highlighted,
      inThread: inThreadList,
    }),
    [channelId, bundles, messagesById, bubbleSet, bubbles, places, highlighted, inThreadList],
  );
  /** 그 행이 지금 뷰포트에 걸쳐 있는가 — 잰 자리(추정 포함)와 스크롤 위치로 본다 */
  const rowInView = useCallback(
    (index: number): boolean => {
      const el = scrollRef.current;
      const m = virtualizer.measurementsCache[index];
      if (!el || !m) return false;
      return m.end > el.scrollTop && m.start < el.scrollTop + el.clientHeight;
    },
    [virtualizer],
  );
  /**
   * 「답 도착」 칩(답 묶음 설계) — 이 탭에서 새로 받은 에이전트 답이 묶음으로 들어갔는데 그 묶음 행이 화면 밖이면 띄운다. 묶음 안 글은
   * 루트 자리에 있어 바닥 따라가기·「새 메시지」 칩이 맡지 않는다. 새로 받은 것 = 실시간으로 받은 글 — 지금까지 본 가장 큰 seq 뒤의 글이되,
   * 떨어진 창(`hasNewer`)이던 동안의 변화는 뺀다. 떨어진 창에는 실시간 글이 들지 않으므로(timeline.ts `applyIncoming`) 그동안 끝이
   * 늘어난 것은 아래로 이어 받은 쪽(`useNewerPages`)이나 최신 쪽으로 갈아 끼운 것(`loadLatest`)이다 — 옛 답이라 칩을 세우지 않는다.
   * `below` 는 칩을 띄울 때 묶음 행이 뷰포트 아래에 있었는가(화살표 방향)
   */
  const [arrival, setArrival] = useState<{
    rootId: string;
    runId: string;
    agentId?: string;
    below: boolean;
  }>();
  const topSeq = useRef<number | undefined>(undefined);
  const wasDetached = useRef(hasNewer);
  useEffect(() => {
    if (!timelineItems) return;
    const last = timelineItems.at(-1)?.seq ?? 0;
    const before = topSeq.current;
    const detached = wasDetached.current || hasNewer;
    wasDetached.current = hasNewer;
    topSeq.current = detached ? last : Math.max(before ?? 0, last);
    if (before === undefined || detached) return;
    for (const m of timelineItems) {
      if (m.seq <= before || m.authorType !== "agent") continue;
      const rootId = bundled.byMessage.get(m.id);
      const runId = m.runId;
      if (rootId === undefined || runId === undefined) continue;
      const index = rowsRef.current.findIndex((r) => r.key === `bundle:${rootId}`);
      if (index < 0 || rowInView(index)) continue;
      const below = (virtualizer.measurementsCache[index]?.start ?? 0) >= (scrollRef.current?.scrollTop ?? 0);
      setArrival({ rootId, runId, agentId: m.authorId, below });
    }
  }, [timelineItems, bundled, rowInView, hasNewer, virtualizer]);
  const toArrival = () => {
    if (!arrival) return;
    setArrival(undefined);
    useBundleExpansion.getState().set(laneKey(arrival.runId, inThreadList), true);
    const index = rowsRef.current.findIndex((r) => r.key === `bundle:${arrival.rootId}`);
    if (index >= 0) arrive(index);
  };
  const { author } = useAuthors();
  const arrivalHandle = arrival
    ? (author({ authorType: "agent", authorId: arrival.agentId }).handle ?? "?")
    : undefined;
  // 묻는 것은 처음 위치를 잡기 전 한 번 — 배너가 뜰 경계(`showBanner` 와 같은 조건)이고 받은 목록에 구분선이 없을 때만.
  // 결과로 가기 목표를 안고 열렸으면 그리로 가므로 묻지 않는다
  const probing =
    !probe.done &&
    !positioned.current &&
    entryTracked &&
    !jump.pending &&
    timeline?.hasOlder === true &&
    firstSeq !== undefined &&
    entryReadSeq !== undefined &&
    entryReadSeq + 1 < firstSeq &&
    !rows.some((r) => r.kind === "unread");
  const probeStarted = useRef(false);
  useEffect(() => {
    if (!probing || probeStarted.current || entryReadSeq === undefined) return;
    probeStarted.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 오류·시간 초과면 지금처럼 끝에서 열고 배너 — 오류 토스트는 내지 않는다(배너가 대신한다).
    // 한 번만 묻는다 — 기다리는 동안 목록이 바뀌어도 다시 묻지 않는다(답은 그릴 때의 맨 앞과 견준다)
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), AWAIT_UNREAD_MAX_MS);
    });
    void Promise.race([firstRootAfter(conversationId, entryReadSeq).then((m) => m?.seq), late])
      .then(
        (first) => setProbe({ done: true, first }),
        () => setProbe({ done: true }),
      )
      .finally(() => clearTimeout(timer));
  }, [probing, conversationId, entryReadSeq]);
  // 검색에서 골라 도착한 행으로 초점을 옮긴다 — 대화상자가 닫히기 전에는 그 초점 가두기가 도로 가져가므로 붙을 때까지 프레임마다
  // 다시 해 본다(강조가 풀릴 때까지). 행은 초점을 받은 뒤에도 `tabIndex` 를 지닌다(`landed`) — 떼면 초점이 body 로 떨어진다
  const [landed, setLanded] = useState<string>();
  const { focus: focusId, focused } = jump;
  useEffect(() => {
    const el = scrollRef.current;
    const win = el?.ownerDocument.defaultView;
    if (focusId === undefined || !el || !win) return;
    setLanded(focusId);
    const until = win.performance.now() + HIGHLIGHT_MS;
    let raf = 0;
    const doc = el.ownerDocument;
    const tick = () => {
      const index = rowsRef.current.findIndex((r) => rowHolds(r, focusId, bundledRef.current.byMessage));
      const row = el.querySelector<HTMLElement>(`[data-index="${index}"]`);
      if (doc.activeElement !== row && !focusIsFree(doc, el)) {
        focused();
        return;
      }
      row?.focus({ preventScroll: true });
      if ((row && doc.activeElement === row) || win.performance.now() > until) focused();
      else raf = win.requestAnimationFrame(tick);
    };
    tick();
    return () => win.cancelAnimationFrame(raf);
  }, [focusId, focused]);
  // 배너로 받은 창에서 첫 안 읽은 곳(구분선 행)으로 — 행은 받은 창이 목록에 반영된 뒤에야 생긴다. 받은 창에서 한 번만 찾는다:
  // 없다고 남겨 두면 나중에 다른 창(이어 받기·과거 페이지)에 구분선이 생기는 순간 보던 자리를 그리로 끌고 간다.
  // 구분선이 없으면(그 창의 안 읽은 글이 다 내 글 등) 배너가 물은 첫 루트 행으로 간다 — 이동을 거두면 들어갈 때의 끝 맞추기
  // (virtual-core 가 5초 동안 끝을 다시 겨눈다)가 살아 있는 동안 받은 목록의 끝까지 끌려 내려간다
  const [toUnread, setToUnread] = useState(false);
  const [bannerGone, setBannerGone] = useState(false);
  useEffect(() => {
    if (!toUnread) return;
    setToUnread(false);
    let index = rows.findIndex((r) => r.kind === "unread");
    if (index < 0 && entryReadSeq !== undefined)
      index = rows.findIndex((r) => r.kind === "message" && r.message.seq > entryReadSeq);
    if (index >= 0) arrive(index);
  }, [toUnread, rows, arrive, entryReadSeq]);
  // 「끝이 보임」은 붙어 있음(`stuck`)이다. 그 처음 값(true)은 스크롤하기 전 값이라 떨어진 창과 결과로 가기 목표를 따로 뺀다 —
  // 떨어진 창의 아래 끝은 진짜 끝이 아니고(`lastSeq` 는 창이 아니라 채널의 끝이라 보내면 받지 않은 메시지까지 읽음이 된다),
  // 목표를 안고 열린 목록은 끝으로 가지 않는다
  useReadAtEnd(
    conversationId,
    threadRootId === undefined && !covered && conversationId !== NEW_CONVERSATION,
    stuck && !hasNewer && !jump.pending && !entryHold,
    timeline?.lastSeq ?? 0,
  );

  // 처음(캐시가 있으면 마운트 때, 없으면 첫 응답 때) 맨 아래로.
  // 한 번 겨누고 마는 것으로는 모자란다 — 행은 추정 높이(64)로 먼저 잡혔다가 그 뒤에 실제로 재어지는데,
  // 겨누기는 맞게 되고 그 다음 프레임에 도로 맨 위로 떨어진다. 브라우저에서 잰 것(80건 채널, 뷰포트 658):
  // scrollToEnd 직후 scrollTop 4526/총 5184 → 다음 프레임 0/4029. 줄어든 만큼(−1155)이 아니라 0 이 된다 —
  // virtual-core 가 줄어든 총 높이를 보정할 때 아직 한 번도 못 본 스크롤 오프셋(0)에서 빼는 것으로 보인다.
  // 그래서 총 높이가 잦아들 때까지 프레임마다 끝에 다시 붙인다. 사용자가 손을 대면 그 자리에서 멈춘다 —
  // 스스로 위로 올린 사람을 끌어내리지 않는다(스펙 5.5: 맨 아래에 붙어 있을 때만 따라간다).
  // 결과로 가기 목표를 안고 열렸으면 끝으로 가지 않는다 — 그 메시지로 간다(`useJump`).
  // 안 읽은 채널은 끝이 아니라 첫 안 읽은 곳 — 「새 메시지」 행이 뷰포트 위쪽(`UNREAD_CONTEXT_PX`)에 오게 같은 방식으로 붙인다.
  // 그때는 끝에 붙지 않았으므로 읽음이 가지 않는다(끝까지 내리면 간다). 구분선과 끝이 한 화면에 다 보이면 끝에 붙은 것이다.
  // 캐시가 낡았으면(`awaitSeq`) 행이 아직 없을 때는 끝으로 열어 두고 그 행이 생길 때 한 번 내려앉으며, 다 받으면 그 자리에서
  // 끝 보임을 다시 잰다. 처음 한 번만이다 — 그 뒤의 새 글·과거 페이지·패널 여닫기는 다시 끌고 가지 않는다
  const jumpPending = jump.pending;
  // 이어 받기를 기다리던 구분선이 생겼다 / 다 받았다(서버가 아는 최신에 닿았다). 사용자가 손을 댔거나 시간이 지난 것은 아래 효과
  useLayoutEffect(() => {
    if (awaitSeq === undefined) return;
    if ((timeline?.lastSeq ?? 0) >= awaitSeq) finishAwait();
    else if (!aimUnread.current && !awaitTouched.current && rows.some((r) => r.kind === "unread"))
      aimAtUnread();
  });
  useEffect(() => {
    const el = scrollRef.current;
    if (awaitSeq === undefined || !el) return;
    // 손을 대면 그 뒤로는 겨누지 않는다 — 스스로 움직인 사람을 끌고 가지 않는다. 읽음은 다 받을 때까지 그대로 붙잡는다.
    // 끝내 다 받지 못하면 가진 것으로 판정한다
    const handsOn = () => {
      awaitTouched.current = true;
    };
    const timer = setTimeout(finishAwait, AWAIT_UNREAD_MAX_MS);
    for (const type of HANDS_ON) el.addEventListener(type, handsOn, { passive: true });
    return () => {
      clearTimeout(timer);
      for (const type of HANDS_ON) el.removeEventListener(type, handsOn);
    };
  }, [awaitSeq]);
  // 보일 행이 하나도 없는 채널(답글뿐 등)은 붙잡을 것이 없다
  const empty = timeline !== undefined && rows.length === 0;
  useEffect(() => {
    if (empty) setEntryHold(false);
  }, [empty]);
  /** 끝으로 가려 했다 — 구분선으로 겨누지 않는다. 기다리는 중이면 다 받을 때 끝으로 가게 표시한다(그 자리에서 풀면 읽음이 샌다) */
  function markGoingToEnd() {
    setAim(undefined);
    settleUntil.current = 0;
    aimUnread.current = false;
    if (awaitRef.current !== undefined) awaitTouched.current = awaitToEnd.current = true;
  }
  function settleSoon() {
    const win = scrollRef.current?.ownerDocument.defaultView;
    if (win) settleUntil.current = win.performance.now() + SETTLE_MAX_MS;
  }
  /** 「새 메시지」 행으로 (다시) 겨눈다 — 첫 붙임을 잠깐 되살려 `pin` 이 그 자리와 끝 보임을 정한다. 칩은 들어갈 때의 읽음 위치부터 센다 */
  function aimAtUnread() {
    aimUnread.current = true;
    settleSoon();
    setStuck(false);
    setSeen(entryReadSeq ?? 0);
    setAimNonce((n) => n + 1);
  }
  /**
   * 이어 받기 기다림을 끝내고 읽음을 놓는다. 그 사이 손을 댄 사람은 그 자리에서 끝이 보이는지만 다시 잰다. 아니면 구분선이 있으면
   * 다 받은 목록에서 다시 겨누고, 없으면(전부 내 글·답글) 열어 둔 끝으로 — 기다리는 동안은 받은 글을 따라가지 않았다
   */
  function finishAwait() {
    setAwaitSeq(undefined);
    setEntryHold(false);
    const el = scrollRef.current;
    if (awaitToEnd.current) {
      setStuck(true);
      virtualizer.scrollToEnd();
    } else if (awaitTouched.current) {
      if (el) setStuck(el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX);
    } else if (rowsRef.current.some((r) => r.kind === "unread")) aimAtUnread();
    else {
      setStuck(true);
      virtualizer.scrollToEnd();
    }
  }
  /** 서버는 가진 목록 뒤에도 글이 있다고 안다 — 이어 받기가 거기까지 닿을 때까지 읽음을 붙잡고 끝에 붙지 않은 것으로 둔다. 아니면 곧바로 놓는다 */
  function holdForCatchUp() {
    const latest = useUnread.getState().byConversation[conversationId]?.seenSeq ?? 0;
    if (cachedAtMount && latest > (timeline?.lastSeq ?? 0)) {
      setAwaitSeq(latest);
      setStuck(false);
    } else setEntryHold(false);
  }
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const win = el?.ownerDocument.defaultView;
    if (!el || !win || rows.length === 0) return;
    const pin = () => {
      if (!aimUnread.current) {
        el.scrollTop = el.scrollHeight - el.clientHeight;
        return;
      }
      const index = rowsRef.current.findIndex((r) => r.kind === "unread");
      // `getOffsetForIndex` 는 스크롤 끝으로 잘라 돌려줘 끝 가까운 구분선의 자리가 틀어진다 — 행의 시작을 직접 읽는다(브라우저가 자른다)
      const start = index < 0 ? undefined : virtualizer.measurementsCache[index]?.start;
      if (start === undefined) return;
      const top = Math.max(0, start - UNREAD_CONTEXT_PX);
      virtualizer.scrollToOffset(top);
      el.scrollTop = top;
      // 구분선을 위에 둬도 끝이 함께 보이면(한 화면에 다 들어가는 안 읽음) 끝에 붙은 것이다 — 이어 받기를 기다리는 동안은 아니다
      const atEnd =
        awaitRef.current === undefined && el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
      if (atEnd !== stuckRef.current) setStuck(atEnd);
      leftEnd.current = !atEnd;
    };
    if (!positioned.current) {
      positioned.current = true;
      if (jumpPending) {
        settleUntil.current = 0;
        pinned.current = false;
        setEntryHold(false);
        return;
      }
      if (entryTracked && rows.some((r) => r.kind === "unread")) {
        aimUnread.current = true;
        setStuck(false);
        setSeen(entryReadSeq ?? 0);
        holdForCatchUp();
      } else {
        if (entryTracked) holdForCatchUp();
        virtualizer.scrollToEnd();
      }
      pin();
      settleUntil.current = win.performance.now() + SETTLE_MAX_MS;
    }
    if (settleUntil.current <= win.performance.now()) return;
    let raf = 0;
    let stableFrames = 0;
    let lastHeight = el.scrollHeight;
    const stop = () => {
      win.cancelAnimationFrame(raf);
      for (const type of HANDS_ON) el.removeEventListener(type, handsOn);
    };
    /** 사용자가 스크롤을 잡았다 — 다시 붙이지 않는다 */
    function handsOn() {
      settleUntil.current = 0;
      stop();
    }
    const tick = () => {
      if (win.performance.now() > settleUntil.current) return stop();
      stableFrames = el.scrollHeight === lastHeight ? stableFrames + 1 : 0;
      lastHeight = el.scrollHeight;
      pin();
      if (stableFrames >= SETTLE_FRAMES) {
        settleUntil.current = 0;
        return stop();
      }
      raf = win.requestAnimationFrame(tick);
    };
    // 구분선으로 내려앉는 때(이어 받기를 기다리다 행이 생긴 순간)는 앞서 걸린 끝 겨누기를 지금 바로 갈아 끼운다
    if (aimUnread.current) pin();
    raf = win.requestAnimationFrame(tick);
    for (const type of HANDS_ON) el.addEventListener(type, handsOn, { passive: true });
    return stop;
    // 질의가 끝나면 스크롤 영역이 붙는다 — 행 수가 그대로여도(경계가 안 맞았다) 다시 돌아 첫 위치를 잡는다
  }, [rows.length, virtualizer, jumpPending, aimNonce, probing]);

  // 내가 보낸 항목이 붙으면 위를 보고 있었어도 끝으로. 떨어진 창이면 먼저 최신으로 — 보내는 중 항목은 늘 목록 끝이라
  // 창 뒤에 곧바로 붙으면 그 사이의 받지 않은 메시지가 보이지 않은 채 이어진 것처럼 보인다
  const lastPending = timeline?.pending.at(-1)?.clientMsgId;
  const prevPending = useRef(lastPending);
  useLayoutEffect(() => {
    if (lastPending === prevPending.current) return;
    prevPending.current = lastPending;
    if (lastPending === undefined) return;
    markGoingToEnd();
    setStuck(true);
    if (hasNewer) {
      loadLatest(qc, channelId, conversationId, threadRootId).then(
        () => virtualizer.scrollToEnd(),
        reportPageError,
      );
      return;
    }
    virtualizer.scrollToEnd();
  }, [lastPending, virtualizer, hasNewer, qc, channelId, conversationId, threadRootId, setStuck]);

  // 끝에 붙은 채 마지막 행이 다른 key 로 바뀌면(버블 → 확정 메시지, 보내는 중 → 확정) 끝으로. 행 수가 같아 followOnAppend 가
  // 걸리지 않고, 새 행이 추정 높이로 먼저 잡혔다 재어지면 virtual-core 는 끝까지 남은 거리를 그대로 둔다.
  // scrollToEnd 는 다시 그려진 뒤에도 끝이 맞을 때까지 프레임마다 다시 겨눈다
  const lastKey = rows.at(-1)?.key;
  const prevLastKey = useRef(lastKey);
  useLayoutEffect(() => {
    if (lastKey === prevLastKey.current) return;
    prevLastKey.current = lastKey;
    if (!stuckRef.current) return;
    // 끝 가까운 글로 가 끝에 서 있던 사람도 새 글은 따라간다
    setAim(undefined);
    virtualizer.scrollToEnd();
  }, [lastKey, virtualizer]);

  // 카드가 글의 행으로 옮겨 갔다(`landing`) — 그리기 전에 카드까지 잰 높이로 맞추고, 짧아진 사이 브라우저가 자른 scrollTop 을 되돌린다.
  // 뷰포트 위로 지나간 글은 virtual-core 가 맞춘다
  useLayoutEffect(() => {
    drawnPlaces.current = places;
    const el = scrollRef.current;
    const top = virtualizer.scrollOffset;
    if (landing.length === 0 || !el || top === null) return;
    for (const messageId of landing) {
      const index = rowsRef.current.findIndex((r) => r.kind === "message" && r.message.id === messageId);
      const row = el.querySelector<HTMLElement>(`[data-index="${index}"]`);
      if (row && (virtualizer.measurementsCache[index]?.end ?? 0) > top)
        virtualizer.resizeItem(index, row.offsetHeight);
    }
    // 늘어난 길이는 다음 그리기에서야 붙는다 — 먼저 적어야 되돌리는 scrollTop 이 다시 잘리지 않는다
    const sizer = el.firstElementChild as HTMLElement | null;
    if (sizer) sizer.style.height = `${virtualizer.getTotalSize()}px`;
    if (el.scrollTop < top) el.scrollTop = top;
  });

  /**
   * 손가락이 닿아 있거나 뗀 뒤 관성으로 움직이는 중인가 — 그때 scrollTop 을 쓰면 iOS 에서 관성이 끊긴다(virtual-core 도 그동안 미룬다).
   * 끝 맞추기를 미뤘으면(`owesEnd`) 멎은 뒤에 한다
   */
  const finger = useRef(false);
  const owesEnd = useRef(false);
  const gliding = useCallback(() => finger.current, []);

  // 늘어난 길이가 문서에 붙은 바로 그때 끝에 다시 맞춘다 — 그 전에는 브라우저가 scrollTop 을 옛 끝에서 자른다
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinned.current || aim !== undefined || hasNewer || awaitSeq !== undefined) return;
    const end = el.scrollHeight - el.clientHeight;
    if (el.scrollTop >= end) return;
    if (gliding()) owesEnd.current = true;
    else el.scrollTop = end;
  }, [totalSize, aim, hasNewer, awaitSeq, gliding]);

  // 뷰포트가 줄면(연결 배너가 생기거나 창이 작아지면) 브라우저는 scrollTop 을 그대로 둬 끝에서 그만큼 떨어진다 —
  // 붙어 있는 동안에만 다시 겨눈다. 스스로 위로 올린 사람은 끌어내리지 않는다(스펙 5.5, 태스크 13 수정 라운드 규칙).
  // 반영은 한 프레임 미룬다 — ResizeObserver 콜백 안에서 배치를 또 바꾸면 「loop completed with undelivered notifications」 가 난다
  // 타임라인을 받기 전(과 처음 안 읽은 곳을 묻는 동안)에는 스크롤 영역 대신 자리표시를 그린다 — 붙을 때 다시 건다
  const mounted = timeline !== undefined && !probing;
  useEffect(() => {
    const el = scrollRef.current;
    if (!mounted || !el) return;
    const onHands = () => {
      handsAt.current = performance.now();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onDown = (e: Event) => {
      clearTimeout(timer);
      finger.current = true;
      // 닿은 행이 그 사이 사라지면(버블이 글로 바뀐다) 떼는 이벤트가 목록까지 올라오지 않는다
      for (const type of ["touchend", "touchcancel"])
        e.target?.addEventListener(type, onUp, { once: true, passive: true });
    };
    const settle = () => {
      if (virtualizer.isScrolling) {
        timer = setTimeout(settle, GLIDE_CHECK_MS);
        return;
      }
      finger.current = false;
      if (owesEnd.current && pinned.current) el.scrollTop = el.scrollHeight - el.clientHeight;
      owesEnd.current = false;
    };
    const onUp = (e: Event) => {
      if ((e as TouchEvent).touches?.length > 0) return;
      clearTimeout(timer);
      timer = setTimeout(settle, GLIDE_CHECK_MS);
    };
    const listeners = [
      ...[...HANDS_ON, "touchmove"].map((type) => [type, onHands] as const),
      ["touchstart", onDown] as const,
      ["touchend", onUp] as const,
      ["touchcancel", onUp] as const,
    ];
    for (const [type, on] of listeners) el.addEventListener(type, on, { passive: true });
    return () => {
      clearTimeout(timer);
      finger.current = false;
      for (const [type, on] of listeners) el.removeEventListener(type, on);
    };
  }, [mounted, virtualizer]);
  // 알림 줄이 뜨고 지는 것도 영역의 크기를 바꾼다. 끝에서 조금 올린 사람(`STICK_PX` 안)을 그 까닭으로 끝에 다시 붙이면 카드가 보여 줄이
  // 사라지고, 다시 올리면 또 뜬다 — 그때는 끝에 딱 붙어 있던 때만 다시 붙인다
  const barShown = barApprovals.length > 0;
  const barToggled = useRef(false);
  const lastGap = useRef(0);
  const prevBarShown = useRef(barShown);
  useLayoutEffect(() => {
    if (prevBarShown.current === barShown) return;
    prevBarShown.current = barShown;
    barToggled.current = true;
  }, [barShown]);
  useEffect(() => {
    const el = scrollRef.current;
    const win = el?.ownerDocument.defaultView;
    if (!mounted || !el || !win) return;
    let raf = 0;
    const observer = new win.ResizeObserver(() => {
      measureApprovals();
      const byBar = barToggled.current;
      barToggled.current = false;
      if (!pinned.current && (!stuckRef.current || (byBar && lastGap.current > 1))) return;
      win.cancelAnimationFrame(raf);
      raf = win.requestAnimationFrame(() => {
        if (!pinned.current && !stuckRef.current) return;
        if (!stuckRef.current && gliding()) {
          owesEnd.current = true;
          return;
        }
        virtualizer.scrollToEnd();
        el.scrollTop = el.scrollHeight - el.clientHeight;
      });
    });
    observer.observe(el);
    return () => {
      win.cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [mounted, virtualizer, measureApprovals, gliding]);

  // 떨어진 창의 아래 끝은 목록의 끝이 아니다 — 붙어 있지 않은 것으로 둬 새 행을 따라가지 않는다(아래로 이어 받기가 연달아 돌지 않게).
  // 이어 받기를 기다리는 동안의 끝도 아직 끝이 아니다 — 다 받으면 `finishAwait` 가 잰다
  const onScroll = () => {
    quiet.noteScroll();
    const el = scrollRef.current;
    if (!el) return;
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    lastGap.current = fromBottom;
    measureApprovals();
    const canStick = !hasNewer && awaitRef.current === undefined;
    noteStuck(fromBottom <= STICK_PX && canStick);
    const last = lastScroll.current;
    lastScroll.current = { top: el.scrollTop, height: el.scrollHeight };
    const movedUp = el.scrollTop < last.top && el.scrollHeight === last.height;
    leftEnd.current = fromBottom > STICK_PX && (leftEnd.current || movedUp);
    // 멀리 올라갔으면 손을 댔는지 보지 않는다 — 찾기, 초점이 밖일 때의 Page Up, 오래 잡은 스크롤 막대는 목록에 이벤트를 남기지 않는다
    const byHand = el.scrollTop < last.top && performance.now() - handsAt.current < HANDS_MS;
    if (fromBottom <= 1) pinned.current = canStick;
    else if (byHand || (movedUp && fromBottom > STICK_PX)) pinned.current = false;
    older.onScrollTop(el.scrollTop);
    newer.onScrollBottom(fromBottom);
    if (arrival) {
      const index = rowsRef.current.findIndex((r) => r.key === `bundle:${arrival.rootId}`);
      if (index < 0 || rowInView(index)) setArrival(undefined);
    }
  };

  // 초점이 든 행을 기억한다(`rangeExtractor`). 행은 DOM 에서 찾지 않고 행의 `onFocus` 가 적는다 — 행에서 연 대화상자(portal)는 DOM 으로는
  // 목록 밖이지만 React 이벤트는 연 행을 거쳐 온다. 메뉴는 붙들지 않는다 — 연 단추를 따라 화면 밖으로 나가므로, 남겨 두면 보이지 않는 채로
  // 열려 있다. 영역을 떠나면 잊는다 — 떠나는 순간(focusout)에는 아직 새 자리가 정해지지 않았으므로
  // 한 틱 뒤에 본다. 브라우저 창이 초점을 잃을 때(다른 앱·탭)는 초점이 그 요소에 그대로 남으므로 잊지 않는다
  const onFocusCapture = (e: FocusEvent) => {
    if (e.target === e.currentTarget || e.target.closest('[role="menu"]')) focusedKey.current = undefined;
    focusedEl.current = e.target;
    focusedApproval.current = (e.target as Element).closest<HTMLElement>(
      "[data-approval-id]",
    )?.dataset.approvalId;
  };
  const onBlurCapture = () => {
    queueMicrotask(() => {
      const el = scrollRef.current;
      if (!el?.contains(el.ownerDocument.activeElement) && !inRowWindow(el, focusedEl.current)) {
        focusedKey.current = undefined;
        focusedEl.current = null;
        focusedApproval.current = undefined;
      }
    });
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const id = focusedApproval.current;
    if (!el || id === undefined || el.ownerDocument.activeElement !== el.ownerDocument.body) return;
    focusedApproval.current = undefined;
    const card = findApprovalCard(el, id);
    (card?.querySelector<HTMLElement>('[data-slot="approval-outcome"]') ?? el).focus({ preventScroll: true });
  }, [rows]);

  // 칩은 누르면 사라진다 — 초점을 목록으로 옮겨 잃지 않게
  const toEnd = () => {
    // 첫 붙임이 아직 구분선을 겨누고 있어도 그만둔다 — 끝으로 간 사람을 되끌지 않는다
    markGoingToEnd();
    setStuck(true);
    virtualizer.scrollToEnd();
    scrollRef.current?.focus({ preventScroll: true });
  };
  const toLatest = async () => {
    // 받은 뒤에 놓으면 목록이 갈리는 순간까지 붙들려 끝에 못 미쳐 선다
    setAim(undefined);
    try {
      await loadLatest(qc, channelId, conversationId, threadRootId);
    } catch (e) {
      reportPageError(e);
      return;
    }
    toEnd();
  };

  // 처음 안 읽은 곳이 불러온 가장 옛 메시지보다 앞이면 불러온 목록에 없다 — 그곳을 가운데 둔 창을 받는다.
  // 받은 것이 지금 것이 되기 전(사본에서 복원했거나 다시 받는 중)에는 띄우지 않는다: 받은 창을 뒤이은 다시 받기가 최신 쪽으로 덮는다(`useJump` 와 같다).
  // 옛 쪽이 남았을 때만 — seq 는 채널의 세션들이 같이 써서, 세션을 처음부터 다 불러왔어도 가장 옛 seq 앞에 다른 세션 몫의 빈틈이 있다
  const oldestSeq = timeline?.items[0]?.seq;
  const showBanner =
    entryReadSeq !== undefined &&
    !bannerGone &&
    ready &&
    timeline?.hasOlder === true &&
    oldestSeq !== undefined &&
    entryReadSeq + 1 < oldestSeq &&
    settledReadSeq === undefined;
  const toFirstUnread = async () => {
    if (entryReadSeq === undefined) return;
    let found: boolean;
    try {
      found = await jumpToFirstRootAfter(qc, channelId, conversationId, entryReadSeq);
    } catch (e) {
      reportPageError(e);
      return;
    }
    setBannerGone(true);
    if (found) setToUnread(true);
    else toEnd();
  };

  // 질의가 끝날 때까지는 타임라인이 없을 때와 같은 자리표시 — 스크롤 영역이 없으니 첫 위치도 잡지 않는다
  if (!timeline || probing) return <Skeleton />;
  const items = virtualizer.getVirtualItems();
  return (
    <ScrollQuietContext value={quiet}>
      <div data-slot="messages" className="flex min-h-0 flex-1 flex-col">
        {/* 칩·배너는 이 상자 안에 떠 있다 — 알림 줄은 밖(아래)이라 서로 겹치지 않는다 */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {older.loading && (
            <p
              role="status"
              className="absolute inset-x-0 top-2 z-10 mx-auto w-fit rounded-full border bg-ui-bg px-3 py-1 text-xs text-ui-muted shadow-sm"
            >
              이전 메시지를 불러오는 중…
            </p>
          )}
          {showBanner && (
            <div
              className={cn(
                "absolute inset-x-0 z-10 flex justify-center",
                older.loading ? "top-11" : "top-2",
              )}
            >
              <Button size="sm" color="neutral" onClick={() => void toFirstUnread()}>
                읽지 않은 메시지로 이동
              </Button>
            </div>
          )}
          <div
            ref={scrollRef}
            data-scroller
            role="region"
            aria-label={threadRootId === undefined ? "메시지" : "스레드 메시지"}
            tabIndex={0}
            onScroll={onScroll}
            onFocus={onFocusCapture}
            onBlur={onBlurCapture}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:ring-inset"
          >
            <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
              {items.map((v) => {
                const row = rows[v.index];
                if (!row) return null;
                // 결과로 가기가 도착한 메시지 — 색이 옅어지며 풀린다. 움직임을 줄이는 설정이면 색만 바뀐다
                const lit = row.kind === "message" && row.message.id === jump.highlighted;
                return (
                  <div
                    key={v.key}
                    data-index={v.index}
                    data-highlighted={lit || undefined}
                    tabIndex={
                      landed !== undefined && rowHolds(row, landed, bundled.byMessage) ? -1 : undefined
                    }
                    ref={virtualizer.measureElement}
                    onFocus={() => {
                      focusedKey.current = row.key;
                    }}
                    className={cn(
                      "absolute top-0 left-0 w-full transition-colors duration-700 motion-reduce:transition-none",
                      lit && "bg-highlight/35",
                    )}
                    style={{ transform: `translateY(${v.start}px)` }}
                  >
                    <MessageErrorBoundary resetKey={resetKeyOf(row)}>
                      <RowView
                        row={row}
                        channelId={channelId}
                        inThread={threadRootId !== undefined}
                        bubble={
                          row.kind === "bubble" ? bubbles?.(row.runId, bubbleSlots.get(row.runId)) : undefined
                        }
                        bundleView={row.kind === "bundle" ? bundleView : undefined}
                      />
                    </MessageErrorBoundary>
                  </div>
                );
              })}
            </div>
            {rows.length === 0 && emptyView}
            {rows.length === 0 && !emptyView && (
              <p className="p-6 text-center text-sm text-ui-muted">
                {/* 보관한 채널에는 멘션을 보낼 수 없다 — 부르라는 안내를 빼고 */}
                {archived ? "메시지가 없습니다" : (emptyText ?? "메시지가 없습니다")}
              </p>
            )}
          </div>
          {newer.loading && (
            <p
              role="status"
              className="absolute inset-x-0 bottom-14 z-10 mx-auto w-fit rounded-full border bg-ui-bg px-3 py-1 text-xs text-ui-muted shadow-sm"
            >
              다음 메시지를 불러오는 중…
            </p>
          )}
          <div
            aria-live="polite"
            className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center"
          >
            {hasNewer ? (
              <Button size="sm" className="pointer-events-auto" onClick={() => void toLatest()}>
                최신 메시지로 이동
                <ArrowDownIcon aria-hidden />
              </Button>
            ) : arrival ? (
              <Button size="sm" className="pointer-events-auto" onClick={toArrival}>
                @{arrivalHandle} 새 답변 보기
                {arrival.below ? <ArrowDownIcon aria-hidden /> : <ArrowUpIcon aria-hidden />}
              </Button>
            ) : (
              unseen > 0 && (
                <Button size="sm" className="pointer-events-auto" onClick={toEnd}>
                  새 메시지 {unseen}개
                  <ArrowDownIcon aria-hidden />
                </Button>
              )
            )}
          </div>
        </div>
        <ApprovalBar
          approvals={barApprovals}
          onGo={goToApproval}
          inThread={(approval) => closedThreads.has(approval)}
        />
      </div>
    </ScrollQuietContext>
  );
}

/** 버블·목록 행에 있던 카드를 새로 받은 글의 id */
function landedOn(before: ApprovalPlaces, after: ApprovalPlaces): readonly string[] {
  const was = new Set([...before.byBubble.values(), before.list].flat().map((a) => a.id));
  return [...after.byMessage].filter(([, list]) => list.some((a) => was.has(a.id))).map(([id]) => id);
}

/** 행 내용이 바뀌면 에러 경계를 풀어 다시 그려 본다(수정된 메시지·보내는 중 상태) */
function resetKeyOf(row: Row): unknown {
  if (row.kind === "message") return row.message;
  if (row.kind === "pending") return row.pending;
  return row.key;
}

const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/** groupRows 는 갱신마다 행 객체를 새로 만든다 — 내용(메시지·보내는 중 항목의 정체성, 머리 여부)이 같으면 다시 그리지 않는다 */
function sameRow(a: Row, b: Row): boolean {
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === "message" && b.kind === "message")
    return (
      a.message === b.message &&
      a.head === b.head &&
      a.activity === b.activity &&
      sameIds(a.approvalIds, b.approvalIds)
    );
  if (a.kind === "bubble" && b.kind === "bubble") return sameIds(a.approvalIds, b.approvalIds);
  if (a.kind === "pending" && b.kind === "pending") return a.pending === b.pending;
  if (a.kind === "bundle" && b.kind === "bundle") return a.bundle === b.bundle;
  // 구분선(날짜)·승인(approvalId)은 key 에 다 들어 있다 — 카드 안은 저마다 스토어를 구독한다
  return true;
}

/** 묶음 행이 그릴 때 보는 목록의 것 — 메시지·버블·승인의 자리 */
type BundleView = {
  channelId: string;
  bundles: ReadonlyMap<string, Bundle>;
  messagesById: ReadonlyMap<string, Message>;
  bubbleRunIds: ReadonlySet<string>;
  bubbles: MessageListProps["bubbles"];
  approvalsByLane: ReadonlyMap<string, readonly Approval[]>;
  highlighted?: string;
  /** 스레드 패널의 묶음인가 — 펼침 상태를 메인과 따로 두고(`laneKey`), 「스레드에서 보기」를 두지 않는다 */
  inThread: boolean;
};

type RowProps = {
  row: Row;
  channelId: string;
  inThread: boolean;
  bubble: ReactNode;
  bundleView: BundleView | undefined;
};
const RowView = memo(
  function RowView({ row, channelId, inThread, bubble, bundleView }: RowProps) {
    switch (row.kind) {
      case "divider":
        return <DayDivider date={row.date} />;
      case "message":
        return row.message.kind === "system" ? (
          <SystemCard message={row.message} />
        ) : (
          <>
            <MessageItem message={row.message} head={row.head} inThread={inThread} activity={row.activity} />
            <RunApprovals approvalIds={row.approvalIds} channelId={channelId} />
          </>
        );
      case "pending":
        return <PendingItem pending={row.pending} />;
      case "bubble":
        return bubble ?? null;
      case "approval":
        return <ApprovalCard approvalId={row.approvalId} channelId={channelId} />;
      case "unread":
        return <NewMessagesDivider />;
      case "bundle":
        return bundleView ? <ReplyBundle bundle={row.bundle} {...bundleView} /> : null;
    }
  },
  (a: RowProps, b: RowProps) =>
    a.bubble === b.bubble &&
    a.bundleView === b.bundleView &&
    a.channelId === b.channelId &&
    a.inThread === b.inThread &&
    sameRow(a.row, b.row),
);

/** 버블·글 아래에 두는 그 런의 승인 카드 — 카드의 왼쪽을 본문에 맞춘다(아바타 자리만큼 들인다) */
function RunApprovals({ approvalIds, channelId }: { approvalIds: readonly string[]; channelId: string }) {
  if (approvalIds.length === 0) return null;
  return (
    <div className="pl-12 *:justify-start">
      {approvalIds.map((id) => (
        <ApprovalCard key={id} approvalId={id} channelId={channelId} />
      ))}
    </div>
  );
}

function NewMessagesDivider() {
  return (
    <div role="separator" aria-label="새 메시지" className="flex items-center gap-3 px-4 py-2">
      <div className="h-px flex-1 bg-ui-accent/40" />
      <span className="text-xs font-medium text-ui-accent-text">새 메시지</span>
      <div className="h-px flex-1 bg-ui-accent/40" />
    </div>
  );
}

function DayDivider({ date }: { date: string }) {
  // date 는 그 시간대의 YYYY-MM-DD — 정오로 만들어 어느 시간대에서 읽어도 같은 날이 되게
  const label = DAY.format(new Date(`${date}T12:00:00`));
  return (
    <div role="separator" aria-label={label} className="flex items-center gap-3 px-4 py-2">
      <div className="h-px flex-1 bg-ui-border" />
      <span className="text-xs font-medium text-ui-muted">{label}</span>
      <div className="h-px flex-1 bg-ui-border" />
    </div>
  );
}

function Skeleton() {
  return (
    <div
      data-slot="messages"
      role="status"
      aria-label="메시지를 불러오는 중"
      className="flex min-h-0 flex-1 flex-col gap-5 p-4"
    >
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex gap-3">
          <div className="size-9 shrink-0 animate-pulse rounded-full bg-ui-sunken motion-reduce:animate-none" />
          <div className="flex flex-1 flex-col gap-2 pt-1">
            <div className="h-3 w-24 rounded-ui-sm bg-ui-sunken" />
            <div className="h-3 w-2/3 rounded-ui-sm bg-ui-sunken" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * 맨 아래에 붙어 있지 않을 때 들어온 확정 메시지 수(스펙 5.5 칩). 붙어 있으면 본 것으로 친다.
 * 내 메시지는 세지 않는다(보낼 때 끝으로 간다). 기준은 처음에 가진 마지막 메시지의 seq 이고, 구분선에서 열면 부르는 쪽이
 * 돌려받은 setter 로 들어갈 때의 읽음 위치로 옮긴다(칩이 그 뒤에 온 수를 센다). 타임라인의 `lastSeq` 를 쓰지 않는 까닭 — 사본에서
 * 복원한 타임라인은 그것이 0 이라(첫 구독을 새로 받게) 오프라인에서 위로 올리자마자 전부 새 메시지로 센다
 */
function useUnseen(
  timeline: Timeline | undefined,
  stuck: boolean,
  stuckRef: { readonly current: boolean },
  /** 답 묶음에 든 메시지 — 루트 자리에 있는 것으로 봐 세지 않는다(「답 도착」 칩이 맡는다) */
  bundled: ReadonlyMap<string, string>,
): [number, (seq: number) => void] {
  const me = useMe().data?.user.id;
  const lastSeq = timeline?.items.at(-1)?.seq ?? 0;
  const [seenSeq, setSeenSeq] = useState(lastSeq);
  // 끝에 붙은 것은 지금 값(ref)으로 본다 — 처음 위치가 구분선이면 이 렌더의 `stuck` 은 아직 true 인데 이미 붙어 있지 않다
  useEffect(() => {
    if (stuckRef.current && seenSeq !== lastSeq) setSeenSeq(lastSeq);
  }, [stuck, stuckRef, lastSeq, seenSeq]);
  const unseen =
    stuck || !timeline
      ? 0
      : timeline.items.filter(
          (m) => m.seq > seenSeq && !(m.authorType === "user" && m.authorId === me) && !bundled.has(m.id),
        ).length;
  return [unseen, setSeenSeq];
}
