import { InviteInvalid } from "./invite";

/** `/reset/<token>` — 0.21 까지의 재설정 링크(24시간). 새 링크는 `/recover#<키>` 다 */
export function ResetPage() {
  return <InviteInvalid kind="reset" />;
}
