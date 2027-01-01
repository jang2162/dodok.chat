/** 0.21 까지 소유자를 찾던 이메일. 자리만 채운 값이라 이것으로 로그인하지 못한다 */
export const OWNER_EMAIL = "owner@dodok.local";

/** 화면과 도구에 내보낼 이메일. 자리만 채운 값은 없는 것이다 */
export const shownEmail = (email: string | null): string | undefined =>
  email === null || email === OWNER_EMAIL ? undefined : email;
