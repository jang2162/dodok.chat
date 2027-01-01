/**
 * 대본(`wire-cli`, `compat-loop`)의 로그인. 요청에 실을 머리말 한 줄을 돌려준다.
 *
 * `DODOK_LOGIN` 과 `DODOK_PASSWORD` 가 있으면 웹처럼 로그인하고, 없으면 0.21 까지의 로컬 토큰을 쓴다 — 그것은 0.22 로 올린 서버에서 90일 동안만
 * 통한다.
 */
export type Given = {
  login?: string | undefined;
  password?: string | undefined;
  localToken?: string | undefined;
};

export const givenFrom = (env: NodeJS.ProcessEnv): Given => ({
  login: env["DODOK_LOGIN"] || undefined,
  password: env["DODOK_PASSWORD"] || undefined,
  localToken: env["DODOK_LOCAL_TOKEN"] || undefined,
});
export const canSignIn = ({ login, password, localToken }: Given): boolean =>
  (login !== undefined && password !== undefined) || localToken !== undefined;

export async function signIn(origin: string, { login, password, localToken }: Given): Promise<string> {
  const web = login !== undefined && password !== undefined;
  const res = await fetch(`${origin}${web ? "/api/auth/sign-in" : "/api/v1/auth/local"}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(web ? { login, password } : { token: localToken }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, string>;
  if (!res.ok)
    throw new Error(`로그인하지 못했다(HTTP ${res.status}) ${body["userMessage"] ?? body["message"] ?? ""}`);
  if (!web) return `authorization: Bearer ${body["sessionToken"]}`;
  if (body["status"] !== "signed_in") throw new Error("2단계 인증을 켠 계정으로는 대본을 쓸 수 없다");
  return `cookie: ${res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ")}`;
}

/** `signIn` 이 준 한 줄 → fetch 의 머리말 */
export function headersOf(line: string): Record<string, string> {
  const at = line.indexOf(": ");
  return at < 0 ? {} : { [line.slice(0, at)]: line.slice(at + 2) };
}

/** 같은 한 줄 → socket.io 의 옵션 */
export function wireAuth(line: string, protocol: number) {
  const { authorization, cookie } = headersOf(line);
  return {
    auth: { protocol, ...(authorization ? { token: authorization.replace(/^Bearer /, "") } : {}) },
    ...(cookie ? { extraHeaders: { cookie } } : {}),
  };
}
