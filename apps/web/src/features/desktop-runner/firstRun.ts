import { useEffect, useState } from "react";
import { desktopInvoke, isDesktop } from "@/desktop/bridge";
import type { MachineInfo } from "@/desktop/commands";

/** 「이 컴퓨터를 러너로 연결」 화면 — 앱 안에서만 열린다(앱 밖이면 라우터가 연결 탭으로 돌린다) */
export const THIS_COMPUTER_PATH = "/settings/connection/this-computer";

/** 사용자마다 한 번 띄웠다는 표시 — 같은 컴퓨터를 여러 사람이 쓰면 사람마다 한 번 */
export const firstRunKey = (userId: string) => `dodok.desktop.runnerOffered.${userId}`;

/**
 * 첫 로그인 뒤 이 화면을 스스로 열까(데스크톱 스펙 6.2) — 앱 안·러너를 붙일 수 있는 OS(Windows 아님)·그 사람에게 처음일 때만.
 * 저장소를 못 읽으면(사생활 모드 등) 열지 않는다 — 매번 뜨는 것보다 안 뜨는 것이 낫다. 트레이·연결 탭으로 언제든 연다
 */
export function shouldOfferFirstRun(
  storage: Pick<Storage, "getItem">,
  userId: string,
  runnerSupported: boolean,
): boolean {
  if (!isDesktop() || !runnerSupported) return false;
  try {
    return storage.getItem(firstRunKey(userId)) === null;
  } catch {
    return false;
  }
}

/** 띄웠다(또는 「나중에」) — 다시 스스로 열지 않는다 */
export function markFirstRunOffered(storage: Pick<Storage, "setItem">, userId: string): void {
  try {
    storage.setItem(firstRunKey(userId), new Date().toISOString());
  } catch {
    // 저장소를 못 쓰면 다음 실행에 다시 뜰 수 있다 — 막을 길이 없다
  }
}

/** 로그인한 사람의 화면인가 — 로그인·초대·재설정 화면에서는 열지 않는다(로그인 뒤 `next` 이동과 겹치지 않게) */
export const isSignedInPath = (pathname: string): boolean =>
  !/^\/(?:login(?:\/|$)|join\/|reset\/)/.test(pathname);

/** 이 컴퓨터의 이름·OS·러너를 붙일 수 있는가(`machine_info`). 앱 밖이거나 못 받으면 info 없음 */
export function useMachineInfo(): { info: MachineInfo | undefined; failed: boolean } {
  const [state, setState] = useState<{ info: MachineInfo | undefined; failed: boolean }>({
    info: undefined,
    failed: false,
  });
  useEffect(() => {
    if (!isDesktop()) return;
    let live = true;
    desktopInvoke("machine_info").then(
      (info) => live && setState({ info: info ?? undefined, failed: info == null }),
      () => live && setState({ info: undefined, failed: true }),
    );
    return () => {
      live = false;
    };
  }, []);
  return state;
}
