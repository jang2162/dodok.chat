import { Button, Divider } from "@develma/ui";
import { DisplayName } from "@dodok/shared";
import { LogOutIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useMe } from "@/api/queries";
import { McpTokensSection } from "@/features/account/McpTokensSection";
import { ProfileSection } from "@/features/account/ProfileSection";
import { useUpdateMe } from "@/features/account/mutations";
import { AuthField, authErrorText } from "@/features/auth/fields";
import { useLogout } from "@/features/auth/mutations";
import { SETTINGS_PAGE } from "./page";

/**
 * 설정 「내 계정」 탭(`/settings/account`, 팀 스펙 3.5·6장) — 프로필(사진·표시 이름·상태, 프로필 스펙 3.8), MCP 토큰(제어 MCP 스펙 「웹」 장),
 * 로그아웃. 비밀번호와 2단계 인증은 「보안」 탭이다. 칸은 탭에 들어올 때마다 처음부터다
 */
export function AccountPage() {
  const me = useMe().data;
  const logout = useLogout();
  return (
    <section data-testid="page-account" className={SETTINGS_PAGE}>
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold">내 계정</h1>
        <p className="text-sm break-all text-ui-muted">
          {me ? [`@${me.user.handle}`, me.user.email].filter(Boolean).join(" · ") : ""}
        </p>
      </header>
      {me && (
        <div className="flex max-w-md flex-col gap-6">
          <ProfileSection displayName={<DisplayNameForm current={me.user.displayName} />} />
          <Divider />
          <McpTokensSection />
          <Divider />
          {/* /login 이동·상태 비우기는 훅이 한다 */}
          <Button
            size="sm"
            color="neutral"
            className="self-start"
            disabled={logout.isPending}
            onClick={() => logout.mutate()}
          >
            <LogOutIcon />
            로그아웃
          </Button>
        </div>
      )}
    </section>
  );
}

function DisplayNameForm({ current }: { current: string }) {
  const update = useUpdateMe();
  const [name, setName] = useState(current);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();
  const trimmed = name.trim();
  const valid = DisplayName.safeParse(name).success;
  const changed = trimmed !== current;

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!valid || !changed || update.isPending) return;
    setError(undefined);
    update.mutate(
      { displayName: trimmed },
      { onSuccess: () => setSaved(true), onError: (err) => setError(authErrorText(err)) },
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <AuthField
        label="표시 이름"
        autoComplete="name"
        value={name}
        onChange={(e) => {
          setSaved(false);
          setError(undefined);
          setName(e.target.value);
        }}
        error={error ?? (name !== "" && !valid ? "표시 이름은 1~64자입니다" : undefined)}
        disabled={update.isPending}
      />
      <div className="flex items-center justify-end gap-3">
        <p role="status" className="text-sm text-ui-muted">
          {saved ? "저장했습니다" : ""}
        </p>
        <Button size="sm" type="submit" disabled={!valid || !changed || update.isPending}>
          {update.isPending ? "저장 중…" : "저장"}
        </Button>
      </div>
    </form>
  );
}
