/** 대본(`wire-cli`, `compat-loop`)의 로그인. `DODOK_LOGIN` 과 `DODOK_PASSWORD` 로 웹처럼 로그인하고, 요청에 실을 쿠키를 돌려준다 */
export type Given = { login?: string | undefined; password?: string | undefined };

export const givenFrom = (env: NodeJS.ProcessEnv): Given => ({
  login: env["DODOK_LOGIN"] || undefined,
  password: env["DODOK_PASSWORD"] || undefined,
});
export const canSignIn = ({ login, password }: Given): boolean =>
  login !== undefined && password !== undefined;

export async function signIn(origin: string, { login, password }: Given): Promise<string> {
  const res = await fetch(`${origin}/api/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ login, password }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, string>;
  if (!res.ok)
    throw new Error(`로그인하지 못했다(HTTP ${res.status}) ${body["userMessage"] ?? body["message"] ?? ""}`);
  if (body["status"] !== "signed_in") throw new Error("2단계 인증을 켠 계정으로는 대본을 쓸 수 없다");
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}
