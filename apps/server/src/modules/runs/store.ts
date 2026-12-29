import { mapAsync } from "../../async";
import {
  Run,
  RunEvent,
  type RunnerProgram,
  RunState,
  type RunTriggerKind,
  subagentRunIdOf,
} from "@dodok/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  max,
  notInArray,
  sql,
} from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { RunEventBody } from "../../adapters/types";
import { type DbOrTx, one, sole } from "../../db/client";
import {
  agents,
  channels,
  conversationAgentSettings as settings,
  messages,
  runEvents,
  runs,
} from "../../db/schema";
import { type ChannelReader, readerSql } from "../../auth/channel-access";
import { apiError } from "../../http/errors";
import { parseStored } from "../../http/validate";
import { TERMINAL_STATUSES } from "./machine";

type RunRow = typeof runs.$inferSelect;
type RunInsert = typeof runs.$inferInsert;

export type InsertRunInput = {
  channelId: string;
  /** 트리거 메시지·상호작용 메시지의 대화 — 세션 키도 이 대화로 만든다 */
  conversationId: string;
  agentId: string;
  triggerKind: RunTriggerKind;
  triggerMessageId?: string | undefined;
  triggerInteractionId?: string | undefined;
  rootMessageId: string;
  relayDepth: number;
  relayHash?: string | undefined;
  parentRunId?: string | undefined;
  sessionKey: string;
  /** 스레드 하위 세션의 런이면 그 루트 */
  threadRootId?: string | undefined;
  /** 만들 때 에이전트 행의 연결(adapters/connection.ts connectionIdOf) — send 가 돌려준 값으로 덮는다 */
  connectionId?: string | null | undefined;
  /** 그 런을 시킨 사람 — 오케스트레이터 requesterOf 가 정한다. 없으면 null */
  requestedBy?: string | null | undefined;
  /** 추가 응답 런(triggerKind background)이면 원래 런 */
  backgroundOriginRunId?: string | undefined;
  /** 제공자 쪽 런 id 를 만들 때 안다면(추가 응답 런 — 러너가 이미 연 턴이라 그 런 id 가 곧 제공자 런 id) */
  providerRunId?: string | undefined;
  createdAt: Date;
};

/** 오케스트레이터가 바꾸는 열만. null 은 지움. */
export type RunRowPatch = Partial<
  Pick<
    RunInsert,
    | "status"
    | "hasCanonical"
    | "finalSource"
    | "usage"
    | "error"
    | "providerRunId"
    | "connectionId"
    | "startedAt"
    | "endedAt"
    | "program"
    | "model"
    | "modelLabel"
    | "effort"
    | "permissionMode"
  >
>;

const TERMINAL = [...TERMINAL_STATUSES];

export function rowToRun(row: RunRow): Run {
  return parseStored(
    Run,
    {
      id: row.id,
      channelId: row.channelId,
      conversationId: row.conversationId,
      agentId: row.agentId,
      triggerKind: row.triggerKind,
      triggerMessageId: row.triggerMessageId ?? undefined,
      triggerInteractionId: row.triggerInteractionId ?? undefined,
      rootMessageId: row.rootMessageId,
      relayDepth: row.relayDepth,
      parentRunId: row.parentRunId ?? undefined,
      backgroundOriginRunId: row.backgroundOriginRunId ?? undefined,
      sessionKey: row.sessionKey,
      program: row.program ?? undefined,
      threadRootId: row.threadRootId ?? undefined,
      providerRunId: row.providerRunId ?? undefined,
      status: row.status,
      hasCanonical: row.hasCanonical,
      finalSource: row.finalSource ?? undefined,
      usage: row.usage ?? undefined,
      error: row.error ?? undefined,
      createdAt: row.createdAt.toISOString(),
      startedAt: row.startedAt?.toISOString(),
      endedAt: row.endedAt?.toISOString(),
    },
    "run",
  );
}

/** wire run.state 요약 */
export function toRunState(run: Run): RunState {
  const state = RunState.parse(run);
  return run.triggerKind === "gather" ? { ...state, gather: true } : state;
}

/** 만들 때 아는 실행의 프로그램과 설정 — 추가 응답은 원래 실행과 같은 프로세스가 답하니 그 값을, 나머지는 이 세션이 지금 고른 프로그램만(보낼 때 다시 정하고, 보낸 뒤 나머지를 채운다) */
async function initialExecution(db: DbOrTx, input: InsertRunInput) {
  if (input.backgroundOriginRunId !== undefined) {
    const origin = await one(
      db
        .select({
          program: runs.program,
          model: runs.model,
          modelLabel: runs.modelLabel,
          effort: runs.effort,
          permissionMode: runs.permissionMode,
        })
        .from(runs)
        .where(eq(runs.id, input.backgroundOriginRunId)),
    );
    if (origin) return origin;
  }
  return one(
    db
      .select({ program: sql<RunnerProgram | null>`coalesce(${settings.program}, ${agents.program})` })
      .from(agents)
      .leftJoin(
        settings,
        and(eq(settings.agentId, agents.id), eq(settings.conversationId, input.conversationId)),
      )
      .where(eq(agents.id, input.agentId)),
  );
}

export async function insertRun(db: DbOrTx, input: InsertRunInput): Promise<Run> {
  const row = await sole(
    db
      .insert(runs)
      .values({
        id: uuidv7(),
        channelId: input.channelId,
        conversationId: input.conversationId,
        agentId: input.agentId,
        triggerKind: input.triggerKind,
        triggerMessageId: input.triggerMessageId ?? null,
        triggerInteractionId: input.triggerInteractionId ?? null,
        rootMessageId: input.rootMessageId,
        relayDepth: input.relayDepth,
        relayHash: input.relayHash ?? null,
        parentRunId: input.parentRunId ?? null,
        sessionKey: input.sessionKey,
        threadRootId: input.threadRootId ?? null,
        connectionId: input.connectionId ?? null,
        requestedBy: input.requestedBy ?? null,
        backgroundOriginRunId: input.backgroundOriginRunId ?? null,
        providerRunId: input.providerRunId ?? null,
        status: "queued",
        hasCanonical: false,
        createdAt: input.createdAt,
        ...(await initialExecution(db, input)),
      })
      .returning(),
  );
  return rowToRun(row);
}

export async function updateRun(db: DbOrTx, id: string, patch: RunRowPatch): Promise<Run> {
  const row = await one(db.update(runs).set(patch).where(eq(runs.id, id)).returning());
  if (!row) throw apiError("NOT_FOUND", "run not found");
  return rowToRun(row);
}

export async function getRun(db: DbOrTx, id: string): Promise<Run | undefined> {
  const row = await one(db.select().from(runs).where(eq(runs.id, id)));
  return row ? rowToRun(row) : undefined;
}

/** 그 연결(러너 토큰·Gateway)이 맡은, 끝나지 않은 런 */
export async function openRunIdsOn(db: DbOrTx, connectionId: string): Promise<string[]> {
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.connectionId, connectionId), notInArray(runs.status, [...TERMINAL_STATUSES])));
  return rows.map((row) => row.id);
}

/** 그 런을 맡은 연결(runs.connection_id) — 공유 Run 에는 싣지 않는다(REST·wire 로 나가지 않게). 런이 없거나 비었으면 null */
export async function getRunConnectionId(db: DbOrTx, id: string): Promise<string | null> {
  return (await one(db.select({ c: runs.connectionId }).from(runs).where(eq(runs.id, id))))?.c ?? null;
}

/** 그 실행의 프로그램 — null 이면 OpenClaw 이거나 0.8.0 까지의 서버가 만든 행이다 */
export async function getRunProgram(db: DbOrTx, id: string): Promise<RunnerProgram | null> {
  return (await one(db.select({ p: runs.program }).from(runs).where(eq(runs.id, id))))?.p ?? null;
}

/**
 * 그 런을 시킨 사람(runs.requested_by) — connectionId 처럼 공유 Run 에는 싣지 않는다(REST·wire 로 나가지 않게). 런이 없거나 비었으면 null
 */
export async function getRunRequestedBy(db: DbOrTx, id: string): Promise<string | null> {
  return (await one(db.select({ r: runs.requestedBy }).from(runs).where(eq(runs.id, id))))?.r ?? null;
}

/**
 * 채널이 그 워크스페이스에 있고 reader 가 그 채널을 읽을 수 있는 런 — REST·wire·제어 도구가 다른 워크스페이스·남의 DM 의 런을
 * NOT_FOUND 로 가린다(auth/channel-access.ts)
 */
export async function getRunInWorkspace(
  db: DbOrTx,
  id: string,
  workspaceId: string,
  reader: ChannelReader,
): Promise<Run | undefined> {
  const row = await one(
    db
      .select({ run: runs })
      .from(runs)
      .innerJoin(channels, eq(channels.id, runs.channelId))
      .where(and(eq(runs.id, id), eq(channels.workspaceId, workspaceId), readerSql(reader))),
  );
  return row ? rowToRun(row.run) : undefined;
}

/**
 * 그 연결·세션의 종료되지 않은 런 중 가장 먼저 만든 것 — FIFO 직렬화라 디스패치된 런이 맨 앞이다. 세션 키만으로는 두 Gateway 의
 * 같은 id 에이전트(main)를 가르지 못한다
 */
export async function findOpenRunBySession(
  db: DbOrTx,
  connectionId: string,
  sessionKey: string,
): Promise<Run | undefined> {
  const row = await one(
    db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.connectionId, connectionId),
          eq(runs.sessionKey, sessionKey),
          notInArray(runs.status, TERMINAL),
        ),
      )
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .limit(1),
  );
  return row ? rowToRun(row) : undefined;
}

/** 채널의 런을 최근 것부터(createdAt·id 내림차순) limit 개 — REST 런 목록 */
export async function listChannelRuns(db: DbOrTx, channelId: string, limit: number): Promise<Run[]> {
  return (
    await db
      .select()
      .from(runs)
      .where(eq(runs.channelId, channelId))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(limit)
  ).map(rowToRun);
}

/** 트리거 메시지로 만든 가장 최근 런. 한 메시지가 여러 에이전트를 부를 수 있어 agentId 로 좁힌다. */
export async function findRunByTriggerMessage(
  db: DbOrTx,
  messageId: string,
  agentId?: string,
): Promise<Run | undefined> {
  const row = await one(
    db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.triggerMessageId, messageId),
          agentId === undefined ? undefined : eq(runs.agentId, agentId),
        ),
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1),
  );
  return row ? rowToRun(row) : undefined;
}

/** seq = 그 런의 MAX(seq)+1. 계약(RunEvent)을 어기면 던지고 저장하지 않는다. 트랜잭션 안에서 부른다. */
export async function appendRunEvent(
  db: DbOrTx,
  runId: string,
  event: RunEventBody,
  now: Date,
): Promise<RunEvent> {
  const last = await one(
    db
      .select({ seq: max(runEvents.seq) })
      .from(runEvents)
      .where(eq(runEvents.runId, runId)),
  );
  const seq = (last?.seq ?? 0) + 1;
  const full = RunEvent.parse({ ...event, runId, seq, ts: now.toISOString() });
  await db
    .insert(runEvents)
    .values({ id: uuidv7(), runId, seq, type: full.type, payload: full, createdAt: now });
  return full;
}

/**
 * 런 이벤트 재생(REST GET /runs/:id/events·wire run.events.replay 가 함께 지난다). 그 런이 낸 글 중 하나라도 지워졌으면 텍스트·추론
 * 본문을 싣지 않는다 — 지운 글의 본문이 활동 재생으로 남아 보이면 안 된다(메시지 수정·삭제 스펙 3 반목표). 스트리밍 줄(messageId)은
 * 저장된 글과 1:1 이 아니어서(OpenClaw 는 런 하나가 한 줄로 여러 글을 낸다) 어느 줄이 지운 글인지 가를 수 없다 — 그 런의 본문을
 * 통째로 거른다. 남은 글의 본문은 채널의 글로 그대로 보인다. 조각(…_CONTENT)은 빼고 통째 갈아 끼우기와 서브에이전트 실패 문구는 빈
 * 글로, 줄의 시작·끝은 남긴다.
 * attributed 가 참이 아니면 소속 칸을 모르는 클라이언트 몫이다 — 서브에이전트 안 활동을 빼고 옛 label 을 채운다(서브에이전트 보기 스펙 S17)
 */
export async function listRunEvents(
  db: DbOrTx,
  runId: string,
  afterSeq: number,
  opts: { attributed?: boolean } = {},
): Promise<RunEvent[]> {
  const events = (
    await db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, afterSeq)))
      .orderBy(asc(runEvents.seq))
  ).map((r) => parseStored(RunEvent, r.payload, "run event"));
  const visible = opts.attributed ? events : events.flatMap((e) => withoutAttribution(e) ?? []);
  return withoutDeletedBody(db, runId, visible);
}

/** 답 메시지를 지운 런이면 글·추론 본문을 걷는다 — 재생과, 끝난 런에 이어 붙은 이벤트의 팬아웃이 함께 지난다 */
export async function withoutDeletedBody(db: DbOrTx, runId: string, events: RunEvent[]): Promise<RunEvent[]> {
  return (await runHasDeletedMessage(db, runId)) ? events.flatMap(withoutBody) : events;
}

/** 소속 칸을 모르는 클라이언트가 받을 꼴(S17·S18) — 서브에이전트 안의 활동이면 undefined */
export function withoutAttribution(event: RunEvent): RunEvent | undefined {
  if (subagentRunIdOf(event) !== undefined) return undefined;
  return event.type === "SUBAGENT_STARTED" ? { ...event, label: event.name } : event;
}

async function runHasDeletedMessage(db: DbOrTx, runId: string): Promise<boolean> {
  return (
    (await one(
      db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.runId, runId), isNotNull(messages.deletedAt)))
        .limit(1),
    )) !== undefined
  );
}

function withoutBody(event: RunEvent): RunEvent[] {
  if (event.type === "TEXT_MESSAGE_CONTENT" || event.type === "REASONING_MESSAGE_CONTENT") return [];
  if (event.type === "TEXT_MESSAGE_REPLACE") return [{ ...event, text: "" }];
  // 러너는 서브에이전트의 마지막 글을 실패 문구로 싣기도 한다 — 실패했다는 사실과 code 만 남긴다
  if (event.type === "SUBAGENT_ERROR") return [{ ...event, message: "" }];
  return [event];
}

/** 그 런에 이 type 의 이벤트가 이미 있는가 */
export async function hasRunEvent(db: DbOrTx, runId: string, type: RunEvent["type"]): Promise<boolean> {
  return (
    (await one(
      db
        .select({ id: runEvents.id })
        .from(runEvents)
        .where(and(eq(runEvents.runId, runId), eq(runEvents.type, type)))
        .limit(1),
    )) !== undefined
  );
}

const SUBAGENT_LIFECYCLE = ["SUBAGENT_STARTED", "SUBAGENT_FINISHED", "SUBAGENT_ERROR"] as const;
const subagentRunIdSql = sql<string | null>`${runEvents.payload} ->> 'subagentRunId'`;

/**
 * 그 런에서 시작했고 아직 끝나지 않은 서브에이전트(시작한 차례). exceptLegacy 면 시작에 label 이 실린 것(옛 러너의 기록)을 뺀다 —
 * 옛 러너는 런이 끝난 뒤의 끝을 알리지 않아, 잘 끝난 것도 기록에는 열려 있다
 */
export async function openSubagents(
  db: DbOrTx,
  runId: string,
  opts: { exceptLegacy?: boolean } = {},
): Promise<Set<string>> {
  const rows = await db
    .select({
      type: runEvents.type,
      id: subagentRunIdSql,
      label: sql<string | null>`${runEvents.payload} ->> 'label'`,
    })
    .from(runEvents)
    .where(and(eq(runEvents.runId, runId), inArray(runEvents.type, [...SUBAGENT_LIFECYCLE])))
    .orderBy(asc(runEvents.seq));
  const open = new Set<string>();
  for (const { type, id, label } of rows) {
    if (id === null) continue;
    if (type !== "SUBAGENT_STARTED") open.delete(id);
    else if (!opts.exceptLegacy || label === null) open.add(id);
  }
  return open;
}

/** 그 런의 기록에 이 서브에이전트의 시작이 있는가 — 끝났어도 참 */
export async function hasSubagent(db: DbOrTx, runId: string, subagentRunId: string): Promise<boolean> {
  return (
    (await one(
      db
        .select({ id: runEvents.id })
        .from(runEvents)
        .where(
          and(
            eq(runEvents.runId, runId),
            eq(runEvents.type, "SUBAGENT_STARTED"),
            eq(subagentRunIdSql, subagentRunId),
          ),
        )
        .limit(1),
    )) !== undefined
  );
}

/** 그 서브에이전트의 저장된 이벤트 수 — 시작·안 활동·상한 표지까지 센다(SUBAGENT_EVENTS_MAX 와 견주는 값) */
export async function countSubagentEvents(db: DbOrTx, runId: string, subagentRunId: string): Promise<number> {
  return (
    (
      await one(
        db
          .select({ n: count() })
          .from(runEvents)
          .where(and(eq(runEvents.runId, runId), eq(subagentRunIdSql, subagentRunId))),
      )
    )?.n ?? 0
  );
}

/**
 * 그 연결이 맡은 끝난 런 중 열린 서브에이전트(옛 러너의 기록은 빼고)가 남은 것 — endedSince 뒤에 끝났고 createdBefore 전에 만든 런만
 * 본다. open 은 그 런의 그런 서브에이전트
 */
export async function listRunsWithOpenSubagents(
  db: DbOrTx,
  connectionId: string,
  range: { endedSince: Date; createdBefore: Date },
): Promise<Array<{ run: Run; open: Set<string> }>> {
  return (
    await mapAsync(
      await db
        .selectDistinct({ run: runs })
        .from(runs)
        .innerJoin(runEvents, and(eq(runEvents.runId, runs.id), eq(runEvents.type, "SUBAGENT_STARTED")))
        .where(
          and(
            eq(runs.connectionId, connectionId),
            inArray(runs.status, TERMINAL),
            gte(runs.endedAt, range.endedSince),
            lt(runs.createdAt, range.createdBefore),
          ),
        )
        .orderBy(asc(runs.createdAt), asc(runs.id)),
      async ({ run }) => ({
        run: rowToRun(run),
        open: await openSubagents(db, run.id, { exceptLegacy: true }),
      }),
    )
  ).filter(({ open }) => open.size > 0);
}

/** 끝나지 않은 런, 만든 차례로 — 무엇의 런인지 꼭 좁힌다(DB 에는 여러 조직의 런이 함께 있다) */
export async function listOpenRuns(
  db: DbOrTx,
  of:
    | { workspaceId: string }
    | { channelId: string }
    | { agentId: string }
    | { conversationId: string; agentId?: string },
): Promise<Run[]> {
  return (
    await db
      .select()
      .from(runs)
      .where(
        and(
          notInArray(runs.status, TERMINAL),
          "workspaceId" in of ? inWorkspace(db, of.workspaceId) : undefined,
          "channelId" in of ? eq(runs.channelId, of.channelId) : undefined,
          "conversationId" in of ? eq(runs.conversationId, of.conversationId) : undefined,
          "agentId" in of && of.agentId !== undefined ? eq(runs.agentId, of.agentId) : undefined,
        ),
      )
      .orderBy(asc(runs.createdAt), asc(runs.id))
  ).map(rowToRun);
}

/** 서버 로컬 자정 이후 그 채널에서 만든 런 수 */
export async function countRunsToday(db: DbOrTx, channelId: string, now: Date): Promise<number> {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const row = await one(
    db
      .select({ n: count() })
      .from(runs)
      .where(and(eq(runs.channelId, channelId), gte(runs.createdAt, midnight))),
  );
  return row?.n ?? 0;
}

/** runs 에는 워크스페이스 칸이 없다 — 채널로 좁힌다 */
function inWorkspace(db: DbOrTx, workspaceId: string) {
  return inArray(
    runs.channelId,
    db.select({ id: channels.id }).from(channels).where(eq(channels.workspaceId, workspaceId)),
  );
}

/** 서버 현지 자정 이후 그 워크스페이스에서 만든 런 수(상태 무관) */
export async function countRunsTodayInWorkspace(db: DbOrTx, workspaceId: string, now: Date): Promise<number> {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const row = await one(
    db
      .select({ n: count() })
      .from(runs)
      .where(and(gte(runs.createdAt, midnight), inWorkspace(db, workspaceId))),
  );
  return row?.n ?? 0;
}

/** 같은 rootMessageId 체인의 relayHash 집합 */
export async function chainHashes(db: DbOrTx, rootMessageId: string): Promise<Set<string>> {
  const rows = await db
    .select({ relayHash: runs.relayHash })
    .from(runs)
    .where(and(eq(runs.rootMessageId, rootMessageId), isNotNull(runs.relayHash)));
  return new Set(rows.flatMap((r) => (r.relayHash === null ? [] : [r.relayHash])));
}

/** 그 런이 만든 메시지 id (seq 순) — RUN_FINISHED.messageIds */
export async function listRunMessageIds(db: DbOrTx, runId: string): Promise<string[]> {
  return (
    await db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.runId, runId))
      .orderBy(asc(messages.seq))
  ).map((r) => r.id);
}
