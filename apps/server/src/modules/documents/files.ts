import type { Db } from "../../db/client";
import { eq, or, sql } from "drizzle-orm";
import { one } from "../../db/client";
import { documentVersions } from "../../db/schema";
import type { BlobStore } from "../attachments/blob-store";
import { type BlobLocks, sha256Of } from "../attachments/store";

/**
 * 문서의 원문과 정리한 결과 — 내용의 해시로 한 번만 둔다. 쓰기(파일 두 개 + 행)와 지우기(행이 없음을 확인 + 파일)가 한 잠금을 지난다.
 * 해시마다 잠그지 않는 것은 한 번에 둘을 쓰기 때문이다 — 서로의 것을 기다리며 멈출 수 있다
 */
export type DocumentFiles = {
  /** 두 파일을 쓰고 행을 넣는다. `save` 가 던지면 이번에 남은 파일을 치운다 */
  write<T>(contents: string[], save: (shas: string[]) => Promise<T>): Promise<T>;
  /** 저장한 글. 없으면 undefined */
  read(sha: string): Promise<string | undefined>;
  /** 행이 하나도 가리키지 않는 것만 지운다 */
  removeUnused(shas: Iterable<string>): Promise<number>;
  /** 행이 없는 파일을 훑어 지운다 — 쓰기와 저장 사이에 서버가 죽었거나 대화와 함께 행이 사라진 것 */
  sweep(): Promise<number>;
};

const LOCK = "documents";
/** 이보다 새 파일은 지우지 않는다 — 잠금 밖의 까닭(다른 서버가 함께 돈 잠깐, 시계 차이)까지 넉넉히 */
export const DOCUMENT_ORPHAN_MIN_AGE_MS = 24 * 3600_000;
export const DOCUMENT_SWEEP_INTERVAL_MS = 24 * 3600_000;

export function createDocumentFiles(deps: {
  db: Db;
  store: BlobStore;
  locks: BlobLocks;
  now?: () => Date;
}): DocumentFiles {
  const { db, store, locks } = deps;
  const used = async (sha: string): Promise<boolean> =>
    ((
      await db.section(() =>
        one(
          db
            .select({ n: sql<number>`count(*)::int` })
            .from(documentVersions)
            .where(or(eq(documentVersions.sourceSha256, sha), eq(documentVersions.cleanSha256, sha))),
        ),
      )
    )?.n ?? 1) > 0;
  const removeIfUnused = async (sha: string): Promise<number> => {
    if (await used(sha)) return 0;
    await store.remove(sha);
    return 1;
  };
  const removeAll = async (shas: Iterable<string>): Promise<number> => {
    let n = 0;
    for (const sha of new Set(shas)) n += await removeIfUnused(sha);
    return n;
  };
  return {
    write: (contents, save) =>
      locks.run(LOCK, async () => {
        const files = contents.map((c) => {
          const bytes = Buffer.from(c, "utf8");
          return { sha: sha256Of(bytes), bytes };
        });
        const shas = files.map((f) => f.sha);
        try {
          for (const f of files) await store.put(f.sha, f.bytes);
          return await save(shas);
        } catch (err) {
          // 치우다 실패해도 원래 오류를 낸다 — 남은 것은 훑기가 치운다
          await removeAll(shas).catch(() => 0);
          throw err;
        }
      }),
    async read(sha) {
      const opened = await store.open(sha);
      if (!opened) return undefined;
      const chunks: Buffer[] = [];
      for await (const chunk of opened.stream) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    removeUnused: (shas) => locks.run(LOCK, () => removeAll(shas)),
    async sweep() {
      const now = (deps.now ?? (() => new Date()))().getTime();
      let n = 0;
      for await (const entry of store.list()) {
        if (now - entry.modifiedAt.getTime() <= DOCUMENT_ORPHAN_MIN_AGE_MS) continue;
        if (entry.temp) await store.removeTemp(entry.key);
        else n += await locks.run(LOCK, () => removeIfUnused(entry.sha));
      }
      return n;
    },
  };
}
