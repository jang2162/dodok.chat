import { Button, Checkbox } from "@develma/ui";
import type { MemberRow, TeamRole } from "@dodok/shared";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { IssuedLink, ONCE } from "./IssuedLink";
import { useIssueResetLink, useSetMemberActive } from "./mutations";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/**
 * 그 줄에 손댈 수 있는가(팀 스펙 2장·4장) — owner 는 owner 를 뺀 모두, admin 은 member 만. 서버가 같은 규칙으로 막는다
 */
export function canActOn(viewer: TeamRole, target: TeamRole): boolean {
  return viewer === "owner" ? target !== "owner" : viewer === "admin" && target === "member";
}

/**
 * 멤버 줄의 「재설정 링크」·「비활성화」 — 손댈 수 없는 줄이면 아무것도 그리지 않는다. 비활성화하면 이 줄이 표에서 사라지므로
 * 초점을 어디로 옮길지는 `onDeactivated` 를 받은 페이지가 정한다.
 */
export function MemberRowActions({
  member,
  viewerRole,
  focused = false,
  onDeactivated,
}: {
  member: MemberRow;
  viewerRole: TeamRole;
  /** 다시 활성화해 표로 돌아온 줄 — 그려지면 「비활성화」가 초점을 받는다 */
  focused?: boolean;
  onDeactivated?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const deactivate = useSetMemberActive();
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focused) return;
    const el = buttonRef.current;
    el?.focus();
    // 표(react-aria)는 처음 초점이 들어오면 첫 줄로 옮긴다 — 다음 그림에 다시 준다
    const frame = requestAnimationFrame(() => el?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focused]);
  if (!canActOn(viewerRole, member.role)) return null;
  const handle = `@${member.handle}`;
  return (
    <div className="flex justify-end gap-1">
      <ResetLinkDialog member={member} canResetSecondFactor={viewerRole === "owner"} />
      <Button
        size="sm"
        color="neutral"
        buttonStyle="plain"
        ref={buttonRef}
        aria-label={`${handle} 비활성화`}
        onClick={() => setConfirming(true)}
      >
        비활성화
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`${handle} 계정을 비활성화할까요?`}
        description={"로그인할 수 없게 됩니다."}
        confirmLabel="비활성화"
        pendingLabel="비활성화하는 중…"
        pending={deactivate.isPending}
        destructive
        returnFocus={buttonRef}
        onConfirm={() =>
          deactivate.setActive(member.id, false, () => {
            setConfirming(false);
            onDeactivated?.();
          })
        }
      />
    </div>
  );
}

/**
 * 「재설정 링크」 — 확인 뒤 만든다(같은 사람의 앞 링크는 서버가 폐기한다) → 링크를 한 번만 보인다(초대와 같은 꼴).
 * 발급 중·링크가 보이는 동안은 닫지 않는다. 2단계 인증까지 푸는 것은 소유자만 고른다 — 관리자가 둘 다 풀 수 있으면 그 멤버로 로그인해
 * DM 을 읽을 수 있다
 */
function ResetLinkDialog({
  member,
  canResetSecondFactor,
}: {
  member: MemberRow;
  canResetSecondFactor: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [resetSecondFactor, setResetSecondFactor] = useState(false);
  const [url, setUrl] = useState<string>();
  const issue = useIssueResetLink(member.id, setUrl);
  const handle = `@${member.handle}`;

  function close() {
    setOpen(false);
    setUrl(undefined);
    setResetSecondFactor(false);
    issue.reset();
  }

  return (
    <>
      <Button
        size="sm"
        color="neutral"
        buttonStyle="plain"
        aria-label={`${handle} 재설정 링크`}
        onClick={() => setOpen(true)}
      >
        재설정 링크
      </Button>
      <AppDialog
        open={open}
        onOpenChange={(next) => {
          if (next) setOpen(true);
          else if (!issue.isPending && !url) close();
        }}
        title={url ? "재설정 링크를 만들었습니다" : "비밀번호 재설정 링크"}
        description={
          url
            ? `${ONCE} 24시간 안에 한 번만 사용할 수 있습니다.`
            : "이전 재설정 링크는 사용할 수 없게 됩니다."
        }
        showCloseButton={!url}
        busy={issue.isPending}
      >
        {url ? (
          <IssuedLink url={url} onDone={close} />
        ) : (
          <div className="grid gap-4">
            {canResetSecondFactor && (
              <div className="grid gap-1">
                <Checkbox
                  isSelected={resetSecondFactor}
                  onChange={setResetSecondFactor}
                  isDisabled={issue.isPending}
                >
                  2단계 인증도 초기화
                </Checkbox>
                <p className="pl-6 text-sm text-ui-muted">
                  기기와 복구 코드를 모두 잃은 멤버에게만 사용하세요.
                </p>
              </div>
            )}
            <DialogActions>
              <Button color="neutral" disabled={issue.isPending} onClick={close}>
                취소
              </Button>
              <Button disabled={issue.isPending} onClick={() => issue.mutate({ resetSecondFactor })}>
                {issue.isPending ? "만드는 중…" : "링크 만들기"}
              </Button>
            </DialogActions>
          </div>
        )}
      </AppDialog>
    </>
  );
}
