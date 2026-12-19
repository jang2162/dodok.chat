import { type Agent, type Channel, RUNNER_PROGRAM_NAME } from "@dodok/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useMatchRoute, useNavigate } from "@tanstack/react-router";
import {
  ActivityIcon,
  CircleSlashIcon,
  FolderIcon,
  ListIcon,
  NotebookPenIcon,
  SquarePenIcon,
  UserIcon,
} from "lucide-react";
import { type FormEvent, type RefObject, useId, useRef, useState } from "react";
import { ApiRequestError } from "@/api/http";
import { useAgents } from "@/api/queries";
import { HeaderOverflow, type OverflowItem } from "@/app/layout/HeaderOverflow";
import { FilesTabLink } from "@/app/layout/PanelTabs";
import { OpenSidebarButton } from "@/app/layout/sidebarSheet";
import { providerName } from "@/features/agents/providerLabels";
import {
  CloseConversationButton,
  CloseConversationDialog,
  ConversationTitle,
  useCanCloseConversation,
} from "@/features/conversations/ConversationTitle";
import { InviteAgentDialog } from "@/features/conversations/InviteAgentDialog";
import {
  SessionInvitePills,
  useCanInviteHere,
  useSessionInviteOverflow,
} from "@/features/conversations/SessionInvites";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { cn } from "@/lib/utils";
import { usePatchChannel } from "@/features/settings/mutations";
import { PROMPT_MAX, PROMPT_SAVED_NOTICE } from "@/features/settings/PromptSection";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/ui/dialog";
import { Textarea } from "@/ui/textarea";
import { IconTooltip } from "@/ui/icon-tooltip";
import { useOpenProfile } from "@/features/profile/openProfile";
import { DmAgentAvatar } from "./DmSection";
import { DM_READ_ONLY_TEXT, invalidateDms, useDm } from "./queries";

/** DM 지시 칸 이름(에이전트 DM 계획 Global Constraints — 글자 그대로) */
export const DM_INSTRUCTION_LABEL = "이 DM 의 지시";

/**
 * DM 머리의 제공자 줄 — OpenClaw 는 「OpenClaw」, 러너 에이전트는 「러너 · <프로그램> · <러너 라벨> · <프로젝트>」(러너 일반화 계획 Task 5
 * Step 3b, 워크트리 스펙 5.5). 프로그램을 붙이는 까닭: 한 러너가 프로그램 여럿을 돌린다 — 러너 라벨만으로는 무엇과 말하는지 모른다.
 * 프로젝트는 표시 이름(워크트리면 「부모 · 브랜치」)이라 같은 저장소의 워크트리 에이전트를 가른다. 봇이면 프로젝트 자리에 「봇」. 정의(모델·권한)·경로는 싣지 않는다
 * (member 의 Agent 에는 없다 — 계획 판정 PR11)
 */
export function dmProviderLine(agent: Agent): string {
  if (agent.provider !== "runner") return providerName(agent.provider);
  return [
    providerName(agent.provider),
    agent.program && RUNNER_PROGRAM_NAME[agent.program],
    agent.runner?.label,
    // 봇은 프로젝트가 없다 — 「봇」으로(러너 봇 스펙 B11, member 도 안다)
    agent.runner?.bot ? "봇" : agent.runner?.projectLabel,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * DM 머리(에이전트 DM 스펙 3.2): 에이전트 아바타·이름·제공자 줄(`dmProviderLine`), 지금 세션 제목(바꾸기·닫기는 채널과 같은 것), 「이 DM 의 지시」,
 * 「새 세션」, 「활동」 패널 여닫기. 채널 머리의 참여 에이전트 묶음·채널 설정은 없다 — DM 에서는 채널 관리를 하지 않는다(서버 VALIDATION, 계획 판정 PD9).
 * `activityRef` 는 「활동」 링크 — 패널을 닫으면 초점이 여기로 돌아온다(채널 머리의 설정 링크 자리). 읽기 전용이면 「새 세션」을 두지 않고
 * 지시는 읽기만 한다. 「에이전트 초대」와 이 세션에만 초대한 에이전트의 알약(세션 에이전트 초대 I14 — 새 세션 창에서도)이 지시 단추 앞에 있다. 좁은 화면은 `[채널 목록 열기] [세션 목록] [이름·세션 제목 두 줄] [더 보기]` — 아바타(프로필)·제공자 줄은 숨기고
 * 프로필·지시·새 세션·파일·활동·세션 닫기는 「더 보기」 메뉴로(스펙 2026-11-19 U6)
 */
export function DmHeader({
  channel,
  conversationId,
  activityRef,
  listOpen,
  onToggleList,
  listRef,
}: {
  channel: Channel;
  conversationId: string;
  activityRef?: RefObject<HTMLAnchorElement | null>;
  listOpen: boolean;
  onToggleList: () => void;
  listRef?: RefObject<HTMLButtonElement | null>;
}) {
  const dm = useDm(channel.id);
  const agents = useAgents();
  // 에이전트 목록이 정본(이름·보관이 wire agents.changed 로 곧바로 바뀐다), 아직 없으면 DM 목록의 것
  const agent: Agent | undefined = agents.data?.find((a) => a.id === channel.dmAgentId) ?? dm?.agent;
  const readOnly = dm?.readOnlyReason ?? null;
  const openProfile = useOpenProfile();
  const matchRoute = useMatchRoute();
  const params = { channelId: channel.id, conversationId };
  const activityOpen = Boolean(matchRoute({ to: "/c/$channelId/s/$conversationId/activity", params }));
  const filesOpen = Boolean(matchRoute({ to: "/c/$channelId/s/$conversationId/files", params }));
  const narrow = useIsNarrow();
  const navigate = useNavigate();
  const [instructionOpen, setInstructionOpen] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);
  // 「더 보기」 단추 — 메뉴에서 연 확인 대화상자가 닫히면 초점이 여기로
  const moreRef = useRef<HTMLElement | null>(null);
  const canClose = useCanCloseConversation(channel.id, conversationId);
  const canNew = readOnly === null && conversationId !== NEW_CONVERSATION;
  // 이 세션에만 초대(세션 에이전트 초대 I14) — 주인이 DM 을 열 수 있는 에이전트를. 새 세션 창이면 첫 글과 함께 간다
  const canInvite = useCanInviteHere(conversationId, readOnly === null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const inviteOverflow = useSessionInviteOverflow(channel.id, conversationId, canInvite, () =>
    setInviteOpen(true),
  );
  const overflow: OverflowItem[] = [
    ...(agent && openProfile
      ? [
          {
            key: "profile",
            label: `${agent.name} 프로필`,
            icon: <UserIcon />,
            onSelect: () => openProfile({ kind: "agent", id: agent.id }),
          },
        ]
      : []),
    {
      key: "instruction",
      label: DM_INSTRUCTION_LABEL,
      icon: <NotebookPenIcon />,
      onSelect: () => setInstructionOpen(true),
    },
    ...inviteOverflow,
    ...(canNew
      ? [
          {
            key: "new",
            label: "새 세션",
            icon: <SquarePenIcon />,
            onSelect: () =>
              void navigate({
                to: "/c/$channelId/s/$conversationId",
                params: { channelId: channel.id, conversationId: NEW_CONVERSATION },
              }),
          },
        ]
      : []),
    {
      key: "files",
      label: "파일",
      icon: <FolderIcon />,
      onSelect: () =>
        void navigate({
          to: filesOpen ? "/c/$channelId/s/$conversationId" : "/c/$channelId/s/$conversationId/files",
          params,
        }),
    },
    {
      key: "activity",
      label: "활동",
      icon: <ActivityIcon />,
      onSelect: () =>
        void navigate({
          to: activityOpen ? "/c/$channelId/s/$conversationId" : "/c/$channelId/s/$conversationId/activity",
          params,
        }),
    },
    ...(canClose
      ? [
          {
            key: "close",
            label: "세션 닫기",
            icon: <CircleSlashIcon />,
            destructive: true,
            separatorBefore: true,
            onSelect: () => setCloseOpen(true),
          },
        ]
      : []),
  ];

  return (
    <header data-testid="dm-header" className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
      <OpenSidebarButton />
      <Button
        ref={listRef}
        variant="ghost"
        size="icon-sm"
        aria-label="세션 목록"
        aria-expanded={listOpen}
        onClick={onToggleList}
        className={cn(narrow && "size-11")}
      >
        <ListIcon />
      </Button>
      {!narrow &&
        agent &&
        (openProfile ? (
          <IconTooltip label={`${agent.name} 프로필`}>
            <button
              type="button"
              aria-label={`${agent.name} 프로필`}
              onClick={() => openProfile({ kind: "agent", id: agent.id })}
              className="rounded-full"
            >
              <DmAgentAvatar agent={agent} size="default" />
            </button>
          </IconTooltip>
        ) : (
          <DmAgentAvatar agent={agent} size="default" />
        ))}
      <div className="min-w-0 flex-1">
        <h1 className="flex items-baseline gap-2 text-base font-semibold">
          <span className="truncate">{agent?.name ?? "DM"}</span>
          {!narrow && agent && (
            // 이름보다 먼저 줄어든다 — 좁은 화면에서 라벨이 자리를 쥐면 이름이 한 글자로 잘린다
            <span className="min-w-0 shrink-1000 truncate text-xs font-normal text-muted-foreground">
              {dmProviderLine(agent)}
            </span>
          )}
        </h1>
        <div className="flex min-w-0 items-center gap-1 text-xs">
          <ConversationTitle channelId={channel.id} conversationId={conversationId} />
        </div>
      </div>
      {!narrow && (
        <SessionInvitePills
          channelId={channel.id}
          conversationId={conversationId}
          canInvite={canInvite}
          onInvite={() => setInviteOpen(true)}
        />
      )}
      {canInvite && (
        <InviteAgentDialog
          channelId={channel.id}
          conversationId={conversationId}
          open={inviteOpen}
          onOpenChange={setInviteOpen}
          trigger={false}
          dmOnly
          {...(narrow ? { returnFocus: moreRef } : {})}
        />
      )}
      <DmInstructionDialog
        channel={channel}
        readOnly={readOnly !== null}
        open={instructionOpen}
        onOpenChange={setInstructionOpen}
        trigger={!narrow}
        returnFocus={narrow ? moreRef : undefined}
      />
      {narrow && (
        <>
          <HeaderOverflow items={overflow} triggerRefs={[activityRef, moreRef]} />
          {canClose && (
            <CloseConversationDialog
              conversationId={conversationId}
              open={closeOpen}
              onOpenChange={setCloseOpen}
              returnFocus={moreRef}
            />
          )}
        </>
      )}
      {!narrow && canNew && (
        <Button asChild variant="ghost" size="icon-sm">
          <Link
            to="/c/$channelId/s/$conversationId"
            params={{ channelId: channel.id, conversationId: NEW_CONVERSATION }}
            aria-label="새 세션"
            title="새 세션"
          >
            <SquarePenIcon />
          </Link>
        </Button>
      )}
      {!narrow && (
        <>
          <CloseConversationButton channelId={channel.id} conversationId={conversationId} />
          <FilesTabLink channelId={channel.id} conversationId={conversationId} />
          <Button asChild variant="ghost" size="icon-sm">
            <Link
              ref={activityRef}
              to={
                activityOpen ? "/c/$channelId/s/$conversationId" : "/c/$channelId/s/$conversationId/activity"
              }
              params={params}
              activeOptions={{ exact: true }}
              aria-label="활동"
              aria-expanded={activityOpen}
            >
              <ActivityIcon />
            </Link>
          </Button>
        </>
      )}
    </header>
  );
}

/**
 * 「이 DM 의 지시」 — DM 채널의 `prompt`(에이전트에게는 채널 프롬프트 자리로 간다, 계획 판정 PD8). 주인이 쓴다(역할 무관 — 서버는 DM PATCH
 * 에서 `prompt` 만 받는다, PD9). 공백뿐이면 지운다(null). 읽기 전용 DM 이면 값만 보인다(서버가 409 DM_READ_ONLY).
 * 저장이 409 로 거절되면(이 탭이 읽기 전용을 아직 모른다) 전역 토스트가 사유를 알리고, DM 목록을 다시 받아 읽기만 하게 바뀐다
 */
function DmInstructionDialog({
  channel,
  readOnly,
  open,
  onOpenChange: setOpen,
  trigger,
  returnFocus,
}: {
  channel: Channel;
  readOnly: boolean;
  /** 열림은 머리가 쥔다 — 좁은 화면 「더 보기」도 같은 대화상자를 연다 */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 거짓이면 머리 단추 없이 대화상자만(좁은 화면) */
  trigger: boolean;
  /** 트리거 없이 열었을 때 닫으면 초점이 돌아갈 자리(좁은 화면 「더 보기」) */
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const qc = useQueryClient();
  const save = usePatchChannel(channel.id);
  const [draft, setDraft] = useState<string>();
  const [saved, setSaved] = useState(false);
  const id = useId();
  const value = (readOnly ? undefined : draft) ?? channel.prompt ?? "";

  function onOpenChange(next: boolean) {
    if (!next && save.isPending) return;
    setOpen(next);
    setDraft(undefined);
    setSaved(false);
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (draft === undefined || save.isPending || readOnly) return;
    save.mutate(
      { prompt: draft.trim() === "" ? null : draft },
      {
        onSuccess: () => {
          setDraft(undefined);
          setSaved(true);
        },
        onError: (err) => {
          if (err instanceof ApiRequestError && err.code === "DM_READ_ONLY") void invalidateDms(qc);
        },
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger && (
        <DialogTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={DM_INSTRUCTION_LABEL}
            title={DM_INSTRUCTION_LABEL}
          >
            <NotebookPenIcon />
          </Button>
        </DialogTrigger>
      )}
      <DialogContent
        aria-describedby={undefined}
        onCloseAutoFocus={(e) => {
          const el = returnFocus?.current;
          if (!el?.isConnected) return;
          e.preventDefault();
          el.focus();
        }}
      >
        <form onSubmit={submit} className="flex flex-col gap-3">
          <DialogHeader>
            <DialogTitle>{DM_INSTRUCTION_LABEL}</DialogTitle>
          </DialogHeader>
          <Textarea
            aria-label={DM_INSTRUCTION_LABEL}
            aria-describedby={`${id}-count`}
            value={value}
            maxLength={PROMPT_MAX}
            rows={8}
            placeholder="없음"
            // 저장 중 잠금은 `readOnly` + `aria-disabled` — `disabled` 면 초점이 body 로 떨어진다(채널 설정 `PromptSection` 과 같은 꼴).
            // 읽기 전용 DM 은 그대로 `disabled`
            disabled={readOnly}
            readOnly={save.isPending}
            aria-disabled={save.isPending || undefined}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onChange={(e) => {
              if (save.isPending) return;
              setDraft(e.target.value);
              setSaved(false);
            }}
          />
          <p id={`${id}-count`} className="text-xs text-muted-foreground">
            {(PROMPT_MAX - value.length).toLocaleString("ko-KR")}자 남음
          </p>
          {saved && (
            <p role="status" className="text-sm text-muted-foreground">
              {PROMPT_SAVED_NOTICE}
            </p>
          )}
          {readOnly ? (
            <ReadOnlyLine channelId={channel.id} />
          ) : (
            <DialogFooter>
              {/* `aria-disabled` 로만 잠근다 — 저장이 끝나 초안이 비어도 초점이 이 버튼에 남게. 누름은 submit 이 거른다 */}
              <Button
                type="submit"
                size="sm"
                aria-disabled={draft === undefined || save.isPending || undefined}
                className="aria-disabled:cursor-not-allowed"
              >
                {save.isPending ? "저장 중…" : "저장"}
              </Button>
            </DialogFooter>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ReadOnlyLine({ channelId }: { channelId: string }) {
  const reason = useDm(channelId)?.readOnlyReason;
  return reason ? <p className="text-sm text-muted-foreground">{DM_READ_ONLY_TEXT[reason]}</p> : null;
}
