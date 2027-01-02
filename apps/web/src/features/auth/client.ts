import { type AuthClient, createAuthClient } from "@sillplate/auth/react";
import { isDesktop } from "@/desktop/bridge";

/** 재설정 링크로 연 화면이 쓸 수 없을 때 — 서버는 이유(사용, 만료, 거둠)를 가르지 않는다 */
export const RESET_LINK_INVALID = "만료되었거나 이미 사용한 링크입니다. 관리자에게 새 링크를 요청하세요.";

const client = createAuthClient({
  messages: {
    // 이메일과 사용자 이름을 한 칸에 받는다
    invalid_credentials: "계정이나 비밀번호가 올바르지 않습니다.",
    recovery_key_invalid: RESET_LINK_INVALID,
  },
});

/**
 * 로그인, 첫 설정, 비밀번호 재설정, 보안 설정의 요청(`/api/auth/*`). 인증은 httpOnly 쿠키다. 오류의 `message` 는 그대로 보인다.
 * 데스크톱 앱의 웹뷰는 패스키가 있는 것처럼 답하지만 누르면 되지 않는다 — 없는 것으로 본다. 앱에서 패스키로 로그인하는 길은 `passkeyWay.ts`
 */
export const authClient: AuthClient = {
  ...client,
  supportsPasskeys: () => !isDesktop() && client.supportsPasskeys(),
};

/** 로그인의 둘째 단계 — 앱에서도 서버가 말한 수단에서 패스키를 빼지 않는다. 브라우저로 가거나, 앱을 업데이트하라고 알려야 한다 */
export const signInClient: AuthClient = {
  ...client,
  supportsPasskeys: () => isDesktop() || client.supportsPasskeys(),
};
