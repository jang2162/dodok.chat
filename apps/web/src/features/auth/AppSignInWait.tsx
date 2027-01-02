import { Alert, Button } from "@develma/ui";
import type { AppSignInState } from "@sillplate/auth/react";
import { type FormEvent, useState } from "react";
import { AuthCard } from "./AuthCard";
import { CodeField, Disclosure, FormError, isShortCode } from "./fields";

const TITLE = "브라우저에서 확인하세요";

/** 데스크톱 앱이 브라우저에서 확인하기를 기다리는 화면. 돌아온 링크로 저절로 로그인되고, 오지 않으면 숫자를 옮겨 적는다 */
export function AppSignInWait({ app, entering }: { app: AppSignInState; entering: boolean }) {
  const [code, setCode] = useState("");
  const [missing, setMissing] = useState(false);
  const busy = app.busy || entering;
  const { error } = app;

  const otherWay = (
    <Button color="neutral" buttonStyle="plain" disabled={busy} onClick={app.cancel}>
      다른 방법으로 로그인
    </Button>
  );
  if (app.step === "expired")
    return (
      <AuthCard title={TITLE}>
        <Alert color="danger" live="assertive">
          {error?.message}
        </Alert>
        <Button loading={busy} onClick={() => void app.start()}>
          패스키로 다시 로그인
        </Button>
        {otherWay}
      </AuthCard>
    );

  function submit(e: FormEvent) {
    e.preventDefault();
    const short = isShortCode(code);
    setMissing(short);
    if (!short) void app.submitCode(code);
  }
  const wrong = error?.kind === "app_code_invalid" ? error.message : undefined;
  return (
    <AuthCard title={TITLE} description="브라우저에서 패스키로 확인하면 이 앱으로 돌아옵니다.">
      <FormError error={wrong === undefined ? error?.message : undefined} />
      <Button color="neutral" disabled={busy} onClick={() => void app.reopen()}>
        브라우저 다시 열기
      </Button>
      {otherWay}
      <Disclosure label="앱으로 돌아오지 않으면 숫자로 로그인">
        <form noValidate onSubmit={submit} className="flex flex-col gap-4">
          <CodeField
            label="브라우저에 나온 숫자"
            autoFocus
            value={code}
            onChange={setCode}
            error={missing ? "숫자 여섯 자리를 입력하세요." : wrong}
          />
          <Button type="submit" loading={busy}>
            로그인
          </Button>
        </form>
      </Disclosure>
    </AuthCard>
  );
}
