import { type BoardItemBrief, type BoardItemStartBody, boardBrief } from "@dodok/shared";
import { and, eq, ne } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { one } from "../../db/client";
import { agents, boardItemLinks, boardItems, boards } from "../../db/schema";
import { apiError } from "../../http/errors";
import { getAgent, isAgentActive } from "../agents/service";
import { listMembers } from "../channels/service";
import { isConversationClosed } from "../conversations/store";
import type { SubsessionService } from "../subsessions/service";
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
import { type BoardItem, getItem, itemDetail, othersWrote, readableItem } from "./store";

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
  return db.section(async () => {
    const item = await writableItem(deps, caller, itemId);
    if (input.contentVersion !== item.contentVersion)
      throw apiError("CONFLICT", "맡길 내용이 바뀌었습니다. 다시 읽고 맡기세요", {
        item: await itemDetail(db, item),
      });
    if (!canMove("start", item.status))
      throw apiError(
        "CONFLICT",
        isClosed(item.status) ? "닫힌 항목입니다. 다시 연 뒤 맡기세요" : "이미 진행 중인 항목입니다",
      );
    if ((await leftoversOf(deps, item)).some((l) => l.kind === "working"))
      throw apiError("CONFLICT", "이미 에이전트가 실행 중인 항목입니다");
    const agent = (await candidates(deps, item.channelId)).find((a) => a.id === input.agentId);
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
    // 현황판 세션을 새로 만들기 전에 — 거절된 요청이 세션을 남기지 않게
    await deps.subsessions.assertCanOpen(item.channelId, caller.by.id);
    const parent = await boardSession(deps, item, caller.by.id);
    const opened = await deps.subsessions.openByPerson({
      userId: caller.by.id,
      parentConversationId: parent,
      targets: [
        {
          agentId: agent.id,
          brief: briefOf(item),
          title: Array.from(item.title).slice(0, SUBSESSION_TITLE_MAX).join("").trim(),
        },
      ],
      // 실행이 나가기 전에 잇는다 — 보내는 글을 만들 때 이미 현황판의 글인 것을 알아야 한다(auth/channel-access.ts linkedConversationIds)
      onCreated: async (conversationId) => {
        await db.insert(boardItemLinks).values({
          id: uuidv7(),
          itemId: item.id,
          kind: "conversation",
          conversationId,
          createdAt: nowOf(deps),
        });
        await apply(
          deps,
          item,
          {
            ...SETTLED,
            status: "in_progress",
            assigneeType: "agent",
            assigneeId: agent.id,
            sponsorUserId: caller.by.id,
          },
          { kind: "started", by: caller.by, agentId: agent.id },
        );
      },
    });
    const subsession = opened.subsessions[0];
    if (!subsession) throw apiError("INTERNAL", "서브세션을 열지 못했습니다");
    // 여는 동안 판정이 먼저 옮겼을 수 있다
    let next = (await getItem(db, item.id))!;
    // 서브세션은 열렸지만 실행이 서지 못했다 — 기다릴 것이 없다. 맡긴 사람이 보고 있으니 알림도 없다
    const blocked = opened.blocked.find((b) => b.conversationId === subsession.conversationId);
    if (blocked && next.status === "in_progress") {
      const text = blocked.reason === "run_limit" ? NOT_STARTED.run_limit : NOT_STARTED.open_failed;
      next = await apply(
        deps,
        next,
        { ...SETTLED, status: "needs_you", attentionReason: "stalled", attentionText: text },
        { kind: "stalled", text },
      );
    }
    await refreshSubsessions(deps, item.id);
    return next;
  });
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
