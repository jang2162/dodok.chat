import { Alert, Divider, Field, PasswordInput, PinInput, TextInput, type TextInputProps } from "@develma/ui";
import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { ApiRequestError, NetworkError } from "@/api/http";
import { cn } from "@/lib/utils";

/**
 * 로그인 전 폼(로그인·가입·재설정)과 「내 계정」의 칸 하나 — 라벨·입력·오류·안내(`hint`). 이름과 설명은 ui 의 `Field` 가 잇는다
 */
export function AuthField({
  label,
  error,
  hint,
  type,
  ...input
}: { label: string; error?: string; hint?: string; type?: "email" | "password" | "text" } & Omit<
  TextInputProps,
  "id" | "type"
>) {
  return (
    <Field label={label} errorMessage={error} isInvalid={error !== undefined} description={hint}>
      {type === "password" ? <PasswordInput {...input} /> : <TextInput type={type} {...input} />}
    </Field>
  );
}

export const PASSWORD_HINT = "12자 이상. 흔한 비밀번호는 사용할 수 없습니다";
export const CONFIRM_MISMATCH = "비밀번호가 서로 다릅니다";

/** 길이만 먼저 본다. 흔한 비밀번호와 이름이 든 것은 서버가 가려 그 칸의 오류로 돌려준다 */
export const passwordProblem = (password: string): string | undefined =>
  [...password].length < 12 ? "비밀번호는 12자 이상입니다" : undefined;

/** 칸 하나의 것이 아닌 오류 — 나타나면 낭독기가 바로 읽는다 */
export function FormError({ error }: { error?: string | undefined }) {
  return error ? (
    <Alert color="danger" live="assertive">
      {error}
    </Alert>
  ) : null;
}

/** 「또는」을 가운데 둔 선 — 위아래가 같은 일을 하는 다른 방법이다 */
export function OrDivider() {
  return (
    <div className="flex items-center gap-3 text-sm text-ui-muted">
      <Divider className="flex-1" />
      또는
      <Divider className="flex-1" />
    </div>
  );
}

/** 카드 맨 아래의 접힌 줄 — 대부분은 펴지 않아도 되는 것 */
export function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex flex-col gap-3 border-t pt-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 self-start rounded-ui-sm text-sm text-ui-muted outline-none hover:text-ui-fg focus-visible:ring-2 focus-visible:ring-ui-focus"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-4 transition-transform", open ? "rotate-0" : "-rotate-90")}
        />
        {label}
      </button>
      {open && (
        <div id={id} className="flex flex-col gap-3">
          {children}
        </div>
      )}
    </div>
  );
}

type CodeProps = {
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  autoFocus?: boolean;
};

const CODE_LENGTH = 6;
export const CODE_MISSING = "6자리 코드를 입력하세요.";
/** 아직 다 적지 않았다 — 비운 칸은 공백으로 온다 */
export const isShortCode = (code: string): boolean => code.replace(/\s/g, "").length < CODE_LENGTH;

/** 인증 앱의 6자리 코드 */
export function CodeField({
  label,
  value,
  onChange,
  error,
  autoFocus = false,
}: CodeProps & { label: string }) {
  return (
    <Field label={label} errorMessage={error} isInvalid={error !== undefined}>
      <PinInput length={CODE_LENGTH} value={value} onChange={onChange} autoFocus={autoFocus} />
    </Field>
  );
}

export function RecoveryCodeField({ value, onChange, error, autoFocus = false }: CodeProps) {
  return (
    <AuthField
      label="복구 코드"
      hint="복구 코드도 없으면 소유자에게 2단계 인증 초기화를 요청하세요."
      placeholder="XXXXX-XXXXX-XXXXX"
      autoComplete="off"
      autoCapitalize="characters"
      spellCheck={false}
      autoFocus={autoFocus}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      error={error}
    />
  );
}

/**
 * 로그인 전 경로 공통 문구. `bucket` 은 429 문구가 말할 한도 — "login"(로그인·`me/password`, 서버 `LIMITS.localLoginPerMin`
 * 분당 5회) 은 그 숫자를 그대로 말하고, "invite"(초대 조회·수락·재설정, 로그인과 다른 버킷) 는 숫자를 빼고 말한다 — 한도 값의
 * 정본은 서버 `LIMITS` 뿐이라 여기서 버킷마다 다시 맞출 수 없다. 그 밖의 서버 오류는 서버 message 그대로
 */
export function authErrorText(error: unknown, bucket: "login" | "invite" = "login"): string {
  if (error instanceof NetworkError) return "서버에 연결할 수 없습니다";
  if (error instanceof ApiRequestError) {
    if (error.status === 429)
      return bucket === "login"
        ? "로그인 시도가 너무 많습니다. 1분 뒤 다시 시도하세요."
        : "잠시 뒤 다시 시도하세요";
    return error.message;
  }
  return "요청을 처리하지 못했습니다";
}

/**
 * 서버 문구를 그대로 내지 않는 알려진 칸 오류(o1) — `code:field` 로 고정 문구를 고른다.
 * 가입의 핸들 409(CONFLICT)·이메일 409(CONFLICT, 비활성 멤버의 이메일이면 MEMBER_DEACTIVATED)·핸들 400(VALIDATION). 모르는 조합은 authErrorText 그대로(서버 message).
 * MEMBER_DEACTIVATED 의 서버 문구(「다시 활성화하세요」)는 관리자에게 하는 말이라 가입하는 사람에게는 관리자에게 요청하라고 바꿔 말한다
 */
const KNOWN_FIELD_ERRORS: Record<string, string> = {
  "CONFLICT:handle": "이미 사용 중인 핸들입니다",
  "CONFLICT:email": "이미 가입된 이메일입니다",
  "MEMBER_DEACTIVATED:email": "비활성화된 멤버의 이메일입니다. 관리자에게 활성화를 요청하세요.",
  "VALIDATION:handle": "사용할 수 없는 핸들입니다",
};

export function fieldErrorText(
  error: unknown,
  field: string | undefined,
  bucket: "login" | "invite" = "login",
): string {
  if (field !== undefined && error instanceof ApiRequestError) {
    const known = KNOWN_FIELD_ERRORS[`${error.code}:${field}`];
    if (known !== undefined) return known;
  }
  return authErrorText(error, bucket);
}
