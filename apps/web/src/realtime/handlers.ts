import {
  type AdapterStatus,
  type Agent,
  type Channel,
  type ChannelMember,
  type Message,
  type OpenClawGatewayStatus,
  type OpsStatus,
  type ServerToClientEvents,
  SessionLayout,
  SidebarLayout,
  UnreadSnapshot,
} from "@dodok/shared";
import { boardChanged } from "@/features/board/queries";
import type { QueryClient } from "@tanstack/react-query";
import { toast } from "@/ui/toast";
import { ApiRequestError, api, NetworkError } from "@/api/http";
import { type AdapterStatusResponse, type MeResponse, meQuery, qk, refetchLatest } from "@/api/queries";
import { useBackgroundTaskStore } from "@/features/activity/useBackgroundTasks";
import { useApprovalStore } from "@/features/approvals/approvalStore";
import { canDecideApproval } from "@/features/approvals/decider";
import { forgetApproval, notifyApproval } from "@/features/approvals/notify";
import { HOME, homeApprovalsChanged, recentConversationsChanged } from "@/features/home/queries";
import { applyChannel, isChannelArchived } from "@/features/channels/archived";
import { dropLostChannels, forgetChannels } from "@/features/channels/forget";
import { clearLost } from "@/features/channels/private";
import {
  agentSettingsKeys,
  applyAgentSettings,
  invalidateAgentSettings,
} from "@/features/conversations/agentSettings";
import { applyConversation, noteSubsessionRun } from "@/features/conversations/cache";
import { applyInvitedAgents } from "@/features/conversations/invitedAgents";
import { receiveSessionLayout } from "@/features/conversations/sessionLayoutQueries";
import {
  bumpDirect,
  cachedDirectChannel,
  invalidateDirects,
  isDirectChannel,
} from "@/features/directs/queries";
import {
  bumpDm,
  cachedDmChannel,
  invalidateDms,
  isDmChannel,
  isRegularChannel,
} from "@/features/dms/queries";
import { catchUpWatched } from "./runReplay";
import {
  hasChannelGap,
  isChannelVisible,
  noteSeq,
  type Timeline,
  upsert,
} from "@/features/messages/timeline";
import { dropDraftsOf } from "@/features/surfaces/drafts";
import { applyLinkedMessage } from "@/features/messages/useMessageMutations";
import { usePresenceStore } from "@/features/presence/store";
import { receiveSidebar, sidebarKey } from "@/features/sidebar/queries";
import { isViewingAtEnd, needsResync, useUnread } from "@/features/reads/useUnread";
import { TERMINAL, useRunStore } from "@/features/runs/runStore";
import { useWorkStore } from "@/features/work/store";
import type { Subscriptions } from "./subscriptions";
import {
  getChannelSeq,
  noteChannelSeq,
  patchTimeline,
  staleUnwatchedCaches,
  updateThread,
} from "./timelineCache";
import { useTypingStore } from "./typing";
import { useWireStatus, type WireSocket, type WireStatus } from "./wire";

/** system.notice 토스트 지속시간(스펙 8장) */
export const NOTICE_DURATION_MS = { info: 4_000, warn: 6_000, error: Infinity } as const;
/** socket.io 가 스스로 다시 붙지 않는 거절(미들웨어 connect_error)·서버 끊김 뒤, 직접 다시 붙기까지의 첫 간격 */
export const WIRE_RETRY_BASE_MS = 2_000;
/** 백오프 상한 — 서버가 오래 없어도 이보다 드물게 두드리지 않는다 */
export const WIRE_RETRY_MAX_MS = 30_000;

/**
 * 직접 재연결 간격 — 2초에서 시작해 30초까지 두 배씩, 지터 ±20%(같은 순간 끊긴 탭들이 한꺼번에 몰리지 않게).
 * `attempt` 는 0부터. 다시 붙으면(`connect`) 0 으로 돌아간다
 */
export function nextRetryDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(WIRE_RETRY_BASE_MS * 2 ** attempt, WIRE_RETRY_MAX_MS);
  return Math.round(base * (0.8 + 0.4 * random()));
}

/**
 * 읽지 않음 현황이 일시 실패(5xx·429·네트워크·시간 초과)로 끝났을 때 다시 받기까지의 간격 — 길이가 재시도 횟수다.
 * 배포 중 프록시 502 처럼 몇 초에서 십여 초 가는 실패를 넘기되(합 약 13초), 오래 가는 장애는 다음 연결에 맡긴다
 */
export const UNREAD_RETRY_DELAYS_MS = [1_000, 3_000, 9_000] as const;
/**
 * 현황 요청 한 번의 시간 제한 — 응답이 매달리면 `loading` 인 채 activity 가 버퍼에만 쌓인다. 본문이 작은 요청이라 정상이면 1초 안이다
 */
export const UNREAD_TIMEOUT_MS = 10_000;

/** 다시 받으면 나을 수 있는 실패인가 — 401·400 류·모양이 틀린 응답은 다시 받아도 같다 */
const transientUnreadFailure = (e: unknown) =>
  e instanceof NetworkError || (e instanceof ApiRequestError && (e.status >= 500 || e.status === 429));

/** 에이전트 줄이 보이는 Gateway 의 얼굴(id·이름) — 순서가 달라도 같은 집합이면 같다 */
const gatewayNames = (gateways: readonly OpenClawGatewayStatus[]) =>
  gateways
    .map((g) => `${g.id}:${g.name}`)
    .sort()
    .join("\n");

/** 캐시에 있는 채널(상세·사이드바 목록·보관 목록) — 승인 알림이 채널 종류를 아는지 본다. DM·direct 목록은 부르는 쪽이 따로 본다 */
function cachedChannel(qc: QueryClient, channelId: string): Channel | undefined {
  const find = (list: Channel[] | undefined) => list?.find((c) => c.id === channelId);
  return (
    qc.getQueryData<Channel>(qk.channel(channelId)) ??
    find(qc.getQueryData<Channel[]>(qk.channels)) ??
    find(qc.getQueryData<Channel[]>(qk.archivedChannels))
  );
}

/** 재연결을 멈춘 상태 — 끊김·전송 실패가 덮어쓰지 않는다 */
const STOPPED: ReadonlySet<WireStatus> = new Set(["protocol_mismatch", "rejected"]);

/**
 * 승인 알림이 쓰는 화면 사정(설계 5.4). 라우터를 realtime 안으로 들이지 않으려고 주입받는다 —
 * 앱 하나에 하나이고 정체성이 고정돼야 한다(`createApp()` 의 것)
 */
export type NotifyTarget = {
  /** 지금 보고 있는 채널 */
  currentChannelId(): string | undefined;
  /** 지금 보고 있는 세션 — 승인 카드는 그 세션에서만 보인다(채널 세션 계획 판정 PS7) */
  currentConversationId(): string | undefined;
  /** 알림을 눌렀을 때 — 그 승인의 세션 활동 탭 */
  openActivity(channelId: string, conversationId: string): void;
};

type Deps = {
  queryClient: QueryClient;
  subscriptions: Subscriptions;
  onUnauthorized: () => void;
  notify: NotifyTarget;
};
type MessageEvent = Parameters<ServerToClientEvents["message.created"]>[0];

/** 서버 이벤트를 Query 캐시·런 스토어·작성 중 저장소·연결 상태에 반영한다(스펙 4장). 해제 함수를 돌려준다 */
export function attachHandlers(socket: WireSocket, deps: Deps): () => void {
  const { queryClient: qc, subscriptions, onUnauthorized, notify } = deps;
  const setStatus = (s: WireStatus) => useWireStatus.getState().setStatus(s);
  let detached = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** 이어진 직접 재연결 횟수 — 백오프 간격을 정한다. 다시 붙으면 0 으로 */
  let retryAttempt = 0;
  /** 한 번이라도 붙었는가 — 두 번째 connect 부터가 다시 붙은 것이다 */
  let connectedOnce = false;
  /** 마지막으로 보낸 현황 요청 — 끊김·다시 요청 뒤에 늦게 온 응답을 버린다 */
  let unreadRequest = 0;

  /**
   * 새 메시지·수정(채널 세션 계획 판정 PS6). 구독한 적 없는 채널(커서 없음)은 무시, 커서 뒤로 빈틈이면 넣지 않고 커서로 이어 받는다
   * (스펙 4.3-3·4). 채널 룸 하나로 모든 세션의 루트와 스레드 답글이 온다 — 커서는 어느 세션의 글이든 올리고, 글은 **그 세션**의
   * 캐시에만 넣는다(받은 적 없는 세션은 버린다 — 열 때 REST 로 받는다). 세션 타임라인은 루트만, 답글은 seq 만 기록하고 연 스레드의
   * 캐시에 넣는다. 루트의 바뀐 요약(`threadSummary`)은 서버가 루트 `message.updated` 로 따로 보낸다
   */
  function applyMessage({ message: m }: MessageEvent, updated: boolean): void {
    const seen = getChannelSeq(qc, m.channelId);
    if (seen === undefined) return;
    const { channelId, conversationId } = m;
    const rootId = m.threadRootId;
    // 이미 지난 seq 의 수정 — 빈틈을 볼 일이 없다
    const stale = updated && m.seq <= seen;
    if (!stale && hasChannelGap(seen, m)) {
      void subscriptions.catchUp(channelId).catch(() => undefined);
      return;
    }
    if (!stale) noteChannelSeq(qc, channelId, m.seq);
    if (rootId !== undefined) {
      updateThread(qc, channelId, conversationId, rootId, (prev) =>
        keeps(prev, m, updated) ? upsert(prev, m) : prev,
      );
      // 채널에도 보낸 답글은 세션 타임라인에도 든다 — 그 수정(반응 등)도 두 캐시를 함께 바꾼다. 서버가 뒤늦게 채널에도 올린 답글(스레드
      // 안에서 둘 이상을 부른 글 — 부른 글 기준 설계 덧붙임)은 수정으로 와서 캐시에 없으므로 적재 범위 안이면 새로 넣는다
      if (isChannelVisible(m)) patchTimeline(qc, channelId, conversationId, inLoaded(m, stale));
      else if (!stale) patchTimeline(qc, channelId, conversationId, (prev) => noteSeq(prev, m.seq));
      return;
    }
    // 연 스레드의 루트는 적재 범위와 상관없이 늘 맞춘다(패널 맨 위에 늘 있다)
    updateThread(qc, channelId, conversationId, m.id, (prev) => upsert(prev, m));
    patchTimeline(qc, channelId, conversationId, inRange(m, stale));
  }

  /**
   * 세션 타임라인에 넣는 변경. 적재 범위 밖(더 옛것)의 수정은 넣지 않는다 — 과거 페이지(beforeSeq)가 가장 옛 seq 를 기준으로 삼는다.
   * 받는 중인 첫 페이지에 다시 적용될 때도 같은 규칙이다(`patchTimeline`)
   */
  function inRange(m: Message, stale: boolean): (prev: Timeline) => Timeline {
    return (prev) => (stale && !prev.items.some((x) => x.id === m.id) ? prev : upsert(prev, m));
  }

  /**
   * 채널에도 보낸 답글을 세션 타임라인에 넣는 변경 — 수정이어도 가진 것이거나 적재 범위(가장 옛 항목 뒤, 더 옛것이 없으면 어디든) 안이면
   * 넣는다. 떨어진 창의 끝보다 새것은 `upsert` 가 버린다
   */
  function inLoaded(m: Message, stale: boolean): (prev: Timeline) => Timeline {
    return (prev) => {
      const oldest = prev.items[0]?.seq;
      const loaded = !prev.hasOlder || (oldest !== undefined && m.seq > oldest);
      return !stale || loaded || prev.items.some((x) => x.id === m.id) ? upsert(prev, m) : prev;
    };
  }

  /** 스레드 캐시에 넣을 답글인가 — 수정이면 가진 것이거나 적재 범위(가장 옛 답글) 안일 때만 */
  function keeps(thread: Timeline, m: Message, updated: boolean): boolean {
    if (!updated || !thread.hasOlder || thread.items.some((x) => x.id === m.id)) return true;
    const oldestReply = thread.items.find((x) => x.threadRootId !== undefined);
    return oldestReply !== undefined && m.seq > oldestReply.seq;
  }

  /**
   * 읽지 않음 현황(`GET /me/unread`)을 받아 통째로 갈아 끼운다 — 붙을 때마다, 그리고 보관 상태가 현황과 어긋날 때.
   * 일시 실패면 `UNREAD_RETRY_DELAYS_MS` 간격으로 다시 받는다 — 그동안 `loading` 이라 activity 는 버퍼에 남아 받은 스냅숏 위에
   * 얹힌다. 끊김·다시 요청(세대가 바뀜)·해제면 그 재시도는 버린다. 끝내 실패하면 굵게·배지를 끈다(토스트 없음 — 틀린 배지보다 없는
   * 배지). 다음 연결이 다시 받는다
   */
  async function loadUnread(): Promise<void> {
    const request = ++unreadRequest;
    const current = () => request === unreadRequest && !detached;
    useUnread.getState().beginSnapshot();
    for (let attempt = 0; ; attempt += 1) {
      let snapshot: UnreadSnapshot;
      try {
        snapshot = UnreadSnapshot.parse(
          await api<unknown>("GET", "/me/unread", undefined, {
            signal: AbortSignal.timeout(UNREAD_TIMEOUT_MS),
          }),
        );
      } catch (e) {
        if (!current()) return;
        const delay = UNREAD_RETRY_DELAYS_MS[attempt];
        if (delay !== undefined && transientUnreadFailure(e)) {
          await new Promise((resolve) => setTimeout(resolve, delay));
          if (!current()) return;
          continue;
        }
        useUnread.getState().failSnapshot();
        if (e instanceof ApiRequestError && e.status === 401) onUnauthorized();
        return;
      }
      if (current()) useUnread.getState().applySnapshot(snapshot);
      return;
    }
  }

  /**
   * 사이드바 목록(보관하지 않은 채널·내 DM)에 있는가 — 읽지 않음 항목을 새로 만드는 것은 이 채널만. DM 은 채널 목록이 아니라 DM 목록에
   * 있다(에이전트 DM 계획 판정 PD3), 사람 DM·그룹 DM 은 direct 목록에(사람 간 DM 계획 판정 PH9) — 둘 다 보관이 없다
   */
  const listed = (channelId: string) =>
    (qc.getQueryData<Channel[]>(qk.channels)?.some((c) => c.id === channelId && !isChannelArchived(c)) ??
      false) ||
    cachedDmChannel(qc, channelId) !== undefined ||
    cachedDirectChannel(qc, channelId) !== undefined;

  /** 캐시가 아는 채널인가 — 채널 목록·보관 목록·DM 목록·direct 목록 가운데 하나에 있다 */
  const knownChannel = (channelId: string) =>
    [qk.channels, qk.archivedChannels].some((key) =>
      qc.getQueryData<Channel[]>(key)?.some((c) => c.id === channelId),
    ) ||
    cachedDmChannel(qc, channelId) !== undefined ||
    cachedDirectChannel(qc, channelId) !== undefined;

  function retryLater(): void {
    clearTimeout(retryTimer);
    const delay = nextRetryDelay(retryAttempt);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!detached) socket.connect();
    }, delay);
  }

  /**
   * wire `UNAUTHORIZED` 는 먼저 REST 세션을 확인한다(web-t4 리뷰 Ruling). 핸드셰이크 Origin 이 PUBLIC_URL 과 다르면
   * 세션이 살아 있어도 wire 만 거부되는데, 그때 로그인으로 보내면 로그인 ↔ 앱을 끝없이 오간다.
   * me 401 → onUnauthorized, me 200 → `rejected`(다시 붙어도 같다), 그 밖(네트워크 등) → 끊김처럼 다시 붙는다.
   */
  async function verifySession(): Promise<void> {
    try {
      await qc.fetchQuery({ ...meQuery, staleTime: 0 });
    } catch (e) {
      if (detached) return;
      if (e instanceof ApiRequestError && e.status === 401) {
        onUnauthorized();
        return;
      }
      setStatus("reconnecting");
      retryLater();
      return;
    }
    if (detached) return;
    setStatus("rejected");
    socket.disconnect();
  }

  const on: Partial<ServerToClientEvents> = {
    "message.created": (p) => applyMessage(p, false),
    "message.updated": (p) => {
      // 캐시에 넣기 전에 걷는다 — 넣은 뒤면 아래 캐시 구독이 같은 지움을 한 번 더 처리한다
      subscriptions.forgetAnswer(p.message);
      applyMessage(p, true);
      if (!p.message.surface) dropDraftsOf(p.message.id);
      // 링크 카드가 받아 둔 글도 갈아 끼운다 — 고친 글·지운 글이 인용 카드에 옛 본문으로 남지 않게(메시지 수정·삭제 스펙 2장)
      applyLinkedMessage(qc, p.message);
      // 지운 글(메시지 수정·삭제 스펙 5.1) — 첨부 행이 사라졌으니 그 채널의 파일 탭과 파일함 전체 화면을 낡게 두고(파일함 스펙 9장 「A 가
      // 들어왔다」 — 전체 화면은 열려 있을 때만 다시 받는다), 에이전트 답이면 그 런의 스트리밍 본문을 이 탭에서도 걷는다(서버 재생은 이미
      // 본문 없이 온다 — 지우기 전에 읽은 재생·이어 받기는 버리고 다시 받는다)
      const { deletedAt, channelId } = p.message;
      if (deletedAt === undefined) return;
      void qc.invalidateQueries({ queryKey: qk.files(channelId) });
      void qc.invalidateQueries({ queryKey: qk.filesAll });
    },
    "run.state": ({ run, resync }) => {
      if (resync) void catchUpWatched(qc, run.id);
      // 끝난 런의 resync 는 답 뒤에 이어진 서브에이전트 활동을 놓쳤다는 것이다 — 이미 내린 버블을 되살리지 않는다
      if (resync && TERMINAL.has(run.status) && !useRunStore.getState().runs[run.id]) return;
      useRunStore.getState().applyState(run);
      // 끝난 실행은 상태 줄의 컨텍스트 % 를 바꾼다(세션 설정 스펙 S7) — 그 대화의 줄을 다시 받는다
      if (TERMINAL.has(run.status)) invalidateAgentSettings(qc, run.conversationId);
      else noteSubsessionRun(qc, run);
      if (resync) void subscriptions.runReplay.resync(run);
    },
    "run.event": ({ event }) => subscriptions.runReplay.live(event),
    // 백그라운드 작업 — 그 대화의 전체 값이라 바꿔 끼운다(백그라운드 작업 스펙 5.7)
    "tasks.updated": ({ channelId, ...value }) => useBackgroundTaskStore.getState().apply(channelId, value),
    /**
     * 승인 요구·확정. 같은 승인이 프레임 둘로 와 두 번 발행될 수 있어(p2-t6 Ruling C) 스토어가 id 로 병합한다 —
     * 카드는 하나다. 확정 사실은 클라이언트 시계로 그린 「만료됨」을 덮는다
     */
    "approval.requested": ({ approval }) => {
      useApprovalStore.getState().apply(approval);
      homeApprovalsChanged(qc);
      // 이미 답한 승인은 알리지 않는다 — 재접속 되감기·늦게 온 프레임이 확정 뒤에 올 수 있다
      if (approval.status !== "pending") return;
      // 결정할 수 있는 사람에게만 — 카드 버튼과 같은 규칙(`canDecideApproval`). 다른 사람은 카드만 본다
      // 에이전트 DM 은 주인, 사람 DM·그룹 DM 은 시킨 사람만(계획 판정 PH7)
      const dm = cachedDmChannel(qc, approval.channelId) ?? cachedDirectChannel(qc, approval.channelId);
      // 어느 캐시에도 없는 채널은 종류를 모른다 — 일반 채널 규칙(admin 이상)으로 알리면 부팅 직후 `GET /directs` 보다 먼저 온 그룹 DM
      // 승인이 시킨 사람이 아닌 admin 에게 뜬다. 모르면 알리지 않는다(기본이 닫힘). 카드(스토어)에는 위에서 이미 들어갔다.
      // 셸(`AppShell`)이 채널·DM 목록을 늘 들어 두므로 모르는 창은 부팅 직후 목록 응답 전뿐이다
      const known = dm ?? cachedChannel(qc, approval.channelId);
      if (known === undefined) return;
      const agent = qc.getQueryData<Agent[]>(qk.agents)?.find((a) => a.id === approval.agentId);
      const members = qc.getQueryData<ChannelMember[]>(qk.members(approval.channelId));
      if (!canDecideApproval(approval, qc.getQueryData<MeResponse>(qk.me), known, { agent, members })) return;
      notifyApproval(approval, {
        visible: document.visibilityState === "visible",
        currentConversationId: notify.currentConversationId(),
        onClick: () => notify.openActivity(approval.channelId, approval.conversationId),
        // 캐시에 없으면(아직 못 받았다) 일반 문구로 — 알림 때문에 REST 를 부르지 않는다
        handle: agent?.handle,
        // DM 은 채널 이름 대신 「DM」(내부 이름 `dm` 을 드러내지 않는다)
        channelName: dm
          ? undefined
          : qc.getQueryData<Channel[]>(qk.channels)?.find((c) => c.id === approval.channelId)?.name,
        dm: dm !== undefined,
      });
    },
    "approval.resolved": ({ approval }) => {
      useApprovalStore.getState().apply(approval);
      homeApprovalsChanged(qc);
      forgetApproval(approval.id);
    },
    /**
     * 새 채널 — 사이드바가 보는 목록 캐시에 덧붙인다(만든 사람은 useCreateChannel 이 먼저 넣는다).
     * 같은 id 가 이미 있으면 그대로 둔다 — 늦게 온 created 가 그새 바뀐 값(channel.updated)을 되돌리지 않게.
     * 목록을 아직 안 받았으면 만들지 않는다 — 한 채널짜리 목록을 완전한 것처럼 두지 않는다(useCreateChannel 과 같은 규칙).
     * DM 은 채널 목록에 넣지 않고 DM 목록을 다시 받는다(에이전트 DM 계획 판정 PD3 — 서버는 DM 의 것을 주인에게만 보낸다). 사람 DM·그룹
     * DM 은 direct 목록을(사람 간 DM 계획 판정 PH11 — 참여자에게만 온다). 모르는 종류는 어느 목록에도 넣지 않는다(기본이 닫힘)
     */
    "channel.created": ({ channel }) => {
      if (isDmChannel(channel)) {
        void invalidateDms(qc);
        return;
      }
      if (isDirectChannel(channel)) {
        void invalidateDirects(qc);
        return;
      }
      if (!isRegularChannel(channel)) return;
      clearLost(channel.id);
      // 못 보던 사이에 연 화면이 「찾을 수 없음」 에 머물지 않게
      void qc.invalidateQueries({ queryKey: qk.channel(channel.id), exact: true });
      // 그 화면의 구독은 거절된 채다 — 커서가 서지 않으면 글을 부르지 않는다
      if (subscriptions.active() === channel.id)
        void subscriptions.catchUp(channel.id).catch(() => undefined);
      qc.setQueryData<Channel[]>(qk.channels, (list) =>
        list && !list.some((c) => c.id === channel.id) ? [...list, channel] : list,
      );
      // 읽지 않음 현황도 이 채널을 안다 — 모르면 첫 channel.updated(이름 바꾸기 등)가 보관 해제로 읽혀 현황을 다시 받는다
      if (!isChannelArchived(channel)) useUnread.getState().addChannel(channel.id);
    },
    /**
     * 워크스페이스 방으로 온다 — 구독하지 않은 채널도. 보관하면 사이드바에서 빠지고 열린 화면은 상세 캐시로 읽기 전용이 된다(`applyChannel`)
     */
    "channel.updated": ({ channel }) => {
      // 보관하면 홈에서 빠지고 보관 해제하면 돌아온다
      homeApprovalsChanged(qc);
      recentConversationsChanged(qc);
      // DM(「이 DM의 지시」)은 상세만 바꾸고 DM 목록을 다시 받는다 — 채널 목록·보관 목록에 넣지 않는다. DM 에는 보관이 없다
      if (isDmChannel(channel)) {
        qc.setQueryData<Channel>(qk.channel(channel.id), channel);
        void invalidateDms(qc);
        return;
      }
      // 사람 DM·그룹 DM 도 상세만 바꾸고 direct 목록을 다시 받는다 — 채널 관리가 없어 보관도 없다
      if (isDirectChannel(channel)) {
        qc.setQueryData<Channel>(qk.channel(channel.id), channel);
        void invalidateDirects(qc);
        return;
      }
      if (!isRegularChannel(channel)) return;
      applyChannel(qc, channel);
      // 보관하면 현황에서 빠지고, 보관 해제하면 그동안의 읽음 위치 그대로 돌아와야 한다 — 스냅숏이 그렇게 싣는다
      if (needsResync(channel)) void loadUnread();
    },
    /**
     * 더는 볼 수 없는 채널 — 누가 보관한 채널을 지웠거나, 비공개 채널에서 빠졌거나, 비공개로 바뀌었다. 이 탭에 남은 것을 모두 지운다. 서버가
     * 그 채널 룸에서 이미 내보냈으니 구독은 화면이 닫힐 때 정리된다
     */
    "channel.hidden": ({ channelIds }) => forgetChannels(qc, channelIds),
    "channel.member.changed": ({ channelId, members }) => {
      qc.setQueryData(qk.members(channelId), members);
      homeApprovalsChanged(qc);
      recentConversationsChanged(qc);
    },
    /**
     * 세션이 생겼다·바뀌었다(제목·닫기·다시 열기 — 채널 룸, 계획 판정 PS12). 세션 캐시와 그 채널의 목록 칸에 반영한다 — 다른 탭·다른
     * 사람이 만든 세션이 목록 맨 위에 들고, 보던 세션이 닫히면 작성기 자리가 안내로 바뀐다(Review Focus 2)
     */
    "conversation.created": ({ conversation }) => applyConversation(qc, conversation),
    "conversation.updated": ({ conversation }) => {
      applyConversation(qc, conversation);
      recentConversationsChanged(qc);
      // 항목 상세의 연결 줄이 서브세션의 상태를 보인다
      const item = conversation.subsession?.boardItem;
      if (item) boardChanged(qc, { channelId: conversation.channelId, itemId: item.id });
    },
    /** 보고 있는 것만 다시 받는다 — 읽던 글을 바꾸지 않는 것은 화면이 한다(DocumentView) */
    "document.changed": ({ documentId }) => {
      void qc.invalidateQueries({ queryKey: ["documents", "one", documentId] });
      void qc.invalidateQueries({ queryKey: ["documents", "list"] });
    },
    "board.changed": (p) => boardChanged(qc, p),
    /** 누가 러너 에이전트의 세션 설정을 바꿨다 — 그 대화의 상태 줄을 갈아 끼운다(세션 설정 스펙 5.2) */
    "conversation.agent_settings": ({ conversationId, settings }) =>
      applyAgentSettings(qc, conversationId, settings),
    /** 누가 그 세션에 에이전트를 초대했거나 내보냈다 — 머리·작성기 후보·상태 줄이 그 목록을 따른다(세션 에이전트 초대 스펙 5.3) */
    "conversation.agents": ({ conversationId, invited }) => applyInvitedAgents(qc, conversationId, invited),
    /**
     * 에이전트가 바뀌었다(등록·수정·옮기기·보관·되살리기 — 본문 없음, 계획 판정 PS4). 목록과 채널 멤버를 다시 받게 낡은 것으로 둔다 —
     * 보관·되살리기는 서버가 channel.member.changed 를 내지 않는다(멤버 응답이 읽을 때 거른다). exact: 찾기 목록도 [agents] 아래라
     * 고르는 중인 등록 대화상자를 다시 부르지 않게(adapter.status 와 같은 까닭)
     */
    "agents.changed": () => {
      homeApprovalsChanged(qc);
      void qc.invalidateQueries({ queryKey: qk.agents, exact: true });
      void qc.invalidateQueries({ queryKey: qk.membersAll });
      // DM 의 읽기 전용 사유(보관·꺼짐·허용 범위)는 에이전트를 따른다 — 작성기 자리가 사유 줄로 바뀌게(계획 Review Focus 4)
      void invalidateDms(qc);
      // 「러너」 탭 프로젝트 줄의 에이전트 수(보관·되살리기·다른 탭에서 만들기)
      void qc.invalidateQueries({ queryKey: qk.runnerProjectsAll });
    },
    // 접속 점(프로필 스펙 3.3) — 스냅숏은 연결마다(재접속 포함) 통째로, 변화는 바뀐 줄만
    "presence.snapshot": ({ entries }) => usePresenceStore.getState().applySnapshot(entries),
    "presence.changed": ({ entries }) => usePresenceStore.getState().applyChanged(entries),
    // 채널마다 도는 일 — 스냅숏은 연결마다 통째로, 변화는 그 채널의 지금 값
    "channel.work.snapshot": ({ channels }) => useWorkStore.getState().applySnapshot(channels),
    "channel.work": (work) => {
      // 내가 답할 차례가 생겼거나 없어졌다 — 시간이 지난 승인은 이것으로만 온다
      if ((useWorkStore.getState().byChannel[work.channelId]?.needsReply ?? false) !== work.needsReply)
        homeApprovalsChanged(qc);
      useWorkStore.getState().apply(work);
    },
    // 본인 상태 — 다른 탭·기기에서 바꾼 것을 「내 계정」·내 패널이 맞춘다
    "me.status": ({ status }) => {
      qc.setQueryData<MeResponse>(qk.me, (prev) => prev && { ...prev, status });
    },
    // 개인 섹션(사이드바 섹션 스펙 B4) — 본인의 다른 탭·기기의 저장. 저장·끌기 중이면 끝난 뒤 그린다(`receiveSidebar`)
    "me.sidebar": ({ layout }) => {
      const parsed = SidebarLayout.safeParse(layout);
      if (parsed.success) receiveSidebar(qc, parsed.data);
    },
    // 세션 고정과 그룹(세션 그룹 스펙 G2) — 본인의 다른 탭·기기의 저장. 저장·끌기 중이면 끝난 뒤 그린다(`receiveSessionLayout`)
    "me.sessionLayout": ({ channelId, layout }) => {
      const parsed = SessionLayout.safeParse(layout);
      if (parsed.success) receiveSessionLayout(qc, channelId, parsed.data);
    },
    /**
     * 사람 목록(가입·역할·표시 이름·비활성화·다시 활성화 뒤 전체) — 통째로 바꾼다. 내 역할이 바뀌었으면 me 를 다시 받는다: 역할의
     * 정본은 `/auth/me` 이고(팀 스펙 6장) 관리 화면은 그것을 본다. 비활성화됐으면(role 은 남는다) 서버가 소켓을 끊고 다음 REST 가 401 이다.
     * 멤버 표·대기 초대(가입은 초대를 쓰고, 강등·비활성화는 링크를 폐기한다)는 낡은 것으로 둔다 — 보고 있는 화면만 다시 부른다
     */
    "people.changed": ({ people }) => {
      homeApprovalsChanged(qc);
      qc.setQueryData(qk.people, people);
      // 마침 받는 중이던 목록은 이 변화 전의 응답일 수 있다 — 늦게 와 위 값을 덮지 않게 새로 받는다
      void qc.invalidateQueries({
        queryKey: qk.people,
        exact: true,
        predicate: (q) => q.state.fetchStatus === "fetching",
      });
      void qc.invalidateQueries({ queryKey: qk.team });
      const me = qc.getQueryData<MeResponse>(qk.me);
      const mine = me && people.find((p) => p.id === me.user.id);
      // 사람 DM·그룹 DM 의 참여자 이름·아바타·비활성(1:1 상대면 `peer_deactivated`)은 사람을 따른다 — 역할과 상관없이 다시 받는다
      // (계획 Review Focus 4)
      void invalidateDirects(qc);
      if (mine?.role !== undefined && mine.role !== me?.role) {
        void qc.fetchQuery({ ...meQuery, staleTime: 0 }).catch(() => undefined);
        // DM 허용은 역할을 본다 — 강등되면 `admins` 에이전트와의 DM 이 읽기 전용이 된다(에이전트 DM 계획 Review Focus 3)
        void invalidateDms(qc);
        // 서버는 지시·러너 시작값을 admin 이상에게만 싣는다 — 옛 역할로 받은 목록이면 있는 지시가 빈칸으로 보인다. exact: 찾기 목록은
        // 빼고(adapter.status 와 같은 까닭)
        refetchLatest(qc, { queryKey: qk.agents, exact: true });
      }
    },
    // 어댑터마다 따로 온다(러너 계획 판정 P7) — 연결 점·배너가 보는 캐시는 OpenClaw 의 것만, 러너 줄은 운영 화면 캐시에.
    // 모르는 제공자는 무시한다
    "adapter.status": (status: AdapterStatus) => {
      if (status.provider === "openclaw") {
        const prev = qc.getQueryData<AdapterStatusResponse>(qk.adapter);
        qc.setQueryData<AdapterStatusResponse>(qk.adapter, (prev) => prev && { ...prev, ...status });
        // 에이전트 줄·멘션 후보는 Gateway 이름을 에이전트 목록(`Agent.gateway`)에서 읽는다 — 다른 탭에서 Gateway 를 지우거나
        // 이름을 바꾸면 그 목록을 다시 받아야 「Gateway가 삭제됨」·새 이름이 보인다. exact: 찾기 목록도 [agents] 아래라,
        // 지운 Gateway 의 찾기를 다시 부르면 404 가 난다
        if (prev && gatewayNames(prev.gateways) !== gatewayNames(status.gateways))
          void qc.invalidateQueries({ queryKey: qk.agents, exact: true });
      } else if (status.provider === "runner") {
        qc.setQueryData(qk.runnerAdapter, status.runners);
        // 러너가 붙거나 떨어질 때마다 온다(어댑터의 announce) — 「러너」 탭·러너 에이전트 만들기가 보는 연결·루트·프로그램이 그때
        // 바뀐다. 그 화면이 admin 이상 몫이라도 이 이벤트는 모두에게 온다(setup.status 는 owner 에게만) — 붙은 수만 싣고 내용은 없다.
        // 둘러보기는 낡게 하지 않는다 — 열린 목록을 다시 받으면 분당 60번 상한을 쓴다(「프로젝트 추가」를 열 때 버리고 새로 받는다)
        void qc.invalidateQueries({ queryKey: qk.runners() });
        void qc.invalidateQueries({ queryKey: qk.runnerProjectsAll });
        // 작성기 위 상태 줄의 권한 상한(`ceiling`)도 그 러너의 hello 를 따른다
        void qc.invalidateQueries({ queryKey: agentSettingsKeys.all });
        void qc.invalidateQueries({ queryKey: agentSettingsKeys.ceilingsAll });
      }
    },
    /**
     * 연결 목록이 바뀌었다(연결 추가·승인·삭제·러너 붙음·프로젝트 — 본문 없음, 연결 탭 통합 스펙 5.3). 트리가 다시 받는다 — 러너 목록·
     * 프로젝트도(주인 member 의 러너 상세)
     */
    "connections.changed": () => {
      void qc.invalidateQueries({ queryKey: qk.connections });
      void qc.invalidateQueries({ queryKey: qk.updates });
      void qc.invalidateQueries({ queryKey: qk.runners() });
      void qc.invalidateQueries({ queryKey: qk.runnerProjectsAll });
    },
    /**
     * 연결 설정 상태(admin 이상에게는 전체, member 에게는 그 사람의 연결만 온다) — 통째로 바꾼다. 토큰 목록의 「사용 중」·마지막 사용은 목록 응답에 있어
     * 다시 받게 낡은 것으로 둔다(보고 있는 화면만 곧바로 다시 부른다)
     */
    "setup.status": ({ status }) => {
      qc.setQueryData(qk.setupStatus, status);
      // 상태에 남은 Gateway 의 토큰 목록만 — 지워진 Gateway 의 카드가 아직 붙어 있는 틈에 다시 부르면 404 가 전역 토스트로 뜬다
      const live = new Set(status.gateways.map((g) => g.id));
      void qc.invalidateQueries({
        queryKey: qk.bridgeTokens,
        predicate: (q) => live.has(String(q.queryKey[qk.bridgeTokens.length])),
      });
      void qc.invalidateQueries({ queryKey: qk.runnerTokens });
      // 러너 토큰 수는 발급·폐기 때 wire adapter.status 로 바로 안 나갈 수 있다 — 상태가 바뀌면 러너 줄도 다시 받는다
      void qc.invalidateQueries({ queryKey: qk.runnerAdapter });
    },
    /**
     * 운영 사건(owner·admin 에게만 온다) — 배지가 읽는 상태의 `unacked` 는 곧바로 덮는다(상태를 아직 안 받았으면 만들지 않는다).
     * 상태의 나머지 칸(디스크·버전·런 수)도 사건과 함께 바뀌었을 수 있어 상태와 사건 목록은 낡은 것으로 둔다 —
     * 보고 있는 화면만 곧바로 다시 부른다(브라우저 검증 D1)
     */
    "ops.event": ({ unacked }) => {
      qc.setQueryData<OpsStatus>(qk.opsStatus, (prev) => prev && { ...prev, unacked });
      void qc.invalidateQueries({ queryKey: qk.opsStatus });
      void qc.invalidateQueries({ queryKey: qk.opsEventsAll });
    },
    /**
     * 새 글(본문 없음, 워크스페이스 방) — 보는 채널만 구독하므로 사이드바·세션 목록은 이것으로 안다. 보고 있는 세션의 끝이
     * 보이면 더하지 않는다(읽음 전송이 맡는다) — 같은 채널의 다른 세션 글은 더한다
     */
    "channel.activity": (activity) => {
      recentConversationsChanged(qc);
      // DM 이면 사이드바 DM 줄을 최근 활동순 맨 위로(모르는 채널이면 DM 목록을 다시 받는다 — 다른 기기에서 처음 쓴 DM)
      if (!knownChannel(activity.channelId)) void invalidateDms(qc);
      else {
        bumpDm(qc, activity.channelId);
        bumpDirect(qc, activity.channelId);
      }
      // 그 채널의 파일 탭 — 열려 있을 때만 다시 받는다(활성 쿼리). 전체 화면 키는 건드리지 않는다(파일함 계획 판정 PF5).
      // 지운 글은 `message.updated`(deletedAt)에서 파일 탭·전체 화면을 낡게 한다(파일함 스펙 「A 가 들어왔다」)
      void qc.invalidateQueries({ queryKey: qk.files(activity.channelId) });
      useUnread.getState().applyActivity(activity, {
        me: qc.getQueryData<MeResponse>(qk.me)?.user.id,
        viewing: subscriptions.active(),
        atEnd: isViewingAtEnd(activity.conversationId),
        listed: listed(activity.channelId),
      });
    },
    /** 이 사람의 세션 읽음 위치가 올랐다(user 방) — 이 탭이 보낸 것도, 다른 기기·가려진 탭이 보낸 것도 여기로 온다 */
    "conversation.read": (update) =>
      useUnread.getState().applyRead(update, { listed: listed(update.channelId) }),
    typing: (p) => useTypingStore.getState().note(p),
    "system.notice": ({ level, message }) => {
      const opts = { duration: NOTICE_DURATION_MS[level] };
      if (level === "info") toast.info(message, opts);
      else if (level === "warn") toast.warning(message, opts);
      else toast.error(message, opts);
    },
  };

  const onConnect = () => {
    clearTimeout(retryTimer);
    retryAttempt = 0;
    setStatus("connected");
    // 처음 붙을 때도 — 연결 전에 들어간 채널은 enter 가 보내지 않고 기억만 한다
    void subscriptions.resubscribeAll().catch(() => undefined);
    // 끊긴 사이 놓친 activity 는 더해 갈 수 없다 — 통째로 다시 받는다
    void loadUnread();

    // 다시 붙으면 끊긴 사이 놓친 adapter.status·ops.event 를 메운다 — 서버는 접속 때 상태를 보내지 않는다(재검증 N1).
    // 떠 있는 쿼리만 다시 부른다: member 의 ops 쿼리는 관찰자가 없거나 꺼져 있어(owner 만 켠다) 요청이 나가지 않는다
    // 연결이 없던 사이 볼 수 없게 된 채널을 지운다. 처음 붙을 때도 — 앱을 닫은 사이 빠졌으면 저장한 사본에 글이 남아 있다
    const dropped = dropLostChannels(qc).catch(() => undefined);
    if (connectedOnce) {
      void qc.invalidateQueries({ queryKey: qk.adapter });
      // 끊긴 사이 생긴 채널을 메운다 — 빠진 채널의 이름을 목록에서 읽은 뒤에
      void dropped.then(() => refetchLatest(qc, { queryKey: qk.channels, exact: true }));
      // 에이전트 줄·멘션 후보의 Gateway 이름은 adapter.status 처리기만 고친다 — 재연결은 그 처리를 거치지 않아 끊긴 사이
      // 이름 바꾸기·지우기를 놓친다(재리뷰 N2). exact: [agents] 아래 찾기 목록까지 다시 부르면 지운 Gateway 가 404 다
      void qc.invalidateQueries({ queryKey: qk.agents, exact: true });
      // 사람 목록은 people.changed 로만 고친다 — 끊긴 사이의 이름·아바타·역할·비활성화를 메운다
      void qc.invalidateQueries({ queryKey: qk.people, exact: true });
      void qc.invalidateQueries({ queryKey: qk.opsStatus });
      void qc.invalidateQueries({ queryKey: qk.opsEventsAll });
      // 연결 페이지의 설정 상태(Gateway·러너가 붙었는가)도 끊긴 사이 바뀌었을 수 있다 — 떠 있을 때만 다시 받는다
      void qc.invalidateQueries({ queryKey: qk.setupStatus });
      // 세션의 제목·닫기·다시 열기는 conversation.updated 로만 온다 — lastSeq 이어 받기는 그 시스템 메시지만 메우고 세션 캐시는
      // 낡은 채 남는다(태스크 6 리뷰 M1). 머리·작성기 자리의 세션 하나와 목록 칸
      void qc.invalidateQueries({ queryKey: qk.conversationAll });
      void qc.invalidateQueries({ queryKey: qk.conversationListAll });
      // 서브세션 목록은 구독 응답 뒤에 다시 받는다(`subscriptions` 의 applySubscribed) — 여기서도 부르면 두 번 나간다
      // DM 목록은 이벤트로만 고친다(`dmsQuery` 는 저절로 낡지 않는다) — 끊긴 사이의 새 DM·읽기 전용 사유를 메운다(direct 목록도 함께)
      void invalidateDms(qc);
      // 파일함은 channel.activity 로만 낡는다 — 끊긴 사이 올라온 첨부를 메운다(채널 탭 키·전체 화면 키 모두)
      void qc.invalidateQueries({ queryKey: ["files"] });
      // 문서도 document.changed 로만 온다
      void qc.invalidateQueries({ queryKey: ["documents"] });
      void qc.invalidateQueries({ queryKey: HOME });
      // 현황도 board.changed 로만 온다
      void qc.invalidateQueries({ queryKey: ["board"] });
      // 개인 섹션은 me.sidebar 로만 고친다 — 끊긴 사이 다른 탭의 저장을 메운다
      void qc.invalidateQueries({ queryKey: sidebarKey });
      // 세션 고정·그룹도 같다 — 배치와 함께 받은 세션의 제목·닫힘까지 메운다
      void qc.invalidateQueries({ queryKey: qk.sessionLayoutAll });
      // 끊긴 사이 고치거나 지운 글은 이어 받기에 실리지 않는다 — 보고 있지 않은 세션·스레드를 낡게 둔다(보는 세션은 refreshWatched)
      staleUnwatchedCaches(qc);
    }
    connectedOnce = true;
  };
  const onDisconnect = (reason: string) => {
    // 끊긴 동안 오는 activity 가 없다 — 낡아 갈 숫자를 그리지 않는다. 나가 있던 현황 요청의 응답도 버린다
    unreadRequest += 1;
    useUnread.getState().failSnapshot();
    useWorkStore.getState().reset();
    subscriptions.runReplay.disconnected();
    if (STOPPED.has(useWireStatus.getState().status)) return;
    setStatus(reason === "io client disconnect" ? "offline" : "reconnecting");
    // 서버가 끊은 소켓은 socket.io 가 다시 붙지 않는다. 세션이 폐기됐으면 다시 붙을 때 UNAUTHORIZED → verifySession
    if (reason === "io server disconnect") retryLater();
  };
  const onConnectError = (err: Error) => {
    const code = (err as Error & { data?: { code?: unknown } }).data?.code;
    if (code === "PROTOCOL_MISMATCH") {
      setStatus("protocol_mismatch");
      socket.disconnect();
      return;
    }
    if (code === "UNAUTHORIZED") {
      void verifySession();
      return;
    }
    setStatus("reconnecting");
    // 전송 실패는 socket.io 가 다시 붙는다(active). 미들웨어 거절은 소켓을 닫으므로 직접 다시 붙는다
    if (!socket.active) retryLater();
  };

  // 끊긴 사이의 지움은 REST 로 다시 받은 타임라인·스레드에서 드러난다(`refreshWatched`, 넘친 재동기화·열린 스레드의 다시 받기)
  const offCache = qc.getQueryCache().subscribe((e) => {
    if (e.type !== "updated" || e.action.type !== "success") return;
    const kind = e.query.queryKey[0];
    if (kind !== "timeline" && kind !== "thread") return;
    subscriptions.forgetDeleted((e.query.state.data as Timeline | undefined)?.items ?? []);
  });

  const entries = Object.entries(on) as Array<[keyof ServerToClientEvents, (...args: never[]) => void]>;
  // socket.io 의 이벤트 이름·리스너 제네릭은 표에서 좁혀지지 않는다 — 위 표가 ServerToClientEvents 로 타입을 맞춘다
  const untyped = socket as unknown as {
    on(e: string, fn: (...args: never[]) => void): void;
    off(e: string, fn: (...args: never[]) => void): void;
  };
  for (const [event, fn] of entries) untyped.on(event, fn);
  socket.on("connect", onConnect);
  socket.on("disconnect", onDisconnect);
  socket.on("connect_error", onConnectError);

  return () => {
    detached = true;
    clearTimeout(retryTimer);
    offCache();
    for (const [event, fn] of entries) untyped.off(event, fn);
    socket.off("connect", onConnect);
    socket.off("disconnect", onDisconnect);
    socket.off("connect_error", onConnectError);
  };
}
