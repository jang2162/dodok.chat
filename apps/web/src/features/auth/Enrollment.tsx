import { Button, CopyField, Field, List, ListItem, SystemIcon } from "@develma/ui";
import {
  type AuthError,
  type EnrollmentState,
  type FactorMethod,
  type SessionUser,
  useEnrollment,
} from "@sillplate/auth/react";
import { type FormEvent, useState } from "react";
import { AuthCard } from "./AuthCard";
import { authClient } from "./client";
import { CODE_MISSING, CodeField, FormError, isShortCode } from "./fields";
import { QrCode } from "./QrCode";
import { RecoveryCodes } from "./RecoveryCodes";

const WAYS: { method: FactorMethod; name: string; hint: string }[] = [
  { method: "passkey", name: "패스키", hint: "지문, 얼굴, PIN으로 로그인합니다." },
  { method: "totp", name: "인증 앱", hint: "로그인할 때 6자리 코드를 입력합니다." },
];

/** 2단계 인증이 필수인 서버에서 등록해야 로그인되는 사람의 화면(로그인, 가입, 첫 설정). 복구 코드를 다 볼 때까지 여기 있는다 */
export function EnrollPage({
  methods,
  onDone,
  onExpired,
  onLeave,
}: {
  methods: readonly FactorMethod[];
  onDone: (user: SessionUser) => void;
  /** 마칠 시간이 지났다 — 비밀번호부터 다시 */
  onExpired: (error: AuthError) => void;
  /** 다른 계정으로. 가입과 첫 설정에서는 주지 않는다 */
  onLeave?: () => void;
}) {
  const enrollment = useEnrollment({ methods, client: authClient, onDone, onExpired });

  if (enrollment.step === "recovery_codes")
    return (
      <AuthCard title="복구 코드">
        <RecoveryCodes codes={enrollment.recoveryCodes} />
        <Button onClick={enrollment.finish}>완료</Button>
      </AuthCard>
    );
  if (enrollment.step === "totp")
    return (
      <AuthCard title="인증 앱 등록">
        <TotpForm enrollment={enrollment} />
      </AuthCard>
    );
  const start = { passkey: () => enrollment.addPasskey(), totp: () => enrollment.startTotp() };
  return (
    <AuthCard title="2단계 인증 등록" description="이 서버는 2단계 인증을 등록해야 로그인할 수 있습니다.">
      <div className="rounded-ui border p-1">
        <List divider wrap aria-label="2단계 인증 등록">
          {WAYS.filter(({ method }) => enrollment.methods.includes(method)).map(({ method, name, hint }) => (
            <ListItem
              key={method}
              title={name}
              action={<SystemIcon name="chevronRight" />}
              isDisabled={enrollment.busy}
              onClick={() => void start[method]()}
            >
              {hint}
            </ListItem>
          ))}
        </List>
      </div>
      <FormError error={enrollment.error?.message} />
      {onLeave && (
        <Button color="neutral" buttonStyle="plain" onClick={onLeave}>
          다른 계정으로 로그인
        </Button>
      )}
    </AuthCard>
  );
}

/** 네 글자씩 띄운다 — 앱에 손으로 옮겨 적기 쉽고, 앱은 띄어쓰기를 무시한다 */
const grouped = (secret: string) => secret.replace(/(.{4})(?=.)/g, "$1 ");

/** 인증 앱에 넣고, 앱에 나온 코드로 확인한다. 보안 설정의 창에서도 쓴다 */
export function TotpForm({ enrollment }: { enrollment: EnrollmentState }) {
  const { totp, busy, error } = enrollment;
  const [code, setCode] = useState("");
  const [missing, setMissing] = useState(false);
  const wrong = error?.kind === "second_factor_invalid" ? error.message : undefined;

  function submit(e: FormEvent) {
    e.preventDefault();
    const short = isShortCode(code);
    setMissing(short);
    if (!short) void enrollment.submitCode(code);
  }

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4">
      <p className="text-sm text-ui-muted">인증 앱으로 QR 코드를 스캔하세요.</p>
      <QrCode text={totp?.uri ?? ""} label="인증 앱에 등록하는 QR 코드" />
      <Field label="직접 입력할 키">
        <CopyField value={grouped(totp?.secret ?? "")} className="font-mono" />
      </Field>
      <CodeField
        label="앱에 표시된 코드"
        autoFocus
        value={code}
        onChange={setCode}
        error={missing ? CODE_MISSING : wrong}
      />
      <FormError error={wrong === undefined ? error?.message : undefined} />
      <Button type="submit" loading={busy}>
        등록
      </Button>
      <Button color="neutral" buttonStyle="plain" onClick={enrollment.back}>
        이전
      </Button>
    </form>
  );
}
