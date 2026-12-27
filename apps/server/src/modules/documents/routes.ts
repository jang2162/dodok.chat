import {
  DOCUMENT_LIMITS,
  type DocumentDetail,
  DocumentFromAttachmentBody,
  DocumentFromMessageBody,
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
import { loadReadableChannel } from "../channels/service";
import { getMessage } from "../messages/service";
import { readableMentions } from "../search/readable";
import { mentionHandleOf } from "../search/service";
import type { OpsService } from "../ops/service";
import { agentsPublish, type DocumentAgents } from "./agents";
import { publicDocument, publicPath, shareDocument, unshareDocument } from "./links";
import { messageSource, messageTitle } from "./message-source";
import { DOCUMENT_HEADERS, documentEtag, documentPage } from "./page";
import { readBlobText } from "./tools";
import { GONE_PAGE, PUBLIC_HEADERS, PUBLIC_PRINT_HEADERS, publicPage, publicPrintPage } from "./public-page";
import {
  cleanContent,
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

export type DocumentRouteContext = DocumentDeps &
  DocumentAgents & {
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

  const announced = (doc: DocumentDetail): DocumentDetail => {
    db.afterCommit(() => ctx.changed?.({ documentId: doc.id, channelId: doc.channelId }));
    return doc;
  };

  fastify.get(
    ROOT,
    opts,
    inSection(db, async (request) => {
      const query = parseQuery(DocumentListQuery, request.query);
      const list = await listDocuments(db, viewerOf(request), query, nowOf());
      return list.data.length > 0 || query.q !== undefined || query.cursor !== undefined
        ? list
        : { ...list, agentsPublish: await agentsPublish(db, ctx, ctx.workspaceId, query.channelId) };
    }),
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
      return announced(await getDocument(db, viewerOf(request), id, nowOf()));
    }),
  );
  fastify.delete(
    `${ROOT}/:id/link`,
    opts,
    inSection(db, async (request) => {
      const { id } = parseParams(IdParams, request.params);
      await unshareDocument(ctx, viewerOf(request), id);
      return announced(await getDocument(db, viewerOf(request), id, nowOf()));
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
    const path = publicPath((request.params as { token: string }).token);
    return reply.headers(PUBLIC_HEADERS).send(
      publicPage({
        title: found.version.title,
        expiresAt: found.expiresAt,
        timeZone: found.timeZone,
        path,
      }),
    );
  });
  fastify.get("/p/:token/print", publicOpts, async (request, reply) => {
    const found = await open(request);
    if (!found) return gone(reply);
    const { title } = found.version;
    const clean = await (await cleanContent(ctx, found.version)).read();
    return reply
      .headers(PUBLIC_PRINT_HEADERS)
      .send(publicPrintPage({ title, expiresAt: found.expiresAt, timeZone: found.timeZone }, clean));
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

  // 메시지의 글을 베껴 문서를 만든다. 메시지는 그대로다
  fastify.post(`${ROOT}/from-message`, making, async (request) => {
    const { messageId } = parseBody(DocumentFromMessageBody, request.body);
    const viewer = viewerOf(request);
    const missing = () => apiError("NOT_FOUND", "메시지를 찾을 수 없습니다");
    const { message, text } = await db.section(async () => {
      const found = await getMessage(db, messageId);
      if (!found || found.deletedAt !== undefined) throw missing();
      await loadReadableChannel(db, found.channelId, viewer.workspaceId, viewer.userId).catch(
        (err: unknown) => {
          throw (err as { body?: { code?: string } }).body?.code === "NOT_FOUND" ? missing() : err;
        },
      );
      return {
        message: found,
        text: readableMentions(found.bodyMd, await mentionHandleOf(db, viewer.workspaceId)),
      };
    });
    if (message.authorType === "system" || text.trim() === "")
      throw apiError("VALIDATION", "글이 있는 메시지로만 문서를 만들 수 있습니다");
    return publishDocument(
      ctx,
      {
        fallbackTitle: messageTitle(text),
        format: "markdown",
        source: messageSource(text),
        author: { type: "user", id: viewer.userId },
        requestedBy: viewer.userId,
        target: { channelId: message.channelId, conversationId: message.conversationId },
      },
      userMayWrite(db, viewer),
    );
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
    const source = await readBlobText(ctx.attachments, found.sha);
    if (source === undefined) throw apiError("NOT_FOUND", "파일을 찾을 수 없습니다");
    return publishDocument(
      ctx,
      {
        fallbackTitle: name.replace(/\.[^.]+$/, ""),
        format,
        source,
        author: { type: "user", id: viewer.userId },
        requestedBy: viewer.userId,
        target: found.at,
      },
      userMayWrite(db, viewer),
    );
  });
}
