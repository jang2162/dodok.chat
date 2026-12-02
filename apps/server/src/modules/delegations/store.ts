import { DelegationStatus } from "@dodok/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "../../db/client";
import { delegationMembers, delegations } from "../../db/schema.sqlite";
import { apiError } from "../../http/errors";
import { parseStored } from "../../http/validate";

type DelegationRow = typeof delegations.$inferSelect;
type MemberRow = typeof delegationMembers.$inferSelect;

/** 위임 하나(위임 모아 받기 스펙 「위임과 구성원」) — id 는 위임 글 M 의 id */
export type Delegation = {
  id: string;
  channelId: string;
  conversationId: string;
  threadRootId: string | null;
  delegatorAgentId: string;
  delegatorRunId: string;
  status: DelegationStatus;
  deadlineAt: Date;
  timedOut: boolean;
  wakeRunId: string | null;
  resultText: string | null;
  createdAt: Date;
  closedAt: Date | null;
};

/** 구성원 칸 — runId 가 없으면 처음부터 막힘(blockedReason) */
export type DelegationMember = {
  delegationId: string;
  position: number;
  agentId: string;
  runId: string | null;
  blockedReason: string | null;
};

export type NewDelegation = Pick<
  Delegation,
  | "id"
  | "channelId"
  | "conversationId"
  | "threadRootId"
  | "delegatorAgentId"
  | "delegatorRunId"
  | "deadlineAt"
  | "createdAt"
>;
export type NewMember = Omit<DelegationMember, "delegationId">;

const StoredStatus = z.object({ status: DelegationStatus });

export const OPEN_DELEGATION_STATUSES: readonly DelegationStatus[] = ["gathering", "summarizing"];

function rowToDelegation(row: DelegationRow): Delegation {
  return {
    id: row.id,
    channelId: row.channelId,
    conversationId: row.conversationId,
    threadRootId: row.threadRootId,
    delegatorAgentId: row.delegatorAgentId,
    delegatorRunId: row.delegatorRunId,
    status: parseStored(StoredStatus, { status: row.status }, "delegation").status,
    deadlineAt: row.deadlineAt,
    timedOut: row.timedOut,
    wakeRunId: row.wakeRunId,
    resultText: row.resultText,
    createdAt: row.createdAt,
    closedAt: row.closedAt,
  };
}

function rowToMember(row: MemberRow): DelegationMember {
  return {
    delegationId: row.delegationId,
    position: row.position,
    agentId: row.agentId,
    runId: row.runId,
    blockedReason: row.blockedReason,
  };
}

export function insertDelegation(db: DbOrTx, d: NewDelegation, members: NewMember[]): Delegation {
  const row = db
    .insert(delegations)
    .values({ ...d, status: "gathering", timedOut: false })
    .returning()
    .get();
  if (members.length > 0) {
    db.insert(delegationMembers)
      .values(members.map((m) => ({ ...m, delegationId: d.id })))
      .run();
  }
  return rowToDelegation(row);
}

export function getDelegation(db: DbOrTx, id: string): Delegation | undefined {
  const row = db.select().from(delegations).where(eq(delegations.id, id)).get();
  return row ? rowToDelegation(row) : undefined;
}

export function listMembers(db: DbOrTx, id: string): DelegationMember[] {
  return db
    .select()
    .from(delegationMembers)
    .where(eq(delegationMembers.delegationId, id))
    .orderBy(asc(delegationMembers.position))
    .all()
    .map(rowToMember);
}

/** 열린(gathering·summarizing) 위임 — 대화로 거를 수 있다 */
export function listOpenDelegations(db: DbOrTx, filter: { conversationId?: string } = {}): Delegation[] {
  const open = inArray(delegations.status, [...OPEN_DELEGATION_STATUSES]);
  return db
    .select()
    .from(delegations)
    .where(filter.conversationId ? and(open, eq(delegations.conversationId, filter.conversationId)) : open)
    .orderBy(asc(delegations.createdAt), asc(delegations.id))
    .all()
    .map(rowToDelegation);
}

/** 이 런이 구성원 칸에 든 위임(닫힌 것 포함) */
export function delegationsOfMemberRun(db: DbOrTx, runId: string): Delegation[] {
  return db
    .select({ d: delegations })
    .from(delegationMembers)
    .innerJoin(delegations, eq(delegations.id, delegationMembers.delegationId))
    .where(eq(delegationMembers.runId, runId))
    .orderBy(asc(delegations.createdAt), asc(delegations.id))
    .all()
    .map((r) => rowToDelegation(r.d));
}

/** 이 런(위임자 런)이 연 위임(닫힌 것 포함) */
export function delegationsOpenedByRun(db: DbOrTx, runId: string): Delegation[] {
  return db
    .select()
    .from(delegations)
    .where(eq(delegations.delegatorRunId, runId))
    .orderBy(asc(delegations.createdAt), asc(delegations.id))
    .all()
    .map(rowToDelegation);
}

export function delegationByWakeRun(db: DbOrTx, runId: string): Delegation | undefined {
  const row = db.select().from(delegations).where(eq(delegations.wakeRunId, runId)).get();
  return row ? rowToDelegation(row) : undefined;
}

export function updateDelegation(
  db: DbOrTx,
  id: string,
  patch: Partial<Pick<Delegation, "status" | "timedOut" | "wakeRunId" | "resultText" | "closedAt">>,
): Delegation {
  const row = db.update(delegations).set(patch).where(eq(delegations.id, id)).returning().get();
  if (!row) throw apiError("NOT_FOUND", "delegation not found");
  return rowToDelegation(row);
}

/** 다시 실행·이어 가기 — 그 칸을 새 런으로 갈아 끼운다(막힘 사유는 지운다) */
export function replaceMemberRun(db: DbOrTx, delegationId: string, position: number, runId: string): void {
  db.update(delegationMembers)
    .set({ runId, blockedReason: null })
    .where(and(eq(delegationMembers.delegationId, delegationId), eq(delegationMembers.position, position)))
    .run();
}
