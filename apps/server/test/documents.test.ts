import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCUMENT_LIMITS, type DocumentDetail, type DocumentList } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { documents, documentVersions } from "../src/db/schema";
import { attachmentsPrefixOf, documentsPrefixOf } from "../src/org-files";
import { type BlobStore, createLocalBlobStore } from "../src/modules/attachments/blob-store";
import { createS3BlobStore } from "../src/modules/attachments/s3-store";
import { markBound, sweepAttachments, uploadAttachment } from "../src/modules/attachments/service";
import { createBlobLocks } from "../src/modules/attachments/store";
import { createChannel } from "../src/modules/channels/service";
import { cleanDocument } from "../src/modules/documents/clean";
import { createDocumentFiles, DOCUMENT_ORPHAN_MIN_AGE_MS } from "../src/modules/documents/files";
import { DOCUMENT_CSP } from "../src/modules/documents/page";
import { type DocumentDeps, publishDocument, type PublishInput } from "../src/modules/documents/service";
import { createUserMessage } from "../src/modules/messages/service";
import { issuePersonalToken } from "../src/modules/tokens/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { MEMORY_S3_CONFIG, type MemoryS3, memoryS3 } from "./helpers/memory-s3";
import { channelConversation, createDirectChannelForTest } from "./helpers/seed";

const OLD = new Date(Date.now() - DOCUMENT_ORPHAN_MIN_AGE_MS - 3600_000);

async function names(store: BlobStore): Promise<string[]> {
  const out: string[] = [];
  for await (const e of store.list()) out.push(e.sha);
  return out.toSorted();
}

describe.each(["local", "s3"] as const)("문서 — %s", (backend) => {
  let app: App;
  let dir: string;
  let s3: MemoryS3 | undefined;
  let docs: BlobStore;
  let owner: { authorization: string };
  let mia: { id: string; headers: { authorization: string } };
  let jun: { id: string; headers: { authorization: string } };
  let channelId: string;
  let conversationId: string;
  let deps: DocumentDeps;
  let seq = 0;

  const root = "/api/v1/orgs/default/documents";
  const get = (url: string, headers: Record<string, string> = owner) =>
    app.fastify.inject({ method: "GET", url: root + url, headers });
  const everyone = async () => {};
  const publish = (over: Partial<PublishInput> = {}, authorize = everyone) =>
    publishDocument(
      deps,
      {
        title: "판매 현황",
        format: "html",
        source: `<h1>판매 ${++seq}</h1>`,
        author: { type: "user", id: mia.id },
        requestedBy: mia.id,
        target: { channelId, conversationId },
        ...over,
      },
      authorize,
    );
  /** 모든 파일을 오래된 것으로 만든다 */
  const age = () => {
    if (s3) for (const o of s3.objects.values()) o.lastModified = OLD;
    else {
      const base = join(dir, "orgs", DEFAULT_ORG_ID);
      for (const f of readdirSync(base, { recursive: true, withFileTypes: true }))
        if (f.isFile()) utimesSync(join(f.parentPath, f.name), OLD, OLD);
    }
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "dodok-documents-"));
    s3 = backend === "s3" ? memoryS3() : undefined;
    const at = (prefix: string) => createS3BlobStore({ ...MEMORY_S3_CONFIG, prefix }, s3!.client);
    app = await bootTestApp(
      { DODOK_ATTACHMENTS_DIR: dir },
      s3
        ? {
            blobStore: at(attachmentsPrefixOf("", DEFAULT_ORG_ID)),
            documentStore: at(documentsPrefixOf("", DEFAULT_ORG_ID)),
          }
        : {},
    );
    docs = s3
      ? at(documentsPrefixOf("", DEFAULT_ORG_ID))
      : createLocalBlobStore(join(dir, "orgs", DEFAULT_ORG_ID, "documents"));
    owner = (await login(app)).headers;
    const person = async (handle: string) => {
      const u = await userWithRole(app, handle, "member");
      return { id: u.id, headers: { authorization: `Bearer ${u.token}` } };
    };
    mia = await person("mia");
    jun = await person("jun");
    channelId = (
      await createChannel(app.db, { workspaceId: app.workspaceId, name: "문서", createdBy: mia.id })
    ).id;
    conversationId = await channelConversation(app.db, channelId);
    deps = {
      db: app.db,
      files: createDocumentFiles({ db: app.db, store: docs, locks: createBlobLocks() }),
      clean: async (source, format) => cleanDocument(source, format),
    };
  });
  afterAll(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("같은 주소에 버전을 쌓고, 먼저 읽은 버전이 아니면 덮지 않는다", async () => {
    const { documentId } = await publish();
    const revise = (baseVersion?: number) =>
      publish({
        target: { documentId, ...(baseVersion === undefined ? {} : { baseVersion }) },
        title: "고친 것",
        note: "표를 더함",
      });
    expect(await revise(1)).toEqual({ documentId, version: 2 });
    await expect(revise(1)).rejects.toMatchObject({ body: { code: "CONFLICT", details: { version: 2 } } });
    await expect(revise()).rejects.toMatchObject({ body: { code: "CONFLICT" } });
    const both = await Promise.allSettled([revise(2), revise(2)]);
    expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const detail = (await get(`/${documentId}`, jun.headers)).json() as DocumentDetail;
    expect(detail).toMatchObject({ title: "고친 것", version: 3, canDelete: false });
    expect(detail.versions.map((v) => [v.version, v.title, v.note])).toEqual([
      [3, "고친 것", "표를 더함"],
      [2, "고친 것", "표를 더함"],
      [1, "판매 현황", undefined],
    ]);
  });

  it("내용은 갇힌 채로 나가고, 바뀌지 않았으면 304 다", async () => {
    const { documentId } = await publish({
      source: "<title>x</title><script>a()</script><h1>본문</h1><style>h1{color:red}</style>",
      title: "</title><script>",
    });
    const url = `/${documentId}/versions/1/content`;
    const res = await get(url);
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": DOCUMENT_CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-dns-prefetch-control": "off",
      "cache-control": "private, no-cache",
    });
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.body).toContain("<h1>본문</h1>");
    expect(res.body).toContain("<style>h1{color:red}</style>");
    expect(res.body).not.toMatch(/<script/i);
    const again = await get(url, { ...owner, "if-none-match": res.headers.etag as string });
    expect([again.statusCode, again.body]).toEqual([304, ""]);
    expect((await get(`/${documentId}/versions/2/content`)).statusCode).toBe(404);
    expect(DOCUMENT_CSP).not.toMatch(/allow-(?:scripts|same-origin|forms|top-navigation|modals)/);
  });

  it("로그인하지 않으면 아무것도 보지 못한다", async () => {
    const { documentId } = await publish();
    for (const url of ["", `/${documentId}`, `/${documentId}/versions/1/content`])
      expect((await get(url, {})).statusCode, url).toBe(401);
    // 새 주소에만 연다
    expect(
      (await app.fastify.inject({ url: `/api/v1/documents/${documentId}`, headers: owner })).statusCode,
    ).toBe(404);
  });

  it("남의 대화의 문서는 어디에서나 없는 문서와 똑같다 — 관리자에게도", async () => {
    const direct = await createDirectChannelForTest(app.db, {
      workspaceId: app.workspaceId,
      createdBy: mia.id,
      userIds: [jun.id],
    });
    const target = { channelId: direct.id, conversationId: await channelConversation(app.db, direct.id) };
    const { documentId } = await publish({ target, title: "둘만의 비밀" });
    const none = uuid();
    const token = (await issuePersonalToken(app.db, app.ownerUserId, `t${backend}`)).raw;
    const tool = async (args: object) =>
      (
        await app.fastify.inject({
          method: "POST",
          url: "/mcp",
          headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
          payload: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "publish_document", arguments: { title: "a", content: "a", ...args } },
          },
        })
      ).body;
    for (const [real, fake] of [
      [`/${documentId}`, `/${none}`],
      [`/${documentId}/versions/1/content`, `/${none}/versions/1/content`],
      [`/${documentId}/versions/9/content`, `/${none}/versions/9/content`],
      [`?channelId=${direct.id}`, `?channelId=${none}`],
    ] as const) {
      const a = await get(real);
      const b = await get(fake);
      expect(a.statusCode, real).toBe(404);
      const same = (body: string) => body.replace(/"(?:requestId|instance)":"[^"]*"/g, "");
      expect(same(a.body)).toBe(same(b.body));
      expect(Object.keys(a.headers).toSorted()).toEqual(Object.keys(b.headers).toSorted());
    }
    const del = (id: string) =>
      app.fastify.inject({ method: "DELETE", url: `${root}/${id}`, headers: owner });
    expect([(await del(documentId)).statusCode, (await del(none)).statusCode]).toEqual([404, 404]);
    // 버전이 맞든 틀리든 같은 답이다 — 충돌로 있다는 것을 알리지 않는다
    const missing = await tool({ documentId: none, baseVersion: 1 });
    expect(missing).toContain("NOT_FOUND");
    expect(await tool({ documentId, baseVersion: 1 })).toBe(missing);
    expect(await tool({ documentId, baseVersion: 7 })).toBe(missing);
    expect(await tool({ documentId })).toBe(missing);
    expect(await tool({ conversationId: target.conversationId })).toBe(await tool({ conversationId: none }));

    const list = async (headers: Record<string, string>, q = "") =>
      ((await get(q, headers)).json() as DocumentList).data.map((d) => d.title);
    expect(await list(owner, "?limit=100")).not.toContain("둘만의 비밀");
    expect(await list(owner, `?q=${encodeURIComponent("비밀")}`)).toEqual([]);
    expect(await list(jun.headers, `?q=${encodeURIComponent("비밀")}`)).toEqual(["둘만의 비밀"]);
    expect((await get(`/${documentId}/versions/1/content`, jun.headers)).statusCode).toBe(200);
  });

  it("목록은 최근에 고친 순이고 쪽을 이어 받는다", async () => {
    const own = (
      await createChannel(app.db, { workspaceId: app.workspaceId, name: `목록${backend}`, createdBy: mia.id })
    ).id;
    const target = { channelId: own, conversationId: await channelConversation(app.db, own) };
    const made: string[] = [];
    // 같은 시각에 만든 것도 빠지거나 겹치지 않게
    const now = new Date();
    for (let i = 0; i < 5; i++)
      made.push(
        (
          await publishDocument(
            { ...deps, now: () => now },
            {
              title: `100%_${i}`,
              format: "markdown",
              source: "a",
              author: { type: "user", id: mia.id },
              requestedBy: null,
              target,
            },
            everyone,
          )
        ).documentId,
      );
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (
        await get(`?channelId=${own}&limit=2${cursor ? `&cursor=${cursor}` : ""}`)
      ).json() as DocumentList;
      seen.push(...page.data.map((d) => d.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(made.toReversed());
    const q = async (text: string) =>
      ((await get(`?channelId=${own}&q=${encodeURIComponent(text)}`)).json() as DocumentList).data.length;
    expect([await q("100%_3"), await q("%"), await q("0__")]).toEqual([1, 5, 0]);
    expect((await get("?cursor=x")).statusCode).toBe(400);
  });

  it("삭제는 요청한 사람과 관리자만 — 파일까지 지우고, 함께 쓰는 파일은 남긴다", async () => {
    const source = `<p>같은 내용 ${backend}</p>`;
    const a = await publish({ source });
    const b = await publish({ source });
    const before = await names(docs);
    const del = (id: string, headers: Record<string, string>) =>
      app.fastify.inject({ method: "DELETE", url: `${root}/${id}`, headers });
    expect((await del(a.documentId, jun.headers)).statusCode).toBe(403);
    expect((await del(a.documentId, mia.headers)).statusCode).toBe(204);
    expect(await names(docs)).toEqual(before);
    expect((await get(`/${b.documentId}/versions/1/content`)).body).toContain("같은 내용");
    expect((await del(b.documentId, owner)).statusCode).toBe(204);
    expect(await names(docs)).toHaveLength(before.length - 2);
    expect((await get(`/${b.documentId}`)).statusCode).toBe(404);
  });

  it("버전은 50개까지 — 넘으면 가장 오래된 것부터 파일과 함께 지운다", async () => {
    const { documentId } = await publish();
    const files = (await names(docs)).length;
    for (let v = 1; v <= DOCUMENT_LIMITS.versionsMax; v++)
      await publish({ target: { documentId, baseVersion: v } });
    const rows = await app.db
      .select()
      .from(documentVersions)
      .where(eq(documentVersions.documentId, documentId));
    expect(rows.map((r) => r.version).toSorted((x, y) => x - y)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 2),
    );
    expect(await names(docs)).toHaveLength(files + 2 * (DOCUMENT_LIMITS.versionsMax - 1));
  }, 60_000);

  describe("파일 정리", () => {
    it("첨부의 정리는 문서의 파일을, 문서의 정리는 첨부의 파일을 건드리지 않는다", async () => {
      const { documentId } = await publish();
      const attachments = { db: app.db, store: app.blobStore, locks: app.blobLocks };
      const orphan = await uploadAttachment(attachments, {
        channelId,
        uploader: { type: "user", userId: mia.id },
        bytes: Buffer.from(`첨부 ${backend}`),
        nameHint: "a.txt",
      });
      age();
      const before = await names(docs);
      expect(before.length).toBeGreaterThan(0);
      // 0.3.0 과 같은 정리다 — 되돌린 서버가 돌려도 문서는 남는다
      await sweepAttachments(attachments, { unboundTtlMs: 365 * 24 * 3600_000, fullScan: true });
      expect(await names(docs)).toEqual(before);
      const kept = await names(app.blobStore);
      expect(kept).toHaveLength(1);
      await deps.files.sweep();
      expect(await names(app.blobStore)).toEqual(kept);
      expect(await names(docs)).toEqual(before);
      expect((await get(`/${documentId}/versions/1/content`)).statusCode).toBe(200);
      expect(orphan.id).toBeTruthy();
    });
    // 0.3.0 앞의 S3 첨부는 버킷의 맨 앞자리에 있고, 서버가 뜬 뒤 새 자리로 복사된다(sqlite-import/adopt-blobs.ts)
    it.runIf(backend === "s3")("옛 첨부를 복사해도 문서와 섞이지 않는다", async () => {
      const { documentId } = await publish();
      const before = await names(docs);
      const [doc] = before;
      const old = "b".repeat(64);
      const legacy = createS3BlobStore({ ...MEMORY_S3_CONFIG, prefix: "" }, s3!.client);
      const adopting = createS3BlobStore(
        { ...MEMORY_S3_CONFIG, prefix: attachmentsPrefixOf("", DEFAULT_ORG_ID), oldPrefix: "" },
        s3!.client,
      );
      await legacy.put(old, Buffer.from("옛 첨부"));
      const result = await adopting.adopt!([old, doc!], new AbortController().signal);
      expect(result).toEqual({ copied: 1, missing: [doc] });
      expect(await adopting.open(doc!)).toBeUndefined();
      expect(await docs.open(old)).toBeUndefined();
      expect(await names(docs)).toEqual(before);
      age();
      await sweepAttachments(
        { db: app.db, store: adopting, locks: app.blobLocks },
        { unboundTtlMs: 365 * 24 * 3600_000, fullScan: true },
      );
      await deps.files.sweep();
      expect(await names(docs)).toEqual(before);
      expect((await get(`/${documentId}/versions/1/content`)).statusCode).toBe(200);
    });
    it("행이 없는 오래된 파일만 지운다", async () => {
      const before = await names(docs);
      await docs.put("a".repeat(64), Buffer.from("남은 것"));
      expect(await deps.files.sweep()).toBe(0); // 방금 쓴 것
      age();
      expect(await deps.files.sweep()).toBe(1);
      expect(await names(docs)).toEqual(before);
    });
    it("DB 를 읽지 못하면 아무것도 지우지 않는다", async () => {
      age();
      const before = await names(docs);
      const broken = {
        ...app.db,
        section: async () => Promise.reject(new Error("끊김")),
      } as unknown as typeof app.db;
      const files = createDocumentFiles({ db: broken, store: docs, locks: createBlobLocks() });
      await expect(files.sweep()).rejects.toThrow("끊김");
      expect(await names(docs)).toEqual(before);
    });
    it("저장하지 못하면 쓴 파일을 치운다", async () => {
      const before = await names(docs);
      let calls = 0;
      const closing = async () => {
        if (++calls > 1) throw new Error("그사이 보관됨");
      };
      await expect(publish({}, closing)).rejects.toThrow("그사이 보관됨");
      expect(await names(docs)).toEqual(before);
    });
  });

  it("정리 규칙이 바뀌었으면 열 때 원문에서 다시 만든다", async () => {
    const { documentId } = await publish({ source: "<p>원문</p>" });
    const where = and(eq(documentVersions.documentId, documentId), eq(documentVersions.version, 1));
    await app.db.update(documentVersions).set({ cleanVersion: 0 }).where(where);
    expect((await get(`/${documentId}/versions/1/content`)).body).toContain("<p>원문</p>");
    const [row] = await app.db.select().from(documentVersions).where(where);
    expect(row?.cleanVersion).toBeGreaterThan(0);
  });

  it("파일이 없으면 500 이고 문서의 머리가 붙지 않는다", async () => {
    const { documentId } = await publish();
    const [row] = await app.db
      .select()
      .from(documentVersions)
      .where(eq(documentVersions.documentId, documentId));
    await docs.remove(row!.cleanSha256);
    const res = await get(`/${documentId}/versions/1/content`);
    expect(res.statusCode).toBe(500);
    expect(res.headers["content-type"]).toContain("json");
  });

  describe("첨부로 만들기", () => {
    const make = (attachmentId: string, headers: Record<string, string> = mia.headers) =>
      app.fastify.inject({
        method: "POST",
        url: `${root}/from-attachment`,
        headers,
        payload: { attachmentId },
      });
    const attach = async (name: string, bytes: Buffer, at = channelId, bound = true) => {
      const file = await uploadAttachment(
        { db: app.db, store: app.blobStore, locks: app.blobLocks },
        { channelId: at, uploader: { type: "user", userId: mia.id }, bytes, nameHint: name },
      );
      if (bound) {
        const m = await createUserMessage(app.db, app.bus, {
          conversationId: await channelConversation(app.db, at),
          authorId: mia.id,
          bodyMd: "첨부",
          clientMsgId: `d-${++seq}`,
        });
        await markBound(app.db, [file.id], m.id);
      }
      return file.id;
    };
    const titleOf = async (res: { json(): unknown }) =>
      ((await get(`/${(res.json() as { documentId: string }).documentId}`)).json() as DocumentDetail).title;

    it("HTML 과 마크다운을 베낀다. 첨부는 여전히 코드로만 나간다", async () => {
      const id = await attach(
        "입고.html",
        Buffer.from("<title>1월  입고\n일정</title><script>a()</script><p>첫 주</p>"),
      );
      const res = await make(id);
      expect(res.statusCode).toBe(200);
      expect(await titleOf(res)).toBe("1월 입고 일정");
      const file = await app.fastify.inject({ url: `/api/v1/attachments/${id}`, headers: mia.headers });
      expect(file.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
      expect(file.headers["content-disposition"]).toMatch(/^attachment/);
      expect(file.body).toContain("<script>");
      expect(await titleOf(await make(await attach("a.md", Buffer.from("# 제목\n\n글"))))).toBe("제목");
      expect(await titleOf(await make(await attach("메모.md", Buffer.from("글"))))).toBe("메모");
      // EUC-KR 의 「가」
      expect(
        await titleOf(await make(await attach("b.html", Buffer.from([0x3c, 0x68, 0x31, 0x3e, 0xb0, 0xa1])))),
      ).toBe("가");
    });
    it("거절한다 — 다른 형식, 못 읽는 것, 아직 보내지 않은 것, 큰 것", async () => {
      expect((await make(await attach("a.txt", Buffer.from("a")))).statusCode).toBe(400);
      expect((await make(uuid())).statusCode).toBe(404);
      expect((await make(await attach("a.md", Buffer.from("a"), channelId, false))).statusCode).toBe(404);
      const big = await make(await attach("a.md", Buffer.alloc(DOCUMENT_LIMITS.sourceMaxBytes + 1, "a")));
      expect([big.statusCode, big.json().userMessage]).toEqual([400, expect.stringContaining("5MB")]);
      const direct = await createDirectChannelForTest(app.db, {
        workspaceId: app.workspaceId,
        createdBy: mia.id,
        userIds: [jun.id],
      });
      expect((await make(await attach("a.md", Buffer.from("a"), direct.id), owner)).statusCode).toBe(404);
    });
  });

  it("바깥 MCP 로 올리고 고친다. 채널 안 에이전트에게는 없는 도구다", async () => {
    const token = (await issuePersonalToken(app.db, mia.id, "mcp")).raw;
    const rpc = async (method: string, params: object) =>
      (
        await app.fastify.inject({
          method: "POST",
          url: "/mcp",
          headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
          payload: { jsonrpc: "2.0", id: 1, method, params },
        })
      ).json() as { result: { isError?: boolean; content: { text: string }[]; tools?: { name: string }[] } };
    const call = async (args: object) => {
      const { result } = await rpc("tools/call", { name: "publish_document", arguments: args });
      return { error: result.isError === true, text: result.content[0]!.text };
    };
    expect((await rpc("tools/list", {})).result.tools?.map((t) => t.name)).toContain("publish_document");
    const big = `<h1>가</h1><img alt="a" src="data:image/png;base64,${"A".repeat(3_000_000)}">`;
    const made = await call({ conversationId, title: "MCP", content: big });
    expect(made.error, made.text.slice(0, 200)).toBe(false);
    const { documentId, url } = JSON.parse(made.text) as { documentId: string; url: string };
    expect(url).toMatch(new RegExp(`/d/${documentId}$`));
    expect(
      JSON.parse(
        (await call({ documentId, baseVersion: 1, title: "MCP 2", content: "a", format: "markdown" })).text,
      ),
    ).toMatchObject({ version: 2 });
    expect((await call({ documentId, baseVersion: 1, title: "a", content: "a" })).text).toContain("CONFLICT");
    expect((await call({ title: "a", content: "a" })).text).toContain("VALIDATION");
    expect((await call({ conversationId, title: "a", content: "<div>".repeat(5_000) })).text).toContain(
      "깊게",
    );
    await app.db.update(documents).set({ requestedBy: null }).where(eq(documents.id, documentId));
    expect(((await get(`/${documentId}`, mia.headers)).json() as DocumentDetail).canDelete).toBe(false);
  });

  it("보관한 채널의 문서는 읽을 수만 있다", async () => {
    const own = (
      await createChannel(app.db, { workspaceId: app.workspaceId, name: `보관${backend}`, createdBy: mia.id })
    ).id;
    const target = { channelId: own, conversationId: await channelConversation(app.db, own) };
    const { documentId } = await publish({ target });
    expect(
      (await app.fastify.inject({ method: "POST", url: `/api/v1/channels/${own}/archive`, headers: owner }))
        .statusCode,
    ).toBeLessThan(300);
    expect((await get(`/${documentId}`, jun.headers)).json()).toMatchObject({ channelArchived: true });
    const token = (await issuePersonalToken(app.db, mia.id, "arch")).raw;
    const res = await app.fastify.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "publish_document",
          arguments: { documentId, baseVersion: 1, title: "a", content: "a" },
        },
      },
    });
    expect(res.body).toContain("CHANNEL_ARCHIVED");
  });
});
