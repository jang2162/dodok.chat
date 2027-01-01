import { Link, useRouterState } from "@tanstack/react-router";
import { useRole } from "@/api/queries";
import { AppSettingsRow } from "@/desktop/AppSettings";
import { useCanUpdate } from "@/features/connections/updates";
import { cn } from "@/lib/utils";
import { NAV_ROW } from "@/ui/selected";
import { markSettingsFocus } from "./focus";
import { OpsBadge } from "./OpsBadge";
import { CONNECTION_TAB, SETTINGS_GROUPS, type SettingsTab, UPDATES_TAB } from "./tabs";
import { UpdatesMark } from "./UpdatesMark";

/**
 * 설정 메뉴 — 넓은 화면은 사이드바 자리(`SettingsSidebar`), 좁은 화면은 `/settings` 페이지 자체(`large` — 손가락으로 누르는 줄 높이).
 * 지금 탭은 라우터 Link 가 `aria-current="page"` 를 단다. 보이는 탭은 역할대로(`SETTINGS_GROUPS`)
 */
export function SettingsNav({ large = false }: { large?: boolean }) {
  const viewer = { role: useRole(), canUpdate: useCanUpdate() };
  // 「업데이트」 의 주소는 「에이전트와 연결」 아래다 — 앞머리로 보면 둘 다 지금 탭이 된다
  const atUpdates = useRouterState({
    select: (s) => s.location.pathname.replace(/\/+$/, "") === UPDATES_TAB,
  });
  return (
    <nav aria-label="설정" className="flex flex-col gap-4">
      {SETTINGS_GROUPS.map(({ label, tabs }) => {
        const shown = (tabs as readonly SettingsTab[]).filter((tab) => tab.visible(viewer));
        if (shown.length === 0) return null;
        return (
          <div key={label} role="group" aria-label={label} className="flex flex-col gap-0.5">
            <p aria-hidden className={cn("pb-1 text-xs font-medium text-ui-muted", large ? "px-3" : "px-2")}>
              {label}
            </p>
            <ul className={cn("flex flex-col", large ? "gap-1" : "gap-0.5")}>
              {shown.map(({ path, label: name, icon: Icon }) => (
                <li key={path}>
                  <Link
                    to={path}
                    onClick={() => markSettingsFocus(path)}
                    activeOptions={{ exact: path === CONNECTION_TAB && atUpdates }}
                    className={cn(
                      "flex items-center text-ui-fg/80",
                      NAV_ROW,
                      large ? "h-11 gap-3 px-3 text-base" : "h-8 gap-2 px-2 text-sm",
                    )}
                  >
                    <Icon aria-hidden className="size-4 shrink-0 opacity-70" />
                    <span className="min-w-0 flex-1 truncate">{name}</span>{" "}
                    {path === "/settings/operations" && <OpsBadge />}
                    {path === UPDATES_TAB && <UpdatesMark />}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      <AppSettingsRow large={large} />
    </nav>
  );
}
