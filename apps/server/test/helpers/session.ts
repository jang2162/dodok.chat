import { createHmac, randomBytes } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import type { App } from "../../src/app";
import { testEnv } from "./env";

const COOKIE = "dodok.session_token";
const httpsApps = new WeakSet<object>();

/** 공개 주소가 https 인 앱이라고 적어 둔다 — 쿠키 이름 앞에 `__Secure-` 가 붙는다 */
export const markHttps = (app: object): void => void httpsApps.add(app);

/** 로그인을 거치지 않고 그 사람의 세션을 연다 — 로그인 패키지가 굽는 것과 같은 쿠키다. 2단계 인증을 켠 사람의 것은 통하지 않는다 */
export async function openSession(
  app: Pick<App, "db">,
  userId: string,
): Promise<{ id: string; cookie: string }> {
  const [id, token] = [uuidv7(), randomBytes(24).toString("base64url")];
  await app.db.pg.pool.query(
    "INSERT INTO core.session (id, user_id, token, expires_at) VALUES ($1, $2, $3, now() + interval '30 days')",
    [id, userId, token],
  );
  const signature = createHmac("sha256", testEnv.AUTH_SECRET!).update(token).digest("base64");
  return {
    id,
    cookie: `${httpsApps.has(app) ? "__Secure-" : ""}${COOKIE}=${encodeURIComponent(`${token}.${signature}`)}`,
  };
}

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

/** 그 사람의 로그인 세션 — 만든 순서 */
export async function loginSessionsOf(app: App, userId: string): Promise<string[]> {
  const { rows } = await app.db.pg.pool.query<{ id: string }>(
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
