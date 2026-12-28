import { Button as AriaButton } from "react-aria-components";
import { Button, IconButton, TextInput } from "@develma/ui";
import { type CloseBlocked, type Conversation, ConversationTitle as TitleSchema } from "@dodok/shared";
import { CircleSlashIcon } from "lucide-react";
import { type FormEvent, type ReactElement, type RefObject, useRef, useState } from "react";
import { formError } from "@/api/formErrors";
import { useChannelArchived } from "@/features/channels/archived";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { Field } from "@/ui/field";

import { CloseSubsessionDialog } from "./CloseSubsessionDialog";
import { openSubsessionsOf, usePatchConversation } from "./mutations";
import { useConversationPermissions } from "./permissions";
import { useConversationView } from "./queries";
import { useCloseSession } from "./useCloseSession";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/** 새 세션 창의 머리 — 첫 보내기가 세션을 만들기 전이다(채널 세션 스펙 결정 7) */
export const NEW_SESSION_TITLE = "새 세션";

/**
 * 세션 머리의 지금 세션 제목(채널 세션 스펙 「웹」 장). 바꿀 권한이 있으면(만든 사람·세션 관리자·admin 이상) 제목이 「이름 바꾸기」
 * 대화상자를 여는 버튼이고, 없으면 글자일 뿐이다(보관한 채널도 — 서버가 409). 닫힌 세션은 「닫힘」 표를 단다. 아직 못 받았으면 아무것도
 * 그리지 않는다
 */
export function ConversationTitle({
  channelId,
  conversationId,
}: {
  channelId: string;
  conversationId: string;
}) {
  const conversation = useConversationView(conversationId).data;
  const { canManage } = useConversationPermissions(channelId);
  const archived = useChannelArchived();
  if (conversationId === NEW_CONVERSATION)
    return <span className="truncate text-ui-muted">{NEW_SESSION_TITLE}</span>;
  if (!conversation) return null;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {canManage(conversation) && !archived ? (
        <RenameTitle key={conversation.id} conversation={conversation} />
      ) : (
        <span data-testid="conversation-title" className="truncate">
          {conversation.title}
        </span>
      )}
      {conversation.closedAt !== undefined && (
        <span className="shrink-0 rounded-ui-sm bg-ui-sunken px-1.5 py-0.5 text-xs font-normal text-ui-muted">
          닫힘
        </span>
      )}
    </span>
  );
}

/** 제목 버튼 + 「이름 바꾸기」 대화상자. 트리거라 닫으면 ui 가 초점을 제목 버튼으로 돌려준다 */
function RenameTitle({ conversation }: { conversation: Conversation }) {
  const [open, setOpen] = useState(false);
  return (
    <RenameDialog
      conversation={conversation}
      open={open}
      onOpenChange={setOpen}
      trigger={
        <AriaButton
          render={(props) => <button {...props} title="세션 이름 바꾸기" />}
          data-testid="conversation-title"
          className="min-w-0 truncate rounded-ui-sm text-left hover:underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
        >
          {conversation.title}
        </AriaButton>
      }
    />
  );
}

/** 「세션 이름 바꾸기」 — 머리의 제목 버튼(`trigger`)과 세션 목록 줄의 메뉴(`returnFocus`)가 함께 쓴다 */
export function RenameDialog({
  conversation,
  open,
  onOpenChange: setOpen,
  trigger,
  returnFocus,
}: {
  conversation: Conversation;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: ReactElement;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const [draft, setDraft] = useState(conversation.title);
  const [error, setError] = useState<string>();
  const patch = usePatchConversation(conversation.id);

  // 열 때마다 지금 제목으로 채운다
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setDraft(conversation.title);
      setError(undefined);
    }
  }
  function change(next: boolean) {
    if (!next && patch.isPending) return;
    setOpen(next);
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (patch.isPending) return;
    const parsed = TitleSchema.safeParse(draft);
    if (!parsed.success) {
      setError("제목은 1~80자로 입력하세요");
      return;
    }
    if (parsed.data === conversation.title) {
      setOpen(false);
      return;
    }
    patch.mutate(
      { title: parsed.data },
      { onSuccess: () => setOpen(false), onError: (err) => setError(formError(err)) },
    );
  }

  return (
    <AppDialog
      open={open}
      onOpenChange={change}
      {...(trigger ? { trigger } : {})}
      returnFocus={returnFocus}
      title="세션 이름 바꾸기"
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <Field label="세션 제목" errorMessage={error} isInvalid={error !== undefined}>
          <TextInput
            value={draft}
            maxLength={80}
            autoFocus
            onChange={(e) => {
              setDraft(e.target.value);
              setError(undefined);
            }}
          />
        </Field>
        <DialogActions>
          <Button color="neutral" disabled={patch.isPending} onClick={() => change(false)}>
            취소
          </Button>
          <Button type="submit" disabled={patch.isPending}>
            {patch.isPending ? "저장하는 중…" : "저장"}
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}

/**
 * 머리의 「세션 닫기」 — 바꿀 권한이 있고 열린 세션일 때만(보관한 채널은 아니다). 멈출 일이 없으면 바로 닫고 「되돌리기」, 있으면 한 번
 * 묻는다(`useCloseNow`). 닫히면 이 단추와 대화상자가 함께 사라진다 — 초점은 작성기 자리의 안내(`ClosedNotice`)가 받는다
 */
export function CloseConversationButton({
  channelId,
  conversationId,
}: {
  channelId: string;
  conversationId: string;
}) {
  const canClose = useCanCloseConversation(channelId, conversationId);
  const opener = useRef<HTMLButtonElement>(null);
  const { close, dialog } = useCloseSession(conversationId, canClose, opener);
  if (!canClose) return null;
  return (
    <>
      <IconButton label="세션 닫기" size="sm" icon={<CircleSlashIcon />} ref={opener} onClick={close} />
      <CloseConversationDialog {...dialog} />
    </>
  );
}

/** 「세션 닫기」를 보일 때인가 — 바꿀 권한이 있고 열린 세션이고 보관한 채널이 아니다(좁은 화면 「더 보기」도 같은 판정) */
export function useCanCloseConversation(channelId: string, conversationId: string): boolean {
  const conversation = useConversationView(conversationId).data;
  const { canManage } = useConversationPermissions(channelId);
  const archived = useChannelArchived();
  return Boolean(conversation && conversation.closedAt === undefined && !archived && canManage(conversation));
}

/** 「세션 닫기」 확인 — 바로 닫지 못한 까닭(`blocked`)을 보이고 묻는다. 머리 단추·좁은 화면 「더 보기」·세션 목록이 함께 쓴다. 여는 자리가 트리거가 아니라 `returnFocus` 로 초점을 돌려준다 */
export function CloseConversationDialog(props: CloseConversationDialogProps) {
  // 세션마다 새로 세운다 — 앞 세션의 「닫는 중…」·오류·「함께 닫기」가 다음 세션의 창에 남지 않게
  return <CloseConversationConfirm key={props.conversationId} {...props} />;
}

type CloseConversationDialogProps = {
  conversationId: string;
  blocked: CloseBlocked;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLElement | null>;
  onClosed?: () => void;
};

function CloseConversationConfirm({
  conversationId,
  blocked,
  open,
  onOpenChange,
  returnFocus,
  onClosed,
}: CloseConversationDialogProps) {
  const conversation = useConversationView(conversationId).data;
  const patch = usePatchConversation(conversationId);
  // 함께 닫을 열린 서브세션 수 — 여는 쪽이 알려 주거나, 묻는 사이 열려 409 를 받았다
  const [cascade, setCascade] = useState(blocked.openSubsessions);
  // 그 밖의 폼 오류(열린 서브세션 수 없는 409, 「함께 닫기」의 409) — 대화상자 안에 보인다(CloseSubsessionDialog 와 같다)
  const [error, setError] = useState<string>();
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setCascade(blocked.openSubsessions);
      setError(undefined);
    }
  }
  if (!conversation) return null;
  // 서브세션은 결과를 받아 닫는다(서브세션 스펙 「닫기와 결과」) — 같은 자리(머리·「더 보기」)에서 결과 대화상자를 연다
  if (conversation.subsession)
    return (
      <CloseSubsessionDialog
        conversation={conversation}
        open={open}
        onOpenChange={onOpenChange}
        returnFocus={returnFocus}
        {...(onClosed ? { onClosed } : {})}
      />
    );
  // 막힌 까닭을 모르면(묻는 사이 서브세션이 사라졌다 등) 멈추는 일을 알린다
  const stops = blocked.working === true || cascade === undefined;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`‘${conversation.title}’ 세션을 닫을까요?`}
      description={[
        stops ? "진행 중인 실행이 중지됩니다." : undefined,
        cascade === undefined ? undefined : `열린 서브세션 ${cascade}개도 결과 없이 함께 닫힙니다.`,
      ]
        .filter(Boolean)
        .join(" ")}
      confirmLabel={cascade === undefined ? "세션 닫기" : "함께 닫기"}
      pendingLabel="닫는 중…"
      pending={patch.isPending}
      returnFocus={returnFocus}
      escalated={cascade !== undefined}
      error={error}
      onConfirm={() => {
        setError(undefined);
        patch.mutate(
          { closed: true, ...(cascade === undefined ? {} : { cascade: true }) },
          {
            onSuccess: () => {
              onOpenChange(false);
              onClosed?.();
            },
            // 열린 서브세션이 있다(서브세션 스펙 「부모 세션이 닫히거나」) — 한 번 더 확인하고 cascade 로 다시 보낸다
            onError: (err) => {
              const n = openSubsessionsOf(err);
              if (n !== undefined && cascade === undefined) setCascade(n);
              else setError(formError(err));
            },
          },
        );
      }}
    />
  );
}
