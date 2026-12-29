import type { CloseBlocked, Conversation } from "@dodok/shared";
import { type RefObject, useCallback, useRef, useState } from "react";
import { formError } from "@/api/formErrors";
import { useOpenFor } from "@/hooks/useOpenFor";
import { toast } from "@/ui/toast";
import { closeBlockedOf, usePatchAnyConversation } from "./mutations";
import { useConversationView } from "./queries";

/**
 * 바로 닫기와 다시 열기. 멈출 일이 없으면 묻지 않고 닫고 「되돌리기」를 보인다. 도는 일이나 열린 서브세션이 있으면 닫지 않고 `ask` 를
 * 부른다 — 되돌려도 멈춘 실행과 함께 닫힌 서브세션은 돌아오지 않는다. 가르는 것은 서버다(`ifIdle`): 화면이 아는 것은 낡았을 수 있다.
 * 서브세션은 결과를 적고 닫으므로 늘 `ask`. 닫지 못했으면 `onFailed` 에 까닭을 준다 — 없으면 알림으로 보인다.
 * 「다시 열기」의 권한은 닫기와 같다(서버 authorizeConversationManage) — 닫은 사람은 되돌릴 수 있다
 */
export function useCloseNow() {
  const { mutateAsync } = usePatchAnyConversation();
  const sending = useRef(new Set<string>());
  /** 끝나면 참. 실패는 전역 토스트가, 전역이 빼는 409·400 은 여기서 알린다 */
  const reopen = useCallback(
    (id: string): Promise<boolean> =>
      mutateAsync({ id, closed: false }).then(
        () => true,
        (err) => {
          const text = formError(err);
          if (text !== undefined) toast.error(text);
          return false;
        },
      ),
    [mutateAsync],
  );
  const closeNow = useCallback(
    (
      conversation: Conversation,
      ask: (blocked: CloseBlocked) => void,
      onClosed?: () => void,
      onFailed?: (e: unknown) => void,
    ) => {
      const { id, title } = conversation;
      if (conversation.subsession) return ask({});
      if (sending.current.has(id)) return onFailed?.(undefined);
      sending.current.add(id);
      mutateAsync({ id, closed: true, ifIdle: true })
        .then(
          () => {
            onClosed?.();
            toast.undo(`‘${title}’ 세션을 닫았습니다`, () => void reopen(id));
          },
          (err) => {
            const blocked = closeBlockedOf(err);
            const text = formError(err);
            if (blocked) ask(blocked);
            else if (onFailed) onFailed(err);
            else if (text !== undefined) toast.error(text);
          },
        )
        .finally(() => sending.current.delete(id));
    },
    [mutateAsync, reopen],
  );
  return { closeNow, reopen };
}

/** 머리의 「세션 닫기」 — `close` 를 단추·메뉴 줄에, `dialog` 를 `CloseConversationDialog` 에 준다 */
export function useCloseSession(
  conversationId: string,
  available: boolean,
  returnFocus: RefObject<HTMLElement | null>,
) {
  const conversation = useConversationView(conversationId).data;
  const { closeNow } = useCloseNow();
  const [open, onOpenChange] = useOpenFor(conversationId, available);
  const [blocked, setBlocked] = useState<CloseBlocked>({});
  return {
    close: () => {
      if (!conversation) return;
      closeNow(conversation, (why) => {
        setBlocked(why);
        onOpenChange(true);
      });
    },
    dialog: { conversationId, blocked, open, onOpenChange, returnFocus },
  };
}
