import {
  DOCUMENT_LIMITS,
  DOCUMENT_READ_CHARS,
  documentPath,
  type PublishDocumentCall,
  type ReadDocumentInput,
} from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { type DbOrTx, one } from "../../db/client";
import { attachments, documents } from "../../db/schema";
import { released } from "../../db/section";
import { apiError } from "../../http/errors";
import type { BlobStore } from "../attachments/blob-store";
import { claimBridgeAttachments, type UploadedBy } from "../attachments/service";
import { assertChannelWritable } from "../channels/service";
import { TERMINAL_STATUSES } from "../runs/machine";
import { getRun } from "../runs/store";
import { hideImages } from "./kept-images";
import {
  decodeText,
  type DocumentDeps,
  type DocumentViewer,
  notFound,
  publishDocument,
  readableRow,
  tooBig,
  versionRow,
} from "./service";

/** 제어 도구가 쓰는 문서의 자리 — 첨부 저장소는 에이전트가 올린 원문을 읽는다 */
export type DocumentToolDeps = DocumentDeps & { attachments: BlobStore; diskFull?: () => boolean };

export const assertDiskRoom = (deps: DocumentToolDeps): void => {
  if (deps.diskFull?.()) throw apiError("INSUFFICIENT_STORAGE", "서버의 디스크 공간이 부족합니다");
};

/** 저장소의 글 하나 */
export async function readBlobText(store: BlobStore, sha: string): Promise<string | undefined> {
  const opened = await store.open(sha);
  if (!opened) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of opened.stream) chunks.push(chunk as Buffer);
  return decodeText(Buffer.concat(chunks));
}

/** 문서를 만드는 에이전트의 실행. `by` 는 그 실행을 맡은 연결 — 그 연결이 올린 파일만 쓴다 */
export type DocumentRun = {
  id: string;
  channelId: string;
  conversationId: string;
  agentId: string;
  requestedBy: string | null;
  by: UploadedBy | undefined;
};

/** 다른 채널의 문서는 없는 문서와 같다 — 요청한 사람이 읽을 수 있어도, 시킨 글이 아니라 읽은 글의 지시일 수 있다 */
async function assertOfRun(db: DbOrTx, run: DocumentRun, documentId: string): Promise<void> {
  const own = await one(
    db
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.channelId, run.channelId))),
  );
  if (!own) throw notFound();
}

/** 구역 안에서 부른다 */
export async function publishByRun(
  deps: DocumentToolDeps,
  run: DocumentRun,
  input: PublishDocumentCall,
  callId: string | undefined,
  origin: string,
): Promise<{ documentId: string; version: number; url: string }> {
  const { db } = deps;
  const { documentId, baseVersion, attachmentId } = input;
  if ((input.content === undefined) === (attachmentId === undefined))
    throw apiError("VALIDATION", "pass either content or a file");
  assertDiskRoom(deps);
  if (documentId !== undefined) await assertOfRun(db, run, documentId);
  let sha: string | undefined;
  if (attachmentId !== undefined) {
    const claimed = await claimBridgeAttachments(db, {
      ids: [attachmentId],
      channelId: run.channelId,
      by: run.by,
    });
    const file = claimed.accepted[0];
    if (!file) throw apiError("NOT_FOUND", "파일을 찾을 수 없습니다");
    if (file.size > DOCUMENT_LIMITS.sourceMaxBytes) throw tooBig();
    sha = (await one(
      db.select({ sha: attachments.sha256 }).from(attachments).where(eq(attachments.id, attachmentId)),
    ))!.sha;
  }
  const made = await released(async () => {
    const source = sha === undefined ? input.content : await readBlobText(deps.attachments, sha);
    if (source === undefined) throw apiError("NOT_FOUND", "파일을 찾을 수 없습니다");
    return publishDocument(
      deps,
      {
        title: input.title,
        format: input.format,
        source,
        ...(input.note === undefined ? {} : { note: input.note }),
        author: { type: "agent", id: run.agentId },
        requestedBy: run.requestedBy,
        runId: run.id,
        ...(callId === undefined ? {} : { callId }),
        target:
          documentId === undefined
            ? { channelId: run.channelId, conversationId: run.conversationId }
            : { documentId, ...(baseVersion === undefined ? {} : { baseVersion }) },
      },
      async (channelId) => {
        if (channelId !== run.channelId) throw notFound();
        // 정리하는 동안 실행을 중지했을 수 있다 — 멈춘 실행은 아무것도 남기지 않는다
        const now = await getRun(db, run.id);
        if (!now || TERMINAL_STATUSES.has(now.status)) throw apiError("EXPIRED", "실행이 이미 끝났습니다");
        await assertChannelWritable(db, channelId);
      },
    );
  });
  return { ...made, url: `${origin}${documentPath(made.documentId)}` };
}

/** 고치기 전에 읽는 원문. `reader` 는 실행이면 자기 채널의 것만, 사람이면 읽을 수 있는 것만. 구역 안에서 부른다 */
export async function readDocumentSource(
  deps: DocumentToolDeps,
  reader: DocumentRun | DocumentViewer,
  input: ReadDocumentInput,
) {
  const { db } = deps;
  if ("userId" in reader) await readableRow(db, reader, input.documentId);
  else await assertOfRun(db, reader, input.documentId);
  const latest = (await one(
    db.select({ version: documents.version }).from(documents).where(eq(documents.id, input.documentId)),
  ))!.version;
  const row = await versionRow(db, input.documentId, input.version ?? latest);
  if (!row) throw notFound();
  const stored = await released(() => deps.files.read(row.sourceSha256));
  if (stored === undefined) throw apiError("INTERNAL", "internal error");
  const text = hideImages(stored);
  const offset = input.offset ?? 0;
  let end = Math.min(text.length, offset + DOCUMENT_READ_CHARS);
  // 글자 하나를 이루는 두 단위를 가르지 않는다
  if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1] ?? "")) end -= 1;
  return {
    documentId: input.documentId,
    title: row.title,
    version: row.version,
    latestVersion: latest,
    format: row.format,
    content: text.slice(offset, end),
    ...(end < text.length ? { nextOffset: end } : {}),
  };
}
