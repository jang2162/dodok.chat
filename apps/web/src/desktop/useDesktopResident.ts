import type { PushPayload } from "@dodok/shared";
import { useEffect, useState } from "react";
import { useUnread } from "@/features/reads/useUnread";
import { safeNotificationUrl } from "@/pwa/sw-logic";
import { useWire } from "@/realtime/WireProvider";
import { desktopBadgeCount, desktopInvoke, onDesktopEvent } from "./bridge";
import { DESKTOP_EVENT, type ServiceState } from "./commands";

/** 상주가 쓰는 라우터의 부분 — 앱은 `createApp()` 의 라우터를 넘긴다 */
export type ResidentRouter = {
  navigate(opts: { href: string }): unknown;
};

/** 트레이의 러너 상태를 다시 재는 간격. 무거운 `runner_check`(로그인 셸)는 여기서 부르지 않는다 */
export const RUNNER_POLL_MS = 60_000;

/**
 * 앱 안에서만 마운트하는 상주(데스크톱 스펙 6.5) — App 이 `isDesktop()` 일 때만 그린다. 하는 일:
 * - wire `me.notify`(서버가 거른 알림 결과)를 네이티브 알림으로 넘긴다 — 누구에게 무엇을 보낼지는 서버가 정했다
 * - 안 읽음 멘션 합을 Dock 배지(`set_badge`)와 트레이(`tray_update`)로
 * - 트레이의 러너 상태 — 마운트 때와 60초마다 `runner_service status`(실패면 null)
 * - 알림 누르기(`desktop://navigate`) → 그 대화. 서비스 워커의 알림 누르기와 같은 규칙으로 거른다(`safeNotificationUrl`)
 */
export function useDesktopResident(router: ResidentRouter): void {
  const { socket } = useWire();
  const badge = useUnread((s) => (s.ready ? desktopBadgeCount(s.byConversation, s.channels) : 0));
  const [runner, setRunner] = useState<ServiceState | null>(null);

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
      onDesktopEvent(DESKTOP_EVENT.navigate, (payload) => {
        const url = (payload as { url?: unknown } | null)?.url;
        void router.navigate({ href: safeNotificationUrl(url) });
      }),
    [router],
  );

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

/** App 이 앱 안에서만 그리는 자리 — 그리는 것은 없다 */
export function DesktopResident({ router }: { router: ResidentRouter }): null {
  useDesktopResident(router);
  return null;
}
