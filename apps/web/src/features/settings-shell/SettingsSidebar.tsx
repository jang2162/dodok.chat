import { Link } from "@tanstack/react-router";
import { ArrowLeftIcon } from "lucide-react";
import { DesktopUpdateRow } from "@/desktop/DesktopUpdateRow";
import { HOVER_ROW } from "@/ui/selected";
import { cn } from "@/lib/utils";
import { SettingsNav } from "./SettingsNav";

/** 설정에 들어오기 전에 보던 자리 */
export type Place = { pathname: string; search: object; hash: string };

/** 넓은 화면에서 설정에 있는 동안 사이드바 자리에 서는 메뉴. 「대화로 돌아가기」 는 보던 자리로, 설정부터 열었으면 첫 화면으로 간다 */
export function SettingsSidebar({ from }: { from: Place | undefined }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-ui-sunken text-ui-fg">
      <div className="flex h-14 shrink-0 items-center px-2">
        <Link
          to={(from?.pathname ?? "/") as "/"}
          search={(from?.search ?? {}) as never}
          {...(from?.hash ? { hash: from.hash } : {})}
          className={cn(
            "flex h-8 items-center gap-2 rounded-ui px-2 text-sm text-ui-fg/80 outline-none focus-visible:ring-2 focus-visible:ring-ui-focus",
            HOVER_ROW,
          )}
        >
          <ArrowLeftIcon aria-hidden className="size-4 shrink-0 opacity-70" />
          대화로 돌아가기
        </Link>
      </div>
      <h2 className="px-4 pb-3 text-base font-semibold">설정</h2>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        <SettingsNav />
      </div>
      <DesktopUpdateRow />
    </div>
  );
}
