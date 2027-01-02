import { Alert, Button } from "@develma/ui";
import { useAppApproval } from "@sillplate/auth/react";
import { AuthCard } from "./AuthCard";
import { AuthGate } from "./AuthGate";
import { authClient } from "./client";
import { Disclosure, FormError } from "./fields";
import { appLink } from "./passkeyWay";

const TITLE = "dodok 앱에 로그인";

/**
 * 데스크톱 앱이 브라우저로 여는 확인 화면(`/sign-in/app#<요청>`). 이 브라우저가 이미 로그인돼 있어도 패스키로 다시 확인한다 — 남이 보낸 링크를
 * 연 것만으로 승인되지 않게. 이 브라우저는 로그인시키지 않는다
 */
export function AppApprovalPage() {
  return <AuthGate title={TITLE}>{() => <Approval />}</AuthGate>;
}

function Approval() {
  const { step, approval, busy, error, approve } = useAppApproval({ client: authClient });

  if (step === "checking")
    return (
      <AuthCard title={TITLE}>
        <p role="status" className="text-sm text-ui-muted">
          불러오는 중…
        </p>
      </AuthCard>
    );

  if (step === "expired")
    return (
      <AuthCard
        title="만료된 로그인 요청입니다"
        description="dodok 앱에서 「패스키로 로그인」을 다시 누르세요."
      >
        {error?.kind === "app_code_exhausted" && <FormError error={error.message} />}
        <Button onClick={() => appLink.open(appLink.show())}>dodok 앱으로 돌아가기</Button>
      </AuthCard>
    );

  if (approval) {
    const { user, code } = approval;
    return (
      <AuthCard title="앱으로 돌아가 로그인하세요">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{user.name}</p>
            <p className="truncate text-xs text-ui-muted">{user.email ?? user.username}</p>
          </div>
          <Button size="sm" color="neutral" disabled={busy} onClick={() => void approve()}>
            다른 계정 사용
          </Button>
        </div>
        <Button onClick={() => appLink.open(appLink.back(approval))}>dodok 앱으로 돌아가기</Button>
        <Disclosure label="앱이 열리지 않으면 숫자로 로그인">
          <p
            aria-label="앱에 입력할 숫자"
            className="rounded-ui border py-3 text-center font-mono text-3xl font-semibold tracking-widest"
          >
            {code.slice(0, 3)} {code.slice(3)}
          </p>
          <p className="text-sm text-ui-muted">
            5분 안에 dodok 앱에 입력하세요. 다른 사람에게 알려 주지 마세요. 알려 주면 그 사람이 이 계정으로
            로그인합니다.
          </p>
        </Disclosure>
      </AuthCard>
    );
  }

  return (
    <AuthCard title={TITLE} description="dodok 앱에서 「패스키로 로그인」을 눌러 열린 화면입니다.">
      <Alert color="warn">직접 누르지 않았다면 이 창을 닫으세요. 다른 사람이 보낸 링크일 수 있습니다.</Alert>
      <FormError error={error?.message} />
      <Button loading={busy} onClick={() => void approve()}>
        패스키로 확인
      </Button>
      <p className="text-sm text-ui-muted">등록한 패스키가 없으면 앱에서 비밀번호로 로그인하세요.</p>
    </AuthCard>
  );
}
