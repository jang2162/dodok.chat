import { isOpenClawAgentId, type RunnerProgram } from "@dodok/shared";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import type { AgentAdapter } from "../../adapters/types";
import { type Db, type DbOrTx, one, changed, sole } from "../../db/client";
import { agentProgramSessions, agentSessions, agents, channels, conversations } from "../../db/schema";
import { apiError } from "../../http/errors";

export type AgentSessionRow = typeof agentSessions.$inferSelect;

/** 저장된 providerAgentId 가 세션 키 규칙 밖일 때의 사유 — 런 경로(run_error 카드)가 쓴다 */
export const INVALID_AGENT_ID_REASON =
  "OpenClaw 에이전트 id 가 세션 키 규칙(영문, 숫자, _, -)에 맞지 않습니다. 올바른 id로 에이전트를 다시 등록하세요";

/** threadRootId 가 있으면 그 스레드의 하위 세션(ADR 0006), 없으면 대화 세션 */
export type EnsureSessionInput = {
  conversationId: string;
  agentId: string;
  threadRootId?: string | undefined;
};

/**
 * 스펙 3.9 — 디스패치 직전에 부른다. 행이 없으면 현재 채널 promptRevision 으로 만든다(첫 턴은 설정 경로가 이미
 * 프롬프트를 담으므로 동봉하지 않는다). 세션 시작 뒤 리비전이 올랐으면 needsPromptContext. 리비전은 스레드 세션 행별로 기억한다(스펙 2.3).
 * 새 행의 리액션 커서는 만든 시각 — 새 세션은 그 전에 달린 리액션을 받지 않는다. 새 스레드 행만은 min(지금, 같은 대화·에이전트의
 * 채널 세션 행 커서)다 — 스레드를 열기 전에 루트에 단 반응(채널 세션에 아직 안 알린 것)을 첫 스레드 런이 받는다. 스레드 범위에서
 * 세션보다 먼저 있을 수 있는 에이전트 글은 루트뿐이라 더해지는 것은 그 반응뿐이다.
 * providerAgentId 가 세션 키 규칙 밖이면 VALIDATION 을 던진다 — 행을 만들지 않는다.
 */
export async function ensureSession(
  db: Db,
  adapter: Pick<AgentAdapter, "sessionKeyFor">,
  input: EnsureSessionInput,
): Promise<{ session: AgentSessionRow; needsPromptContext: boolean }> {
  return db.tx(async (tx) => {
    const channelId = await channelOfConversation(tx, input.conversationId);
    const promptRevision = await currentPromptRevision(tx, channelId);
    const existing = await one(
      tx
        .select()
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.conversationId, input.conversationId),
            eq(agentSessions.agentId, input.agentId),
            sameThread(input.threadRootId),
          ),
        ),
    );
    const now = new Date();
    const session =
      existing ??
      (await sole(
        tx
          .insert(agentSessions)
          .values({
            id: uuidv7(),
            channelId,
            conversationId: input.conversationId,
            agentId: input.agentId,
            threadRootId: input.threadRootId ?? null,
            sessionKey: adapter.sessionKeyFor(
              await providerAgentIdOf(tx, input.agentId),
              input.conversationId,
              input.threadRootId,
            ),
            promptRevisionAtStart: promptRevision,
            instructionsRevisionAtStart: await currentInstructionsRevision(tx, input.agentId),
            reactionsSeenAt:
              input.threadRootId === undefined
                ? now
                : earlier(now, await channelSessionCursor(tx, input.conversationId, input.agentId)),
            // 새 세션은 그 전 스레드 답글을 받지 않는다(스레드 소식 스펙 5장). 스레드 세션 행은 이 열을 쓰지 않는다
            threadRepliesSeenAt: now,
          })
          .returning(),
      ));
    return { session, needsPromptContext: session.promptRevisionAtStart !== promptRevision };
  });
}

/** 같은 대화·에이전트의 채널 세션 행(threadRootId null)의 리액션 커서 — 행이 없거나 커서가 비었으면 null */
async function channelSessionCursor(
  tx: DbOrTx,
  conversationId: string,
  agentId: string,
): Promise<Date | null> {
  return (
    (
      await one(
        tx
          .select({ at: agentSessions.reactionsSeenAt })
          .from(agentSessions)
          .where(
            and(
              eq(agentSessions.conversationId, conversationId),
              eq(agentSessions.agentId, agentId),
              isNull(agentSessions.threadRootId),
            ),
          ),
      )
    )?.at ?? null
  );
}

function earlier(a: Date, b: Date | null): Date {
  return b !== null && b.getTime() < a.getTime() ? b : a;
}

/** 대화·에이전트·스레드의 세션 행 — 없으면 undefined(ensureSession 과 달리 만들지 않는다) */
export async function findSessionRow(
  db: DbOrTx,
  input: EnsureSessionInput,
): Promise<AgentSessionRow | undefined> {
  return one(
    db
      .select()
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.conversationId, input.conversationId),
          eq(agentSessions.agentId, input.agentId),
          sameThread(input.threadRootId),
        ),
      ),
  );
}

/** id 로 세션 행 하나 — 디스패치가 갱신 판정 뒤의 리액션 커서를 다시 읽는다 */
export async function getSessionRow(db: DbOrTx, sessionId: string): Promise<AgentSessionRow | undefined> {
  return one(db.select().from(agentSessions).where(eq(agentSessions.id, sessionId)));
}

/**
 * 보내기 직전 — 세션 행을 그 프로그램의 것으로 맞춘다(실행 프로그램 스펙 5.3). 다른 프로그램이 쓰던 세션 id·커서·리비전은 쉬게 두고, 이
 * 프로그램이 전에 쓰던 것이 있으면 되찾아 이어 간다. 처음이면 새 세션처럼 비운다 — 전달 커서가 비어 다음 실행이 최근 대화를 전부 싣는다.
 * program 이 빈 행(막 만들었거나 0.8.0 까지의 서버가 만든 것)은 에이전트의 프로그램이 쓰던 것이다. 아직 쓴 적 없는 행이면 이름만 적는다.
 * 같은 세션의 실행은 하나씩 나가므로 도는 실행의 값을 바꾸지 않는다. 바꿨으면 true
 */
export async function useProgramSession(db: Db, sessionId: string, program: RunnerProgram): Promise<boolean> {
  return db.tx(async (tx) => {
    const row = await one(tx.select().from(agentSessions).where(eq(agentSessions.id, sessionId)));
    if (!row) throw apiError("NOT_FOUND", "agent session not found");
    if (row.program === program) return false;
    const mine = eq(agentSessions.id, sessionId);
    const owner =
      row.program ??
      (await one(tx.select({ program: agents.program }).from(agents).where(eq(agents.id, row.agentId))))
        ?.program ??
      program;
    if (owner === program) {
      await tx.update(agentSessions).set({ program }).where(mine);
      return false;
    }
    const now = new Date();
    // 고르기만 하고 실행하지 않은 프로그램은 쉬게 둘 것이 없다
    const used = row.providerSessionId !== null || row.deliveredUpTo !== null;
    if (used) {
      const parked = {
        providerSessionId: row.providerSessionId,
        promptRevisionAtStart: row.promptRevisionAtStart,
        instructionsRevisionAtStart: row.instructionsRevisionAtStart,
        deliveredUpTo: row.deliveredUpTo,
        reactionsSeenAt: row.reactionsSeenAt,
        threadRepliesSeenAt: row.threadRepliesSeenAt,
        editsSeenAt: row.editsSeenAt,
        parkedAt: now,
      };
      await tx
        .insert(agentProgramSessions)
        .values({ sessionId, program: owner, ...parked })
        .onConflictDoUpdate({
          target: [
            agentProgramSessions.workspaceId,
            agentProgramSessions.sessionId,
            agentProgramSessions.program,
          ],
          set: parked,
        });
    }
    const back = await one(
      tx
        .delete(agentProgramSessions)
        .where(and(eq(agentProgramSessions.sessionId, sessionId), eq(agentProgramSessions.program, program)))
        .returning(),
    );
    await tx
      .update(agentSessions)
      .set({
        program,
        providerSessionId: back?.providerSessionId ?? null,
        promptRevisionAtStart:
          back?.promptRevisionAtStart ?? (await currentPromptRevision(tx, row.channelId)),
        instructionsRevisionAtStart:
          back?.instructionsRevisionAtStart ?? (await currentInstructionsRevision(tx, row.agentId)),
        deliveredUpTo: back?.deliveredUpTo ?? null,
        // 아무도 쓰지 않은 세션이면 만들 때 정한 커서(스레드를 연 반응)를 그대로 쓴다
        reactionsSeenAt: back ? back.reactionsSeenAt : used ? now : row.reactionsSeenAt,
        threadRepliesSeenAt: back ? back.threadRepliesSeenAt : used ? now : row.threadRepliesSeenAt,
        editsSeenAt: back?.editsSeenAt ?? null,
      })
      .where(mine);
    return used || back !== undefined;
  });
}

/** 서버가 짓는 세션 id 꼴 — randomUUID 가 내는 소문자 UUID */
const SERVER_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 서버가 정하는 제공자 세션 id(러너 계획 판정 P4 — serverSessionIds 어댑터만 부른다). 비었으면 새 UUID 를 써 두고 돌려준다 —
 * 같은 세션 행의 다음 런은 같은 값을 받는다. renewSessionOnPromptChange 가 비우면 다음 런이 새 값을 쓴다.
 * 저장된 값이 UUID 가 아니면(세션 id 를 스스로 짓는 프로그램이 run.session 으로 알린 값 — 러너가 그 뒤 같은 프로그램을
 * serverSessionIds 로 알렸을 때) 새로 짓는다 — Claude 드라이버는 UUID 가 아니면 VALIDATION 으로 닫고, 그 코드는 카드가 없어 런이
 * 소리 없이 끝난다(태스크 3 리뷰 L3)
 */
export async function ensureProviderSessionId(db: Db, sessionId: string): Promise<string> {
  return db.tx(async (tx) => {
    const row = await one(
      tx
        .select({ providerSessionId: agentSessions.providerSessionId })
        .from(agentSessions)
        .where(eq(agentSessions.id, sessionId)),
    );
    if (!row) throw apiError("NOT_FOUND", "agent session not found");
    if (row.providerSessionId !== null && SERVER_SESSION_ID.test(row.providerSessionId))
      return row.providerSessionId;
    const providerSessionId = randomUUID();
    await tx.update(agentSessions).set({ providerSessionId }).where(eq(agentSessions.id, sessionId));
    return providerSessionId;
  });
}

/**
 * 매 런 규칙을 싣는 어댑터(러너)의 디스패치 직전 — 세션 시작 뒤 채널 리비전이나 에이전트 지시 리비전(러너 일반화 계획 판정 PR2)이
 * 올랐으면 세션을 새로 연다: 세션 id 를 비우고(다음 ensureProviderSessionId 가 새 UUID, 세션 id 를 스스로 짓는 프로그램은 id 없이
 * 새로 연다) 리비전·시작 표지를 맞춘다. 이어 간 세션은 자기 앞 답의 옛 형식을 따른다(ADR 0007 「규칙이 바뀐 뒤 이어 간 세션」).
 * 채널 리비전은 채널 하나라 promptOverride 가 바뀌어도 그 채널의 모든 행이 해당한다.
 * 리액션 커서·스레드 답글 커서도 지금으로 올린다 — 새 세션은 옛 메시지를 모른다. 전달 커서(delivered_up_to)는 비운다 — 다음 런이 최근 대화를 전부 싣는다.
 * 버린 대화가 있었을 때만 true — 세션 id 가 아직 없으면 리비전만 맞춘다. 한 트랜잭션이라 같은 리비전 변화에 두 번 true 가 없다
 */
export async function renewSessionOnPromptChange(db: Db, sessionId: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const row = await one(
      tx
        .select({
          channelId: agentSessions.channelId,
          agentId: agentSessions.agentId,
          promptRevisionAtStart: agentSessions.promptRevisionAtStart,
          instructionsRevisionAtStart: agentSessions.instructionsRevisionAtStart,
          providerSessionId: agentSessions.providerSessionId,
        })
        .from(agentSessions)
        .where(eq(agentSessions.id, sessionId)),
    );
    if (!row) throw apiError("NOT_FOUND", "agent session not found");
    const promptRevision = await currentPromptRevision(tx, row.channelId);
    const instructionsRevision = await currentInstructionsRevision(tx, row.agentId);
    if (
      row.promptRevisionAtStart === promptRevision &&
      row.instructionsRevisionAtStart === instructionsRevision
    )
      return false;
    const now = new Date();
    await tx
      .update(agentSessions)
      .set({
        providerSessionId: null,
        promptRevisionAtStart: promptRevision,
        instructionsRevisionAtStart: instructionsRevision,
        lastSyncedAt: now,
        reactionsSeenAt: now,
        threadRepliesSeenAt: now,
        // 새 세션은 앞 턴을 모른다 — 다음 런은 최근 대화를 전부 싣는다
        deliveredUpTo: null,
      })
      .where(eq(agentSessions.id, sessionId));
    return row.providerSessionId !== null;
  });
}

/**
 * 세션의 전달 커서(delivered_up_to)를 올린다 — 받아들여진 런이 실은 마지막 글의 시각(runs/context.ts deliveredCursorOf). 뒤로 가지 않는다.
 * null 이던 행은 to 로 채운다. 리셋은 renewSessionOnPromptChange 가 비운다
 */
export async function advanceDeliveredCursor(db: DbOrTx, sessionRowId: string, to: Date): Promise<void> {
  await db
    .update(agentSessions)
    .set({ deliveredUpTo: to })
    .where(
      and(
        eq(agentSessions.id, sessionRowId),
        or(isNull(agentSessions.deliveredUpTo), lt(agentSessions.deliveredUpTo, to)),
      ),
    );
}

function sameThread(threadRootId: string | undefined) {
  return threadRootId === undefined
    ? isNull(agentSessions.threadRootId)
    : eq(agentSessions.threadRootId, threadRootId);
}

async function channelOfConversation(db: DbOrTx, conversationId: string): Promise<string> {
  const row = await one(
    db
      .select({ channelId: conversations.channelId })
      .from(conversations)
      .where(eq(conversations.id, conversationId)),
  );
  if (!row) throw apiError("NOT_FOUND", "conversation not found");
  return row.channelId;
}

async function currentPromptRevision(db: DbOrTx, channelId: string): Promise<number> {
  const channel = await one(
    db.select({ promptRevision: channels.promptRevision }).from(channels).where(eq(channels.id, channelId)),
  );
  if (!channel) throw apiError("NOT_FOUND", "channel not found");
  return channel.promptRevision;
}

async function currentInstructionsRevision(db: DbOrTx, agentId: string): Promise<number> {
  const agent = await one(
    db
      .select({ instructionsRevision: agents.instructionsRevision })
      .from(agents)
      .where(eq(agents.id, agentId)),
  );
  if (!agent) throw apiError("NOT_FOUND", "agent not found");
  return agent.instructionsRevision;
}

/**
 * 프로그램이 스스로 지은 세션 id(러너 run.session — 계획 판정 PR3)를 그 세션 행에 저장한다. 이미 값이 있으면 덮지 않는다 — 한
 * 세션 행은 세션 하나이고, 비우는 것은 renewSessionOnPromptChange 뿐이다. 세션이 그사이 다른 프로그램으로 바뀌었으면 늦게 온 것이라 버린다.
 * `replaces` 가 있으면 지금 값이 그것일 때만 바꾼다 — 이어 갈 세션이 러너에 없어 새로 열었다. 저장했으면 true
 */
export async function storeProgramSessionId(
  db: Db,
  sessionId: string,
  providerSessionId: string,
  program: RunnerProgram | null,
  replaces?: string,
): Promise<boolean> {
  return (
    (await changed(
      db
        .update(agentSessions)
        .set({ providerSessionId })
        .where(
          and(
            eq(agentSessions.id, sessionId),
            replaces === undefined
              ? isNull(agentSessions.providerSessionId)
              : eq(agentSessions.providerSessionId, replaces),
            program === null
              ? undefined
              : or(isNull(agentSessions.program), eq(agentSessions.program, program)),
          ),
        ),
    )) > 0
  );
}

async function providerAgentIdOf(db: DbOrTx, agentId: string): Promise<string> {
  const agent = await one(
    db.select({ providerAgentId: agents.providerAgentId }).from(agents).where(eq(agents.id, agentId)),
  );
  if (!agent) throw apiError("NOT_FOUND", "agent not found");
  // 빌더가 일반 Error 로 던지면 REST 가 500 이 된다 — 키를 만들기 전에 사유 있는 4xx 로
  if (!isOpenClawAgentId(agent.providerAgentId)) throw apiError("VALIDATION", INVALID_AGENT_ID_REASON);
  return agent.providerAgentId;
}
