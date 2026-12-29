import type { ComponentInteract, Message, Run } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { type Db, type DbOrTx, one } from "../../db/client";
import { componentInteractions, users } from "../../db/schema";
import { canReadChannel } from "../../auth/channel-access";
import { apiError } from "../../http/errors";
import type { ServerBus } from "../../realtime/bus";
import { getAgent, isAgentActive } from "../agents/service";
import { getChannel } from "../channels/service";
import { invitedAgentIds, sessionAgentIds } from "../conversations/invited-agents";
import { getDelegation } from "../delegations/store";
import { DIRECT_RUN_BLOCK_REASON, directRunBlock } from "../directs/service";
import { assertDmWritable } from "../dms/service";
import { assertConversationWritable } from "../conversations/store";
import { consumeComponentItem, getMessage } from "../messages/service";
import type { RunGate } from "../ops/budget";
import { blockedCommandReason, commandOfMessage, isPairAllowed } from "../router/decide";
import { CONTINUE_RELAY_ITEM, RETRY_RUN_ITEM } from "../router/service";
import { getRun, getRunRequestedBy } from "../runs/store";
import { formatInteractionText, validateInteraction } from "./interact";

export type InteractDeps = {
  db: Db;
  bus: ServerBus;
  /** 메시지의 채널이 이 워크스페이스에 있어야 한다 */
  workspaceId: string;
  /** 런 관문 — 상호작용 런(interaction·continue·retry)도 일일 한도를 지난다 */
  gate: RunGate;
  now?: () => Date;
};

export type InteractInput = ComponentInteract & { userId: string };

type Target =
  | { agentId: string; triggerKind: "continue" | "interaction" }
  /** run_error 의 retry_run — 원래 런의 트리거 메시지로 같은 런을 다시 만든다 */
  | { agentId: string; triggerKind: "retry"; run: Run; triggerMessage: Message };

type Checked = {
  message: Message;
  checked: Extract<ReturnType<typeof validateInteraction>, { ok: true }>;
  target: Target;
};

/**
 * 스펙 3.10·계약 9.3 — 검사(NOT_FOUND → CHANNEL_ARCHIVED → EXPIRED → FORBIDDEN → CONSUMED → VALIDATION) → 관문(RUN_LIMIT) → component_interactions 저장
 * → 1회용이면 consumed 갱신 → message.updated(상호작용마다, 설계 4.3) → 대상 에이전트에 continue | interaction | 다시 실행 런.
 * 검사·저장·소비는 한 동기 트랜잭션이라 같은 아이템을 동시에 눌러도 한 번만 통과한다.
 * 버스로 내보내는 Message 에는 상호작용 기록을 붙이지 않는다 — 붙이는 것은 wire 팬아웃(realtime/events.ts)이다.
 */
export function interact(deps: InteractDeps, input: InteractInput): Promise<{ interactionId: string }> {
  return deps.db.section(() => interactInSection(deps, input));
}

async function interactInSection(
  deps: InteractDeps,
  input: InteractInput,
): Promise<{ interactionId: string }> {
  const { db, bus } = deps;
  const now = deps.now?.() ?? new Date();

  // 관문은 저장·소비 전에 본다 — 막히면 버튼이 살아 있어 한도가 풀린 뒤 다시 누른다(Review Focus 5).
  // 검사를 먼저 한 번 돌려 누를 수 없는 아이템(만료·소비·대상 없음)은 한도보다 그 사유로 거절한다
  const pre = await checkInteraction(db, deps.workspaceId, input, now);
  await assertRunAllowed(deps.gate, pre.message.conversationId, threadOf(pre.target, pre.message));

  const result = await db.tx(async (tx) => {
    const { message, checked, target } = await checkInteraction(tx, deps.workspaceId, input, now);
    const components = message.components;
    const state = message.componentState;
    if (!components || !state) throw apiError("INTERNAL", "validated component without state");
    const user = await one(tx.select({ handle: users.handle }).from(users).where(eq(users.id, input.userId)));
    if (!user) throw apiError("NOT_FOUND", "user not found");

    const interactionId = uuidv7();
    await tx.insert(componentInteractions).values({
      id: interactionId,
      messageId: message.id,
      componentId: input.componentId,
      userId: input.userId,
      blockId: checked.found.kind === "modal" ? null : (checked.found.blockId ?? null),
      itemId: input.itemId,
      values: checked.values,
      createdAt: now,
    });

    // 재사용 카드도 결과 줄이 실시간으로 늘어야 하므로 상호작용마다 방송한다 — 소비는 1회용만(설계 4.3)
    const updated = components.reusable ? message : await consumeComponentItem(tx, message, input.itemId);
    const interactionText = formatInteractionText({
      userHandle: user.handle,
      components,
      found: checked.found,
      values: checked.values,
    });
    return { message, target, interactionId, interactionText, updated };
  });

  await bus.emit("message.updated", { message: result.updated });
  const { message, target, interactionId, interactionText } = result;
  if (target.triggerKind === "retry") {
    const { run } = target;
    // 명령 런은 트리거 글을 다시 풀어 같은 명령을 보낸다(에이전트 명령 스펙 5.1) — retryTarget 이 풀리는지 이미 봤다
    const command =
      run.triggerKind === "command" ? await retryCommand(deps.db, run, target.triggerMessage) : undefined;
    await deps.gate.enqueue(
      {
        agentId: run.agentId,
        channelId: run.channelId,
        conversationId: run.conversationId,
        triggerKind: run.triggerKind,
        rootMessageId: run.rootMessageId,
        relayDepth: run.relayDepth,
        parentRunId: run.id,
        ...withThread(threadOf(target, message)),
        ...(command === undefined ? {} : { command }),
      },
      run.triggerKind === "gather"
        ? {
            gather: await gatherTriggerOf(deps.db, run),
            requestedBy: await getRunRequestedBy(deps.db, run.id),
          }
        : { message: target.triggerMessage, requestedBy: await getRunRequestedBy(deps.db, run.id) },
    );
    return { interactionId };
  }
  await enqueueInteraction(deps.gate, message, target, { interactionId, interactionText });
  return { interactionId };
}

/** 하루 실행 한도 — 저장·소비 전에 본다. 막히면 버튼이 살아 있어 한도가 풀린 뒤 다시 누른다 */
export async function assertRunAllowed(
  gate: RunGate,
  conversationId: string,
  threadRootId: string | undefined,
): Promise<void> {
  if (await gate.check(conversationId, threadRootId)) throw apiError("RUN_LIMIT", "daily run limit reached");
}

/** 누른 카드가 있는 자리에서 대상 에이전트의 런을 넣는다 */
export async function enqueueInteraction(
  gate: RunGate,
  message: Message,
  target: { agentId: string; triggerKind: "continue" | "interaction" },
  said: { interactionId: string; interactionText: string },
): Promise<void> {
  await gate.enqueue(
    {
      agentId: target.agentId,
      channelId: message.channelId,
      conversationId: message.conversationId,
      triggerKind: target.triggerKind,
      rootMessageId: message.id,
      relayDepth: 0,
      ...withThread(message.threadRootId),
    },
    { ...said, interactionMessageId: message.id },
  );
}

/**
 * 새 런이 돌 스레드(스펙 2.2) — 다시 실행은 원래 런의 스레드, 그 밖(카드·이어가기)은 누른 메시지가 있는 스레드.
 * 채널 최상위면 undefined
 */
function threadOf(target: Target, message: Message): string | undefined {
  return target.triggerKind === "retry" ? target.run.threadRootId : message.threadRootId;
}

function withThread(threadRootId: string | undefined): { threadRootId?: string } {
  return threadRootId === undefined ? {} : { threadRootId };
}

/**
 * 저장 없이 검사만 — 통과하면 메시지·검사 결과·대상을 돌려주고, 아니면 그 사유의 apiError 를 던진다. 보관한 채널의 카드는 다른 사유보다
 * 먼저 409 CHANNEL_ARCHIVED, 닫힌 세션의 카드는 409 CONVERSATION_CLOSED 다(계획 판정 PC1·채널 세션 스펙 「세션 만들기·닫기」 절) — 저장·소비 전이라 보관
 * 해제하거나 다시 열면 같은 카드를 다시 누른다
 */
async function checkInteraction(
  tx: DbOrTx,
  workspaceId: string,
  input: InteractInput,
  now: Date,
): Promise<Checked> {
  const message = await pressableMessage(tx, workspaceId, input);
  const checked = validateInteraction({
    message,
    componentId: input.componentId,
    itemId: input.itemId,
    userId: input.userId,
    values: input.values,
    now,
  });
  if (!checked.ok) throw apiError(checked.error.code, checked.error.message, checked.error.details);
  const target = await targetOf(tx, message, input.itemId, input.userId);
  return { message, checked, target };
}

/** 그 사람이 읽을 수 있고 지금 쓸 수 있는 자리의 메시지 — 카드의 종류와 상관없이 누르기의 첫 검사다 */
export async function pressableMessage(
  tx: DbOrTx,
  workspaceId: string,
  input: { messageId: string; userId: string },
): Promise<Message> {
  const message = await getMessage(tx, input.messageId);
  const channel = message && (await getChannel(tx, message.channelId, workspaceId));
  // 남의 DM 의 카드는 없는 메시지와 같다(auth/channel-access.ts)
  if (!message || !channel || !(await canReadChannel(tx, { userId: input.userId }, channel))) {
    throw apiError("NOT_FOUND", "message not found");
  }
  await assertConversationWritable(tx, message.conversationId, workspaceId);
  await assertDmWritable(tx, channel);
  return message;
}

/**
 * 그룹 DM 의 카드 런도 시킨 사람 관문을 지난다(사람 간 DM 스펙 6.3) — 시킨 사람은 누른 사람, 다시 실행은 원래 런의 값이다
 * (orchestrator 가 저장할 값과 같다). 라우터를 거치지 않는 길이라 여기서 저장·소비 전에 FORBIDDEN 으로 막는다 — 버튼이 살아 있어
 * 허용 범위가 돌아오면 다시 누른다. 디스패치도 같은 관문을 다시 본다
 */
async function assertDirectRequester(
  tx: DbOrTx,
  channelId: string,
  target: Target,
  userId: string,
): Promise<void> {
  const requestedBy = target.triggerKind === "retry" ? await getRunRequestedBy(tx, target.run.id) : userId;
  const block = await directRunBlock(tx, { channelId, agentId: target.agentId, requestedBy });
  if (block !== null)
    throw apiError("FORBIDDEN", DIRECT_RUN_BLOCK_REASON[block], { agentId: target.agentId });
}

/**
 * 시스템 메시지의 continue_relay → systemMeta.relay.toAgentId, retry_run → systemMeta.runId 의 런을 쓴 에이전트,
 * 그 밖 → 컴포넌트를 쓴 에이전트(메시지 runId 의 런, 없으면 작성자)
 */
async function targetOf(tx: DbOrTx, message: Message, itemId: string, userId: string): Promise<Target> {
  const target = await resolveTarget(tx, message, itemId);
  await assertReachable(tx, message, target, userId);
  return target;
}

/** 그 에이전트에게 지금 보낼 수 있고, 그룹 DM 이면 누른 사람이 시킬 수 있는가 */
export async function assertReachable(
  tx: DbOrTx,
  message: Message,
  target: Target,
  userId: string,
): Promise<void> {
  await assertDeliverable(
    tx,
    { channelId: message.channelId, conversationId: message.conversationId },
    target.agentId,
  );
  await assertDirectRequester(tx, message.channelId, target, userId);
}

async function resolveTarget(tx: DbOrTx, message: Message, itemId: string): Promise<Target> {
  if (message.authorType === "system") {
    if (itemId === RETRY_RUN_ITEM) return retryTarget(tx, message);
    const relay = message.systemMeta?.relay;
    if (itemId !== CONTINUE_RELAY_ITEM || !relay) {
      throw apiError("VALIDATION", "system component has no agent to deliver to");
    }
    return { agentId: relay.toAgentId, triggerKind: "continue" };
  }
  const run = message.runId === undefined ? undefined : await getRun(tx, message.runId);
  const agentId = run?.agentId ?? (message.authorType === "agent" ? message.authorId : undefined);
  if (!agentId) throw apiError("VALIDATION", "component message has no agent to deliver to");
  return { agentId, triggerKind: "interaction" };
}

/** 다시 실행은 error 로 끝난, 트리거 메시지가 있는 런만 — 1회용 버튼 소비가 「한 번만」을 맡는다 */
async function retryTarget(tx: DbOrTx, message: Message): Promise<Target> {
  const runId = message.systemMeta?.runId;
  const run = runId === undefined ? undefined : await getRun(tx, runId);
  if (!run || run.status !== "error" || run.triggerMessageId === undefined) {
    throw apiError("VALIDATION", "run is not retryable");
  }
  const triggerMessage = await getMessage(tx, run.triggerMessageId);
  if (!triggerMessage) throw apiError("VALIDATION", "run is not retryable");
  // 판정 R2 — 사람이 누른 것이라 이어가기처럼 턴 상한·반복은 다시 보지 않지만, 쌍 허용은 이어가기로도 못 뚫는 차단이라 지금 정책으로 다시 본다
  if (run.triggerKind === "relay") {
    const from = triggerMessage.authorType === "agent" ? triggerMessage.authorId : undefined;
    const channel = await getChannel(tx, run.channelId);
    const invited = new Set(await invitedAgentIds(tx, run.conversationId));
    if (!channel || from === undefined || !isPairAllowed(channel.relayPolicy, from, run.agentId, invited)) {
      throw apiError("VALIDATION", "relay pair is not allowed");
    }
  }
  if (run.triggerKind === "command") await retryCommand(tx, run, triggerMessage);
  if (run.triggerKind === "gather") await gatherTriggerOf(tx, run);
  return { agentId: run.agentId, triggerKind: "retry", run, triggerMessage };
}

/**
 * 정리 런의 다시 실행은 위임 기록에 남은 같은 결과 본문을 다시 보낸다(위임 모아 받기 스펙 「깨우기」 — 결과는 대화 글이 아니다). 위임 id
 * = 위임 글 M = 런의 triggerMessageId. 본문이 없으면 다시 실행할 수 없다
 */
async function gatherTriggerOf(tx: DbOrTx, run: Run) {
  const id = run.triggerMessageId;
  const text = id === undefined ? null : ((await getDelegation(tx, id))?.resultText ?? null);
  if (id === undefined || text === null) throw apiError("VALIDATION", "run is not retryable");
  return { delegationId: id, messageId: id, text };
}

/**
 * 명령 런의 트리거 글을 다시 푼 명령 — 그 에이전트의 명령으로 풀리지 않으면(글이 바뀌었다) 다시 실행할 수 없다. 라우터를 거치지
 * 않는 길이라 checkCommand 를 한 번 더 부른다(재리뷰 N7) — 막히면 VALIDATION
 */
async function retryCommand(tx: DbOrTx, run: Run, triggerMessage: Message) {
  const channel = await getChannel(tx, run.channelId);
  const parsed = channel ? commandOfMessage(channel, triggerMessage) : null;
  if (parsed === null || parsed.agentId !== run.agentId) throw apiError("VALIDATION", "run is not retryable");
  const agent = await getAgent(tx, run.agentId);
  const blocked = agent ? blockedCommandReason(agent, parsed.command) : undefined;
  if (blocked !== undefined) throw apiError("VALIDATION", blocked);
  return parsed.command;
}

/**
 * 카드가 만들어진 뒤 대상이 비활성·보관됐거나 채널에서 빠졌을 수 있다 — 라우터를 거치지 않는 경로라 여기서 다시 본다(sc-t9 리뷰 R1).
 * 저장·소비 전에 던지므로 버튼은 살아 있고, 대상을 되살리면 다시 누를 수 있다. 보관한 에이전트는 채널 멤버 조회에서 빠지므로 먼저
 * 가른다 — 사람에게 「삭제된 에이전트입니다」로 보인다
 */
async function assertDeliverable(
  tx: DbOrTx,
  session: { channelId: string; conversationId: string },
  agentId: string,
): Promise<void> {
  const agent = await getAgent(tx, agentId);
  if (agent && agent.archivedAt !== null) {
    throw apiError("AGENT_ARCHIVED", "삭제된 에이전트입니다", { agentId });
  }
  // 그 세션에 초대한 에이전트도 대상이다(세션 에이전트 초대 스펙 5.2) — 내보냈으면 채널에서 빠진 것과 같다
  const isMember = (await sessionAgentIds(tx, session)).includes(agentId);
  if (!isMember || !agent || !isAgentActive(agent)) {
    throw apiError("VALIDATION", "target agent is disabled or not in the channel");
  }
}
