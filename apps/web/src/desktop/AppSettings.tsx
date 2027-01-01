import { Button } from "@develma/ui";
import type { MachineInfo } from "./commands";
import { DetailCard } from "@/features/connections/DetailCard";
import { MonitorIcon } from "lucide-react";
import { useMachineInfo } from "@/features/desktop-runner/firstRun";
import { cn } from "@/lib/utils";
import { NAV_ROW } from "@/ui/selected";
import { toast } from "@/ui/toast";
import { desktopInvoke, isDesktop } from "./bridge";

// 앱 설정 창으로 가는 길 — 버전, 업데이트, 채널은 앱의 창에만 있다. 화면은 창을 열어 달라고만 한다

/** 트레이를 그 운영체제에서 부르는 말 */
export const trayName = (info: MachineInfo | undefined): string =>
  info?.os === "macos" ? "메뉴 막대" : "트레이";

/** 앱이 창을 열지 못할 때 사람이 직접 여는 곳 */
export const whereAppSettings = (info: MachineInfo | undefined): string =>
  `${trayName(info)}의 dodok 아이콘에서 앱 설정을 여세요`;

/** 앱 설정 창을 연다. 옛 앱이거나 앱이 지금은 열지 않으면(방금 닫았다) 여는 곳을 알린다 */
export function openAppSettings(info: MachineInfo | undefined): void {
  const tell = () => void toast.info(`${whereAppSettings(info)}.`, { id: "app-settings" });
  desktopInvoke("open_app_settings").then((opened) => !opened && tell(), tell);
}

/** 이 앱이 `open_app_settings` 를 모른다 — 옛 앱이거나 앱의 정보를 받지 못했다 */
const cannotOpen = ({ info, failed }: ReturnType<typeof useMachineInfo>): boolean =>
  failed || (info !== undefined && !info.openSettings);

/** 설정 목록 맨 아래의 「데스크톱 앱」 — 데스크톱 앱 안에서만. 새 버전이 없어도 늘 있다 */
export function AppSettingsRow({ large }: { large: boolean }) {
  const machine = useMachineInfo();
  if (!isDesktop()) return null;
  const row = cn("flex items-center", large ? "min-h-11 gap-3 px-3 text-base" : "min-h-8 gap-2 px-2 text-sm");
  return (
    <div className="border-t pt-2">
      {cannotOpen(machine) ? (
        <div className={row}>
          <MonitorIcon aria-hidden className="size-4 shrink-0 opacity-70" />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span>데스크톱 앱</span>
            <span className="text-xs text-ui-muted">{whereAppSettings(machine.info)}</span>
          </span>
        </div>
      ) : (
        <button
          type="button"
          className={cn(row, NAV_ROW, "w-full cursor-pointer text-left text-ui-fg/80")}
          onClick={() => openAppSettings(machine.info)}
        >
          <MonitorIcon aria-hidden className="size-4 shrink-0 opacity-70" />
          데스크톱 앱
        </button>
      )}
    </div>
  );
}

/** 「업데이트」 맨 아래의 「이 컴퓨터의 앱」. 러너와 플러그인처럼 여기서 업데이트하지는 않는다 */
export function AppSettingsCard() {
  const machine = useMachineInfo();
  if (!isDesktop()) return null;
  return (
    <DetailCard title="이 컴퓨터의 앱">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        <span className="min-w-0 flex-1 basis-40">
          <span className="font-medium">dodok</span>
          {machine.info && <span className="text-xs text-ui-muted"> {machine.info.appVersion}</span>}
        </span>
        {cannotOpen(machine) ? (
          <span className="text-ui-muted">{whereAppSettings(machine.info)}</span>
        ) : (
          <Button size="sm" color="neutral" onClick={() => openAppSettings(machine.info)}>
            앱 설정 열기
          </Button>
        )}
      </div>
    </DetailCard>
  );
}
