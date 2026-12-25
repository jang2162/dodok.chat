import { and, isNotNull, isNull, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable, SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import { apiError } from "../http/errors";
import type { DbOrTx } from "./client";

// 「목록에서 지우기」(비활성 항목 숨김 스펙 4.2·4.3) — 비활성 행에만 hidden_at 을 쓴다. 행·기록은 남는다. 범위(scope)는 그 자원의
// 워크스페이스·부모·권한까지 거른 WHERE 이고, 비활성 칸(inactive)은 그 자원의 보관·비활성·닫힘·폐기 시각이다

type Hideable = SQLiteTable & { hiddenAt: SQLiteColumn };

/** 활성 행에 부르면 — 지우기는 비활성 항목에만 있다 */
export const HIDE_ACTIVE_MESSAGE = "활성 항목은 목록에서 지울 수 없습니다";

/**
 * 한 건 — 범위에 없으면 NOT_FOUND, 비활성이 아니면 409 CONFLICT. 이미 숨겼으면 그대로(처음 시각을 지킨다). 같은 동기 구간에서 읽고 쓴다 —
 * 그 사이 되살아나는 요청이 끼지 않는다
 */
export async function hideInactiveRow<T extends Hideable>(
  db: DbOrTx,
  table: T,
  inactive: SQLiteColumn,
  scope: SQL,
  notFound: string,
  now = new Date(),
): Promise<void> {
  const row = await db
    .select({ inactiveAt: inactive })
    .from(table as SQLiteTable)
    .where(scope)
    .get();
  if (!row) throw apiError("NOT_FOUND", notFound);
  if (row.inactiveAt === null) throw apiError("CONFLICT", HIDE_ACTIVE_MESSAGE);
  await db
    .update(table)
    .set({ hiddenAt: now } as SQLiteUpdateSetSource<T>)
    .where(and(scope, isNotNull(inactive), isNull(table.hiddenAt)))
    .run();
}

/** 묶음 — 그 순간 비활성인 행만 한 UPDATE 로 숨기고 수를 돌려준다(활성·이미 숨긴 행은 세지 않는다) */
export async function hideAllInactive<T extends Hideable>(
  db: DbOrTx,
  table: T,
  inactive: SQLiteColumn,
  scope: SQL,
  now = new Date(),
): Promise<number> {
  return (
    await db
      .update(table)
      .set({ hiddenAt: now } as SQLiteUpdateSetSource<T>)
      .where(and(scope, isNotNull(inactive), isNull(table.hiddenAt)))
      .run()
  ).changes;
}
