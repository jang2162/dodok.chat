import type { OpenClawGatewayStatus, SetupStatus } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { statusOf } from "../../../test/setupServer";
import { connectionLines, overviewText } from "./overview";
import type { ConnectionTree, GatewayState, RunnerState, TreeConnection } from "./tree";

const gateway = (id: string, state: GatewayState | null = "connected"): TreeConnection => ({
  kind: "gateway",
  id,
  name: id,
  state,
  ownerUserId: null,
  approved: true,
  agents: [],
});
const runner = (id: string, state: RunnerState | null = "connected"): TreeConnection => ({
  kind: "runner",
  id,
  label: id,
  state,
  ownerUserId: null,
  projects: [],
  bots: [],
  agents: [],
});
const treeOf = (...mine: TreeConnection[]): ConnectionTree => ({
  mine,
  others: [],
  orphaned: [],
  archived: [],
});
const bridges = (over: Record<string, OpenClawGatewayStatus["bridge"]> = {}) => new Map(Object.entries(over));
const lines = (tree: ConnectionTree, b = bridges(), setup?: SetupStatus) => connectionLines(tree, b, setup);

describe("connectionLines", () => {
  it("확인할 것이 앞이고 나머지는 트리의 차례 — 폐기한 러너는 뺀다", () => {
    const list = lines(
      treeOf(
        gateway("a"),
        runner("old", "revoked"),
        gateway("b", "down"),
        runner("r"),
        gateway("c", "approval"),
      ),
    );
    expect(list.map((l) => l.node.id)).toEqual(["b", "c", "a", "r"]);
    expect(list.map((l) => l.attention)).toEqual([true, true, false, false]);
  });

  it("Gateway 는 붙었는데 플러그인이 끊겼거나 검증한 버전과 다르면 확인할 것이다. 꺼 둔 것은 아니다", () => {
    const setup = statusOf({ gateway: { version: "2026.9.5", pinned: "2026.9.4", drift: true } });
    const id = setup.gateways[0]!.id;
    const list = lines(
      treeOf(gateway("a"), gateway(id), gateway("off", "off")),
      bridges({ a: "down", off: "down" }),
      setup,
    );
    expect(list.map((l) => [l.node.id, l.problems])).toEqual([
      ["a", ["플러그인 연결 안 됨"]],
      [id, ["버전 확인 필요"]],
      ["off", []],
    ]);
  });

  it("에이전트는 프로젝트, 워크트리, 봇까지 센다", () => {
    const agent = { kind: "agent" } as never;
    const project = (agents: number, worktrees: never[] = []) =>
      ({
        kind: "project",
        id: "p",
        label: "p",
        runnerId: "r",
        agents: Array(agents).fill(agent),
        worktrees,
      }) as never;
    const node = {
      ...runner("r"),
      projects: [project(1, [project(2)])],
      bots: [agent],
      agents: [agent],
    } as TreeConnection;
    expect(lines(treeOf(node))[0]?.agents).toBe(5);
  });
});

describe("overviewText", () => {
  it.each([
    ["연결 2개가 모두 정상입니다", [gateway("a"), runner("r")]],
    ["켜진 연결 1개가 모두 정상입니다", [gateway("a"), gateway("b", "off")]],
    ["확인할 연결이 1개 있습니다", [gateway("a", "down"), runner("r", "disconnected")]],
    [
      "문제가 없습니다. 러너 1대는 꺼져 있거나 연결되지 않았습니다.",
      [gateway("a"), runner("r", "disconnected")],
    ],
  ] as [string, TreeConnection[]][])("%s", (text, nodes) => {
    expect(overviewText(lines(treeOf(...nodes)))).toBe(text);
  });
});
