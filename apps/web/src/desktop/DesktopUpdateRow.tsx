import { Button } from "@develma/ui";
import { ArrowUpCircleIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useMachineInfo } from "@/features/desktop-runner/firstRun";
import { toast } from "@/ui/toast";
import { openAppSettings, trayName } from "./AppSettings";
import { desktopInvoke, isDesktop, onDesktopEvent } from "./bridge";
import { DESKTOP_EVENT, type UpdateState } from "./commands";

/** 앱이 지금은 묻지 않는다 — 방금 「나중에」를 골랐거나, 다시 확인하는 중이다. 앱 설정 창을 열 수 없는 옛 앱에서만 보인다 */
const notNowText = (where: string) => `지금은 여기서 업데이트할 수 없습니다. ${where}에서 설치하세요.`;

/** 앱이 보낸 값 — 모르는 모양이면 없는 것으로 본다 */
function stateOf(value: unknown): UpdateState | null {
  const v = value as Partial<UpdateState> | null | undefined;
  return typeof v?.version === "string" && typeof v.ready === "boolean"
    ? { version: v.version, ready: v.ready }
    : null;
}

/** 데스크톱 앱의 새 버전. 브라우저이거나 이 명령을 모르는 옛 앱이면 늘 null */
function useDesktopUpdate(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!isDesktop()) return;
    let live = true;
    let heard = false;
    const off = onDesktopEvent(DESKTOP_EVENT.updateChanged, (payload) => {
      heard = true;
      setState(stateOf(payload));
    });
    // 묻는 사이 온 이벤트가 더 새것이다
    desktopInvoke("update_state").then(
      (value) => live && !heard && setState(stateOf(value)),
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, []);
  return state;
}

/**
 * 사이드바 맨 아래의 「새 버전」 줄 — 데스크톱 앱 안에서만. 「업데이트」는 앱에게 물어봐 달라고만 한다: 앱이 네이티브 창으로 묻고, 사람이 거기서
 * 눌러야 설치한다. 앱이 아직 받아 두지 않았으면(Linux, 받기 실패) 앱 설정 창에서 하게 한다
 */
export function DesktopUpdateRow() {
  const update = useDesktopUpdate();
  const { info } = useMachineInfo();
  if (!update) return null;
  const notNow = () => {
    if (info?.openSettings) openAppSettings(info);
    else toast.info(notNowText(trayName(info)), { id: "desktop-update" });
  };
  return (
    <div
      data-testid="desktop-update"
      className="flex min-h-11 shrink-0 items-center gap-2 border-t py-1.5 pr-2 pl-4 text-sm"
    >
      <ArrowUpCircleIcon aria-hidden className="size-4 shrink-0 text-ui-muted" />
      {/* 시험 버전의 번호는 길다 — 끝의 몇 번째인지가 잘리지 않게 줄을 나눈다 */}
      <span className="flex min-w-0 flex-1 flex-col">
        <span>새 버전</span>
        <span className="text-xs break-all text-ui-muted">{update.version}</span>
      </span>
      {update.ready ? (
        <Button
          size="sm"
          color="neutral"
          aria-label={`업데이트 ${update.version}`}
          onClick={() =>
            void desktopInvoke("update_ask").then((open) => {
              if (!open) notNow();
            }, notNow)
          }
        >
          업데이트
        </Button>
      ) : info?.openSettings ? (
        <Button size="sm" color="neutral" onClick={() => openAppSettings(info)}>
          앱 설정 열기
        </Button>
      ) : (
        <span className="shrink-0 text-xs text-ui-muted">{trayName(info)}에서 설치</span>
      )}
    </div>
  );
}
