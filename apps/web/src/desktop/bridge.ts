import type { UnreadEntry } from "@/features/reads/useUnread";
import { MENTIONS_MAX } from "@/features/reads/useUnread";
import type { DesktopCommand, DesktopCommands, DesktopError } from "./commands";

/**
 * 데스크톱 앱 다리(데스크톱 스펙 6.6·ADR 0008 5.8) — 앱이 페이지에 넣는 `window.__TAURI_INTERNALS__` 를 감싼 얇은 모듈이다.
 * `@tauri-apps/api` 를 번들에 넣지 않는다: 쓰는 것은 invoke·이벤트 듣기 둘뿐이고, 브라우저 번들에 앱 전용 코드가 늘지 않게.
 * 모양은 Tauri 2.13.1 의 `scripts/core.js`(invoke·transformCallback)와 `@tauri-apps/api/event` 의 listen·unlisten 을 따른다
 */

type TauriInternals = {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  transformCallback(cb: (data: unknown) => void, once?: boolean): number;
};
type EventPluginInternals = { unregisterListener(event: string, eventId: number): void };

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    __TAURI_EVENT_PLUGIN_INTERNALS__?: EventPluginInternals;
  }
}

/** 앱(Tauri 웹뷰) 안인가 — 앱은 서버 페이지에도 이 값을 늘 넣는다(ADR 0008 1). 출처 권한은 앱의 ACL 이 따로 본다 */
export function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const OUTSIDE: DesktopError = { code: "unsupported", message: "데스크톱 앱 밖입니다" };

/** 앱 명령 하나를 부른다. 거절은 `{ code, message }`(commands.ts `DesktopError`) — 앱 밖이면 unsupported 로 거절한다 */
export function desktopInvoke<C extends DesktopCommand>(
  cmd: C,
  ...args: DesktopCommands[C]["args"] extends undefined ? [] : [DesktopCommands[C]["args"]]
): Promise<DesktopCommands[C]["result"]> {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals) return Promise.reject(OUTSIDE);
  return internals.invoke(cmd, (args[0] ?? {}) as Record<string, unknown>) as Promise<
    DesktopCommands[C]["result"]
  >;
}

/**
 * 네이티브 → 웹 이벤트를 듣는다(`plugin:event|listen`). 받는 것은 페이로드만. 돌려준 함수로 푼다 — 듣기가 아직 안 붙었으면 붙은 뒤
 * 곧바로 푼다. 앱 밖이면 아무것도 하지 않는다
 */
export function onDesktopEvent(name: string, fn: (payload: unknown) => void): () => void {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals) return () => {};
  let disposed = false;
  let eventId: number | undefined;
  const handler = internals.transformCallback((e) => {
    if (!disposed) fn((e as { payload?: unknown } | null)?.payload ?? null);
  });
  const unlisten = (id: number) => {
    window.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener(name, id);
    void internals.invoke("plugin:event|unlisten", { event: name, eventId: id }).catch(() => undefined);
  };
  internals
    .invoke("plugin:event|listen", { event: name, target: { kind: "Any" }, handler })
    .then((id) => {
      eventId = id as number;
      if (disposed) unlisten(eventId);
    })
    .catch(() => undefined);
  return () => {
    if (disposed) return;
    disposed = true;
    if (eventId !== undefined) unlisten(eventId);
  };
}

/**
 * Dock 배지·트레이의 수 — 보관하지 않은 채널(`liveChannels` — 안 읽음 스냅숏의 `channels`)에 든 대화의 멘션 합, `MENTIONS_MAX` 상한.
 * 사이드바 배지와 같은 값을 센다(굵게는 세지 않는다)
 */
export function desktopBadgeCount(
  byConversation: Readonly<Record<string, UnreadEntry>>,
  liveChannels: Readonly<Record<string, true>>,
): number {
  let sum = 0;
  for (const e of Object.values(byConversation)) if (e.channelId in liveChannels) sum += e.mentions;
  return Math.min(MENTIONS_MAX, sum);
}
