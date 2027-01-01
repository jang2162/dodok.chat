/** 실시간 연결과 로그인 — 누가 붙고, 세션이 끝나면 언제 끊기는가 */
import { WIRE_PROTOCOL } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { memberships } from "../src/db/schema";
import { bootTestApp, joinMember, login, TEST_LOCAL_TOKEN } from "./helpers/app";
import { loginSessionsOf, oldCookie, signInWeb } from "./helpers/session";
import { connectWeb, connectWire, openWire, type WireClient } from "./helpers/wire";

const ORIGIN = "http://localhost:5173";
let app: App;
const sockets: WireClient[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  await app.close();
});

async function boot(deps: Parameters<typeof bootTestApp>[1] = {}): Promise<void> {
  app = await bootTestApp({}, { limits: { localLoginPerMin: 100 }, ...deps });
  await app.fastify.listen({ host: "127.0.0.1", port: 0 });
}
const web = async (cookie: string) => {
  const socket = await connectWeb(app, cookie);
  sockets.push(socket);
  return socket;
};
const ended = (socket: WireClient) => new Promise<string>((resolve) => socket.once("disconnect", resolve));
/** 같은 연결의 왕복 한 번 — 끊겼다면 이미 드러난다 */
const answers = async (socket: WireClient) =>
  (await socket.timeout(2_000).emitWithAck("channel.unsubscribe", { channelId: uuidv7() })).ok;
const post = (url: string, payload: object | undefined, cookie: string) =>
  app.fastify.inject({ method: "POST", url, headers: { cookie }, ...(payload ? { payload } : {}) });
const sql = (text: string, values: unknown[] = []) => app.auth.old.pool.query(text, values);
const DROPPED = "io server disconnect";

describe("붙기", () => {
  const attempt = (auth: Record<string, unknown>, headers: Record<string, string> = {}) =>
    new Promise<string>((resolve) => {
      const socket = openWire(app, { protocol: WIRE_PROTOCOL, ...auth }, headers);
      const done = (result: string) => {
        socket.close();
        resolve(result);
      };
      socket.once("connect", () => done("connected"));
      socket.once("connect_error", (err) => done((err as { data?: { code?: string } }).data?.code ?? "?"));
    });

  it("로그인 쿠키, 업데이트하기 전의 쿠키, 스크립트의 값으로 붙는다. 그 밖은 UNAUTHORIZED", async () => {
    await boot();
    const { cookie } = await signInWeb(app, "owner", TEST_LOCAL_TOKEN);
    const old = await oldCookie(app, app.ownerUserId);
    const script = await login(app);
    const origin = { origin: ORIGIN };
    expect({
      login: await attempt({}, { ...origin, cookie }),
      old: await attempt({}, { ...origin, cookie: old.cookie }),
      script: await attempt({ token: script.token }),
      // 토큰이 있으면 그것만 본다
      tokenFirst: await attempt({ token: "bogus" }, { ...origin, cookie }),
      // 쿠키는 포트를 가리지 않는다 — 같은 컴퓨터의 다른 화면이 실어 보낼 수 있다
      otherPort: await attempt({}, { origin: "http://localhost:5174", cookie }),
      otherScheme: await attempt({}, { origin: "https://localhost:5173", cookie }),
      noOrigin: await attempt({}, { cookie }),
      crossSite: await attempt({}, { origin: "https://evil.example", cookie }),
      crossSiteOld: await attempt({}, { origin: "https://evil.example", cookie: old.cookie }),
      scriptInCookie: await attempt(
        {},
        { ...origin, cookie: `dodok.session=${encodeURIComponent(script.token)}` },
      ),
      none: await attempt({}, origin),
      wrong: await attempt(
        {},
        { ...origin, cookie: cookie.replace(/(session_token=[^;]*)[^;]{6}/, "$1AAAAAA") },
      ),
      protocol: await attempt({ protocol: WIRE_PROTOCOL + 1 }, { ...origin, cookie }),
    }).toEqual({
      login: "connected",
      old: "connected",
      script: "connected",
      tokenFirst: "UNAUTHORIZED",
      otherPort: "UNAUTHORIZED",
      otherScheme: "UNAUTHORIZED",
      // 브라우저가 아니다
      noOrigin: "connected",
      crossSite: "UNAUTHORIZED",
      crossSiteOld: "UNAUTHORIZED",
      scriptInCookie: "UNAUTHORIZED",
      none: "UNAUTHORIZED",
      wrong: "UNAUTHORIZED",
      protocol: "PROTOCOL_MISMATCH",
    });
  });

  it("악수는 세션을 늘리거나 옛 쿠키를 바꾸지 않는다 — 쿠키를 실을 수 있는 응답에 남긴다", async () => {
    await boot();
    const old = await oldCookie(app, app.ownerUserId);
    const res = await fetch(`${app.url}/socket.io/?EIO=4&transport=polling`, {
      headers: { cookie: old.cookie, origin: ORIGIN },
    });
    expect(res.headers.getSetCookie()).toEqual([]);
    await web(old.cookie);
    expect(await loginSessionsOf(app, app.ownerUserId)).toEqual([]);
  });

  it("비활성 멤버는 살아 있는 세션으로도 붙지 못한다", async () => {
    await boot();
    const bee = await joinMember(app);
    await app.db.update(memberships).set({ deactivatedAt: new Date() }).where(eq(memberships.userId, bee.id));
    await expect(connectWeb(app, bee.cookie)).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
  });

  it("악수와 연결 사이에 세션이 끝나면 바로 끊는다", async () => {
    await boot();
    const bee = await joinMember(app);
    app.io.use(async (_socket, next) => {
      await sql("DELETE FROM core.session WHERE user_id = $1", [bee.id]);
      next();
    });
    const socket = openWire(app, { protocol: WIRE_PROTOCOL }, { origin: ORIGIN, cookie: bee.cookie });
    sockets.push(socket);
    expect(await ended(socket)).toBe(DROPPED);
  });
});

describe("끊기 — 이 서버에서 끝낸 세션은 바로", () => {
  it("로그아웃하면 같은 쿠키를 쓰는 탭이 모두 끊기고 다른 기기는 남는다", async () => {
    await boot();
    const bee = await joinMember(app);
    const other = await web((await signInWeb(app, bee.email, bee.password)).cookie);
    const tabs = [await web(bee.cookie), await web(bee.cookie)];
    const reasons = Promise.all(tabs.map(ended));
    expect((await post("/api/auth/sign-out", undefined, bee.cookie)).statusCode).toBeLessThan(300);
    expect(await reasons).toEqual([DROPPED, DROPPED]);
    expect(await answers(other)).toBe(true);
  });

  it("비밀번호를 바꾸면 다른 기기만 끊긴다 — 업데이트하기 전의 쿠키로 붙은 것과 스크립트도", async () => {
    await boot();
    const bee = await joinMember(app);
    const mine = await web(bee.cookie);
    const ownerSocket = await web((await signInWeb(app, "owner", TEST_LOCAL_TOKEN)).cookie);
    const others = [
      await web((await signInWeb(app, bee.email, bee.password)).cookie),
      await web((await oldCookie(app, bee.id)).cookie),
      await connectWire(app, (await app.auth.old.openScript(bee.id)).value),
    ];
    sockets.push(others[2]!);
    const reasons = Promise.all(others.map(ended));
    const body = { currentPassword: bee.password, newPassword: "a-brand-new-password" };
    const res = await post("/api/auth/change-password", body, bee.cookie);
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await reasons).toEqual([DROPPED, DROPPED, DROPPED]);
    expect([await answers(mine), await answers(ownerSocket)]).toEqual([true, true]);
  });

  it("끊을 세션이 없으면 아무도 끊지 않는다", async () => {
    await boot();
    const bee = await joinMember(app);
    const all = [await web(bee.cookie), await web((await signInWeb(app, "owner", TEST_LOCAL_TOKEN)).cookie)];
    const body = { currentPassword: bee.password, newPassword: "a-brand-new-password" };
    expect((await post("/api/auth/change-password", body, bee.cookie)).statusCode).toBeLessThan(300);
    expect(await Promise.all(all.map(answers))).toEqual([true, true]);
  });

  it("끊는 순간에는 이미 세션의 줄이 없다 — 먼저 끊으면 곧바로 다시 붙는다", async () => {
    await boot();
    const bee = await joinMember(app);
    const [first] = await loginSessionsOf(app, bee.id);
    const left: Promise<number>[] = [];
    const real = app.io.in.bind(app.io);
    vi.spyOn(app.io, "in").mockImplementation((room) => {
      left.push(sql("SELECT 1 FROM core.session WHERE id = $1", [first]).then((r) => r.rows.length));
      return real(room);
    });
    await post("/api/auth/sign-out", undefined, bee.cookie);
    await vi.waitFor(() => expect(left.length).toBeGreaterThan(0));
    expect(await Promise.all(left)).toEqual(left.map(() => 0));
  });
});

describe("끊기 — 기한이 지나거나 다른 프로세스가 끝낸 세션은 다음 확인에", () => {
  it("세 가지 세션 모두 줄이 지워지고 소켓이 끊긴다. 살아 있는 것은 남는다", async () => {
    await boot({ sessionSweepIntervalMs: 30 });
    const bee = await joinMember(app);
    const late = await signInWeb(app, bee.email, bee.password);
    const gone = await signInWeb(app, bee.email, bee.password);
    const ids = await loginSessionsOf(app, bee.id);
    const old = await oldCookie(app, bee.id);
    const script = await app.auth.old.openScript(bee.id);
    const kept = [
      await web(bee.cookie),
      await web((await oldCookie(app, bee.id)).cookie),
      await connectWire(app, (await app.auth.old.openScript(bee.id)).value),
    ];
    const cut = [
      await web(late.cookie),
      await web(gone.cookie),
      await web(old.cookie),
      await connectWire(app, script.value),
    ];
    sockets.push(kept[2]!, cut[3]!);
    const reasons = Promise.all(cut.map(ended));
    const past = "expires_at = now() - interval '1 second'";
    await sql(`UPDATE core.session SET ${past} WHERE id = $1`, [ids[1]]);
    // 명령은 다른 프로세스라 이 서버에 알리지 못한다
    await sql("DELETE FROM core.session WHERE id = $1", [ids[2]]);
    await sql(`UPDATE public.session SET ${past} WHERE id = ANY($1)`, [[old.id, script.id]]);
    expect(await reasons).toEqual(Array(4).fill(DROPPED));
    expect(await Promise.all(kept.map(answers))).toEqual([true, true, true]);
    expect(await loginSessionsOf(app, bee.id)).toEqual([ids[0]]);
    expect(
      (await sql("SELECT 1 FROM public.session WHERE id = ANY($1)", [[old.id, script.id]])).rows,
    ).toEqual([]);
  });
});
