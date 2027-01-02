/**
 * 앞서 온 첨부를 읽는 도구(read_attachment) — 읽기 범위가 read_messages 와 같은지, 한 번 쓰는 허락이 그 실행·연결·첨부에만 통하는지
 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { ATTACHMENT_GRANT_HEADER, READ_ATTACHMENT_LIMITS, type ReadAttachmentGrant } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { channels, memberships, runs } from "../src/db/schema";
import { insertInvite } from "../src/modules/conversations/invited-agents";
import { createAttachmentGrants, GRANT_TTL_MS } from "../src/modules/control/attachment-grants";
import type { Principal } from "../src/modules/control/principal";
import { createUserMessage } from "../src/modules/messages/service";
import { issueBridgeToken } from "../src/modules/setup/tokens";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { errorOf, expectOk, newAgent, newChannel, openRun, pat } from "./helpers/control";
import { FAKE_GATEWAY_ID, insertGateway } from "./helpers/gateways";
import { signedIn, makePrivate, removeSeat, type User } from "./helpers/private";
import { channelConversation, createDmChannelForTest, seedConversation } from "./helpers/seed";
import { testEnv } from "./helpers/env";
import { LIMITS } from "../src/modules/ops/limits";

const HOME_ID = "00000000-0000-4000-8000-0000000000b7";
let app: App;
let owner: User;
let mia: User;
let kai: User;
let tokens: { office: string; home: string };
let clock = 0;

beforeAll(async () => {
  const many = 100_000;
  app = await bootTestApp(
    {},
    {
      adapters: [new FakeAdapter()],
      limitClock: () => clock,
      limits: {
        ...LIMITS,
        restPerMin: many,
        controlPerMin: many,
        controlWritePerMin: many,
        uploadPerMin: many,
      },
    },
  );
  owner = { id: app.ownerUserId, cookie: (await login(app)).cookie };
  mia = await userWithRole(app, "mia", "member");
  kai = await userWithRole(app, "kai", "member");
  await insertGateway(app.db, app.workspaceId, { id: HOME_ID, name: "집" });
  tokens = {
    office: (await issueBridgeToken(app.db, app.workspaceId, FAKE_GATEWAY_ID, "office")).token,
    home: (await issueBridgeToken(app.db, app.workspaceId, HOME_ID, "home")).token,
  };
}, 60_000);
afterAll(async () => app.close());

type Place = { channelId: string; conversationId: string };
type Posted = Place & { messageId: string; attachmentId: string };

async function post(who: User, place: Place, threadRootId?: string, body = "PRIVATE BODY"): Promise<Posted> {
  const res = await app.fastify.inject({
    method: "POST",
    url: `/api/v1/attachments?channelId=${place.channelId}`,
    headers: {
      ...signedIn(who),
      "content-type": "application/octet-stream",
      "x-dodok-file-name": encodeURIComponent("인수인계.md"),
    },
    payload: Buffer.from(body),
  });
  expect(res.statusCode, res.body).toBe(200);
  const attachmentId = (res.json() as { id: string }).id;
  const message = await createUserMessage(app.db, app.bus, {
    conversationId: place.conversationId,
    authorId: who.id,
    bodyMd: "문서",
    clientMsgId: uuid(),
    attachments: [attachmentId],
    ...(threadRootId === undefined ? {} : { threadRootId }),
  });
  return { ...place, messageId: message.id, attachmentId };
}

const placeOf = async (channelId: string): Promise<Place> => ({
  channelId,
  conversationId: await channelConversation(app.db, channelId),
});
const room = async (people: User[] = [mia, kai]) => {
  const agent = await newAgent(app);
  const { channel } = await openRun(app, mia.id, {
    channel: await newChannel(app, { members: people.map((p) => p.id) }),
  });
  await app.db.update(channels).set({ createdBy: people[0]!.id }).where(eq(channels.id, channel.id));
  const { addMember } = await import("../src/modules/channels/service");
  await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
  const place = await placeOf(channel.id);
  const posted = await post(people[0]!, place);
  await makePrivate(app, channel.id);
  // 채널을 만든 사람은 저절로 참여자다
  await removeSeat(app, channel.id, owner.id);
  return { agent, channel, ...posted };
};
const dm = async (who: User) => {
  const agent = await newAgent(app);
  const channel = await createDmChannelForTest(app.db, {
    workspaceId: app.workspaceId,
    ownerId: who.id,
    agentId: agent.id,
  });
  const conversationId = await seedConversation(app.db, channel.id, { createdBy: who.id });
  const { agents } = await import("../src/db/schema");
  await app.db.update(agents).set({ dmAccess: "everyone" }).where(eq(agents.id, agent.id));
  return { agent, channel, ...(await post(who, { channelId: channel.id, conversationId })) };
};

const call = (p: Principal, a: Pick<Posted, "messageId" | "attachmentId">) =>
  app.control.call(p, "read_attachment", { messageId: a.messageId, attachmentId: a.attachmentId });
const granted = async (p: Principal, a: Posted) => expectOk(await call(p, a)) as ReadAttachmentGrant;
const fetchWith = (grant: string, attachmentId: string, token = tokens.office) =>
  app.fastify.inject({
    method: "GET",
    url: `/bridge/attachments/${attachmentId}`,
    headers: { authorization: `Bearer ${token}`, [ATTACHMENT_GRANT_HEADER]: grant },
  });

/** 두 도구가 같은 답을 낸다 — ok 면 바이트까지 받아 본다 */
async function same(p: Principal, a: Posted, want: "ok" | "linked" | "NOT_FOUND" | "OUT_OF_SCOPE") {
  const read = await app.control.call(p, "read_messages", { conversationId: a.conversationId });
  const got = await call(p, a);
  if (want !== "ok" && want !== "linked") {
    expect(errorOf(read).code).toBe(want);
    expect(errorOf(got).code).toBe(want);
    return;
  }
  const scope = want === "linked" ? "linked" : undefined;
  expect((expectOk(read) as { scope?: string }).scope).toBe(scope);
  const grant = expectOk(got) as ReadAttachmentGrant;
  expect(grant.scope).toBe(scope);
  const res = await fetchWith(grant.grant, a.attachmentId);
  expect([res.statusCode, res.body]).toEqual([200, "PRIVATE BODY"]);
}

describe("읽기 범위 — read_messages 와 같다", () => {
  it("일반 채널의 다른 세션과 스레드", async () => {
    const place = await placeOf((await newChannel(app)).id);
    const root = await post(kai, place);
    const { principal } = await openRun(app, mia.id);
    await same(principal, root, "ok");
    await same(principal, await post(kai, place, root.messageId), "ok");
  });

  it("비공개 채널은 그 채널의 실행만 — 내보내지면 그때부터 못 읽는다", async () => {
    const r = await room();
    const inside = await openRun(app, mia.id, r);
    await same(inside.principal, r, "ok");
    await same((await openRun(app, mia.id)).principal, r, "OUT_OF_SCOPE");
    await same((await openRun(app, owner.id)).principal, r, "NOT_FOUND");
    await same((await openRun(app, null, r)).principal, r, "ok");
    await same((await openRun(app, null)).principal, r, "NOT_FOUND");
    const { outOfScope: _, ...old } = (await openRun(app, mia.id)).principal;
    await same(old, r, "NOT_FOUND");
    // 허락을 받은 뒤에 내보내져도 바이트를 받지 못한다
    const { grant } = await granted(inside.principal, r);
    await removeSeat(app, r.channelId, mia.id);
    expect((await fetchWith(grant, r.attachmentId)).statusCode).toBe(404);
    await same(inside.principal, r, "NOT_FOUND");
  });

  it("세션에만 초대된 에이전트는 그 세션만", async () => {
    const r = await room();
    const guest = await newAgent(app);
    const only = await seedConversation(app.db, r.channelId, { createdBy: mia.id });
    await insertInvite(app.db, { conversationId: only, agentId: guest.id, invitedBy: mia.id });
    const mine = await post(mia, { channelId: r.channelId, conversationId: only });
    const { principal } = await openRun(app, mia.id, {
      channel: r.channel,
      agent: guest,
      conversationId: only,
    });
    await same(principal, mine, "ok");
    await same(principal, r, "OUT_OF_SCOPE");
  });

  it("1:1 DM — 그 DM 의 실행만, 남의 DM 은 있다는 것도 알리지 않는다", async () => {
    const d = await dm(mia);
    await same((await openRun(app, mia.id, d as never)).principal, d, "ok");
    await same((await openRun(app, mia.id)).principal, d, "OUT_OF_SCOPE");
    const other = await dm(mia);
    await same((await openRun(app, mia.id, other as never)).principal, d, "OUT_OF_SCOPE");
    await same((await openRun(app, kai.id)).principal, d, "NOT_FOUND");
    const got = await call((await openRun(app, kai.id)).principal, d);
    const none = await call((await openRun(app, kai.id)).principal, { ...d, messageId: uuid() });
    expect(got).toEqual(none);
  });

  it("사람이 링크한 대화는 그 실행에서만, 링크한 사람이 읽을 때만", async () => {
    const d = await dm(mia);
    const linked = async (who: User) => {
      const channel = await newChannel(app, { members: [who.id] });
      const conversationId = await channelConversation(app.db, channel.id);
      const m = await createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: who.id,
        bodyMd: `${new URL(testEnv.PUBLIC_URL!).origin}/c/${d.channelId}/s/${d.conversationId} 봐 줘`,
        clientMsgId: uuid(),
      });
      return (await openRun(app, who.id, { channel, conversationId, triggerMessageId: m.id })).principal;
    };
    await same(await linked(mia), d, "linked");
    await same(await linked(kai), d, "NOT_FOUND");
    await same((await openRun(app, mia.id)).principal, d, "OUT_OF_SCOPE");
  });

  it("비활성화된 사람의 실행, 지운 채널, 지운 글", async () => {
    const place = await placeOf((await newChannel(app)).id);
    const a = await post(mia, place);
    const { principal } = await openRun(app, kai.id);
    const { grant } = await granted(principal, a);
    const seat = and(eq(memberships.workspaceId, app.workspaceId), eq(memberships.userId, kai.id));
    await app.db.update(memberships).set({ deactivatedAt: new Date() }).where(seat);
    try {
      expect((await call(principal, a)).ok).toBe(false);
      expect((await fetchWith(grant, a.attachmentId)).statusCode).toBe(404);
    } finally {
      await app.db.update(memberships).set({ deactivatedAt: null }).where(seat);
    }
    const again = await granted(principal, a);
    const del = await app.fastify.inject({
      method: "DELETE",
      url: `/api/v1/messages/${a.messageId}`,
      headers: signedIn(mia),
    });
    expect(del.statusCode, del.body).toBe(200);
    expect(errorOf(await call(principal, a)).code).toBe("NOT_FOUND");
    expect((await fetchWith(again.grant, a.attachmentId)).statusCode).toBe(404);
    const b = await post(mia, place);
    await app.db.update(channels).set({ hiddenAt: new Date() }).where(eq(channels.id, place.channelId));
    await same(principal, b, "NOT_FOUND");
  });

  it("첨부 id 만으로는 닿지 못한다 — 읽을 수 있는 글의 id 를 섞어도", async () => {
    const secret = await dm(kai);
    const open = await post(mia, await placeOf((await newChannel(app)).id));
    const { principal } = await openRun(app, mia.id);
    const mixed = await call(principal, { messageId: open.messageId, attachmentId: secret.attachmentId });
    expect(errorOf(mixed).code).toBe("NOT_FOUND");
    expect(await call(principal, { messageId: open.messageId, attachmentId: uuid() })).toEqual(mixed);
  });

  it("바깥 MCP 와 실행이 없는 주체에게는 모르는 도구다", async () => {
    const a = await post(mia, await placeOf((await newChannel(app)).id));
    const { runId: _, ...noRun } = (await openRun(app, mia.id)).principal;
    for (const p of [pat(mia.id), noRun])
      expect(errorOf(await call(p, a))).toMatchObject({ code: "NOT_FOUND", message: /unknown tool/ });
  });
});

describe("한 번 쓰는 허락", () => {
  const open = async () => ({
    a: await post(mia, await placeOf((await newChannel(app)).id)),
    ...(await openRun(app, mia.id)),
  });

  it("read_messages 가 준 id 로 부르고, 허락은 한 번만 통한다. 허락 없이는 못 받는다", async () => {
    const { a, principal } = await open();
    const page = expectOk(
      await app.control.call(principal, "read_messages", { conversationId: a.conversationId }),
    ) as { messages: { id: string; attachments?: unknown[] }[] };
    expect(page.messages.find((m) => m.id === a.messageId)?.attachments).toEqual([
      { id: a.attachmentId, name: "인수인계.md", kind: "file", size: 12 },
    ]);
    const got = await granted(principal, a);
    expect(got).toMatchObject({ id: a.attachmentId, name: "인수인계.md", kind: "file", size: 12, order: 1 });
    expect((await fetchWith(got.grant, a.attachmentId)).statusCode).toBe(200);
    expect((await fetchWith(got.grant, a.attachmentId)).statusCode).toBe(404);
    const plain = await app.fastify.inject({
      method: "GET",
      url: `/bridge/attachments/${a.attachmentId}`,
      headers: { authorization: `Bearer ${tokens.office}` },
    });
    expect(plain.statusCode).toBe(404);
  });

  it("다른 연결, 다른 첨부, 60초 뒤, 끝난 실행에서는 통하지 않는다", async () => {
    const { a, principal, run } = await open();
    const b = await post(mia, a);
    const fresh = async () => (await granted(principal, a)).grant;
    expect((await fetchWith(await fresh(), a.attachmentId, tokens.home)).statusCode).toBe(404);
    expect((await fetchWith(await fresh(), b.attachmentId)).statusCode).toBe(404);
    const late = await fresh();
    clock += GRANT_TTL_MS;
    expect((await fetchWith(late, a.attachmentId)).statusCode).toBe(404);
    const stopped = await fresh();
    // 끝났다는 신호 없이 행만 닫혀도 통하지 않는다
    await app.db.update(runs).set({ status: "aborted" }).where(eq(runs.id, run.id));
    expect((await fetchWith(stopped, a.attachmentId)).statusCode).toBe(404);
  });

  it("중지하면 허락이 사라진다", async () => {
    const { a, principal, run } = await open();
    const { grant } = await granted(principal, a);
    await app.orchestrator.signal(run.id, { kind: "gateway_aborted" });
    expect((await fetchWith(grant, a.attachmentId)).statusCode).toBe(404);
  });

  it("한 실행에서 받을 수 있는 개수를 넘으면 까닭을 말한다. 다른 실행은 따로 센다", async () => {
    const { a, principal } = await open();
    for (let i = 0; i < READ_ATTACHMENT_LIMITS.perRun; i++) await granted(principal, a);
    expect(errorOf(await call(principal, a))).toMatchObject({ code: "RATE_LIMITED", message: /20개까지/ });
    await granted((await openRun(app, mia.id)).principal, a);
  });

  it("합계 크기", () => {
    const grants = createAttachmentGrants(() => 0);
    const one = { runId: "r", connectionId: "c", messageId: "m", attachmentId: "a" };
    grants.issue(one, READ_ATTACHMENT_LIMITS.bytesPerRun - 1);
    expect(() => grants.issue(one, 2)).toThrow(/100 MB까지/);
    grants.issue(one, 1);
  });
});
