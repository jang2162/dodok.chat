import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { makeSignature } from "better-auth/crypto";
import { bearer } from "better-auth/plugins/bearer";
import * as authSchema from "../db/schema";
import type { Db } from "../db/client";
import { allowedOrigins } from "../http/origins";
import type { Logger } from "../logger";

export const OWNER_EMAIL = "owner@dodok.local";
export const SESSION_COOKIE = "dodok.session";
export const SESSION_MAX_AGE_S = 60 * 60 * 24 * 30;

/**
 * Better Auth 가 클라이언트 IP 를 읽는 유일한 헤더(advanced.ipAddress.ipAddressHeaders). 기본값 X-Forwarded-For 를 그대로 두면
 * TRUST_PROXY 판정을 거치지 않고 클라이언트가 꾸민 값이 세션 ip_address 와 Better Auth 자체 레이트리밋 키가 된다. 서버가 Better Auth
 * 로 넘기는 자리(auth/routes.ts betterAuthHeaders)는 들어온 같은 이름을 버리고 request.ip 만 싣는다
 */
export const CLIENT_IP_HEADER = "x-dodok-client-ip";

export function createAuth(db: Db, config: { AUTH_SECRET: string; PUBLIC_URL: string }, logger?: Logger) {
  return betterAuth({
    secret: config.AUTH_SECRET,
    baseURL: config.PUBLIC_URL,
    basePath: "/api/auth",
    trustedOrigins: allowedOrigins(config),
    // 넷만 명시한다 — db 의 schema 에는 우리 users 도 있어 모델 이름 추론에 맡기면 안 된다
    database: drizzleAdapter(db.login, { provider: "pg", schema: authSchema }),
    // 가입은 막는다. owner 는 bootstrapOwner 가 내부 어댑터로 만든다.
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 16,
      maxPasswordLength: 256,
    },
    // 비밀번호 사인인은 레이트리밋이 걸린 /api/v1/auth/local 로만 — 서버 API(auth.api.signInEmail)는 영향 없음.
    // 비밀번호·프로필 변경 경로도 닫는다: 「로컬 토큰 = owner 비밀번호」 불변식과 users 행 동기화를 지키기 위해(리뷰 sc-t3 지적 2)
    // 세션 폐기·로그아웃도 닫는다 — 세션 행은 그 세션의 wire 소켓을 함께 끊는 우리 경로(/api/v1/auth/logout·me/password·재설정·비활성화)만 지운다
    // HTTP 는 auth/routes.ts BETTER_AUTH_HTTP_PATHS 허용 목록이 먼저 닫는다 — 이 목록은 그 밑의 겹 방어다
    disabledPaths: [
      "/sign-in/email",
      "/change-password",
      "/set-password",
      "/update-user",
      "/change-email",
      "/delete-user",
      "/sign-out",
      "/revoke-session",
      "/revoke-sessions",
      "/revoke-other-sessions",
    ],
    session: { expiresIn: SESSION_MAX_AGE_S, updateAge: 60 * 60 * 24 },
    advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
    plugins: [bearer({ requireSignature: true })],
    telemetry: { enabled: false },
    ...(logger
      ? {
          logger: {
            log: (level: "debug" | "info" | "warn" | "error", message: string, ...args: unknown[]) => {
              const err = args.find((a) => a instanceof Error);
              // 질의 오류의 문구를 오류 없이 글자로만 넘기는 일이 있다. 그 뒤쪽이 넣던 값(세션 토큰, 이메일)이다
              const text = message.startsWith("Failed query:") ? message.split("\nparams:")[0] : message;
              logger[level](err ? { err } : {}, `better-auth: ${text}`);
            },
          },
        }
      : {}),
  });
}
export type Auth = ReturnType<typeof createAuth>;

declare const signed: unique symbol;
/** 밖으로 내는 세션 값 — 쿠키와 응답의 sessionToken. `session` 행의 token 과 섞이지 않게 형을 가른다 */
export type SessionValue = string & { readonly [signed]: true };

/**
 * 세션 행의 token 에 `AUTH_SECRET` 으로 서명한다. 세션을 내주는 곳은 모두 이것을 지난다. 꼴(`<token>.<서명>`)은 Better Auth 의 서명한
 * 쿠키와 같아서 확인을 그쪽에 맡기고, 0.19.0 의 서버도 이 값을 읽는다
 */
export async function signSession(auth: Auth, token: string): Promise<SessionValue> {
  return `${token}.${await makeSignature(token, (await auth.$context).secret)}` as SessionValue;
}

/** 헤더 값이 될 수 있는 토큰만(가시 ASCII). wire 의 auth.token 은 임의 유니코드가 올 수 있다 — Headers 가 던지지 않게 먼저 거른다 */
const TOKEN_RE = /^[\x21-\x7e]+$/;

export type VerifiedSession = {
  userId: string;
  sessionId: string;
  /** 이번에 세션을 늘렸을 때만 — 쿠키로 들어온 세션이면 이 값을 다시 굽는다(auth/roles.ts requireSession) */
  extended?: SessionValue;
};

/**
 * 받은 세션 값을 확인하는 단 하나의 곳 — REST 의 머리말과 쿠키, 설치 파일, wire 핸드셰이크가 모두 부른다. 서명한 꼴(`signSession`)만
 * 받는다. Better Auth 자체 쿠키는 보지 않는다. sessionId 는 session 행의 id 다 — 그 뒤로 세션은 이것으로 가리킨다(로그아웃, 비밀번호
 * 변경이 남길 세션, wire 소켓의 세션 단위 끊기).
 *
 * `extend` 를 줄 때만 쓴 지 하루가 지난 세션을 늘린다. 쿠키를 다시 구울 수 없는 곳(wire 핸드셰이크)이 늘리면 쿠키만 먼저 끝난다 —
 * 늘리는 것은 하루에 한 번이라, 그날 구울 기회가 사라진다
 */
export async function verifySessionToken(
  auth: Auth,
  value: string,
  opts: { extend?: boolean } = {},
): Promise<VerifiedSession | null> {
  if (typeof value !== "string" || !TOKEN_RE.test(value)) return null;
  try {
    const { headers, response: session } = await auth.api.getSession({
      headers: new Headers({ authorization: `Bearer ${value}` }),
      query: { disableRefresh: !opts.extend },
      returnHeaders: true,
    });
    if (!session) return null;
    const verified = { userId: session.user.id, sessionId: session.session.id };
    // 늘렸을 때만 Better Auth 가 자기 쿠키를 굽는다. 그 쿠키는 내보내지 않는다
    return headers.getSetCookie().length > 0
      ? { ...verified, extended: await signSession(auth, session.session.token) }
      : verified;
  } catch {
    // 무효 토큰은 예외가 아니라 null 이다(리뷰 sc-t3 지적 1)
    return null;
  }
}
