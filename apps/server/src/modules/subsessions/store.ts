import { type Conversation, SUBSESSION_MAX_DEPTH, type SubsessionState } from "@dodok/shared";
import { and, asc, count, eq, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import { type DbOrTx, one, sole } from "../../db/client";
import {
  boardItemLinks,
  boardItems,
  conversations,
  delegationMembers,
  delegations,
  runs,
  subsessionAgents,
  channels,
} from "../../db/schema";
import { rowToConversation } from "../conversations/store";
import { workingConversations } from "./working";

// 서브세션 저장소(서브세션 스펙 「데이터」) — 서브세션은 parent_conversation_id 가 있는 conversations 행이다. 참여 에이전트는
// subsession_agents. 상태: 닫힘(closed_at) → closed, 닫기 예약(close_pending_run_id) → closing, 진행 중인 일이 있으면 open,
// 없으면 needs_attention(저장하지 않고 그때 잰다 — working.ts)

export type SubsessionAgentRole = "delegatee" | "delegator";

export type NewSubsession = {
  id: string;
  channelId: string;
  parentConversationId: string;
  originMessageId: string;
  depth: number;
  brief: string;
  title: string;
  /** 대상이 제목을 주면 user, 서버가 지으면 auto(기본) */
  titleSource?: Conversation["titleSource"];
  createdBy: Conversation["createdBy"];
  agents: { agentId: string; role: SubsessionAgentRole }[];
  createdAt: Date;
};
/** 워크트리에서 하던 에이전트가 연 서브세션은 같은 워크트리에서 — 다른 프로젝트의 에이전트면 실행할 때 쓰이지 않는다(definition.ts) */
const worktreeOf = async (db: DbOrTx, conversationId: string): Promise<string | null> =>
  (
    await one(
      db
        .select({ id: conversations.worktreeProjectId })
        .from(conversations)
        .where(eq(conversations.id, conversationId)),
    )
  )?.id ?? null;

/** 서브세션 하나를 만든다 — 대화 행과 참여 에이전트. 권한·대상 검사는 부르는 쪽(서비스)이 본다 */
export async function insertSubsession(tx: DbOrTx, input: NewSubsession): Promise<Conversation> {
  const row = await sole(
    tx
      .insert(conversations)
      .values({
        id: input.id,
        channelId: input.channelId,
        title: input.title,
        titleSource: input.titleSource ?? "auto",
        createdByType: input.createdBy.type,
        createdById: input.createdBy.id,
        createdAt: input.createdAt,
        parentConversationId: input.parentConversationId,
        originMessageId: input.originMessageId,
        depth: input.depth,
        brief: input.brief,
        worktreeProjectId: await worktreeOf(tx, input.parentConversationId),
      })
      .returning(),
  );
  if (input.agents.length > 0) {
    await tx
      .insert(subsessionAgents)
      .values(input.agents.map((a) => ({ conversationId: input.id, agentId: a.agentId, role: a.role })));
  }
  const c = rowToConversation(row);
  return { ...c, subsession: { ...c.subsession!, agentIds: input.agents.map((a) => a.agentId) } };
}

/** 서브세션의 참여 에이전트(맡은 에이전트 + 위임자) — 서브세션이 아니면 빈 목록 */
export async function subsessionAgentIds(db: DbOrTx, conversationId: string): Promise<string[]> {
  return (
    await db
      .select({ agentId: subsessionAgents.agentId })
      .from(subsessionAgents)
      .where(eq(subsessionAgents.conversationId, conversationId))
      .orderBy(asc(subsessionAgents.agentId))
  ).map((r) => r.agentId);
}

/** 서브세션을 맡긴 에이전트 — 사람이 연 서브세션이면 undefined */
export async function delegatorOf(db: DbOrTx, conversationId: string): Promise<string | undefined> {
  return (
    await one(
      db
        .select({ agentId: subsessionAgents.agentId })
        .from(subsessionAgents)
        .where(
          and(eq(subsessionAgents.conversationId, conversationId), eq(subsessionAgents.role, "delegator")),
        ),
    )
  )?.agentId;
}

/** 바로 아래 서브세션 — 만든 순서. openOnly 면 닫히지 않은 것만 */
export async function childrenOf(
  db: DbOrTx,
  conversationId: string,
  opts: { openOnly?: boolean } = {},
): Promise<Conversation[]> {
  return (
    await db
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.parentConversationId, conversationId),
          opts.openOnly === true ? isNull(conversations.closedAt) : undefined,
        ),
      )
      .orderBy(asc(conversations.createdAt), asc(conversations.id))
  ).map(rowToConversation);
}

/**
 * 모든 자손 — 깊이 우선(자식 하나 뒤에 그 자손), 만든 순서. 중첩 상한(SUBSESSION_MAX_DEPTH) 단계까지만 내려간다 — 행이 망가져
 * 고리가 생겨도 끝난다
 */
export async function descendantsOf(db: DbOrTx, conversationId: string): Promise<Conversation[]> {
  const out: Conversation[] = [];
  const visit = async (id: string, level: number) => {
    for (const child of await childrenOf(db, id)) {
      out.push(child);
      if (level < SUBSESSION_MAX_DEPTH) await visit(child.id, level + 1);
    }
  };
  await visit(conversationId, 1);
  return out;
}

/** 닫기 예약 — 결과를 먼저 저장하고, 부른 런이 끝나면 finalizeClose 가 닫는다. 닫힌 대화면 아무것도 안 하고 false */
export async function reserveClose(
  db: DbOrTx,
  conversationId: string,
  input: { runId: string; resultText: string },
): Promise<boolean> {
  return (
    (
      await db
        .update(conversations)
        .set({ closePendingRunId: input.runId, resultText: input.resultText })
        .where(
          and(
            eq(conversations.id, conversationId),
            isNotNull(conversations.parentConversationId),
            isNull(conversations.closedAt),
          ),
        )
        .returning({ id: conversations.id })
    ).length > 0
  );
}

/**
 * 서브세션을 닫는다 — 예약을 지우고, 결과를 주면 갈아 끼운다(주지 않으면 예약 때 저장한 결과). 이미 닫혔거나 서브세션이 아니면
 * false(같은 닫기가 두 번 확정되지 않게)
 */
export async function finalizeClose(
  db: DbOrTx,
  conversationId: string,
  input: { byUserId?: string; resultText?: string; at?: Date },
): Promise<boolean> {
  return (
    (
      await db
        .update(conversations)
        .set({
          closedAt: input.at ?? new Date(),
          closedBy: input.byUserId ?? null,
          closePendingRunId: null,
          ...(input.resultText === undefined ? {} : { resultText: input.resultText }),
        })
        .where(
          and(
            eq(conversations.id, conversationId),
            isNotNull(conversations.parentConversationId),
            isNull(conversations.closedAt),
          ),
        )
        .returning({ id: conversations.id })
    ).length > 0
  );
}

/** 닫기 예약 중인 서브세션 — 재시작 뒤 확정할 것(부른 런이 이미 끝났으면) */
export async function pendingCloses(
  db: DbOrTx,
  workspaceId: string,
): Promise<{ conversationId: string; runId: string }[]> {
  return (
    await db
      .select({ conversationId: conversations.id, runId: conversations.closePendingRunId })
      .from(conversations)
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .where(
        and(
          eq(channels.workspaceId, workspaceId),
          isNotNull(conversations.closePendingRunId),
          isNull(conversations.closedAt),
        ),
      )
      .orderBy(asc(conversations.createdAt), asc(conversations.id))
  ).flatMap((r) => (r.runId === null ? [] : [{ conversationId: r.conversationId, runId: r.runId }]));
}

/** 「확인 필요」를 알린 적 없는 열린 서브세션 — since 뒤에 글이 있던 것만 */
export async function unnotifiedSubsessions(db: DbOrTx, since: Date): Promise<string[]> {
  return (
    await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          isNotNull(conversations.parentConversationId),
          isNull(conversations.closedAt),
          isNull(conversations.attentionNotifiedAt),
          gte(conversations.lastMessageAt, since),
        ),
      )
      .orderBy(asc(conversations.createdAt), asc(conversations.id))
  ).map((r) => r.id);
}

/** 서브세션 하나의 지금 상태 — 행을 다시 읽고 진행 중인 일을 잰다 */
export async function subsessionStateOf(db: DbOrTx, c: Conversation): Promise<SubsessionState> {
  const row = await one(
    db
      .select({ closedAt: conversations.closedAt, pending: conversations.closePendingRunId })
      .from(conversations)
      .where(eq(conversations.id, c.id)),
  );
  if (!row || row.closedAt !== null) return "closed";
  if (row.pending !== null) return "closing";
  return (await workingConversations(db, [c.id])).has(c.id) ? "open" : "needs_attention";
}

/**
 * 대화 목록의 서브세션 칸을 채운다 — 직계 서브세션 수(`subsessionCount`, 모든 대화), 서브세션이면 참여 에이전트와 「확인 필요」. 질의는
 * 대화 수와 상관없이 일정하다. 상태의 closed·closing 은 rowToConversation 이 행에서 낸 값을 쓴다
 */
export async function hydrateSubsessions(db: DbOrTx, cs: Conversation[]): Promise<Conversation[]> {
  if (cs.length === 0) return cs;
  // 목록에서 지운 자식은 세지 않는다 — parentId 목록이 빼는 것과 같다
  const childCount = new Map(
    (
      await db
        .select({ parentId: conversations.parentConversationId, n: count() })
        .from(conversations)
        .where(
          and(
            inArray(
              conversations.parentConversationId,
              cs.map((c) => c.id),
            ),
            isNull(conversations.hiddenAt),
          ),
        )
        .groupBy(conversations.parentConversationId)
    ).map((r) => [r.parentId, r.n]),
  );
  const counted = cs.map((c) => {
    const n = childCount.get(c.id) ?? 0;
    return n > 0 ? { ...c, subsessionCount: n } : c;
  });
  const ids = counted.filter((c) => c.subsession !== undefined).map((c) => c.id);
  if (ids.length === 0) return counted;
  const agentsOf = new Map<string, string[]>();
  for (const r of await db
    .select({ conversationId: subsessionAgents.conversationId, agentId: subsessionAgents.agentId })
    .from(subsessionAgents)
    .where(inArray(subsessionAgents.conversationId, ids))
    .orderBy(asc(subsessionAgents.agentId))) {
    agentsOf.set(r.conversationId, [...(agentsOf.get(r.conversationId) ?? []), r.agentId]);
  }
  const live = await workingConversations(db, ids);
  const requesters = await subsessionRequesters(
    db,
    counted.filter((c) => c.subsession !== undefined && c.createdBy.type === "agent").map((c) => c.id),
  );
  const items = new Map(
    (
      await db
        .select({
          conversationId: boardItemLinks.conversationId,
          id: boardItems.id,
          number: boardItems.number,
          title: boardItems.title,
        })
        .from(boardItemLinks)
        .innerJoin(boardItems, eq(boardItems.id, boardItemLinks.itemId))
        .where(inArray(boardItemLinks.conversationId, ids))
    ).map(({ conversationId, ...item }) => [conversationId, item]),
  );
  return counted.map((c) => {
    if (c.subsession === undefined) return c;
    const base = c.subsession.state;
    const state: SubsessionState =
      base === "closed" || base === "closing" ? base : live.has(c.id) ? "open" : "needs_attention";
    const requestedBy = requesters.get(c.id);
    const boardItem = items.get(c.id);
    return {
      ...c,
      subsession: {
        ...c.subsession,
        state,
        agentIds: agentsOf.get(c.id) ?? [],
        ...(requestedBy === undefined ? {} : { requestedBy }),
        ...(boardItem === undefined ? {} : { boardItem }),
      },
    };
  });
}

/**
 * 서브세션마다 그것을 맡긴 위임자 런을 시킨 사람들(위임 순, 겹침 없이) — 에이전트가 연 서브세션의 「만든 사람」(서브세션 계획 Task 7
 * 판단). 서버 권한(`conversationActor`)과 웹에 싣는 `subsession.requestedBy` 가 이 한 함수를 함께 쓴다. 시킨 사람이 없으면(자동화가
 * 깨운 런 등) 그 서브세션은 맵에 없다. 질의 하나
 */
export async function subsessionRequesters(db: DbOrTx, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  for (const r of await db
    .select({ subsessionId: delegationMembers.subsessionId, requestedBy: runs.requestedBy })
    .from(delegationMembers)
    .innerJoin(delegations, eq(delegations.id, delegationMembers.delegationId))
    .innerJoin(runs, eq(runs.id, delegations.delegatorRunId))
    .where(and(inArray(delegationMembers.subsessionId, ids), isNotNull(runs.requestedBy)))
    .orderBy(asc(delegations.createdAt), asc(delegations.id))) {
    if (r.subsessionId === null || r.requestedBy === null) continue;
    const list = out.get(r.subsessionId) ?? [];
    if (!list.includes(r.requestedBy)) out.set(r.subsessionId, [...list, r.requestedBy]);
  }
  return out;
}

/** 닫기 예약 중이면 예약한 런 id — 관문(ops/budget.ts)이 그 대화에 새 런을 세우지 않는다. 없는 대화·예약 없음이면 undefined */
export async function closePendingRunOf(db: DbOrTx, conversationId: string): Promise<string | undefined> {
  return (
    (
      await one(
        db
          .select({ pending: conversations.closePendingRunId })
          .from(conversations)
          .where(and(eq(conversations.id, conversationId), isNull(conversations.closedAt))),
      )
    )?.pending ?? undefined
  );
}

/** 대화 하나의 서브세션 칸을 채운다(hydrateSubsessions 한 건) — 클라이언트로 내보내는 자리(단건 조회·conversation.updated) */
export async function hydrateSubsession(db: DbOrTx, c: Conversation): Promise<Conversation> {
  return (await hydrateSubsessions(db, [c]))[0] ?? c;
}
