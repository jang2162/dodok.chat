import { Alert, Button } from "@develma/ui";
import { useRecovery } from "@sillplate/auth/react";
import { type FormEvent, useState } from "react";
import { AuthCard } from "./AuthCard";
import { AuthGate } from "./AuthGate";
import { authClient } from "./client";
import { AuthField, CONFIRM_MISMATCH, FormError, PASSWORD_HINT, passwordProblem } from "./fields";
import { InviteInvalid } from "./invite";
import { useToLogin } from "./mutations";

const TITLE = "비밀번호 재설정";

/**
 * `/recover#<키>` — 관리자가 화면에서 만들었거나 서버의 명령(`admin reset-link`)이 낸 재설정 링크. 키는 읽은 뒤 주소에서 지운다.
 * 마쳐도 로그인시키지 않는다 — 링크를 가진 것만으로 2단계 인증을 건너뛰게 된다
 */
export function RecoverPage() {
  return <AuthGate title={TITLE}>{() => <RecoverForm />}</AuthGate>;
}

function RecoverForm() {
  const toLogin = useToLogin();
  const recovery = useRecovery({
    client: authClient,
    onDone: (username) =>
      toLogin({ login: username, text: "비밀번호를 변경했습니다. 새 비밀번호로 로그인하세요." }),
  });
  const { step, error, busy } = recovery;
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [touched, setTouched] = useState({ password: false, confirm: false });

  if (step === "checking")
    return (
      <AuthCard title={TITLE}>
        <p role="status" className="text-sm text-ui-muted">
          링크를 확인하는 중…
        </p>
      </AuthCard>
    );
  if (step === "key") {
    // 키를 확인하지 못한 것(연결, 시도 횟수)이면 다시 해 볼 수 있다
    if (error && error.kind !== "recovery_key_invalid")
      return (
        <AuthCard title={TITLE}>
          <FormError error={error.message} />
          <Button
            color="neutral"
            loading={busy}
            onClick={() => void recovery.submitKey(recovery.rejectedKey)}
          >
            다시 시도
          </Button>
        </AuthCard>
      );
    return <InviteInvalid kind="reset" />;
  }

  const tooShort = passwordProblem(password);
  const mismatch = confirm === password ? undefined : CONFIRM_MISMATCH;

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setTouched({ password: true, confirm: true });
    if (tooShort === undefined && mismatch === undefined) void recovery.submit(password);
  }

  return (
    <AuthCard title={TITLE} description={`${recovery.username} 계정의 새 비밀번호를 입력하세요.`}>
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        {/* 비밀번호 관리자가 어느 계정의 것인지 알게 한다 */}
        <input
          type="text"
          name="username"
          autoComplete="username"
          value={recovery.username}
          readOnly
          hidden
        />
        {recovery.resetsSecondFactor && (
          <Alert color="warn" live="polite">
            비밀번호를 변경하면 인증 앱, 복구 코드, 패스키가 모두 삭제됩니다.
          </Alert>
        )}
        <AuthField
          label="새 비밀번호"
          type="password"
          autoComplete="new-password"
          autoFocus
          hint={PASSWORD_HINT}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onBlur={() => setTouched((t) => ({ ...t, password: true }))}
          error={error?.fields.password ?? (touched.password ? tooShort : undefined)}
          disabled={busy}
        />
        <AuthField
          label="비밀번호 확인"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          onBlur={() => setTouched((t) => ({ ...t, confirm: true }))}
          error={touched.confirm ? mismatch : undefined}
          disabled={busy}
        />
        <p className="text-sm text-ui-muted">변경하면 로그인된 모든 기기에서 로그아웃됩니다.</p>
        <FormError error={error?.fields.password === undefined ? error?.message : undefined} />
        <Button type="submit" loading={busy}>
          비밀번호 변경
        </Button>
      </form>
    </AuthCard>
  );
}
