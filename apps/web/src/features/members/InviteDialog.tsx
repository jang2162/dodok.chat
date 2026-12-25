import { Button, Radio, RadioGroup } from "@develma/ui";
import { Field } from "@/ui/field";
import type { TeamRole } from "@dodok/shared";
import { UserPlusIcon } from "lucide-react";
import { type FormEvent, type RefObject, useState } from "react";
import { formError } from "@/api/formErrors";

import { IssuedLink, ONCE } from "./IssuedLink";
import { useIssueInvite } from "./mutations";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/**
 * 「초대」(팀 스펙 6장) — 역할을 고르고(owner 만, admin 은 member 고정) 링크를 만든다 → 링크를 한 번만 보인다.
 * 발급 중·링크가 보이는 동안은 닫지 않는다(Esc·바깥 클릭·X 없음) — 링크는 「복사했습니다」로만 버린다
 */
export function InviteDialog({
  viewerRole,
  triggerRef,
}: {
  viewerRole: TeamRole;
  /** 마지막 대기 초대를 폐기하면 초점이 오는 자리 */
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState<"admin" | "member">("member");
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState<string>();
  const issue = useIssueInvite(setUrl);
  const canPickRole = viewerRole === "owner";

  function reset() {
    setRole("member");
    setUrl(undefined);
    setError(undefined);
    issue.reset();
  }

  function onOpenChange(next: boolean) {
    if (!next && (issue.isPending || url)) return;
    setOpen(next);
    if (!next) reset();
  }

  function done() {
    setOpen(false);
    reset();
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (issue.isPending) return;
    setError(undefined);
    issue.mutate(canPickRole ? role : "member", { onError: (err) => setError(formError(err)) });
  }

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      trigger={
        <Button size="sm" {...(triggerRef ? { ref: triggerRef } : {})}>
          <UserPlusIcon />
          초대
        </Button>
      }
      title={url ? "초대 링크를 만들었습니다" : "멤버 초대"}
      description={url ? `${ONCE} 7일 안에 한 번만 사용할 수 있습니다.` : undefined}
      showCloseButton={!url}
      busy={issue.isPending}
    >
      {url ? (
        <IssuedLink url={url} onDone={done} />
      ) : (
        <form onSubmit={submit} className="grid gap-4">
          {canPickRole ? (
            <Field label="역할">
              <RadioGroup value={role} onChange={(v) => setRole(v as "admin" | "member")}>
                <Radio value="member">멤버</Radio>
                <Radio value="admin">관리자</Radio>
              </RadioGroup>
            </Field>
          ) : (
            <p className="text-sm text-ui-muted">관리자는 소유자만 초대할 수 있습니다.</p>
          )}
          {error !== undefined && (
            <p role="alert" className="text-sm text-ui-danger-text">
              {error}
            </p>
          )}
          <DialogActions>
            <Button type="submit" disabled={issue.isPending}>
              {issue.isPending ? "만드는 중…" : "링크 만들기"}
            </Button>
          </DialogActions>
        </form>
      )}
    </AppDialog>
  );
}
