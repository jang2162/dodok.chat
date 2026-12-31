import { and, count, eq, gte } from "drizzle-orm";
import { agentOnConnection } from "../../adapters/connection";
import { AdapterError } from "../../adapters/types";
import { isPrivateChannel } from "../../auth/channel-access";
import { type DbOrTx, one, sole } from "../../db/client";
import { agents, conversations, messages } from "../../db/schema";
import { apiError } from "../../http/errors";
import { getAgent, isAgentActive, providerAgentIdIs } from "../agents/service";
import { startOfDay } from "../automations/schedule";
import { getChannel } from "../channels/service";
import { sessionAgentIds } from "../conversations/invited-agents";
import { dmReadOnlyReason } from "../dms/service";
import { getOpsSettings } from "../ops/settings";

// 에이전트가 먼저 보내는 글(OpenClaw 자동화의 announce) — 사람이 시킨 실행이 아니라서 받는 곳을 서버가 정한다. 저장과 같은 구역에서 부른다:
// 사이에 다른 글이나 닫기·보관이 끼지 않아야 한도와 범위가 맞다

/** 없는 대화, 볼 수 없는 대화, 채널 ID 가 모두 이 글이다 — 다르게 말하면 그 대화가 있다는 것이 드러난다 */
const NOT_THERE =
  "이 에이전트가 글을 보낼 수 있는 대화가 아닙니다. 채널 ID가 아니라 세션 ID(session:<ID>)가 필요하고, 에이전트가 그 채널의 멤버이거나 그 세션에 초대되어 있어야 합니다. 세션 ID는 list_conversations로 찾을 수 있습니다";

const refused = (message: string) => new AdapterError("FORBIDDEN", message);

/** 보낼 수 있으면 그 에이전트의 id, 아니면 까닭을 적어 던진다. 대화를 보기 전에 에이전트부터 본다 — 순서가 바뀌면 대화가 있는지 드러난다 */
export async function assertProactiveTarget(
  db: DbOrTx,
  input: { providerAgentId: string; connectionId: string; conversationId: string; now: Date },
): Promise<string> {
  const agentId = (
    await one(
      db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.provider, "openclaw"),
            agentOnConnection("openclaw", input.connectionId),
            providerAgentIdIs(input.providerAgentId),
          ),
        ),
    )
  )?.id;
  const agent = agentId === undefined ? undefined : await getAgent(db, agentId);
  if (!agent) throw apiError("NOT_FOUND", "이 Gateway에 등록한 에이전트가 아닙니다");
  if (!isAgentActive(agent)) throw refused("꺼져 있거나 보관한 에이전트는 글을 보낼 수 없습니다");

  const { conversationId } = input;
  const conversation = await one(db.select().from(conversations).where(eq(conversations.id, conversationId)));
  const channel = conversation && (await getChannel(db, conversation.channelId));
  if (!conversation || !channel) throw refused(NOT_THERE);
  const seated =
    channel.kind === "dm"
      ? channel.dmAgentId === agent.id
      : (await sessionAgentIds(db, { channelId: channel.id, conversationId })).includes(agent.id);
  if (!seated) throw refused(NOT_THERE);
  if (isPrivateChannel(channel)) throw refused("비공개 채널에는 자동으로 보낼 수 없습니다");
  if (channel.kind === "direct") throw refused("그룹 DM에는 자동으로 보낼 수 없습니다");
  if (channel.archivedAt !== null) throw refused("보관한 채널에는 보낼 수 없습니다");
  if (conversation.parentConversationId !== null)
    throw refused("서브세션에는 자동으로 보낼 수 없습니다. 본 세션으로 보내세요");
  if (conversation.closedAt !== null)
    throw refused("닫힌 세션에는 보낼 수 없습니다. 열린 세션의 ID로 바꾸세요");
  if ((await dmReadOnlyReason(db, channel)) !== null) throw refused("읽기 전용인 DM에는 보낼 수 없습니다");

  const { dailyProactiveLimit: limit, timeZone } = await getOpsSettings(db, agent.workspaceId);
  if (limit !== null) {
    const { sent } = await sole(
      db
        .select({ sent: count() })
        .from(messages)
        .where(
          and(
            eq(messages.proactive, true),
            eq(messages.conversationId, conversationId),
            eq(messages.authorId, agent.id),
            gte(messages.createdAt, startOfDay(timeZone, input.now)),
          ),
        ),
    );
    if (sent >= limit)
      throw refused(
        `이 대화에 하루에 자동으로 보낼 수 있는 글(${limit}개)을 모두 보냈습니다. 내일 0시(${timeZone})부터 다시 보낼 수 있습니다`,
      );
  }
  return agent.id;
}
