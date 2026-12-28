import {
  type BoardActor,
  type BoardItemBrief,
  type BoardItemStartBody,
  boardBrief,
  type Run,
  type SubsessionTarget,
} from "@dodok/shared";
import { and, eq, ne, notExists } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { one } from "../../db/client";
import { agents, boardItemLinks, boardItems, boards, boardWakes } from "../../db/schema";
import { apiError } from "../../http/errors";
import { getAgent, isAgentActive } from "../agents/service";
import { listMembers } from "../channels/service";
import { isConversationClosed } from "../conversations/store";
import type { OpenSubsessionsResult, SubsessionService } from "../subsessions/service";
import type { AgentBoardCaller } from "./agent-tools";
import { canMove, isClosed } from "./rules";
import {
  announceSession,
  apply,
  type BoardCaller,
  type BoardDeps,
  leftoversOf,
  nowOf,
  openBoardSession,
  refreshSubsessions,
  SETTLED,
  writableItem,
} from "./service";
import {
  type BoardItem,
  getItem,
  isWokenBy,
  itemDetail,
  itemNotFound,
  itemOfConversation,
  liveWakeSql,
  othersWrote,
  readableItem,
} from "./store";

export type BoardStartDeps = BoardDeps & {
  subsessions: Pick<SubsessionService, "openByPerson" | "assertCanOpen">;
};

/** 서브세션의 제목은 항목의 제목보다 짧다(ConversationTitle) */
const SUBSESSION_TITLE_MAX = 80;
export const NOT_STARTED = {
  run_limit: "오늘 실행 한도에 도달해 에이전트를 실행하지 못했습니다.",
  open_failed: "서버 오류로 에이전트를 실행하지 못했습니다.",
} as const;

type Busy = { agentId: string; projectId: string | null; number: number | null; channelId: string };

/** 에이전트가 하고 있는 다른 항목 — 조직 전체에서. 같은 폴더를 쓰면 채널이 달라도 섞인다 */
async function busyAgents(deps: BoardDeps, exceptItemId: string): Promise<Busy[]> {
  return deps.db
    .select({
      agentId: agents.id,
      projectId: agents.runnerProjectId,
      number: boardItems.number,
      channelId: boards.channelId,
    })
    .from(boardItems)
    .innerJoin(boards, eq(boards.id, boardItems.boardId))
    .innerJoin(agents, eq(agents.id, boardItems.assigneeId))
    .where(
      and(
        eq(boardItems.status, "in_progress"),
        eq(boardItems.assigneeType, "agent"),
        ne(boardItems.id, exceptItemId),
        // 담당 봇이 결과나 기다리던 것을 보고 있는 항목 — 맡은 에이전트의 일은 끝났다
        notExists(
          deps.db
            .select({ id: boardWakes.id })
            .from(boardWakes)
            .where(and(eq(boardWakes.itemId, boardItems.id), ne(boardWakes.kind, "answer"), liveWakeSql)),
        ),
      ),
    );
}
const busyWith = (busy: readonly Busy[], agent: { id: string; projectId: string | null }) =>
  busy.find((b) => b.agentId === agent.id || (b.projectId !== null && b.projectId === agent.projectId));

/** 이 채널에서 맡길 수 있는 에이전트 — 채널 멤버이고 켜져 있다 */
async function candidates(deps: BoardDeps, channelId: string) {
  const out: { id: string; projectId: string | null }[] = [];
  for (const m of await listMembers(deps.db, channelId)) {
    if (m.memberType !== "agent") continue;
    const agent = await getAgent(deps.db, m.memberId);
    if (!agent || !isAgentActive(agent)) continue;
    const row = await one(
      deps.db.select({ projectId: agents.runnerProjectId }).from(agents).where(eq(agents.id, agent.id)),
    );
    out.push({ id: agent.id, projectId: row?.projectId ?? null });
  }
  return out;
}

const briefOf = (item: BoardItem): string => boardBrief(item);

/** 맡기기 전에 보는 것 — 에이전트가 받을 글 그대로 */
export async function briefFor(
  deps: BoardDeps,
  caller: BoardCaller,
  itemId: string,
): Promise<BoardItemBrief> {
  const item = await readableItem(deps.db, caller.reader, itemId);
  const busy = await busyAgents(deps, item.id);
  return {
    brief: briefOf(item),
    contentVersion: item.contentVersion,
    updatedBy: { type: item.contentUpdatedByType, id: item.contentUpdatedById },
    updatedAt: item.contentUpdatedAt.toISOString(),
    othersWrote: await othersWrote(deps.db, item.id, caller.by.id),
    busy: (await candidates(deps, item.channelId)).flatMap((agent) => {
      const at = busyWith(busy, agent);
      // 다른 채널의 번호는 이 채널의 번호와 헷갈린다
      return at ? [{ agentId: agent.id, number: at.channelId === item.channelId ? at.number : null }] : [];
    }),
  };
}

/** 이 항목을 이 에이전트에게 맡길 수 있는가 — 아니면 던진다. 맡기는 것과 한 구역에서 부른다 */
async function assertStartable(
  deps: BoardDeps,
  caller: BoardCaller,
  item: BoardItem,
  agentId: string,
): Promise<{ id: string }> {
  // 답을 받고 이어 하는 실행은 그 항목이 이미 진행 중이다 — 도는 것이 자기뿐이면 그 자리에서 맡길 수 있다
  const root = caller.run?.rootMessageId;
  const continuing =
    item.status === "in_progress" && root !== undefined && (await isWokenBy(deps.db, item.id, root));
  if (!continuing && !canMove("start", item.status))
    throw apiError(
      "CONFLICT",
      isClosed(item.status)
        ? "닫힌 항목입니다. 다시 연 뒤 맡기세요"
        : item.status === "suggested"
          ? "먼저 예정에 추가하세요"
          : "이미 진행 중인 항목입니다",
    );
  if ((await leftoversOf(deps, item, caller)).some((l) => l.kind === "working"))
    throw apiError("CONFLICT", "이미 에이전트가 실행 중인 항목입니다");
  const agent = (await candidates(deps, item.channelId)).find((a) => a.id === agentId);
  if (!agent) throw apiError("VALIDATION", "이 채널에서 맡길 수 없는 에이전트입니다");
  const busy = busyWith(await busyAgents(deps, item.id), agent);
  if (busy) {
    const number = busy.channelId === item.channelId ? busy.number : null;
    throw apiError(
      "CONFLICT",
      number === null
        ? "이 에이전트는 다른 채널의 항목을 하고 있습니다"
        : `이 에이전트는 ${number}번을 하고 있습니다`,
      { busy: { number } },
    );
  }
  return agent;
}

/** 서브세션을 항목에 잇고 진행 중으로 — 첫 글과 실행이 서기 전에 부른다(보내는 글을 만들 때 이미 현황판의 일인 것을 알아야 한다) */
async function attach(
  deps: BoardDeps,
  item: BoardItem,
  o: { conversationId: string; agentId: string; by: BoardActor; sponsorUserId: string },
): Promise<void> {
  await deps.db.insert(boardItemLinks).values({
    id: uuidv7(),
    itemId: item.id,
    kind: "conversation",
    conversationId: o.conversationId,
    createdAt: nowOf(deps),
  });
  await apply(
    deps,
    item,
    {
      ...SETTLED,
      status: "in_progress",
      assigneeType: "agent",
      assigneeId: o.agentId,
      sponsorUserId: o.sponsorUserId,
    },
    { kind: "started", by: o.by, agentId: o.agentId },
  );
}

/** 서브세션은 열렸지만 실행이 서지 못했다 — 기다릴 것이 없다. 맡긴 쪽이 결과를 보고 있으니 알림도 없다 */
async function notStarted(deps: BoardDeps, itemId: string, reason: string | undefined): Promise<BoardItem> {
  // 여는 동안 판정이 먼저 옮겼을 수 있다
  const item = (await getItem(deps.db, itemId))!;
  if (reason === undefined || item.status !== "in_progress") return item;
  const text = reason === "run_limit" ? NOT_STARTED.run_limit : NOT_STARTED.open_failed;
  return apply(
    deps,
    item,
    { ...SETTLED, status: "needs_you", attentionReason: "stalled", attentionText: text },
    { kind: "stalled", text },
  );
}

/**
 * 에이전트에게 맡긴다 — 확인한 글(contentVersion)이 그대로일 때만. 바쁜지 보는 것부터 서브세션을 열고 항목에 적는 것까지 한 구역이라 두
 * 사람이 동시에 맡겨도 하나만 된다. 권한은 세션을 만들 수 있는 사람(서브세션 서비스가 본다)
 */
export async function startItem(
  deps: BoardStartDeps,
  caller: BoardCaller,
  itemId: string,
  input: BoardItemStartBody,
): Promise<BoardItem> {
  const { db } = deps;
  const { userId } = caller;
  if (userId === null) throw apiError("FORBIDDEN", "사람만 맡길 수 있습니다");
  return db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    if (input.contentVersion !== item.contentVersion)
      throw apiError("CONFLICT", "맡길 내용이 바뀌었습니다. 다시 읽고 맡기세요", {
        item: await itemDetail(db, item, caller.userId),
      });
    const agent = await assertStartable(deps, caller, item, input.agentId);
    // 현황판 세션을 새로 만들기 전에 — 거절된 요청이 세션을 남기지 않게
    await deps.subsessions.assertCanOpen(item.channelId, userId);
    const parent = await boardSession(deps, item, userId);
    const opened = await deps.subsessions.openByPerson({
      userId,
      parentConversationId: parent,
      targets: [
        {
          agentId: agent.id,
          brief: briefOf(item),
          title: Array.from(item.title).slice(0, SUBSESSION_TITLE_MAX).join("").trim(),
        },
      ],
      onCreated: (conversationId) =>
        attach(deps, item, {
          conversationId,
          agentId: agent.id,
          by: caller.by,
          sponsorUserId: userId,
        }),
    });
    const subsession = opened.subsessions[0];
    if (!subsession) throw apiError("INTERNAL", "서브세션을 열지 못했습니다");
    const blocked = opened.blocked.find((b) => b.conversationId === subsession.conversationId);
    const next = await notStarted(deps, item.id, blocked?.reason);
    await refreshSubsessions(deps, item.id);
    return next;
  });
}

type AgentTarget = SubsessionTarget & { boardItemId?: string | undefined };
/** 서브세션 서비스는 항목을 모른다 */
export function plainTarget(target: AgentTarget): SubsessionTarget {
  const plain = { ...target };
  delete plain.boardItemId;
  return plain;
}

/**
 * 에이전트가 open_subsessions 로 맡긴다 — 대상에 항목이 있으면 화면에서 맡긴 것과 같은 규칙으로 잇는다. 요청한 사람이 있는 실행만 여기까지
 * 온다(서브세션 서비스가 본다). 하나라도 맡길 수 없으면 아무것도 열지 않는다
 */
export async function openForItems(
  deps: BoardDeps & { subsessions: Pick<SubsessionService, "openByAgent"> },
  caller: AgentBoardCaller & { userId: string },
  run: Run,
  targets: readonly AgentTarget[],
): Promise<OpenSubsessionsResult> {
  const { db } = deps;
  return db.section(async () => {
    const items = new Map<number, { item: BoardItem; agentId: string }>();
    for (const [i, t] of targets.entries()) {
      if (t.boardItemId === undefined) continue;
      const item = await writableItem(deps, caller, t.boardItemId);
      if (item.channelId !== caller.channelId) throw itemNotFound();
      const agentId = t.agentId ?? (await agentIdOf(deps, item.workspaceId, t.handle ?? ""));
      const { id } = await assertStartable(deps, caller, item, agentId);
      if ([...items.values()].some((x) => x.item.id === item.id || x.agentId === id))
        throw apiError("VALIDATION", "한 항목은 한 대상에게, 한 에이전트에게는 한 항목만 맡길 수 있습니다");
      items.set(i, { item, agentId: id });
    }
    const opened = await deps.subsessions.openByAgent({
      run,
      targets: targets.map(plainTarget),
      onCreated: async (conversationId, index) => {
        const at = items.get(index);
        if (at)
          await attach(deps, at.item, {
            conversationId,
            agentId: at.agentId,
            by: caller.by,
            sponsorUserId: caller.userId,
          });
      },
    });
    for (const b of opened.blocked) {
      const at = b.conversationId === undefined ? undefined : await itemOfConversation(db, b.conversationId);
      if (at) await notStarted(deps, at.id, b.reason);
    }
    for (const { item } of items.values()) await refreshSubsessions(deps, item.id);
    return opened;
  });
}

async function agentIdOf(deps: BoardDeps, workspaceId: string, handle: string): Promise<string> {
  const row = await one(
    deps.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.handle, handle.replace(/^@/, "")))),
  );
  return row?.id ?? "";
}

/** 현황판 세션 — 누가 닫았으면 새로 만들어 옮긴다. 앞의 서브세션은 앞 세션 아래에 그대로 있다 */
async function boardSession(deps: BoardDeps, item: BoardItem, userId: string): Promise<string> {
  const board = (await one(deps.db.select().from(boards).where(eq(boards.id, item.boardId))))!;
  if (!(await isConversationClosed(deps.db, board.conversationId))) return board.conversationId;
  const id = await openBoardSession(deps, board.channelId, userId);
  await deps.db.update(boards).set({ conversationId: id }).where(eq(boards.id, board.id));
  await announceSession(deps, id);
  return id;
}
