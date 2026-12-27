import { and, eq, isNull } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { agents, channelMembers } from "../../db/schema";
import type { AdapterRegistry } from "../../adapters/registry";

export type DocumentAgents = { registry: Pick<AdapterRegistry, "forAgent"> };

/**
 * 말로 부탁하면 문서를 만들어 줄 에이전트가 있는가 — 켜져 있고, 지금 연결된 러너나 플러그인이 문서 도구를 안다고 알린 것. 없으면 화면이
 * 「문서로 만들기」 를 누르는 길을 안내한다
 */
export async function agentsPublish(
  db: DbOrTx,
  { registry }: DocumentAgents,
  workspaceId: string,
  channelId: string | undefined,
): Promise<boolean> {
  const live = and(eq(agents.workspaceId, workspaceId), eq(agents.enabled, true), isNull(agents.archivedAt));
  const columns = {
    provider: agents.provider,
    providerAgentId: agents.providerAgentId,
    gatewayId: agents.gatewayId,
    runnerTokenId: agents.runnerTokenId,
  };
  const rows =
    channelId === undefined
      ? await db.select(columns).from(agents).where(live)
      : await db
          .select(columns)
          .from(agents)
          .innerJoin(
            channelMembers,
            and(
              eq(channelMembers.memberId, agents.id),
              eq(channelMembers.memberType, "agent"),
              eq(channelMembers.channelId, channelId),
            ),
          )
          .where(live);
  return rows.some((a) => {
    try {
      return registry.forAgent(a).supports(a.providerAgentId, a.runnerTokenId ?? a.gatewayId, "documents");
    } catch {
      return false; // 맡은 어댑터가 없다
    }
  });
}
