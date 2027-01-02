import { Alert, Button } from "@develma/ui";
import { type AuthPageConfig, useAuthConfig } from "@sillplate/auth/react";
import type { ReactNode } from "react";
import { AuthCard } from "./AuthCard";
import { authClient } from "./client";

/**
 * 비밀값을 받는 화면은 서버의 설정을 받은 뒤에 칸을 그린다. 공개 주소가 https 인데 http 로 열렸으면 그 전에 옮긴다 — 비밀번호나 키를 칠
 * 칸을 먼저 보이지 않는다
 */
export function AuthGate({
  title,
  children,
}: {
  title: string;
  children: (config: AuthPageConfig) => ReactNode;
}) {
  const page = useAuthConfig({ client: authClient });
  if (page.status === "ready") return children(page.config);
  return (
    <AuthCard title={title}>
      {page.status === "loading" ? (
        <p role="status" className="text-sm text-ui-muted">
          불러오는 중…
        </p>
      ) : (
        <>
          <Alert color="danger" live="assertive">
            {page.error.message}
          </Alert>
          <Button color="neutral" onClick={page.retry}>
            다시 시도
          </Button>
        </>
      )}
    </AuthCard>
  );
}
