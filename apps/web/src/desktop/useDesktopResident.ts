import type { PushPayload } from "@dodok/shared";
import { notifyManager, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { type MeResponse, qk } from "@/api/queries";
import { registerSessionReset } from "@/app/session";
import {
  isSignedInPath,
  markFirstRunOffered,
  shouldOfferFirstRun,
  THIS_COMPUTER_PATH,
  useMachineInfo,
} from "@/features/desktop-runner/firstRun";
import { useUnread } from "@/features/reads/useUnread";
import { safeNotificationUrl } from "@/pwa/sw-logic";
import { useWire } from "@/realtime/WireProvider";
import { desktopBadgeCount, desktopInvoke, onDesktopEvent } from "./bridge";
import { DESKTOP_EVENT, type ServiceState } from "./commands";

/** 상주가 쓰는 라우터의 부분 — 앱은 `createApp()` 의 라우터를 넘긴다 */
export type ResidentRouter = {
  navigate(opts: { href: string }): unknown;
  state: { location: { pathname: string } };
  /** 화면이 다 옮겨진 뒤마다 부른다. 해제 함수를 돌려준다 */
  subscribe(event: "onResolved", fn: () => void): () => void;
};

const SIGN_IN_AGAIN = {
  title: "다시 로그인하세요",
  body: "로그인이 만료되어 알림을 받을 수 없습니다.",
  url: "/",
  tag: "signed-out",
};

/** 트레이의 러너 상태를 다시 재는 간격. 무거운 `runner_check`(로그인 셸)는 여기서 부르지 않는다 */
export const RUNNER_POLL_MS = 60_000;

/**
 * 앱 안에서만 마운트하는 상주(데스크톱 스펙 6.5) — App 이 `isDesktop()` 일 때만 그린다. 하는 일:
 * - wire `me.notify`(서버가 거른 알림 결과)를 네이티브 알림으로 넘긴다 — 누구에게 무엇을 보낼지는 서버가 정했다
 * - 세션이 만료되면 「다시 로그인하세요」 를 한 번 — 창이 트레이에 숨어 있으면 로그인 화면이 된 것도, 알림이 끊긴 것도 모른다
 * - 안 읽음 멘션 합을 Dock 배지(`set_badge`)와 트레이(`tray_update`)로
 * - 트레이의 러너 상태 — 마운트 때와 60초마다 `runner_service status`(실패면 null)
 * - 알림 누르기(`desktop://navigate`) → 그 대화. 서비스 워커의 알림 누르기와 같은 규칙으로 거른다(`safeNotificationUrl`)
 * - 트레이 「러너 연결…」(`desktop://open-runner-connect`) → 「이 컴퓨터를 러너로 연결」
 * - 첫 로그인 뒤 한 번(사람마다) 그 화면을 스스로 연다(데스크톱 스펙 6.2) — 러너를 붙일 수 있는 OS 에서, 로그인한 화면이 된 뒤에
 */
export function useDesktopResident(router: ResidentRouter): void {
  const qc = useQueryClient();
  const { socket } = useWire();
  const badge = useUnread((s) => (s.ready ? desktopBadgeCount(s.byConversation, s.channels) : 0));
  const [runner, setRunner] = useState<ServiceState | null>(null);
  const meId = useMeId();
  const runnerSupported = useMachineInfo().info?.runnerSupported === true;

  useEffect(() => {
    if (!socket) return;
    const onNotify = ({ notification: n }: { notification: PushPayload }) => {
      void desktopInvoke("notify", { title: n.title, body: n.body, url: n.url, tag: n.tag }).catch(
        () => undefined,
      );
    };
    socket.on("me.notify", onNotify);
    return () => {
      socket.off("me.notify", onNotify);
    };
  }, [socket]);

  useEffect(
    () =>
      registerSessionReset((how) => {
        // 401 은 겹쳐 온다 — 첫 번째만 me 가 있다
        if (how !== "expired" || qc.getQueryData(qk.me) === undefined || document.hasFocus()) return;
        void desktopInvoke("notify", SIGN_IN_AGAIN).catch(() => undefined);
      }),
    [qc],
  );

  useEffect(
    () =>
      onDesktopEvent(DESKTOP_EVENT.navigate, (payload) => {
        const url = (payload as { url?: unknown } | null)?.url;
        void router.navigate({ href: safeNotificationUrl(url) });
      }),
    [router],
  );

  useEffect(
    () =>
      onDesktopEvent(
        DESKTOP_EVENT.openRunnerConnect,
        () => void router.navigate({ href: THIS_COMPUTER_PATH }),
      ),
    [router],
  );

  useEffect(() => {
    if (!meId || !runnerSupported) return;
    const offer = () => {
      // 로그인 화면이면 로그인 뒤의 `next` 이동이 끝나 화면이 옮겨진 뒤(onResolved)에 다시 본다
      if (!isSignedInPath(router.state.location.pathname)) return;
      if (!shouldOfferFirstRun(localStorage, meId, true)) return;
      markFirstRunOffered(localStorage, meId);
      void router.navigate({ href: THIS_COMPUTER_PATH });
    };
    offer();
    return router.subscribe("onResolved", offer);
  }, [meId, runnerSupported, router]);

  useEffect(() => {
    let live = true;
    const poll = () =>
      desktopInvoke("runner_service", { action: "status" }).then(
        (r) => live && setRunner(r.state),
        () => live && setRunner(null),
      );
    void poll();
    const timer = setInterval(() => void poll(), RUNNER_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    void desktopInvoke("set_badge", { count: badge }).catch(() => undefined);
  }, [badge]);

  useEffect(() => {
    void desktopInvoke("tray_update", { unread: badge, runner }).catch(() => undefined);
  }, [badge, runner]);
}

/**
 * 로그인한 사람의 id — me 캐시에서 읽는다. `useMe()` 의 data 는 세션 정리(`queryClient.clear()`) 뒤에도 남을 수 있어(WireProvider
 * `useSignedIn` 과 같은 까닭) 캐시를 직접 구독한다. 다른 사람으로 다시 로그인하면 그 사람의 id 가 된다
 */
function useMeId(): string | undefined {
  const qc = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => {
      const notify = notifyManager.batchCalls(onChange);
      return qc.getQueryCache().subscribe((e) => {
        if (e.query.queryKey[0] === qk.me[0]) notify();
      });
    },
    [qc],
  );
  return useSyncExternalStore(subscribe, () => qc.getQueryData<MeResponse>(qk.me)?.user.id);
}

/** App 이 앱 안에서만 그리는 자리 — 그리는 것은 없다 */
export function DesktopResident({ router }: { router: ResidentRouter }): null {
  useDesktopResident(router);
  return null;
}
