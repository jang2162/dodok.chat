import { createHmac, randomBytes } from "node:crypto";
import type { App } from "../../src/app";
import { OLD_COOKIE } from "../../src/auth/old-session";
import { testEnv } from "./env";

/** 로그인을 거치지 않고 그 사람의 세션을 연다. token 은 `Authorization` 과 wire 에 싣는 스크립트 세션이고 id 는 그 줄의 것이다 */
export async function openSession(app: App, userId: string): Promise<{ id: string; token: string }> {
  const { id, value } = await app.auth.old.openScript(userId);
  return { id, token: value };
}

/** 서버가 내준 스크립트 세션 값 → `public.session` 행의 token */
export const rowTokenOf = (value: string): string => value.slice(0, value.lastIndexOf("."));

/** 응답의 `Set-Cookie` 를 다음 요청에 실을 모양으로. 지우는 것은 뺀다 */
export const cookieOf = (headers: { "set-cookie"?: string | string[] | undefined }): string =>
  [headers["set-cookie"] ?? []]
    .flat()
    .filter((c) => !/max-age=0/i.test(c))
    .map((c) => c.split(";")[0])
    .join("; ");

/** 웹처럼 로그인한다 — 쿠키를 돌려준다 */
export async function signInWeb(app: App, login: string, password: string): Promise<{ cookie: string }> {
  const res = await app.fastify.inject({
    method: "POST",
    url: "/api/auth/sign-in",
    payload: { login, password },
  });
  if (res.statusCode !== 200) throw new Error(`로그인 실패: ${res.statusCode} ${res.body}`);
  return { cookie: cookieOf(res.headers) };
}

/** 0.21 이 구운 쿠키 — 업데이트하기 전에 로그인한 브라우저 */
export async function oldCookie(app: App, userId: string): Promise<{ id: string; cookie: string }> {
  const [id, token] = [randomBytes(12).toString("hex"), randomBytes(24).toString("base64url")];
  await app.auth.old.pool.query(
    `INSERT INTO public.session (id, token, user_id, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, now() + interval '20 days', now(), now())`,
    [id, token, userId],
  );
  const signature = createHmac("sha256", testEnv.AUTH_SECRET!).update(token).digest("base64");
  return { id, cookie: `${OLD_COOKIE}=${encodeURIComponent(`${token}.${signature}`)}` };
}

/** 스크립트 세션을 가진 사람의 브라우저 — 스크립트로는 할 수 없는 일(로그인 수단 바꾸기)을 재는 시험이 쓴다 */
export async function browserOf(app: App, token: string): Promise<{ cookie: string }> {
  const script = await app.auth.old.byBearer(token);
  if (!script) throw new Error("살아 있는 스크립트 세션이 아니다");
  return { cookie: (await oldCookie(app, script.userId)).cookie };
}

/** 그 사람의 새 로그인 세션 — 만든 순서 */
export async function loginSessionsOf(app: App, userId: string): Promise<string[]> {
  const { rows } = await app.auth.old.pool.query<{ id: string }>(
    "SELECT id FROM core.session WHERE user_id = $1 ORDER BY created_at, id",
    [userId],
  );
  return rows.map((r) => r.id);
}

/** listen 중인 서버에 웹처럼 로그인하고 쿠키를 돌려준다 */
export async function signInAt(url: string, login: string, password: string): Promise<string> {
  const res = await fetch(`${url}/api/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ login, password }),
  });
  if (!res.ok) throw new Error(`로그인 실패: ${res.status} ${await res.text()}`);
  return cookieOf({ "set-cookie": res.headers.getSetCookie() });
}
