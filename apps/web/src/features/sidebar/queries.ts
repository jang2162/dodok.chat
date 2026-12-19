import { SidebarLayout } from "@dodok/shared";
import { type QueryClient, queryOptions, useQuery } from "@tanstack/react-query";
import { api } from "@/api/http";
import { createLayoutSync } from "@/features/grouping/layoutSync";

// 사이드바 개인 섹션의 배치(사이드바 섹션 스펙 B4) — GET·PUT /me/sidebar. 저장·되돌리기·끌기 중 미루기는 grouping/layoutSync.
// 다른 탭·기기의 저장은 wire `me.sidebar` 로 온다(`receiveSidebar`)

export const sidebarKey = ["sidebar"] as const;

/** 저절로 낡지 않는다 — wire `me.sidebar`·다시 붙기가 고친다. 실패하면 섹션 없이 기본 두 절만 그린다(무엇도 사라지지 않는다) */
export const sidebarQuery = queryOptions({
  queryKey: sidebarKey,
  queryFn: async () => SidebarLayout.parse(await api<unknown>("GET", "/me/sidebar")),
  staleTime: Number.POSITIVE_INFINITY,
  meta: { silent: true },
});
export const useSidebarLayout = () => useQuery(sidebarQuery);

export const SIDEBAR_SAVE_FAILED_TEXT = "섹션을 저장하지 못했습니다";

const sync = createLayoutSync<SidebarLayout>({
  queryKey: sidebarKey,
  path: "/me/sidebar",
  parse: (body) => SidebarLayout.parse(body),
  read: (qc) => qc.getQueryData<SidebarLayout>(sidebarKey),
  write: (qc, layout) => void qc.setQueryData(sidebarKey, layout),
  failedText: SIDEBAR_SAVE_FAILED_TEXT,
  toastId: "sidebar-save",
});

/** 끌기 중에 다른 탭의 배치를 미룬다 — 돌려준 함수로 푼다 */
export const holdSidebar = (qc: QueryClient): (() => void) => sync.hold(qc);

/** wire `me.sidebar` — 저장·끌기 중이면 미루고, 아니면 바로 그린다 */
export const receiveSidebar = (qc: QueryClient, layout: SidebarLayout): void => sync.receive(qc, layout);

/** 배치 바꾸기 — 낙관적으로 그리고 저장한다. 배치를 못 받았거나 바뀐 것이 없으면 아무것도 하지 않는다 */
export const useUpdateSidebar = (): ((change: (layout: SidebarLayout) => SidebarLayout) => void) =>
  sync.useUpdate();
