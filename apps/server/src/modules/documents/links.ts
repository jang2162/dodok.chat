import { isPlainChannel } from "../../auth/channel-access";
import type { DocumentLink, DocumentLinkDays, DocumentLinkState } from "@dodok/shared";
import { and, eq, gt, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { type Db, type DbOrTx, one } from "../../db/client";
import { channels, documentLinks, documents, documentVersions, memberships } from "../../db/schema";
import { apiError } from "../../http/errors";
import type { OpsService } from "../ops/service";
import { getOpsSettings } from "../ops/settings";
import { type DocumentViewer, mayManage, readableRow } from "./service";

/**
 * 링크로 공개(문서 스펙 6.5). 문서 하나에 주소 하나, 주소는 버전 하나에 묶인다. 주소의 비밀은 해시로 찾고, 켤 수 있는 사람에게 다시 보여 줄
 * 값만 암호문으로 둔다. 지금 열리는지는 저장하지 않고 볼 때마다 정한다 — 보관을 풀면 남은 기간 동안 다시 열린다
 */
const DAY_MS = 24 * 3600_000;
const TOKEN = /^[A-Za-z0-9_-]{32}$/;
const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");
export const publicPath = (token: string): string => `/p/${token}`;

/** `documents` 와 `channels` 를 이은 질의에서 — 이 공개가 지금 열리는가. 켠 사람이 비활성이면 멈춘다 */
const liveSql = (now: Date): SQL =>
  and(
    gt(documentLinks.expiresAt, now),
    isNull(channels.archivedAt),
    isNull(channels.hiddenAt),
    sql`EXISTS (SELECT 1 FROM ${memberships} WHERE ${memberships.userId} = ${documentLinks.createdBy} AND ${memberships.deactivatedAt} IS NULL)`,
  )!;

const live = (db: DbOrTx, now: Date, ...where: SQL[]) =>
  db
    .select({
      documentId: documentLinks.documentId,
      version: documentLinks.version,
      token: documentLinks.token,
      expiresAt: documentLinks.expiresAt,
    })
    .from(documentLinks)
    .innerJoin(documents, eq(documents.id, documentLinks.documentId))
    .innerJoin(channels, eq(channels.id, documents.channelId))
    .where(and(liveSql(now), ...where));

/** 준 문서 가운데 지금 공개 중인 것 */
export async function sharedAmong(db: DbOrTx, ids: string[], now: Date): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set();
  return new Set((await live(db, now, inArray(documentLinks.documentId, ids))).map((r) => r.documentId));
}

const publicOn = async (db: DbOrTx, workspaceId: string): Promise<boolean> =>
  (await getOpsSettings(db, workspaceId)).publicDocuments;

/** 문서 상세에 붙는 공개의 사정 — 주소는 켤 수 있는 사람에게만 준다 */
export async function linkOf(
  db: DbOrTx,
  viewer: DocumentViewer,
  doc: { id: string; requestedBy: string | null; archivedAt: Date | null },
  now: Date,
): Promise<{ link?: DocumentLink; linkState: DocumentLinkState }> {
  const row = await one(live(db, now, eq(documentLinks.documentId, doc.id)));
  const manage = mayManage(viewer, doc.requestedBy);
  const linkState: DocumentLinkState = !manage
    ? "not_allowed"
    : doc.archivedAt !== null
      ? "archived"
      : (await publicOn(db, viewer.workspaceId))
        ? "available"
        : "off";
  return {
    linkState,
    ...(row === undefined
      ? {}
      : {
          link: {
            version: row.version,
            expiresAt: row.expiresAt.toISOString(),
            // 키를 잃어 풀지 못하면 빈 글자다 — 주소 없이 알리고, 다시 공개하면 새로 생긴다
            ...(manage && row.token !== "" ? { path: publicPath(row.token) } : {}),
          },
        }),
  };
}

export type LinkDeps = { db: Db; ops: Pick<OpsService, "record">; now?: () => Date };

const REFUSED: Record<Exclude<DocumentLinkState, "available">, () => Error> = {
  not_allowed: () => apiError("FORBIDDEN", "문서를 요청한 사람과 관리자만 공개할 수 있습니다"),
  archived: () => apiError("CONFLICT", "보관한 채널의 문서는 공개할 수 없습니다"),
  off: () => apiError("FORBIDDEN", "관리자가 운영 설정에서 문서 공개를 허용해야 합니다"),
};

/**
 * 공개를 켜거나 버전을 바꾼다. `days` 를 주면 새 주소이고, 없으면 지금 주소와 기간을 그대로 두고 버전만 바꾼다. 에이전트가 부르는 길은 없다 —
 * 세션이 있는 사람의 REST 뿐이다
 */
export async function shareDocument(
  deps: LinkDeps,
  viewer: DocumentViewer,
  id: string,
  input: { version: number; days?: DocumentLinkDays | undefined },
): Promise<void> {
  const { db } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const doc = await db.tx(async () => {
    const doc = await readableRow(db, viewer, id);
    const { link, linkState } = await linkOf(db, viewer, doc, now);
    if (linkState !== "available") throw REFUSED[linkState]();
    const version = await one(
      db
        .select({ version: documentVersions.version })
        .from(documentVersions)
        .where(and(eq(documentVersions.documentId, id), eq(documentVersions.version, input.version))),
    );
    if (!version) throw apiError("NOT_FOUND", "이 버전을 찾을 수 없습니다");
    if (input.days === undefined) {
      if (!link) throw apiError("CONFLICT", "공개가 이미 끝났습니다. 다시 공개하세요");
      await db.update(documentLinks).set({ version: input.version }).where(eq(documentLinks.documentId, id));
      return doc;
    }
    const token = randomBytes(24).toString("base64url");
    await db.delete(documentLinks).where(eq(documentLinks.documentId, id));
    await db.insert(documentLinks).values({
      documentId: id,
      version: input.version,
      tokenHash: hashOf(token),
      token,
      createdBy: viewer.userId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + input.days * DAY_MS),
    });
    return doc;
  });
  await record(deps, viewer, "share_document", doc, input);
}

/** 공개를 멈춘다. 공개 중이 아니어도 된다. 설정이 꺼졌거나 보관한 채널이어도 멈출 수 있다 */
export async function unshareDocument(deps: LinkDeps, viewer: DocumentViewer, id: string): Promise<void> {
  const { db } = deps;
  const done = await db.tx(async () => {
    const doc = await readableRow(db, viewer, id);
    if (!mayManage(viewer, doc.requestedBy)) throw REFUSED.not_allowed();
    const gone = await db
      .delete(documentLinks)
      .where(eq(documentLinks.documentId, id))
      .returning({ id: documentLinks.documentId });
    return gone.length > 0 ? doc : undefined;
  });
  if (done) await record(deps, viewer, "unshare_document", done);
}

/** 새 종류를 만들지 않는다 — 0.3.0 은 모르는 종류가 한 줄이라도 있으면 운영 화면의 목록을 500 으로 답한다 */
async function record(
  deps: LinkDeps,
  viewer: DocumentViewer,
  tool: string,
  doc: { id: string; channelKind: string },
  what: { version?: number; days?: number | undefined } = {},
): Promise<void> {
  // DM 의 것이면 어느 문서인지 싣지 않는다 — 운영 이벤트는 그 DM 을 못 읽는 관리자도 본다
  const documentId = isPlainChannel({ kind: doc.channelKind }) ? doc.id : null;
  await deps.ops.record({
    kind: "control_change",
    // 문서마다 한 줄 — 사람으로만 묶으면 여러 문서를 공개한 것이 한 줄로 뭉쳐 어느 것인지 사라진다
    key: `control:${tool}:${viewer.userId}${documentId === null ? "" : `:${documentId}`}`,
    severity: "info",
    detail: {
      tool,
      userId: viewer.userId,
      documentId,
      ...(what.version === undefined ? {} : { version: what.version }),
      ...(what.days === undefined ? {} : { days: what.days }),
    },
  });
}

/** 비활성이 된 사람이 켠 것과 그 사람이 요청한 문서의 공개를 지운다. 다시 활성화해도 살아나지 않는다 — 관리자가 새로 켠다 */
export const removeLinksOfUser = async (tx: DbOrTx, userId: string): Promise<void> => {
  await tx
    .delete(documentLinks)
    .where(
      or(
        eq(documentLinks.createdBy, userId),
        inArray(
          documentLinks.documentId,
          tx.select({ id: documents.id }).from(documents).where(eq(documents.requestedBy, userId)),
        ),
      ),
    );
};

/** 그 채널의 문서 가운데 지금 공개 중인 수 */
export const sharedInChannel = async (db: DbOrTx, channelId: string, now: Date): Promise<number> =>
  (await live(db, now, eq(documents.channelId, channelId))).length;

/** 비공개로 바꾼 채널 — 다시 공개로 바꿔도 옛 주소는 열리지 않는다 */
export const removeLinksOfChannel = async (tx: DbOrTx, channelId: string): Promise<void> => {
  await tx
    .delete(documentLinks)
    .where(
      inArray(
        documentLinks.documentId,
        tx.select({ id: documents.id }).from(documents).where(eq(documents.channelId, channelId)),
      ),
    );
};

/** 워크스페이스에서 공개를 허용하지 않게 됐다 — 다시 허용해도 옛 주소는 열리지 않는다 */
export const removeAllLinks = async (tx: DbOrTx, workspaceId: string): Promise<void> => {
  await tx.delete(documentLinks).where(eq(documentLinks.workspaceId, workspaceId));
};

export type PublicDocument = {
  version: typeof documentVersions.$inferSelect;
  expiresAt: Date;
  timeZone: string;
};

/** 주소로 연 문서. 열 수 없는 까닭은 가리지 않는다 — 모두 undefined 다 */
export async function publicDocument(
  db: DbOrTx,
  workspaceId: string,
  token: string,
  now: Date,
): Promise<PublicDocument | undefined> {
  if (!TOKEN.test(token)) return undefined;
  const link = await one(live(db, now, eq(documentLinks.tokenHash, hashOf(token))));
  if (!link) return undefined;
  const settings = await getOpsSettings(db, workspaceId);
  if (!settings.publicDocuments) return undefined;
  const version = await one(
    db
      .select()
      .from(documentVersions)
      .where(
        and(eq(documentVersions.documentId, link.documentId), eq(documentVersions.version, link.version)),
      ),
  );
  return version && { version, expiresAt: link.expiresAt, timeZone: settings.timeZone };
}
