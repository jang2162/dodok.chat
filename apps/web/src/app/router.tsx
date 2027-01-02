import { onlineManager, type QueryClient } from "@tanstack/react-query";
import {
  type RouterHistory,
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  redirect,
} from "@tanstack/react-router";
import { ApiRequestError } from "@/api/http";
import { isDesktop } from "@/desktop/bridge";
import { conversationsQuery, meQuery, qk } from "@/api/queries";
import { landingConversation } from "@/features/conversations/landing";
import type { RecentConversations } from "@/pwa/persist";
import { SETTINGS_SCROLL_ID, SettingsIndex, SettingsLayout } from "@/features/settings-shell/SettingsLayout";
import { CONNECTION_DETAIL_SCROLL_ID } from "@/features/connections/context";
import { NotFound } from "./NotFound";
import { RouteError } from "./RouteError";
import { AppShell, PAGE_SCROLL_ID } from "./layout/AppShell";

type Ctx = { queryClient: QueryClient };

/**
 * `next` 는 앱 안 경로만 받는다 — `//x`·`/\x`·`https:` 같은 다른 출처와 로그인 화면 자신은 버린다.
 * 제어문자가 섞인 값도 버린다: 브라우저·라우터가 탭·개행을 지우면 `/\t/x` 가 `//x` 로 읽힌다
 */
export function safeNext(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^\/(?![/\\])/.test(value) &&
    // oxlint-disable-next-line no-control-regex -- 제어문자를 찾는 것이 목적이다
    !/[\x00-\x1f\x7f]/.test(value) &&
    !/^\/login(?:[/?#]|$)/.test(value)
    ? value
    : undefined;
}

/**
 * 지금 보고 있는 채널 — `/c/<id>` 와 그 아래(세션·설정·활동·스레드 탭). presence 가 「어느 채널을 보고 있는가」를
 * 알릴 때 쓴다(스펙 5.3). 라우터 바깥(realtime)에서 부르므로 경로 모양만 본다
 */
export const channelIdOf = (pathname: string): string | undefined => /^\/c\/([^/]+)/.exec(pathname)?.[1];

/**
 * 지금 보고 있는 세션 — `/c/<채널>/s/<대화>` 와 그 아래. 새 세션 창이면 `NEW_CONVERSATION`("new"). 승인 알림이 「같은 세션을 보고
 * 있는가」를 가릴 때 쓴다(채널 세션 계획 판정 PS7)
 */
export const conversationIdOf = (pathname: string): string | undefined =>
  /^\/c\/[^/]+\/s\/([^/]+)/.exec(pathname)?.[1];

/**
 * 화면은 라우트 단위로 나눠 받는다 — 첫 화면(로그인)이 작성기(Tiptap)·마크다운 렌더러(Streamdown)까지 내려받지 않게.
 * 라우터가 화면을 그리기 전에 조각을 기다리므로(`preload`) 동작·순서는 같다
 */
const lazyPage = <M extends Record<string, unknown>, K extends keyof M & string>(
  load: () => Promise<M>,
  name: K,
) => lazyRouteComponent(load, name);

const rootRoute = createRootRouteWithContext<Ctx>()({ component: Outlet });

export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  // 키를 빼면 라우터가 원래 검색값을 합쳐 버린 next 가 되살아난다 — undefined 로 덮는다
  validateSearch: (s: Record<string, unknown>): { next?: string } => ({ next: safeNext(s.next) }),
  component: lazyPage(() => import("@/features/auth/LoginPage"), "LoginPage"),
});

/**
 * 초대 가입·비밀번호 재설정·첫 설정(팀 스펙 6장) — 로그인 없이 여는 링크라 가드 밖. 초대의 토큰은 경로에 있지만 API 에는 본문으로
 * 보내고, 끝나면 주소를 바꿔 걷는다(features/auth `useEnterAsNew`). 재설정과 첫 설정의 키는 `#` 뒤에 있어 서버에 가지 않는다
 */
export const joinRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/join/$token",
  component: lazyPage(() => import("@/features/auth/JoinPage"), "JoinPage"),
});
export const resetRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reset/$token",
  component: lazyPage(() => import("@/features/auth/ResetPage"), "ResetPage"),
});
export const recoverRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/recover",
  component: lazyPage(() => import("@/features/auth/RecoverPage"), "RecoverPage"),
});
export const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  component: lazyPage(() => import("@/features/auth/SetupPage"), "SetupPage"),
});

/** 데스크톱 앱이 연 브라우저의 화면 — 패스키로 확인하고 앱으로 돌아간다. 요청은 `#` 뒤에 있다 */
export const appSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in/app",
  component: lazyPage(() => import("@/features/auth/AppApprovalPage"), "AppApprovalPage"),
});

/**
 * 로그인 없이 여는 화면인가 — 위의 것들. 끊긴 세션의 401(createApp `onUnauthorized`)은 이 화면에서 로그인으로 보내지 않는다: 계정이 없는
 * 사람을 쫓아내고, 경로의 토큰을 `next` 로 옮기게 된다
 */
export const isPublicPath = (pathname: string): boolean =>
  /^\/(?:(?:join|reset)\/|(?:recover|setup|sign-in\/app)\/?$)/.test(pathname);

/** 로그인 가드 레이아웃. me 의 401 은 `/login?next=`, 그 밖의 실패(네트워크·5xx)는 오류 화면 */
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: async ({ context, location }) => {
    try {
      await context.queryClient.ensureQueryData(meQuery);
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 401) {
        throw redirect({ to: "/login", search: { next: location.href } });
      }
      throw e;
    }
  },
  component: AppShell,
  errorComponent: RouteError,
});

/** 문서 전체 화면 — 사이드바 없이 문서만. 로그인 문은 앱과 같다 */
export const documentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/d/$documentId",
  validateSearch: (s: Record<string, unknown>) => documentSearch(s),
  beforeLoad: async ({ context, location }) => {
    try {
      await context.queryClient.ensureQueryData(meQuery);
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 401)
        throw redirect({ to: "/login", search: { next: location.href } });
      throw e;
    }
  },
  component: lazyPage(() => import("@/features/documents/DocumentPage"), "DocumentPage"),
  errorComponent: RouteError,
});

export const indexRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  component: lazyPage(() => import("@/features/home/HomePage"), "HomePage"),
});
/**
 * 채널 주소를 세션으로 넘긴다(채널 세션 스펙 「웹」 장) — 열린 세션 가운데 최근 활동한 것(목록 REST 는 최근 활동순), 열린 세션이 없으면
 * 새 세션 창. 기록을 바꿔 쓴다(뒤로 가기가 채널 주소에 걸려 다시 넘겨지지 않게). 화면을 그리기 전에 넘긴다 — 사이드바에서 채널을 옮길 때
 * 세션 화면이 그대로 남아 머리·작성기·초점이 갈아 끼워지지 않게. `tail` 은 세션 전의 채널 탭 주소의 탭.
 * 목록을 받을 수 없으면(오프라인·네트워크·5xx) 이 채널의 마지막으로 본 세션(`qk.recentConversations` — 오프라인 사본이 담은 그 세션)으로
 * 간다. 그것도 없으면 넘기지 않고 화면이 그 사정을 그린다(`ChannelRedirect`). 4xx(없는 채널·틀린 id)는 사본으로 가리지 않는다 —
 * 화면이 「찾을 수 없음」을 그린다.
 * 오프라인이면 묻지 않는다: Query 는 오프라인에서 요청을 거절하지 않고 쉬어(`networkMode` 기본 "online") 기다리면 넘김이 끝나지 않는다.
 * 묻는 사이 오프라인이 되어도 쉬지 않게 이 요청만 `networkMode: "always"` — 재시도가 실패로 끝나 사본으로 간다
 */
async function toLatestSession(
  qc: QueryClient,
  channelId: string,
  tail?: "settings" | "activity" | { itemId: string },
) {
  const lastSeen = () => qc.getQueryData<RecentConversations>(qk.recentConversations)?.[channelId];
  let conversationId: string | undefined;
  if (!navigator.onLine || !onlineManager.isOnline()) conversationId = lastSeen();
  else {
    try {
      const list = await qc.fetchQuery({
        ...conversationsQuery(channelId, "open"),
        staleTime: 0,
        networkMode: "always",
      });
      conversationId = landingConversation(list.conversations);
    } catch (e) {
      if (!(e instanceof ApiRequestError && e.status < 500)) conversationId = lastSeen();
    }
  }
  if (conversationId === undefined) return;
  const params = { channelId, conversationId };
  if (tail === "settings")
    throw redirect({ to: "/c/$channelId/s/$conversationId/settings", params, replace: true });
  if (tail === "activity")
    throw redirect({ to: "/c/$channelId/s/$conversationId/activity", params, replace: true });
  if (typeof tail === "object")
    throw redirect({
      to: "/c/$channelId/s/$conversationId/board/$itemId",
      params: { ...params, itemId: tail.itemId },
      replace: true,
    });
  throw redirect({ to: "/c/$channelId/s/$conversationId", params, replace: true });
}

/** 채널 — 화면은 세션(`s/$conversationId`) 아래에 있다. 채널 주소 자체는 최근 세션으로 넘긴다(`channelIndexRoute`) */
export const channelRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/c/$channelId",
  component: Outlet,
});
/** `/c/<채널>` — 최근 세션으로 넘긴다(`toLatestSession`). 화면은 넘기지 못했을 때의 사정만 그린다 */
export const channelIndexRoute = createRoute({
  getParentRoute: () => channelRoute,
  path: "/",
  beforeLoad: ({ context, params }) => toLatestSession(context.queryClient, params.channelId),
  component: lazyPage(() => import("@/features/messages/ChannelRedirect"), "ChannelRedirect"),
});
/**
 * 세션·스레드 주소의 메시지 링크(메시지 링크 스펙 「주소」) — `?m=<메시지 id>` 면 그 메시지로 가서 강조하고 주소에서 지운다
 * (`useMessageLinkEntry`). 스레드 주소는 이 라우트 아래라 같은 값을 받는다
 */
export type MessageLinkSearch = { m?: string };
const messageLinkSearch = (s: Record<string, unknown>): MessageLinkSearch =>
  typeof s.m === "string" && s.m !== "" ? { m: s.m } : {};

/**
 * 세션 화면(채널 세션 계획 판정 PS6): 헤더 · 그 세션의 메시지 목록 · 작성기 · 오른쪽 패널. `new` 는 아직 대화가 없는 새 세션 창 —
 * 첫 보내기가 세션을 만들고 그 세션 주소로 바꿔 간다(`useSendMessage`)
 */
export const conversationRoute = createRoute({
  getParentRoute: () => channelRoute,
  path: "s/$conversationId",
  validateSearch: messageLinkSearch,
  component: lazyPage(() => import("@/features/messages/ChannelPage"), "ChannelPage"),
});
export const channelSettingsRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "settings",
  component: lazyPage(() => import("@/features/settings/ChannelSettingsPanel"), "ChannelSettingsPanel"),
});
/** `?run=<런 id>` 면 그 실행 카드를 펼쳐 보이고 주소에서 지운다(`ActivityPanel`) */
export type ActivitySearch = { run?: string };
export const channelActivityRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "activity",
  validateSearch: (s: Record<string, unknown>): ActivitySearch =>
    typeof s.run === "string" && s.run !== "" ? { run: s.run } : {},
  component: lazyPage(() => import("@/features/activity/ActivityPanel"), "ActivityPanel"),
});
/** 파일 탭(파일함 스펙 「어디서 여나」) — 그 대화의 사진·파일. 세 종류(채널·에이전트 DM·사람 DM) 모두 이 채널 경로로 연다 */
export const channelFilesRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "files",
  component: lazyPage(() => import("@/features/files/FilesPanel"), "FilesPanel"),
});
/** 현황 탭(현황판 스펙) — 목록과 항목 하나. `?view=main` 이면 넓은 화면에서 가운데 칸으로 */
const boardSearch = (s: Record<string, unknown>): { view?: "main" } =>
  s.view === "main" ? { view: "main" } : {};
export const channelBoardRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "board",
  validateSearch: boardSearch,
  component: lazyPage(() => import("@/features/board/BoardPanel"), "BoardPanel"),
});
export const channelBoardItemRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "board/$itemId",
  validateSearch: boardSearch,
  component: lazyPage(() => import("@/features/board/BoardPanel"), "BoardPanel"),
});
/** 문서 하나 — 대화 옆 패널에서 읽는다. `?v=` 가 있으면 그 버전 */
export type DocumentSearch = { v?: number };
const documentSearch = (s: Record<string, unknown>): DocumentSearch =>
  Number.isInteger(s.v) && (s.v as number) > 0 ? { v: s.v as number } : {};
export const channelDocumentRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "d/$documentId",
  validateSearch: documentSearch,
  component: lazyPage(() => import("@/features/documents/DocumentPanel"), "DocumentPanel"),
});
/**
 * 스레드 주소의 검색 값 — `view=main` 이면 넓은 화면에서 가운데 칸 전체로 연다(UI 시안 06). 그 밖은 패널이다. 라우터가 위 라우트의 원문
 * 검색 값을 섞어 두므로 이 함수는 타입을 좁힐 뿐이다 — 화면의 판정은 ChannelPage 가 "main" 과 견준다
 */
export type ThreadSearch = { view?: "main" };
const threadSearch = (s: Record<string, unknown>): ThreadSearch =>
  s.view === "main" ? { view: "main" } : {};

/**
 * 스레드 패널(스레드·검색 스펙 4.2) — 설정·활동과 같은 오른쪽 패널 자리의 탭 하나. 새로고침·푸시 링크로 바로 열린다.
 * `rootId` 는 그 세션의 루트 메시지 id — 답글 id·다른 세션의 루트면 서버가 없는 스레드로 답한다(패널이 「찾을 수 없습니다」).
 * `?view=main` 이면 메인 보기(UI 시안 06), 없으면 패널 — 주소가 보기를 정한다. 마지막으로 고른 보기는 여기서 넘기지 않고 스레드를
 * **여는 자리**(칩·「스레드에서 답하기」 — `useThreadOpenSearch`)가 주소에 싣는다. 여기서 바꿔 쓰면 「크게 보기」 뒤 뒤로 가기가 패널
 * 주소로 돌아오자마자 다시 메인으로 넘겨졌다 — 기록 이동은 주소 그대로 연다
 */
export const channelThreadRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "t/$rootId",
  validateSearch: threadSearch,
  component: lazyPage(() => import("@/features/threads/ThreadPanel"), "ThreadPanel"),
});
/**
 * 프로필 패널(프로필 스펙 3.1) — 설정·활동·스레드와 같은 오른쪽 패널 자리의 탭 하나. `kind` 는 u(사람)·a(에이전트), 모르는 값이나
 * 없는 id 는 패널이 「찾을 수 없습니다」
 */
export const channelProfileRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "p/$kind/$id",
  component: lazyPage(() => import("@/features/profile/ProfilePanel"), "ProfilePanel"),
});
/**
 * 서브에이전트 패널(서브에이전트 보기 스펙 5.1) — 설정·활동·스레드와 같은 오른쪽 패널 자리의 탭 하나. 어느 실행의 어느 서브에이전트인지
 * 주소에 있어 새로고침·링크로 바로 열린다. 없거나 볼 수 없으면 패널이 「찾을 수 없습니다」
 */
export const channelSubagentRoute = createRoute({
  getParentRoute: () => conversationRoute,
  path: "sa/$runId/$subagentRunId",
  component: lazyPage(() => import("@/features/activity/SubagentPanel"), "SubagentPanel"),
});
/**
 * DM 열기(에이전트 DM 계획 판정 PD2) — 그 에이전트와의 DM 채널을 찾거나 만들어(`POST /dms`) `/c/<DM 채널>` 로 넘긴다. 화면은 DM 채널
 * 경로가 그린다(채널 화면이 `kind === "dm"` 이면 DM 꼴). 만들기는 POST 라 `beforeLoad` 가 아니라 화면이 한다 — 미리 불러오기·다시 검증이
 * 요청을 내지 않게
 */
export const dmRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/dm/$agentId",
  component: lazyPage(() => import("@/features/dms/DmRedirect"), "DmRedirect"),
});
/**
 * 세션 전의 채널 주소(즐겨찾기·옛 알림 링크·채널 만들기 뒤의 설정) — 최근 세션의 같은 탭으로 넘긴다. 기록을 바꿔 쓴다(뒤로 가기가
 * 이 주소로 돌아와 다시 넘겨지지 않게)
 */
export const legacyChannelSettingsRoute = createRoute({
  getParentRoute: () => channelRoute,
  path: "settings",
  beforeLoad: ({ context, params }) => toLatestSession(context.queryClient, params.channelId, "settings"),
  component: lazyPage(() => import("@/features/messages/ChannelRedirect"), "ChannelSettingsRedirect"),
});
/** 항목의 링크(`/c/<채널>/board/<항목>`) — 최근 세션 옆에 연다. 항목은 채널의 것이라 주소에 세션이 없다 */
export const channelBoardLinkRoute = createRoute({
  getParentRoute: () => channelRoute,
  path: "board/$itemId",
  beforeLoad: ({ context, params }) =>
    toLatestSession(context.queryClient, params.channelId, { itemId: params.itemId }),
  component: lazyPage(() => import("@/features/messages/ChannelRedirect"), "ChannelRedirect"),
});
export const legacyChannelActivityRoute = createRoute({
  getParentRoute: () => channelRoute,
  path: "activity",
  beforeLoad: ({ context, params }) => toLatestSession(context.queryClient, params.channelId, "activity"),
  component: lazyPage(() => import("@/features/messages/ChannelRedirect"), "ChannelActivityRedirect"),
});
/**
 * 세션 전의 스레드 주소(`/c/<채널>/t/<루트>`) — 그때의 글은 마이그레이션이 채널마다 만든 「이전 대화」에 있고 그 대화의 id 는 채널 id 다
 * (채널 세션 계획 Global Constraints). 그래서 세션을 찾지 않고 바로 그 대화로 넘긴다
 */
export const legacyChannelThreadRoute = createRoute({
  getParentRoute: () => channelRoute,
  path: "t/$rootId",
  validateSearch: threadSearch,
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: "/c/$channelId/s/$conversationId/t/$rootId",
      params: { channelId: params.channelId, conversationId: params.channelId, rootId: params.rootId },
      search,
      replace: true,
    });
  },
});
/** 홈이 되기 전의 「현황」 주소 — 북마크와 옛 링크를 홈으로 보낸다 */
export const overviewRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/board",
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
/** 파일 전체 화면(파일함 스펙 「어디서 여나」) — 내가 읽을 수 있는 모든 대화의 사진·파일. 사이드바 「파일」이 연다 */
export const filesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/files",
  component: lazyPage(() => import("@/features/files/FilesPage"), "FilesPage"),
});
/**
 * 설정(설정 통합 스펙 「설정 통합」 장, 계획 판정 PS5) — 레이아웃 라우트 하나 아래 탭 라우트. 넓은 화면의 탭 목록은 레이아웃이
 * 그리고, `/settings` 자체는 좁은 화면이면 탭 목록 페이지·넓은 화면이면 「내 계정」으로 넘긴다(`SettingsIndex`).
 * 채널 아래의 `settings` 자식(`/c/$channelId/settings`)과 겹치지 않는 최상위 경로다. 레이아웃은 조각으로 나누지 않는다 — 탭 목록은
 * 사이드바가 이미 받은 것(역할·운영 상태)만 쓴다
 */
export const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/settings",
  component: SettingsLayout,
});
export const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/",
  component: SettingsIndex,
});
export const accountRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "account",
  component: lazyPage(() => import("@/features/settings-shell/AccountPage"), "AccountPage"),
});
export const securityRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "security",
  component: lazyPage(() => import("@/features/security/SecurityPage"), "SecurityPage"),
});
export const notificationsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "notifications",
  component: lazyPage(() => import("@/features/settings-shell/NotificationsPage"), "NotificationsPage"),
});
/**
 * 「연결」 탭(연결 탭 통합 스펙 3장) — 누구나. 레이아웃이 트리를, 자식이 상세를 그린다. 상세 주소마다 화면이 있어 새로 고침·링크·뒤로
 * 가기가 그대로 된다. 역할에 없는 것은 상세가 가른다(서버도 막는다)
 */
export const connectionRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "connection",
  component: lazyPage(() => import("@/features/connections/ConnectionsLayout"), "ConnectionsLayout"),
});
export const connectionIndexRoute = createRoute({
  getParentRoute: () => connectionRoute,
  path: "/",
  component: lazyPage(() => import("@/features/connections/ConnectionOverview"), "ConnectionOverview"),
});
export const connectionGatewayRoute = createRoute({
  getParentRoute: () => connectionRoute,
  path: "gateway/$gatewayId",
  component: lazyPage(() => import("@/features/connections/GatewayDetail"), "GatewayDetail"),
});
export const connectionRunnerRoute = createRoute({
  getParentRoute: () => connectionRoute,
  path: "runner/$runnerId",
  component: lazyPage(() => import("@/features/connections/RunnerDetail"), "RunnerDetail"),
});
export const connectionProjectRoute = createRoute({
  getParentRoute: () => connectionRoute,
  path: "project/$projectId",
  component: lazyPage(() => import("@/features/connections/ProjectDetail"), "ProjectDetail"),
});
export const connectionAgentRoute = createRoute({
  getParentRoute: () => connectionRoute,
  path: "agent/$agentId",
  component: lazyPage(() => import("@/features/connections/AgentDetail"), "AgentDetail"),
});
export const connectionNewRoute = createRoute({
  getParentRoute: () => connectionRoute,
  path: "new",
  component: lazyPage(() => import("@/features/connections/NewConnection"), "NewConnection"),
});
export const connectionUpdatesRoute = createRoute({
  getParentRoute: () => connectionRoute,
  path: "updates",
  component: lazyPage(() => import("@/features/connections/UpdatesPage"), "UpdatesPage"),
});
/**
 * 「이 컴퓨터를 러너로 연결」(데스크톱 스펙 6.4) — 데스크톱 앱 안에서만. 브라우저로 열면 연결 탭으로 돌린다(기록을 바꿔 쓴다)
 */
export const connectionThisComputerRoute = createRoute({
  getParentRoute: () => connectionRoute,
  path: "this-computer",
  beforeLoad: () => {
    if (!isDesktop()) throw redirect({ to: "/settings/connection", replace: true });
  },
  component: lazyPage(() => import("@/features/desktop-runner/ConnectRunner"), "ConnectRunner"),
});
/**
 * 옛 탭 주소(에이전트·러너) — 즐겨찾기·옛 링크가 깨지지 않게 「연결」로 넘긴다. 기록을 바꿔 쓴다(뒤로 가기가 이 주소에 걸려 다시
 * 넘겨지지 않게)
 */
export const legacyAgentsTabRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "agents",
  beforeLoad: () => {
    throw redirect({ to: "/settings/connection", replace: true });
  },
});
export const legacyRunnersTabRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "runners",
  beforeLoad: () => {
    throw redirect({ to: "/settings/connection", replace: true });
  },
});
/** 보관한 채널(누구나 — 「보관 해제」만 admin 이상, 채널 보관 스펙 「웹」 절) */
export const channelsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "channels",
  component: lazyPage(() => import("@/features/settings-shell/ChannelsPage"), "ChannelsPage"),
});
/** 자동화(admin 이상 — 페이지가 가른다, 자동화 스펙 「웹」 장) */
export const automationsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "automations",
  component: lazyPage(() => import("@/features/automations/AutomationsPage"), "AutomationsPage"),
});
/** 멤버 관리(admin 이상 — 페이지가 가른다, 팀 스펙 6장) */
export const membersRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "members",
  component: lazyPage(() => import("@/features/members/MembersPage"), "MembersPage"),
});
/** 운영(admin 이상 — 페이지가 가른다, 스펙 7장·팀 스펙 2장) */
export const operationsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "operations",
  component: lazyPage(() => import("@/features/ops/OpsPage"), "OpsPage"),
});

/**
 * 옛 에이전트 주소 — 즐겨찾기·푸시 알림 링크가 깨지지 않게 넘긴다. 로그인 가드(appRoute) 아래라 로그인 전이면 `next` 가 이 옛 주소로
 * 남고, 로그인 뒤 다시 여기를 지나 넘어간다. 기록을 바꿔 쓴다 — 뒤로 가기가 이 주소로 돌아와 다시 넘겨지지 않게
 */
export const legacyAgentsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/agents",
  beforeLoad: () => {
    throw redirect({ to: "/settings/connection", replace: true });
  },
});

const routeTree = rootRoute.addChildren([
  documentRoute,
  loginRoute,
  joinRoute,
  resetRoute,
  recoverRoute,
  setupRoute,
  appSignInRoute,
  appRoute.addChildren([
    indexRoute,
    channelRoute.addChildren([
      channelIndexRoute,
      conversationRoute.addChildren([
        channelSettingsRoute,
        channelActivityRoute,
        channelFilesRoute,
        channelBoardRoute,
        channelBoardItemRoute,
        channelDocumentRoute,
        channelThreadRoute,
        channelProfileRoute,
        channelSubagentRoute,
      ]),
      channelBoardLinkRoute,
      legacyChannelSettingsRoute,
      legacyChannelActivityRoute,
      legacyChannelThreadRoute,
    ]),
    dmRoute,
    overviewRoute,
    filesRoute,
    settingsRoute.addChildren([
      settingsIndexRoute,
      accountRoute,
      securityRoute,
      notificationsRoute,
      connectionRoute.addChildren([
        connectionIndexRoute,
        connectionGatewayRoute,
        connectionRunnerRoute,
        connectionProjectRoute,
        connectionAgentRoute,
        connectionNewRoute,
        connectionUpdatesRoute,
        connectionThisComputerRoute,
      ]),
      legacyAgentsTabRoute,
      legacyRunnersTabRoute,
      channelsRoute,
      automationsRoute,
      membersRoute,
      operationsRoute,
    ]),
    legacyAgentsRoute,
  ]),
]);

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultNotFoundComponent: NotFound,
    scrollToTopSelectors: [`#${PAGE_SCROLL_ID}`, `#${SETTINGS_SCROLL_ID}`, `#${CONNECTION_DETAIL_SCROLL_ID}`],
    ...(history ? { history } : {}),
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
