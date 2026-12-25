import { DelegationStatus } from "@dodok/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "../../db/client";
import { channels, delegationMembers, delegations } from "../../db/schema.sqlite";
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
  /** null 이면 마감 없음 — 채널 정책에 gatherTimeoutMinutes 가 없다(서브세션 스펙 「시간 초과」) */
  deadlineAt: Date | null;
  timedOut: boolean;
  wakeRunId: string | null;
  resultText: string | null;
  /** 「지금까지로 정리」를 누른 사람 — 없으면 null */
  gatheredBy: string | null;
  createdAt: Date;
  closedAt: Date | null;
};

/** 구성원 칸 — 런(runId)·서브세션(subsessionId)·처음부터 막힘(blockedReason) 가운데 정확히 하나 */
export type DelegationMember = {
  delegationId: string;
  position: number;
  agentId: string;
  runId: string | null;
  subsessionId: string | null;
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
/** 넣을 구성원 칸 — subsessionId 를 빼면 null(런·막힘 칸) */
export type NewMember = Omit<DelegationMember, "delegationId" | "subsessionId"> & {
  subsessionId?: string | null;
};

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
    gatheredBy: row.gatheredBy,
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
    subsessionId: row.subsessionId,
    blockedReason: row.blockedReason,
  };
}

export async function insertDelegation(
  db: DbOrTx,
  d: NewDelegation,
  members: NewMember[],
): Promise<Delegation> {
  // 칸의 종류는 셋 가운데 하나 — 둘이 섞이면 끝남 판정(summary.ts memberSettled)이 어느 쪽을 볼지 모른다. 위임 행보다 먼저 본다
  for (const m of members) {
    const kinds = [m.runId, m.subsessionId ?? null, m.blockedReason].filter((v) => v !== null).length;
    if (kinds !== 1)
      throw new Error(
        `delegation member ${m.position}: runId·subsessionId·blockedReason 가운데 정확히 하나가 있어야 한다`,
      );
  }
  const row = await db
    .insert(delegations)
    .values({ ...d, status: "gathering", timedOut: false })
    .returning()
    .get();
  if (members.length > 0) {
    await db
      .insert(delegationMembers)
      .values(members.map((m) => ({ ...m, subsessionId: m.subsessionId ?? null, delegationId: d.id })))
      .run();
  }
  return rowToDelegation(row);
}

export async function getDelegation(db: DbOrTx, id: string): Promise<Delegation | undefined> {
  const row = await db.select().from(delegations).where(eq(delegations.id, id)).get();
  return row ? rowToDelegation(row) : undefined;
}

export async function listMembers(db: DbOrTx, id: string): Promise<DelegationMember[]> {
  return (
    await db
      .select()
      .from(delegationMembers)
      .where(eq(delegationMembers.delegationId, id))
      .orderBy(asc(delegationMembers.position))
      .all()
  ).map(rowToMember);
}

/** 열린(gathering·summarizing) 위임 — 대화 하나나 워크스페이스 하나의 것 */
export async function listOpenDelegations(
  db: DbOrTx,
  of: { conversationId: string } | { workspaceId: string },
): Promise<Delegation[]> {
  const open = inArray(delegations.status, [...OPEN_DELEGATION_STATUSES]);
  return (
    await db
      .select()
      .from(delegations)
      .where(
        and(
          open,
          "conversationId" in of
            ? eq(delegations.conversationId, of.conversationId)
            : inArray(
                delegations.channelId,
                db.select({ id: channels.id }).from(channels).where(eq(channels.workspaceId, of.workspaceId)),
              ),
        ),
      )
      .orderBy(asc(delegations.createdAt), asc(delegations.id))
      .all()
  ).map(rowToDelegation);
}

/** 이 런이 구성원 칸에 든 위임(닫힌 것 포함) */
export async function delegationsOfMemberRun(db: DbOrTx, runId: string): Promise<Delegation[]> {
  return (
    await db
      .select({ d: delegations })
      .from(delegationMembers)
      .innerJoin(delegations, eq(delegations.id, delegationMembers.delegationId))
      .where(eq(delegationMembers.runId, runId))
      .orderBy(asc(delegations.createdAt), asc(delegations.id))
      .all()
  ).map((r) => rowToDelegation(r.d));
}

/** 이 서브세션이 구성원 칸에 든 위임(닫힌 것 포함) */
export async function delegationsOfSubsession(db: DbOrTx, conversationId: string): Promise<Delegation[]> {
  return (
    await db
      .select({ d: delegations })
      .from(delegationMembers)
      .innerJoin(delegations, eq(delegations.id, delegationMembers.delegationId))
      .where(eq(delegationMembers.subsessionId, conversationId))
      .orderBy(asc(delegations.createdAt), asc(delegations.id))
      .all()
  ).map((r) => rowToDelegation(r.d));
}

/** 이 런(위임자 런)이 연 위임(닫힌 것 포함) */
export async function delegationsOpenedByRun(db: DbOrTx, runId: string): Promise<Delegation[]> {
  return (
    await db
      .select()
      .from(delegations)
      .where(eq(delegations.delegatorRunId, runId))
      .orderBy(asc(delegations.createdAt), asc(delegations.id))
      .all()
  ).map(rowToDelegation);
}

export async function delegationByWakeRun(db: DbOrTx, runId: string): Promise<Delegation | undefined> {
  const row = await db.select().from(delegations).where(eq(delegations.wakeRunId, runId)).get();
  return row ? rowToDelegation(row) : undefined;
}

export async function updateDelegation(
  db: DbOrTx,
  id: string,
  patch: Partial<
    Pick<Delegation, "status" | "timedOut" | "wakeRunId" | "resultText" | "gatheredBy" | "closedAt">
  >,
): Promise<Delegation> {
  const row = await db.update(delegations).set(patch).where(eq(delegations.id, id)).returning().get();
  if (!row) throw apiError("NOT_FOUND", "delegation not found");
  return rowToDelegation(row);
}

/** 다시 실행·이어 가기 — 그 칸을 새 런으로 갈아 끼운다(막힘 사유는 지운다) */
export async function replaceMemberRun(
  db: DbOrTx,
  delegationId: string,
  position: number,
  runId: string,
): Promise<void> {
  await db
    .update(delegationMembers)
    .set({ runId, blockedReason: null })
    .where(and(eq(delegationMembers.delegationId, delegationId), eq(delegationMembers.position, position)))
    .run();
}
