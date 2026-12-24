import { Button } from "@develma/ui";
import { useEffect, useRef } from "react";
import { CopyBlock } from "@/features/setup/sections";
import { useLeaveGuard } from "@/hooks/useLeaveGuard";
import { DialogActions } from "@/ui/app-dialog";

/** 원문을 한 번만 보이는 창의 설명 */
export const ONCE = "닫으면 다시 볼 수 없습니다.";

/**
 * 발급한 링크(초대·재설정)를 한 번 보이는 대화상자 본문 — 설정 마법사의 브리지 토큰 대화상자(`IssueTokenDialog`)와 같은 꼴.
 * 링크는 부르는 쪽 컴포넌트 상태에만 있고 「복사했습니다」(`onDone`)로 버린다. 390px 에서도 잘리지 않게 아무 글자 사이에서나
 * 줄을 바꾼다(`CopyBlock wrap`). 제목과 설명(`ONCE`)은 부르는 쪽 창이 단다. 보이는 동안 페이지를 떠나면 한 번 더 묻는다(`useLeaveGuard`) — 이 본문이 사라지면 막아 둔
 * 이동을 이어서 보낸다. 자동화의 웹훅 주소도 같은 본문을 쓴다(`noun` 「주소」 — 자동화 `WebhookUrlOnce`)
 */
export function IssuedLink({
  url,
  onDone,
  noun = "링크",
}: {
  url: string;
  onDone: () => void;
  /** 원문을 부르는 말 — 「링크」·「주소」 둘 다 받침이 없어 뒤 조사(는·를)가 같다 */
  noun?: "링크" | "주소";
}) {
  const leave = useLeaveGuard(true);
  const stayRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (leave.status === "blocked") stayRef.current?.focus();
  }, [leave.status]);

  return (
    <div className="grid min-w-0 gap-4">
      <CopyBlock text={url} label={`${noun} 복사`} wrap />
      {leave.status === "blocked" && (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-ui border border-ui-danger-text bg-ui-danger-soft p-3 text-sm"
        >
          <p className="font-medium">이 페이지를 떠나면 {noun}를 다시 볼 수 없습니다.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" color="neutral" ref={stayRef} onClick={leave.reset}>
              머무르기
            </Button>
            <Button size="sm" color="danger" onClick={onDone}>
              {noun}를 버리고 떠나기
            </Button>
          </div>
        </div>
      )}
      <DialogActions>
        <Button onClick={onDone}>복사했습니다</Button>
      </DialogActions>
    </div>
  );
}
