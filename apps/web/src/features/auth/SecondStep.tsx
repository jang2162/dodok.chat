import { Alert, Button } from "@develma/ui";
import type { SignInState } from "@sillplate/auth/react";
import { type FormEvent, useState } from "react";
import { trayName } from "@/desktop/AppSettings";
import { AuthCard } from "./AuthCard";
import { CODE_MISSING, CodeField, FormError, OrDivider, RecoveryCodeField, isShortCode } from "./fields";
import { type PasskeyWay, usePasskeyWay } from "./passkeyWay";

/** 비밀번호를 맞힌 뒤의 둘째 단계 — 켜 둔 수단만 보인다. 마치지 않으면 로그인한 것이 아니다 */
export function SecondStep({
  signIn,
  publicUrl,
  onPasskey,
}: {
  signIn: SignInState;
  publicUrl: string | null;
  onPasskey: (way: PasskeyWay) => void;
}) {
  const { way, info } = usePasskeyWay(publicUrl);
  const { step, busy, error } = signIn;
  // 브라우저가 패스키를 모르면 이미 빠져 있다. 공개 주소가 아닌 주소로 연결한 앱에서는 여기서 뺀다
  const methods =
    way === "none" && signIn.methods.length > 1
      ? signIn.methods.filter((m) => m !== "passkey")
      : signIn.methods;
  const [code, setCode] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [missing, setMissing] = useState(false);
  const has = (method: (typeof methods)[number]) => methods.includes(method);

  function show(next: "second_factor" | "recovery_code") {
    setMissing(false);
    signIn.show(next);
  }
  // 코드 칸에 붙일 오류와 그 밖의 오류(연결, 시도 횟수, 패스키)를 나눈다
  const wrong = error?.kind === "second_factor_invalid" ? error.message : undefined;
  const other = <FormError error={wrong === undefined ? error?.message : undefined} />;
  const passkey = (color: "primary" | "neutral") => (
    <Button color={color} loading={busy} onClick={() => onPasskey(way)}>
      패스키로 로그인
    </Button>
  );
  const plain = (label: string, onClick: () => void) => (
    <Button color="neutral" buttonStyle="plain" onClick={onClick}>
      {label}
    </Button>
  );
  const leave = plain("다른 계정으로 로그인", () => signIn.startOver());

  // 기기를 쓸 수 없고 복구 코드도 다 썼다 — 서버의 주소를 바꾸면 패스키가 이렇게 된다
  if (methods.length === 0)
    return (
      <AuthCard title="2단계 인증">
        <Alert color="warn" live="polite">
          사용할 수 있는 인증 방법이 없습니다. 소유자에게 2단계 인증 초기화를 요청하세요.
        </Alert>
        {leave}
      </AuthCard>
    );

  // 패스키밖에 없는 사람이 그것을 모르는 옛 앱으로 들어왔다 — 업데이트할 때까지 복구 코드로 들어온다
  if (way === "update" && !has("totp") && has("passkey") && step !== "recovery_code")
    return (
      <AuthCard title="2단계 인증">
        <Alert color="info">
          이 버전의 앱에서는 패스키를 사용할 수 없습니다. {trayName(info)}의 dodok 아이콘에서 앱을
          업데이트하세요.
        </Alert>
        {has("recovery_code") && (
          <Button color="neutral" onClick={() => show("recovery_code")}>
            복구 코드로 로그인
          </Button>
        )}
        {plain("처음으로", () => signIn.startOver())}
      </AuthCard>
    );

  if (step === "recovery_code" || (!has("totp") && !has("passkey"))) {
    const submit = (e: FormEvent) => {
      e.preventDefault();
      const empty = recoveryCode.trim() === "";
      setMissing(empty);
      if (!empty) void signIn.submitRecoveryCode(recoveryCode);
    };
    return (
      <AuthCard title="2단계 인증">
        <form noValidate onSubmit={submit} className="flex flex-col gap-4">
          <RecoveryCodeField
            autoFocus
            value={recoveryCode}
            onChange={setRecoveryCode}
            error={missing ? "복구 코드를 입력하세요." : wrong}
          />
          {other}
          <Button type="submit" loading={busy}>
            로그인
          </Button>
          {has("totp")
            ? plain("인증 앱의 코드로 로그인", () => show("second_factor"))
            : has("passkey") && way !== "update"
              ? plain("패스키로 로그인", () => show("second_factor"))
              : leave}
        </form>
      </AuthCard>
    );
  }

  const recovery = has("recovery_code") && plain("복구 코드로 로그인", () => show("recovery_code"));
  if (!has("totp"))
    return (
      <AuthCard title="2단계 인증">
        {other}
        {passkey("primary")}
        {recovery}
      </AuthCard>
    );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const short = isShortCode(code);
    setMissing(short);
    if (!short) void signIn.submitCode(code);
  };
  return (
    <AuthCard title="2단계 인증">
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <CodeField
          label="인증 앱의 코드"
          autoFocus
          value={code}
          onChange={setCode}
          error={missing ? CODE_MISSING : wrong}
        />
        {other}
        <Button type="submit" loading={busy}>
          로그인
        </Button>
        {has("passkey") && way !== "update" && (
          <>
            <OrDivider />
            {passkey("neutral")}
          </>
        )}
        {recovery}
      </form>
    </AuthCard>
  );
}
