import { SUBSESSION_MAX_DEPTH } from "@dodok/shared";
import { and, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { conversations, delegations, runs } from "../../db/schema";
import { TERMINAL_STATUSES } from "../runs/machine";

/**
 * 러너의 백그라운드 작업은 DB 에 없고 메모리에만 있다(runs/background.ts). 상태를 묻는 자리가 많아 인자로 넘기지 않고 조직의 DB 에 달아
 * 둔다. 끊긴 러너의 작업은 거짓이다 — 아직 도는지 모른다
 */
const backgroundWork = new WeakMap<DbOrTx, (conversationId: string) => boolean>();
export function watchBackgroundWork(db: DbOrTx, hasTasks: (conversationId: string) => boolean): void {
  backgroundWork.set(db, hasTasks);
}

export const hasBackgroundWork = (db: DbOrTx, conversationId: string): boolean =>
  backgroundWork.get(db)?.(conversationId) === true;

/**
 * 주어진 대화 가운데 일이 진행 중인 것. 서브세션의 「확인 필요」와 현황판의 「멈춤」이 함께 쓴다 — 따로 재면 한 화면에서 서로 다르게 보인다.
 * 그 대화나 열린 자손에 끝나지 않은 런, 닫기 예약, 정리 런을 넣는 중인 위임, 연결된 러너의 백그라운드 작업이 있으면 진행 중이다.
 * 「결과를 모으는 중」인 위임만으로는 진행 중이 아니다 — 기본 마감이 없어, 맡은 쪽이 멈추면 끝나지 않는다. 닫힌 대화는 진행 중이 아니다.
 * 질의 수는 대화 수와 상관없다
 */
export async function workingConversations(
  db: DbOrTx,
  conversationIds: readonly string[],
): Promise<Set<string>> {
  /** 열린 대화 → 그 결과를 받을 부모(처음 물은 대화면 없다) */
  const parentOf = new Map<string, string | null>();
  const working = new Set<string>();
  const cols = {
    id: conversations.id,
    parentId: conversations.parentConversationId,
    pending: conversations.closePendingRunId,
  };
  let level = conversationIds.length === 0 ? [] : [...new Set(conversationIds)];
  for (let depth = 0; level.length > 0 && depth <= SUBSESSION_MAX_DEPTH; depth++) {
    const rows = await db
      .select(cols)
      .from(conversations)
      .where(
        and(
          inArray(depth === 0 ? conversations.id : conversations.parentConversationId, level),
          isNull(conversations.closedAt),
        ),
      );
    level = [];
    for (const row of rows) {
      if (row.pending !== null) working.add(row.id);
      // 물은 대화끼리 부모와 자식이면 자식 줄에서 부모를 다시 만난다
      if (!parentOf.has(row.id)) level.push(row.id);
      parentOf.set(row.id, row.parentId);
    }
  }
  const ids = [...parentOf.keys()];
  if (ids.length === 0) return working;
  for (const row of await db
    .selectDistinct({ id: runs.conversationId })
    .from(runs)
    .where(and(inArray(runs.conversationId, ids), notInArray(runs.status, [...TERMINAL_STATUSES]))))
    working.add(row.id);
  for (const row of await db
    .selectDistinct({ id: delegations.conversationId })
    .from(delegations)
    .where(
      and(
        inArray(delegations.conversationId, ids),
        eq(delegations.status, "summarizing"),
        isNull(delegations.wakeRunId),
        isNotNull(delegations.resultText),
      ),
    ))
    working.add(row.id);
  const hasTasks = backgroundWork.get(db);
  if (hasTasks) for (const id of ids) if (hasTasks(id)) working.add(id);
  // 자식의 일은 부모의 일이다
  for (const id of working)
    for (let at = parentOf.get(id); at != null && parentOf.has(at) && !working.has(at); at = parentOf.get(at))
      working.add(at);
  const asked = new Set(conversationIds);
  return new Set([...working].filter((id) => asked.has(id)));
}
