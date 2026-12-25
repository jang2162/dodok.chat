import { describe, expect, it } from "vitest";
import { makeAgent } from "../../../test/agentsPage";
import { projectOf, runnerId } from "../../../test/runnersServer";
import {
  buildConnectionTree,
  filterConnectionTree,
  type TreeGateway,
  type TreeInput,
  type TreeRunner,
} from "./tree";

const G1 = "01a00000-0000-7000-8000-0000000000a1";
const G2 = "01a00000-0000-7000-8000-0000000000a2";
const R1 = runnerId(1);

const base = (over: Partial<TreeInput> = {}): TreeInput => ({
  agents: [],
  gateways: [],
  runners: null,
  projects: null,
  meId: null,
  ...over,
});
const gw = (id: string, name: string, ownerUserId: string | null = null) => ({
  id,
  name,
  state: "connected" as const,
  ownerUserId,
});
const coder = (over: Parameters<typeof makeAgent>[0] extends infer F ? Partial<F> : never = {}) =>
  makeAgent({
    provider: "runner",
    providerAgentId: "r-coder",
    handle: "coder",
    name: "Coder",
    runner: { tokenId: R1, label: "mia 의 맥북", revoked: false },
    ...over,
  });

const byId = <T extends { id: string }>(list: readonly T[], id: string) => list.find((n) => n.id === id);

describe("buildConnectionTree", () => {
  it("groups OpenClaw agents under their gateway", () => {
    const dev = makeAgent({
      providerAgentId: "dev",
      handle: "dev",
      name: "Dev",
      gateway: { id: G1, name: "사무실" },
    });
    const fin = makeAgent({
      providerAgentId: "fin",
      handle: "fin",
      name: "Fin",
      gateway: { id: G1, name: "사무실" },
    });
    const tree = buildConnectionTree(base({ agents: [dev, fin], gateways: [gw(G1, "사무실")] }));
    const node = tree.others[0] as TreeGateway;
    expect(node.kind).toBe("gateway");
    expect(node.agents.map((a) => a.agent.handle)).toEqual(["dev", "fin"]);
  });

  it("shows gateways with no agents", () => {
    const tree = buildConnectionTree(base({ gateways: [gw(G1, "사무실"), gw(G2, "집")] }));
    expect(tree.others.map((n) => n.id)).toEqual([G1, G2]);
  });

  it("nests runner agents under project when projects are known", () => {
    const p1 = { id: projectOf(1).id, runnerId: R1, label: "dodok", archived: false };
    const agent = coder({
      runnerAgent: {
        projectId: p1.id,
        disallowedTools: [],
      },
    });
    const tree = buildConnectionTree(
      base({
        agents: [agent],
        runners: [{ id: R1, label: "mia 의 맥북", state: "connected" }],
        projects: [p1],
      }),
    );
    const node = byId(tree.others, R1) as TreeRunner;
    expect(node.projects[0]?.label).toBe("dodok");
    expect(node.projects[0]?.agents.map((a) => a.agent.handle)).toEqual(["coder"]);
    expect(node.agents).toEqual([]);
  });

  it("hangs runner agents directly under runner when projects are unknown", () => {
    const tree = buildConnectionTree(
      base({ agents: [coder()], runners: [{ id: R1, label: "mia 의 맥북", state: "connected" }] }),
    );
    const node = byId(tree.others, R1) as TreeRunner;
    expect(node.projects).toEqual([]);
    expect(node.agents.map((a) => a.agent.handle)).toEqual(["coder"]);
  });

  it("derives runners from agents when the runner list is unknown", () => {
    const tree = buildConnectionTree(base({ agents: [coder()] }));
    const node = byId(tree.others, R1) as TreeRunner;
    expect(node).toMatchObject({ kind: "runner", id: R1, label: "mia 의 맥북", state: null });
    const revoked = buildConnectionTree(
      base({ agents: [coder({ runner: { tokenId: R1, label: "mia 의 맥북", revoked: true } })] }),
    );
    expect((byId(revoked.others, R1) as TreeRunner).state).toBe("revoked");
  });

  it("puts agents without a connection in orphaned", () => {
    const lost = makeAgent({ providerAgentId: "old", handle: "old", name: "Old", gateway: null });
    const unbound = makeAgent({ provider: "runner", providerAgentId: "r-x", handle: "x", name: "X" });
    const revoked = coder({ handle: "rev", runner: { tokenId: R1, label: "mia 의 맥북", revoked: true } });
    const tree = buildConnectionTree(
      base({
        agents: [lost, unbound, revoked],
        runners: [{ id: R1, label: "mia 의 맥북", state: "revoked" }],
      }),
    );
    expect(tree.orphaned.map((a) => a.agent.handle)).toEqual(["old", "x", "rev"]);
    expect((byId(tree.others, R1) as TreeRunner).agents).toEqual([]);
  });

  it("puts archived agents in archived only", () => {
    const gone = makeAgent({
      providerAgentId: "dev",
      handle: "dev",
      name: "Dev",
      gateway: { id: G1, name: "사무실" },
      archivedAt: "2026-10-05T00:00:00.000Z",
    });
    const tree = buildConnectionTree(base({ agents: [gone], gateways: [gw(G1, "사무실")] }));
    expect((tree.others[0] as TreeGateway).agents).toEqual([]);
    expect(tree.orphaned).toEqual([]);
    expect(tree.archived.map((a) => a.handle)).toEqual(["dev"]);
  });

  it("splits mine and others by ownerUserId when meId is set", () => {
    const tree = buildConnectionTree(
      base({ gateways: [gw(G1, "사무실", "u1"), gw(G2, "집", "u2")], meId: "u1" }),
    );
    expect(tree.mine.map((n) => n.id)).toEqual([G1]);
    expect(tree.others.map((n) => n.id)).toEqual([G2]);
  });

  it("worktree nests under parent — 워크트리의 에이전트는 워크트리 아래", () => {
    const p1 = { id: projectOf(1).id, runnerId: R1, label: "dodok", archived: false };
    const wt = { id: projectOf(2).id, runnerId: R1, label: "feat", archived: false, parentProjectId: p1.id };
    const gone = { id: projectOf(3).id, runnerId: R1, label: "old", archived: true, parentProjectId: p1.id };
    const agent = coder({ runnerAgent: { projectId: wt.id, disallowedTools: [] } });
    const tree = buildConnectionTree(
      base({
        agents: [agent],
        runners: [{ id: R1, label: "맥북", state: "connected" }],
        projects: [p1, wt, gone],
      }),
    );
    const runner = tree.others[0] as TreeRunner;
    expect(runner.projects.map((p) => p.id)).toEqual([p1.id]);
    const parent = runner.projects[0]!;
    expect(parent.worktrees.map((w) => w.id)).toEqual([wt.id]);
    expect(parent.worktrees[0]!.agents.map((a) => a.agent.handle)).toEqual(["coder"]);
    expect(parent.agents).toEqual([]);
  });
});

describe("러너 아래 「봇」(러너 봇 스펙 B11)", () => {
  it("봇은 runner.bots 에 — 프로젝트 없는 옛 에이전트는 runner.agents 그대로, member(프로젝트 모름)도 같다", () => {
    const rev = coder({
      providerAgentId: "r-0123456789",
      handle: "rev",
      runner: { tokenId: R1, label: "mia 의 맥북", revoked: false, bot: true },
    });
    const legacy = coder({ providerAgentId: "r-old", handle: "old" });
    const p1 = { id: projectOf(1).id, runnerId: R1, label: "dodok", archived: false };
    for (const projects of [null, [p1]]) {
      const tree = buildConnectionTree(
        base({
          agents: [rev, legacy],
          runners: [{ id: R1, label: "mia 의 맥북", state: "connected" }],
          projects,
        }),
      );
      const runner = byId(tree.others, R1) as TreeRunner;
      expect(runner.bots.map((b) => b.agent.handle)).toEqual(["rev"]);
      expect(runner.agents.map((a) => a.agent.handle)).toEqual(["old"]);
    }
  });
});

describe("filterConnectionTree — 트리 검색칸(연결 재설계 스펙 목표 1)", () => {
  const officeDev = makeAgent({
    providerAgentId: "dev",
    handle: "dev",
    name: "Dev",
    gateway: { id: G1, name: "사무실" },
  });
  const officeFin = makeAgent({
    providerAgentId: "fin",
    handle: "fin",
    name: "Fin",
    gateway: { id: G1, name: "사무실" },
  });
  const homeMain = makeAgent({
    providerAgentId: "main",
    handle: "main",
    name: "Main",
    gateway: { id: G2, name: "집" },
  });
  const p1 = { id: projectOf(1).id, runnerId: R1, label: "dodok", archived: false };
  const p2 = { id: projectOf(2).id, runnerId: R1, label: "sandbox", archived: false };
  const code = coder({ runnerAgent: { projectId: p1.id, disallowedTools: [] } });
  const tree = buildConnectionTree(
    base({
      agents: [officeDev, officeFin, homeMain, code],
      gateways: [gw(G1, "사무실"), gw(G2, "집")],
      runners: [{ id: R1, label: "dev-fake", state: "connected" }],
      projects: [p1, p2],
    }),
  );

  it("에이전트가 맞으면 그 부모만 남긴다 — 「co」 → dev-fake 아래 dodok·Coder", () => {
    const res = filterConnectionTree(tree, "co");
    expect(res.others.map((n) => n.id)).toEqual([R1]);
    const runner = res.others[0] as TreeRunner;
    expect(runner.projects.map((p) => p.label)).toEqual(["dodok"]);
    expect(runner.projects[0]!.agents.map((a) => a.agent.handle)).toEqual(["coder"]);
  });

  it("연결 이름이 맞으면 통째로 — 「사무실」(앞뒤 공백·대소문자 무시)", () => {
    const res = filterConnectionTree(tree, "  사무실 ");
    expect(res.others.map((n) => n.id)).toEqual([G1]);
    expect((res.others[0] as TreeGateway).agents.map((a) => a.agent.handle)).toEqual(["dev", "fin"]);
    expect(filterConnectionTree(tree, "MAIN").others.map((n) => n.id)).toEqual([G2]);
  });

  it("못 찾으면 빈 묶음, 빈 검색은 같은 객체", () => {
    const res = filterConnectionTree(tree, "zzz");
    expect(res.mine).toEqual([]);
    expect(res.others).toEqual([]);
    expect(res.orphaned).toEqual([]);
    expect(res.archived).toEqual([]);
    expect(filterConnectionTree(tree, "")).toBe(tree);
    expect(filterConnectionTree(tree, "   ")).toBe(tree);
  });
});
