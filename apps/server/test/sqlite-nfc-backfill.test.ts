/**
 * 첨부 이름 NFC 백필(sqlite-import/nfc-backfill) — NFD 로 저장된 옛 첨부 행과 그 메시지의 attachments_json 을 NFC 로 고쳐 NFC 검색어로 찾히게 한다.
 * openSqlite 가 옛 마이그레이션 뒤에 부르고, 고칠 행이 없으면 아무것도 쓰지 않는다
 */
import { type Attachment } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite, type SqliteDb } from "../src/sqlite-import/open";
import { backfillNfcAttachmentNames } from "../src/sqlite-import/nfc-backfill";
import {
  attachments,
  channels,
  conversations,
  messages,
  users,
  workspaces,
} from "../src/sqlite-import/schema.sqlite";

const NFC_NAME = "회의록.pdf";
const NFD_NAME = NFC_NAME.normalize("NFD");

/** 저장 경계가 NFC 로 바꾸기 전에 저장된 꼴 — 첨부 행과 메시지 attachments_json 모두 NFD. 묶이지 않은 NFD 첨부 하나도 */
async function seedNfd(db: SqliteDb) {
  const now = new Date();
  const workspaceId = uuid();
  const userId = uuid();
  const channel = { id: uuid() };
  const message = { id: uuid() };
  db.insert(workspaces).values({ id: workspaceId, name: "w", createdAt: now }).run();
  db.insert(users)
    .values({
      id: userId,
      workspaceId,
      handle: "owner",
      displayName: "owner",
      authProvider: "local",
      createdAt: now,
    })
    .run();
  db.insert(channels)
    .values({
      id: channel.id,
      workspaceId,
      name: "general",
      relayPolicy: { maxRelayTurns: 4, allowPairs: "all" },
      visibility: "public",
      createdBy: userId,
      createdAt: now,
    })
    .run();
  db.insert(conversations)
    .values({
      id: channel.id,
      channelId: channel.id,
      title: "t",
      titleSource: "auto",
      createdByType: "user",
      createdById: userId,
      createdAt: now,
    })
    .run();
  db.insert(messages)
    .values({
      id: message.id,
      channelId: channel.id,
      conversationId: channel.id,
      seq: 1,
      kind: "normal",
      authorType: "user",
      authorId: userId,
      bodyMd: "파일 올림",
      mentions: { agents: [], users: [] },
      createdAt: now,
    })
    .run();
  const row = (messageId: string | null) => ({
    id: uuid(),
    channelId: channel.id,
    uploaderType: "user",
    uploaderId: userId,
    kind: "file",
    name: NFD_NAME,
    mime: "application/pdf",
    size: 10,
    sha256: "0".repeat(64),
    messageId,
    createdAt: new Date(),
  });
  const bound = row(message.id);
  const unbound = row(null);
  const ascii = { ...row(message.id), name: "plain.pdf" };
  await db.insert(attachments).values([bound, unbound, ascii]).run();
  const json = (r: typeof bound): Attachment => ({
    id: r.id,
    kind: "file",
    url: `artifact://${r.id}`,
    name: r.name,
    mime: r.mime,
    size: r.size,
  });
  await db
    .update(messages)
    .set({ attachments: [json(bound), json(ascii)] })
    .where(eq(messages.id, message.id))
    .run();
  /** 옛 서버의 검색 색인 */
  const search = async (q: string) =>
    db.$client
      .prepare(
        "SELECT m.id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ?",
      )
      .all(`"${q}"`)
      .map((r) => (r as { id: string }).id);
  return { message, bound, unbound, ascii, search };
}

const nameOf = (db: SqliteDb, id: string) =>
  db.select().from(attachments).where(eq(attachments.id, id)).get()?.name;
const jsonNames = (db: SqliteDb, messageId: string) =>
  db
    .select()
    .from(messages)
    .where(eq(messages.id, messageId))
    .get()
    ?.attachments.map((a) => a.name);

describe("첨부 이름 NFC 백필", () => {
  it("NFD 행을 고친다 — 첨부 행·attachments_json 이 NFC 가 되고 NFC 검색어로 찾힌다, 다시 돌리면 0", async () => {
    const db = openSqlite(":memory:");
    const t = await seedNfd(db);
    expect(await t.search("회의록")).toEqual([]);

    expect(backfillNfcAttachmentNames(db)).toBe(2);
    expect(nameOf(db, t.bound.id)).toBe(NFC_NAME);
    expect(nameOf(db, t.unbound.id)).toBe(NFC_NAME);
    expect(nameOf(db, t.ascii.id)).toBe("plain.pdf");
    expect(jsonNames(db, t.message.id)).toEqual([NFC_NAME, "plain.pdf"]);
    expect(await t.search("회의록")).toEqual([t.message.id]);

    expect(backfillNfcAttachmentNames(db)).toBe(0);
  });

  describe("파일 DB — openSqlite 가 옛 마이그레이션 뒤에 돌린다", () => {
    let dir: string | undefined;
    afterEach(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    it("NFD 행을 넣고 닫은 DB 를 다시 열면 고쳐져 있다", async () => {
      dir = mkdtempSync(join(tmpdir(), "dodok-nfc-"));
      const file = join(dir, "dodok.sqlite");
      const first = openSqlite(file);
      const t = await seedNfd(first);
      expect(await t.search("회의록")).toEqual([]);
      first.$client.close();

      const second = openSqlite(file);
      expect(nameOf(second, t.bound.id)).toBe(NFC_NAME);
      expect(jsonNames(second, t.message.id)).toEqual([NFC_NAME, "plain.pdf"]);
      expect(backfillNfcAttachmentNames(second)).toBe(0);
      second.$client.close();
    });
  });
});
