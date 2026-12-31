import { IconButton } from "@develma/ui";
import { MenuIcon } from "lucide-react";
import { type RefObject, createContext, useCallback, useContext } from "react";
import { useCanManage } from "@/api/queries";
import { useOpsStatus } from "@/features/ops/queries";
import { useReplyElsewhere } from "@/features/work/replyElsewhere";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { cn } from "@/lib/utils";

/**
 * 사이드바를 여는 함수 — 좁은 화면(768px 미만)이면 시트를 열고, 넓은 화면이면 접힌 사이드바를 편다(UI 시안 04). 사이드바가 보이는
 * 넓은 화면이면 undefined. AppShell 이 넣는다. 페이지 헤더는 이 값이 있을 때만 메뉴 버튼을 그린다(배너는 시트를 열 일이 없다)
 */
export const OpenSidebarContext = createContext<(() => void) | undefined>(undefined);

/**
 * 지금 화면의 메뉴 버튼 — 시트가 닫히면 AppShell 이 초점을 여기로 돌려준다. 시트에 SheetTrigger 가 없어 ui 가
 * 되돌릴 곳을 모르고, 링크로 다른 화면에 가면 연 버튼은 이미 없다. `pendingFocus` 는 「그 화면의 버튼이 뜨면
 * 초점을 달라」는 표시다 — 화면 조각(lazy)을 받는 동안에는 받을 버튼이 아직 없다
 */
export type SidebarTrigger = {
  ref: RefObject<HTMLButtonElement | null>;
  pendingFocus: RefObject<boolean>;
};
export const SidebarTriggerContext = createContext<SidebarTrigger | undefined>(undefined);

export const useOpenSidebar = (): (() => void) | undefined => useContext(OpenSidebarContext);

/**
 * 좁은 화면 사이드바 시트가 열려 있는가 — 넓은 화면이면 늘 거짓. AppShell 이 넣는다.
 * 시트는 타임라인을 덮는다: 채널 화면은 이 값이 참인 동안 끝이 보이는 것으로 보지 않는다(읽음을 보내지 않는다 — 오른쪽 패널 시트와 같은 길)
 */
export const SidebarSheetOpenContext = createContext(false);

export const useSidebarSheetOpen = (): boolean => useContext(SidebarSheetOpenContext);

/**
 * 페이지 헤더 왼쪽의 「채널 목록 열기」 — 사이드바가 보이는 넓은 화면에서는 아무것도 그리지 않는다(접혔으면 그린다). 사이드바 「설정」의
 * 운영 배지가 서랍·접힌 칸 안에 숨으므로, admin 이상에게 확인 안 한 warn·error 가 있으면 버튼에 점을 찍고 이름에 그 수를 싣는다(브라우저 검증 O3).
 * 다른 채널이나 세션에 내가 답할 것이 있어도 점을 찍는다 — 점은 하나고, 시간이 정해진 이쪽이 먼저다
 */
export function OpenSidebarButton() {
  const openSidebar = useOpenSidebar();
  const manager = useCanManage();
  const unacked = useOpsStatus({ enabled: manager && openSidebar !== undefined }).data?.unacked;
  const n = manager && unacked ? unacked.warn + unacked.error : 0;
  const reply = useReplyElsewhere();
  const notes = [reply && "답 필요", n > 0 && `확인 안 한 운영 이벤트 ${n}`].filter(Boolean).join(", ");
  const trigger = useContext(SidebarTriggerContext);
  const narrow = useIsNarrow();
  const ref = useCallback(
    (el: HTMLButtonElement | null) => {
      if (!trigger) return;
      trigger.ref.current = el;
      if (!el || !trigger.pendingFocus.current) return;
      trigger.pendingFocus.current = false;
      // 초점을 잃은 채로 화면이 바뀐 때만 이어받는다 — 사용자가 다른 곳을 보고 있으면 뺏지 않는다
      if (document.activeElement === document.body) el.focus();
    },
    [trigger],
  );
  if (!openSidebar) return null;
  return (
    <IconButton
      label={notes ? `채널 목록 열기 (${notes})` : "채널 목록 열기"}
      size="sm"
      icon={
        <span className="relative flex">
          <MenuIcon />
          {(reply || n > 0) && (
            <span
              {...(reply ? { "data-reply-dot": true } : { "data-ops-dot": true })}
              aria-hidden
              className={cn(
                "absolute -top-1 -right-1 size-2 rounded-full ring-2 ring-ui-bg",
                reply ? "bg-ui-warn-text" : "bg-ui-danger-text",
              )}
            />
          )}
        </span>
      }
      ref={ref}
      className={cn(narrow && "size-11")}
      onClick={openSidebar}
    />
  );
}
