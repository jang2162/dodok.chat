import type { MessageDelegation, Run } from "@dodok/shared";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { conversations, delegations, runs } from "../../db/schema.sqlite";
import { TERMINAL_STATUSES } from "../runs/machine";
import { getRun } from "../runs/store";
import {
  type Delegation,
  type DelegationMember,
  delegationsOpenedByRun,
  getDelegation,
  listMembers,
  OPEN_DELEGATION_STATUSES,
} from "./store";

/**
 * 「끝났다」 판정과 위임 요약 — 서비스(깨우기)와 메시지 하이드레이션(위임 상태 줄)이 같은 기준을 본다. messages/service 가 부르므로
 * 그쪽을 가져오지 않는 따로 된 파일이다(서비스는 messages/service 를 부른다)
 */

/** 위로 오르기·재귀 판정의 깊이 상한 — 고리나 비정상 사슬에서도 끝난다 */
export const MAX_HOPS = 32;

export const isTerminal = (status: Run["status"]) => TERMINAL_STATUSES.has(status);
export const isOpen = (d: Delegation) => OPEN_DELEGATION_STATUSES.includes(d.status);

const hasOpenBackground = (db: DbOrTx, runId: string) =>
  db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.backgroundOriginRunId, runId), notInArray(runs.status, [...TERMINAL_STATUSES])))
    .get() !== undefined;

/**
 * 스펙 「끝났다의 판정」 — 종료 상태이고, 추가 응답 런이 남지 않았고, 그 런이 연 위임이 모두 닫혔고, 그 위임들의 정리 런도 같은
 * 방식으로 끝났을 때
 */
export function runSettled(db: DbOrTx, runId: string, hops = 0): boolean {
  if (hops > MAX_HOPS) return true;
  const run = getRun(db, runId);
  if (!run) return true;
  if (!isTerminal(run.status) || hasOpenBackground(db, run.id)) return false;
  for (const d of delegationsOpenedByRun(db, run.id)) {
    if (isOpen(d)) return false;
    if (d.wakeRunId && !runSettled(db, d.wakeRunId, hops + 1)) return false;
  }
  return true;
}

/** 서브세션 칸은 그 대화가 닫혔을 때 끝남(서브세션 스펙 「닫기와 결과」) — 대화를 읽지 못하면(지워졌다) 끝난 것으로 본다 */
export function subsessionClosed(db: DbOrTx, conversationId: string): boolean {
  const row = db
    .select({ closedAt: conversations.closedAt })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .get();
  return row === undefined || row.closedAt !== null;
}

/** 런 칸은 runSettled, 서브세션 칸은 닫혔을 때, 막힌 칸은 처음부터 끝남 */
export const memberSettled = (db: DbOrTx, m: DelegationMember) =>
  m.runId !== null
    ? runSettled(db, m.runId)
    : m.subsessionId !== null
      ? subsessionClosed(db, m.subsessionId)
      : true;

function summaryOf(db: DbOrTx, d: Delegation): MessageDelegation {
  const members = listMembers(db, d.id);
  return {
    status: d.status,
    total: members.length,
    finished: members.filter((m) => memberSettled(db, m)).length,
    ...(d.deadlineAt === null ? {} : { deadline: d.deadlineAt.toISOString() }),
    ...(d.timedOut ? { timedOut: true as const } : {}),
    ...(d.wakeRunId ? { wakeRunId: d.wakeRunId } : {}),
    ...(members.some((m) => m.subsessionId !== null) ? { subsessions: true as const } : {}),
    ...(d.gatheredBy !== null ? { gatheredByPerson: true as const } : {}),
  };
}

/** 위임 글 M 의 요약(위임 상태 줄) — 위임이 없으면 undefined */
export function delegationSummary(db: DbOrTx, id: string): MessageDelegation | undefined {
  const d = getDelegation(db, id);
  return d ? summaryOf(db, d) : undefined;
}

/** 여러 글의 위임 요약 — 위임이 있는 글을 질의 한 번으로 고르고, 그 글만 위임·구성원·런을 더 읽는다 */
export function delegationSummaries(db: DbOrTx, ids: string[]): Map<string, MessageDelegation> {
  const out = new Map<string, MessageDelegation>();
  if (ids.length === 0) return out;
  const found = db.select({ id: delegations.id }).from(delegations).where(inArray(delegations.id, ids)).all();
  for (const { id } of found) {
    const summary = delegationSummary(db, id);
    if (summary) out.set(id, summary);
  }
  return out;
}
