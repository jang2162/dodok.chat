import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { DEACTIVATED_LOGIN } from "../src/auth";
import { memberships } from "../src/db/schema";
import { bootTestApp, joinMember } from "./helpers/app";
import { passkeyOf, type Passkey } from "./helpers/passkey";
import { cookieOf, loginSessionsOf } from "./helpers/session";

/**
 * 데스크톱 앱의 패스키 로그인이 이 서버에 붙어 있는가. 요청과 숫자의 규칙(기한, 한 번, 틀린 횟수, 남의 링크)은 로그인 패키지의 시험이
 * 본다 — 여기서는 dodok 이 더한 것, 곧 비활성 멤버를 막는 것과 기록에 남기지 않는 것을 본다
 */
let app: App;
let lines: string[];
beforeEach(async () => {
  lines = [];
  const logger = pino({ level: "trace" }, { write: (line: string) => void lines.push(line) });
  app = await bootTestApp({}, { logger, limits: { localLoginPerMin: 100, invitePublicPerMin: 100 } });
});
afterEach(() => app.close());

const post = (path: string, payload: object, headers: Record<string, string> = {}) =>
  app.fastify.inject({ method: "POST", url: `/api/auth/app-sign-in/${path}`, payload, headers });
const meOf = async (cookie: string) =>
  app.fastify.inject({ url: "/api/v1/auth/me", ...(cookie ? { headers: { cookie } } : {}) });

/** 앱이 시작한 요청. 비밀값은 앱만 가진다 */
async function start() {
  const verifier = randomBytes(32).toString("base64url");
  const verifierHash = createHash("sha256").update(verifier).digest("base64url");
  const res = await post("start", { verifierHash });
  expect(res.statusCode, res.body).toBe(200);
  const { request, tag } = res.json() as { request: string; tag: string };
  return { request, tag, verifier };
}
/** 브라우저에서 패스키로 확인한다 */
async function approve(request: string, key: Passkey, cookie = "") {
  const asked = await post("options", { request });
  expect(asked.statusCode, asked.body).toBe(200);
  const { options, state } = asked.json() as { options: { challenge: string }; state: string };
  const response = key.sign(options.challenge);
  return post("approve", { request, state, response }, cookie ? { cookie } : {});
}
const deactivate = (userId: string) =>
  app.db.update(memberships).set({ deactivatedAt: new Date() }).where(eq(memberships.userId, userId));

describe("데스크톱 앱이 브라우저에서 확인하고 돌아오면", () => {
  it("확인한 사람으로 앱만 로그인한다. 브라우저에 로그인돼 있던 사람과는 상관없다", async () => {
    const bee = await joinMember(app);
    const cat = await joinMember(app, { handle: "cat" });
    const before = await loginSessionsOf(app, bee.id);
    const asked = await start();
    const approved = await approve(asked.request, await passkeyOf(app, bee.id), cat.cookie);
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toMatchObject({ tag: asked.tag, user: { email: bee.email } });
    // 브라우저에는 쿠키도 세션도 주지 않는다
    expect(approved.headers["set-cookie"]).toBeUndefined();
    expect(await loginSessionsOf(app, bee.id)).toEqual(before);

    const done = await post("finish", { ...asked, code: approved.json().code });
    expect(done.statusCode, done.body).toBe(200);
    const me = await meOf(cookieOf(done.headers));
    expect([me.statusCode, me.json().user.id]).toEqual([200, bee.id]);
    expect(await loginSessionsOf(app, bee.id)).toHaveLength(before.length + 1);
  });

  it("비활성 멤버는 브라우저에서 확인하지 못하고, 확인한 뒤에 비활성이 됐어도 앱에 들어오지 못한다", async () => {
    const bee = await joinMember(app);
    const key = await passkeyOf(app, bee.id);
    const asked = await start();
    const { code } = (await approve(asked.request, key)).json() as { code: string };
    await deactivate(bee.id);
    const late = await post("finish", { ...asked, code });
    expect([late.statusCode, late.json().userMessage]).toEqual([403, DEACTIVATED_LOGIN]);
    expect(late.headers["set-cookie"]).toBeUndefined();

    const again = await approve((await start()).request, key);
    expect([again.statusCode, again.json().userMessage]).toEqual([403, DEACTIVATED_LOGIN]);
    expect(again.json().code).not.toMatch(/^\d{6}$/);
  });

  it("요청, 비밀값, 숫자가 서버의 기록에 남지 않는다. 브라우저로 확인했다는 것은 남는다", async () => {
    const bee = await joinMember(app);
    const key = await passkeyOf(app, bee.id);
    const asked = await start();
    const { code } = (await approve(asked.request, key)).json() as { code: string };
    const other = code === "000000" ? "111111" : "000000";
    expect((await post("finish", { ...asked, code: other })).statusCode).toBe(401);
    expect((await post("finish", { ...asked, code })).statusCode).toBe(200);

    const log = lines.join("");
    expect(log).toContain("/api/auth/app-sign-in/finish");
    for (const secret of [asked.request, asked.tag, asked.verifier, `"${code}"`, `"${other}"`])
      expect(log).not.toContain(secret);
    const events = lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "login event" && l.throughBrowser);
    expect(events.map((e) => [e.action, e.outcome, e.method, e.userId])).toEqual([
      ["auth.login_failed", "failure", "passkey", bee.id],
      [expect.any(String), "success", "passkey", bee.id],
    ]);
  });
});
