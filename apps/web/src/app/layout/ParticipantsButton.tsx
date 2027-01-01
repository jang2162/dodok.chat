import {
  Button,
  Drawer,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchInput,
  Tooltip,
} from "@develma/ui";
import type { Agent } from "@dodok/shared";
import { useNavigate } from "@tanstack/react-router";
import { AtSignIcon, MessageSquareIcon, SettingsIcon, UserMinusIcon, UserPlusIcon } from "lucide-react";
import { type ReactNode, type RefObject, useId, useState } from "react";
import { toast } from "@/ui/toast";
import { useShallow } from "zustand/react/shallow";
import { useMe, useMembers, usePeople } from "@/api/queries";
import { insertMention, openAgentSettings, useHasComposer } from "@/features/composer/insertMention";
import { useSessionInvites } from "@/features/conversations/invitedAgents";
import { canMessagePerson, usePersonDm } from "@/features/directs/usePersonDm";
import { canOpenDm } from "@/features/dms/queries";
import { isDeactivated } from "@/features/members/deactivated";
import { WithPresence } from "@/features/presence/PresenceDot";
import { useOpenProfile } from "@/features/profile/openProfile";
import { TERMINAL, useRunStore } from "@/features/runs/runStore";
import { cn } from "@/lib/utils";
import { IdentityAvatar } from "@/ui/identity-avatar";

import { Button as AriaButton } from "react-aria-components";
import { FocusFirst } from "@/ui/app-dialog-focus";
import { alignedPlacement } from "@/ui/app-menu";
import { ICON_TOOLTIP_DELAY_MS } from "@/ui/icon-tooltip";
import { useAfterClose } from "@/ui/useAfterClose";

/** 머리 단추에 보이는 얼굴 수 */
export const MAX_FACES = 3;
export const NOT_MENTIONABLE = "여기에서는 멘션할 수 없습니다";
export const NO_SETTINGS = "여기에서는 에이전트를 설정할 수 없습니다";
const RESPONDING = "응답 중…";

type Row = {
  key: string;
  kind: "user" | "agent";
  id: string;
  name: string;
  handle: string;
  avatarUrl?: string | null | undefined;
  sub: string;
  me?: boolean;
  responding?: boolean;
  runner?: boolean;
  invited?: boolean;
  /** 내가 1:1 을 열 수 있다 */
  canDm?: boolean;
};

/**
 * 채널 머리의 참여자 단추(UI 시안 03) — 얼굴 셋(사람 먼저, 그다음 응답 중인 에이전트, 나머지)과 총인원. 누르면 팝오버(좁은 화면은 시트):
 * 검색 칸, 세 갈래(사람 / 에이전트(채널) / 이 세션에만 초대), 맨 아래 「＋ 에이전트 초대」.
 * 행은 아바타·접속 점·이름·핸들 또는 상태가 한 단추로 프로필을 열고(열 수 없는 자리 — 새 세션 창 — 에서는 글자), 오른쪽에 아이콘 단추
 * DM(열 수 있는 상대만) · 멘션(나 제외 — 세션 작성기에 넣는다) · 설정(러너 에이전트 — 작성기의 설정 패널을 그 줄에 초점을 두고 연다)이
 * 선다. 쓸 수 없는 단추는 자리만 비워 열을 맞춘다. 초대 에이전트는 맨 끝에 「세션에서 내보내기」(`canInvite`).
 * 고른 동작은 팝오버가 닫힌 **뒤에** 부른다 — 작성기·설정 패널·초대 대화상자가 초점을 가져간다. 사람 DM 만은 서버가 열어 준 뒤에 닫는다
 * (실패하면 목록을 연 채 사유를 토스트로)
 */
export function ParticipantsButton({
  channelId,
  conversationId,
  channelAgents,
  invited,
  canInvite,
  inviteFull,
  onInvite,
  narrow,
  triggerRef,
}: {
  channelId: string;
  conversationId: string;
  /** 채널 멤버 에이전트(보관 제외, 멤버 순) */
  channelAgents: readonly Agent[];
  /** 이 세션에만 초대한 에이전트(채널 에이전트 제외) */
  invited: readonly Agent[];
  canInvite: boolean;
  inviteFull: boolean;
  onInvite: () => void;
  narrow: boolean;
  /** 초대 대화상자가 닫히면 초점이 돌아올 자리 — 이 단추 */
  triggerRef?: RefObject<HTMLElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const later = useAfterClose(open);
  const members = useMembers(channelId);
  const people = usePeople();
  const meData = useMe().data;
  const me = meData?.user;
  const openProfile = useOpenProfile();
  const navigate = useNavigate();
  const personDm = usePersonDm();
  // 세션이면 「세션에서 내보내기」, 새 세션 창이면 고른 초대에서 빼기(세션 에이전트 초대 I20)
  const sessionInvites = useSessionInvites(channelId, conversationId);
  const titleId = useId();
  // 넣을 작성기가 없는 자리(닫힌 세션·보관 채널 — 작성기가 등록하지 않는다)에는 「멘션」 단추를 그리지 않는다
  const canMention = useHasComposer({ channelId, conversationId });
  // 이 세션(그 스레드 포함)에서 끝나지 않은 런의 에이전트
  const responding = new Set(
    useRunStore(
      useShallow((s) =>
        Object.values(s.runs)
          .filter(
            (v) =>
              v.state.channelId === channelId &&
              v.state.conversationId === conversationId &&
              !TERMINAL.has(v.state.status),
          )
          .map((v) => v.state.agentId),
      ),
    ),
  );

  const humans = (members.data ?? []).flatMap((m): Row[] => {
    if (m.memberType !== "user") return [];
    const person = people.data?.find((p) => p.id === m.memberId);
    const isMe = me?.id === m.memberId;
    const name = person?.displayName ?? (isMe ? me.displayName : undefined);
    const handle = person?.handle ?? (isMe ? me.handle : undefined);
    if (name === undefined || handle === undefined) return [];
    return [
      {
        key: `u:${m.memberId}`,
        kind: "user",
        id: m.memberId,
        name,
        handle,
        avatarUrl: person?.avatarUrl,
        sub: isMe ? "나" : person && isDeactivated(person) ? "비활성" : `@${handle}`,
        ...(isMe ? { me: true } : {}),
        ...(person && canMessagePerson(person, me?.id) ? { canDm: true } : {}),
      },
    ];
  });
  const agentRow = (agent: Agent, invitedRow: boolean): Row => {
    const busy = responding.has(agent.id);
    return {
      key: `a:${agent.id}`,
      kind: "agent",
      id: agent.id,
      name: agent.name,
      handle: agent.handle,
      avatarUrl: agent.avatarUrl,
      sub: busy ? RESPONDING : `@${agent.handle}`,
      ...(busy ? { responding: true } : {}),
      ...(agent.provider === "runner" ? { runner: true } : {}),
      ...(invitedRow ? { invited: true } : {}),
      ...(canOpenDm(agent, meData?.role) ? { canDm: true } : {}),
    };
  };
  const agentRows = channelAgents.map((a) => agentRow(a, false));
  const invitedRows = invited.map((a) => agentRow(a, true));
  const total = humans.length + agentRows.length + invitedRows.length;
  const allAgents = [...agentRows, ...invitedRows];
  const faces = [
    ...humans,
    ...allAgents.filter((r) => r.responding),
    ...allAgents.filter((r) => !r.responding),
  ].slice(0, MAX_FACES);

  const q = query.trim().toLowerCase();
  const match = (r: Row) => q === "" || [r.name, r.handle].some((s) => s.toLowerCase().includes(q));
  const scope = { channelId, conversationId };
  /** 목록이 닫힌 뒤에 부른다 — 작성기·설정 패널·초대 대화상자가 초점을 가져간다 */
  const closeThen = (run: () => void) => {
    later(run);
    setOpen(false);
  };
  const onOpenChange = (next: boolean) => {
    if (next) setQuery("");
    setOpen(next);
  };

  const dm = (r: Row) => {
    if (r.kind === "agent") closeThen(() => void navigate({ to: "/dm/$agentId", params: { agentId: r.id } }));
    else
      personDm.open(r.id, {
        onOpened: () => setOpen(false),
        onError: (message) => toast.error(message, { id: "dm-participant" }),
      });
  };
  // 좁은 화면은 누르는 자리 44px
  const size = narrow ? "size-11" : "size-7";
  const identity = (r: Row) => (
    <>
      <WithPresence kind={r.kind} id={r.id}>
        <IdentityAvatar
          kind={r.kind === "agent" ? "agent" : "person"}
          id={r.id}
          name={r.name}
          handle={r.handle}
          avatarUrl={r.avatarUrl}
          size={24}
        />
      </WithPresence>
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="truncate text-sm font-medium">{r.name}</span>
        <span
          id={`${titleId}-${r.key}`}
          className={cn("truncate text-xs text-ui-muted", r.responding && "text-ui-accent-text")}
        >
          {r.sub}
          {r.invited && " · 초대됨"}
        </span>
      </span>
    </>
  );
  const row = (r: Row) => (
    <li key={r.key} className="flex min-h-10 items-center gap-2 rounded-ui-sm px-1.5 py-1 hover:bg-ui-hover">
      {openProfile ? (
        <button
          type="button"
          aria-label={`${r.name} 프로필`}
          aria-describedby={`${titleId}-${r.key}`}
          onClick={() => closeThen(() => openProfile({ kind: r.kind, id: r.id }))}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 rounded-ui-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ui-focus",
            narrow ? "min-h-11" : "min-h-8",
          )}
        >
          {identity(r)}
        </button>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-2">{identity(r)}</span>
      )}
      <span className="flex shrink-0 items-center gap-0.5">
        <span data-slot="participant-dm" className={size}>
          {r.canDm && (
            <IconButton
              label={`@${r.handle} DM 보내기`}
              tooltip="DM 보내기"
              size="sm"
              icon={<MessageSquareIcon />}
              className={cn(size, "aria-disabled:cursor-not-allowed aria-disabled:opacity-50")}
              onClick={() => dm(r)}
              disabled={r.kind === "user" && personDm.pending}
              disabledMode="aria"
            />
          )}
        </span>
        <span data-slot="participant-mention" className={size}>
          {!r.me && canMention && (
            <IconButton
              label={`@${r.handle} 멘션`}
              tooltip="멘션"
              size="sm"
              icon={<AtSignIcon />}
              className={size}
              onClick={() =>
                closeThen(() => {
                  if (!insertMention(scope, r.handle))
                    toast.info(NOT_MENTIONABLE, { id: "mention-participant" });
                })
              }
            />
          )}
        </span>
        <span data-slot="participant-settings" className={size}>
          {r.runner && (
            <IconButton
              label={`@${r.handle} 설정`}
              tooltip="이 세션 설정"
              size="sm"
              icon={<SettingsIcon />}
              className={size}
              onClick={() =>
                closeThen(() => {
                  if (!openAgentSettings(scope, r.id))
                    toast.info(NO_SETTINGS, { id: "settings-participant" });
                })
              }
            />
          )}
        </span>
        {r.invited && canInvite && (
          <IconButton
            label={`@${r.handle} 세션에서 내보내기`}
            tooltip="세션에서 내보내기"
            size="sm"
            icon={<UserMinusIcon />}
            className={size}
            disabled={sessionInvites.removing}
            onClick={() => sessionInvites.remove(r.id)}
          />
        )}
      </span>
    </li>
  );
  const section = (label: string, title: string, rows: readonly Row[]) => {
    const shown = rows.filter(match);
    if (rows.length === 0) return null;
    return (
      <section aria-label={label} className="flex flex-col gap-0.5">
        <h3 className="px-1.5 pt-1 text-xs font-medium text-ui-muted">{title}</h3>
        {shown.length === 0 ? (
          <p className="px-1.5 text-xs text-ui-muted">검색 결과가 없습니다</p>
        ) : (
          <ul className="flex flex-col">{shown.map(row)}</ul>
        )}
      </section>
    );
  };
  const busyCount = allAgents.filter((r) => r.responding).length;
  const body: ReactNode = (
    <>
      <SearchInput
        className="w-full"
        aria-label="참여자 검색"
        onClear={() => setQuery("")}
        placeholder="이름, 핸들 검색"
        value={query}
        onChange={(e) => setQuery(e.currentTarget.value)}
      />
      <div className="flex max-h-[min(24rem,60dvh)] flex-col gap-2 overflow-y-auto">
        {section("사람", `사람 ${humans.length}`, humans)}
        {section(
          "에이전트",
          `에이전트 ${agentRows.length}${busyCount > 0 ? ` · 응답 중 ${busyCount}` : ""}`,
          agentRows,
        )}
        {section("이 세션에만 초대", `이 세션에만 초대 ${invitedRows.length}`, invitedRows)}
      </div>
      {canInvite && (
        <Button
          size="sm"
          color="neutral"
          disabled={inviteFull}
          onClick={() => closeThen(onInvite)}
          className="justify-start"
        >
          <UserPlusIcon />
          에이전트 초대
        </Button>
      )}
    </>
  );

  // 받기 전에는 수를 적지 않는다. 받지 못했으면 아는 만큼만 센다
  const counted = !members.isPending && !people.isPending;
  const label = counted ? `참여자 ${total}명` : "참여자";
  const trigger = (
    <AriaButton
      ref={triggerRef as RefObject<HTMLButtonElement | null> | undefined}
      aria-label={label}
      className={cn(
        "flex shrink-0 items-center gap-1 rounded-full py-0.5 pr-2 pl-0.5 text-xs text-ui-muted outline-none hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus",
        narrow && "min-h-11",
      )}
    >
      <span className="flex [&>*:nth-last-child(n+2)]:-me-1.5" aria-hidden>
        {/* 좁은 화면은 제목의 자리를 남기려 하나만 */}
        {(narrow ? faces.slice(0, 1) : faces).map((r) => (
          <IdentityAvatar
            key={r.key}
            kind={r.kind === "agent" ? "agent" : "person"}
            id={r.id}
            name={r.name}
            handle={r.handle}
            avatarUrl={r.avatarUrl}
            size={24}
            className="ring-2 ring-ui-bg"
          />
        ))}
      </span>
      {counted && <span className="font-medium tabular-nums text-ui-fg">{total}</span>}
    </AriaButton>
  );

  // 툴팁은 트리거 바깥에 둔다 — 단추 하나가 둘의 트리거다
  const tipped = (
    <Tooltip content={label} delay={ICON_TOOLTIP_DELAY_MS} closeDelay={0}>
      {trigger}
    </Tooltip>
  );
  if (narrow)
    return (
      <Drawer
        placement="bottom"
        className="h-auto max-h-[85dvh]"
        isOpen={open}
        onOpenChange={onOpenChange}
        isDismissable
        trigger={tipped}
        title={`참여자 ${total}`}
      >
        <div className="flex flex-col gap-3">{body}</div>
      </Drawer>
    );
  return (
    <Popover isOpen={open} onOpenChange={onOpenChange}>
      <PopoverTrigger>{tipped}</PopoverTrigger>
      <PopoverContent
        placement={alignedPlacement("end")}
        aria-label={`참여자 ${total}`}
        className="w-80 max-w-[calc(100vw-2rem)]"
      >
        <div className="flex flex-col gap-2">
          <h2 className="text-sm font-medium">참여자 {total}</h2>
          {body}
        </div>
        <FocusFirst />
      </PopoverContent>
    </Popover>
  );
}
