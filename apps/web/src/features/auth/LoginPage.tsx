import { Alert, Button } from "@develma/ui";
import { AuthError, type SessionUser, useSignIn } from "@sillplate/auth/react";
import { useQueryClient } from "@tanstack/react-query";
import { Navigate, type RegisteredRouter, getRouteApi, useRouterState } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { qk, useMe } from "@/api/queries";
import { tellTabs } from "@/app/session";
import { cn } from "@/lib/utils";

import { AuthCard } from "./AuthCard";
import { AuthGate, type LoginConfig } from "./AuthGate";
import { authClient } from "./client";
import { EnrollPage } from "./Enrollment";
import { AuthField, FormError, OrDivider } from "./fields";
import { RecoveryCodes } from "./RecoveryCodes";
import { SecondStep } from "./SecondStep";

const route = getRouteApi("/login");
const TITLE = "로그인";

/** 서버는 로그인됐다는데 me 가 401 이면 쿠키가 안 구워진 것이다(http 에서 secureCookie 등) */
const NO_SESSION = "로그인했지만 세션을 확인하지 못했습니다";

/**
 * 로그인 — 비밀번호, 켜 둔 2단계 인증, 패스키. 2단계 인증이 필수인데 아직 없으면 여기서 등록한다.
 * 이동은 me 가 풀린 것을 보고 이 한 곳에서만 한다. 복구 코드를 보이는 동안에는 이미 로그인돼 있어도 떠나지 않는다 — 다시 볼 수 없다
 */
export function LoginPage() {
  const { next } = route.useSearch();
  const me = useMe();
  const qc = useQueryClient();
  const [entered, setEntered] = useState(false);

  function enter(user: SessionUser) {
    setEntered(true);
    tellTabs(user.id);
    void qc.invalidateQueries({ queryKey: qk.me }).then(() => {
      if (qc.getQueryState(qk.me)?.status === "success") return;
      setEntered(false);
      startOver(new AuthError("unexpected", NO_SESSION));
    });
  }
  const signIn = useSignIn({ client: authClient, onDone: enter });
  const { step, startOver } = signIn;
  const keeps = !entered && (step === "enroll" || step === "recovery_codes");

  // next 는 검색 문자열까지 담은 앱 안 경로라 `to` 가 아니라 `href` 로 간다(제네릭은 `to` 를 선택으로 만든다)
  if (me.isSuccess && !keeps)
    return <Navigate<RegisteredRouter, string, string> href={next ?? "/"} replace />;

  return (
    <AuthGate title={TITLE}>
      {(config) => {
        if (config.setup?.required) return <Navigate to="/setup" replace />;
        if (step === "enroll")
          return (
            <EnrollPage
              methods={signIn.enrollable}
              onDone={enter}
              onExpired={startOver}
              onLeave={() => startOver()}
            />
          );
        if (step === "recovery_codes")
          return (
            <AuthCard title="복구 코드">
              <RecoveryCodes codes={signIn.recoveryCodes} />
              <Button onClick={signIn.finish}>완료</Button>
            </AuthCard>
          );
        if (step !== "password") return <SecondStep signIn={{ ...signIn, busy: signIn.busy || entered }} />;
        return (
          <PasswordStep
            config={config}
            busy={signIn.busy || entered}
            error={signIn.error}
            onSubmit={(input) => void signIn.submitPassword(input)}
            onPasskey={() => void signIn.signInWithPasskey()}
          />
        );
      }}
    </AuthGate>
  );
}

function PasswordStep({
  config,
  busy,
  error,
  onSubmit,
  onPasskey,
}: {
  config: LoginConfig;
  busy: boolean;
  error: AuthError | null;
  onSubmit: (input: { login: string; password: string }) => void;
  onPasskey: () => void;
}) {
  const notice = useRouterState({ select: (s) => s.location.state.loginNotice });
  const [login, setLogin] = useState(notice?.login ?? "");
  const [password, setPassword] = useState("");
  const passwordRef = useRef<HTMLInputElement>(null);
  const ready = login.trim() !== "" && password !== "";
  // 실패하면 비워진 비밀번호 칸으로 초점을 옮긴다 — 누른 버튼이 비활성으로 바뀌며 초점이 body 로 떨어지지 않게
  useEffect(() => {
    if (error) passwordRef.current?.focus();
  }, [error]);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ready || busy) return;
    onSubmit({ login: login.trim(), password });
    setPassword("");
  }

  return (
    <AuthCard title={TITLE}>
      {notice && !error && (
        <Alert color="success" live="polite">
          {notice.text}
        </Alert>
      )}
      <form onSubmit={submit} className="flex flex-col gap-4">
        <AuthField
          label="이메일 또는 사용자 이름"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus={notice === undefined}
          value={login}
          onChange={(e) => setLogin(e.target.value)}
          disabled={busy}
        />
        <AuthField
          label="비밀번호"
          hint="잊었으면 관리자에게 재설정 링크를 요청하세요."
          type="password"
          autoComplete="current-password"
          autoFocus={notice !== undefined}
          ref={passwordRef}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
        />
        {/* 계정이 없는지 비밀번호가 틀렸는지 서버가 가르지 않는다 — 한 칸의 오류로 붙이지 않는다 */}
        <FormError error={error?.message} />
        <Button type="submit" loading={busy} disabled={!ready && !busy}>
          로그인
        </Button>
      </form>
      {/* 이 서버에 패스키를 등록한 사람이 있을 때만 온다 */}
      {config.methods.includes("passkey") && authClient.supportsPasskeys() && (
        <>
          <OrDivider />
          <Button color="neutral" disabled={busy} onClick={onPasskey}>
            패스키로 로그인
          </Button>
        </>
      )}
      {config.localToken && <LocalTokenHint />}
    </AuthCard>
  );
}

/** 늘 누르던 자리에서 바뀐 방법을 알린다. 로컬 토큰을 쓰던 서버에만 있다 — 다음 버전에서 지운다 */
function LocalTokenHint() {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-3 border-t pt-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? "login-token-hint" : undefined}
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 self-start rounded-ui-sm text-sm text-ui-muted outline-none hover:text-ui-fg focus-visible:ring-2 focus-visible:ring-ui-focus"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-4 transition-transform", open ? "rotate-0" : "-rotate-90")}
        />
        소유자 로컬 토큰으로 로그인
      </button>
      {open && (
        <p id="login-token-hint" className="text-sm text-ui-muted">
          위의 칸에 입력하세요. 사용자 이름은 <b className="font-medium text-ui-fg">owner</b>, 비밀번호는 로컬
          토큰입니다.
        </p>
      )}
    </div>
  );
}
