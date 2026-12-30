import {
  type Attachment,
  type Conversation,
  findMessageLinks,
  InboundDeliver,
  type InboundSubsession,
  LINKED_MESSAGE_ATTACHMENTS_MAX,
  LINKED_MESSAGE_ROOT_TEXT_MAX,
  LINKED_MESSAGE_TEXT_MAX,
  type LinkedMessage,
  type Message,
  type Participant,
  type RelayPolicy,
  type Run,
  type RunnerProgram,
  type RunTriggerKind,
  renderForAgent,
} from "@dodok/shared";
import { and, desc, eq, gte, inArray, isNull, lt, lte } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import {
  linkedConversationIds,
  readableConversationSqlFor,
  isChannelLike,
  isPrivateChannel,
} from "../../auth/channel-access";
import { type DbOrTx, one } from "../../db/client";
import {
  agents,
  automations,
  channelMembers,
  componentInteractions,
  gateways,
  messages,
  runs,
  users,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import { getAgent } from "../agents/service";
import { getChannel } from "../channels/service";
import { invitedAgentIds, sessionParticipants } from "../conversations/invited-agents";
import { getConversation } from "../conversations/store";
import { getMessage, getReadableMessage } from "../messages/service";
import { getOpsSettings } from "../ops/settings";
import type { AgentSessionRow } from "../sessions/service";
import { delegatorOf } from "../subsessions/store";
import * as store from "./store";

/** InboundContext.recentMessages 상한(계약 스펙 8.2) — 스레드 최근 메시지도 같은 상한 */
export const RECENT_MESSAGES_MAX = 20;

/** 스레드 문맥에 싣는 루트 본문 상한(스펙 2.3) */
export const THREAD_ROOT_TEXT_MAX = 4000;

/**
 * 1:1 DM 런의 릴레이 규칙 줄 — 초대가 없는 DM 세션에는 릴레이가 없다(에이전트 DM 계획 PD6). 초대가 있는 세션은 relayRulesFor(세션 에이전트
 * 초대 I16·I17 — DM 의 relay_policy 는 쌍 전부·턴 4). 채널 문구를 그대로 실으면
 * 「@멘션하면 그 에이전트가 이어받습니다」가 거짓이 된다. 러너의 `<relay-rules>` 도 이 값을 받는다(runner-adapter buildChannelRulesAppend)
 */
export const DM_RELAY_RULES = "DM 에는 릴레이가 없습니다 — @핸들은 글로만 남습니다.";

export type InboundTrigger = {
  message?: Message;
  /** interaction·continue 런: formatInteractionText 결과 */
  interactionText?: string;
  /** 사용자가 누른 컴포넌트가 달린 메시지 */
  interactionMessageId?: string;
  /** 정리 런: 위임 글 M 과 서버가 만든 결과 본문(위임 모아 받기 스펙 「깨우기」) */
  gather?: { messageId: string; text: string };
  /** 서버가 하는 말 — 정리 런과 같은 모양으로 싣는다 */
  notice?: { messageId: string; text: string };
};

/** 정리 런 인바운드의 작성자 — 옛 플러그인도 받는 기존 모양(kind interaction + system 작성자)으로 싣는다(계획 Global Constraints) */
export const GATHER_AUTHOR = { type: "system", handle: "dodok", displayName: "위임 결과" } as const;

/** requesterOf 가 보는 트리거 몫 — orchestrator EnqueueTrigger 의 일부 */
export type RequesterTrigger = {
  message?: Message;
  /** interaction·continue 런의 component_interactions.id */
  interactionId?: string;
  /** 부르는 쪽이 이미 안다면(다시 실행 — 원래 런의 값) 그 값 */
  requestedBy?: string | null;
};

/**
 * 그 런을 시킨 사람(제어 MCP 스펙 「그 런을 시킨 사람」 절 표) — 사람 글의 멘션·자동 응답은 작성자, 카드 상호작용·「이어가기」는 누른
 * 사람, 릴레이는 앞 런(트리거 에이전트 글의 런)의 값 — 그 런이 끝난 뒤에 저장된 글이면 null, 자동화 글로 시작한 사슬은 null.
 * 릴레이가 앞 런을 물려받으므로 사슬 전체가 처음 사람(또는 null)을 지닌다 — 에이전트 글을 작성자로 보면 사슬 중간에서 사람이 사라지고, 자동화 글을 사람으로 보면 권한이 생긴다
 * 오케스트레이터(런을 만들 때)와 라우터(그룹 DM 의 시킨 사람 관문 — 런을 만들기 전에)가 같은 값을 보게 여기 한곳에 둔다
 */
export async function requesterOf(db: DbOrTx, trigger: RequesterTrigger): Promise<string | null> {
  if (trigger.requestedBy !== undefined) return trigger.requestedBy;
  if (trigger.interactionId !== undefined) {
    return (
      (
        await one(
          db
            .select({ userId: componentInteractions.userId })
            .from(componentInteractions)
            .where(eq(componentInteractions.id, trigger.interactionId)),
        )
      )?.userId ?? null
    );
  }
  const message = trigger.message;
  if (message?.authorType === "user") return message.authorId ?? null;
  if (message?.authorType === "agent" && message.runId !== undefined) {
    // 늦은 정본·옛 runId 를 단 글 — 앞 런이 끝난 뒤에 저장된 글이 낳은 릴레이는 시킨 사람을 물려받지 않는다(스펙 「구현과 맞춘 것」)
    const parent = await store.getRun(db, message.runId);
    if (parent?.endedAt !== undefined && Date.parse(parent.endedAt) < Date.parse(message.createdAt))
      return null;
    return store.getRunRequestedBy(db, message.runId);
  }
  return null;
}

export type BuildInboundInput = {
  run: Run;
  trigger: InboundTrigger;
  session: AgentSessionRow;
  needsPromptContext: boolean;
  now?: Date;
  /** 웹 오리진(PUBLIC_URL) — 트리거 글의 같은 오리진 메시지 링크를 펼친다(linkedMessagesFor). 없으면 펼치지 않는다 */
  origin?: string;
  /** 이 채널에 시키지 않은 것도 올려도 된다(InboundContext.boardSelfAdd) */
  boardSelfAdd?: "suggest" | "add" | undefined;
};

type InboundAuthor = InboundDeliver["message"]["author"];
type AuthorRef = { authorType: string; authorId?: string | null | undefined };

/**
 * 스펙 7장 — 서버가 채우는 인바운드. 메시지 트리거면 그 메시지 이전, 상호작용 트리거(interaction·continue)면 컴포넌트가
 * 달린 메시지까지의 그 대화의 normal 메시지를 싣는다 — 대화 런은 그 대화 최상위만 recentMessages 로, 스레드 런은 그 스레드 답글만
 * context.thread 로(루트 따로, recentMessages 는 빈 배열 — 스펙 2.3). 계약을 어기면 InboundDeliver.parse 가 던진다.
 */
export async function buildInboundDeliver(db: DbOrTx, input: BuildInboundInput): Promise<InboundDeliver> {
  const { run, trigger, session } = input;
  const channel = await getChannel(db, run.channelId);
  if (!channel) throw apiError("NOT_FOUND", "channel not found");
  const conversation = await getConversation(db, run.conversationId);
  if (!conversation) throw apiError("NOT_FOUND", "conversation not found");
  const agent = await one(
    db
      .select({ providerAgentId: agents.providerAgentId, gatewayOwnerId: gateways.ownerUserId })
      .from(agents)
      .leftJoin(gateways, eq(gateways.id, agents.gatewayId))
      .where(eq(agents.id, run.agentId)),
  );
  if (!agent) throw apiError("NOT_FOUND", "agent not found");
  const dmOwner = channel.kind === "dm" ? await dmOwnerOf(db, channel.dmOwnerId) : undefined;
  // 그 세션(대화)에 초대한 에이전트 — 일반 채널·DM·그룹 DM 모두(세션 에이전트 초대 스펙 5.2·I14). 다른 세션의 초대는 실리지 않는다
  const invited = new Set(await invitedAgentIds(db, run.conversationId));
  // 초대가 있는 DM 세션은 1:1 이 아니다(I17) — 그 세션의 런은 원래 에이전트도 `channel` 로, 릴레이 규칙도 채널과 같은 문단으로
  const dmOneToOne = dmOwner !== undefined && invited.size === 0;
  // 주인 DM 만 OpenClaw 에 `direct` 로 — direct 런에는 에이전트 워크스페이스의 MEMORY.md 가 실리므로 DM 의 사람이 그 Gateway 의 주인일 때만.
  // 주인이 없는 옛 Gateway·러너 에이전트(Gateway 없음)는 gatewayOwnerId 가 null 이라 dmOwner.id 와 같을 수 없어 늘 channel
  const dmDirect = dmOneToOne && agent.gatewayOwnerId === dmOwner.id;
  // DM 의 참여자는 주인과 DM 에이전트, 그리고 그 세션에 초대한 에이전트뿐이다(계획 PD8·I17). DM 멤버 행은 주인·에이전트 둘만 만들지만
  // (dms/service.ts findOrCreateDm) 헤더가 그 불변에 기대지 않게 여기서도 거른다 — 다른 사람이 실리면 에이전트가 DM 을 여럿이 보는 자리로 읽는다
  const sessionKey = { channelId: run.channelId, conversationId: run.conversationId };
  const participants = (await sessionParticipants(db, sessionKey)).filter(
    (p) =>
      dmOwner === undefined ||
      (p.type === "user" ? p.id === dmOwner.id : p.id === channel.dmAgentId || invited.has(p.id)),
  );
  // 글 풀기는 보관한 에이전트·비활성 멤버까지 — 옛 멘션이 @unknown 이 되지 않게. 헤더 「참여자:」·릴레이 규칙은 participants 만
  const renderable = await sessionParticipants(db, sessionKey, { includeInactive: true });

  let message: InboundDeliver["message"];
  let recentUpTo: { seq: number; inclusive: boolean };
  if (trigger.message) {
    const m = trigger.message;
    message = {
      id: m.id,
      author: (await resolveAuthors(db, [m]))(m),
      // 텍스트는 그대로 — 트리거 첨부의 알림 줄은 플러그인이 붙인다(스펙 5.1-4)
      text: renderForAgent(m.bodyMd, renderable),
      attachments: m.attachments,
      ts: m.createdAt,
    };
    recentUpTo = { seq: m.seq, inclusive: false };
  } else if (trigger.interactionText !== undefined && trigger.interactionMessageId !== undefined) {
    const target = await one(
      db
        .select({ seq: messages.seq })
        .from(messages)
        .where(
          and(eq(messages.id, trigger.interactionMessageId), eq(messages.conversationId, run.conversationId)),
        ),
    );
    if (!target) throw apiError("NOT_FOUND", "interaction message not found");
    message = {
      id: trigger.interactionMessageId,
      author: await interactionAuthor(db, run),
      text: trigger.interactionText,
      attachments: [],
      ts: (input.now ?? new Date()).toISOString(),
    };
    recentUpTo = { seq: target.seq, inclusive: true };
  } else if (trigger.gather !== undefined || trigger.notice !== undefined) {
    const said = (trigger.gather ?? trigger.notice)!;
    message = {
      id: said.messageId,
      author: { ...GATHER_AUTHOR },
      text: said.text,
      attachments: [],
      ts: (input.now ?? new Date()).toISOString(),
    };
    // 지금까지의 글 전부(포함) — M 뒤의 구성원 답이 맥락에 들어가게
    recentUpTo = { seq: Number.MAX_SAFE_INTEGER, inclusive: true };
  } else {
    throw apiError("INTERNAL", "inbound trigger needs message or interactionText + interactionMessageId");
  }

  const rows = (
    await db
      .select({
        authorType: messages.authorType,
        authorId: messages.authorId,
        bodyMd: messages.bodyMd,
        attachments: messages.attachments,
        createdAt: messages.createdAt,
        deletedAt: messages.deletedAt,
      })
      .from(messages)
      .where(
        and(
          // 그 세션(대화)의 글만 — 같은 채널의 다른 세션은 에이전트 맥락에 섞이지 않는다(채널 세션 스펙 「에이전트가 받는 것」 절)
          eq(messages.conversationId, run.conversationId),
          eq(messages.kind, "normal"),
          run.threadRootId === undefined
            ? isNull(messages.threadRootId)
            : eq(messages.threadRootId, run.threadRootId),
          recentUpTo.inclusive ? lte(messages.seq, recentUpTo.seq) : lt(messages.seq, recentUpTo.seq),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(RECENT_MESSAGES_MAX)
  ).reverse();
  const root = run.threadRootId === undefined ? undefined : await threadRootRow(db, run);
  const authorOf = await resolveAuthors(db, root ? [...rows, root] : rows);
  const toContext = (r: (typeof rows)[number]) => ({
    author: authorOf(r),
    text: agentLine(r, renderable),
    ts: r.createdAt.toISOString(),
  });
  const rootLine = root ? toContext(root) : undefined;

  const override = (
    await one(
      db
        .select({ promptOverride: channelMembers.promptOverride })
        .from(channelMembers)
        .where(
          and(
            eq(channelMembers.channelId, run.channelId),
            eq(channelMembers.memberType, "agent"),
            eq(channelMembers.memberId, run.agentId),
          ),
        ),
    )
  )?.promptOverride;

  return InboundDeliver.parse({
    deliveryId: uuidv7(),
    kind: run.triggerKind === "continue" ? "continue" : trigger.message ? "message" : "interaction",
    channelId: run.channelId,
    conversationId: run.conversationId,
    conversationTitle: conversation.title,
    // 서브세션 대화의 런만 — 헤더 `서브세션:` 줄(본 세션 제목·맡긴 에이전트·깊이). 옛 플러그인·러너는 버리고 받는다
    ...(conversation.subsession === undefined
      ? {}
      : { subsession: await inboundSubsession(db, conversation) }),
    ...(dmOwner ? { dm: { ownerHandle: dmOwner.handle, ...(dmDirect ? { direct: true } : {}) } } : {}),
    // 그룹 DM 은 헤더에 그 표시를 싣는다 — 채널처럼 보이는 자리가 참여자만 보는 대화임을 에이전트가 알게(사람 간 DM 계획 PH12). 참여자는
    // sessionParticipants(비활성·보관 제외 — 그 세션에 초대한 에이전트도 「초대됨」으로) 그대로, 채널 프롬프트는 늘 없다(direct 의 prompt 는 null)
    ...(channel.kind === "direct" ? { groupDm: true } : {}),
    // 일반 채널만 채널 이름 — 플러그인이 OpenClaw 대화 라벨(`#<이름> · <세션 제목>`)에 쓴다. DM·그룹 DM 의 이름은 사람이 지은 것이 아니라
    // 라벨을 dm·groupDm 이 만든다. 옛 플러그인은 버리고 받는다
    ...(isChannelLike(channel) ? { channelName: channel.name } : {}),
    ...(isPrivateChannel(channel) ? { privateChannel: true } : {}),
    agentId: agent.providerAgentId,
    sessionKey: session.sessionKey,
    ...(run.threadRootId === undefined ? {} : { threadId: run.threadRootId }),
    runId: run.id,
    message,
    context: {
      recentMessages: rootLine ? [] : rows.map(toContext),
      ...(rootLine
        ? {
            thread: {
              root: { ...rootLine, text: clip(rootLine.text, THREAD_ROOT_TEXT_MAX) },
              recentMessages: rows.map(toContext),
            },
          }
        : {}),
      participants: participants.map((p) => ({
        type: p.type,
        handle: p.handle,
        displayName: p.displayName,
        isSelf: p.type === "agent" && p.id === run.agentId,
        ...(p.type === "agent" && invited.has(p.id) ? { invited: true } : {}),
      })),
      relayRules: dmOneToOne
        ? DM_RELAY_RULES
        : relayRulesFor(channel.relayPolicy, run.agentId, participants, invited),
      // DM 의 지시는 주인이 원래 에이전트에게 쓴 것이다 — 그 세션에 초대한 에이전트에게는 싣지 않는다(세션 에이전트 초대 I17). 러너의
      // DM 틀(buildChannelRulesAppend)도 이 값을 받는다
      ...(input.needsPromptContext &&
      channel.prompt &&
      !(dmOwner !== undefined && run.agentId !== channel.dmAgentId)
        ? { channelPrompt: channel.prompt }
        : {}),
      ...(override ? { promptOverride: override } : {}),
      ...(input.boardSelfAdd === undefined ? {} : { boardSelfAdd: input.boardSelfAdd }),
      ...(await linkedField(db, run, trigger.message, input.origin)),
      // 헤더 시각의 시간대 — 플러그인·러너가 `HH:MM` 을 이 시간대로 찍고 `시각 기준:` 줄로 밝힌다(옛 받는 쪽은 버리고 UTC)
      timeZone: (await getOpsSettings(db, channel.workspaceId)).timeZone,
    },
    options: {},
  });
}

/**
 * 세션 행의 전달 커서(agent_sessions.delivered_up_to)를 인바운드에 싣는다 — null 이면 필드를 빼 「처음」으로 읽힌다. 디스패치가
 * renewSessionOnPromptChange 판정 뒤의 행을 다시 읽어 부른다(리액션 커서와 같은 까닭 — 새 세션으로 열었으면 비어 있다)
 */
export function withDeliveredUpTo(inbound: InboundDeliver, at: Date | null): InboundDeliver {
  if (at === null) return inbound;
  return { ...inbound, context: { ...inbound.context, deliveredUpTo: at.toISOString() } };
}

/**
 * 프로그램을 바꾼 세션이 넘기는 대화(실행 프로그램 스펙 5.4). 실을 글 가운데 이 에이전트가 다른 프로그램으로 한 답이 있으면 handoff 를 싣는다.
 * 돌아온 프로그램이면 받는 쪽이 전달 커서 앞의 글과 자기 글을 빼는데, 그러면 다른 프로그램이 한 답까지 빠진다 — 여기서 그 사이의 글만 골라
 * 싣고 커서를 뗀다. 세션의 표시가 아니라 글을 보고 정하므로, 첫 실행이 시작하지 못했으면 다음 실행에 다시 실린다
 */
export async function withHandoff(
  db: DbOrTx,
  run: Run,
  program: RunnerProgram,
  inbound: InboundDeliver,
): Promise<InboundDeliver> {
  if (NO_CONTEXT_RUNS.has(run.triggerKind)) return inbound;
  const { thread, recentMessages, participants } = inbound.context;
  const block = thread?.recentMessages ?? recentMessages;
  const first = block[0];
  if (first === undefined) return inbound;
  const answers = await db
    .select({ at: messages.createdAt, ran: runs.program, agent: agents.program })
    .from(messages)
    .innerJoin(runs, eq(runs.id, messages.runId))
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(
      and(
        eq(messages.conversationId, run.conversationId),
        run.threadRootId === undefined
          ? isNull(messages.threadRootId)
          : eq(messages.threadRootId, run.threadRootId),
        eq(messages.kind, "normal"),
        eq(messages.authorType, "agent"),
        eq(messages.authorId, run.agentId),
        gte(messages.createdAt, new Date(first.ts)),
      ),
    );
  const by = new Map(answers.map((a) => [a.at.toISOString(), a]));
  const self = participants.find((p) => p.isSelf)?.handle;
  const lines = block.map((m) => ({
    m,
    by:
      m.author.type === "agent" && m.author.handle === self
        ? by.get(new Date(m.ts).toISOString())
        : undefined,
  }));
  const programOf = (a: (typeof answers)[number]) => a.ran ?? a.agent;
  // 프로그램을 적지 않는 서버(0.10.0 까지)로 되돌렸던 동안의 답 — 그 서버는 이 세션의 커서를 다른 프로그램으로 올렸다. 처음부터 싣는다
  const last = lines.filter((l) => l.by !== undefined).at(-1)?.by;
  const strayed = last !== undefined && last.ran === null && programOf(last) !== program;
  const since =
    inbound.context.deliveredUpTo === undefined || strayed ? 0 : Date.parse(inbound.context.deliveredUpTo);
  const window = lines.filter((l) => Date.parse(l.m.ts) > since);
  const from = [
    ...new Set(
      window.flatMap((l) => {
        const p = l.by === undefined ? null : programOf(l.by);
        return p === null || p === program ? [] : [p];
      }),
    ),
  ];
  if (from.length === 0) return inbound;
  const { deliveredUpTo: _, ...context } = inbound.context;
  // 이 프로그램이 한 답은 이어 가는 세션에 이미 있다. 프로그램을 적지 않은 답은 어느 세션의 것인지 몰라 남긴다
  const kept = window.filter((l) => since === 0 || l.by?.ran !== program).map((l) => l.m);
  return {
    ...inbound,
    context: {
      ...context,
      handoff: {
        from,
        ...(window.length === RECENT_MESSAGES_MAX ? { truncated: true as const } : {}),
      },
      ...(thread ? { thread: { ...thread, recentMessages: kept } } : { recentMessages: kept }),
    },
  };
}

/** 받는 쪽 프롬프트에 대화 블록이 실리지 않는 런 — 명령 런은 `/<name>` 만, 추가 응답 런은 CLI 가 스스로 여는 턴이다 */
const NO_CONTEXT_RUNS: ReadonlySet<RunTriggerKind> = new Set<RunTriggerKind>(["command", "background"]);

/**
 * 이 런이 받아들여지면 전달 커서를 올릴 시각 — 실은 마지막 글의 시각. 메시지 트리거는 그 글(최근 대화는 모두 그 앞), 상호작용·이어가기는
 * 카드가 달린 글(대화 블록의 마지막 줄 — 트리거 시각은 누른 시각이라 그 사이 글을 건너뛰게 된다). 실을 것이 없으면 undefined(그대로 둔다)
 */
export function deliveredCursorOf(run: Run, inbound: InboundDeliver): Date | undefined {
  if (NO_CONTEXT_RUNS.has(run.triggerKind)) return undefined;
  if (inbound.kind === "message") return new Date(inbound.message.ts);
  const block = inbound.context.thread?.recentMessages ?? inbound.context.recentMessages;
  const last = block.at(-1);
  return last === undefined ? undefined : new Date(last.ts);
}

async function linkedField(
  db: DbOrTx,
  run: Run,
  trigger: Message | undefined,
  origin: string | undefined,
): Promise<{ linkedMessages?: LinkedMessage[] }> {
  if (trigger === undefined || origin === undefined) return {};
  const linkedMessages = await linkedMessagesFor(db, { run, text: trigger.bodyMd, origin });
  return linkedMessages.length > 0 ? { linkedMessages } : {};
}

/** 링크한 메시지를 펼치는 런 종류(메시지 링크 스펙 「에이전트 문맥」) — 상호작용·이어가기·명령·추가 응답은 트리거 글이 사람의 새 글이 아니다 */
const LINK_EXPANDING_RUNS: ReadonlySet<RunTriggerKind> = new Set<RunTriggerKind>([
  "mention",
  "auto_respond",
  "relay",
]);

/**
 * 트리거 글이 링크한 같은 앱의 메시지를 그 런의 주체가 읽을 수 있는 것만 펼친다(메시지 링크 스펙). 읽기 판정은 제어 도구
 * read_messages 와 같은 readableConversationSqlFor — 시킨 사람(릴레이는 사슬을 시작한 사람, 사람 없는 자동화는 null)으로 보되 DM·그룹
 * DM 은 그 런이 도는 바로 그 DM 이거나, 시킨 사람 본인이 쓴 트리거 글이 링크한 그 대화일 때만(linkedConversationIds — 에이전트 DM
 * 계획 PD3 을 좁힌 판정: 사람이 링크를 공유했을 때만 그 런에서 일시 허용). 그래서 사람이 자기 DM 링크를 일반 채널에 붙이면 그 대화의
 * 글은 펼치고, 자동화·에이전트 글이나 남이 쓴 글에 붙은 DM 링크는 펼치지 않는다. 못 읽거나 없는 메시지·시스템 글·지운 글은 조용히 뺀다. 런
 * 행이 있어야 DM 판정이 선다(runs 를 읽는다)
 */
export async function linkedMessagesFor(
  db: DbOrTx,
  input: { run: Run; text: string; origin: string },
): Promise<LinkedMessage[]> {
  const { run } = input;
  if (!LINK_EXPANDING_RUNS.has(run.triggerKind)) return [];
  const ids = findMessageLinks(input.text, input.origin);
  if (ids.length === 0) return [];
  const workspaceId = (await getChannel(db, run.channelId))?.workspaceId;
  if (workspaceId === undefined) return [];
  const reader = readableConversationSqlFor(
    { userId: await store.getRunRequestedBy(db, run.id), via: "agent", runId: run.id },
    await linkedConversationIds(db, run.id, input.origin),
  );
  const out: LinkedMessage[] = [];
  for (const id of ids) {
    const found = await getReadableMessage(db, id, workspaceId, reader);
    // 지운 글은 싣지 않는다(메시지 수정·삭제 스펙 5.5) — 흔적만 남은 글이라 펼칠 본문이 없다
    if (!found || found.message.kind !== "normal" || found.message.deletedAt !== undefined) continue;
    const m = found.message;
    const root = m.threadRootId === undefined ? undefined : await getMessage(db, m.threadRootId);
    const renderable = await sessionParticipants(
      db,
      { channelId: m.channelId, conversationId: m.conversationId },
      { includeInactive: true },
    );
    const authorOf = await resolveAuthors(db, root ? [m, root] : [m]);
    const linkedAuthor = (r: Message) => ({ type: r.authorType, handle: authorOf(r).handle });
    out.push({
      messageId: m.id,
      channelName: found.channelName,
      conversationTitle: found.conversationTitle,
      ...(m.threadRootId === undefined ? {} : { threadRootId: m.threadRootId }),
      author: linkedAuthor(m),
      text: clip(renderForAgent(m.bodyMd, renderable), LINKED_MESSAGE_TEXT_MAX),
      ts: m.createdAt,
      attachments: m.attachments.slice(0, LINKED_MESSAGE_ATTACHMENTS_MAX).map((a) => a.name),
      ...(root
        ? {
            root: {
              author: linkedAuthor(root),
              text: clip(agentLine(root, renderable), LINKED_MESSAGE_ROOT_TEXT_MAX),
            },
          }
        : {}),
    });
  }
  return out;
}

/** 서브세션 헤더 칸 — 본 세션(부모) 제목, 맡긴 에이전트 핸들(사람이 연 것이면 없다), 깊이 */
async function inboundSubsession(db: DbOrTx, conversation: Conversation): Promise<InboundSubsession> {
  const sub = conversation.subsession as NonNullable<Conversation["subsession"]>;
  const parentTitle = (await getConversation(db, sub.parentConversationId))?.title ?? "";
  const delegatorId = await delegatorOf(db, conversation.id);
  const delegatorHandle = delegatorId === undefined ? undefined : (await getAgent(db, delegatorId))?.handle;
  return { parentTitle, ...(delegatorHandle === undefined ? {} : { delegatorHandle }), depth: sub.depth };
}

async function dmOwnerOf(db: DbOrTx, ownerId: string | null): Promise<{ id: string; handle: string }> {
  const owner =
    ownerId === null
      ? undefined
      : await one(db.select({ id: users.id, handle: users.handle }).from(users).where(eq(users.id, ownerId)));
  if (!owner) throw apiError("INTERNAL", "dm channel without an owner");
  return owner;
}

async function threadRootRow(db: DbOrTx, run: Run) {
  const root = await one(
    db
      .select({
        authorType: messages.authorType,
        authorId: messages.authorId,
        bodyMd: messages.bodyMd,
        attachments: messages.attachments,
        createdAt: messages.createdAt,
        deletedAt: messages.deletedAt,
      })
      .from(messages)
      .where(
        and(
          eq(messages.id, run.threadRootId ?? ""),
          eq(messages.channelId, run.channelId),
          isNull(messages.threadRootId),
        ),
      ),
  );
  if (!root) throw apiError("NOT_FOUND", "thread root not found");
  return root;
}

/** max UTF-16 단위에서 자른다 — 서러게이트 쌍 가운데서 끊기면 앞 반쪽도 버린다 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** 문맥 줄의 첨부 자리표시(스펙 4.5) — 경로·URL 은 쓰지 않는다(Gateway 가 프롬프트 속 이미지 경로를 자동 첨부한다) */
export function attachmentPlaceholder(atts: readonly Attachment[]): string {
  const images = atts.filter((a) => a.kind === "image").length;
  const parts = [
    ...(images > 0 ? [`[이미지 ${images}장]`] : []),
    ...atts.filter((a) => a.kind === "file").map((a) => `[파일: ${a.name}]`),
  ];
  return parts.join(" ");
}

/** 에이전트 쪽 경로(최근 대화·스레드·스레드 소식·제어 도구 read_messages)가 지운 글의 본문 자리에 싣는 한 줄(메시지 수정·삭제 스펙 3 반목표) */
export const DELETED_MESSAGE_TEXT = "(삭제된 메시지)";

/** 에이전트가 읽는 글 한 줄 — 지운 글은 DELETED_MESSAGE_TEXT, 아니면 멘션을 풀고 첨부 알림을 붙인다 */
function agentLine(
  r: { bodyMd: string; attachments: readonly Attachment[]; deletedAt?: Date | string | null | undefined },
  renderable: Participant[],
): string {
  if (r.deletedAt !== null && r.deletedAt !== undefined) return DELETED_MESSAGE_TEXT;
  return withPlaceholder(renderForAgent(r.bodyMd, renderable), r.attachments);
}

export function withPlaceholder(text: string, atts: readonly Attachment[]): string {
  const placeholder = attachmentPlaceholder(atts);
  if (!placeholder) return text;
  return text ? `${text}\n${placeholder}` : placeholder;
}

/**
 * 사람이 읽는 한 문단. allowPairs 제한이면 이 에이전트가 부를 수 있는 에이전트(자기 자신 제외)만 나열한다 — 허용 목록의 쌍 다음에
 * 초대가 여는 쌍(세션 에이전트 초대 스펙 I11): 이 에이전트가 초대받았으면 그 세션의 다른 에이전트 모두, 아니면 그 세션에 초대한 에이전트
 */
function relayRulesFor(
  policy: RelayPolicy,
  agentId: string,
  participants: Participant[],
  invited: ReadonlySet<string>,
): string {
  // 라우터는 멘션 = 호출로 본다(서술 속 @핸들도 릴레이가 된다 — docs/guides/agent-guide.md 「릴레이 — 에이전트가 에이전트를 부를 때」). 그래서 부를 때만 @ 를 쓰게 한다
  const base = `다른 에이전트에게 일을 넘길 때만 @핸들을 쓰세요 — @멘션하면 그 에이전트가 이어받습니다(최대 ${policy.maxRelayTurns}턴). 언급만 할 때는 @ 없이 이름만 쓰세요.`;
  if (policy.allowPairs === "all") return base;
  const handleOf = new Map(participants.filter((p) => p.type === "agent").map((p) => [p.id, p.handle]));
  const handles = new Set<string>();
  for (const pair of policy.allowPairs) {
    const handle = pair.from === agentId && pair.to !== agentId ? handleOf.get(pair.to) : undefined;
    if (handle !== undefined) handles.add(`@${handle}`);
  }
  for (const [id, handle] of handleOf) {
    if (id !== agentId && (invited.has(agentId) || invited.has(id))) handles.add(`@${handle}`);
  }
  if (handles.size === 0) return `${base} 당신은 다른 에이전트를 부를 수 없습니다.`;
  return `${base} 당신이 부를 수 있는 에이전트: ${[...handles].join(", ")}.`;
}

/**
 * 작성자 행을 한 번에 읽는다. 채널을 떠난 작성자도 풀리도록 멤버가 아니라 users·agents 에서 찾는다.
 * 자동화 글은 system:automation 꼴로 보낸다 — 플러그인·러너가 이미 다루는 보낸 사람 꼴이라 그쪽을 바꾸지 않는다(자동화 스펙 결정 9).
 * 자동화를 지웠으면 이름 없이 「자동화」(메시지는 남는다)
 */
export async function resolveAuthors(
  db: DbOrTx,
  refs: AuthorRef[],
): Promise<(ref: AuthorRef) => InboundAuthor> {
  const idsOf = (type: string) => [
    ...new Set(refs.flatMap((r) => (r.authorType === type && r.authorId ? [r.authorId] : []))),
  ];
  const userIds = idsOf("user");
  const agentIds = idsOf("agent");
  const automationIds = idsOf("automation");
  const byKey = new Map<string, InboundAuthor>();
  if (userIds.length > 0) {
    for (const u of await db
      .select({ id: users.id, handle: users.handle, displayName: users.displayName })
      .from(users)
      .where(inArray(users.id, userIds))) {
      byKey.set(`user:${u.id}`, { type: "user", handle: u.handle, displayName: u.displayName });
    }
  }
  if (agentIds.length > 0) {
    for (const a of await db
      .select({ id: agents.id, handle: agents.handle, name: agents.name })
      .from(agents)
      .where(inArray(agents.id, agentIds))) {
      byKey.set(`agent:${a.id}`, { type: "agent", handle: a.handle, displayName: a.name });
    }
  }
  if (automationIds.length > 0) {
    for (const a of await db
      .select({ id: automations.id, name: automations.name })
      .from(automations)
      .where(inArray(automations.id, automationIds))) {
      byKey.set(`automation:${a.id}`, {
        type: "system",
        handle: "automation",
        displayName: `자동화 ${a.name}`,
      });
    }
  }
  return (ref) => {
    if (ref.authorType === "automation") {
      return (
        byKey.get(`automation:${ref.authorId}`) ?? {
          type: "system",
          handle: "automation",
          displayName: "자동화",
        }
      );
    }
    if (ref.authorType !== "user" && ref.authorType !== "agent") {
      return { type: "system", handle: "system", displayName: "system" };
    }
    return (
      byKey.get(`${ref.authorType}:${ref.authorId}`) ?? {
        type: ref.authorType,
        handle: "unknown",
        displayName: "unknown",
      }
    );
  };
}

/** 누른 사람 = run.triggerInteractionId 의 component_interactions.userId */
async function interactionAuthor(db: DbOrTx, run: Run): Promise<InboundAuthor> {
  if (run.triggerInteractionId === undefined) {
    throw apiError("INTERNAL", "interaction run has no triggerInteractionId");
  }
  const user = await one(
    db
      .select({ handle: users.handle, displayName: users.displayName })
      .from(componentInteractions)
      .innerJoin(users, eq(users.id, componentInteractions.userId))
      .where(eq(componentInteractions.id, run.triggerInteractionId)),
  );
  if (!user) throw apiError("NOT_FOUND", "interaction not found");
  return { type: "user", ...user };
}
