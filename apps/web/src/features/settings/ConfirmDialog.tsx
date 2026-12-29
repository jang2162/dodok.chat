import { ConfirmDialog as UiConfirmDialog } from "@develma/ui";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { useFocusBackRef } from "@/ui/focusBack";

/**
 * 확인 대화상자(제어형) — ui 의 것에 이 앱의 뮤테이션 꼴(`pending`·`error` 를 부르는 쪽이 쥔다)을 잇는다. 진행 중에는 닫히지 않는다.
 * 여는 버튼이 트리거가 아니라(제어형) 초점을 되돌릴 곳을 `returnFocus` 로 받는다. 그 버튼이 사라졌으면(제거 성공) 아무것도 하지 않고,
 * 부르는 쪽이 다른 자리로 옮긴다.
 *
 * `escalated` 는 한 번 더 확인하는 단계다. 첫 확인의 두 번째 클릭(더블클릭)·두 번째 Enter·키 반복이 이 단계의 확인으로 번지지 않게,
 * 창을 새로 세워 초점을 취소로 옮기고 확인 버튼은 `ESCALATED_ARM_MS` 동안 누를 수 없게 둔다.
 *
 * `error` 는 확인이 폼 오류(409·400 — 전역 토스트가 빼는 것)로 실패했을 때 대화상자 안에 보일 문구다
 */
type ConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  pendingLabel?: string;
  pending?: boolean;
  destructive?: boolean;
  returnFocus?: RefObject<HTMLElement | null>;
  escalated?: boolean;
  /** 아직 확인할 수 없다(적을 것이 남았다, 보일 것을 받는 중이다) */
  blocked?: boolean;
  error?: string | undefined;
  onConfirm: () => void;
  /** 설명 아래에 더 보일 것(열리는 항목의 목록 등) */
  children?: ReactNode;
};

export function ConfirmDialog(props: ConfirmDialogProps) {
  return <Step key={props.escalated ? "escalated" : "first"} {...props} />;
}

/** 한 번 더 확인하는 단계의 확인 버튼이 나타난 뒤 누를 수 없는 시간 — 더블클릭 간격(OS 기본 500 ms 안팎)보다 길게 */
const ESCALATED_ARM_MS = 600;

function Step({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  pendingLabel,
  pending = false,
  destructive = false,
  returnFocus,
  escalated = false,
  blocked = false,
  error,
  onConfirm,
  children,
}: ConfirmDialogProps) {
  const [armed, setArmed] = useState(!escalated);
  useEffect(() => {
    if (armed) return;
    const timer = setTimeout(() => setArmed(true), ESCALATED_ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);

  // ui 의 창은 `onConfirm` 이 돌려준 약속이 끝날 때까지 두 번째 누름과 닫기를 막고, 끝나면 스스로 닫는다. 이 앱은 성공한 쪽이 직접
  // 닫고 실패하면 연 채로 둔다 — 그래서 `pending` 이 내려가면 약속만 끝내고, 이어서 오는 닫기는 버린다. 누른 뒤 한 틱이 지나도
  // 진행 중이 아니면(진행 없이 닫는 확인, 그려지기 전에 실패한 요청) 그때 끝낸다
  const settle = useRef<() => void>(undefined);
  const settled = useRef(false);
  const pendingNow = useRef(pending);
  const finish = () => {
    if (pendingNow.current || !settle.current) return;
    settled.current = true;
    settle.current();
    settle.current = undefined;
  };
  useEffect(() => {
    pendingNow.current = pending;
    if (!pending) finish();
  }, [pending]);

  // 성공해서 앱이 먼저 닫으면 ui 는 닫기를 다시 알리지 않는다 — 버릴 것이 남아 다음에 연 창의 첫 「취소」를 삼키지 않게
  useEffect(() => {
    settled.current = false;
  }, [open]);

  const returnTo = useFocusBackRef(returnFocus);
  return (
    <UiConfirmDialog
      isOpen={open}
      onOpenChange={(next) => {
        if (settled.current) settled.current = false;
        else onOpenChange(next);
      }}
      tone={destructive ? "danger" : "default"}
      title={title}
      description={description}
      confirmLabel={pending && pendingLabel ? pendingLabel : confirmLabel}
      isConfirmDisabled={!armed || blocked}
      returnFocusRef={returnTo}
      onConfirm={() => {
        settled.current = false;
        const done = new Promise<void>((resolve) => (settle.current = resolve));
        onConfirm();
        setTimeout(finish, 0);
        return done;
      }}
    >
      {children}
      {error !== undefined && (
        <p role="alert" className="text-ui-danger-text">
          {error}
        </p>
      )}
    </UiConfirmDialog>
  );
}
