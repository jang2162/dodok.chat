import { UIProvider } from "@develma/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { I18nProvider } from "react-aria-components";
import { isDesktop } from "@/desktop/bridge";
import { DesktopResident } from "@/desktop/useDesktopResident";
import { WireProvider } from "@/realtime/WireProvider";
import { Toaster } from "@/ui/sonner";
import { TooltipProvider } from "@/ui/tooltip";
import { type AppClient, createApp } from "./createApp";
import { usePreventFileDrop } from "./fileDrop";
import { registerUnauthorized } from "./session";

/**
 * `app` 은 main.tsx(오프라인 사본을 복원한 queryClient)와 테스트(메모리 히스토리)가 넘긴다 — 없으면 브라우저 히스토리로
 * 한 번 만든다
 */
export function App({ app }: { app?: AppClient }) {
  const [{ queryClient, router, onUnauthorized, notify }] = useState(() => app ?? createApp());
  // Query 밖 REST 401(과거 페이지·빈틈 이어 받기)도 같은 곳으로. createApp 이 아니라 여기서 마운트 동안만 등록한다 —
  // StrictMode 가 useState 초기화를 두 번 불러 버려지는 앱이 남지 않게
  useEffect(() => registerUnauthorized(onUnauthorized), [onUnauthorized]);
  usePreventFileDrop();
  // `href` 를 받은 ui 부품이 새로 고치지 않고 라우터로 옮긴다
  const navigate = useCallback((href: string) => void router.navigate({ href }), [router]);
  return (
    <QueryClientProvider client={queryClient}>
      {/* wire `UNAUTHORIZED` 도 REST 401 과 같은 곳으로(next·「이미 /login 이면 생략」) — 정체성이 고정된 함수다 */}
      <WireProvider onUnauthorized={onUnauthorized} notify={notify}>
        {/* 데스크톱 앱 안에서만 — 알림·배지·트레이(데스크톱 스펙 6.5). 브라우저에서는 그리지 않는다 */}
        {isDesktop() && <DesktopResident router={router} />}
        {/* 날짜·시각 칸의 표기를 브라우저 언어가 아니라 한국어로 고정한다 */}
        <I18nProvider locale="ko-KR">
          <UIProvider navigate={navigate}>
            {/* shadcn Tooltip 은 스스로 Provider 를 두지 않는다 — 앱 루트에 하나 */}
            <TooltipProvider>
              <RouterProvider router={router} />
              <Toaster />
            </TooltipProvider>
          </UIProvider>
        </I18nProvider>
      </WireProvider>
    </QueryClientProvider>
  );
}
