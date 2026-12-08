import { EyeOffIcon } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { Button } from "@/ui/button";

// 「목록에서 지우기」(비활성 항목 숨김 스펙 4.4) — 비활성 줄마다 아이콘 단추, 묶음 머리에 「모두 지우기」. 한 건은 확인 없이(채널만 예외 —
// 부르는 쪽이 `confirm` 을 준다), 모두 지우기는 늘 확인. 기록은 서버에 남는다

/** 「모두 지우기」 확인 문구 — 채널은 부르는 쪽이 자기 문구를 준다 */
export const hideAllDescription = (count: number) => `비활성 ${count}개를 목록에서 지웁니다. 기록은 남습니다`;

type Confirm = { title: string; description: string };

/** 줄 하나의 「지우기」 — 접근 이름은 「<이름> 목록에서 지우기」. `confirm` 을 주면 확인을 거친다 */
export function HideButton({
  name,
  onHide,
  pending = false,
  confirm,
  buttonRef,
}: {
  name: string;
  onHide: () => void;
  pending?: boolean;
  confirm?: Confirm;
  buttonRef?: (el: HTMLButtonElement | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const own = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        title="목록에서 지우기"
        aria-label={`${name} 목록에서 지우기`}
        disabled={pending}
        ref={(el) => {
          own.current = el;
          buttonRef?.(el);
        }}
        onClick={() => (confirm ? setOpen(true) : onHide())}
      >
        <EyeOffIcon aria-hidden />
      </Button>
      {confirm && (
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title={confirm.title}
          description={confirm.description}
          confirmLabel="지우기"
          pendingLabel="지우는 중…"
          pending={pending}
          destructive
          returnFocus={own}
          onConfirm={() => {
            onHide();
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

/** 묶음 머리의 「모두 지우기」 — 늘 확인한다 */
export function HideAllButton({
  count,
  onHideAll,
  pending = false,
  confirm,
  buttonRef,
}: {
  count: number;
  onHideAll: () => void;
  pending?: boolean;
  confirm?: Confirm;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const own = useRef<HTMLButtonElement | null>(null);
  const ref = buttonRef ?? own;
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="text-muted-foreground"
        ref={ref}
        disabled={pending}
        onClick={() => setOpen(true)}
      >
        모두 지우기
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={confirm?.title ?? "모두 지울까요?"}
        description={confirm?.description ?? hideAllDescription(count)}
        confirmLabel="모두 지우기"
        pendingLabel="지우는 중…"
        pending={pending}
        destructive
        returnFocus={ref}
        onConfirm={() => {
          onHideAll();
          setOpen(false);
        }}
      />
    </>
  );
}

/**
 * 지운 줄이 빠진 뒤 초점 — 옆 줄(다음, 없으면 앞)의 「지우기」, 없으면 `fallback`(묶음 머리). 줄은 다시 그린 뒤에야 빠지므로 그린 다음에
 * 옮긴다. `register(id)` 를 각 줄의 「지우기」 ref 로 준다
 */
export function useHideFocus(fallback: () => HTMLElement | null | undefined) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const [target, setTarget] = useState<{ next: string | undefined } | null>(null);
  const register = useCallback(
    (id: string) => (el: HTMLButtonElement | null) => {
      if (el) buttons.current.set(id, el);
      else buttons.current.delete(id);
    },
    [],
  );
  /** 지우기 성공 뒤 부른다 — ids 는 지우기 전 그 묶음의 줄 차례 */
  const moveAfter = useCallback((id: string, ids: readonly string[]) => {
    const at = ids.indexOf(id);
    setTarget({ next: ids[at + 1] ?? (at > 0 ? ids[at - 1] : undefined) });
  }, []);
  /** 묶음째 지웠을 때 — 묶음 머리(없으면 fallback)로 */
  const moveToHead = useCallback(() => setTarget({ next: undefined }), []);
  useEffect(() => {
    if (!target) return;
    const el = (target.next && buttons.current.get(target.next)) || fallback();
    el?.focus();
    setTarget(null);
  });
  return { register, moveAfter, moveToHead };
}
