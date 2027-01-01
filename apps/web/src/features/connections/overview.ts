import type { AdapterStatus, SetupStatus } from "@dodok/shared";
import type { ConnectionTree, TreeConnection, TreeProject } from "./tree";

/** 「연결 상태」 의 줄 하나 */
export type ConnectionLine = {
  node: TreeConnection;
  agents: number;
  /** 상태 말고 더 확인할 것 — 플러그인 끊김, 검증하지 않은 버전. 까닭은 그 상세가 적는다 */
  problems: string[];
  /** 사람이 확인해야 하는가. 러너는 사람의 컴퓨터라 끊겨 있는 것은 문제가 아니다 */
  attention: boolean;
};

/** 이 연결의 에이전트 수 — 프로젝트와 워크트리의 것, 봇까지 */
export function agentCount(node: TreeConnection): number {
  if (node.kind === "gateway") return node.agents.length;
  const inProject = (p: TreeProject): number =>
    p.agents.length + p.worktrees.reduce((n, w) => n + inProject(w), 0);
  return node.agents.length + node.bots.length + node.projects.reduce((n, p) => n + inProject(p), 0);
}

type Bridges = ReadonlyMap<string, "connected" | "down">;

/** Gateway 마다의 플러그인 상태 — 누구나 받는 어댑터 상태에서 */
export const bridgesOf = (status: AdapterStatus | undefined): Bridges =>
  new Map(status?.provider === "openclaw" ? status.gateways.map((g) => [g.id, g.bridge]) : []);

/** 폐기한 러너를 뺀 모든 연결. 확인할 것이 앞이고, 그 안에서는 트리의 차례다 */
export function connectionLines(
  tree: ConnectionTree,
  bridges: Bridges,
  /** 관리하는 Gateway 만 있다 */
  setup: SetupStatus | undefined,
): ConnectionLine[] {
  const lines = [...tree.mine, ...tree.others]
    .filter((node) => node.state !== "revoked")
    .map((node): ConnectionLine => {
      const problems: string[] = [];
      if (node.kind === "gateway" && node.state !== "off" && node.state !== "approval") {
        if (bridges.get(node.id) === "down") problems.push("플러그인 연결 안 됨");
        if (setup?.gateways.find((g) => g.id === node.id)?.gateway.drift) problems.push("버전 확인 필요");
      }
      const down =
        node.kind === "gateway" && node.state !== null && node.state !== "connected" && node.state !== "off";
      return { node, agents: agentCount(node), problems, attention: down || problems.length > 0 };
    });
  return [...lines.filter((l) => l.attention), ...lines.filter((l) => !l.attention)];
}

/** 모두를 한 줄로 */
export function overviewText(lines: readonly ConnectionLine[]): string {
  const attention = lines.filter((l) => l.attention).length;
  if (attention > 0) return `확인할 연결이 ${attention}개 있습니다`;
  const offline = lines.filter((l) => l.node.kind === "runner" && l.node.state === "disconnected").length;
  if (offline > 0) return `문제가 없습니다. 러너 ${offline}대는 꺼져 있거나 연결되지 않았습니다.`;
  const on = lines.filter((l) => l.node.state !== "off").length;
  return on < lines.length ? `켜진 연결 ${on}개가 모두 정상입니다` : `연결 ${on}개가 모두 정상입니다`;
}
