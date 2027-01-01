import { Button } from "@develma/ui";
import { useAuthRequest } from "@sillplate/auth/react";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { authClient } from "@/features/auth/client";
import {
  AuthField,
  CONFIRM_MISMATCH,
  FormError,
  PASSWORD_HINT,
  passwordProblem,
} from "@/features/auth/fields";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/**
 * 비밀번호 바꾸기 — 이 브라우저를 뺀 로그인이 모두 끊긴다. 규칙에 어긋나면(두 칸이 다름 포함) 보내지 않는다. 칸 오류는 손댄 칸(blur)이나
 * 제출 뒤에만 보인다. 그사이 로그인이 끊겼으면 `onExpired`
 */
export function PasswordDialog({
  onClose,
  onChanged,
  onExpired,
}: {
  onClose: () => void;
  onChanged: () => void;
  onExpired: () => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [touched, setTouched] = useState({ current: false, next: false, confirm: false });
  const { busy, error, submit } = useAuthRequest(authClient.changePassword, onChanged);
  // 비밀번호 관리자가 어느 계정의 것인지 알게 한다 — 로그인하는 이름은 핸들과 다를 수 있다
  const account = useQuery({
    queryKey: ["loginName"],
    queryFn: () => authClient.session(),
    gcTime: 0,
    meta: { silent: true },
  }).data;
  const currentRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const wrong = error?.kind === "invalid_credentials";
  const ofNext = error?.fields.newPassword;

  useEffect(() => {
    if (error?.kind === "unauthenticated") onExpired();
    // 누른 버튼이 잠기며 잃은 초점을 고칠 칸으로 옮긴다
    else if (wrong) currentRef.current?.focus();
    else if (ofNext !== undefined) nextRef.current?.focus();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- 오류가 새로 왔을 때만
  }, [error]);

  const local = {
    current: current === "" ? "현재 비밀번호를 입력하세요" : undefined,
    next: passwordProblem(next),
    confirm: confirm === next ? undefined : CONFIRM_MISMATCH,
  };
  const shown = (field: keyof typeof local) => (touched[field] ? local[field] : undefined);
  const touch = (field: keyof typeof local) => () => setTouched((t) => ({ ...t, [field]: true }));

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setTouched({ current: true, next: true, confirm: true });
    if (Object.values(local).some((problem) => problem !== undefined)) return;
    void submit({ currentPassword: current, newPassword: next });
  }

  return (
    <AppDialog
      open
      title="비밀번호 변경"
      busy={busy}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <form onSubmit={save} noValidate className="flex flex-col gap-4">
        <input
          type="text"
          name="username"
          autoComplete="username"
          value={account?.email ?? account?.username ?? ""}
          readOnly
          hidden
        />
        <AuthField
          label="현재 비밀번호"
          type="password"
          autoComplete="current-password"
          ref={currentRef}
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          onBlur={touch("current")}
          error={wrong ? "현재 비밀번호가 올바르지 않습니다" : shown("current")}
          disabled={busy}
        />
        <AuthField
          label="새 비밀번호"
          type="password"
          autoComplete="new-password"
          hint={PASSWORD_HINT}
          ref={nextRef}
          value={next}
          onChange={(e) => setNext(e.target.value)}
          onBlur={touch("next")}
          error={ofNext ?? shown("next")}
          disabled={busy}
        />
        <AuthField
          label="새 비밀번호 확인"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          onBlur={touch("confirm")}
          error={shown("confirm")}
          disabled={busy}
        />
        <FormError error={wrong || ofNext !== undefined ? undefined : error?.message} />
        <DialogActions>
          <Button color="neutral" disabled={busy} onClick={onClose}>
            취소
          </Button>
          <Button type="submit" loading={busy}>
            변경
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}
