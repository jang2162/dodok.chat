/**
 * 비공개 채널 만들기 — 만든 사람이 참여자이자 채널 관리자이고, 남에게는 생겼다는 것도 알리지 않는다. 에이전트가 만들면 시킨 사람의
 * 채널이고 에이전트는 들어가지 않는다
 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { approvals, channels, messages, opsEvents } from "../src/db/schema";
import { listMembers } from "../src/modules/channels/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { errorOf, expectOk, openRun } from "./helpers/control";
import { signedIn, type User } from "./helpers/private";
import { connectWire, type WireClient } from "./helpers/wire";

const settle = async (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

describe("비공개 채널 만들기", () => {
  let app: App;
  let owner: User;
  let mia: User;
  const sockets: WireClient[] = [];

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], privateChannels: true });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = { id: app.ownerUserId, cookie: (await login(app)).cookie };
    mia = await userWithRole(app, "mia", "member");
  }, 60_000);
  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });

  const call = async (as: User, method: string, path: string, payload?: object) =>
    app.fastify.inject({
      method: method as "GET",
      url: `/api/v1/orgs/default${path}`,
      headers: signedIn(as),
      ...(payload === undefined ? {} : { payload }),
    });
  const listen = async (user: User) => {
    const socket = await connectWire(app, user.cookie);
    sockets.push(socket);
    const seen: string[] = [];
    socket.onAny((event: string, p: unknown) => seen.push(`${event} ${JSON.stringify(p)}`));
    await settle();
    seen.length = 0;
    return seen;
  };
  const seats = async (id: string) =>
    (await listMembers(app.db, id)).map((m) => ({
      type: m.memberType,
      id: m.memberId,
      admin: m.channelAdmin === true,
    }));

  it("멤버도 만든다 — 만든 사람이 채널 관리자이고 소유자에게는 없는 채널이다", async () => {
    const [mine, theirs] = [await listen(mia), await listen(owner)];
    const res = await call(mia, "POST", "/channels", { name: "비밀채용", visibility: "private" });
    expect(res.statusCode, res.body).toBe(201);
    const { channel } = res.json();
    expect(channel).toMatchObject({ kind: "channel", visibility: "private" });
    // 저장한 종류가 달라야 앞 버전의 서버가 열지 않는다
    expect((await app.db.select().from(channels).where(eq(channels.id, channel.id)))[0]).toMatchObject({
      kind: "private",
      visibility: "private",
    });
    expect(await seats(channel.id)).toEqual([{ type: "user", id: mia.id, admin: true }]);
    expect((await call(mia, "GET", `/channels/${channel.id}`)).statusCode).toBe(200);
    expect((await call(owner, "GET", `/channels/${channel.id}`)).statusCode).toBe(404);
    expect((await call(owner, "GET", "/channels")).body).not.toContain(channel.id);
    await settle();
    expect(mine.join()).toContain(channel.id);
    expect(theirs.join()).not.toContain(channel.id);
  });

  it("공개로 만든 채널에는 채널 관리자가 없다", async () => {
    const { channel } = (await call(mia, "POST", "/channels", { name: "공개방" })).json();
    expect(await seats(channel.id)).toEqual([{ type: "user", id: mia.id, admin: false }]);
    expect((await call(owner, "GET", `/channels/${channel.id}`)).statusCode).toBe(200);
  });

  it("에이전트가 만들면 카드가 비공개라고 말하고, 시킨 사람의 채널이 된다", async () => {
    const { run, channel: here, principal } = await openRun(app, mia.id);
    const made = app.control.call(principal, "create_channel", { name: "처우", visibility: "private" });
    const card = await vi.waitFor(async () => {
      const [row] = await app.db.select().from(approvals).where(eq(approvals.runId, run.id));
      expect(row).toBeDefined();
      return row!;
    });
    expect(card.title).toContain("비공개 채널 #처우");
    expect(card.description).toContain("공개 범위: 비공개. 초대한 사람만 볼 수 있습니다.");
    expect(card.description).toContain("에이전트는 넣지 않습니다");
    const socket = await connectWire(app, mia.cookie);
    sockets.push(socket);
    await socket.emitWithAck("approval.resolve", { approvalId: card.id, decision: "allow-once" } as never);
    const { channel } = expectOk(await made) as { channel: { id: string; visibility: string } };
    expect(channel.visibility).toBe("private");
    expect(await seats(channel.id)).toEqual([{ type: "user", id: mia.id, admin: true }]);
    expect((await call(owner, "GET", `/channels/${channel.id}`)).statusCode).toBe(404);
    // 만든 실행도 그 채널을 읽지 못한다 — 도는 자리가 다르고 에이전트가 참여자가 아니다
    const read = await app.control.call({ ...principal, outOfScope: true }, "get_channel", {
      channelId: channel.id,
    });
    expect(errorOf(read).code).toBe("OUT_OF_SCOPE");
    // 관리자가 보는 운영 기록에는 어느 채널인지 없다
    const events = await app.db.select().from(opsEvents);
    expect(events.some((e) => JSON.stringify(e).includes("create_channel"))).toBe(true);
    expect(JSON.stringify(events)).not.toContain(channel.id);
    expect(JSON.stringify(events)).not.toContain("처우");
    // 부탁한 대화에 남는 것은 카드뿐이다 — 새 채널을 알리는 글은 없다
    expect(await app.db.select().from(messages).where(eq(messages.channelId, here.id))).toEqual([]);
  });

  it("시킨 사람이 없는 실행은 만들지 못한다 — 카드도 뜨지 않는다", async () => {
    const { run, principal } = await openRun(app, null);
    const count = async () => (await app.db.select({ id: channels.id }).from(channels)).length;
    const before = await count();
    const res = await app.control.call(principal, "create_channel", { name: "몰래", visibility: "private" });
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(await app.db.select().from(approvals).where(eq(approvals.runId, run.id))).toEqual([]);
    expect(await count()).toBe(before);
  });
});
