/** 채널 안 에이전트의 문서 도구 — 자기 채널에만 쓰고, 같은 호출은 한 번만 저장하고, 공개로는 닿지 못한다 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { DOCUMENT_LIMITS, DOCUMENT_READ_CHARS, type DocumentDetail, type DocumentList } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { agents, documents, documentVersions, opsEvents } from "../src/db/schema";
import { uploadAttachment, type Uploader } from "../src/modules/attachments/service";
import type { Principal } from "../src/modules/control/principal";
import { createUserMessage } from "../src/modules/messages/service";
import { updateRun } from "../src/modules/runs/store";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { errorOf, expectOk, openRun, pat } from "./helpers/control";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { channelConversation, createDirectChannelForTest } from "./helpers/seed";

type Made = { documentId: string; version: number; url: string };
type Read = { title: string; version: number; latestVersion: number; content: string; nextOffset?: number };
const PNG = `data:image/png;base64,${"iVBORw0KGgo".repeat(40)}`;

describe("에이전트의 문서 도구", () => {
  const adapter = new FakeAdapter();
  let app: App;
  let mia: { id: string; token: string };
  let owner: { authorization: string };
  let clock = 0;
  let calls = 0;
  const root = "/api/v1/orgs/default/documents";

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [adapter], limitClock: () => clock });
    mia = await userWithRole(app, "mia", "member");
    owner = (await login(app)).headers;
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    clock += 60_000;
  });

  const publish = (p: Principal, args: object = {}, callId = `call-${++calls}`) =>
    app.control.call(
      p,
      "publish_document",
      { title: "보고서", format: "html", content: "<h1>결론</h1>", ...args },
      callId,
    );
  const made = async (p: Principal, args: object = {}, callId?: string) =>
    expectOk(await publish(p, args, callId)) as Made;
  const read = (p: Principal, args: object) => app.control.call(p, "read_document", args);
  const versions = async (documentId: string) =>
    app.db.select().from(documentVersions).where(eq(documentVersions.documentId, documentId));

  it("실행의 대화에 만들고, 카드 없이 주소를 돌려준다", async () => {
    const { principal, channel, run, agent } = await openRun(app, mia.id);
    const doc = await made(principal, { note: "처음" });
    expect(doc).toMatchObject({ version: 1 });
    expect(doc.url).toMatch(new RegExp(`/d/${doc.documentId}$`));
    const detail = (
      await app.fastify.inject({ url: `${root}/${doc.documentId}`, headers: owner })
    ).json() as DocumentDetail;
    expect(detail).toMatchObject({
      channelId: channel.id,
      conversationId: run.conversationId,
      author: { type: "agent", id: agent.id },
      shared: false,
    });
    expect(
      (await app.db.select().from(documents).where(eq(documents.id, doc.documentId)))[0]?.requestedBy,
    ).toBe(mia.id);
    const events = await app.db.select().from(opsEvents).where(eq(opsEvents.kind, "control_change"));
    expect(JSON.stringify(events)).not.toContain("publish_document");
  });

  it("사람이 시키지 않은 실행도 만들고 읽는다", async () => {
    const { principal } = await openRun(app, null);
    const doc = await made(principal);
    expectOk(await read(principal, { documentId: doc.documentId }));
  });

  it("고칠 때 읽은 버전이 다르면 CONFLICT, 맞으면 같은 주소에 새 버전", async () => {
    const { principal } = await openRun(app, mia.id);
    const { documentId } = await made(principal);
    expect(errorOf(await publish(principal, { documentId })).code).toBe("CONFLICT");
    expect(await made(principal, { documentId, baseVersion: 1 })).toMatchObject({ documentId, version: 2 });
    const stale = errorOf(await publish(principal, { documentId, baseVersion: 1 }));
    expect(stale).toMatchObject({ code: "CONFLICT" });
    expect(stale.message).toContain("2");
  });

  it("같은 호출이 다시 오면 한 번만 저장한다 — 차례로든 동시에든, 고치는 것이든", async () => {
    const { principal } = await openRun(app, mia.id);
    const a = await made(principal, {}, "same");
    expect(await made(principal, {}, "same")).toEqual(a);
    const both = await Promise.all([made(principal, {}, "race"), made(principal, {}, "race")]);
    expect(both[0]).toEqual(both[1]);
    expect(both[0]!.documentId).not.toBe(a.documentId);
    const edit = { documentId: a.documentId, baseVersion: 1 };
    expect(await made(principal, edit, "edit")).toMatchObject({ version: 2 });
    expect(await made(principal, edit, "edit")).toMatchObject({ version: 2 });
    expect(await versions(a.documentId)).toHaveLength(2);
    // 다른 실행의 같은 이름은 다른 호출이다
    const other = await openRun(app, mia.id);
    expect((await made(other.principal, {}, "same")).documentId).not.toBe(a.documentId);
  });

  it("다른 채널의 문서는 없는 문서와 똑같다 — 요청한 사람이 읽을 수 있어도", async () => {
    const here = await openRun(app, mia.id);
    const there = await openRun(app, mia.id);
    const { documentId } = await made(there.principal, { title: "다른 채널" });
    const none = uuid();
    for (const args of [{}, { version: 1 }, { version: 9 }])
      expect(await read(here.principal, { documentId, ...args })).toEqual(
        await read(here.principal, { documentId: none, ...args }),
      );
    clock += 60_000;
    for (const args of [{}, { baseVersion: 1 }, { baseVersion: 7 }])
      expect(await publish(here.principal, { documentId, ...args })).toEqual(
        await publish(here.principal, { documentId: none, ...args }),
      );
    expect(await versions(documentId)).toHaveLength(1);
    clock += 60_000;
    // 놓을 대화를 고를 수 없다 — 모르는 칸은 버린다
    const doc = await made(here.principal, { conversationId: there.run.conversationId });
    expect(
      (await app.db.select().from(documents).where(eq(documents.id, doc.documentId)))[0]?.channelId,
    ).toBe(here.channel.id);
  });

  it("남의 DM 의 문서도 없는 문서다", async () => {
    const direct = await createDirectChannelForTest(app.db, {
      workspaceId: app.workspaceId,
      createdBy: mia.id,
      userIds: [app.ownerUserId],
    });
    const dm = await openRun(app, mia.id, {
      channel: direct as never,
      conversationId: await channelConversation(app.db, direct.id),
    });
    const { documentId } = await made(dm.principal);
    const { principal } = await openRun(app, mia.id);
    expect(errorOf(await read(principal, { documentId })).code).toBe("NOT_FOUND");
  });

  it("끝난 실행과 보관한 채널에는 쓰지 못한다", async () => {
    const { principal, run, channel } = await openRun(app, mia.id);
    const { documentId } = await made(principal);
    await app.fastify.inject({
      method: "POST",
      url: `/api/v1/channels/${channel.id}/archive`,
      headers: owner,
    });
    const archived = await publish(principal);
    expect(archived.ok).toBe(false);
    const open = await openRun(app, mia.id);
    await updateRun(app.db, open.run.id, { status: "done", endedAt: new Date() });
    expect(errorOf(await publish(open.principal)).code).toBe("EXPIRED");
    expect(await versions(documentId)).toHaveLength(1);
    expect(run.id).toBeTruthy();
  });

  describe("올린 파일로", () => {
    const upload = async (channelId: string, uploader: Uploader, bytes: Buffer | string) =>
      (
        await uploadAttachment(
          { db: app.db, store: app.blobStore, locks: app.blobLocks },
          { channelId, uploader, bytes: Buffer.from(bytes), nameHint: "a.html", mimeHint: "text/plain" },
        )
      ).id;
    const file = (p: Principal, attachmentId: string) => publish(p, { content: undefined, attachmentId });

    it("그 연결이 이 채널에 올린 것만 — 남의 파일, 다른 채널의 파일은 없는 파일이다", async () => {
      const { principal, channel } = await openRun(app, mia.id);
      const other = await openRun(app, mia.id);
      const bridge = { type: "bridge", gatewayId: FAKE_GATEWAY_ID } as Uploader;
      const big = `<h1>큰 글</h1><p>${"가".repeat(400_000)}</p>`;
      const doc = expectOk(await file(principal, await upload(channel.id, bridge, big))) as Made;
      expect((await versions(doc.documentId))[0]?.sourceSize).toBe(Buffer.byteLength(big));
      for (const id of [
        await upload(other.channel.id, bridge, "<p>다른 채널</p>"),
        await upload(channel.id, { type: "user", userId: mia.id }, "<p>사람의 것</p>"),
        uuid(),
      ])
        expect(errorOf(await file(principal, id)).code).toBe("NOT_FOUND");
      const huge = await upload(channel.id, bridge, Buffer.alloc(DOCUMENT_LIMITS.sourceMaxBytes + 1, "a"));
      expect(errorOf(await file(principal, huge)).message).toContain("5MB");
      expect(errorOf(await publish(principal, { content: undefined })).code).toBe("VALIDATION");
    });
  });

  it("긴 글은 나눠 읽고, 그림은 열쇠로 보이고, 고쳐 올리면 그림이 돌아온다", async () => {
    const { principal } = await openRun(app, mia.id);
    const text = `<h1>그림</h1><img src="${PNG}" alt="표"><p>${"가나다😀".repeat(12_000)}</p>`;
    const { documentId } = await made(principal, { content: text });
    let content = "";
    let offset: number | undefined;
    do {
      const part = expectOk(await read(principal, { documentId, ...(offset ? { offset } : {}) })) as Read;
      expect(part.content.length).toBeLessThanOrEqual(DOCUMENT_READ_CHARS);
      expect(part.content.isWellFormed()).toBe(true);
      content += part.content;
      offset = part.nextOffset;
    } while (offset !== undefined);
    expect(content).not.toContain("base64");
    expect(content).toMatch(/src="kept-image:[0-9a-f]{16}"/);
    await made(principal, { documentId, baseVersion: 1, content: `${content}<p>덧붙임</p>` });
    const page = await app.fastify.inject({
      url: `${root}/${documentId}/versions/2/content`,
      headers: owner,
    });
    expect(page.body).toContain(PNG);
    expect(page.body).toContain("덧붙임");
    expect(expectOk(await read(principal, { documentId, version: 1 }))).toMatchObject({
      version: 1,
      latestVersion: 2,
    });
  });

  it("공개로 가는 도구는 없고, 바깥 `/mcp` 는 사람의 권한으로 읽는다", async () => {
    const { principal } = await openRun(app, app.ownerUserId);
    const { documentId } = await made(principal);
    for (const name of ["share_document", "publish_link", "delete_document"])
      expect(errorOf(await app.control.call(principal, name, { documentId })).code).toBe("NOT_FOUND");
    expect(await made(principal, { days: 30, link: true, shared: true })).toMatchObject({ version: 1 });
    expect(expectOk(await read(pat(app.ownerUserId), { documentId }))).toMatchObject({
      content: "<h1>결론</h1>",
    });
    // 채널 안 에이전트의 모양은 바깥에서 통하지 않는다 — 놓을 대화가 있어야 한다
    expect(errorOf(await publish(pat(app.ownerUserId))).code).toBe("VALIDATION");
  });

  describe("메시지로 만들기", () => {
    const post = (messageId: string, headers: Record<string, string> = owner) =>
      app.fastify.inject({ method: "POST", url: `${root}/from-message`, headers, payload: { messageId } });
    let n = 0;
    const write = (conversationId: string, bodyMd: string) =>
      createUserMessage(app.db, app.bus, {
        conversationId,
        authorId: mia.id,
        bodyMd,
        clientMsgId: `m-${++n}`,
      });
    const bodyOf = async (res: { json(): unknown }) => {
      const { documentId } = res.json() as { documentId: string };
      const at = `${root}/${documentId}`;
      return {
        title: ((await app.fastify.inject({ url: at, headers: owner })).json() as DocumentDetail).title,
        body: (await app.fastify.inject({ url: `${at}/versions/1/content`, headers: owner })).body,
      };
    };

    it("보이던 모양 그대로 — 줄바꿈, 글자로 보이던 태그, 멘션, 코드", async () => {
      const { channel, agent } = await openRun(app, mia.id);
      const m = await write(
        await channelConversation(app.db, channel.id),
        `@${agent.handle} 정리\n둘째 줄 <b>굵게</b> \`<i>\`\n\n\`\`\`\na\nb\n\`\`\``,
      );
      const res = await post(m.id);
      expect(res.statusCode, res.body).toBe(200);
      const { title, body } = await bodyOf(res);
      expect(title).toBe(`@${agent.handle} 정리`);
      expect(body).toMatch(/정리<br>\s*둘째 줄 &lt;b&gt;굵게&lt;\/b&gt; <code>&lt;i&gt;<\/code>/);
      expect(body).toContain("a\nb\n");
      expect((await bodyOf(await post((await write(m.conversationId, "# 제목\n\n글")).id))).title).toBe(
        "제목",
      );
    });
    it("못 읽는 메시지, 없는 메시지, 지운 메시지는 같은 답이다", async () => {
      const direct = await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: mia.id,
        userIds: [(await userWithRole(app, "jun", "member")).id],
      });
      const secret = await write(await channelConversation(app.db, direct.id), "비밀");
      const { channel } = await openRun(app, mia.id);
      const gone = await write(await channelConversation(app.db, channel.id), "지움");
      await app.fastify.inject({
        method: "DELETE",
        url: `/api/v1/messages/${gone.id}`,
        headers: { authorization: `Bearer ${mia.token}` },
      });
      const same = (b: string) => b.replace(/"(?:requestId|instance)":"[^"]*"/g, "");
      const none = await post(uuid());
      expect(none.statusCode).toBe(404);
      for (const id of [secret.id, gone.id]) expect(same((await post(id)).body)).toBe(same(none.body));
    });
  });

  it("새 버전과 삭제를 그 채널에 알린다 — 저장한 뒤에, 이름 없이", async () => {
    const seen: unknown[] = [];
    app.bus.on("document.changed", (e) => void seen.push(e));
    const { principal, channel } = await openRun(app, mia.id);
    const { documentId } = await made(principal);
    await publish(principal, { documentId, baseVersion: 9 });
    await made(principal, { documentId, baseVersion: 1 });
    await app.fastify.inject({ method: "DELETE", url: `${root}/${documentId}`, headers: owner });
    expect(seen).toEqual(Array.from({ length: 3 }, () => ({ documentId, channelId: channel.id })));
  });

  it("빈 목록은 문서 도구를 가진 에이전트가 그 대화에 있는지 알린다", async () => {
    const { channel } = await openRun(app, mia.id);
    const list = async () =>
      (
        await app.fastify.inject({ url: `${root}?channelId=${channel.id}`, headers: owner })
      ).json() as DocumentList;
    expect(await list()).toEqual({ data: [], agentsPublish: false });
    adapter.setPluginCapabilities(["threads", "control", "documents"]);
    expect(await list()).toEqual({ data: [], agentsPublish: true });
    await app.db.update(agents).set({ enabled: false });
    expect(await list()).toEqual({ data: [], agentsPublish: false });
  });
});
