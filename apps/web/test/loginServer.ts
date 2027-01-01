import type { SecurityOverview, SignedIn } from "@sillplate/auth/react";
import { vi } from "vitest";
import { ME, json, shellGet } from "./shellApi";

/** 로그인 패키지의 오류(problem+json) */
export const problem = (status: number, reason: string, more: Record<string, unknown> = {}) =>
  json(status, { code: status === 401 ? "unauthenticated" : "conflict", reason, ...more });

export const USER = { id: "u", username: "owner", name: "주인", email: null, role: "user" } as const;
export const signedIn = (more: Partial<SignedIn> = {}) =>
  json(200, { status: "signed_in", user: USER, ...more });

export const CODES = ["AAAAA-BBBBB-CCCCC", "DDDDD-EEEEE-FFFFF"];
export const TOTP = {
  secret: "ABCDEFGHIJKLMNOP",
  uri: "otpauth://totp/dodok:owner?secret=ABCDEFGHIJKLMNOP&issuer=dodok",
  state: "sealed",
  expiresAt: "2027-01-02T00:10:00.000Z",
};
export const OVERVIEW: SecurityOverview = {
  required: false,
  enabled: false,
  confirmed: true,
  addable: ["totp", "passkey"],
  totp: null,
  recoveryCodesLeft: 0,
  passkeys: [],
};

type Answer = (body: unknown) => Response | Promise<Response>;

/**
 * `/api/config` 와 `/api/auth/*` 에 답하는 가짜 서버. 답이 `signed_in` 이면 그 뒤 me 는 200 이다 — `cookieSticks: false` 면 쿠키가 안
 * 구워진 것처럼 계속 401. 나머지는 셸의 기본 응답이고, 모르는 요청은 시험이 떨어진다
 */
export function loginServer({
  auth = {},
  answers = {},
  loggedIn = false,
  cookieSticks = true,
  me = ME,
}: {
  /** `/api/config` 의 `auth` 에서 다른 것 */
  auth?: Record<string, unknown>;
  /** `POST sign-in` 처럼 — `/api/auth/` 뒤의 주소. 다른 주소는 통째로(`GET /api/v1/…`) */
  answers?: Record<string, Answer>;
  loggedIn?: boolean;
  cookieSticks?: boolean;
  me?: unknown;
} = {}) {
  const sent: { to: string; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const to = `${method} ${url.replace(/^\/api\/auth\//, "")}`;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    sent.push({ to, body });
    const answer = answers[to];
    if (answer) {
      const res = await answer(body);
      const told = res.ok && res.status !== 204 ? ((await res.clone().json()) as { status?: string }) : null;
      if (told?.status === "signed_in" && cookieSticks) loggedIn = true;
      return res;
    }
    if (url === "/api/config")
      return json(200, {
        publicUrl: null,
        auth: {
          setup: { required: false },
          methods: ["password"],
          secondFactors: ["totp", "passkey"],
          singleAccount: false,
          ...auth,
        },
      });
    if (url === "/api/v1/auth/me")
      return loggedIn ? json(200, me) : json(401, { code: "UNAUTHORIZED", message: "x" });
    const shell = shellGet(input, init);
    if (shell) return shell;
    throw new Error(`예상 밖 요청 ${to}`);
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, sent, bodyOf: (to: string) => sent.findLast((s) => s.to === to)?.body };
}
