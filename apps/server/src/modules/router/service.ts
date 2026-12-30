import { isPrivateChannel } from "../../auth/channel-access";
import { filterAsync, mapAsync } from "../../async";
import {
  type Agent,
  CLAUDE_BUILTIN_ALLOWED,
  type ChannelMember,
  type Message,
  type Run,
  type SystemKind,
} from "@dodok/shared";
import { inArray, asc } from "drizzle-orm";
import type { Db } from "../../db/client";
import { agents } from "../../db/schema";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { josa } from "../../util/josa";
import { boardWakeOf } from "../board/store";
import { getAgent, rowToAgent } from "../agents/service";
import { type ChannelRecord, getChannel, listMembers } from "../channels/service";
import type { DelegationService } from "../delegations/service";
import { DIRECT_RUN_BLOCK_REASON, directRunBlock } from "../directs/service";
import { invitedAgentIds, sessionAgentIds } from "../conversations/invited-agents";
import { getConversation } from "../conversations/store";
import { createSystemMessage, getThreadRoot } from "../messages/service";
import type { RunGate } from "../ops/budget";
import { requesterOf } from "../runs/context";
import * as store from "../runs/store";
import { subsessionAgentIds } from "../subsessions/store";
import { type Blocked, type BlockedReason, commandOfMessage, decideRuns } from "./decide";

export type RouterLogger = Pick<Logger, "warn" | "error">;

export type RouterDeps = {
  db: Db;
  bus: ServerBus;
  logger: RouterLogger;
  /** 런 관문(ops/budget) — 한도에 막히면 null 이고 알림은 관문이 남긴다 */
  enqueue: RunGate["enqueue"];
  now?: () => Date;
  /** 그 에이전트를 맡은 쪽이 명령을 받나(에이전트 명령 C7) — 없으면 받는다고 본다 */
  supportsCommands?: (agent: Agent) => Promise<boolean>;
  /**
   * 러너 에이전트의 사람 스킬 별칭(에이전트 명령 C4) — 명령 목록 캐시에 답이 와 있을 때만. 동기다 — 라우터는 목록을 기다리지
   * 않는다(재리뷰 N5, 기다리면 뒤에 보낸 글이 먼저 런이 된다). undefined 면 모른다 — 넘기고 러너가 그 런의 목록으로 다시 본다
   */
  skillAliases?: (agent: Agent) => Promise<ReadonlySet<string> | undefined>;
  /**
   * 위임 모아 받기(위임 모아 받기 스펙) — 에이전트 글이 다른 에이전트를 부르면 위임 기록을 만들고, 열린 위임의 위임자를 부른 멘션은
   * 런을 만들지 않는다. 없으면 지금 릴레이 그대로
   */
  delegations?: Pick<DelegationService, "onRouted" | "suppressesRelay">;
};

export type Router = {
  /** 저장된 normal 메시지(사람·에이전트·자동화)로 런을 만들거나 차단을 시스템 메시지로 알린다. 시스템 메시지는 무시한다. */
  routeMessage(message: Message): Promise<void>;
};

/** relay_limit 카드의 이어가기 버튼 — components/service 가 이 id 를 가로챈다 */
export const CONTINUE_RELAY_ITEM = "continue_relay";

/** run_error 카드의 다시 실행 버튼(1회용) — components/service 가 이 id 를 가로챈다 */
export const RETRY_RUN_ITEM = "retry_run";

const CONTINUE_RELAY_COMPONENTS = {
  blocks: [
    {
      type: "actions" as const,
      items: [
        { type: "button" as const, id: CONTINUE_RELAY_ITEM, label: "이어가기", style: "primary" as const },
      ],
    },
  ],
};

/** 계약 스펙 5.2 규칙 3 — 루프 보호(max_turns·repeat)는 사람이 이어가기로 뚫을 수 있다 */
const SYSTEM_KIND: Record<BlockedReason, SystemKind> = {
  max_turns: "relay_limit",
  repeat: "relay_limit",
  pair_not_allowed: "relay_denied",
  disabled: "relay_denied",
};

const CONTINUE_HINT = "계속하려면 사람이 멘션하거나 이어가기를 누르세요.";

/** 스펙 3.7 — decideRuns 입력 조립 → enqueue / 사유별 시스템 메시지 */
export function createRouter(deps: RouterDeps): Router {
  const { db, bus, logger } = deps;
  const now = deps.now ?? (() => new Date());

  async function channelAgents(agentIds: string[]): Promise<Agent[]> {
    if (agentIds.length === 0) return [];
    return (await db.select().from(agents).where(inArray(agents.id, agentIds)).orderBy(asc(agents.id))).map(
      rowToAgent,
    );
  }

  /**
   * 사람 글이 러너 에이전트의 명령인데 이름이 사람 명령(`:`)·허용 내장이 아니면 그 에이전트 — 그 프로젝트의 스킬 별칭일 때만
   * 넘긴다(C4). 그 밖은 목록을 묻지 않는다(묻지 않는 글은 기다림 없이 그대로 라우팅한다)
   */
  function aliasCheckAgent(message: Message, channel: ChannelRecord, agentList: Agent[]): Agent | undefined {
    if (deps.skillAliases === undefined || message.authorType !== "user") return undefined;
    const parsed = commandOfMessage(channel, message);
    if (parsed === null) return undefined;
    const agent = agentList.find((a) => a.id === parsed.agentId);
    const key = parsed.command.name.toLowerCase();
    if (agent?.provider !== "runner" || key.includes(":") || CLAUDE_BUILTIN_ALLOWED.has(key))
      return undefined;
    return agent;
  }

  async function skillAliasesOf(agent: Agent): Promise<ReadonlySet<string> | undefined> {
    try {
      return await deps.skillAliases?.(agent);
    } catch (err) {
      logger.warn({ err, agentId: agent.id }, "route: command skill aliases failed");
      return undefined;
    }
  }

  async function handleOf(byId: Map<string, Agent>, agentId: string): Promise<string> {
    return byId.get(agentId)?.handle ?? (await getAgent(db, agentId))?.handle ?? "unknown";
  }

  function bodyFor(reason: BlockedReason, channel: ChannelRecord, from: string, targets: string[]): string {
    switch (reason) {
      case "max_turns":
        return `릴레이 한도(${channel.relayPolicy.maxRelayTurns}턴)에 도달했습니다. ${CONTINUE_HINT}`;
      case "repeat":
        return `같은 내용의 릴레이가 반복되어 중지했습니다. ${CONTINUE_HINT}`;
      case "pair_not_allowed": {
        const list = targets.join(", ");
        return `@${from} ${josa(from, "은", "는")} ${list} ${josa(list, "을", "를")} 부를 수 없습니다(허용 목록 밖)`;
      }
      case "disabled": {
        const list = targets.join(", ");
        return `${list} ${josa(list, "은", "는")} 비활성 상태입니다`;
      }
    }
  }

  /** 알림은 막힌 멘션이 있던 곳(그 대화 또는 스레드)에 남긴다(스펙 2.1) */
  async function announceBlocked(
    channel: ChannelRecord,
    sourceRun: Run,
    blocked: Blocked[],
    byId: Map<string, Agent>,
    conversationId: string,
    threadRootId: string | undefined,
  ) {
    const groups = new Map<BlockedReason, Blocked[]>();
    for (const b of blocked) groups.set(b.reason, [...(groups.get(b.reason) ?? []), b]);
    const from = await handleOf(byId, sourceRun.agentId);
    for (const [reason, items] of groups) {
      const kind = SYSTEM_KIND[reason];
      const first = items[0] as Blocked;
      const targets = await mapAsync(items, async (b) => `@${await handleOf(byId, b.agentId)}`);
      await createSystemMessage(db, bus, {
        conversationId,
        ...(threadRootId === undefined ? {} : { threadRootId }),
        kind,
        bodyMd: bodyFor(reason, channel, from, targets),
        systemMeta: {
          relay: {
            fromAgentId: sourceRun.agentId,
            toAgentId: first.agentId,
            sourceRunId: sourceRun.id,
            rootMessageId: sourceRun.rootMessageId,
          },
        },
        ...(kind === "relay_limit" ? { components: CONTINUE_RELAY_COMPONENTS } : {}),
      });
    }
  }

  async function suppressed(sourceRun: Run, agentId: string): Promise<boolean> {
    try {
      return (await deps.delegations?.suppressesRelay(sourceRun, agentId)) ?? false;
    } catch (err) {
      logger.error({ err, runId: sourceRun.id, agentId }, "route: delegation suppress check failed");
      return false;
    }
  }

  /**
   * 서브세션 안에서는 그 서브세션의 참여자(맡은·맡긴 에이전트)만 자동 응답한다(서브세션 스펙 「서브세션 안」) — 채널 자동 응답자가
   * 맡은 일에 끼어들지 않게. 멘션으로 부른 비참여 에이전트는 그대로 런이 서되 참여자로 더하지 않는다(계획 Task 5 판단)
   */
  async function isolateAutoRespond(
    members: ChannelMember[],
    conversationId: string,
  ): Promise<ChannelMember[]> {
    if ((await getConversation(db, conversationId))?.subsession === undefined) return members;
    const participants = new Set(await subsessionAgentIds(db, conversationId));
    return members.map((m) =>
      m.memberType === "agent" && m.autoRespond && !participants.has(m.memberId)
        ? { ...m, autoRespond: false }
        : m,
    );
  }

  return {
    async routeMessage(message) {
      return db.section(async () => {
        if (message.kind !== "normal") return;
        const channel = await getChannel(db, message.channelId);
        if (!channel) {
          logger.warn({ messageId: message.id, channelId: message.channelId }, "route: channel not found");
          return;
        }

        let sourceRun: Run | undefined;
        if (message.authorType === "agent") {
          sourceRun = message.runId === undefined ? undefined : await store.getRun(db, message.runId);
          if (!sourceRun) {
            // 런 없이 저장된 에이전트 메시지는 릴레이하지 않는다(계약 5.2 규칙 2)
            logger.warn(
              { messageId: message.id, runId: message.runId },
              "route: agent message without run — no relay",
            );
            return;
          }
          // 사람 없이 깨어난 담당 봇의 글(현황판) — 멘션이 다른 에이전트를 실행하지 않는다. 일을 맡기는 것은 사람이 한다
          if (await boardWakeOf(db, sourceRun.id)) return;
        }

        // 스레드 답글이면 루트 — 멘션 없는 답글의 응답자를 루트 작성자로 정한다(결정 4). 저장 경로가 루트임을 이미 검증했다
        const threadRoot =
          message.threadRootId === undefined
            ? undefined
            : await getThreadRoot(db, channel.id, message.threadRootId);

        // 이 세션에서 부를 수 있는 에이전트 = 채널 멤버 + 그 대화의 초대(세션 에이전트 초대 스펙 5.2). 자동 응답은 members 만 본다(I5)
        const members = await isolateAutoRespond(await listMembers(db, channel.id), message.conversationId);
        const sessionKey = { channelId: channel.id, conversationId: message.conversationId };
        const agentList = await channelAgents(await sessionAgentIds(db, sessionKey));
        const aliasAgent = aliasCheckAgent(message, channel, agentList);
        const skillAliases = aliasAgent === undefined ? undefined : await skillAliasesOf(aliasAgent);
        const at = now();
        const decision = await decideRuns({
          message,
          channel,
          members,
          agents: agentList,
          invitedAgentIds: await invitedAgentIds(db, message.conversationId),
          ...(sourceRun ? { sourceRun } : {}),
          ...(threadRoot ? { threadRoot } : {}),
          chainHashes: sourceRun ? await store.chainHashes(db, sourceRun.rootMessageId) : new Set(),
          now: at,
          ...(deps.supportsCommands === undefined ? {} : { supportsCommands: deps.supportsCommands }),
          ...(skillAliases === undefined ? {} : { commandSkillAliases: skillAliases }),
        });

        // 막은 명령·옛 판(에이전트 명령 C4·C7) — 런 없이 그 자리에 시스템 줄 하나. 사람 글은 남는다
        if (decision.notice !== undefined) {
          await createSystemMessage(db, bus, {
            conversationId: message.conversationId,
            ...(message.threadRootId === undefined ? {} : { threadRootId: message.threadRootId }),
            kind: "info",
            bodyMd: decision.notice.text,
            systemMeta: { kind: "info" },
          });
        }

        // 그룹 DM 은 런마다 시킨 사람이 그 에이전트의 dmAccess 를 지금 통과하는지 본다(사람 간 DM 스펙 6.3) — 막히면 런을 만들지 않고 그
        // 자리(스레드면 그 스레드)에 시스템 메시지 하나. 대화는 계속 쓴다. 시킨 사람은 오케스트레이터가 저장할 값과 같게 넘긴다
        // 에이전트 DM 도 같은 관문을 지난다 — 그 세션에 초대한 에이전트를 주인이 지금 부를 수 있는지(세션 에이전트 초대 I15, 주인의 역할로 본다)
        const requestedBy =
          channel.kind === "direct" || channel.kind === "dm" || isPrivateChannel(channel)
            ? await requesterOf(db, { message })
            : undefined;
        const byId = new Map(agentList.map((a) => [a.id, a]));
        // 열린 위임의 위임자를 부른 멘션은 런을 만들지 않는다 — 결과는 모아서 한 번에 간다(스펙 「깨우기」). 시스템 카드도 남기지 않는다
        // 한도에 막힌 멘션도 같다 — 남기면 그 글이 위임자를 막힌 구성원으로 둔 새 위임이 되어 곧바로 이 에이전트를 다시 깨운다
        const keep = async (agentId: string) =>
          !(sourceRun && deps.delegations && (await suppressed(sourceRun, agentId)));
        const plans = await filterAsync(decision.runs, async (plan) => keep(plan.agentId));
        const blocked = await filterAsync(decision.blocked, async (b) => keep(b.agentId));
        const started: Run[] = [];
        const gateBlocked: { agentId: string; reason: string }[] = [];
        // 관문이 막으면(null) 알림은 관문이 이미 남겼다 — 여기서는 넘어간다
        for (const plan of plans) {
          if (requestedBy !== undefined) {
            const block = await directRunBlock(db, {
              channelId: channel.id,
              agentId: plan.agentId,
              requestedBy,
            });
            if (block !== null) {
              await createSystemMessage(db, bus, {
                conversationId: message.conversationId,
                ...(message.threadRootId === undefined ? {} : { threadRootId: message.threadRootId }),
                kind: "info",
                bodyMd: `@${await handleOf(byId, plan.agentId)}는 이 요청에 답하지 않았습니다. ${DIRECT_RUN_BLOCK_REASON[block]}`,
                systemMeta: { kind: "info" },
              });
              gateBlocked.push({ agentId: plan.agentId, reason: "dm_access" });
              continue;
            }
          }
          try {
            const run = await deps.enqueue(
              { ...plan, channelId: channel.id, conversationId: message.conversationId },
              requestedBy === undefined ? { message } : { message, requestedBy },
            );
            if (run) started.push(run);
            else gateBlocked.push({ agentId: plan.agentId, reason: "run_limit" });
          } catch (err) {
            logger.error({ err, messageId: message.id, agentId: plan.agentId }, "route: enqueue failed");
          }
        }
        if (sourceRun && deps.delegations) {
          await deps.delegations.onRouted({
            message,
            sourceRun,
            runs: started,
            blocked: [...gateBlocked, ...blocked.map((b) => ({ agentId: b.agentId, reason: b.reason }))],
          });
        }
        if (sourceRun && blocked.length > 0) {
          await announceBlocked(
            channel,
            sourceRun,
            blocked,
            byId,
            message.conversationId,
            message.threadRootId,
          );
        }
      });
    },
  };
}
