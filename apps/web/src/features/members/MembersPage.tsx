import { Button, Cell, Column, NativeSelect, Row, Table, TableBody, TableHeader } from "@develma/ui";
import type { Invite, MemberRow } from "@dodok/shared";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { qk, useCachedMe, useRole } from "@/api/queries";
import { HideAllButton, HideButton, useHideFocus } from "@/features/hide/HideButton";
import { useHide } from "@/features/hide/useHide";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { cn } from "@/lib/utils";
import { isDeactivated } from "./deactivated";
import { InviteDialog } from "./InviteDialog";
import { MemberRowActions, canActOn } from "./MemberRowActions";
import { useChangeRole, useRevokeInvite, useSetMemberActive } from "./mutations";
import { useInvites, useTeamMembers } from "./queries";
import { ROLE_LABEL } from "./roleLabel";
import { SETTINGS_PAGE } from "@/features/settings-shell/page";

const DATE = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium" });
const dateOf = (iso: string) => DATE.format(new Date(iso));

/**
 * 멤버 관리(`/settings/members`, 팀 스펙 4·6장): 멤버 표·줄 동작·「비활성 멤버 N」·초대·대기 중인 초대. admin 이상만 본다 — 아니면 팀 API 를
 * 부르지 않고 「권한이 없습니다」(운영·연결 페이지와 같은 규칙). 역할이 내려가면 me 를 다시 받는 순간(403 전역 처리) 이 문구로 바뀐다
 */
export function MembersPage() {
  const role = useRole();
  const heading = useRef<HTMLHeadingElement>(null);
  const inviteButton = useRef<HTMLButtonElement>(null);
  const manager = role === "owner" || role === "admin" ? role : undefined;
  return (
    <section data-testid="page-members" className={SETTINGS_PAGE}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold outline-none">
          멤버
        </h1>
        {manager && <InviteDialog viewerRole={manager} triggerRef={inviteButton} />}
      </header>
      {manager ? (
        <>
          <MembersTable viewerRole={manager} headingRef={heading} />
          <PendingInvites viewerRole={manager} inviteButton={inviteButton} />
        </>
      ) : (
        <p className="text-sm text-ui-muted">권한이 없습니다. 관리자만 볼 수 있습니다.</p>
      )}
    </section>
  );
}

/**
 * 서버 목록은 비활성 멤버도 함께 준다 — 활성 멤버는 표에, 비활성 멤버는 아래 접힌 「비활성 멤버 N」 묶음에
 * (채널 보관·멤버 비활성화 스펙 「웹」 소절, 에이전트 탭의 「삭제된 에이전트 N」과 같은 꼴)
 */
function MembersTable({
  viewerRole,
  headingRef,
}: {
  viewerRole: "owner" | "admin";
  /** 마지막 비활성 줄을 지워 묶음째 사라지면 초점이 가는 페이지 머리 */
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const members = useTeamMembers();
  const groupRef = useRef<HTMLButtonElement>(null);
  // 비활성화하면 그 줄(과 「비활성화」)이 사라진다 — 초점을 묶음 단추로. 묶음은 다시 그린 뒤에야 생기므로 그려진 다음에 옮긴다
  const [deactivatedAt, setDeactivatedAt] = useState(0);
  useEffect(() => {
    if (deactivatedAt > 0) groupRef.current?.focus();
  }, [deactivatedAt]);
  // 다시 활성화하면 그 줄이 묶음에서 빠진다 — 묶음이 남으면 묶음 단추로, 마지막 하나였으면(묶음도 사라진다) 표에 돌아온 그 줄로.
  // 표의 줄은 표가 한 번 더 그린 뒤에야 생기므로 그 줄이 스스로 초점을 받는다(`MemberRowActions` 의 `focused`)
  const [reactivatedId, setReactivatedId] = useState<string | null>(null);
  const lastBack =
    reactivatedId !== null && members.data !== undefined && !members.data.some(isDeactivated)
      ? reactivatedId
      : null;
  useEffect(() => {
    const data = members.data ?? [];
    if (reactivatedId === null || !data.some((m) => m.id === reactivatedId && !isDeactivated(m))) return;
    if (!data.some(isDeactivated)) return;
    groupRef.current?.focus();
    setReactivatedId(null);
  }, [reactivatedId, members.data]);

  if (!members.data) {
    return members.isError ? (
      <div className="flex flex-col items-start gap-3">
        <p className="text-sm text-ui-muted">멤버 목록을 불러오지 못했습니다</p>
        <Button
          size="sm"
          color="neutral"
          disabled={members.isFetching}
          onClick={() => void members.refetch()}
        >
          다시 시도
        </Button>
      </div>
    ) : (
      <p role="status" className="text-sm text-ui-muted">
        불러오는 중…
      </p>
    );
  }
  const active = members.data.filter((m) => !isDeactivated(m));
  const deactivated = members.data.filter(isDeactivated);
  return (
    <>
      <Table aria-label="멤버" narrow="stack">
        <TableHeader>
          <Column isRowHeader>핸들</Column>
          <Column>이름</Column>
          <Column>이메일</Column>
          <Column>역할</Column>
          <Column>2단계 인증</Column>
          <Column>가입일</Column>
          <Column align="end">
            <span className="sr-only">동작</span>
          </Column>
        </TableHeader>
        <TableBody>
          {active.map((m) => (
            <MemberLine
              key={m.id}
              member={m}
              viewerRole={viewerRole}
              onDeactivated={() => setDeactivatedAt((n) => n + 1)}
              focused={m.id === lastBack}
            />
          ))}
        </TableBody>
      </Table>
      {deactivated.length > 0 && (
        <DeactivatedMembers
          members={deactivated}
          viewerRole={viewerRole}
          toggleRef={groupRef}
          headingRef={headingRef}
          onReactivated={setReactivatedId}
        />
      )}
    </>
  );
}

function MemberLine({
  member,
  viewerRole,
  focused,
  onDeactivated,
}: {
  member: MemberRow;
  viewerRole: "owner" | "admin";
  focused: boolean;
  onDeactivated: () => void;
}) {
  const meId = useCachedMe()?.user.id;
  return (
    <Row id={member.id}>
      <Cell nowrap>
        @{member.handle}
        {member.id === meId && <span className="ml-1 text-xs font-normal text-ui-muted">(나)</span>}
      </Cell>
      <Cell>{member.displayName}</Cell>
      <Cell>
        {/* 좁은 화면에서 글자 단위로 끊지 않고 말줄임 — 전체 값은 툴팁 */}
        <span className="block max-w-48 truncate sm:max-w-64" title={member.email ?? undefined}>
          {member.email ?? "—"}
        </span>
      </Cell>
      <Cell nowrap>
        <RoleCell member={member} viewerRole={viewerRole} />
      </Cell>
      <Cell nowrap>{member.secondFactor ? "켜짐" : <span className="text-ui-muted">꺼짐</span>}</Cell>
      <Cell nowrap>{dateOf(member.createdAt)}</Cell>
      <Cell label="" align="end">
        <MemberRowActions
          member={member}
          viewerRole={viewerRole}
          onDeactivated={onDeactivated}
          focused={focused}
        />
      </Cell>
    </Row>
  );
}

/**
 * 「비활성 멤버 N」 접힌 묶음 — 줄마다 핸들·이름·이메일·역할, 손댈 수 있는 줄(비활성화와 같은 권한)이면 「활성화」·「제거」.
 * 역할 바꾸기·재설정 링크는 없다 — 서버가 비활성 대상을 없는 사람(404)으로 본다. 다시 활성화하면 줄이 표로 옮겨 간다.
 * 「모두 제거」는 손댈 수 있는 줄만 센다 — 서버도 그 역할만 숨긴다(비활성 항목 숨김 스펙 4.3·4.4)
 */
function DeactivatedMembers({
  members,
  viewerRole,
  toggleRef,
  headingRef,
  onReactivated,
}: {
  members: readonly MemberRow[];
  viewerRole: "owner" | "admin";
  toggleRef: RefObject<HTMLButtonElement | null>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onReactivated: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const focus = useHideFocus(
    () => toggleRef.current,
    () => headingRef.current,
  );
  const hiding = useHide({
    one: (id) => `/members/${id}/hide`,
    all: "/members/hide-inactive",
    apply: (qc, ids) =>
      qc.setQueryData<MemberRow[]>(qk.teamMembers, (list) => list?.filter((m) => !ids.includes(m.id))),
    invalidate: [qk.teamMembers],
  });
  const ids = members.map((m) => m.id);
  const hideable = members.filter((m) => canActOn(viewerRole, m.role)).map((m) => m.id);
  return (
    <section aria-label="비활성 멤버" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <Button
          size="sm"
          color="neutral"
          buttonStyle="plain"
          ref={toggleRef}
          className="self-start"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronRightIcon aria-hidden className={cn("transition-transform", open && "rotate-90")} />
          비활성 멤버 {members.length}
        </Button>
        {open && hideable.length > 0 && (
          <HideAllButton
            count={hideable.length}
            pending={hiding.pending}
            onHideAll={() => hiding.hideAll(hideable, () => focus.moveToHead(hideable))}
          />
        )}
      </div>
      {open && (
        <ul
          id={listId}
          className="flex flex-col [&>*:nth-last-child(n+2)]:border-b rounded-ui-lg border border-dashed"
        >
          {members.map((member) => (
            <DeactivatedLine
              key={member.id}
              member={member}
              viewerRole={viewerRole}
              onReactivated={onReactivated}
              hidePending={hiding.pending}
              hideRef={focus.register(member.id)}
              onHide={() => hiding.hide(member.id, () => focus.moveAfter(member.id, ids))}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function DeactivatedLine({
  member,
  viewerRole,
  onReactivated,
  hidePending,
  hideRef,
  onHide,
}: {
  member: MemberRow;
  viewerRole: "owner" | "admin";
  onReactivated: (id: string) => void;
  hidePending: boolean;
  hideRef: (el: HTMLButtonElement | null) => void;
  onHide: () => void;
}) {
  const reactivate = useSetMemberActive();
  const handle = `@${member.handle}`;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm text-ui-muted">
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        <span className="font-medium">{handle}</span>
        <span>{member.displayName}</span>
        <span className="max-w-full truncate" title={member.email ?? undefined}>
          {member.email ?? "—"}
        </span>
        <span>{ROLE_LABEL[member.role]}</span>
      </div>
      {canActOn(viewerRole, member.role) && (
        <Button
          size="sm"
          color="neutral"
          aria-label={`${handle} 활성화`}
          disabled={reactivate.isPending}
          onClick={() => reactivate.setActive(member.id, true, () => onReactivated(member.id))}
        >
          {reactivate.isPending ? "활성화하는 중…" : "활성화"}
        </Button>
      )}
      {canActOn(viewerRole, member.role) && (
        <HideButton name={handle} pending={hidePending} buttonRef={hideRef} onHide={onHide} />
      )}
    </li>
  );
}

/**
 * 역할 — owner 가 보는 owner 아닌 줄만 바꿀 수 있다(admin ↔ member). 바꾸는 중에는 잠근다.
 * 승격은 곧바로, **강등(admin → member)만** 확인을 거친다 — 강등하면 서버가 그 사람이 만든 쓰이지 않은 초대·재설정 링크를 폐기하고
 * 다시 올려도 살아나지 않는다(p4m-t7b o6). 셀렉트는 제어형이라 확인 전·취소 뒤에는 원래 값(관리자)을 보인다
 */
function RoleCell({ member, viewerRole }: { member: MemberRow; viewerRole: "owner" | "admin" }) {
  const change = useChangeRole();
  const [confirming, setConfirming] = useState(false);
  const selectRef = useRef<HTMLSelectElement>(null);
  if (viewerRole !== "owner" || member.role === "owner") return <>{ROLE_LABEL[member.role]}</>;
  const handle = `@${member.handle}`;
  return (
    <>
      <NativeSelect
        ref={selectRef}
        aria-label={`${handle} 역할`}
        value={member.role}
        disabled={change.isPending}
        onChange={(e) => {
          const role = e.target.value as "admin" | "member";
          if (member.role === "admin" && role === "member") setConfirming(true);
          else change.mutate({ userId: member.id, role });
        }}
      >
        <option value="member">{ROLE_LABEL.member}</option>
        <option value="admin">{ROLE_LABEL.admin}</option>
      </NativeSelect>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`${handle}의 역할을 ${ROLE_LABEL.member}로 변경할까요?`}
        description={`이 사람이 만든 초대 링크와 재설정 링크가 폐기됩니다. 다시 ${ROLE_LABEL.admin}로 변경해도 복원되지 않습니다.`}
        confirmLabel={`${ROLE_LABEL.member}로 변경`}
        pendingLabel="변경하는 중…"
        pending={change.isPending}
        destructive
        returnFocus={selectRef}
        onConfirm={() =>
          change.mutate({ userId: member.id, role: "member" }, { onSettled: () => setConfirming(false) })
        }
      />
    </>
  );
}

/**
 * 대기 중인(유효한) 초대 — 역할·만료·원문 앞 8자, 「폐기」(확인을 거친다). admin 은 member 초대만 폐기한다(서버가 막는다).
 * 폐기한 줄은 목록에서 빠진다 — 초점은 아래 줄의 「폐기」, 없으면 위 줄, 그것도 없으면 「초대」로
 */
function PendingInvites({
  viewerRole,
  inviteButton,
}: {
  viewerRole: "owner" | "admin";
  inviteButton: RefObject<HTMLButtonElement | null>;
}) {
  const qc = useQueryClient();
  const invites = useInvites();
  const revoke = useRevokeInvite();
  const id = useId();
  const [target, setTarget] = useState<Invite>();
  const returnFocus = useRef<HTMLElement | null>(null);
  const revokeButtons = useRef(new Map<string, HTMLButtonElement>());

  function confirm() {
    if (!target) return;
    const ids = (invites.data ?? []).map((i) => i.id).filter((i) => revokeButtons.current.has(i));
    const at = ids.indexOf(target.id);
    const neighbour = ids[at + 1] ?? ids[at - 1];
    revoke.mutate(target.id, {
      onSettled: () => {
        // 실패해도 이미 쓰였거나 폐기된 초대면 다시 받은 목록에 없다. 줄이 남았으면 누른 버튼으로 돌아간다
        const left = qc.getQueryData<Invite[]>(qk.invites)?.some((i) => i.id === target.id);
        if (!left)
          returnFocus.current = (neighbour && revokeButtons.current.get(neighbour)) || inviteButton.current;
        setTarget(undefined);
      },
    });
  }

  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-base font-semibold">
        대기 중인 초대
      </h2>
      {!invites.data ? (
        <p role="status" className="text-sm text-ui-muted">
          {invites.isError ? "초대 목록을 불러오지 못했습니다" : "불러오는 중…"}
        </p>
      ) : invites.data.length === 0 ? (
        <p className="text-sm text-ui-muted">대기 중인 초대가 없습니다</p>
      ) : (
        <ul className="flex flex-col [&>*:nth-last-child(n+2)]:border-b rounded-ui-lg border">
          {invites.data.map((invite: Invite) => {
            const role = invite.role ?? "member";
            return (
              <li
                key={invite.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
              >
                <span>
                  {ROLE_LABEL[role]} 초대{" "}
                  <code className="font-mono text-xs text-ui-muted">{invite.prefix}…</code>
                  <span className="text-ui-muted"> · 만료 {dateOf(invite.expiresAt)}</span>
                </span>
                {(viewerRole === "owner" || role === "member") && (
                  <Button
                    size="sm"
                    color="neutral"
                    buttonStyle="plain"
                    aria-label={`${invite.prefix} 초대 폐기`}
                    disabled={revoke.isPending}
                    ref={(el) => {
                      if (el) revokeButtons.current.set(invite.id, el);
                      else revokeButtons.current.delete(invite.id);
                    }}
                    onClick={(e) => {
                      returnFocus.current = e.currentTarget as HTMLElement;
                      setTarget(invite);
                    }}
                  >
                    폐기
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmDialog
        open={target !== undefined}
        onOpenChange={(open) => {
          if (!open) setTarget(undefined);
        }}
        title={`‘${target?.prefix ?? ""}…’ 초대를 폐기할까요?`}
        description="받은 사람이 이 초대 링크로 가입할 수 없게 되며, 되돌릴 수 없습니다."
        confirmLabel="폐기"
        pendingLabel="폐기하는 중…"
        pending={revoke.isPending}
        destructive
        returnFocus={returnFocus}
        onConfirm={confirm}
      />
    </section>
  );
}
