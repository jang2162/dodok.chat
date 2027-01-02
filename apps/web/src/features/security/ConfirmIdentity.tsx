import { Button } from "@develma/ui";
import type { ConfirmationState, SecurityOverview } from "@sillplate/auth/react";
import { type FormEvent, useState } from "react";
import { isDesktop } from "@/desktop/bridge";
import { authClient } from "@/features/auth/client";
import { AuthField, CodeField, FormError, RecoveryCodeField } from "@/features/auth/fields";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/** 비밀번호만(2단계 인증을 켜지 않은 사람), 비밀번호와 코드, 비밀번호와 복구 코드, 패스키 */
type Way = "password" | "totp" | "recovery" | "passkey";
const SWITCH: Record<Way, string> = {
  password: "비밀번호 사용",
  totp: "인증 앱의 코드 사용",
  recovery: "복구 코드 사용",
  passkey: "패스키 사용",
};

/** 이 사람이 지금 쓸 수 있는 방법 — 앞의 것을 먼저 보인다 */
function waysOf(overview: SecurityOverview): Way[] {
  const passkey: Way[] = overview.passkeys.length > 0 && authClient.supportsPasskeys() ? ["passkey"] : [];
  if (!overview.enabled) return ["password", ...passkey];
  return [
    ...(overview.totp ? (["totp"] as const) : []),
    ...passkey,
    ...(overview.recoveryCodesLeft > 0 ? (["recovery"] as const) : []),
  ];
}

/** 보안 설정을 바꾸기 전의 본인 확인 — 확인한 지 10분이 지났을 때만 나온다. 확인하면 하던 일이 이어진다 */
export function ConfirmIdentity(props: {
  confirmation: ConfirmationState;
  overview: SecurityOverview;
  /** 이 서버의 보안 설정을 브라우저로 연다 — 그 일을 아는 데스크톱 앱에만 있다 */
  openInBrowser?: (() => void) | undefined;
}) {
  const ways = waysOf(props.overview);
  return ways.length > 0 ? <Confirm {...props} ways={ways} /> : <NoWay {...props} />;
}

/** 수단이 패스키뿐이고 복구 코드도 남지 않은 사람이 패스키를 쓸 수 없는 곳(데스크톱 앱)에 있다 */
function NoWay({
  confirmation: { cancel },
  openInBrowser,
}: {
  confirmation: ConfirmationState;
  openInBrowser?: (() => void) | undefined;
}) {
  return (
    <AppDialog
      open
      title="본인 확인"
      description={
        isDesktop()
          ? "이 앱에서는 패스키로 확인할 수 없습니다. 브라우저에서 보안 설정을 변경하세요."
          : "이 브라우저에서는 패스키로 확인할 수 없습니다. 다른 브라우저에서 보안 설정을 변경하세요."
      }
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <DialogActions>
        <Button color="neutral" onClick={cancel}>
          취소
        </Button>
        {openInBrowser && (
          <Button
            onClick={() => {
              openInBrowser();
              cancel();
            }}
          >
            브라우저에서 열기
          </Button>
        )}
      </DialogActions>
    </AppDialog>
  );
}

function Confirm({ confirmation, ways }: { confirmation: ConfirmationState; ways: Way[] }) {
  const [way, setWay] = useState<Way>(ways[0]!);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  // 비밀번호부터 채운다. 창이 열린 채로 방법만 바꿨으면 누른 버튼이 사라지므로 새로 나온 칸으로 간다
  const [switched, setSwitched] = useState(false);
  const { busy, error, cancel } = confirmation;
  const wrongPassword = error?.kind === "invalid_credentials";
  const wrongCode = error?.kind === "second_factor_invalid" ? error.message : undefined;

  const others = ways.filter((w) => w !== way);
  const switches = others.length > 0 && (
    <div className="flex flex-wrap gap-1">
      {others.map((other) => (
        <Button
          key={other}
          size="sm"
          color="neutral"
          buttonStyle="plain"
          disabled={busy}
          onClick={() => {
            setSwitched(way !== "passkey");
            setWay(other);
          }}
        >
          {SWITCH[other]}
        </Button>
      ))}
    </div>
  );

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (way === "passkey") return void confirmation.submitPasskey();
    const second = way === "totp" ? { code } : way === "recovery" ? { recoveryCode } : {};
    void confirmation.submit({ password, ...second });
  }

  return (
    <AppDialog
      open
      title="본인 확인"
      description={way === "passkey" ? "지문, 얼굴, PIN으로 확인합니다." : undefined}
      busy={busy}
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        {way !== "passkey" && (
          <AuthField
            label="비밀번호"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            error={wrongPassword ? "비밀번호가 올바르지 않습니다" : undefined}
            disabled={busy}
          />
        )}
        {way === "totp" && (
          <CodeField
            label="인증 앱의 코드"
            value={code}
            onChange={setCode}
            error={wrongCode}
            autoFocus={switched}
          />
        )}
        {way === "recovery" && (
          <RecoveryCodeField
            value={recoveryCode}
            onChange={setRecoveryCode}
            error={wrongCode}
            autoFocus={switched}
          />
        )}
        <FormError error={wrongPassword || wrongCode !== undefined ? undefined : error?.message} />
        {switches}
        <DialogActions>
          <Button color="neutral" disabled={busy} onClick={cancel}>
            취소
          </Button>
          <Button type="submit" loading={busy}>
            {way === "passkey" ? "패스키로 확인" : "확인"}
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}
