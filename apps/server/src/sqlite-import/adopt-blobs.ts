import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { attachments } from "../db/schema";
import type { Db } from "../db/client";
import type { Logger } from "../logger";
import type { BlobStore } from "../modules/attachments/blob-store";
import { startAttachmentSweeper } from "../periodic";
import { markerOf } from "./import";

/** 실패하면(S3 가 잠시 답하지 않음) 다시 해 보는 간격 */
const RETRY_MS = 10 * 60_000;

/**
 * 0.3.0 앞의 S3 첨부를 조직의 자리로 복사한다. 끝날 때까지는 저장소가 옛 자리에서 읽으므로 뜨는 것을 막지 않는다. 다 하면 옮긴 표지에
 * 적어 다음부터 하지 않는다. 옮긴 적이 없는 설치에는 표지가 없어 아무것도 하지 않는다
 */
export function startAdoptingBlobs(opts: {
  db: Db;
  store: BlobStore;
  sqliteFile: string;
  logger: Logger;
  retryMs?: number;
}): { close(): Promise<void> } {
  const { db, store, logger } = opts;
  const marker = markerOf(opts.sqliteFile);
  const stop = new AbortController();
  let done = store.adopt === undefined || !existsSync(marker) || "blobsCopiedAt" in readMarker(marker);
  const runner = startAttachmentSweeper(async () => {
    if (done) return;
    try {
      const rows = await db.section(() => db.selectDistinct({ sha: attachments.sha256 }).from(attachments));
      const result = await store.adopt?.(
        rows.map((r) => r.sha),
        stop.signal,
      );
      writeFileSync(
        marker,
        `${JSON.stringify({ ...readMarker(marker), blobsCopiedAt: new Date().toISOString() }, null, 2)}\n`,
      );
      done = true;
      logger.info(
        { copied: result?.copied, missing: result?.missing.length },
        "attachments copied to their new place",
      );
    } catch (err) {
      if (!stop.signal.aborted) logger.error({ err }, "copying attachments failed, will retry");
    }
  }, opts.retryMs ?? RETRY_MS);
  return {
    close() {
      stop.abort();
      return runner.close();
    },
  };
}

const readMarker = (file: string): object => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as object;
  } catch {
    return {};
  }
};
