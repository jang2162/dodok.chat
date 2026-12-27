import {
  DOCUMENT_LIMITS,
  type DocumentAuthor,
  type DocumentCreated,
  type DocumentDetail,
  type DocumentFormat,
  type DocumentList,
  type DocumentListQuery,
  type DocumentSummary,
  type TeamRole,
} from "@dodok/shared";
import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import { type ChannelReader, readableChannelSql } from "../../auth/channel-access";
import { type Db, type DbOrTx, one } from "../../db/client";
import { asUuid, channels, conversations, documentLinks, documents, documentVersions } from "../../db/schema";
import { apiError } from "../../http/errors";
import { assertChannelWritable, loadReadableChannel } from "../channels/service";
import { getConversation } from "../conversations/store";
import { assertDmWritable } from "../dms/service";
import { hasKeptImages, restoreImages } from "./kept-images";
import { CLEAN_VERSION, type CleanDocument } from "./clean";
import type { Cleaner } from "./cleaner";
import type { DocumentFiles } from "./files";
import { linkOf, sharedAmong } from "./links";

/**
 * 문서(문서 스펙). 읽기 권한은 그 대화의 것 그대로다 — 못 읽는 사람에게는 이름도 버전도 없는 문서와 같은 404 이고, 목록은 SQL 에서 거른다
 */
export type DocumentDeps = {
  db: Db;
  files: DocumentFiles;
  clean: Cleaner;
  now?: () => Date;
  /** 저장된 뒤 — 그 채널을 보는 화면에 알린다 */
  changed?: (doc: { documentId: string; channelId: string }) => void;
};
export type DocumentViewer = { userId: string; workspaceId: string; role: TeamRole };

export const notFound = () => apiError("NOT_FOUND", "문서를 찾을 수 없습니다");
const nowOf = (deps: DocumentDeps): Date => (deps.now ?? (() => new Date()))();

/** 이름과 메모 — 줄을 바꾸거나 글자의 방향을 뒤집는 문자를 걷는다. 길이는 코드 포인트로 센다 */
function oneLine(text: string, max: number): string {
  const flat = text
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}

export type PublishInput = {
  title?: string;
  /** 글이 스스로 밝힌 이름도 없을 때 */
  fallbackTitle?: string;
  format: DocumentFormat;
  source: string;
  note?: string;
  author: DocumentAuthor;
  requestedBy: string | null;
  runId?: string;
  /** `runId` 와 함께 — 같은 호출이 다시 오면 저장한 버전을 그대로 답한다 */
  callId?: string;
  /** 새 문서면 놓을 대화, 새 버전이면 고칠 문서와 읽은 버전 */
  target: { channelId: string; conversationId: string } | { documentId: string; baseVersion?: number };
};

/** 쓸 수 있는 자리인가 — 정리하기 앞과 저장하기 직전에 두 번 본다. 그사이 보관되거나 새 버전이 올라올 수 있다 */
export type Authorize = (channelId: string) => Promise<void>;

/** 사람의 쓰기 — 못 읽으면 없는 대화, 보관했으면 409, 읽기 전용 DM 이면 거절 */
export const userMayWrite =
  (db: Db, viewer: DocumentViewer): Authorize =>
  async (channelId) => {
    await loadReadableChannel(db, channelId, viewer.workspaceId, viewer.userId);
    await assertDmWritable(db, await assertChannelWritable(db, channelId, viewer.workspaceId), viewer.role);
  };

/** 구역 밖에서 부른다 — 정리와 파일 쓰기를 기다린다 */
export async function publishDocument(
  deps: DocumentDeps,
  input: PublishInput,
  authorize: Authorize,
): Promise<DocumentCreated> {
  const { db } = deps;
  if (Buffer.byteLength(input.source, "utf8") > DOCUMENT_LIMITS.sourceMaxBytes) throw tooBig();
  if (input.source.trim() === "") throw apiError("VALIDATION", "문서의 내용이 비어 있습니다");
  if (input.source.includes("\0")) throw apiError("VALIDATION", "글자로 읽을 수 없는 내용입니다");
  const { target } = input;

  /** 고칠 문서. 권한을 먼저 본다 — 못 읽는 사람에게 버전이 다르다고 알리지 않는다 */
  const existing = async (documentId: string, baseVersion: number | undefined) => {
    const doc = await one(db.select().from(documents).where(eq(documents.id, documentId)));
    if (!doc) throw notFound();
    try {
      await authorize(doc.channelId);
    } catch (err) {
      throw (err as { body?: { code?: string } }).body?.code === "NOT_FOUND" ? notFound() : err;
    }
    if (baseVersion !== doc.version)
      throw apiError(
        "CONFLICT",
        baseVersion === undefined
          ? `수정할 버전(baseVersion)이 필요합니다. 최신 버전은 ${doc.version}입니다`
          : `다른 곳에서 새 버전을 올렸습니다. 최신 버전은 ${doc.version}입니다. 그 내용을 합쳐 다시 올리세요`,
        { version: doc.version },
      );
    return doc;
  };
  const { runId, callId } = input;
  const replayed = async (): Promise<DocumentCreated | undefined> =>
    runId === undefined || callId === undefined
      ? undefined
      : one(
          db
            .select({ documentId: documentVersions.documentId, version: documentVersions.version })
            .from(documentVersions)
            .where(and(eq(documentVersions.runId, runId), eq(documentVersions.callId, callId))),
        );
  const before = await db.section(async () => {
    const done = await replayed();
    if (done) return { done };
    if ("documentId" in target) {
      const doc = await existing(target.documentId, target.baseVersion);
      return { base: await versionRow(db, doc.id, doc.version) };
    }
    await authorize(target.channelId);
    return {};
  });
  if (before.done) return before.done;
  let source = input.source;
  if (before.base && hasKeptImages(source)) {
    source = restoreImages(source, (await deps.files.read(before.base.sourceSha256)) ?? "");
    if (Buffer.byteLength(source, "utf8") > DOCUMENT_LIMITS.sourceMaxBytes) throw tooBig();
  }
  const size = Buffer.byteLength(source, "utf8");
  const { clean, removed, title: own } = await deps.clean(source, input.format);
  const title =
    oneLine(input.title ?? own ?? input.fallbackTitle ?? "", DOCUMENT_LIMITS.titleMax) || "제목 없는 문서";
  const note = oneLine(input.note ?? "", DOCUMENT_LIMITS.noteMax);
  const dropped: string[] = [];

  const created = await deps.files.write([source, JSON.stringify(clean)], (shas) =>
    db.section(() =>
      db.tx(async () => {
        const done = await replayed();
        if (done) return done;
        const doc =
          "documentId" in target ? await existing(target.documentId, target.baseVersion) : undefined;
        const now = nowOf(deps);
        const id = doc?.id ?? uuidv7();
        const version = (doc?.version ?? 0) + 1;
        if (doc)
          await db.update(documents).set({ title, version, updatedAt: now }).where(eq(documents.id, id));
        else if (!("documentId" in target)) {
          await authorize(target.channelId);
          await db.insert(documents).values({
            id,
            channelId: target.channelId,
            conversationId: target.conversationId,
            title,
            version,
            requestedBy: input.requestedBy,
            createdAt: now,
            updatedAt: now,
          });
        }
        await db.insert(documentVersions).values({
          documentId: id,
          version,
          title,
          format: input.format,
          sourceSha256: shas[0]!,
          sourceSize: size,
          cleanSha256: shas[1]!,
          cleanVersion: CLEAN_VERSION,
          removed,
          authorType: input.author.type,
          authorId: input.author.id,
          runId: runId ?? null,
          callId: callId ?? null,
          note: note === "" ? null : note,
          createdAt: now,
        });
        const old = await db
          .delete(documentVersions)
          .where(
            and(
              eq(documentVersions.documentId, id),
              sql`${documentVersions.version} <= ${version - DOCUMENT_LIMITS.versionsMax}`,
              // 공개한 버전은 남긴다 — 지우면 보낸 링크가 말없이 끊긴다
              sql`NOT EXISTS (SELECT 1 FROM ${documentLinks} WHERE ${documentLinks.documentId} = ${documentVersions.documentId} AND ${documentLinks.version} = ${documentVersions.version})`,
            ),
          )
          .returning({ source: documentVersions.sourceSha256, clean: documentVersions.cleanSha256 });
        dropped.push(...old.flatMap((o) => [o.source, o.clean]));
        const channelId = doc?.channelId ?? (target as { channelId: string }).channelId;
        db.afterCommit(() => deps.changed?.({ documentId: id, channelId }));
        return { documentId: id, version };
      }),
    ),
  );
  if (dropped.length > 0) await deps.files.removeUnused(dropped);
  return created;
}

export const tooBig = () =>
  apiError("VALIDATION", "문서는 5MB까지 만들 수 있습니다. 이미지를 줄이거나 문서를 나누세요", {
    maxBytes: DOCUMENT_LIMITS.sourceMaxBytes,
  });

const summaryColumns = {
  id: documents.id,
  channelId: documents.channelId,
  conversationId: documents.conversationId,
  conversationTitle: conversations.title,
  title: documents.title,
  version: documents.version,
  requestedBy: documents.requestedBy,
  authorType: documentVersions.authorType,
  authorId: documentVersions.authorId,
  createdAt: documents.createdAt,
  updatedAt: documents.updatedAt,
  archivedAt: channels.archivedAt,
  channelKind: channels.kind,
};

/** 읽을 수 있는 문서만 — 이 조건을 빼고 문서를 읽는 자리를 만들지 않는다 */
const summaries = (db: DbOrTx, viewer: Pick<DocumentViewer, "userId">, ...where: (SQL | undefined)[]) =>
  db
    .select(summaryColumns)
    .from(documents)
    .innerJoin(channels, eq(channels.id, documents.channelId))
    .innerJoin(conversations, eq(conversations.id, documents.conversationId))
    .innerJoin(
      documentVersions,
      and(eq(documentVersions.documentId, documents.id), eq(documentVersions.version, documents.version)),
    )
    .where(and(readableChannelSql(viewer.userId), ...where));
type SummaryRow = Awaited<ReturnType<typeof summaries>>[number];

const toSummary = (r: SummaryRow, shared: boolean): DocumentSummary => ({
  id: r.id,
  channelId: r.channelId,
  conversationId: r.conversationId,
  conversationTitle: r.conversationTitle,
  title: r.title,
  version: r.version,
  author: { type: r.authorType as DocumentAuthor["type"], id: r.authorId },
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  channelArchived: r.archivedAt !== null,
  shared,
});

const Cursor = z.object({ at: z.int(), id: z.uuid() });
function readCursor(raw: string): z.infer<typeof Cursor> {
  try {
    return Cursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  } catch {
    throw apiError("VALIDATION", "cursor가 올바르지 않습니다");
  }
}

/** 최근에 고친 순 */
export async function listDocuments(
  db: DbOrTx,
  viewer: DocumentViewer,
  q: DocumentListQuery,
  now = new Date(),
): Promise<DocumentList> {
  if (q.channelId) await loadReadableChannel(db, q.channelId, viewer.workspaceId, viewer.userId);
  const needle = q.q?.normalize("NFC");
  if (needle?.includes("\0")) throw apiError("VALIDATION", "q에 NUL 문자를 사용할 수 없습니다");
  const after = q.cursor === undefined ? undefined : readCursor(q.cursor);
  const rows = await summaries(
    db,
    viewer,
    q.channelId === undefined ? undefined : eq(documents.channelId, q.channelId),
    needle === undefined
      ? undefined
      : sql`${documents.title} ILIKE ${`%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`} ESCAPE '\\'`,
    after === undefined
      ? undefined
      : sql`(${documents.updatedAt}, ${documents.id}) < (${new Date(after.at).toISOString()}::timestamptz, ${asUuid(after.id)}::uuid)`,
  )
    .orderBy(desc(documents.updatedAt), desc(documents.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  const shared = await sharedAmong(
    db,
    page.map((r) => r.id),
    now,
  );
  return {
    data: page.map((r) => toSummary(r, shared.has(r.id))),
    ...(rows.length > q.limit && last
      ? {
          nextCursor: Buffer.from(JSON.stringify({ at: last.updatedAt.getTime(), id: last.id })).toString(
            "base64url",
          ),
        }
      : {}),
  };
}

/** 삭제와 공개 — 요청한 사람과 관리자 */
export const mayManage = (viewer: DocumentViewer, requestedBy: string | null): boolean =>
  viewer.role !== "member" || requestedBy === viewer.userId;

export async function readableRow(db: DbOrTx, viewer: DocumentViewer, id: string): Promise<SummaryRow> {
  const row = await one(summaries(db, viewer, eq(documents.id, id)));
  if (!row) throw notFound(); // 못 읽는 것과 없는 것은 같은 답이다
  return row;
}

export async function getDocument(
  db: DbOrTx,
  viewer: DocumentViewer,
  id: string,
  now = new Date(),
): Promise<DocumentDetail> {
  const row = await readableRow(db, viewer, id);
  const versions = await db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, id))
    .orderBy(desc(documentVersions.version));
  const sharing = await linkOf(db, viewer, row, now);
  return {
    ...toSummary(row, sharing.link !== undefined),
    ...sharing,
    canDelete: mayManage(viewer, row.requestedBy),
    versions: versions.map((v) => ({
      version: v.version,
      title: v.title,
      author: { type: v.authorType as DocumentAuthor["type"], id: v.authorId },
      size: v.sourceSize,
      createdAt: v.createdAt.toISOString(),
      removed: v.removed,
      ...(v.note === null ? {} : { note: v.note }),
    })),
  };
}

type VersionRow = typeof documentVersions.$inferSelect;
export const versionRow = (db: DbOrTx, id: string, version: number) =>
  one(
    db
      .select()
      .from(documentVersions)
      .where(and(eq(documentVersions.documentId, id), eq(documentVersions.version, version))),
  );

/** 그 버전의 행 — 권한을 먼저 본다 */
export async function readableVersion(
  db: DbOrTx,
  viewer: DocumentViewer,
  id: string,
  version: number,
): Promise<VersionRow> {
  await readableRow(db, viewer, id);
  const row = await versionRow(db, id, version);
  if (!row) throw notFound();
  return row;
}

/** 정리한 내용. 정리 규칙이 바뀌었으면 원문에서 다시 만들어 저장한다 — 구역 밖에서 부른다 */
export async function cleanContent(
  deps: DocumentDeps,
  row: VersionRow,
): Promise<{ sha: string; read: () => Promise<CleanDocument> }> {
  const missing = (what: string) =>
    Object.assign(apiError("INTERNAL", "internal error"), {
      cause: { documentId: row.documentId, version: row.version, missing: what },
    });
  const parse = (text: string | undefined): CleanDocument => {
    if (text === undefined) throw missing("clean");
    return JSON.parse(text) as CleanDocument;
  };
  if (row.cleanVersion === CLEAN_VERSION)
    return { sha: row.cleanSha256, read: async () => parse(await deps.files.read(row.cleanSha256)) };
  const source = await deps.files.read(row.sourceSha256);
  if (source === undefined) throw missing("source");
  const { clean, removed } = await deps.clean(source, row.format as DocumentFormat);
  const sha = await deps.files.write([JSON.stringify(clean)], async ([next]) => {
    await deps.db.section(() =>
      deps.db
        .update(documentVersions)
        .set({ cleanSha256: next!, cleanVersion: CLEAN_VERSION, removed })
        .where(
          and(eq(documentVersions.documentId, row.documentId), eq(documentVersions.version, row.version)),
        ),
    );
    return next!;
  });
  if (sha !== row.cleanSha256) await deps.files.removeUnused([row.cleanSha256]);
  return { sha, read: async () => clean };
}

/** 되돌릴 수 없다 — 모든 버전의 행과 파일을 지운다. 구역 밖에서 부른다 */
export async function deleteDocument(deps: DocumentDeps, viewer: DocumentViewer, id: string): Promise<void> {
  const shas = await deps.db.section(() =>
    deps.db.tx(async () => {
      const row = await readableRow(deps.db, viewer, id);
      if (!mayManage(viewer, row.requestedBy))
        throw apiError("FORBIDDEN", "문서를 요청한 사람과 관리자만 삭제할 수 있습니다");
      const versions = await deps.db
        .select({ source: documentVersions.sourceSha256, clean: documentVersions.cleanSha256 })
        .from(documentVersions)
        .where(eq(documentVersions.documentId, id));
      await deps.db.delete(documents).where(eq(documents.id, id));
      deps.db.afterCommit(() => deps.changed?.({ documentId: id, channelId: row.channelId }));
      return versions.flatMap((v) => [v.source, v.clean]);
    }),
  );
  await deps.files.removeUnused(shas);
}

/** 바깥 도구가 가리킨 대화 — 못 읽으면 없는 대화다. `reader` 는 제어 도구 주체의 좁힌 범위도 된다 */
export async function conversationTarget(
  db: DbOrTx,
  conversationId: string,
  workspaceId: string,
  reader: ChannelReader,
): Promise<{ channelId: string; conversationId: string }> {
  const conversation = await getConversation(db, conversationId, workspaceId);
  if (!conversation) throw apiError("NOT_FOUND", "conversation not found");
  await loadReadableChannel(db, conversation.channelId, workspaceId, reader).catch((err: unknown) => {
    throw (err as { body?: { code?: string } }).body?.code === "NOT_FOUND"
      ? apiError("NOT_FOUND", "conversation not found")
      : err;
  });
  return { channelId: conversation.channelId, conversationId };
}

/** BOM, UTF-8, EUC-KR 의 차례로 읽는다 — 파일 뷰어와 같은 순서 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  for (const label of ["utf-8", "euc-kr"]) {
    try {
      return new TextDecoder(label, { fatal: true }).decode(bytes);
    } catch {
      // 다음 글자표로
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}
