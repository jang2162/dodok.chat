import { and, count, eq, gte } from "drizzle-orm";
import type { ChannelPost } from "@dodok/shared";
import { agentOnConnection } from "../../adapters/connection";
import { AdapterError } from "../../adapters/types";
import { isPrivateChannel } from "../../auth/channel-access";
import { type DbOrTx, one, sole } from "../../db/client";
import { agents, conversations, messages } from "../../db/schema";
import { apiError } from "../../http/errors";
import { getAgent, isAgentActive, providerAgentIdIs } from "../agents/service";
import { startOfDay } from "../automations/schedule";
import { getChannel, listMembers } from "../channels/service";
import { sessionAgentIds } from "../conversations/invited-agents";
import { dmReadOnlyReason } from "../dms/service";
import type { PickConversation } from "../messages/service";
import { getOpsSettings } from "../ops/settings";
import { pickProactiveSession } from "./proactive-sessions";

// 에이전트가 먼저 보내는 글(OpenClaw 자동화의 announce) — 사람이 시킨 실행이 아니라서 받는 곳을 서버가 정한다. 저장과 같은 구역에서 부른다:
// 사이에 다른 글이나 닫기·보관이 끼지 않아야 한도와 범위가 맞다

// 없는 곳, 볼 수 없는 곳은 모두 같은 글이다 — 다르게 말하면 그곳이 있다는 것이 드러난다. 그래서 받은 것이 채널 ID 였는지도 말하지 않는다
const NO_SESSION =
  "이 에이전트가 글을 보낼 수 있는 대화가 아닙니다. 채널 ID가 아니라 세션 ID(session:<ID>)가 필요하고, 에이전트가 그 채널의 멤버이거나 그 세션에 초대되어 있어야 합니다. 세션 ID는 list_conversations로 찾을 수 있습니다. 채널에 새 세션으로 올리려면 dodok 플러그인 0.12.0 이상에서 channel:<채널 ID>를 쓰세요";
const NO_CHANNEL =
  "이 에이전트가 글을 보낼 수 있는 채널이 아닙니다. 채널 메뉴의 ‘채널 ID 복사’로 복사한 ID(channel:<ID>)가 필요하고, 에이전트가 그 채널의 멤버여야 합니다";

const refused = (message: string) => new AdapterError("FORBIDDEN", message);

export type ProactiveInput = {
  providerAgentId: string;
  connectionId: string;
  /** channelPost 가 있으면 채널 id(옛 작업은 `channel:` 뒤에 세션 id 를 적기도 했다) */
  conversationId: string;
  channelPost?: ChannelPost | undefined;
  /** 작업 이름을 모를 때 제목의 재료 */
  text: string;
  now: Date;
  /** 에이전트가 고른 세션을 쓸 수 없어 기본 자리로 보냈다 — 까닭은 주지 않는다. 있는 세션인지가 기록에 남는다 */
  onPickIgnored?: () => void;
};

/** 보낼 수 있으면 그 에이전트와 올릴 세션, 아니면 까닭을 적어 던진다. 받는 곳보다 에이전트를 먼저 본다 — 순서가 바뀌면 그곳이 있는지 드러난다 */
export async function proactiveTarget(
  db: DbOrTx,
  input: ProactiveInput,
): Promise<{ agentId: string; conversationId: string | PickConversation }> {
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

  const { channelPost, now } = input;
  const notThere = channelPost ? NO_CHANNEL : NO_SESSION;
  const asChannel = channelPost && (await getChannel(db, input.conversationId));
  // `channel:<세션 ID>` 는 0.17.0 까지 세션을 적던 꼴이다. `/daily` 와 `/2w` 는 그때 없었으니 채널만 받는다
  const conversation =
    asChannel || channelPost?.daily || channelPost?.period
      ? undefined
      : await one(db.select().from(conversations).where(eq(conversations.id, input.conversationId)));
  const channel = asChannel ?? (conversation && (await getChannel(db, conversation.channelId)));
  if (!channel) throw refused(notThere);
  const seated =
    channel.kind === "dm"
      ? channel.dmAgentId === agent.id
      : conversation
        ? (await sessionAgentIds(db, { channelId: channel.id, conversationId: conversation.id })).includes(
            agent.id,
          )
        : (await listMembers(db, channel.id)).some(
            (m) => m.memberType === "agent" && m.memberId === agent.id,
          );
  if (!seated) throw refused(notThere);
  if (isPrivateChannel(channel)) throw refused("비공개 채널에는 자동으로 보낼 수 없습니다");
  if (channel.kind === "direct") throw refused("그룹 DM에는 자동으로 보낼 수 없습니다");
  if (channel.archivedAt !== null) throw refused("보관한 채널에는 보낼 수 없습니다");
  if (conversation && conversation.parentConversationId !== null)
    throw refused("서브세션에는 자동으로 보낼 수 없습니다. 본 세션으로 보내세요");
  if (conversation && conversation.closedAt !== null)
    throw refused("닫힌 세션에는 보낼 수 없습니다. 열린 세션의 ID로 바꾸세요");
  if ((await dmReadOnlyReason(db, channel)) !== null) throw refused("읽기 전용인 DM에는 보낼 수 없습니다");

  const { dailyProactiveLimit: limit, timeZone } = await getOpsSettings(db, agent.workspaceId);
  if (limit !== null) {
    // 채널로 보내면 세션이 늘 새로 생길 수 있어 세션마다 세면 한도가 뜻이 없다
    const { sent } = await sole(
      db
        .select({ sent: count() })
        .from(messages)
        .where(
          and(
            eq(messages.proactive, true),
            conversation ? eq(messages.conversationId, conversation.id) : eq(messages.channelId, channel.id),
            eq(messages.authorId, agent.id),
            gte(messages.createdAt, startOfDay(timeZone, now)),
          ),
        ),
    );
    if (sent >= limit)
      throw refused(
        `이 ${conversation ? "대화" : "채널"}에 하루에 자동으로 보낼 수 있는 글(${limit}개)을 모두 보냈습니다. 내일 0시(${timeZone})부터 다시 보낼 수 있습니다`,
      );
  }
  if (conversation || !channelPost) return { agentId: agent.id, conversationId: input.conversationId };
  return {
    agentId: agent.id,
    conversationId: pickProactiveSession({
      channelId: channel.id,
      agentId: agent.id,
      post: channelPost,
      text: input.text,
      now,
      timeZone,
      mayOpen: channel.sessionPolicy.create === "members",
      onPickIgnored: input.onPickIgnored ?? (() => undefined),
    }),
  };
}
