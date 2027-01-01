import { PushDeviceInput } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { session as authSession } from "../src/db/schema";
import { pushDevices } from "../src/db/schema";
import { deleteDeviceById, listDevices, removeDevice, upsertDevice } from "../src/modules/push/devices";
import { sweepSessions } from "../src/realtime/socket";
import { bootTestApp, userWithRole } from "./helpers/app";
import { testEnv } from "./helpers/env";
import { openSession } from "./helpers/session";

const TOKEN = "ab".repeat(32);
const IOS = { platform: "ios", token: TOKEN, appId: "chat.dodok.app", environment: "sandbox" } as const;
const ANDROID = { platform: "android", token: "fcm-token-1", appId: "chat.dodok.android" } as const;

describe("푸시 기기 저장소", () => {
  let app: App;
  let a: { id: string; sessionId: string };
  let b: { id: string; sessionId: string };

  const newSession = async (userId: string) => {
    return (await openSession(app, userId)).id;
  };
  const rows = async () => app.db.login.select().from(pushDevices);
  const rowOf = async (token: string) => (await rows()).find((r) => r.token === token);

  beforeAll(async () => {
    app = await bootTestApp();
    const ua = await userWithRole(app, "dev-a", "member");
    const ub = await userWithRole(app, "dev-b", "member");
    a = { id: ua.id, sessionId: await newSession(ua.id) };
    b = { id: ub.id, sessionId: await newSession(ub.id) };
  });
  afterAll(async () => {
    await app.close();
  });

  it("새 등록은 행을 만든다(iOS environment 보존, Android 는 null)", async () => {
    const android = await upsertDevice(
      app.db,
      { userId: a.id, sessionId: await newSession(a.id), script: true },
      ANDROID,
      new Date(),
    );
    expect(android.environment).toBeNull();
    await app.db.login.delete(pushDevices).where(eq(pushDevices.token, ANDROID.token));
    const now = new Date(1_000_000);
    const ios = await upsertDevice(app.db, { userId: a.id, sessionId: a.sessionId, script: true }, IOS, now);
    expect(ios).toMatchObject({
      userId: a.id,
      sessionId: a.sessionId,
      platform: "ios",
      token: TOKEN,
      appId: IOS.appId,
      environment: "sandbox",
      createdAt: now,
      lastSeenAt: now,
    });
    expect(await rows()).toHaveLength(1);
  });

  it("같은 사용자가 같은 토큰을 다시 등록하면 last_seen_at 만 바뀐다(id·created_at 유지)", async () => {
    const first = await rowOf(TOKEN);
    const later = new Date(2_000_000);
    const again = await upsertDevice(
      app.db,
      { userId: a.id, sessionId: a.sessionId, script: true },
      IOS,
      later,
    );
    expect(again).toMatchObject({ id: first?.id, createdAt: first?.createdAt, lastSeenAt: later });
    expect((await rows()).filter((r) => r.token === TOKEN)).toHaveLength(1);
  });

  it("[Review Focus 1] 같은 토큰을 다른 사용자·세션이 등록하면 행이 옮겨 가고 옛 사용자 목록은 비는다", async () => {
    const first = await rowOf(TOKEN);
    const moved = await upsertDevice(
      app.db,
      { userId: b.id, sessionId: b.sessionId, script: true },
      { ...IOS, environment: "production", appId: "chat.dodok.app.beta" },
      new Date(3_000_000),
    );
    expect(moved).toMatchObject({
      id: first?.id,
      userId: b.id,
      sessionId: b.sessionId,
      environment: "production",
      appId: "chat.dodok.app.beta",
    });
    expect((await rows()).filter((r) => r.token === TOKEN)).toHaveLength(1);
    expect((await listDevices(app.db, a.id)).map((d) => d.token)).not.toContain(TOKEN);
    expect((await listDevices(app.db, b.id)).map((d) => d.token)).toEqual([TOKEN]);
  });

  it("removeDevice 는 남의 행을 지우지 않고, 자기 행은 지우고, 없는 토큰은 조용하다", async () => {
    await removeDevice(app.db, a.id, TOKEN); // 지금은 b 의 행
    expect(await rowOf(TOKEN)).toBeDefined();
    await removeDevice(app.db, a.id, "없는-토큰");
    await removeDevice(app.db, b.id, TOKEN);
    expect(await rowOf(TOKEN)).toBeUndefined();
  });

  it("세션을 지우면 그 세션의 기기가 cascade 로 지워진다", async () => {
    const sid = await newSession(a.id);
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: sid, script: true },
      { ...ANDROID, token: "cascade-token" },
      new Date(),
    );
    await app.db.login.delete(authSession).where(eq(authSession.id, sid));
    expect(await rowOf("cascade-token")).toBeUndefined();
  });

  it("만료된 세션의 기기는 청소 전에도 listDevices 에서 빠지고, 청소가 행을 지운다", async () => {
    const live = await newSession(a.id);
    const stale = await newSession(a.id);
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: live, script: true },
      { ...ANDROID, token: "live-token" },
      new Date(),
    );
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: stale, script: true },
      { ...ANDROID, token: "stale-token" },
      new Date(),
    );
    await app.db.login
      .update(authSession)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authSession.id, stale));
    const tokens = (await listDevices(app.db, a.id)).map((d) => d.token);
    expect(tokens).toContain("live-token");
    expect(tokens).not.toContain("stale-token");
    expect(await rowOf("stale-token")).toBeDefined();
    await sweepSessions(app.io, { auth: app.auth, appOrigin: testEnv.PUBLIC_URL! });
    expect(await rowOf("stale-token")).toBeUndefined();
    expect(await rowOf("live-token")).toBeDefined();
  });

  it("deleteDeviceById 는 그 행 하나만 지운다", async () => {
    const x = await upsertDevice(
      app.db,
      { userId: a.id, sessionId: await newSession(a.id), script: true },
      { ...ANDROID, token: "del-x" },
      new Date(),
    );
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: await newSession(a.id), script: true },
      { ...ANDROID, token: "del-y" },
      new Date(),
    );
    await deleteDeviceById(app.db, x.id);
    expect(await rowOf("del-x")).toBeUndefined();
    expect(await rowOf("del-y")).toBeDefined();
  });

  it("대소문자만 다른 iOS 토큰을 다른 사용자가 등록하면 행 하나가 옮겨 간다(정규화 경계)", async () => {
    const upper = PushDeviceInput.parse({ ...IOS, token: "AB".repeat(32) });
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: a.sessionId, script: true },
      PushDeviceInput.parse(IOS),
      new Date(1),
    );
    await upsertDevice(app.db, { userId: b.id, sessionId: b.sessionId, script: true }, upper, new Date(2));
    expect((await rows()).filter((r) => r.token === TOKEN)).toHaveLength(1);
    expect((await listDevices(app.db, a.id)).filter((d) => d.token === TOKEN)).toHaveLength(0);
    expect((await listDevices(app.db, b.id)).filter((d) => d.token === TOKEN)).toHaveLength(1);
    await removeDevice(app.db, b.id, "AB".repeat(32));
    expect(await rowOf(TOKEN)).toBeUndefined();
  });

  it("세션당 기기 1행 — 같은 세션이 토큰 A 뒤 B 를 등록하면 B 하나", async () => {
    const sid = await newSession(a.id);
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: sid, script: true },
      { ...ANDROID, token: "tok-A" },
      new Date(1),
    );
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: sid, script: true },
      { ...ANDROID, token: "tok-B" },
      new Date(2),
    );
    expect((await rows()).filter((r) => r.sessionId === sid).map((r) => r.token)).toEqual(["tok-B"]);
  });

  it("세션당 1행은 세션 단위다 — 같은 사용자의 다른 세션 기기는 남는다", async () => {
    const s1 = await newSession(a.id);
    const s2 = await newSession(a.id);
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: s1, script: true },
      { ...ANDROID, token: "tok-S1" },
      new Date(1),
    );
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: s2, script: true },
      { ...ANDROID, token: "tok-S2" },
      new Date(2),
    );
    expect(await rowOf("tok-S1")).toMatchObject({ userId: a.id, sessionId: s1 });
    expect(await rowOf("tok-S2")).toMatchObject({ userId: a.id, sessionId: s2 });
    expect((await listDevices(app.db, a.id)).map((d) => d.token)).toEqual(
      expect.arrayContaining(["tok-S1", "tok-S2"]),
    );
  });

  it("upsert 가 던지면 그 세션의 옛 행을 지운 것도 되돌린다 — 세션의 기기가 0개로 남지 않는다", async () => {
    const sid = await newSession(a.id);
    await upsertDevice(
      app.db,
      { userId: a.id, sessionId: sid, script: true },
      { ...ANDROID, token: "tok-keep" },
      new Date(1),
    );
    // 없는 사용자 → user_id 외래 키로 insert 가 던진다(지우기는 그 앞에서 이미 돌았다)
    await expect(async () =>
      upsertDevice(
        app.db,
        { userId: "no-such-user", sessionId: sid, script: true },
        { ...ANDROID, token: "tok-fail" },
        new Date(2),
      ),
    ).rejects.toThrow();
    expect(await rowOf("tok-keep")).toMatchObject({ userId: a.id, sessionId: sid });
    expect(await rowOf("tok-fail")).toBeUndefined();
  });
});
