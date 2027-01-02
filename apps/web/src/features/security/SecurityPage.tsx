import { Alert, Button, Divider, List, ListItem } from "@develma/ui";
import {
  type AuthError,
  type SecurityOverview,
  useAuthRequest,
  useConfirmation,
  useEnrollment,
  useSecurity,
} from "@sillplate/auth/react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useMe } from "@/api/queries";
import { desktopInvoke } from "@/desktop/bridge";
import { notifyUnauthorized } from "@/app/session";
import { authClient } from "@/features/auth/client";
import { useMachineInfo } from "@/features/desktop-runner/firstRun";
import { TotpForm } from "@/features/auth/Enrollment";
import { RecoveryCodes } from "@/features/auth/RecoveryCodes";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { SETTINGS_PAGE } from "@/features/settings-shell/page";
import { when } from "@/features/setup/TokenList";
import { AppDialog, DialogActions } from "@/ui/app-dialog";
import { toast } from "@/ui/toast";
import { ConfirmIdentity } from "./ConfirmIdentity";
import { useLocalToken, useRevokeLocalToken } from "./localToken";
import { PasswordDialog } from "./PasswordDialog";

type Passkey = SecurityOverview["passkeys"][number];
/** 되돌릴 수 없어 묻고 하는 일 */
type Asking =
  | { kind: "totp" }
  | { kind: "codes" }
  | { kind: "passkey"; passkey: Passkey }
  | { kind: "token" };

const day = (iso: string) => new Date(iso).toLocaleDateString("sv-SE");

/** 설정 「보안」(`/settings/security`) — 본인의 비밀번호, 인증 앱, 복구 코드, 패스키. 소유자에게는 0.21 까지의 로컬 토큰도 보인다 */
export function SecurityPage() {
  const me = useMe().data;
  const { overview, error, reload } = useSecurity({ client: authClient });
  useEffect(() => {
    if (error?.kind === "unauthenticated") notifyUnauthorized();
  }, [error]);
  return (
    <section data-testid="page-security" className={SETTINGS_PAGE}>
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold">보안</h1>
      </header>
      <div className="flex max-w-md flex-col gap-6">
        {error && error.kind !== "unauthenticated" && (
          <div className="flex flex-col items-start gap-3">
            <Alert color="danger" live="assertive">
              {error.message}
            </Alert>
            <Button size="sm" color="neutral" onClick={() => void reload()}>
              다시 시도
            </Button>
          </div>
        )}
        {!overview && !error && (
          <p role="status" className="text-sm text-ui-muted">
            불러오는 중…
          </p>
        )}
        {overview && me && <Settings overview={overview} reload={reload} owner={me.role === "owner"} />}
      </div>
    </section>
  );
}

function Settings({
  overview,
  reload,
  owner,
}: {
  overview: SecurityOverview;
  reload: () => Promise<void>;
  owner: boolean;
}) {
  // 바꾸는 요청은 모두 이 client 로 보낸다 — 본인 확인이 필요하면 창이 뜨고, 확인하면 하던 일이 이어진다
  const confirmation = useConfirmation({ client: authClient });
  const { client } = confirmation;
  const enrollment = useEnrollment({
    methods: overview.addable,
    client,
    onExpired: notifyUnauthorized,
    onDone: () => {
      enrollment.back();
      void reload();
    },
  });
  const localToken = useLocalToken(owner);
  const revokeToken = useRevokeLocalToken();
  const [changing, setChanging] = useState(false);
  const [changed, setChanged] = useState(false);
  const [asking, setAsking] = useState<Asking>();
  const [codes, setCodes] = useState<string[]>();
  const removeTotp = useAuthRequest(client.removeTotp, () => void reload());
  const removePasskey = useAuthRequest(client.removePasskey, () => void reload());
  const newCodes = useAuthRequest(client.newRecoveryCodes, (made) => {
    setCodes(made);
    void reload();
  });

  const { totp, passkeys, enabled, required, recoveryCodesLeft, addable } = overview;
  // 데스크톱 앱의 웹뷰는 패스키를 만들 수 없다 — 그 일을 아는 앱이면 브라우저에서 하게 한다
  const inBrowser = useMachineInfo().info?.openSignIn === true;
  const addsPasskey = addable.includes("passkey") && (authClient.supportsPasskeys() || inBrowser);
  const ways = passkeys.length + (totp ? 1 : 0);
  // 필수인 서버에서는 마지막 수단을 뺄 수 없다
  const keepsLast = required && ways <= 1;
  const requests = [removeTotp, removePasskey, newCodes];
  const busy = [...requests, enrollment].some((r) => r.busy);
  // 그만둔 본인 확인은 오류로 보이지 않는다 — 스스로 닫은 것이다
  const problem = [
    ...requests.map((r) => r.error),
    enrollment.step === "choose" ? enrollment.error : null,
  ].find((e): e is AuthError => e !== null && e.kind !== "confirmation_required");
  useEffect(() => {
    if (problem?.kind === "unauthenticated") notifyUnauthorized();
  }, [problem]);

  function ask(what: Asking) {
    for (const r of requests) r.clear();
    setAsking(what);
  }
  function act(what: Asking) {
    if (what.kind === "token")
      return revokeToken.mutate(undefined, { onSettled: () => setAsking(undefined) });
    setAsking(undefined);
    if (what.kind === "totp") void removeTotp.submit();
    else if (what.kind === "codes") void newCodes.submit();
    else void removePasskey.submit(what.passkey.id);
  }
  const small = (
    label: string,
    onClick: () => void,
    more: { color?: "primary" | "neutral" | "danger"; name?: string } = {},
  ) => (
    <Button
      size="sm"
      color={more.color ?? "neutral"}
      disabled={busy}
      aria-label={more.name}
      onClick={onClick}
    >
      {label}
    </Button>
  );
  const usable = localToken.data?.usable;
  const isToken = localToken.data?.isPassword === true;

  return (
    <>
      {isToken && <Alert color="warn">비밀번호가 아직 로컬 토큰입니다. 새 비밀번호로 변경하세요.</Alert>}
      {problem && (
        <Alert color="danger" live="assertive">
          {problem.message}
        </Alert>
      )}
      {changed && (
        <Alert color="success" live="polite">
          비밀번호를 변경했습니다. 다른 기기에서는 로그아웃됩니다.
        </Alert>
      )}
      <Rows title="로그인">
        <ListItem
          title="비밀번호"
          action={small(
            "변경",
            () => {
              setChanged(false);
              setChanging(true);
            },
            { color: isToken ? "primary" : "neutral", name: "비밀번호 변경" },
          )}
        >
          변경하면 다른 기기에서는 로그아웃됩니다.
        </ListItem>
        {usable && (
          <ListItem
            title="이전 로컬 토큰"
            action={small("폐기", () => ask({ kind: "token" }), {
              color: "danger",
              name: "이전 로컬 토큰 폐기",
            })}
          >
            스크립트에서 {day(usable.expiresAt)}까지 사용할 수 있습니다.
            {usable.lastUsedAt && ` 마지막 사용: ${when(usable.lastUsedAt)}`}
          </ListItem>
        )}
      </Rows>
      <Divider />
      <Rows
        title="2단계 인증"
        note={
          keepsLast ? "이 서버는 2단계 인증이 필수입니다. 하나뿐인 수단은 삭제할 수 없습니다." : undefined
        }
      >
        <ListItem
          title="인증 앱"
          action={
            <div className="flex gap-2">
              {addable.includes("totp") &&
                small(totp ? "변경" : "등록", () => void enrollment.startTotp(), {
                  name: totp ? "인증 앱 변경" : "인증 앱 등록",
                })}
              {totp &&
                !keepsLast &&
                small("끄기", () => ask({ kind: "totp" }), { color: "danger", name: "인증 앱 끄기" })}
            </div>
          }
        >
          {totp ? `${day(totp.createdAt)} 등록` : "로그인할 때 앱에 나온 6자리 코드를 입력합니다."}
        </ListItem>
        {enabled && (
          <ListItem
            title="복구 코드"
            action={small("새로 발급", () => ask({ kind: "codes" }), { name: "복구 코드 새로 발급" })}
          >
            {recoveryCodesLeft}개 남음
          </ListItem>
        )}
      </Rows>
      {(passkeys.length > 0 || addsPasskey) && (
        <>
          <Divider />
          <Rows title="패스키">
            {passkeys.map((passkey) => (
              <ListItem
                key={passkey.id}
                title={passkey.name}
                action={
                  !keepsLast &&
                  small("삭제", () => ask({ kind: "passkey", passkey }), {
                    color: "danger",
                    name: `${passkey.name} 패스키 삭제`,
                  })
                }
              >
                {passkey.lastUsedAt
                  ? `마지막 사용: ${when(passkey.lastUsedAt)}`
                  : `${day(passkey.createdAt)} 등록`}
              </ListItem>
            ))}
            {addsPasskey && (
              <ListItem
                title={passkeys.length > 0 ? "다른 기기" : "이 기기"}
                action={
                  inBrowser
                    ? small("브라우저에서 추가", openSecurity, { name: "브라우저에서 패스키 추가" })
                    : small("패스키 추가", () => void enrollment.addPasskey())
                }
              >
                {passkeys.length > 0 ? undefined : "지문이나 얼굴, 화면 잠금으로 로그인합니다."}
              </ListItem>
            )}
          </Rows>
        </>
      )}

      {/* 창 위에 창을 겹치지 않는다 — 본인 확인이 먼저다 */}
      {confirmation.asking ? (
        <ConfirmIdentity
          confirmation={confirmation}
          overview={overview}
          openInBrowser={inBrowser ? openSecurity : undefined}
        />
      ) : changing ? (
        <PasswordDialog
          onClose={() => setChanging(false)}
          onChanged={() => {
            setChanging(false);
            setChanged(true);
            void localToken.refetch();
          }}
          onExpired={notifyUnauthorized}
        />
      ) : asking ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setAsking(undefined);
          }}
          onConfirm={() => act(asking)}
          pending={revokeToken.isPending}
          {...question(asking, overview)}
        />
      ) : codes || enrollment.step === "recovery_codes" ? (
        <AppDialog open busy title="복구 코드" showCloseButton={false}>
          <div className="flex flex-col gap-4">
            <RecoveryCodes codes={codes ?? enrollment.recoveryCodes} />
            <DialogActions>
              <Button onClick={() => (codes ? setCodes(undefined) : enrollment.finish())}>완료</Button>
            </DialogActions>
          </div>
        </AppDialog>
      ) : (
        enrollment.step === "totp" && (
          <AppDialog
            open
            title="인증 앱 등록"
            busy={enrollment.busy}
            onOpenChange={(open) => {
              if (!open) enrollment.back();
            }}
          >
            <TotpForm enrollment={enrollment} />
          </AppDialog>
        )
      )}
    </>
  );
}

/** 이 서버의 보안 설정을 브라우저로 연다. 주소는 앱이 짓는다 */
const openSecurity = () =>
  void desktopInvoke("open_security").catch(() =>
    toast.error("브라우저를 열지 못했습니다. 다시 시도하세요.", { id: "open-security" }),
  );

function Rows({ title, note, children }: { title: string; note?: string | undefined; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-sm font-medium">
        {title}
      </h2>
      <div className="rounded-ui border">
        <List divider wrap aria-labelledby={id}>
          {children}
        </List>
      </div>
      {note && <p className="text-sm text-ui-muted">{note}</p>}
    </section>
  );
}

/** 무엇이 사라지는지는 남는 수단에 따라 다르다 */
function question(asking: Asking, { enabled, totp, passkeys }: SecurityOverview) {
  if (asking.kind === "codes")
    return {
      title: "복구 코드를 새로 발급할까요?",
      description: "이전에 발급한 복구 코드는 모두 사용할 수 없게 됩니다.",
      confirmLabel: "새로 발급",
    };
  if (asking.kind === "token")
    return {
      destructive: true,
      title: "이전 로컬 토큰을 폐기할까요?",
      description: "이 토큰을 사용하는 스크립트는 더 이상 로그인할 수 없습니다. 되돌릴 수 없습니다.",
      confirmLabel: "폐기",
    };
  const left = passkeys.length + (totp ? 1 : 0) - 1;
  const description = !enabled
    ? "다른 기기에서는 로그아웃됩니다."
    : left > 0
      ? "2단계 인증은 남은 수단으로 계속됩니다. 다른 기기에서는 로그아웃됩니다."
      : "이제 비밀번호만으로 로그인할 수 있습니다. 복구 코드도 삭제되고, 다른 기기에서는 로그아웃됩니다.";
  return asking.kind === "totp"
    ? { destructive: true, title: "인증 앱을 끌까요?", description, confirmLabel: "끄기" }
    : {
        destructive: true,
        title: `‘${asking.passkey.name}’ 패스키를 삭제할까요?`,
        description,
        confirmLabel: "삭제",
      };
}
