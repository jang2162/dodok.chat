/** 현황판 시험의 무대 — 실제 서브세션, 위임, 오케스트레이터를 묶은 createServices 위에서 FakeAdapter 로 실행을 돌린다. 모델은 부르지 않는다 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import type {
  Agent,
  BoardItemDetail,
  BoardTreeStatus,
  ControlResult,
  Run,
  RunnerBoardTree,
  RunnerBoardTreeCreateResult,
  RunnerBoardTreeRemove,
  RunnerBoardTreeRemoveResult,
  RunnerProjectStatusResult,
} from "@dodok/shared";
import { asc, desc, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, vi } from "vitest";
import { createAdapterRegistry } from "../../src/adapters/registry";
import { memberships, runs as runsTable } from "../../src/db/schema";
import { HttpError } from "../../src/http/errors";
import type { Logger } from "../../src/logger";
import { createAgent } from "../../src/modules/agents/service";
import { addItem, type BoardCaller, createBoard } from "../../src/modules/board/service";
import { startItem } from "../../src/modules/board/start";
import { getItem, itemDetail } from "../../src/modules/board/store";
import { addMember, createChannel } from "../../src/modules/channels/service";
import { principalForBridge } from "../../src/modules/control/principal";
import { createControlService } from "../../src/modules/control/service";
import { createTriggerLookups } from "../../src/modules/push/service";
import { getRun } from "../../src/modules/runs/store";
import { ServerBus } from "../../src/realtime/bus";
import { createServices, type Services } from "../../src/wiring";
import { newTestDb, quiet } from "./db";
import { FAKE_GATEWAY_ID, insertGateway } from "./gateways";
import { insertRunnerToken, seedWorkspace } from "./seed";

export const ORIGIN = "https://dodok.example";
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

export const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return err.body.code;
    throw err;
  }
  return "OK";
};

export async function bootBoard() {
  const db = await newTestDb();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() };
  const { workspaceId, userId } = await seedWorkspace(db, { userHandle: "jang" });
  await db.insert(memberships).values({ id: uuid(), workspaceId, userId, role: "owner" });
  await insertGateway(db, workspaceId);
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "guide" });
  const member = async (handle: string, channelId = channel.id): Promise<Agent> => {
    const agent = await createAgent(db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId,
      providerAgentId: handle,
      handle,
      name: handle.toUpperCase(),
    });
    await addMember(db, channelId, { memberType: "agent", memberId: agent.id }, logger);
    return agent;
  };
  const dev = await member("dev");
  const fin = await member("fin");
  const adapter = new FakeAdapter();
  adapter.setPluginCapabilities(["run_id_in_outbound", "config.set", "threads", "commands", "boardSelfAdd"]);
  /** 러너의 에이전트가 붙는 곳 — createRunnerAgentForTest 의 runnerTokenId 로 준다 */
  const runnerTokenId = await insertRunnerToken(db, workspaceId);
  const runnerAdapter = new FakeAdapter({ provider: "runner", connectionId: runnerTokenId });
  let now = Date.now();
  /** 러너 흉내 — 붙었는지, 읽기를 아는지, 무엇이라고 답하는지를 시험이 정한다 */
  const runners = {
    connected: true,
    knows: true,
    asked: [] as { tokenId: string; relPath: string; prs: boolean }[],
    /** 마지막으로 번호를 짚어 물은 PR */
    watched: [] as { repo: string; number: number }[],
    answer: async (_req: { relPath: string; prs: boolean }): Promise<RunnerProjectStatusResult> => ({
      ok: false,
      reason: "failed",
    }),
    runnerInfo: () => (runners.connected ? ({ runnerVersion: "0.22.0" } as never) : null),
    hasCapability: () => runners.knows,
    projectStatus: async (
      tokenId: string,
      req: { relPath: string; prs: boolean; watch: { repo: string; number: number }[] },
    ) => {
      runners.watched = req.watch;
      runners.asked.push({ tokenId, relPath: req.relPath, prs: req.prs });
      return runners.answer(req);
    },
    /** 워크트리 — 만들고 지운 것이 `folders` 에 남는다. 답은 시험이 바꾼다 */
    folders: new Map<string, RunnerBoardTree>(),
    removals: [] as RunnerBoardTreeRemove[],
    onCreate: async (_req: RunnerBoardTree): Promise<RunnerBoardTreeCreateResult> => ({ ok: true }),
    onRemove: async (_req: RunnerBoardTreeRemove): Promise<RunnerBoardTreeRemoveResult> => ({
      ok: true,
      branchDeleted: false,
    }),
    treeStatus: {
      commits: 0,
      unpushed: null,
      changed: 0,
      lost: false,
      built: { names: [], count: 0 },
      ignored: { names: [], count: 0, key: "" },
    } as BoardTreeStatus,
    boardTreeCreate: async (_token: string, req: RunnerBoardTree) => {
      const result = await runners.onCreate(req);
      if (result.ok) runners.folders.set(req.target.relPath, req);
      return result;
    },
    boardTreeStatus: async (_token: string, req: RunnerBoardTree) =>
      runners.folders.has(req.target.relPath)
        ? ({ ok: true, status: runners.treeStatus } as const)
        : ({ ok: false, reason: "gone" } as const),
    boardTreeRemove: async (
      _token: string,
      req: RunnerBoardTreeRemove,
    ): Promise<RunnerBoardTreeRemoveResult> => {
      runners.removals.push(req);
      const at = runners.folders.get(req.target.relPath);
      if (!at) return { ok: true, branchDeleted: false };
      if (at.mark !== req.mark || at.branch !== req.branch) return { ok: false, reason: "not_ours" };
      const result = await runners.onRemove(req);
      if (result.ok) runners.folders.delete(req.target.relPath);
      return result;
    },
  };
  const services: Services = await make();
  async function make() {
    const made = await createServices({
      db,
      bus: new ServerBus(),
      logger: logger as unknown as Logger,
      registry: createAdapterRegistry([adapter, runnerAdapter]),
      appOrigin: ORIGIN,
      workspaceId,
      boardNow: () => new Date(now),
      boardRunners: runners,
    });
    stops.push(async () => {
      made.subsessions.stop();
      made.delegations.stop();
      await made.orchestrator.stop();
    });
    return made;
  }
  const deps = services.board.deps;
  const alerts: { itemId: string; userId: string }[] = [];
  deps.bus.on("board.attention", ({ itemId, userId: to }) => alerts.push({ itemId, userId: to }));
  /** 푸시가 서브세션의 알림에서 뺄 사람 */
  const sponsorOf = createTriggerLookups(db, workspaceId).boardSponsor;
  /** 서브세션의 알림이 나간 그때 뺄 사람 — 뒤에 물으면 늦게 이어진 것이 가려진다 */
  const subAlerts: (string | undefined)[] = [];
  deps.bus.on("subsession.attention", async ({ conversation }) => {
    subAlerts.push(await sponsorOf(conversation.id));
  });
  const caller: BoardCaller = { reader: userId, by: { type: "user", id: userId }, userId: userId };
  const board = await createBoard(deps, channel.id, userId);
  const add = async (title = "결제 오류 고치기", over: { doneMeans?: string; description?: string } = {}) =>
    addItem(deps, caller, board.id, { title, description: "", doneMeans: "", ...over });
  const at = async (id: string): Promise<BoardItemDetail> => itemDetail(db, (await getItem(db, id))!, userId);
  const start = async (id: string, agent = dev) => {
    const { contentVersion } = await at(id);
    await startItem(deps, caller, id, { agentId: agent.id, contentVersion });
    await quiet(db);
    return at(id);
  };
  const subOf = async (id: string) => {
    const link = (await at(id)).links.findLast((l) => l.kind === "conversation");
    if (link?.kind !== "conversation") throw new Error("서브세션이 없다");
    return link.conversationId;
  };
  const runOf = async (conversationId: string): Promise<Run> => {
    const rows = await db
      .select({ id: runsTable.id })
      .from(runsTable)
      .where(eq(runsTable.conversationId, conversationId))
      .orderBy(asc(runsTable.createdAt), asc(runsTable.id));
    return (await getRun(db, rows.at(-1)!.id))!;
  };
  let n = 0;
  const say = async (run: Run, text: string, final = true) => {
    await services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await services.orchestrator.onCanonical(
      {
        outboundId: `out-b-${++n}`,
        conversationId: run.conversationId,
        agentId: run.agentId === dev.id ? "dev" : "fin",
        sessionKey: run.sessionKey,
        runId: run.id,
        text,
        attachmentIds: [],
        ts: new Date().toISOString(),
      },
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    if (final) await services.orchestrator.signal(run.id, { kind: "gateway_final" });
    await quiet(db);
  };
  /** 결과와 함께 스스로 닫는다 */
  const finish = async (run: Run, result: string) => {
    await services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await services.subsessions.reserveCloseByRun({ run, result });
    await say(run, "마쳤습니다");
  };
  /** 시간이 지나 주기가 한 번 돈다(org.ts 와 같은 순서) */
  const later = async (ms: number) => {
    now += ms;
    await services.board.wakes.reconcile();
    await services.board.watch.tick();
    await services.board.wakes.pump();
    await services.board.trees.sweep();
    await services.board.scan.tick();
    await quiet(db);
    await services.board.wakes.pump();
    await quiet(db);
  };
  const control = createControlService({
    db,
    bus: deps.bus,
    logger: logger as unknown as Logger,
    workspaceId,
    ops: { record: vi.fn() } as never,
    limits: { controlPerMin: 10_000, controlWritePerMin: 10_000 },
    approvals: services.approvals,
    channels: {} as never,
    agents: {} as never,
    opsStatus: vi.fn(),
    appOrigin: ORIGIN,
    subsessions: services.subsessions,
    board: deps,
  });
  services.bindControl(control);
  /** 그 실행의 에이전트가 도구를 부른다 — 주체는 어댑터가 만드는 것과 같다 */
  const tool = async (run: Run, name: string, args: Record<string, unknown> = {}): Promise<ControlResult> => {
    const principal = await principalForBridge(db, FAKE_GATEWAY_ID, run.sessionKey, run.id, true);
    if (!principal) throw new Error("열린 실행이 아니다");
    const result = await control.call(principal, name, args, uuid());
    await quiet(db);
    return result;
  };
  /** 어댑터로 나간 글 가운데 이 실행의 것 */
  const sent = (run: Run) => adapter.calls.send.find((d) => d.runId === run.id)!;
  const lastRun = async (): Promise<Run> => {
    const [row] = await db.select({ id: runsTable.id }).from(runsTable).orderBy(desc(runsTable.id)).limit(1);
    return (await getRun(db, row!.id))!;
  };
  return {
    db,
    sponsorOf,
    subAlerts,
    adapter,
    workspaceId,
    userId,
    channel,
    dev,
    fin,
    services,
    deps,
    alerts,
    caller,
    board,
    member,
    logger,
    add,
    at,
    start,
    subOf,
    runOf,
    say,
    finish,
    later,
    make,
    tool,
    sent,
    lastRun,
    now: () => now,
    runners,
    runnerAdapter,
    runnerTokenId,
  };
}

export const closing = (t: Awaited<ReturnType<typeof bootBoard>>) => ({
  db: t.db,
  bus: t.deps.bus,
  runs: t.services.orchestrator,
  subsessions: t.services.subsessions.closeHooks,
});
