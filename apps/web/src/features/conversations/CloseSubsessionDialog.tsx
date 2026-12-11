import { type Conversation, SUBSESSION_RESULT_MAX } from "@dodok/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type RefObject, useEffect, useId, useState } from "react";
import { formError } from "@/api/formErrors";
import { useAgents } from "@/api/queries";
import { getTimeline } from "@/realtime/timelineCache";
import { Button } from "@/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";
import { FieldError } from "@/ui/field-error";
import { Textarea } from "@/ui/textarea";
import { openSubsessionsOf, useCloseSubsession } from "./mutations";

/** 「함께 닫기」가 나타난 뒤 누를 수 없는 시간 — 첫 「닫기」의 두 번째 클릭이 확인으로 번지지 않게(`ConfirmDialog` 의 escalated 와 같다) */
const CASCADE_ARM_MS = 600;

/**
 * 결과 칸의 미리 채움 — 받아 둔 그 서브세션 타임라인의 마지막 에이전트 글(서브세션 스펙 「닫기와 결과」). 없으면 빈칸. 결과는 마크다운이라
 * 본문을 그대로 두되, 그 에이전트가 글 앞에 단 자기 이름 표지(`**핸들**:` — 가짜 대본 `dev:fake` 의 답이 그렇다)는 뺀다: 결과 칸에서는
 * 누가 썼는지가 아니라 무엇을 했는지만 남는다. 다른 이름의 굵은 머리(`**요약**:`)는 내용이라 둔다
 */
function lastAgentBody(
  qc: ReturnType<typeof useQueryClient>,
  conversation: Conversation,
  handleOf: (agentId: string) => string | undefined,
): string {
  const items = getTimeline(qc, conversation.channelId, conversation.id)?.items ?? [];
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i];
    if (m && m.authorType === "agent" && m.kind === "normal" && m.bodyMd.trim() !== "")
      return withoutSelfLabel(m.bodyMd, m.authorId === undefined ? undefined : handleOf(m.authorId));
  }
  return "";
}

/** 글 앞의 자기 이름 표지(`**핸들**:`·`핸들:`)를 뺀다 — 핸들을 모르면 그대로 */
function withoutSelfLabel(bodyMd: string, handle: string | undefined): string {
  if (handle === undefined) return bodyMd;
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return bodyMd.replace(new RegExp(`^\\s*(\\*\\*)?@?${escaped}\\1\\s*:\\s*`), "");
}

/**
 * 서브세션 「닫기」(서브세션 스펙 「닫기와 결과」) — 결과 본문을 받아 `POST …/close-subsession`. 칸은 서브세션의 마지막 에이전트 글로
 * 미리 채우고, 비워 닫으면 서버가 「(결과 없음 — 사람이 닫음)」로 남긴다. 열린 자손이 있어 409 면 같은 대화상자에서 「열린 서브세션 n개도
 * 함께 닫습니다」를 보이고, 「함께 닫기」가 같은 결과로 `cascade: true` 를 다시 보낸다. 머리의 「세션 닫기」·서브세션 머리의 「닫기」가 함께 쓴다
 */
export function CloseSubsessionDialog({
  conversation,
  open,
  onOpenChange,
  returnFocus,
}: {
  conversation: Conversation;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const qc = useQueryClient();
  const agents = useAgents().data;
  const close = useCloseSubsession(conversation.id);
  const [draft, setDraft] = useState("");
  const [cascade, setCascade] = useState<number>();
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string>();
  const id = useId();
  // 열 때마다 미리 채운다 — 닫은 사이 새 에이전트 글이 왔을 수 있다
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setDraft(lastAgentBody(qc, conversation, (id) => agents?.find((a) => a.id === id)?.handle));
      setCascade(undefined);
      setError(undefined);
    }
  }
  useEffect(() => {
    if (cascade === undefined) return;
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), CASCADE_ARM_MS);
    return () => clearTimeout(timer);
  }, [cascade]);

  function change(next: boolean) {
    if (!next && close.isPending) return;
    onOpenChange(next);
  }
  function send(withCascade: boolean) {
    if (close.isPending) return;
    const result = draft.trim() === "" ? undefined : draft;
    close.mutate(
      { ...(result === undefined ? {} : { result }), ...(withCascade ? { cascade: true } : {}) },
      {
        onSuccess: () => onOpenChange(false),
        onError: (err) => {
          const n = openSubsessionsOf(err);
          if (n !== undefined && !withCascade) setCascade(n);
          else setError(formError(err));
        },
      },
    );
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    send(cascade !== undefined);
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        onCloseAutoFocus={(e) => {
          if (!returnFocus?.current?.isConnected) return;
          e.preventDefault();
          returnFocus.current.focus();
        }}
      >
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>서브세션 닫기</DialogTitle>
            <DialogDescription>
              결과는 본 세션으로 돌아갑니다. 비워 닫으면 「(결과 없음 — 사람이 닫음)」으로 남습니다.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Textarea
              aria-label="결과"
              value={draft}
              maxLength={SUBSESSION_RESULT_MAX}
              rows={6}
              autoFocus
              aria-invalid={error !== undefined || undefined}
              aria-describedby={error ? `${id}-error` : undefined}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(undefined);
              }}
            />
            <FieldError id={`${id}-error`}>{error}</FieldError>
          </div>
          {cascade !== undefined && (
            <p role="alert" className="text-sm font-medium">
              열린 서브세션 {cascade}개도 함께 닫습니다.
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={close.isPending} onClick={() => change(false)}>
              취소
            </Button>
            {cascade === undefined ? (
              <Button key="close" type="submit" disabled={close.isPending}>
                {close.isPending ? "닫는 중…" : "서브세션 닫기"}
              </Button>
            ) : (
              // 새 요소로 그린다 — 첫 「서브세션 닫기」에 남은 포인터·초점이 그대로 이 단추를 누르지 않게
              <Button key="cascade" type="submit" disabled={close.isPending || !armed}>
                {close.isPending ? "닫는 중…" : "함께 닫기"}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
