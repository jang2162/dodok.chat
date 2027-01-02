import { Alert, Button, CopyField, Field, Radio, RadioGroup } from "@develma/ui";
import {
  type SessionUser,
  type SignInPolicy,
  useEnrollment,
  useSetup,
  type AuthPageConfig,
} from "@sillplate/auth/react";
import { Navigate } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { tellTabs } from "@/app/session";
import { AuthCard } from "./AuthCard";
import { AuthGate } from "./AuthGate";
import { authClient } from "./client";
import { EnrollPage } from "./Enrollment";
import { AuthField, CONFIRM_MISMATCH, FormError, PASSWORD_HINT, passwordProblem } from "./fields";
import { useEnterAsNew, useToLogin } from "./mutations";

const TITLE = "초기 설정";
const SHOW_LOG = "docker compose logs app";
const NEW_KEY = "docker compose exec app dodok-server setup key";

/**
 * `/setup#<키>` — 새 서버의 첫 설정. 키는 서버의 로그에만 나온다. 워크스페이스의 이름, 로그인 방식, 소유자의 계정을 정하면 끝나고 다시
 * 열리지 않는다
 */
export function SetupPage() {
  return (
    <AuthGate title={TITLE}>
      {(config) => (config.setup?.required ? <Steps config={config} /> : <Navigate to="/login" replace />)}
    </AuthGate>
  );
}

function Steps({ config }: { config: AuthPageConfig }) {
  const enterAsNew = useEnterAsNew();
  const toLogin = useToLogin();
  // 비밀번호만 쓰기로 했으면 패스키를 한 번 권한다 — 이미 로그인됐으니 건너뛰어도 된다
  const offersPasskey = config.secondFactors.includes("passkey") && authClient.supportsPasskeys();
  const [offered, setOffered] = useState(false);
  function enter(user?: SessionUser) {
    if (user) tellTabs(user.id);
    enterAsNew();
  }
  const setup = useSetup({
    config,
    client: authClient,
    onDone: (user) => {
      if (!offersPasskey) return enter(user);
      tellTabs(user.id);
      setOffered(true);
    },
    onAlreadyDone: () => toLogin(),
  });
  const { step, rejectedKey, error, busy } = setup;
  const policies = config.setup?.required ? config.setup.signInPolicies : [];

  // 단계가 바뀌어도 적은 것이 남게 여기에 둔다
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const [policy, setPolicy] = useState<SignInPolicy>(policies[0] ?? "password");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitted, setSubmitted] = useState(false);
  // 링크로 왔다가 확인하지 못한 키를 다시 적지 않게 한다
  useEffect(() => {
    if (rejectedKey) setKey(rejectedKey);
  }, [rejectedKey]);

  if (offered) return <PasskeyOffer onDone={enter} />;
  if (step === "enroll")
    return (
      <EnrollPage
        methods={setup.methods}
        onDone={enter}
        onExpired={({ message }) => toLogin({ login: username.trim(), text: message })}
      />
    );
  if (step === "checking")
    return (
      <AuthCard title={TITLE}>
        <p role="status" className="text-sm text-ui-muted">
          설정 키를 확인하는 중…
        </p>
      </AuthCard>
    );
  if (step === "expired")
    return (
      <AuthCard title={TITLE}>
        <Alert color="warn" live="polite" title="설정 키가 만료되었습니다">
          서버에서 아래 명령을 실행하고 새 링크를 여세요. 키는 24시간 동안 사용할 수 있습니다.
        </Alert>
        <CopyField aria-label="명령" value={NEW_KEY} className="w-full" />
      </AuthCard>
    );
  if (step === "key") {
    const wrong = error?.kind === "setup_key_invalid" ? error.message : undefined;
    return (
      <AuthCard title={TITLE}>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            setSubmitted(key.trim() === "");
            if (key.trim() !== "") void setup.submitKey(key);
          }}
        >
          <AuthField
            label="설정 키"
            hint="서버 로그에 있습니다."
            placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            autoFocus
            value={key}
            onChange={(e) => setKey(e.target.value)}
            error={wrong ?? (submitted && key.trim() === "" ? "설정 키를 입력하세요." : undefined)}
          />
          <CopyField aria-label="명령" value={SHOW_LOG} size="sm" className="w-full" />
          <FormError error={wrong === undefined ? error?.message : undefined} />
          <Button type="submit" loading={busy}>
            다음
          </Button>
        </form>
      </AuthCard>
    );
  }

  const fields = error?.fields ?? {};
  const local = {
    name: name.trim() === "" ? "워크스페이스 이름을 입력하세요" : undefined,
    password: passwordProblem(password),
    confirm: confirm === password ? undefined : CONFIRM_MISMATCH,
  };
  const shown = (field: keyof typeof local) => (submitted ? local[field] : undefined);

  function submit(e: FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    if (Object.values(local).some((problem) => problem !== undefined)) return;
    void setup.submit({ organizationName: name, signInPolicy: policy, username, password });
  }

  return (
    <AuthCard title={TITLE}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <AuthField
          label="워크스페이스 이름"
          autoComplete="organization"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={fields.organizationName ?? shown("name")}
          disabled={busy}
        />
        {/* 고를 것이 하나면 묻지 않는다 */}
        {policies.length > 1 && (
          <Field label="로그인 방식">
            <RadioGroup
              value={policy}
              onChange={(value) => setPolicy(value as SignInPolicy)}
              isDisabled={busy}
            >
              <Radio value="password">비밀번호</Radio>
              <Radio value="password_and_second_factor">
                <Choice hint="모든 멤버가 인증 앱이나 패스키를 등록해야 합니다.">
                  비밀번호와 2단계 인증
                </Choice>
              </Radio>
            </RadioGroup>
          </Field>
        )}
        <h2 className="text-sm font-medium">소유자 계정</h2>
        <AuthField
          label="사용자 이름"
          hint="영문 소문자와 숫자로 3~32자. @멘션에도 사용합니다."
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          error={fields.username}
          disabled={busy}
        />
        <AuthField
          label="비밀번호"
          type="password"
          autoComplete="new-password"
          hint={PASSWORD_HINT}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={fields.password ?? shown("password")}
          disabled={busy}
        />
        <AuthField
          label="비밀번호 확인"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          error={shown("confirm")}
          disabled={busy}
        />
        {/* 칸에 붙인 오류는 되풀이하지 않는다 */}
        <FormError error={Object.keys(fields).length === 0 ? error?.message : undefined} />
        <Button type="submit" loading={busy}>
          설정 완료
        </Button>
      </form>
    </AuthCard>
  );
}

const Choice = ({ hint, children }: { hint: string; children: ReactNode }) => (
  <span className="flex flex-col gap-0.5">
    {children}
    <span className="text-sm text-ui-muted">{hint}</span>
  </span>
);

/** 첫 설정 바로 뒤. 비밀번호로도 계속 로그인할 수 있다 */
function PasskeyOffer({ onDone }: { onDone: () => void }) {
  const enrollment = useEnrollment({
    methods: ["passkey"],
    client: authClient,
    onDone: () => onDone(),
    onExpired: () => onDone(),
  });
  return (
    <AuthCard title="패스키 등록" description="다음부터 비밀번호 대신 지문, 얼굴, PIN으로 로그인합니다.">
      <FormError error={enrollment.error?.message} />
      <Button loading={enrollment.busy} onClick={() => void enrollment.addPasskey()}>
        패스키 등록
      </Button>
      <Button color="neutral" buttonStyle="plain" onClick={onDone}>
        나중에
      </Button>
    </AuthCard>
  );
}
