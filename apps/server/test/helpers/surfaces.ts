import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import type { Message, OutboundMessage, OutboundSurface, Run, SurfaceAction } from "@dodok/shared";
import { v7 as uuid } from "uuid";
import { vi } from "vitest";
import { createAdapterRegistry } from "../../src/adapters/registry";
import type { DbOrTx } from "../../src/db/client";
import { getMessage, hydrateForClient } from "../../src/modules/messages/service";
import { createRunGate } from "../../src/modules/ops/budget";
import type { RunPlan } from "../../src/modules/router/decide";
import {
  createOrchestrator,
  type EnqueueTrigger,
  type OrchestratorLogger,
} from "../../src/modules/runs/orchestrator";
import { pressSurface } from "../../src/modules/surfaces/action";
import { ServerBus } from "../../src/realtime/bus";
import { newTestDb } from "./db";
import { FAKE_GATEWAY_ID, insertGateway } from "./gateways";
import { seedAgentSession, seedChannelWithAgent, seedConversation } from "./seed";

/** 설계 5.2 의 배포 카드 — 버튼이 지금 값을 함께 보낸다 */
export const DEPLOY = `
$/done = 3
$/total = 8
$/steps = [{label: "빌드", state: "done"}, {label: "헬스 체크", state: "pending"}]
root = Column([bar, steps, stop])
bar = Progress(label="배포", value=$/done, max=$/total)
steps = Checklist($/steps)
stop = Button(Text("중지"), variant="danger", action=Event("stop_deploy", {total: $/total}, userMessage="배포 중지"))`;

/** 에이전트 하나(dev)와 세션 하나. 카드는 실제 길(orchestrator)로 보내고 고친다. 런은 넣는 것까지만 본다 */
export async function surfaceSetup() {
  const db = await newTestDb();
  const bus = new ServerBus();
  const adapter = new FakeAdapter();
  const ids = await seedChannelWithAgent(db);
  adapter.upsertGateway(await insertGateway(db, ids.workspaceId));
  await seedAgentSession(db, ids);
  // 메시지는 진짜 시각으로 저장되므로 거기서 시작해 앞으로만 보낸다
  let clock = new Date();
  const now = () => clock;
  const orch = createOrchestrator({
    db,
    workspaceId: ids.workspaceId,
    bus,
    registry: createAdapterRegistry([adapter]),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as OrchestratorLogger,
    onAgentMessage: async () => {},
    now,
  });
  const enqueue = vi.fn(
    async (plan: RunPlan & { channelId: string }, _trigger: EnqueueTrigger) =>
      ({ id: uuid(), ...plan }) as Run,
  );
  const gate = createRunGate({
    db,
    bus,
    ops: { record: vi.fn(async () => null) },
    workspaceId: ids.workspaceId,
    enqueue,
    now,
  });
  const updated: Message[] = [];
  bus.on("message.updated", (p) => updated.push(p.message));

  let n = 0;
  type From = { conversationId?: string; agentId?: string; connectionId?: string };
  const sender = ({ conversationId = ids.conversationId, agentId = "dev" }: From) => ({
    outboundId: `out-${++n}`,
    conversationId,
    agentId,
    sessionKey: `agent:${agentId}:dodok:channel:${conversationId}`,
    ts: clock.toISOString(),
  });
  const send = (code = DEPLOY, over: Partial<OutboundMessage> = {}, policy: object = {}, from: From = {}) =>
    orch.onCanonical(
      {
        ...sender(from),
        text: "배포를 시작했습니다",
        attachmentIds: [],
        surface: { format: "express", code, ttlMs: 3_600_000, reusable: false, ...policy },
        ...over,
      },
      "openclaw",
      from.connectionId ?? FAKE_GATEWAY_ID,
    );
  const update = (surfaceId: string, code: string, over: Partial<OutboundSurface> = {}, from: From = {}) =>
    orch.onSurface(
      { ...sender(from), surfaceId, format: "express", code, ...over },
      "openclaw",
      from.connectionId ?? FAKE_GATEWAY_ID,
    );
  const shown = async (messageId: string, at: DbOrTx = db): Promise<Message> => {
    const message = await getMessage(at, messageId);
    if (!message) throw new Error(`no message ${messageId}`);
    return (await hydrateForClient(at, [message]))[0] ?? message;
  };
  return {
    ...ids,
    db,
    bus,
    now,
    orch,
    enqueue,
    gate,
    updated,
    send,
    update,
    shown,
    /** 카드 하나를 보내고 두 id 를 준다 */
    async card(code = DEPLOY, policy: object = {}, from: From = {}) {
      const { messageId, surfaceId } = await send(code, {}, policy, from);
      if (messageId === undefined || surfaceId === undefined) throw new Error("no card");
      return { messageId, surfaceId };
    },
    /** 웹이 지금 카드를 보고 누른 것 — `over` 로 어긋나게 한다 */
    press: (
      card: { messageId: string; surfaceId: string },
      over: Partial<SurfaceAction & { userId: string }> = {},
    ) =>
      pressSurface(
        { db, bus, workspaceId: ids.workspaceId, gate, now },
        {
          ...card,
          sourceComponentId: "stop",
          componentsRevision: 1,
          inputs: {},
          seenContext: { total: 8 },
          seenTexts: ["중지", "배포 중지"],
          userId: ids.userId,
          ...over,
        },
      ),
    pass(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    conversation: () => seedConversation(db, ids.channelId),
  };
}
export type SurfaceSetup = Awaited<ReturnType<typeof surfaceSetup>>;
