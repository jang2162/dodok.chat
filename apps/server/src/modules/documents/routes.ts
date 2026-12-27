import {
  DOCUMENT_LIMITS,
  DocumentFromAttachmentBody,
  DocumentLinkBody,
  documentFormatOf,
  DocumentListQuery,
  Id,
} from "@dodok/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestHookHandler } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { requireSession, sessionUser } from "../../auth/routes";
import { one } from "../../db/client";
import { attachments, messages } from "../../db/schema";
import { apiError } from "../../http/errors";
import { inSection } from "../../http/in-section";
import { parseBody, parseParams, parseQuery } from "../../http/validate";
import type { BlobStore } from "../attachments/blob-store";
import { findReadable } from "../attachments/service";
import type { OpsService } from "../ops/service";
import { publicDocument, publicPath, shareDocument, unshareDocument } from "./links";
import { DOCUMENT_HEADERS, documentEtag, documentPage } from "./page";
import { GONE_PAGE, PUBLIC_HEADERS, publicPage } from "./public-page";
import {
  cleanContent,
  decodeText,
  deleteDocument,
  type DocumentDeps,
  type DocumentViewer,
  getDocument,
  listDocuments,
  publishDocument,
  readableVersion,
  tooBig,
  userMayWrite,
} from "./service";

export type DocumentRouteContext = DocumentDeps & {
  auth: Auth;
  workspaceId: string;
  /** 첨부 저장소 — 「문서로 만들기」 가 읽는다 */
  attachments: BlobStore;
  /** true 면 만들기를 507 로 거절한다(첨부 업로드와 같은 규칙) */
  diskFull?: () => boolean;
  ops: Pick<OpsService, "record">;
  /** `/p/*` 의 IP 버킷 — 로그인이 없다 */
  publicLimit: onRequestHookHandler;
};

const ROOT = "/api/v1/orgs/:orgSlug/documents";
const IdParams = z.object({ id: Id });
const VersionParams = z.object({ id: Id, version: z.coerce.number().int().min(1).max(1_000_000) });

const viewerOf = (request: FastifyRequest): DocumentViewer => {
  const { id, workspaceId, role } = sessionUser(request);
  return { userId: id, workspaceId, role };
};

export function registerDocumentRoutes(fastify: FastifyInstance, ctx: DocumentRouteContext): void {
  const { db } = ctx;
  const nowOf = ctx.now ?? (() => new Date());
  const session = requireSession(ctx);
  const opts = { onRequest: session, config: { orgOnly: true } };
  const making = {
    ...opts,
    onRequest: [
      session,
      // 첨부 업로드와 한 버킷이다 — 파일을 쓰고 워커를 띄운다
      async (request: FastifyRequest) => request.server.restLimits?.upload(request, sessionUser(request).id),
      async () => {
        if (ctx.diskFull?.()) throw apiError("INSUFFICIENT_STORAGE", "서버의 디스크 공간이 부족합니다");
      },
    ],
  };

  fastify.get(
    ROOT,
    opts,
    inSection(db, async (request) =>
      listDocuments(db, viewerOf(request), parseQuery(DocumentListQuery, request.query), nowOf()),
    ),
  );

  fastify.get(
    `${ROOT}/:id`,
    opts,
    inSection(db, async (request) =>
      getDocument(db, viewerOf(request), parseParams(IdParams, request.params).id, nowOf()),
    ),
  );

  fastify.delete(`${ROOT}/:id`, opts, async (request, reply) => {
    await deleteDocument(ctx, viewerOf(request), parseParams(IdParams, request.params).id);
    return reply.status(204).send();
  });

  fastify.get(`${ROOT}/:id/versions/:version/content`, opts, async (request, reply) => {
    const { id, version } = parseParams(VersionParams, request.params);
    const row = await db.section(() => readableVersion(db, viewerOf(request), id, version));
    const content = await cleanContent(ctx, row);
    const etag = documentEtag(content.sha, row.title);
    const same = request.headers["if-none-match"] === etag;
    // 내용을 다 읽은 뒤에 머리를 단다 — 오류 응답에 문서의 머리가 남지 않게
    const page = same ? undefined : documentPage(row.title, await content.read());
    reply.headers({ ...DOCUMENT_HEADERS, etag });
    return same ? reply.status(304).send() : reply.send(page);
  });

  // 링크로 공개 — 세션이 있는 사람만 부른다(에이전트의 도구와 개인 토큰으로는 닿지 않는다)
  fastify.put(
    `${ROOT}/:id/link`,
    opts,
    inSection(db, async (request) => {
      const { id } = parseParams(IdParams, request.params);
      await shareDocument(ctx, viewerOf(request), id, parseBody(DocumentLinkBody, request.body));
      return getDocument(db, viewerOf(request), id, nowOf());
    }),
  );
  fastify.delete(
    `${ROOT}/:id/link`,
    opts,
    inSection(db, async (request) => {
      const { id } = parseParams(IdParams, request.params);
      await unshareDocument(ctx, viewerOf(request), id);
      return getDocument(db, viewerOf(request), id, nowOf());
    }),
  );

  // 공개한 문서 — 쿠키를 보지 않는다. 껍데기는 우리 것이고 내용은 앱 안에서와 같은 응답이다
  const open = (request: FastifyRequest) =>
    db.section(() =>
      publicDocument(db, ctx.workspaceId, (request.params as { token: string }).token, nowOf()),
    );
  const gone = (reply: FastifyReply) => reply.status(404).headers(PUBLIC_HEADERS).send(GONE_PAGE);
  const publicOpts = { onRequest: ctx.publicLimit };
  fastify.get("/p/:token", publicOpts, async (request, reply) => {
    const found = await open(request);
    if (!found) return gone(reply);
    const src = `${publicPath((request.params as { token: string }).token)}/content`;
    return reply
      .headers(PUBLIC_HEADERS)
      .send(
        publicPage({ title: found.version.title, expiresAt: found.expiresAt, timeZone: found.timeZone, src }),
      );
  });
  fastify.get("/p/:token/content", publicOpts, async (request, reply) => {
    // 주소창에 바로 넣으면 이름과 기간과 안내가 없는 문서만 보인다 — 껍데기로 보낸다. 이 머리를 보내지 않는 브라우저(옛 것, HTTPS 가 아닌
    // 주소)에는 문서를 낸다. 틀 안에서 연 것은 `iframe` 이다
    if (request.headers["sec-fetch-dest"] === "document")
      return reply
        .headers(PUBLIC_HEADERS)
        .redirect(publicPath(encodeURIComponent((request.params as { token: string }).token)));
    const found = await open(request);
    if (!found) return gone(reply);
    const page = documentPage(found.version.title, await (await cleanContent(ctx, found.version)).read());
    return reply.headers({ ...DOCUMENT_HEADERS, "cache-control": "no-store" }).send(page);
  });

  // 첨부한 HTML·마크다운의 내용을 베껴 문서를 만든다. 첨부는 그대로이고 지금처럼 코드로만 보인다(파일 뷰어 결정 V5)
  fastify.post(`${ROOT}/from-attachment`, making, async (request) => {
    const { attachmentId } = parseBody(DocumentFromAttachmentBody, request.body);
    const viewer = viewerOf(request);
    const found = await db.section(async () => {
      const file = await findReadable({ db, store: ctx.attachments }, attachmentId, {
        type: "user",
        userId: viewer.userId,
        workspaceId: viewer.workspaceId,
      });
      // 아직 보내지 않은 첨부는 놓을 대화가 없다
      const at = await one(
        db
          .select({ channelId: messages.channelId, conversationId: messages.conversationId })
          .from(attachments)
          .innerJoin(messages, eq(messages.id, attachments.messageId))
          .where(eq(attachments.id, attachmentId)),
      );
      return file && at ? { ...file, at } : undefined;
    });
    if (!found) throw apiError("NOT_FOUND", "파일을 찾을 수 없습니다");
    const { name, size } = found.attachment;
    const format = documentFormatOf(name);
    if (!format) throw apiError("VALIDATION", "HTML과 마크다운 파일로만 문서를 만들 수 있습니다");
    if (size > DOCUMENT_LIMITS.sourceMaxBytes) throw tooBig();
    const opened = await ctx.attachments.open(found.sha);
    if (!opened) throw apiError("NOT_FOUND", "파일을 찾을 수 없습니다");
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) chunks.push(chunk as Buffer);
    return publishDocument(
      ctx,
      {
        fallbackTitle: name.replace(/\.[^.]+$/, ""),
        format,
        source: decodeText(Buffer.concat(chunks)),
        author: { type: "user", id: viewer.userId },
        requestedBy: viewer.userId,
        target: found.at,
      },
      userMayWrite(db, viewer),
    );
  });
}
