import type { CloseBlocked, Conversation } from "@dodok/shared";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { useOpenFor } from "@/hooks/useOpenFor";
import { CloseConversationDialog, RenameDialog } from "./ConversationTitle";
import { useCloseNow } from "./useCloseSession";

/** 세션 목록의 줄이 부르는 동작 — 늘 같은 값이라 줄의 `memo` 를 깨지 않는다. `from` 은 창을 닫으면 초점이 돌아갈 단추 */
export type SessionActions = {
  close: (conversation: Conversation, from: HTMLElement | null) => void;
  reopen: (conversation: Conversation) => void;
  rename: (conversation: Conversation, from: HTMLElement | null) => void;
};

type Asked = { conversation: Conversation; blocked: CloseBlocked; key: number; onGone?: () => void };

/**
 * 세션 목록의 닫기·다시 열기·이름 바꾸기. 창은 줄이 아니라 목록이 하나씩 쥔다 — 닫힌 줄은 곧바로 사라지고, 줄이 수백이어도 창은 둘이다.
 * 줄이 목록에서 빠질 일이면 누른 때 `leaving` 을 부르고, 그것이 준 것을 빠진 뒤에 불러 초점을 옮긴다. 보던 세션을 옮기면(`currentId`) 창은 닫힌다
 */
export function useSessionActions(
  currentId: string,
  leaving: (id: string) => () => void,
): { actions: SessionActions; dialogs: ReactNode } {
  const { closeNow, reopen } = useCloseNow();
  const [asked, setAsked] = useState<Asked>();
  const [renaming, setRenaming] = useState<Asked>();
  const [closeOpen, setCloseOpen] = useOpenFor(currentId);
  const [renameOpen, setRenameOpen] = useOpenFor(currentId);
  const from = useRef<HTMLElement | null>(null);
  const count = useRef(0);
  const latest = useRef({ leaving, setCloseOpen, setRenameOpen });
  latest.current = { leaving, setCloseOpen, setRenameOpen };
  const target = useCallback(
    (conversation: Conversation, blocked: CloseBlocked = {}, onGone?: () => void): Asked => ({
      conversation,
      blocked,
      key: ++count.current,
      ...(onGone ? { onGone } : {}),
    }),
    [],
  );
  const actions = useMemo<SessionActions>(
    () => ({
      close: (conversation, el) => {
        from.current = el;
        // 묻는 답이 오기 전에 다른 세션으로 옮겼으면 그때의 열기는 버려진다(`useOpenFor`)
        const { setCloseOpen: openNow, leaving: leave } = latest.current;
        const onGone = leave(conversation.id);
        closeNow(
          conversation,
          (blocked) => {
            // 닫힌 서브세션의 줄은 그대로 남는다
            setAsked(target(conversation, blocked, conversation.subsession ? undefined : onGone));
            openNow(true);
          },
          onGone,
        );
      },
      reopen: ({ id, subsession }) => {
        const onGone = latest.current.leaving(id);
        void reopen(id).then((done) => done && !subsession && onGone());
      },
      rename: (conversation, el) => {
        from.current = el;
        setRenaming(target(conversation));
        latest.current.setRenameOpen(true);
      },
    }),
    [closeNow, reopen, target],
  );
  return {
    actions,
    dialogs: (
      <>
        {asked && (
          <CloseConversationDialog
            key={asked.key}
            conversationId={asked.conversation.id}
            blocked={asked.blocked}
            open={closeOpen}
            onOpenChange={setCloseOpen}
            returnFocus={from}
            {...(asked.onGone ? { onClosed: asked.onGone } : {})}
          />
        )}
        {renaming && (
          <RenameDialog
            key={`rename:${renaming.key}`}
            conversation={renaming.conversation}
            open={renameOpen}
            onOpenChange={setRenameOpen}
            returnFocus={from}
          />
        )}
      </>
    ),
  };
}
