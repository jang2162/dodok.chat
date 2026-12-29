import { type BoardSettings, compareVersions } from "@dodok/shared";
import type { GatewaySetupEntry } from "@dodok/openclaw-adapter";
import type { RunnerAdapter } from "@dodok/runner-adapter";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { AdapterRegistry } from "../../adapters/registry";
import type { DbOrTx } from "../../db/client";
import { agents, channelMembers, gateways, runnerTokens } from "../../db/schema";
import type { BoardRow } from "./store";

/** 설정 창이 묻는 연결의 지금 */
export type BoardConnections = {
  registry: Pick<AdapterRegistry, "forAgent">;
  gatewayDetails: () => GatewaySetupEntry[];
  runners: Pick<RunnerAdapter, "runnerInfo"> | null;
};
/** 현황판 도구가 처음 든 버전 — 이보다 옛것은 추가도 하지 못한다 */
const BOARD_SINCE = { runner: "0.21.0", gateway: "0.4.0" } as const;

/**
 * 옛 버전이라 스스로 추가하지 못하거나 현황판을 아예 쓰지 못하는 에이전트. 시켜도 「할 수 없다」 는 답만 와서 까닭을 알 길이 여기뿐이다. 연결이
 * 끊긴 것은 버전을 몰라 적지 않는다
 */
export async function boardSettings(
  db: DbOrTx,
  { registry, gatewayDetails, runners }: BoardConnections,
  board: BoardRow,
): Promise<Pick<BoardSettings, "outdated">> {
  const rows = await db
    .select({
      id: agents.id,
      provider: agents.provider,
      providerAgentId: agents.providerAgentId,
      gatewayId: agents.gatewayId,
      runnerTokenId: agents.runnerTokenId,
      gateway: gateways.name,
      runner: runnerTokens.label,
    })
    .from(agents)
    .innerJoin(
      channelMembers,
      and(
        eq(channelMembers.memberId, agents.id),
        eq(channelMembers.memberType, "agent"),
        eq(channelMembers.channelId, board.channelId),
      ),
    )
    .leftJoin(gateways, eq(gateways.id, agents.gatewayId))
    .leftJoin(runnerTokens, eq(runnerTokens.id, agents.runnerTokenId))
    .where(and(eq(agents.enabled, true), isNull(agents.archivedAt)))
    .orderBy(asc(agents.handle));
  const plugins = new Map(gatewayDetails().map((g) => [g.id, g.bridge.plugin?.version]));
  return {
    outdated: rows.flatMap((a): BoardSettings["outdated"] => {
      const via = a.runnerTokenId === null ? "gateway" : "runner";
      const version =
        a.runnerTokenId === null
          ? plugins.get(a.gatewayId ?? "")
          : runners?.runnerInfo(a.runnerTokenId)?.runnerVersion;
      if (version === undefined) return [];
      try {
        if (registry.forAgent(a).supports(a.providerAgentId, a.runnerTokenId ?? a.gatewayId, "boardSelfAdd"))
          return [];
      } catch {
        return []; // 맡은 어댑터가 없다
      }
      return [
        {
          agentId: a.id,
          lacks: compareVersions(version, BOARD_SINCE[via]) < 0 ? "board" : "selfAdd",
          via,
          name: a.runner ?? a.gateway ?? "",
        },
      ];
    }),
  };
}
