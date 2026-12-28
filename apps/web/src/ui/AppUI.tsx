import { UIProvider } from "@develma/ui";
import { type ReactNode, useCallback, useEffect } from "react";
import { I18nProvider } from "react-aria-components";
import { watchEditorLeave } from "./leaveEditor";
import { useToastKey } from "./useToastKey";

/**
 * 앱과 시험이 함께 쓰는 ui 의 뿌리 — 토스트 자리, 부품의 언어, 편집기를 떠날 때의 선택(`watchEditorLeave`), `href` 를 받은 부품의 이동. 날짜·시각 칸의 표기는 브라우저 언어가
 * 아니라 한국어로 고정한다. 라우터 바깥에 두므로 라우터를 받는다
 */
export function AppUI({
  router,
  children,
}: {
  router: { navigate: (opts: { href: string }) => unknown };
  children: ReactNode;
}) {
  // 바뀌면 안의 화면이 새로 그려진다
  const navigate = useCallback((href: string) => void router.navigate({ href }), [router]);
  useEffect(watchEditorLeave, []);
  useToastKey();
  return (
    <I18nProvider locale="ko-KR">
      <UIProvider navigate={navigate}>{children}</UIProvider>
    </I18nProvider>
  );
}
