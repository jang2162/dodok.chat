/**
 * 첨부 올리기·잡기·묶기·읽기 권한·정리(스펙 4장). 묶기는 메시지 저장 트랜잭션 안에서 돈다 — claim 으로 검사하고
 * 메시지 행을 넣은 뒤 markBound 로 message_id 를 채운다(메시지 id 는 insert 때 정해진다)
 */
import { ATTACHMENT_LIMITS, type Attachment, artifactUrl, sanitizeAttachmentName } from "@dodok/shared";
import { and, eq, inArray, isNull, lt, notInArray, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { type Db, type DbOrTx, one, sole } from "../../db/client";
import { attachments, runs } from "../../db/schema";
import { canReadChannel } from "../../auth/channel-access";
import { apiError, HttpError } from "../../http/errors";
import { getChannel } from "../channels/service";
import { TERMINAL_STATUSES } from "../runs/machine";
import { sniff } from "./sniff";
import type { BlobStore } from "./blob-store";
import { type BlobLocks, defaultBlobLocks, sha256Of } from "./store";

/** locks 는 없으면 모듈 하나(defaultBlobLocks) — 같은 store 를 쓰는 업로드·정리는 같은 잠금을 지나야 한다 */
export type AttachmentDeps = { db: Db; store: BlobStore; now?: () => Date; locks?: BlobLocks };
/**
 * 러너가 올린 것도 에이전트 쪽(bridge)이다 — runnerTokenId 는 uploader_id 에 남아 그 러너의 읽기 범위가 된다(판정 R5). 플러그인이
 * 올린 것은 gatewayId(그 브리지 토큰의 Gateway)가 gateway_id 에 남아 그 Gateway 의 읽기·묶기 범위가 된다(멀티 Gateway 스펙 「브리지 첨부 범위」 절)
 */
export type Uploader =
  | { type: "user"; userId: string }
  | { type: "bridge"; runnerTokenId?: string; gatewayId?: string };
/**
 * 러너 토큰 뷰어(판정 R5) — 자기 토큰이 올린 것과, mayRead 가 허락한 것(그 러너에 열린 런의 deliver 첨부)만 본다.
 * 브리지 뷰어와 달리 「묶였다」는 것만으로는 못 본다
 */
export type RunnerViewer = { type: "runner"; tokenId: string; mayRead: (attachmentId: string) => boolean };
/**
 * 브리지 토큰 뷰어(멀티 Gateway 스펙 「브리지 첨부 범위」 절 — 러너 R5 와 같게) — 그 Gateway 가 올린 것과, 그 Gateway 에서 열린 런(runs.connection_id)의
 * 트리거 메시지에 묶인 것만 본다. 「묶였다」는 것만으로는 못 본다
 */
export type BridgeViewer = { type: "bridge"; gatewayId: string };
type Row = typeof attachments.$inferSelect;

export const UNBOUND_TTL_MS = 24 * 3600_000;
/** 이보다 오래된 `.tmp` 는 죽은 쓰기의 잔재다(스펙 4.7) */
export const STALE_TMP_MS = 3600_000;
/** S3 고아 훑기는 이보다 오래된 객체만 지운다 — 올리는 중(PutObject 뒤 행 넣기 전)인 것을 지키게(S3 스펙 S6) */
export const ORPHAN_MIN_AGE_MS = 3_600_000;
/** S3 모드의 버킷 전체 훑기 간격(S6) — 그 사이 정리는 오래된 미묶음 행의 블롭만 지운다 */
export const FULL_SCAN_INTERVAL_MS = 24 * 3600_000;
const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export function toAttachment(row: Row): Attachment {
  return {
    id: row.id,
    kind: row.kind as Attachment["kind"],
    url: artifactUrl(row.id),
    name: row.name,
    mime: row.mime,
    size: row.size,
    ...(row.width === null ? {} : { width: row.width }),
    ...(row.height === null ? {} : { height: row.height }),
  };
}

/** 크기 상한을 넘는 업로드 — 서비스 검사(400)와 라우트 bodyLimit(Fastify 413, routes.ts 가 다시 씌운다)이 같은 문구·maxBytes 를 낸다 */
export function sizeLimitError(maxBytes: number, status?: 413): HttpError {
  const err = apiError("VALIDATION", "최대 크기를 넘었습니다", { maxBytes });
  return status === undefined ? err : new HttpError(status, err.body);
}

export async function uploadAttachment(
  deps: AttachmentDeps,
  input: { channelId: string; uploader: Uploader; bytes: Uint8Array; nameHint?: string; mimeHint?: string },
): Promise<Attachment> {
  const user = input.uploader.type === "user";
  // 사람 상한은 판별 종류에 따른다 — 판별 전에는 큰 쪽(파일)으로 먼저 막고, 이미지는 판별 뒤에 작은 상한으로(파일함 스펙 4.2)
  const max = user ? ATTACHMENT_LIMITS.userFileMaxBytes : ATTACHMENT_LIMITS.agentFileMaxBytes;
  if (input.bytes.length > max) throw sizeLimitError(max);
  if (input.bytes.length === 0) throw apiError("VALIDATION", "빈 파일입니다");
  const s = sniff(input.bytes, input.mimeHint);
  if (user && s.kind === "image" && input.bytes.length > ATTACHMENT_LIMITS.userImageMaxBytes)
    throw sizeLimitError(ATTACHMENT_LIMITS.userImageMaxBytes);
  const sha = sha256Of(input.bytes);
  const fallback = s.kind === "image" ? `image.${EXT[s.mime] ?? "bin"}` : "file";
  const row = await (deps.locks ?? defaultBlobLocks).run(sha, async () => {
    await deps.store.put(sha, input.bytes);
    return deps.db.section(async () =>
      sole(
        deps.db
          .insert(attachments)
          .values({
            id: uuidv7(),
            channelId: input.channelId,
            uploaderType: input.uploader.type,
            uploaderId:
              input.uploader.type === "user" ? input.uploader.userId : (input.uploader.runnerTokenId ?? null),
            gatewayId: input.uploader.type === "bridge" ? (input.uploader.gatewayId ?? null) : null,
            kind: s.kind,
            // macOS 는 한글 파일 이름을 NFD 로 보낸다 — NFC 검색어로 찾히게 저장 경계에서 NFC 로(옛 행은 sqlite-import/nfc-backfill)
            name: sanitizeAttachmentName((input.nameHint ?? fallback).normalize("NFC")),
            mime: s.mime,
            size: input.bytes.length,
            width: s.width ?? null,
            height: s.height ?? null,
            sha256: sha,
            messageId: null,
            createdAt: (deps.now ?? (() => new Date()))(),
          })
          .returning(),
      ),
    );
  });
  return toAttachment(row);
}

async function rowsInOrder(tx: DbOrTx, ids: string[]): Promise<Map<string, Row>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.select().from(attachments).where(inArray(attachments.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}

export async function claimUserAttachments(
  tx: DbOrTx,
  input: { ids: string[]; channelId: string; userId: string },
): Promise<Attachment[]> {
  if (new Set(input.ids).size !== input.ids.length)
    throw apiError("VALIDATION", "같은 첨부를 두 번 추가했습니다");
  const byId = await rowsInOrder(tx, input.ids);
  return input.ids.map((id) => {
    const r = byId.get(id);
    if (
      !r ||
      r.uploaderType !== "user" ||
      r.uploaderId !== input.userId ||
      r.channelId !== input.channelId ||
      r.messageId !== null
    )
      throw apiError("VALIDATION", "사용할 수 없는 첨부입니다", { attachmentId: id });
    return toAttachment(r);
  });
}

/**
 * 정본을 낸 쪽 — OpenClaw 면 그 Gateway, 러너면 그 러너 토큰. 그쪽이 올린 첨부만 묶는다(멀티 Gateway 스펙 「브리지 첨부 범위」 절·러너 판정 R5).
 * 러너 쪽을 「gateway_id 가 빈 행」으로 가르지 않는다 — Gateway 를 지우면 그 Gateway 가 올린 행도 비어 러너 정본에 묶이게 된다
 */
export type UploadedBy = { gatewayId: string } | { runnerTokenId: string };

/**
 * 에이전트 정본에 묶을 첨부를 고른다 — 같은 채널·미묶음·에이전트 쪽(bridge)이 올린 것 가운데 by 가 올린 것만. by 가 없으면(정본이
 * 아닌 스냅숏 답) 아무것도 묶지 않는다
 */
export async function claimBridgeAttachments(
  tx: DbOrTx,
  input: { ids: string[]; channelId: string; by: UploadedBy | undefined },
): Promise<{ accepted: Attachment[]; dropped: string[] }> {
  const { by } = input;
  const uploadedByOwner = (r: Row) =>
    by !== undefined &&
    ("gatewayId" in by
      ? r.gatewayId === by.gatewayId
      : r.gatewayId === null && r.uploaderId === by.runnerTokenId);
  const byId = await rowsInOrder(tx, input.ids);
  const accepted: Attachment[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  for (const id of input.ids) {
    const r = byId.get(id);
    if (
      !r ||
      seen.has(id) ||
      r.uploaderType !== "bridge" ||
      !uploadedByOwner(r) ||
      r.channelId !== input.channelId ||
      r.messageId !== null
    ) {
      dropped.push(id);
      continue;
    }
    seen.add(id);
    accepted.push(toAttachment(r));
  }
  return { accepted, dropped };
}

export async function markBound(tx: DbOrTx, ids: string[], messageId: string): Promise<void> {
  if (ids.length === 0) return;
  await tx.update(attachments).set({ messageId }).where(inArray(attachments.id, ids));
}

export async function findReadable(
  deps: AttachmentDeps,
  id: string,
  viewer: { type: "user"; userId: string; workspaceId: string } | BridgeViewer | RunnerViewer,
): Promise<{ attachment: Attachment; sha: string } | undefined> {
  const row = await one(deps.db.select().from(attachments).where(eq(attachments.id, id)));
  if (!row) return undefined;
  const ok =
    viewer.type === "runner"
      ? (row.uploaderType === "bridge" && row.uploaderId === viewer.tokenId) || viewer.mayRead(row.id)
      : viewer.type === "bridge"
        ? (row.uploaderType === "bridge" && row.gatewayId === viewer.gatewayId) ||
          (row.messageId !== null && (await triggersOpenRun(deps.db, row.messageId, viewer.gatewayId)))
        : row.messageId === null
          ? row.uploaderType === "user" && row.uploaderId === viewer.userId
          : await readableBy(
              deps.db,
              await getChannel(deps.db, row.channelId, viewer.workspaceId),
              viewer.userId,
            );
  return ok ? { attachment: toAttachment(row), sha: row.sha256 } : undefined;
}

/** 그 메시지에 묶인 첨부 — 읽어도 되는지는 부르는 쪽이 먼저 본다 */
export async function attachmentOfMessage(
  db: DbOrTx,
  messageId: string,
  id: string,
): Promise<{ attachment: Attachment; sha: string } | undefined> {
  const row = await one(
    db
      .select()
      .from(attachments)
      .where(and(eq(attachments.id, id), eq(attachments.messageId, messageId))),
  );
  return row && { attachment: toAttachment(row), sha: row.sha256 };
}

/** 묶인 첨부는 그 메시지의 채널을 읽을 수 있는 사람만 — 남의 DM 의 첨부는 없는 id 와 같은 404(auth/channel-access.ts) */
async function readableBy(
  db: DbOrTx,
  channel: { id: string; kind: string; dmOwnerId: string | null } | undefined,
  userId: string,
): Promise<boolean> {
  return channel !== undefined && (await canReadChannel(db, { userId }, channel));
}

/** 그 메시지를 트리거로 그 연결에서 열린 런이 있는가 — 런의 연결은 맡을 때 정해져 플러그인이 deliver 를 받기 전에 있다 */
async function triggersOpenRun(db: DbOrTx, messageId: string, connectionId: string): Promise<boolean> {
  return (
    (await one(
      db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.connectionId, connectionId),
            eq(runs.triggerMessageId, messageId),
            notInArray(runs.status, [...TERMINAL_STATUSES]),
          ),
        ),
    )) !== undefined
  );
}

async function countRows(db: Db, sha: string): Promise<number> {
  return (
    (
      await one(
        db
          .select({ n: sql<number>`count(*)::int` })
          .from(attachments)
          .where(eq(attachments.sha256, sha)),
      )
    )?.n ?? 0
  );
}

export type SweepResult = { rows: number; blobs: number };

/**
 * 오래된 미묶음 행을 지우고, 그 행들이 가리키던 블롭을 (다른 행이 없으면) 그 자리에서 지운다. fullScan 이면(기본) 저장소를 훑어
 * 어느 행도 안 가리키는 블롭도 지운다 — 채널 cascade·insert 실패·쓰기와 넣기 사이 프로세스 죽음이 남긴 것(스펙 4.7). 훑기에서 로컬은
 * 블롭을 바로, `.tmp` 는 STALE_TMP_MS 넘은 것만, S3 는 ORPHAN_MIN_AGE_MS 넘은 객체만 지운다(올리는 중인 것 보호, S3 스펙 S6).
 * 지우기는 sha 잠금 안에서만
 */
export async function sweepAttachments(
  deps: AttachmentDeps,
  opts: { unboundTtlMs?: number; fullScan?: boolean } = {},
): Promise<SweepResult> {
  const now = (deps.now ?? (() => new Date()))();
  const locks = deps.locks ?? defaultBlobLocks;
  const { store } = deps;
  const cutoff = new Date(now.getTime() - (opts.unboundTtlMs ?? UNBOUND_TTL_MS));
  const stale = await deps.db.section(async () =>
    deps.db
      .delete(attachments)
      .where(and(isNull(attachments.messageId), lt(attachments.createdAt, cutoff)))
      .returning({ sha: attachments.sha256 }),
  );
  let blobs = 0;
  const removeIfUnused = (sha: string) =>
    locks.run(sha, async () => {
      if ((await deps.db.section(() => countRows(deps.db, sha))) > 0) return;
      await store.remove(sha);
      blobs++;
    });
  for (const sha of new Set(stale.map((r) => r.sha))) await removeIfUnused(sha);
  if (opts.fullScan !== false) {
    for await (const entry of store.list()) {
      const age = now.getTime() - entry.modifiedAt.getTime();
      if (entry.temp) {
        if (age > STALE_TMP_MS) await locks.run(entry.sha, () => store.removeTemp(entry.key));
        continue;
      }
      if (store.kind === "s3" && age <= ORPHAN_MIN_AGE_MS) continue;
      await removeIfUnused(entry.sha);
    }
  }
  return { rows: stale.length, blobs };
}

/**
 * 주기 정리 한 회 — 로컬은 매 회 fullScan, S3 는 FULL_SCAN_INTERVAL_MS 에 한 번만(버킷 목록은 돈·시간이 든다, S3 스펙 S6).
 * 마지막 훑은 시각은 메모리라 재시작하면 첫 회가 다시 훑는다(스펙 5장이 받아들인 것). 훑기가 실패하면 다음 회에 다시 훑는다
 */
export function createAttachmentSweep(deps: AttachmentDeps): () => Promise<SweepResult> {
  let lastFullScan: number | undefined;
  return async () => {
    const at = (deps.now ?? (() => new Date()))().getTime();
    const fullScan =
      deps.store.kind === "fs" || lastFullScan === undefined || at - lastFullScan >= FULL_SCAN_INTERVAL_MS;
    const result = await sweepAttachments(deps, { fullScan });
    if (fullScan) lastFullScan = at;
    return result;
  };
}
