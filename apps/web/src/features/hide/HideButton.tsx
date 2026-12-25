import { Button, IconButton } from "@develma/ui";
import { EyeOffIcon } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";

// 「목록에서 제거」(비활성 항목 숨김 스펙 4.4) — 비활성 줄마다 아이콘 단추, 묶음 머리에 「모두 제거」. 한 건은 확인 없이(채널만 예외 —
// 부르는 쪽이 `confirm` 을 준다), 모두 지우기는 늘 확인. 기록은 서버에 남는다

/** 「모두 제거」 확인 문구 — 채널은 부르는 쪽이 자기 문구를 준다 */
export const hideAllDescription = (count: number) => `${count}개를 목록에서 제거합니다. 기록은 남습니다.`;

/** `verb` 는 되돌릴 수 없는 채널만 「삭제」 */
type Confirm = { title: string; description: string; verb?: "삭제" };

/** 줄 하나의 「제거」 — 접근 이름은 「<이름> 목록에서 지우기」. `confirm` 을 주면 확인을 거친다 */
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
      <IconButton
        label={confirm?.verb ? `${name} ${confirm.verb}` : `${name} 목록에서 제거`}
        tooltip={confirm?.verb ?? "목록에서 제거"}
        size="sm"
        icon={<EyeOffIcon aria-hidden />}
        disabled={pending}
        ref={(el) => {
          own.current = el;
          buttonRef?.(el);
        }}
        onClick={() => (confirm ? setOpen(true) : onHide())}
      />
      {confirm && (
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title={confirm.title}
          description={confirm.description}
          confirmLabel={confirm.verb ?? "제거"}
          pendingLabel={`${confirm.verb ?? "제거"}하는 중…`}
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

/** 묶음 머리의 「모두 제거」 — 늘 확인한다 */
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
        size="sm"
        color="neutral"
        buttonStyle="plain"
        ref={ref}
        disabled={pending}
        onClick={() => setOpen(true)}
      >
        모두 {confirm?.verb ?? "제거"}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={confirm?.title ?? "모두 제거할까요?"}
        description={confirm?.description ?? hideAllDescription(count)}
        confirmLabel={`모두 ${confirm?.verb ?? "제거"}`}
        pendingLabel={`${confirm?.verb ?? "제거"}하는 중…`}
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
 * 지운 줄이 빠진 뒤 초점 — 옆 줄(다음, 없으면 앞)의 「제거」, 없으면 `fallbacks` 가운데 아직 문서에 붙은 첫 것(묶음 머리, 묶음째
 * 사라졌으면 그 바깥 자리). 캐시에서 줄을 빼는 알림은 한 박자 늦게 그려지므로, 지운 줄의 「제거」가 아직 붙어 있으면 기다렸다가
 * 빠진 뒤에 옮긴다 — 먼저 옮기면 곧 함께 사라질 묶음 머리로 가 초점이 body 로 떨어진다. 마지막 줄이 빠져 이 훅을 쓴 묶음째 사라지면
 * 효과가 더 돌지 않으므로, 언마운트 때 남은 요청을 다음 틱의 `fallbacks`(묶음 바깥 자리)로 넘긴다. `register(id)` 를 각 줄의 「제거」
 * ref 로 준다
 */
export function useHideFocus(...fallbacks: Array<() => HTMLElement | null | undefined>) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const [target, setTarget] = useState<{ next: string | undefined; gone: readonly string[] } | null>(null);
  // 요청한 그 자리에서 켠다 — 줄이 빠지는 것과 같은 렌더에서 묶음째 언마운트되면 이 훅은 다시 그려지지 않는다
  const pending = useRef(false);
  const latest = useRef(fallbacks);
  latest.current = fallbacks;
  useEffect(
    () => () => {
      if (!pending.current) return;
      const outside = latest.current;
      setTimeout(() =>
        outside
          .map((f) => f())
          .find((c) => c?.isConnected)
          ?.focus(),
      );
    },
    [],
  );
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
    pending.current = true;
    setTarget({ next: ids[at + 1] ?? (at > 0 ? ids[at - 1] : undefined), gone: [id] });
  }, []);
  /** 묶음째 지웠을 때 — 묶음 머리(없으면 그 바깥)로. ids 는 지운 줄들 */
  const moveToHead = useCallback((ids: readonly string[] = []) => {
    pending.current = true;
    setTarget({ next: undefined, gone: ids });
  }, []);
  useEffect(() => {
    if (!target) return;
    if (target.gone.some((id) => buttons.current.get(id)?.isConnected)) return;
    const next = target.next ? buttons.current.get(target.next) : undefined;
    const el = next?.isConnected ? next : fallbacks.map((f) => f()).find((c) => c?.isConnected);
    el?.focus();
    pending.current = false;
    setTarget(null);
  });
  return { register, moveAfter, moveToHead };
}
