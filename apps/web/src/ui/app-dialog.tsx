import { Dialog, type DialogProps } from "@develma/ui";
import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { Closed } from "./closed";
import { FocusFirst } from "./app-dialog-focus";
import { focusBack } from "./focusBack";

/**
 * 창이 닫힌 뒤 한 번 `run` 을 부른다. ui 는 닫을 때 `returnFocusRef` 를 읽어 곧바로 `focus()` 를 부르므로(스크롤까지 한다), 읽는 순간
 * 앱의 규칙으로 먼저 옮기고 빈 값을 준다. 바깥 창이 초점을 먼저 가져가면 ui 가 그 자리를 읽지 않아 `Closed` 가 대신 부른다
 */
function useClosed(run: () => void): { ref: RefObject<HTMLElement | null>; fallback: () => void } {
  const latest = useRef(run);
  useLayoutEffect(() => {
    latest.current = run;
  });
  const [closed] = useState(() => {
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      latest.current();
      // 다음에 다시 열렸을 때를 위해
      setTimeout(() => {
        done = false;
      }, 0);
    };
    return {
      ref: {
        get current() {
          once();
          return null;
        },
      },
      fallback: once,
    };
  });
  return closed;
}

/**
 * 이 앱의 대화상자 — ui 의 `Dialog` 에 앱이 늘 같이 쓰는 것을 묶는다: 제목 아래 설명(`aria-describedby`), 바깥 누르기로 닫기,
 * 진행 중에는 어느 길로도 닫히지 않기(`busy`), 메시지 목록을 끌고 가지 않는 초점 되돌리기(`returnFocus`).
 * 폼의 단추 줄은 본문 끝에 `DialogActions` 로 둔다
 */
export function AppDialog({
  open,
  onOpenChange,
  description,
  describedBy,
  busy = false,
  returnFocus,
  onClosed,
  size = "lg",
  isDismissable = true,
  initialFocus,
  children,
  ...props
}: Omit<
  DialogProps,
  "isOpen" | "children" | "footer" | "onRequestClose" | "returnFocusRef" | "aria-describedby"
> & {
  open?: boolean;
  description?: ReactNode;
  /** `description` 대신 본문 안의 설명 요소를 가리킨다 */
  describedBy?: string;
  busy?: boolean;
  /** 트리거 없이 연 창이 닫힌 뒤 초점이 갈 곳 */
  returnFocus?: RefObject<HTMLElement | null> | undefined;
  /** 창이 사라진 뒤 — 초점을 어디로 줄지 부르는 쪽이 정한다. 아무 데도 주지 않으면 연 자리로 돌아간다 */
  onClosed?: () => void;
  /** 처음 초점을 줄 곳. 없으면 본문의 첫 칸 */
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const descriptionId = useId();
  const closed = useClosed(() => {
    if (onClosed) onClosed();
    else if (returnFocus?.current?.isConnected) focusBack(returnFocus.current);
  });
  return (
    <Dialog
      {...props}
      isOpen={open}
      onOpenChange={onOpenChange}
      size={size}
      isDismissable={isDismissable}
      onRequestClose={() => !busy}
      returnFocusRef={closed.ref}
      {...(description === undefined && !describedBy
        ? {}
        : { "aria-describedby": describedBy ?? descriptionId })}
    >
      {description !== undefined && (
        <div id={descriptionId} className="mb-4 text-sm text-ui-muted">
          {description}
        </div>
      )}
      {children}
      <FocusFirst target={initialFocus} />
      <Closed run={closed.fallback} />
    </Dialog>
  );
}

/** 대화상자의 단추 줄 — 폼 안에 두어 제출 단추가 그 폼의 것이 되게 한다 */
export function DialogActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap justify-end gap-2 pt-1">{children}</div>;
}
