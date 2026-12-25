import { Alert, Button, Checkbox, CheckboxGroup, TextInput, Textarea } from "@develma/ui";
import {
  type Agent,
  type Conversation,
  ConversationTitle,
  type Message,
  SUBSESSION_BRIEF_MAX,
  SUBSESSION_MAX_DEPTH,
  SUBSESSION_TARGETS_MAX,
} from "@dodok/shared";
import { GitBranchPlusIcon } from "lucide-react";
import { createContext, type FormEvent, type RefObject, useContext, useMemo, useRef, useState } from "react";
import { toast } from "@/ui/toast";
import { formError } from "@/api/formErrors";
import { useAgents, useMembers } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";

import { Field } from "@/ui/field";

import { useAuthors } from "@/features/messages/useAuthors";
import { messageText } from "@/features/messages/copyText";
import { RowAction } from "@/features/messages/RowAction";
import { useSessionInvitedAgents } from "./invitedAgents";
import { useOpenSubsessions } from "./mutations";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/**
 * 서브세션을 맡길 수 있는 에이전트 — 그 세션에서 부를 수 있는 에이전트(채널 에이전트 멤버 + 그 세션에 초대한 에이전트, 작성기 멘션 후보와
 * 같은 범위). 보관·꺼진 에이전트는 서버가 막으므로 뺀다. 채널 멤버 순 다음 초대한 순
 */
export function useSubsessionCandidates(channelId: string, conversationId: string): Agent[] {
  const members = useMembers(channelId).data;
  const agents = useAgents().data;
  const invited = useSessionInvitedAgents(conversationId);
  return useMemo(() => {
    const byId = new Map((agents ?? []).map((a) => [a.id, a]));
    const out: Agent[] = [];
    const seen = new Set<string>();
    const add = (a: Agent | undefined) => {
      if (!a || seen.has(a.id) || isArchived(a) || !a.enabled) return;
      seen.add(a.id);
      out.push(a);
    };
    for (const m of members ?? []) if (m.memberType === "agent") add(byId.get(m.memberId));
    for (const a of invited) add(a);
    return out;
  }, [members, agents, invited]);
}

type Target = { brief: string; title: string };

/**
 * 「서브세션 열기」(서브세션 스펙 「열기 — 사람」) — 에이전트를 하나 이상 고르면 대상마다 서브세션 하나. 브리프·제목은 대상마다 고친다(고를
 * 때 `defaultBrief` 로 채운다 — 메시지에서 열면 그 글). 보내면 `POST /conversations/:id/subsessions` 한 번(`originMessageId` 가 있으면
 * 앵커 글이 그 글 자리에 선다). 서버가 열지 못한 대상(`blocked`)은 알림으로 알린다. 새 서브세션·앵커 글은 wire 로 온다
 */
export function OpenSubsessionDialog({
  channelId,
  conversationId,
  originMessageId,
  defaultBrief = "",
  open,
  onOpenChange,
  returnFocus,
}: {
  channelId: string;
  conversationId: string;
  originMessageId?: string;
  defaultBrief?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const candidates = useSubsessionCandidates(channelId, conversationId);
  const opening = useOpenSubsessions(conversationId);
  const { mention } = useAuthors();
  // 고른 순서대로 — 본문 targets 도 이 순서
  const [picked, setPicked] = useState<string[]>([]);
  const [targets, setTargets] = useState<Record<string, Target>>({});
  const [error, setError] = useState<string>();
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setPicked([]);
      setTargets({});
      setError(undefined);
    }
  }

  function change(next: boolean) {
    if (!next && opening.isPending) return;
    onOpenChange(next);
  }
  function choose(next: string[]) {
    setError(undefined);
    setPicked(next);
    // 평문 칸이라 멘션 토큰을 `@핸들` 로 푼다 — 서버가 받은 글의 `@핸들` 을 다시 토큰으로 만든다
    const brief = messageText(defaultBrief, mention);
    setTargets((prev) => ({
      ...Object.fromEntries(next.map((id) => [id, { brief, title: "" }])),
      ...prev,
    }));
  }
  function edit(agentId: string, patch: Partial<Target>) {
    setError(undefined);
    setTargets((prev) => ({
      ...prev,
      [agentId]: { ...(prev[agentId] ?? { brief: "", title: "" }), ...patch },
    }));
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (opening.isPending) return;
    if (picked.length === 0) return setError("맡길 에이전트를 하나 이상 선택하세요");
    if (picked.length > SUBSESSION_TARGETS_MAX)
      return setError(`한 번에 ${SUBSESSION_TARGETS_MAX}개까지 열 수 있습니다`);
    const body = [];
    for (const agentId of picked) {
      const t = targets[agentId] ?? { brief: "", title: "" };
      if (t.brief.trim() === "") return setError("요청 내용을 입력하세요");
      const title = t.title.trim();
      if (title !== "" && !ConversationTitle.safeParse(title).success)
        return setError("제목은 1~80자로 입력하세요");
      body.push({ agentId, brief: t.brief, ...(title === "" ? {} : { title }) });
    }
    opening.mutate(
      { ...(originMessageId === undefined ? {} : { originMessageId }), targets: body },
      {
        onSuccess: (result) => {
          onOpenChange(false);
          // 열지 못한 대상(이 세션의 에이전트가 아님·꺼짐·서버 오류 open_failed)과, 열었지만 브리프 런이 한도에 막혔거나 서버 오류로 서지
          // 못한 서브세션(run_limit·open_failed — conversationId 가 있다. 곧바로 「확인 필요」라 다시 열 것이 아니라 그 서브세션에서 다시
          // 부르면 된다)을 따로 알린다
          const handles = (bs: typeof result.blocked) => bs.map((b) => `@${b.handle}`).join(", ");
          const notOpened = result.blocked.filter((b) => b.conversationId === undefined);
          const stalled = result.blocked.filter((b) => b.conversationId !== undefined);
          if (notOpened.length > 0) toast.warning(`열지 못한 에이전트: ${handles(notOpened)}`);
          if (stalled.length > 0) toast.warning(`시작하지 못한 에이전트: ${handles(stalled)}`);
        },
        onError: (err) => setError(formError(err) ?? "서브세션을 열지 못했습니다"),
      },
    );
  }

  const byId = new Map(candidates.map((a) => [a.id, a]));
  return (
    <AppDialog
      open={open}
      onOpenChange={change}
      title="서브세션 열기"
      returnFocus={returnFocus}
      description="에이전트마다 서브세션이 하나씩 열립니다. 이 세션에는 결과만 남습니다."
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        {candidates.length === 0 ? (
          <p className="text-sm text-ui-muted">이 세션에서 맡길 수 있는 에이전트가 없습니다</p>
        ) : (
          <Field label="맡길 에이전트">
            <CheckboxGroup value={picked} onChange={choose}>
              {candidates.map((a) => (
                <Checkbox key={a.id} value={a.id}>
                  <span className="font-medium">@{a.handle}</span>{" "}
                  <span className="text-ui-muted">{a.name}</span>
                </Checkbox>
              ))}
            </CheckboxGroup>
          </Field>
        )}
        {picked.map((agentId) => {
          const t = targets[agentId] ?? { brief: "", title: "" };
          const handle = byId.get(agentId)?.handle ?? "?";
          return (
            <section
              key={agentId}
              aria-label={`@${handle}에게 요청할 내용`}
              className="flex flex-col gap-1.5"
            >
              <h3 className="text-sm font-medium">@{handle}</h3>
              <Textarea
                aria-label={`@${handle} 요청 내용`}
                value={t.brief}
                rows={4}
                maxLength={SUBSESSION_BRIEF_MAX}
                onChange={(e) => edit(agentId, { brief: e.target.value })}
              />
              <TextInput
                aria-label={`@${handle} 서브세션 제목`}
                placeholder="제목(비우면 자동 생성)"
                value={t.title}
                maxLength={80}
                onChange={(e) => edit(agentId, { title: e.target.value })}
              />
            </section>
          );
        })}
        {error !== undefined && (
          <Alert color="danger" live="assertive">
            {error}
          </Alert>
        )}
        <DialogActions>
          <Button color="neutral" disabled={opening.isPending} onClick={() => change(false)}>
            취소
          </Button>
          <Button type="submit" disabled={opening.isPending || picked.length === 0}>
            {opening.isPending
              ? "여는 중…"
              : picked.length > 1
                ? `서브세션 ${picked.length}개 열기`
                : "서브세션 열기"}
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}

/**
 * 이 세션에서 사람이 서브세션을 열 수 있는가(서브세션 스펙 「열기 — 사람」·「어디서 열 수 있나」) — 세션을 만들 수 있고(세션 정책),
 * 열린 세션이며(닫는 중인 서브세션도 아니다 — 예약한 런이 끝나면 연쇄로 닫힌다) 중첩 상한(`SUBSESSION_MAX_DEPTH`) 아래다. 세션 화면(ChannelPage)이 한 번 가려 내려 준다 — 메시지 행마다 채널·멤버를
 * 읽지 않게. 화면 밖(시험·다른 화면)의 기본값은 「못 연다」. 글 하나의 조건(보통 글·쓸 수 있는 자리·에이전트 1:1 DM 아님)은 행이 본다
 */
export const SubsessionOpenContext = createContext(false);
export const useSubsessionOpenable = (): boolean => useContext(SubsessionOpenContext);

/** 세션 화면이 내려 줄 값 — 세션을 받았고, 열려 있고(닫는 중 아님), 상한 아래이고, 만들 수 있다 */
export function canOpenSubsessionIn(
  conversation: Conversation | undefined,
  canCreate: boolean | undefined,
): boolean {
  return (
    canCreate === true &&
    conversation !== undefined &&
    conversation.closedAt === undefined &&
    conversation.subsession?.state !== "closing" &&
    (conversation.subsession?.depth ?? 0) < SUBSESSION_MAX_DEPTH
  );
}

/**
 * 메시지 동작 줄의 「서브세션 열기」 — 그 글에서 연다(앵커 글이 그 글 자리에 선다, 브리프는 그 글로 채운다). 자리(`className`)는 부르는
 * 쪽(MessageItem 의 동작 칸)이 정한다
 */
export function OpenSubsessionButton({
  message,
  className,
}: {
  message: Pick<Message, "id" | "channelId" | "conversationId" | "bodyMd">;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <>
      <RowAction
        ref={opener}
        label="서브세션 열기"
        icon={<GitBranchPlusIcon />}
        slot="open-subsession"
        className={className}
        onClick={() => setOpen(true)}
      />
      {open && (
        <OpenSubsessionDialog
          channelId={message.channelId}
          conversationId={message.conversationId}
          originMessageId={message.id}
          defaultBrief={message.bodyMd}
          open={open}
          onOpenChange={setOpen}
          returnFocus={opener}
        />
      )}
    </>
  );
}
