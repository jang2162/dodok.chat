import { AuthError } from "@sillplate/auth/react";
import { useEffect, useRef } from "react";
import { desktopInvoke, isDesktop, onDesktopEvent } from "@/desktop/bridge";
import { DESKTOP_EVENT, type MachineInfo } from "@/desktop/commands";
import { useMachineInfo } from "@/features/desktop-runner/firstRun";
import { authClient } from "./client";

/**
 * 이 화면에서 패스키로 로그인하는 길.
 * - `here` 이 브라우저에서 바로
 * - `browser` 데스크톱 앱 — 브라우저에서 확인하고 앱으로 돌아온다
 * - `update` 그 길을 모르는 옛 앱 — 업데이트해야 한다
 * - `none` 쓸 수 없다. `unknown` 은 앱에 묻는 중이다(아무것도 그리지 않는다)
 */
export type PasskeyWay = "here" | "browser" | "update" | "none" | "unknown";

export function usePasskeyWay(publicUrl: string | null): { way: PasskeyWay; info: MachineInfo | undefined } {
  const { info, failed } = useMachineInfo();
  const way = (): PasskeyWay => {
    if (!isDesktop()) return authClient.supportsPasskeys() ? "here" : "none";
    // 패스키는 공개 주소의 것이다. 앱이 다른 주소로 연결돼 있으면 브라우저로 가도 앱으로 돌아오지 못한다
    if (!publicUrl || new URL(publicUrl).origin !== window.location.origin) return "none";
    if (!info && !failed) return "unknown";
    return info?.openSignIn ? "browser" : "update";
  };
  return { way: way(), info };
}

/** 앱이 기본 브라우저로 확인 화면을 연다. 주소는 앱이 저장된 서버로 짓는다 */
export async function openSignIn(request: string): Promise<void> {
  try {
    await desktopInvoke("open_sign_in", { request });
  } catch (e) {
    throw new AuthError("unexpected", "브라우저를 열지 못했습니다. 다시 시도하세요.", { cause: e });
  }
}

/** 브라우저에서 돌아온 링크. 앱이 이 서버의 것만 넘기고, 이 화면이 시작한 요청인지는 부르는 쪽이 본다 */
export function useReturnedSignIn(onReturn: (link: { tag: string; code: string }) => void): void {
  const latest = useRef(onReturn);
  useEffect(() => void (latest.current = onReturn));
  useEffect(
    () =>
      onDesktopEvent(DESKTOP_EVENT.signInReturned, (payload) => {
        const { request, code } = (payload ?? {}) as { request?: unknown; code?: unknown };
        if (typeof request === "string" && typeof code === "string") latest.current({ tag: request, code });
      }),
    [],
  );
}

/** 브라우저에서 앱으로 가는 링크. 링크에 숫자가 들어 있어 `<a>` 로 그리지 않는다 — 주소 표시줄 아래에 보이고 복사된다 */
export const appLink = {
  back: ({ tag, code }: { tag: string; code: string }): string =>
    `dodok://sign-in?${new URLSearchParams({ server: window.location.origin, request: tag, code })}`,
  /** 나를 것이 없을 때. 앱의 창만 앞으로 온다 */
  show: (): string => `dodok://connect?${new URLSearchParams({ server: window.location.origin })}`,
  open: (link: string): void => window.location.assign(link),
};
