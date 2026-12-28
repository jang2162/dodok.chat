import { SUBSESSION_BRIEF_MSG } from "../../auth/channel-access";
import {
  type Agent,
  type Conversation,
  type Message,
  type Run,
  type RunState,
  SUBSESSION_MAX_DEPTH,
  type SubsessionTarget,
} from "@dodok/shared";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { authorizeConversationCreate } from "../../auth/policies";
import { roleOf } from "../../auth/roles";
import { type Db, one } from "../../db/client";
import { agents, conversations, messages } from "../../db/schema";
import { apiError, HttpError } from "../../http/errors";
import type { ServerBus } from "../../realtime/bus";
import { josa } from "../../util/josa";
import { getAgent, isAgentActive } from "../agents/service";
import { getChannel, isSessionManager, listMembers } from "../channels/service";
import { insertInvite, sessionAgentIds } from "../conversations/invited-agents";
import {
  type CloseDeps,
  closeOpenDescendants,
  setConversationClosed,
  type SubsessionCloseHooks,
} from "../conversations/service";
import { assertConversationWritable, getConversation } from "../conversations/store";
import type { DelegationService } from "../delegations/service";
import { delegationsOfSubsession, listOpenDelegations } from "../delegations/store";
import {
  createAgentMessage,
  createSystemMessage,
  createUserMessage,
  getMessage,
  hydrateForClient,
} from "../messages/service";
import type { RunGate } from "../ops/budget";
import { TERMINAL_STATUSES } from "../runs/machine";
import type { OrchestratorLogger } from "../runs/orchestrator";
import { getRun, getRunRequestedBy } from "../runs/store";
import {
  closePendingRunOf,
  descendantsOf,
  finalizeClose,
  hydrateSubsession,
  insertSubsession,
  pendingCloses,
  reserveClose,
  subsessionStateOf,
  unnotifiedSubsessions,
} from "./store";

// 서브세션 서비스(서브세션 스펙 「열기」·「닫기와 결과」·「확인 필요와 알림」) — 열기(에이전트·사람), 닫기 예약과 확정, 사람의 닫기
// (연쇄는 conversations/service.ts setConversationClosed 가 이 서비스의 훅으로), 「확인 필요」 알림. run.state 를 구독한다(wiring.ts)

/** 제목이 없을 때 브리프에서 따오는 길이(코드 포인트) — 세션 자동 제목과 같다 */
const TITLE_BRIEF_MAX = 40;

export type OpenSubsessionsResult = {
  /** 본 세션에 선 앵커 글 — 에이전트가 열면 위임 id 이기도 하다 */
  anchorMessageId: string;
  subsessions: { agentId: string; handle: string; conversationId: string; title: string }[];
  /**
   * 열지 못한 대상 — not_member(이 세션의 에이전트가 아님·모르는 에이전트)·disabled(꺼짐·보관). run_limit 은 서브세션은 열렸지만
   * 브리프 런이 관문에 막힌 것이다(conversationId 가 있다 — 그 서브세션은 곧바로 「확인 필요」). open_failed 는 서버 쪽 오류로 그 대상을
   * 열지 못한 것이다 — conversationId 가 없으면 서브세션이 생기지 않았고, 있으면 생겼지만 브리프 런을 세우지 못해 곧바로 「확인 필요」.
   * 앞서 연 서브세션은 되돌리지 않는다. 채널 보관·대화 닫힘처럼 일부러 던진 오류(ApiError)면 남은 대상을 만들지 않고, 위임·부모 갱신을
   * 마친 뒤 결과 대신 그 오류를 던진다(「확인 필요」 알림은 하지 않는다)
   */
  blocked: { agentId?: string; handle: string; reason: string; conversationId?: string }[];
};

export type SubsessionService = {
  /** 채널 안 에이전트 런이 연다(제어 도구 open_subsessions) — 부모는 그 런의 대화, 앵커 글은 위임자 이름, 모아 받기 위임을 만든다 */
  openByAgent(input: {
    run: Run;
    targets: SubsessionTarget[];
    /** openByPerson 의 것과 같다. `index` 는 targets 의 자리 */
    onCreated?: (conversationId: string, index: number) => Promise<void>;
  }): Promise<OpenSubsessionsResult>;
  /** 사람이 연다(REST) — 앵커 글은 시스템 글, 위임은 없다. 읽기 판정은 부르는 쪽(라우트)이 했다 */
  openByPerson(input: {
    userId: string;
    parentConversationId: string;
    originMessageId?: string;
    targets: SubsessionTarget[];
    /** 서브세션이 생긴 뒤, 첫 글과 실행이 서기 전 — 실행은 그 자리에서 곧바로 나가므로 그 실행이 알아야 할 것은 여기서 적는다 */
    onCreated?: (conversationId: string) => Promise<void>;
  }): Promise<OpenSubsessionsResult>;
  /** 이 사람이 그 채널에 서브세션을 열 수 있는가 — 아니면 던진다. 열기 전에 다른 것을 만드는 쪽이 먼저 묻는다 */
  assertCanOpen(channelId: string, userId: string): Promise<void>;
  /**
   * close_subsession — 결과를 저장하고 닫기를 예약한다. 부른 런이 끝나면 닫힌다(onRunState) — 그때 열린 자손도 결과 「(본 세션이 닫힘)」로
   * 함께 닫는다. openDescendants 는 예약 때 열려 있던 자손 수(에이전트에게 알리는 값)
   */
  reserveCloseByRun(input: { run: Run; result: string }): Promise<{
    closing: true;
    conversationId: string;
    openDescendants: number;
  }>;
  /** 사람의 「닫기」 — 결과가 없으면 「(결과 없이 사람이 닫음)」. 권한은 부르는 쪽(라우트) */
  closeByPerson(input: {
    userId: string;
    conversationId: string;
    result?: string;
    cascade?: boolean;
  }): Promise<Conversation>;
  /** 닫기(setConversationClosed)가 되돌려 부르는 면 — REST PATCH 도 이것을 넘긴다 */
  closeHooks: SubsessionCloseHooks;
  /** 그 대화의 일이 런 없이 끝났을 수 있다(막힌 정리 런 등) — 서브세션이고 진행 중인 일이 없으면 「확인 필요」 */
  recheck(conversationId: string): Promise<void>;
  /** 러너의 백그라운드 작업 목록이 바뀌었다. 비었으면 추가 응답이 설 틈(BACKGROUND_SETTLE_MS)을 두고 잰다 */
  onBackgroundTasks(conversationId: string, working: boolean): Promise<void>;
  stop(): void;
  /** run.state 구독자 — 예약한 런이 끝나면 닫고, 서브세션에 도는 런이 없어지면 「확인 필요」 */
  onRunState(run: RunState): Promise<void>;
  /** 부팅 — 예약한 런이 이미 끝난 서브세션을 닫는다. 위임 복구(delegations.recoverOnBoot)보다 먼저(닫힘이 위임을 풀 수 있다) */
  recoverOnBoot(): Promise<void>;
};

/** 러너는 작업이 끝나면 목록부터 비우고 추가 응답의 런을 조금 뒤에 연다 */
export const BACKGROUND_SETTLE_MS = 10_000;
/** 서버를 다시 띄우면 작업 목록이 비어 있다 — 러너가 붙어 다시 알릴 때까지(BACKGROUND_RESYNC_MS) 기다렸다가 잰다 */
export const RESTART_RECHECK_MS = 60_000;
/** 다시 띄운 뒤 재는 범위 — 오래 손대지 않은 서브세션의 알림이 이제 와서 가지 않게 */
const RESTART_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

export function createSubsessionService(deps: {
  db: Db;
  workspaceId: string;
  bus: ServerBus;
  enqueue: RunGate["enqueue"];
  delegations: Pick<
    DelegationService,
    "openSubsessionDelegation" | "onSubsessionClosed" | "closeWithoutWake"
  >;
  runs: { abortConversation(conversationId: string): Promise<void> };
  logger: OrchestratorLogger;
  now?: () => Date;
  /** 시험이 줄인다 */
  settleMs?: number;
  restartRecheckMs?: number;
}): SubsessionService {
  const { db, bus, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const settling = new Map<string, ReturnType<typeof setTimeout>>();
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  const checkLater = (work: () => Promise<unknown>, ms: number) => {
    const timer = setTimeout(
      () => db.later(work, (err) => logger.error({ err }, "subsession delayed check failed")),
      ms,
    );
    timer.unref?.();
    return timer;
  };

  const emitConversation = async (id: string) => {
    const c = await getConversation(db, id);
    if (c) await bus.emit("conversation.updated", { conversation: await hydrateSubsession(db, c) });
  };
  const emitMessage = async (id: string) => {
    const m = await getMessage(db, id);
    const [message] = m ? await hydrateForClient(db, [m]) : [];
    if (message) await bus.emit("message.updated", { message });
  };

  const agentByHandle = async (workspaceId: string, handle: string): Promise<Agent | undefined> => {
    const row = await one(
      db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), eq(agents.handle, handle.replace(/^@/, "")))),
    );
    return row ? await getAgent(db, row.id) : undefined;
  };

  /** 브리프 앞 40자 — 공백(줄바꿈 포함)을 하나로 접는다 */
  const briefHead = (brief: string) =>
    [...brief.replace(/\s+/g, " ").trim()].slice(0, TITLE_BRIEF_MAX).join("");

  type Opener = { kind: "agent"; run: Run; requestedBy: string } | { kind: "user"; userId: string };

  /** 세션을 만들 수 있는 사람인가(세션 정책 create) — direct 는 참여자 누구나(conversations/service.ts resolveSendConversation 과 같다) */
  const authorizeOpen = async (channelId: string, userId: string) => {
    const channel = await getChannel(db, channelId);
    if (!channel) throw apiError("NOT_FOUND", "channel not found");
    authorizeConversationCreate(
      await roleOf(db, channel.workspaceId, userId),
      channel.sessionPolicy,
      channel.kind === "direct" || (await isSessionManager(db, channel.id, userId)),
    );
    return channel;
  };

  async function open(input: {
    parent: Conversation;
    opener: Opener;
    threadRootId?: string;
    targets: SubsessionTarget[];
    onCreated?: (conversationId: string, index: number) => Promise<void>;
  }): Promise<OpenSubsessionsResult> {
    const { parent, opener } = input;
    const channel = await getChannel(db, parent.channelId);
    if (!channel) throw apiError("NOT_FOUND", "channel not found");
    const depth = (parent.subsession?.depth ?? 0) + 1;
    const inSession = new Set(
      await sessionAgentIds(db, { channelId: channel.id, conversationId: parent.id }),
    );
    const channelAgents = new Set(
      (await listMembers(db, channel.id)).filter((m) => m.memberType === "agent").map((m) => m.memberId),
    );

    const blocked: OpenSubsessionsResult["blocked"] = [];
    const ok: { agent: Agent; target: SubsessionTarget }[] = [];
    for (const target of input.targets) {
      const agent =
        target.agentId !== undefined
          ? await getAgent(db, target.agentId, channel.workspaceId)
          : await agentByHandle(channel.workspaceId, target.handle ?? "");
      if (opener.kind === "agent" && agent?.id === opener.run.agentId)
        throw apiError("VALIDATION", "자기 자신에게는 서브세션을 열 수 없습니다");
      if (!agent) {
        blocked.push({ handle: target.handle ?? target.agentId ?? "", reason: "not_member" });
      } else if (!isAgentActive(agent)) {
        // 보관한 에이전트는 세션 에이전트 목록에서도 빠진다 — 멤버 판정보다 먼저 봐야 「꺼짐」으로 읽힌다
        blocked.push({ agentId: agent.id, handle: agent.handle, reason: "disabled" });
      } else if (!inSession.has(agent.id)) {
        blocked.push({ agentId: agent.id, handle: agent.handle, reason: "not_member" });
      } else {
        ok.push({ agent, target });
      }
    }
    if (ok.length === 0)
      throw apiError(
        "VALIDATION",
        `열 수 있는 대상이 없습니다: ${blocked.map((b) => `${b.handle}(${b.reason})`).join(", ")}`,
      );

    // 제목이 없으면 「@핸들 · 브리프 앞 40자」
    const titles = ok.map(
      ({ agent, target }) => target.title ?? `@${agent.handle} · ${briefHead(target.brief)}`,
    );
    // 앵커 글 — 멘션 토큰이 되지 않게 @ 를 뺀다(라우터를 거치지 않지만 토큰이면 멘션 표시·알림이 붙는다)
    const bodyMd = [
      `서브세션 ${ok.length}개로 맡김`,
      ...ok.map(
        ({ agent, target }) =>
          `- ${agent.handle} · ${(target.title ?? briefHead(target.brief)).replaceAll("@", "")}`,
      ),
    ].join("\n");
    const thread = input.threadRootId === undefined ? {} : { threadRootId: input.threadRootId };
    const anchor: Message =
      opener.kind === "agent"
        ? await createAgentMessage(db, bus, {
            conversationId: parent.id,
            agentId: opener.run.agentId,
            runId: opener.run.id,
            externalId: `subsession-anchor:${uuidv7()}`,
            bodyMd,
            ...thread,
          })
        : await createSystemMessage(db, bus, {
            conversationId: parent.id,
            kind: "info",
            bodyMd,
            systemMeta: { kind: "info" },
            ...thread,
          });

    const requestedBy = opener.kind === "agent" ? opener.requestedBy : opener.userId;
    const opened: OpenSubsessionsResult["subsessions"] = [];
    const briefBlocked: string[] = [];
    // 일부러 던진 오류(채널 보관·대화 닫힘 등) — 남은 대상의 서브세션 행을 더 만들지 않고, 반복 뒤 처리를 마친 다음 부른 쪽에 그대로 던진다
    let stop: HttpError | undefined;
    for (const [i, { agent, target }] of ok.entries()) {
      const id = uuidv7();
      const title = titles[i] as string;
      const participants = [
        { agentId: agent.id, role: "delegatee" as const },
        ...(opener.kind === "agent" && opener.run.agentId !== agent.id
          ? [{ agentId: opener.run.agentId, role: "delegator" as const }]
          : []),
      ];
      // 대상 하나가 실패해도 앞서 연 서브세션은 되돌리지 않고 다음 대상으로 넘어간다 — 못 연 대상만 open_failed 로 알린다
      let child: Conversation;
      try {
        child = await db.tx(async (tx) => {
          const c = await insertSubsession(tx, {
            id,
            channelId: channel.id,
            parentConversationId: parent.id,
            originMessageId: anchor.id,
            depth,
            brief: target.brief,
            title,
            titleSource: target.title === undefined ? "auto" : "user",
            createdBy:
              opener.kind === "agent"
                ? { type: "agent", id: opener.run.agentId }
                : { type: "user", id: opener.userId },
            agents: participants,
            createdAt: now(),
          });
          // 부모 세션에만 초대된 에이전트(채널 멤버 아님)는 서브세션에도 초대한다 — 그래야 그 안에서 멘션·응답한다
          for (const p of participants) {
            if (!channelAgents.has(p.agentId))
              await insertInvite(tx, { conversationId: id, agentId: p.agentId, invitedBy: requestedBy });
          }
          return c;
        });
      } catch (err) {
        logger.error({ err, agentId: agent.id }, "subsession insert failed");
        blocked.push({ agentId: agent.id, handle: agent.handle, reason: "open_failed" });
        if (err instanceof HttpError) {
          stop = err;
          break;
        }
        continue;
      }
      opened.push({ agentId: agent.id, handle: agent.handle, conversationId: id, title });
      let brief: Message;
      try {
        await input.onCreated?.(id, input.targets.indexOf(target));
        await bus.emit("conversation.created", { conversation: await hydrateSubsession(db, child) });
        // 브리프 — 서브세션의 첫 글. 라우터를 거치지 않는다(보통 멘션 위임을 만들지 않게 — 스펙 「서브세션 안」) — 그 글로 대상의 런을 직접 세운다
        const briefBody = `@${agent.handle} ${target.brief}`;
        brief =
          opener.kind === "agent"
            ? await createAgentMessage(db, bus, {
                conversationId: id,
                agentId: opener.run.agentId,
                externalId: `subsession-brief:${id}`,
                bodyMd: briefBody,
              })
            : await createUserMessage(db, bus, {
                conversationId: id,
                authorId: opener.userId,
                bodyMd: briefBody,
                clientMsgId: `${SUBSESSION_BRIEF_MSG}${id}`,
              });
      } catch (err) {
        // 서브세션은 생겼지만 브리프 런을 세우지 못한다 — run_limit 처럼 곧바로 「확인 필요」
        logger.error({ err, conversationId: id, agentId: agent.id }, "subsession brief failed");
        blocked.push({ agentId: agent.id, handle: agent.handle, reason: "open_failed", conversationId: id });
        if (err instanceof HttpError) {
          stop = err;
          break;
        }
        briefBlocked.push(id);
        continue;
      }
      let run: Run | null = null;
      try {
        run = await deps.enqueue(
          {
            agentId: agent.id,
            triggerKind: "mention",
            rootMessageId: brief.id,
            relayDepth: 0,
            channelId: channel.id,
            conversationId: id,
          },
          { message: brief, requestedBy },
        );
      } catch (err) {
        logger.error({ err, conversationId: id, agentId: agent.id }, "subsession brief enqueue failed");
      }
      if (!run) {
        briefBlocked.push(id);
        blocked.push({ agentId: agent.id, handle: agent.handle, reason: "run_limit", conversationId: id });
      }
    }

    if (opener.kind === "agent") {
      await deps.delegations.openSubsessionDelegation({
        anchor,
        sourceRun: opener.run,
        subsessionIds: opened.map((o) => ({ agentId: o.agentId, conversationId: o.conversationId })),
        // 서브세션 없이 막힌 대상만 막힌 칸이다 — 모르는 에이전트(agentId 없음)는 칸을 만들 수 없다
        blocked: blocked.flatMap((b) =>
          b.agentId !== undefined && b.conversationId === undefined
            ? [{ agentId: b.agentId, reason: b.reason }]
            : [],
        ),
      });
    }
    // 부모의 직계 서브세션 수(subsessionCount)가 바뀌었다 — 웹 세션 목록이 접기 단추를 그 자리에서 단다
    const refreshed = await getConversation(db, parent.id);
    if (refreshed)
      await bus.emit("conversation.updated", { conversation: await hydrateSubsession(db, refreshed) });
    // 브리프 런이 관문에 막힌 서브세션은 곧바로 「확인 필요」 — 멈췄으면(보관·닫힘) 알릴 자리가 아니다
    if (stop) throw stop;
    for (const id of briefBlocked) await checkAttention(id);
    return { anchorMessageId: anchor.id, subsessions: opened, blocked };
  }

  /**
   * 열린 서브세션에 진행 중인 일이 없으면(working.ts) 「확인 필요」 — 들어설 때 한 번 알린다. 자식이 멈추면 그것을 기다리던 부모도 멈춘
   * 것이라 이어서 잰다
   */
  async function checkAttention(conversationId: string) {
    const c = await getConversation(db, conversationId);
    if (c?.subsession === undefined || c.closedAt !== undefined) return;
    if ((await subsessionStateOf(db, c)) !== "needs_attention") return;
    const marked = await one(
      db
        .update(conversations)
        .set({ attentionNotifiedAt: now() })
        .where(and(eq(conversations.id, conversationId), isNull(conversations.attentionNotifiedAt)))
        .returning({ id: conversations.id }),
    );
    if (!marked) return;
    const conversation = await hydrateSubsession(db, c);
    await bus.emit("subsession.attention", { conversation, userIds: await attentionTargets(c) });
    await bus.emit("conversation.updated", { conversation });
    await emitMessage(c.subsession.originMessageId);
    await checkAttention(c.subsession.parentConversationId);
  }

  /** 「확인 필요」 알림을 받을 사람 — 맡긴 위임자 런을 시킨 사람·사람이 연 서브세션이면 연 사람, 그리고 그 서브세션에 글을 쓴 사람 */
  async function attentionTargets(c: Conversation): Promise<string[]> {
    const ids = new Set<string>();
    for (const d of await delegationsOfSubsession(db, c.id)) {
      const by = await getRunRequestedBy(db, d.delegatorRunId);
      if (by) ids.add(by);
    }
    if (c.createdBy.type === "user") ids.add(c.createdBy.id);
    for (const row of await db
      .selectDistinct({ authorId: messages.authorId })
      .from(messages)
      .where(and(eq(messages.conversationId, c.id), eq(messages.authorType, "user")))) {
      if (row.authorId) ids.add(row.authorId);
    }
    return [...ids];
  }

  /** 일이 다시 시작됐다 — 그 서브세션과 위의 서브세션이 「확인 필요」를 벗어난다(다음에 다시 들어서면 다시 알린다) */
  async function clearAttention(conversationId: string) {
    const cleared = await one(
      db
        .update(conversations)
        .set({ attentionNotifiedAt: null })
        .where(and(eq(conversations.id, conversationId), isNotNull(conversations.attentionNotifiedAt)))
        .returning({ id: conversations.id }),
    );
    const sub = (await getConversation(db, conversationId))?.subsession;
    if (cleared) {
      await emitConversation(conversationId);
      if (sub) await emitMessage(sub.originMessageId);
    }
    if (sub) await clearAttention(sub.parentConversationId);
  }

  /** 닫힌 뒤 — 위임이 모으는 중이면 그 구성원이 끝난 것이고, 아니면(사람이 연 것·이미 정리로 넘어간 위임) 앵커 자리에 결과 글 */
  async function afterClosed(conversationId: string) {
    const { delegationOpen } = await deps.delegations.onSubsessionClosed(conversationId);
    const c = await getConversation(db, conversationId);
    if (c?.subsession === undefined) return;
    const anchor = await getMessage(db, c.subsession.originMessageId);
    if (!anchor) return;
    if (!delegationOpen) {
      await createSystemMessage(db, bus, {
        conversationId: anchor.conversationId,
        ...(anchor.threadRootId === undefined ? {} : { threadRootId: anchor.threadRootId }),
        kind: "info",
        bodyMd: `서브세션 ‘${c.title}’ 결과\n\n${c.subsession.resultText ?? ""}`.trimEnd(),
        systemMeta: { kind: "info" },
      });
    }
    await emitMessage(anchor.id);
    // 이 자식을 기다리던 서브세션 — 이어서 깨어날 런이 없으면 멈춘 것이다
    await checkAttention(c.subsession.parentConversationId);
  }

  /**
   * 예약한 런이 끝났다 — 열린 자손을 먼저 연쇄로 닫고(그 안의 위임은 깨우지 않는다 — 닫힌 이 서브세션에 정리 런이 서지 않게), 이것을 닫고,
   * 그 사이 돌던 다른 런은 멈춘다. 런 종료는 거절할 수 없으므로 열린 자손은 예약 때가 아니라 여기서 닫는다
   */
  async function finalizeReserved(conversationId: string, runId: string): Promise<void> {
    return db.section(async () => {
      if ((await closePendingRunOf(db, conversationId)) !== runId) return;
      const openDescendants = (await descendantsOf(db, conversationId)).filter(
        (c) => c.closedAt === undefined,
      );
      if (openDescendants.length > 0)
        await closeOpenDescendants(closeDeps(), { conversationId, descendants: openDescendants });
      if (!(await finalizeClose(db, conversationId, {}))) return;
      const handle = (await getAgent(db, (await getRun(db, runId))?.agentId ?? ""))?.handle;
      await createSystemMessage(db, bus, {
        conversationId,
        kind: "info",
        bodyMd:
          handle === undefined
            ? "결과를 보고하고 이 서브세션을 닫았습니다"
            : `@${handle} ${josa(handle, "이", "가")} 결과를 보고하고 이 서브세션을 닫았습니다`,
        systemMeta: { kind: "info" },
      });
      await emitConversation(conversationId);
      await afterClosed(conversationId);
      await deps.runs.abortConversation(conversationId);
    });
  }

  const closeHooks: SubsessionCloseHooks = {
    async closeDelegationsIn(conversationIds) {
      for (const id of conversationIds) {
        for (const d of await listOpenDelegations(db, { conversationId: id }))
          await deps.delegations.closeWithoutWake(d.id);
      }
    },
    afterClosed,
  };
  const closeDeps = (): CloseDeps => ({ db, bus, runs: deps.runs, subsessions: closeHooks });

  return {
    async openByAgent({ run, targets, onCreated }) {
      return db.section(async () => {
        const parent = await getConversation(db, run.conversationId);
        if (!parent) throw apiError("NOT_FOUND", "conversation not found");
        if ((parent.subsession?.depth ?? 0) + 1 > SUBSESSION_MAX_DEPTH)
          throw apiError("VALIDATION", `서브세션은 ${SUBSESSION_MAX_DEPTH}단까지만 열 수 있습니다`);
        const requestedBy = await getRunRequestedBy(db, run.id);
        if (requestedBy === null)
          throw apiError("FORBIDDEN", "사람이 요청한 실행에서만 서브세션을 열 수 있습니다");
        await assertConversationWritable(db, parent.id);
        // 닫는 중인 서브세션 안에서 열면 예약한 런이 끝날 때 곧바로 연쇄로 닫힌다 — 열지 않는다
        if ((await closePendingRunOf(db, parent.id)) !== undefined)
          throw apiError("CONFLICT", "닫는 중인 서브세션에서는 서브세션을 열 수 없습니다");
        const channel = await authorizeOpen(parent.channelId, requestedBy);
        // 서브세션 열기도 릴레이 한 턴이다 — 멘션 릴레이(router/decide.ts)와 같은 한도로, 「열기 → 닫기 → 깨우기 → 다시 열기」 고리를 막는다.
        // 서브세션 안 브리프 런은 깊이 0 부터 다시 센다(open)
        if (run.relayDepth >= channel.relayPolicy.maxRelayTurns)
          throw apiError("CONFLICT", "릴레이 턴 한도에 도달해 이 실행에서는 서브세션을 더 열 수 없습니다");
        return open({
          parent,
          opener: { kind: "agent", run, requestedBy },
          ...(run.threadRootId === undefined ? {} : { threadRootId: run.threadRootId }),
          targets,
          ...(onCreated === undefined ? {} : { onCreated }),
        });
      });
    },

    async assertCanOpen(channelId, userId) {
      await authorizeOpen(channelId, userId);
    },

    async openByPerson({ userId, parentConversationId, originMessageId, targets, onCreated }) {
      return db.section(async () => {
        const parent = await assertConversationWritable(db, parentConversationId);
        if ((parent.subsession?.depth ?? 0) + 1 > SUBSESSION_MAX_DEPTH)
          throw apiError("VALIDATION", `서브세션은 ${SUBSESSION_MAX_DEPTH}단까지만 열 수 있습니다`);
        // 에이전트 길과 같다 — 닫는 중인 서브세션 안에서 열면 예약한 런이 끝날 때 곧바로 연쇄로 닫힌다
        if ((await closePendingRunOf(db, parent.id)) !== undefined)
          throw apiError("CONFLICT", "닫는 중인 서브세션에서는 서브세션을 열 수 없습니다");
        await authorizeOpen(parent.channelId, userId);
        let threadRootId: string | undefined;
        if (originMessageId !== undefined) {
          const origin = await getMessage(db, originMessageId);
          if (origin?.conversationId !== parent.id)
            throw apiError("VALIDATION", "originMessageId는 이 세션의 메시지여야 합니다");
          // 스레드 답글에서 열면 앵커 글도 그 스레드에(스펙 「어디서 열 수 있나」)
          threadRootId = origin.threadRootId;
        }
        return open({
          parent,
          opener: { kind: "user", userId },
          ...(threadRootId === undefined ? {} : { threadRootId }),
          targets,
          ...(onCreated === undefined ? {} : { onCreated }),
        });
      });
    },

    async reserveCloseByRun({ run, result }) {
      const c = await getConversation(db, run.conversationId);
      if (c?.subsession === undefined)
        throw apiError("VALIDATION", "close_subsession 은 서브세션 안의 런에서만 부를 수 있습니다");
      if (c.closedAt !== undefined) throw apiError("CONFLICT", "이미 닫힌 서브세션입니다");
      if (c.subsession.state === "closing") throw apiError("CONFLICT", "이미 닫는 중인 서브세션입니다");
      if (!(await reserveClose(db, c.id, { runId: run.id, resultText: result })))
        throw apiError("CONFLICT", "이미 닫힌 서브세션입니다");
      await emitConversation(c.id);
      await emitMessage(c.subsession.originMessageId);
      const openDescendants = (await descendantsOf(db, c.id)).filter((d) => d.closedAt === undefined).length;
      // 주체 확인과 예약 사이에 런이 이미 끝났으면 onRunState 가 지나갔다 — 기다리지 않고 곧바로 닫는다
      const latest = await getRun(db, run.id);
      if (latest === undefined || TERMINAL_STATUSES.has(latest.status)) {
        db.follow(() => finalizeReserved(c.id, run.id)).catch((err: unknown) => {
          logger.error({ err, conversationId: c.id }, "subsession close failed");
        });
      }
      return { closing: true, conversationId: c.id, openDescendants };
    },

    async closeByPerson({ userId, conversationId, result, cascade }) {
      return db.section(async () => {
        const c = await getConversation(db, conversationId);
        if (!c) throw apiError("NOT_FOUND", "conversation not found");
        if (c.subsession === undefined) throw apiError("VALIDATION", "서브세션이 아닙니다");
        return setConversationClosed(closeDeps(), {
          conversationId,
          byUserId: userId,
          closed: true,
          ...(cascade === undefined ? {} : { cascade }),
          ...(result === undefined || result.trim() === "" ? {} : { resultText: result }),
        });
      });
    },

    closeHooks,

    async recheck(conversationId) {
      try {
        await checkAttention(conversationId);
      } catch (err) {
        logger.error({ err, conversationId }, "subsession recheck failed");
      }
    },

    async onBackgroundTasks(conversationId, working) {
      clearTimeout(settling.get(conversationId));
      settling.delete(conversationId);
      if (working) return clearAttention(conversationId);
      settling.set(
        conversationId,
        checkLater(async () => {
          settling.delete(conversationId);
          await checkAttention(conversationId);
        }, deps.settleMs ?? BACKGROUND_SETTLE_MS),
      );
    },

    stop() {
      for (const timer of settling.values()) clearTimeout(timer);
      settling.clear();
      clearTimeout(restartTimer);
    },

    async onRunState(run) {
      try {
        const c = await getConversation(db, run.conversationId);
        if (c?.subsession === undefined || c.closedAt !== undefined) return;
        if (!TERMINAL_STATUSES.has(run.status)) {
          // queued 만 보지 않는다 — 백그라운드 작업의 추가 응답 런(adoptRun)은 queued 없이 streaming 으로 선다. 표시가 없으면 아무것도 하지 않는다
          await clearAttention(c.id);
          return;
        }
        const pending = (
          await one(
            db
              .select({ runId: conversations.closePendingRunId })
              .from(conversations)
              .where(eq(conversations.id, c.id)),
          )
        )?.runId;
        if (pending === run.id) {
          db.follow(() => finalizeReserved(c.id, run.id)).catch((err: unknown) => {
            logger.error({ err, conversationId: c.id }, "subsession close failed");
          });
          return;
        }
        await checkAttention(c.id);
      } catch (err) {
        logger.error({ err, runId: run.id }, "subsession run state failed");
      }
    },

    async recoverOnBoot() {
      restartTimer = checkLater(async () => {
        const since = new Date(now().getTime() - RESTART_LOOKBACK_MS);
        for (const id of await unnotifiedSubsessions(db, since)) await checkAttention(id);
      }, deps.restartRecheckMs ?? RESTART_RECHECK_MS);
      return db.section(async () => {
        for (const { conversationId, runId } of await pendingCloses(db, deps.workspaceId)) {
          const run = await getRun(db, runId);
          if (run && !TERMINAL_STATUSES.has(run.status)) continue;
          try {
            await finalizeReserved(conversationId, runId);
          } catch (err) {
            logger.error({ err, conversationId }, "subsession recover close failed");
          }
        }
      });
    },
  };
}
