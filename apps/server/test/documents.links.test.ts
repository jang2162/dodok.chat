import { DOCUMENT_LIMITS, type DocumentDetail, type DocumentList } from "@dodok/shared";
import { eq, sql } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { renewSecrets } from "../src/db/renew-secrets";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { documentLinks, documents, opsEvents } from "../src/db/schema";
import { useSecretKeys } from "../src/db/secrets";
import { createChannel } from "../src/modules/channels/service";
import { cleanDocument } from "../src/modules/documents/clean";
import { createDocumentFiles } from "../src/modules/documents/files";
import { type DocumentDeps, publishDocument } from "../src/modules/documents/service";
import { createLocalBlobStore } from "../src/modules/attachments/blob-store";
import { createBlobLocks } from "../src/modules/attachments/store";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { issuePersonalToken } from "../src/modules/tokens/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { testEnv } from "./helpers/env";
import { channelConversation, createDirectChannelForTest } from "./helpers/seed";

const ROOT = "/api/v1/orgs/default/documents";
type Headers = Record<string, string>;

describe("문서를 링크로 공개", () => {
  let app: App;
  let dir: string;
  let owner: Headers;
  let mia: { id: string; headers: Headers };
  let jun: { id: string; headers: Headers };
  let channelId: string;
  let deps: DocumentDeps;
  let id: string;
  let n = 0;

  const call = (
    method: "GET" | "PUT" | "DELETE" | "PATCH" | "POST",
    url: string,
    headers: Headers = {},
    body?: object,
  ) => app.fastify.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body }) });
  const allow = async (publicDocuments: boolean) => {
    const res = await call("PATCH", "/api/v1/orgs/default/ops/settings", owner, { publicDocuments });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ publicDocuments });
  };
  const share = (headers: Headers = mia.headers, body: object = { version: 1, days: 7 }, doc = id) =>
    call("PUT", `${ROOT}/${doc}/link`, headers, body);
  const shared = async (headers?: Headers, body?: object, doc?: string) => {
    const res = await share(headers, body, doc);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as DocumentDetail).link!.path!;
  };
  const open = async (path: string) => {
    const page = await call("GET", path);
    for (const part of ["content", "print"])
      expect((await call("GET", `${path}/${part}`)).statusCode, part).toBe(page.statusCode);
    return page.statusCode;
  };
  const detail = async (headers: Headers) =>
    (await call("GET", `${ROOT}/${id}`, headers)).json() as DocumentDetail;
  const publish = async (over: { channel?: string; documentId?: string; baseVersion?: number } = {}) => {
    const channel = over.channel ?? channelId;
    const made = await publishDocument(
      deps,
      {
        title: `현황 ${++n}`,
        format: "html",
        source: `<h1>글 ${n}</h1><script>1</script>`,
        author: { type: "user", id: mia.id },
        requestedBy: mia.id,
        target: over.documentId
          ? { documentId: over.documentId, baseVersion: over.baseVersion! }
          : { channelId: channel, conversationId: await channelConversation(app.db, channel) },
      },
      async () => {},
    );
    return made.documentId;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "dodok-links-"));
    app = await bootTestApp(
      { DODOK_ATTACHMENTS_DIR: dir },
      { limits: { documentPublicPerMin: 10_000, restPerMin: 10_000 } },
    );
    owner = (await login(app)).headers;
    const person = async (handle: string) => {
      const u = await userWithRole(app, handle, "member");
      return { id: u.id, headers: { authorization: `Bearer ${u.token}` } };
    };
    [mia, jun] = [await person("mia"), await person("jun")];
    channelId = (
      await createChannel(app.db, { workspaceId: app.workspaceId, name: "문서", createdBy: mia.id })
    ).id;
    deps = {
      db: app.db,
      files: createDocumentFiles({
        db: app.db,
        store: createLocalBlobStore(join(dir, "orgs", DEFAULT_ORG_ID, "documents")),
        locks: createBlobLocks(),
      }),
      clean: async (source, format) => cleanDocument(source, format),
    };
  });
  afterAll(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    id = await publish();
  });

  it("기본은 꺼져 있다 — 관리자도 켜기 전에는 공개할 수 없고, 멤버는 허용을 바꿀 수 없다", async () => {
    expect((await share()).statusCode).toBe(403);
    expect((await share(owner)).statusCode).toBe(403);
    expect((await detail(mia.headers)).linkState).toBe("off");
    const res = await call("PATCH", "/api/v1/orgs/default/ops/settings", mia.headers, {
      publicDocuments: true,
    });
    expect(res.statusCode).toBe(403);
    await allow(true);
    expect((await detail(mia.headers)).linkState).toBe("available");
  });

  it("로그인 없이 껍데기와 갇힌 내용을 낸다. 쿠키를 주지도 보지도 않고, 검색과 캐시와 참조 주소를 막는다", async () => {
    const path = await shared();
    expect(path).toMatch(/^\/p\/[\w-]{32}$/);
    const page = await call("GET", path);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain(`현황 ${n}`);
    expect(page.body).toMatch(/월 \d+일 .*까지 공개/);
    expect(page.body).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox"');
    expect(page.body).not.toContain("<script");
    expect(page.headers["content-security-policy"]).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    const content = await call("GET", `${path}/content`);
    expect(content.body).toContain(`<h1>글 ${n}</h1>`);
    expect(content.body).not.toContain("<script");
    expect(content.headers["content-security-policy"]).toContain("sandbox allow-popups");
    expect(content.headers["content-security-policy"]).not.toContain("allow-scripts");
    expect(content.headers["content-security-policy"]).not.toContain("allow-same-origin");
    // 인쇄용 — 문서만 있는 화면이라 주소를 퍼뜨려도 안내가 함께 있어야 한다
    expect(page.body).toContain(`href="${path}/print"`);
    const print = await call("GET", `${path}/print`);
    expect(print.body).toContain(`<h1>글 ${n}</h1>`);
    expect(print.body).toMatch(/월 \d+일 .*까지 공개\. .*비밀번호나 카드 번호를 입력하지 마세요/);
    expect(print.body).not.toContain("<script");
    expect(print.headers["content-security-policy"]).toBe(
      content.headers["content-security-policy"]!.toString().replace(
        "frame-ancestors 'self'",
        "frame-ancestors 'none'",
      ),
    );
    for (const res of [
      page,
      content,
      print,
      await call("GET", "/p/none"),
      await call("GET", "/p/none/print"),
    ]) {
      expect(res.headers["x-robots-tag"]).toBe("noindex, nofollow");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("내용의 주소를 주소창에 바로 넣으면 껍데기로 보낸다", async () => {
    const path = await shared();
    const as = (dest: string | undefined, url = `${path}/content`) =>
      call("GET", url, dest === undefined ? {} : { "sec-fetch-dest": dest });
    const direct = await as("document");
    expect([direct.statusCode, direct.headers.location]).toEqual([302, path]);
    expect(direct.headers["cache-control"]).toBe("no-store");
    expect(direct.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(direct.body).not.toContain("<h1>");
    for (const dest of ["iframe", undefined]) {
      const res = await as(dest);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(`<h1>글 ${n}</h1>`);
    }
    // 틀린 주소도 똑같이 보낸다 — 여기서 있고 없음이 갈리지 않는다. 다른 사이트로는 보내지 않는다
    for (const token of ["a".repeat(32), "%2F%2Fexample.com", "%0d%0aX-A:1"]) {
      const res = await as("document", `/p/${token}/content`);
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toMatch(/^\/p\/[^/]+$/);
    }
    // 앱 안의 「인쇄용으로 열기」 는 그대로 문서만 연다
    const print = await call("GET", `${ROOT}/${id}/versions/1/content`, {
      ...mia.headers,
      "sec-fetch-dest": "document",
    });
    expect(print.statusCode).toBe(200);
  });

  it("주소는 DB 에 해시와 암호문으로만 있고, 켤 수 있는 사람에게만 보인다", async () => {
    const path = await shared();
    const token = path.slice(3);
    const { rows } = await app.db.section(() =>
      app.db.execute<{ row: string }>(sql`SELECT row_to_json(l)::text AS row FROM document_links l`),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect((await detail(mia.headers)).link?.path).toBe(path);
    expect((await detail(owner)).link?.path).toBe(path);
    const other = await detail(jun.headers);
    expect(other).toMatchObject({ shared: true, linkState: "not_allowed", link: { version: 1 } });
    expect(JSON.stringify(other)).not.toContain(token);
    expect((await call("GET", ROOT, jun.headers)).body).not.toContain(token);
  });

  it("요청한 사람과 관리자만 켜고 끈다. 개인 토큰과 로그인하지 않은 요청은 닿지 못한다", async () => {
    expect((await share(jun.headers)).statusCode).toBe(403);
    expect((await share({})).statusCode).toBe(401);
    const pat = (await issuePersonalToken(app.db, mia.id, "x")).raw;
    expect((await share({ authorization: `Bearer ${pat}` })).statusCode).toBe(401);
    const path = await shared(owner);
    expect((await call("DELETE", `${ROOT}/${id}/link`, jun.headers)).statusCode).toBe(403);
    expect(await open(path)).toBe(200);
    const off = await call("DELETE", `${ROOT}/${id}/link`, mia.headers);
    expect(off.json()).toMatchObject({ shared: false, linkState: "available" });
    expect(await open(path)).toBe(404);
  });

  it("기간은 1일, 7일, 30일뿐이고 없는 버전은 공개하지 않는다", async () => {
    for (const days of [0, 2, 365, null])
      expect((await share(mia.headers, { version: 1, days })).statusCode).toBe(400);
    expect((await share(mia.headers, { version: 9, days: 1 })).statusCode).toBe(404);
    for (const days of [1, 7, 30]) {
      await shared(mia.headers, { version: 1, days });
      const left = new Date((await detail(mia.headers)).link!.expiresAt).getTime() - Date.now();
      expect(Math.round(left / 3600_000)).toBe(days * 24);
    }
  });

  it("버전 하나에 묶인다 — 새 버전은 사람이 바꾸기 전에는 보이지 않고, 바꿔도 주소와 기간은 그대로다", async () => {
    const first = n;
    const path = await shared();
    const until = (await detail(mia.headers)).link!.expiresAt;
    await publish({ documentId: id, baseVersion: 1 });
    expect((await call("GET", path)).body).toContain(`현황 ${first}`);
    expect((await call("GET", `${path}/content`)).body).toContain(`글 ${first}<`);
    expect(await shared(mia.headers, { version: 2 })).toBe(path);
    expect((await call("GET", `${path}/content`)).body).toContain(`글 ${n}<`);
    expect((await detail(mia.headers)).link).toMatchObject({ version: 2, expiresAt: until });
    // 다시 켜면 새 주소다
    const next = await shared();
    expect(next).not.toBe(path);
    expect(await open(path)).toBe(404);
    expect(await open(next)).toBe(200);
  });

  it("공개가 끝난 문서의 버전만 바꿀 수는 없다", async () => {
    expect((await share(mia.headers, { version: 1 })).statusCode).toBe(409);
  });

  it("공개한 버전은 50개를 넘어도 지우지 않는다", async () => {
    const path = await shared();
    for (let v = 1; v <= DOCUMENT_LIMITS.versionsMax + 1; v++)
      await publish({ documentId: id, baseVersion: v });
    expect(await open(path)).toBe(200);
    const kept = (await detail(mia.headers)).versions.map((v) => v.version);
    expect(kept).toHaveLength(DOCUMENT_LIMITS.versionsMax + 1);
    expect(kept).toContain(1);
    expect(kept).not.toContain(2);
  }, 60_000);

  it("만료, 중지, 틀린 주소, 보관, 삭제가 모두 같은 404 다", async () => {
    const wrong = await call("GET", `/p/${"a".repeat(32)}`);
    const same = async (path: string) => {
      const res = await call("GET", path);
      expect([res.statusCode, res.body]).toEqual([404, wrong.body]);
      const inner = await call("GET", `${path}/content`);
      expect([inner.statusCode, inner.body]).toEqual([404, wrong.body]);
      expect((await detail(mia.headers)).link).toBeUndefined();
    };
    let path = await shared();
    await app.db
      .update(documentLinks)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(documentLinks.documentId, id));
    await same(path);
    path = await shared();
    await call("DELETE", `${ROOT}/${id}/link`, mia.headers);
    await same(path);
    path = await shared();
    expect((await call("DELETE", `${ROOT}/${id}`, mia.headers)).statusCode).toBe(204);
    await same(path);
    for (const odd of [
      "/p/",
      "/p/x",
      `/p/${"%00".repeat(3)}`,
      `/p/${"a".repeat(33)}`,
      `/p/${"가".repeat(32)}`,
    ])
      expect((await call("GET", encodeURI(odd))).statusCode, odd).toBe(404);
  });

  it("채널을 보관하면 멈추고, 풀면 남은 기간 동안 다시 열린다", async () => {
    const room = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      name: "보관할",
      createdBy: mia.id,
    });
    id = await publish({ channel: room.id });
    const path = await shared();
    expect(
      (await call("POST", `/api/v1/orgs/default/channels/${room.id}/archive`, owner)).statusCode,
    ).toBeLessThan(300);
    expect(await open(path)).toBe(404);
    expect(await detail(mia.headers)).toMatchObject({ shared: false, linkState: "archived" });
    expect((await share()).statusCode).toBe(409);
    expect(
      (await call("POST", `/api/v1/orgs/default/channels/${room.id}/unarchive`, owner)).statusCode,
    ).toBeLessThan(300);
    expect(await open(path)).toBe(200);
  });

  it("요청한 사람이나 켠 사람이 비활성이 되면 멈추고, 다시 활성화해도 살아나지 않는다. 관리자는 새로 켤 수 있다", async () => {
    const kim = await userWithRole(app, "kim", "member");
    await app.db.update(documents).set({ requestedBy: kim.id }).where(eq(documents.id, id));
    const byOwner = await shared(owner);
    const second = await publish();
    const admin = await userWithRole(app, "lee", "admin");
    const byAdmin = await shared({ authorization: `Bearer ${admin.token}` }, undefined, second);
    for (const user of [kim.id, admin.id])
      expect((await call("POST", `/api/v1/members/${user}/deactivate`, owner)).statusCode).toBeLessThan(300);
    expect([await open(byOwner), await open(byAdmin)]).toEqual([404, 404]);
    for (const user of [kim.id, admin.id])
      expect((await call("POST", `/api/v1/members/${user}/reactivate`, owner)).statusCode).toBeLessThan(300);
    expect([await open(byOwner), await open(byAdmin)]).toEqual([404, 404]);
    expect(await open(await shared(owner))).toBe(200);
  });

  it("허용을 끄면 모두 멈추고, 다시 켜도 옛 주소는 열리지 않는다", async () => {
    const path = await shared();
    await allow(false);
    expect(await open(path)).toBe(404);
    expect(await detail(mia.headers)).toMatchObject({ shared: false, linkState: "off" });
    await allow(true);
    expect(await open(path)).toBe(404);
  });

  it("링크가 남아 있어도 허용이 꺼져 있으면 열리지 않는다", async () => {
    const path = await shared();
    // 지우는 길을 거치지 않고 꺼진 경우(백업의 설정만 되살린 것 등)
    await patchOpsSettings(app.db, app.workspaceId, { publicDocuments: false });
    expect(await open(path)).toBe(404);
    await patchOpsSettings(app.db, app.workspaceId, { publicDocuments: true });
    expect(await open(path)).toBe(200);
  });

  it("남의 DM 의 문서는 관리자도 공개하지 못하고, 운영 이벤트에 어느 문서인지 남지 않는다", async () => {
    const dm = await createDirectChannelForTest(app.db, {
      workspaceId: app.workspaceId,
      createdBy: mia.id,
      userIds: [jun.id],
    });
    id = await publish({ channel: dm.id });
    expect((await share(owner)).statusCode).toBe(404);
    const path = await shared();
    expect(await open(path)).toBe(200);
    const events = await app.db
      .select()
      .from(opsEvents)
      .where(eq(opsEvents.key, `control:share_document:${mia.id}`));
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(id);
    expect((await call("GET", ROOT, owner)).json<DocumentList>().data.map((d) => d.id)).not.toContain(id);
    expect((await call("GET", "/api/v1/orgs/default/ops/events", owner)).statusCode).toBe(200);
  });

  it("문서마다 운영 이벤트가 따로 남는다", async () => {
    await shared();
    const mine = await app.db
      .select()
      .from(opsEvents)
      .where(eq(opsEvents.key, `control:share_document:${mia.id}:${id}`));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.detail).toMatchObject({ tool: "share_document", version: 1, days: 7, documentId: id });
  });

  it("목록에 공개 중인 것이 표시된다", async () => {
    const plain = await publish();
    await shared();
    const { data } = (await call("GET", ROOT, jun.headers)).json<DocumentList>();
    expect(data.find((d) => d.id === id)?.shared).toBe(true);
    expect(data.find((d) => d.id === plain)?.shared).toBe(false);
  });

  it("키를 바꾸면 주소를 새 키로 다시 잠그고, 키를 잃어도 링크는 열린다", async () => {
    const path = await shared();
    const now = testEnv.SECRET_ENCRYPTION_KEYS as string;
    const next = `next:${Buffer.alloc(32, 9).toString("base64")}`;
    const log = { info: vi.fn(), error: vi.fn() };
    try {
      useSecretKeys(`${next},${now}`);
      await app.db.section(() => renewSecrets(app.db, log));
      useSecretKeys(next);
      expect((await detail(mia.headers)).link?.path).toBe(path);
      useSecretKeys(`lost:${Buffer.alloc(32, 8).toString("base64")}`);
      expect((await detail(mia.headers)).link).toEqual({ version: 1, expiresAt: expect.any(String) });
      expect(await open(path)).toBe(200);
    } finally {
      useSecretKeys(`${now},${next}`);
      await app.db.section(() => renewSecrets(app.db, log));
      useSecretKeys(now);
    }
  });
});

it("공개 화면은 주소마다가 아니라 보는 쪽마다 한도가 있다", async () => {
  const app = await bootTestApp({}, { limits: { documentPublicPerMin: 4 } });
  try {
    const codes: number[] = [];
    for (let i = 0; i < 6; i++)
      codes.push(
        (
          await app.fastify.inject({
            method: "GET",
            url: `/p/${String(i).repeat(32)}${i % 2 ? "/content" : ""}`,
          })
        ).statusCode,
      );
    expect(codes).toEqual([404, 404, 404, 404, 429, 429]);
  } finally {
    await app.close();
  }
});
