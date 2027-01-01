import {
  type CloseBlocked,
  type Conversation,
  type ConversationList,
  SUBSESSION_MAX_DEPTH,
  type TeamRole,
  type FoundConversation,
} from "@dodok/shared";
import { isTreeGone } from "../board/trees";
import { and, asc, desc, eq, isNotNull, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { readableChannelSql } from "../../auth/channel-access";
import { authorizeConversationCreate } from "../../auth/policies";
import { type Db, type DbOrTx, one } from "../../db/client";
import { hideAllInactive, hideInactiveRow } from "../../db/hide";
import { channels, conversations, messages, users } from "../../db/schema";
import { apiError } from "../../http/errors";
import type { ServerBus } from "../../realtime/bus";
import { josa } from "../../util/josa";
import { assertChannelWritable, getChannel, isSessionManager } from "../channels/service";
import { directHasAgents } from "../directs/service";
import { createSystemMessage } from "../messages/service";
import { type HandleOf, readableGlyphs, readableWindow } from "../search/readable";
import { mentionHandleOf } from "../search/service";
import {
  descendantsOf,
  finalizeClose,
  hydrateSubsession,
  hydrateSubsessions,
  subsessionRequesters,
} from "../subsessions/store";
import { workingConversations } from "../subsessions/working";
import { createConversation, getConversation, getReadableConversation, rowToConversation } from "./store";

/** 자동 제목 길이(코드 포인트) — 채널 세션 계획 Global Constraints */
const AUTO_TITLE_MAX = 40;
const EMPTY_TITLE = "새 세션";
/** 세션 목록 한 쪽 — 채널 세션 계획 Global Constraints */
export const CONVERSATION_PAGE = 20;

/**
 * 첫 메시지 본문으로 지은 세션 제목 — 마크다운 표시를 걷고 공백(줄바꿈 포함)을 하나로 접은 읽는 글의 앞 40 코드 포인트. 비면 「새 세션」.
 * 멘션 토큰은 handleOf 로 `@핸들` 로 푼다(웹은 평문 `@핸들` 을 보내지만 토큰을 직접 싣는 클라이언트도 있다 — 모르는 id 는 「@알 수 없음」).
 * 앞쪽 창만 변환한다 — readableGlyphs 는 긴 한 줄에서 느려진다(search/readable.ts 머리 주석)
 */
export function autoTitle(bodyMd: string, handleOf: HandleOf): string {
  const glyphs = readableGlyphs(bodyMd, handleOf, readableWindow(bodyMd, 0, 0));
  const title = glyphs
    .slice(0, AUTO_TITLE_MAX)
    .map((g) => g.ch)
    .join("")
    .trim();
  return title === "" ? EMPTY_TITLE : title;
}

/**
 * 지운 글이 그 세션 자동 제목의 출처면 제목을 글이 없는 새 세션의 기본값(「새 세션」)으로 되돌린다(메시지 수정·삭제 스펙 5.5 — 지운 글의
 * 앞부분이 제목으로 남지 않게). 출처는 본 세션(서브세션 제목은 brief 에서 짓는다) 가운데 제목이 아직 auto 이고 지운 글이 그 대화의 첫
 * 최상위 글일 때다 — 자동 제목은 그 대화를 만든 첫 글로 짓는다(resolveSendConversation). 사람이 지은 제목은 건드리지 않는다. 바꿨으면
 * 대화를 돌려준다(이벤트는 부르는 쪽이 커밋 뒤에). messages/service.ts deleteMessage 가 트랜잭션 안에서 부른다
 */
export async function resetAutoTitleOf(
  tx: DbOrTx,
  message: { id: string; conversationId: string },
): Promise<Conversation | undefined> {
  const current = await one(
    tx.select().from(conversations).where(eq(conversations.id, message.conversationId)),
  );
  if (
    !current ||
    current.titleSource !== "auto" ||
    current.parentConversationId !== null ||
    current.title === EMPTY_TITLE
  )
    return undefined;
  const first = await one(
    tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.conversationId, current.id), isNull(messages.threadRootId)))
      .orderBy(asc(messages.seq))
      .limit(1),
  );
  if (first?.id !== message.id) return undefined;
  const row = await one(
    tx.update(conversations).set({ title: EMPTY_TITLE }).where(eq(conversations.id, current.id)).returning(),
  );
  return row && (await hydrateSubsession(tx, rowToConversation(row)));
}

export type ResolveSendInput = {
  channelId: string;
  userId: string;
  role: TeamRole | undefined;
  /** 사람이 보낸 평문 @핸들 본문 — 자동 제목의 재료 */
  bodyMd: string;
  conversationId?: string;
  newConversation?: { title?: string };
  threadRootId?: string;
};

/**
 * 사람 보내기의 대화 고르기(채널 세션 스펙 「세션 만들기·닫기」 절·「wire·REST」 장) — messages/service.ts sendUserMessage 가 저장과 같은 트랜잭션에서 부른다.
 * conversationId 면 그 대화(이 채널 것이어야 한다 — 다른 채널이면 VALIDATION), newConversation 이면 권한을 보고 새 대화. 둘 중 정확히
 * 하나다 — wire 스키마(MessageSend)가 먼저 거르고 여기서도 막는다(서버가 세션을 고르던 다리는 걷었다, 채널 세션 계획 판정 PS4).
 * 스레드 답글은 새 대화로 보낼 수 없다(새 대화에는 아직 루트가 없다). 쓰기 검사(보관·닫힘)는 sendUserMessage 가 고른 대화에 한다
 */
export async function resolveSendConversation(
  tx: DbOrTx,
  input: ResolveSendInput,
  now: Date,
): Promise<{ conversationId: string; created?: Conversation }> {
  const channel = await getChannel(tx, input.channelId);
  if (!channel) throw apiError("NOT_FOUND", "channel not found");
  if ((input.conversationId === undefined) === (input.newConversation === undefined))
    throw apiError("VALIDATION", "conversationId와 newConversation 중 하나만 있어야 합니다");
  if (input.conversationId !== undefined) {
    // 남의 DM 의 대화는 없는 대화와 같다 — 읽을 수 있는 다른 채널의 대화만 VALIDATION(auth/channel-access.ts)
    const conversation = await getReadableConversation(
      tx,
      input.conversationId,
      channel.workspaceId,
      input.userId,
    );
    if (!conversation) throw apiError("NOT_FOUND", "conversation not found");
    if (conversation.channelId !== channel.id) throw apiError("VALIDATION", "다른 채널의 세션입니다");
    return { conversationId: conversation.id };
  }
  if (input.threadRootId !== undefined)
    throw apiError("VALIDATION", "threadRootId는 이 대화의 루트 메시지여야 합니다");
  await assertHasSessions(tx, channel);
  // direct 에는 세션 관리자가 없고 참여자 누구나 세션을 다룬다(사람 간 DM 계획 판정 PH5) — 접근 판정을 지난 사람을 관리자처럼 친다
  authorizeConversationCreate(
    input.role,
    channel.sessionPolicy,
    channel.kind === "direct" || (await isSessionManager(tx, channel.id, input.userId)),
  );
  const title = input.newConversation?.title;
  const created = await createConversation(tx, {
    channelId: channel.id,
    title: title ?? autoTitle(input.bodyMd, await mentionHandleOf(tx, channel.workspaceId)),
    titleSource: title === undefined ? "auto" : "user",
    createdBy: { type: "user", id: input.userId },
    createdAt: now,
  });
  return { conversationId: created.id, created };
}

/**
 * 세션 없는 한 줄기 direct(에이전트 참여자 없음)면 VALIDATION — 새 세션·제목·닫기가 없다(사람 간 DM 계획 판정 PH4). 그 밖의 채널은 그대로
 * 지난다
 */
async function assertHasSessions(db: DbOrTx, channel: { id: string; kind: string }): Promise<void> {
  if (channel.kind === "direct" && !(await directHasAgents(db, channel.id)))
    throw apiError("VALIDATION", "이 대화에는 세션이 없습니다");
}

/**
 * PATCH 판정의 재료 — 그 사람이 이 대화를 만들었나·이 채널의 세션 관리자인가. direct 는 세션 관리자가 없고 참여자 누구나 다루므로
 * (계획 판정 PH5) 관리자로 친다 — 부르는 쪽이 이미 접근 판정으로 참여자만 들였다. 1:1 DM 의 주인도 같다: 그 에이전트의 자동화가 연 세션은
 * 주인이 만든 것이 아니라서, 멤버인 주인이 자기 DM 의 세션을 닫지 못한다
 */
export async function conversationActor(
  db: DbOrTx,
  conversation: Conversation,
  userId: string,
): Promise<{ isCreator: boolean; isManager: boolean }> {
  const channel = await getChannel(db, conversation.channelId);
  return {
    isCreator:
      conversation.createdBy.type === "user"
        ? conversation.createdBy.id === userId
        : // 에이전트가 연 서브세션은 그 위임자 런을 시킨 사람을 만든 사람으로 친다(서브세션 계획 Task 7 판단) — 「확인 필요」
          // 알림을 받는 그 사람이 닫고 다시 열 수 있어야 한다. 웹은 같은 원천(`subsession.requestedBy`)으로 단추를 가른다
          ((await subsessionRequesters(db, [conversation.id])).get(conversation.id) ?? []).includes(userId),
    isManager:
      channel?.kind === "direct" ||
      (channel?.kind === "dm" && channel.dmOwnerId === userId) ||
      (await isSessionManager(db, conversation.channelId, userId)),
  };
}

/**
 * 닫힌 세션 하나를 세션 목록에서 지운다(비활성 항목 숨김 스펙 4.2) — 열려 있으면 409. 권한은 부르는 쪽(다시 열 수 있는 사람). 서브세션이면
 * 부모의 직계 서브세션 수(subsessionCount)가 줄었으니 부모를 다시 낸다
 */
export async function hideConversation(db: DbOrTx, bus: ServerBus, conversationId: string): Promise<void> {
  await hideInactiveRow(
    db,
    conversations,
    conversations.closedAt,
    eq(conversations.id, conversationId),
    "conversation not found",
  );
  const parentId = (await getConversation(db, conversationId))?.subsession?.parentConversationId;
  if (parentId !== undefined) await emitVisibleParents(db, bus, [parentId]);
}

/** 서브세션을 지운 뒤 — 목록에 남은(지우지 않은) 부모마다 conversation.updated 를 한 번 낸다(subsessionCount 가 바뀌었다) */
async function emitVisibleParents(db: DbOrTx, bus: ServerBus, parentIds: Iterable<string>): Promise<void> {
  for (const id of new Set(parentIds)) {
    const row = await one(db.select().from(conversations).where(eq(conversations.id, id)));
    if (!row || row.hiddenAt !== null) continue;
    await bus.emit("conversation.updated", {
      conversation: await hydrateSubsession(db, rowToConversation(row)),
    });
  }
}

/**
 * 그 채널의 닫힌 세션 모두 지우기 — createdByUserId 를 주면 그 사람이 만든 세션만(세션 관리자·admin 이 아닌 사람 — 다시 열 수 있는
 * 것만 센다). 지운 수
 */
export async function hideClosedConversations(
  db: DbOrTx,
  bus: ServerBus,
  channelId: string,
  createdByUserId?: string,
): Promise<number> {
  const scope = and(
    eq(conversations.channelId, channelId),
    createdByUserId === undefined
      ? undefined
      : and(eq(conversations.createdByType, "user"), eq(conversations.createdById, createdByUserId)),
  )!;
  // 지울 서브세션의 부모 — 지운 뒤 subsessionCount 가 바뀐다. 같은 구역에서 읽고 지운다
  const parentIds = (
    await db
      .selectDistinct({ parentId: conversations.parentConversationId })
      .from(conversations)
      .where(
        and(
          scope,
          isNotNull(conversations.closedAt),
          isNull(conversations.hiddenAt),
          isNotNull(conversations.parentConversationId),
        ),
      )
  ).flatMap((r) => (r.parentId === null ? [] : [r.parentId]));
  const hidden = await hideAllInactive(db, conversations, conversations.closedAt, scope);
  await emitVisibleParents(db, bus, parentIds);
  return hidden;
}

/**
 * 제목 바꾸기 — title_source 는 user 가 된다. 닫힌 대화도 바꾼다(정리는 쓰기가 아니다), 보관한 채널이면 CHANNEL_ARCHIVED. 같은 제목이면
 * 이벤트 없이 그대로
 */
export async function renameConversation(
  db: Db,
  bus: ServerBus,
  conversationId: string,
  title: string,
): Promise<Conversation> {
  const current = await getConversation(db, conversationId);
  if (!current) throw apiError("NOT_FOUND", "conversation not found");
  await assertHasSessions(db, await assertChannelWritable(db, current.channelId));
  if (current.title === title && current.titleSource === "user") return current;
  const row = await one(
    db
      .update(conversations)
      .set({ title, titleSource: "user" })
      .where(eq(conversations.id, conversationId))
      .returning(),
  );
  if (!row) throw apiError("NOT_FOUND", "conversation not found");
  const conversation = await hydrateSubsession(db, rowToConversation(row));
  await bus.emit("conversation.updated", { conversation });
  return conversation;
}

/** 서브세션을 사람이 닫을 때 결과가 없으면 */
export const NO_RESULT_TEXT = "(결과 없이 사람이 닫음)";
/** 부모 세션을 닫아 함께 닫힌 서브세션의 결과 */
export const PARENT_CLOSED_RESULT = "(본 세션이 닫힘)";

/** 닫기가 서브세션 서비스로 되돌려 부르는 면(subsessions/service.ts) — 없으면 위임을 건드리지 않는다 */
export type SubsessionCloseHooks = {
  /** 연쇄로 닫히는 대화들(부모 포함)이 연 열린 위임을 깨우지 않고 닫는다 — 자손을 닫기 전에 부른다 */
  closeDelegationsIn(conversationIds: string[]): Promise<void>;
  /** 서브세션 하나가 닫힌 뒤 — 위임을 다시 재거나 본 세션에 결과 글을 쓴다. 연쇄로 함께 닫힌 자손에는 부르지 않는다 */
  afterClosed(conversationId: string): Promise<void>;
};

export type CloseDeps = {
  db: Db;
  bus: ServerBus;
  /** 닫으면 그 대화의 열린 런을 사람 「중지」와 같은 길로 멈춘다(걸린 승인은 cancelled) */
  runs?: { abortConversation(conversationId: string): Promise<void> };
  subsessions?: SubsessionCloseHooks;
};

/**
 * 닫기·다시 열기(채널 세션 스펙 「세션 만들기·닫기」 절) — 상태가 바뀔 때만: 닫으면 열린 런을 멈추고, 그 대화에 시스템 메시지
 * 「@<핸들> 이/가 이 세션을 닫았습니다」(다시 열면 「… 다시 열었습니다」)를 남기고 conversation.updated 를 한 번 낸다. 이미 그 상태면
 * 이벤트 없이 그대로. 보관한 채널이면 CHANNEL_ARCHIVED.
 * 서브세션(서브세션 스펙 「닫기와 결과」·「부모 세션이 닫히거나」): 열린 자손이 있으면 cascade 없이는 CONFLICT(details.openSubsessions =
 * 열린 수). `ifIdle` 이면 멈출 일(`workingConversations`)이 있어도 CONFLICT(details.working) — 안 주면 묻지 않고 멈춘다. cascade 면 닫히는 대화들이 연 열린 위임을 깨우지 않고 닫은 뒤 자손을 깊은 것부터 결과 「(본 세션이 닫힘)」로 닫는다.
 * 서브세션 자신을 닫으면 결과(resultText, 없으면 닫기 예약 때 결과, 그것도 아니면 「(결과 없이 사람이 닫음)」)를 남기고
 * subsessions.afterClosed. 다시 열기는 자식을 건드리지 않는다
 */
export async function setConversationClosed(
  deps: CloseDeps,
  input: {
    conversationId: string;
    byUserId: string;
    closed: boolean;
    cascade?: boolean;
    ifIdle?: boolean;
    resultText?: string;
  },
): Promise<Conversation> {
  return deps.db.section(async () => {
    const { db, bus } = deps;
    const current = await getConversation(db, input.conversationId);
    if (!current) throw apiError("NOT_FOUND", "conversation not found");
    await assertHasSessions(db, await assertChannelWritable(db, current.channelId));
    // 닫힌 조상 아래 서브세션을 다시 열면 닫힌 부모에 결과 글이 서게 된다 — 부모부터 다시 열게 한다
    if (!input.closed && current.closedAt !== undefined && (await hasClosedAncestor(db, current)))
      throw apiError("CONFLICT", PARENT_CLOSED_REOPEN);
    if (!input.closed && current.closedAt !== undefined && (await isTreeGone(db, current.id)))
      throw apiError(
        "CONFLICT",
        "이 서브세션의 워크트리를 삭제해 다시 열 수 없습니다. 현황의 항목에서 다시 맡기세요",
      );
    if (input.closed !== (current.closedAt !== undefined)) {
      const openDescendants = input.closed
        ? (await descendantsOf(db, current.id)).filter((c) => c.closedAt === undefined)
        : [];
      const openSubsessions = input.cascade === true ? 0 : openDescendants.length;
      // 닫는 구역 안에서 잰다 — 화면이 본 뒤에 시작한 실행도 놓치지 않게
      const working =
        input.closed && input.ifIdle === true && (await workingConversations(db, [current.id])).size > 0;
      if (openSubsessions > 0 || working)
        throw apiError(
          "CONFLICT",
          openSubsessions > 0 ? `열린 서브세션 ${openSubsessions}개가 있습니다` : "진행 중인 실행이 있습니다",
          {
            ...(openSubsessions > 0 ? { openSubsessions } : {}),
            ...(working ? { working: true } : {}),
          } satisfies CloseBlocked,
        );
      if (openDescendants.length > 0)
        await closeOpenDescendants(deps, {
          conversationId: current.id,
          descendants: openDescendants,
          byUserId: input.byUserId,
        });
    }
    const changed = input.closed
      ? await closeRow(db, current, input)
      : (await one(
          db
            .update(conversations)
            // 다시 연 세션은 세션 목록에 다시 보여야 한다 — 목록에서 지운 표시도 비운다(비활성 항목 숨김 스펙 4.2). 「확인 필요」 알림
            // 표시도 비운다 — 다시 연 뒤 닫지 않고 런이 끝나면 다시 알린다(subsessions/service.ts checkAttention)
            .set({ closedAt: null, closedBy: null, hiddenAt: null, attentionNotifiedAt: null })
            .where(and(eq(conversations.id, input.conversationId), isNotNull(conversations.closedAt)))
            .returning({ id: conversations.id }),
        )) !== undefined;
    if (!changed) return hydrateSubsession(db, current);
    if (input.closed) await deps.runs?.abortConversation(input.conversationId);
    const who = (
      await one(db.select({ handle: users.handle }).from(users).where(eq(users.id, input.byUserId)))
    )?.handle;
    const handle = who ?? "알 수 없음";
    await createSystemMessage(db, bus, {
      conversationId: input.conversationId,
      kind: "info",
      bodyMd: `@${handle} ${josa(handle, "이", "가")} 이 세션을 ${input.closed ? "닫았습니다" : "다시 열었습니다"}`,
    });
    const row = await getConversation(db, input.conversationId);
    if (!row) throw apiError("NOT_FOUND", "conversation not found");
    const conversation = await hydrateSubsession(db, row);
    await bus.emit("conversation.updated", { conversation });
    if (input.closed && current.subsession !== undefined) await deps.subsessions?.afterClosed(current.id);
    return conversation;
  });
}

const depthOf = (c: Conversation) => c.subsession?.depth ?? 0;

/** 닫힌 조상 아래 서브세션을 다시 열 때 */
export const PARENT_CLOSED_REOPEN = "본 세션이 닫혀 있습니다. 본 세션을 먼저 다시 여세요";

/** 조상(부모·그 위) 가운데 닫힌 것이 있나 — 중첩 상한 단계까지만 올라간다(행이 망가져 고리가 생겨도 끝난다) */
async function hasClosedAncestor(db: DbOrTx, c: Conversation): Promise<boolean> {
  let parentId = c.subsession?.parentConversationId;
  for (let level = 0; parentId !== undefined && level <= SUBSESSION_MAX_DEPTH; level++) {
    const parent = await getConversation(db, parentId);
    if (!parent) return false;
    if (parent.closedAt !== undefined) return true;
    parentId = parent.subsession?.parentConversationId;
  }
  return false;
}

/**
 * 연쇄 닫기(서브세션 스펙 「부모 세션이 닫히거나」) — 닫히는 대화(conversationId)와 열린 자손들이 연 열린 위임을 깨우지 않고 닫은 뒤, 자손을
 * 깊은 것부터 결과 「(본 세션이 닫힘)」로 닫고 그 런을 멈춘다. 자손에는 afterClosed 를 부르지 않는다. 사람의 닫기(setConversationClosed)와
 * 에이전트의 닫기 확정(subsessions/service.ts finalizeReserved — 런 종료는 거절할 수 없어 확정 쪽에서 연쇄한다)이 함께 쓴다
 */
export async function closeOpenDescendants(
  deps: CloseDeps,
  input: { conversationId: string; descendants: Conversation[]; byUserId?: string },
): Promise<void> {
  return deps.db.section(async () => {
    const { db, bus } = deps;
    let batch = input.descendants;
    // 위임 정리는 바퀴마다 지금까지의 대화 전부에 — 앞 바퀴에서 멈추길 기다리는 사이 아직 열린 하위의 런이 위임을 열 수 있다
    const closingIds = new Set([input.conversationId]);
    // 런을 멈추고 기다리는 사이 아직 열린 하위에서 새 서브세션이 열릴 수 있다 — 한 바퀴 닫은 뒤 열린 자손을 다시 찾아 없어질 때까지
    // 닫는다. 중첩 상한(2단)이라 보통 두 바퀴 안에 끝난다 — 바퀴 상한은 고리가 생겨도 멈추게 하는 그물이다
    for (let round = 0; batch.length > 0 && round < CASCADE_ROUNDS; round++) {
      for (const c of batch) closingIds.add(c.id);
      await deps.subsessions?.closeDelegationsIn([...closingIds]);
      // 깊은 것부터 — 손자가 자식보다 먼저 닫힌다
      for (const child of [...batch].sort((a, b) => depthOf(b) - depthOf(a))) {
        if (
          !(await finalizeClose(db, child.id, {
            ...(input.byUserId === undefined ? {} : { byUserId: input.byUserId }),
            resultText: PARENT_CLOSED_RESULT,
          }))
        )
          continue;
        await deps.runs?.abortConversation(child.id);
        await createSystemMessage(db, bus, {
          conversationId: child.id,
          kind: "info",
          bodyMd: "본 세션이 닫혀 이 서브세션도 닫았습니다",
          systemMeta: { kind: "info" },
        });
        const closedChild = await getConversation(db, child.id);
        if (closedChild)
          await bus.emit("conversation.updated", { conversation: await hydrateSubsession(db, closedChild) });
      }
      batch = (await descendantsOf(db, input.conversationId)).filter((c) => c.closedAt === undefined);
    }
  });
}

/** 연쇄 닫기가 열린 자손을 다시 찾는 바퀴 상한 */
const CASCADE_ROUNDS = 8;

/** 닫기 한 행 — 서브세션은 결과와 함께(finalizeClose), 최상위는 닫힌 시각만. 이미 닫혔으면 false */
async function closeRow(
  db: Db,
  current: Conversation,
  input: { conversationId: string; byUserId: string; resultText?: string },
): Promise<boolean> {
  if (current.subsession !== undefined) {
    // 닫기 예약 중이면 예약 때 결과를 둔다(resultText undefined) — 아니면 옛 결과(다시 연 서브세션)가 남지 않게 기본 문구로
    const resultText =
      input.resultText ?? (current.subsession.state === "closing" ? undefined : NO_RESULT_TEXT);
    return finalizeClose(db, current.id, {
      byUserId: input.byUserId,
      ...(resultText === undefined ? {} : { resultText }),
    });
  }
  return (
    (await one(
      db
        .update(conversations)
        .set({ closedAt: new Date(), closedBy: input.byUserId })
        .where(and(eq(conversations.id, input.conversationId), isNull(conversations.closedAt)))
        .returning({ id: conversations.id }),
    )) !== undefined
  );
}

const CURSOR = /^(\d{1,16})_([0-9a-f-]{36})$/;
const activity = sql<Date>`coalesce(${conversations.lastMessageAt}, ${conversations.createdAt})`.mapWith(
  conversations.createdAt,
);

const titleLike = (needle: string): SQL =>
  sql`${conversations.title} ILIKE ${`%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`} ESCAPE '\\'`;

/**
 * 읽을 수 있는 모든 채널에서 제목으로 — 최근 활동순. 닫은 세션과 서브세션, 보관한 채널의 것도 찾는다. 목록에서 지운 세션은 여기에도 없다.
 * 거르는 것은 모두 질의 안에서 한다 — 뽑은 뒤에 거르면 `more` 가 읽을 수 없는 것이 있다고 말한다
 */
export async function findConversations(
  db: DbOrTx,
  userId: string,
  needle: string,
  limit: number,
): Promise<{ data: FoundConversation[]; more: boolean }> {
  const rows = await db
    .select({
      id: conversations.id,
      channelId: conversations.channelId,
      title: conversations.title,
      activity,
      closedAt: conversations.closedAt,
      parentId: conversations.parentConversationId,
      archivedAt: channels.archivedAt,
    })
    .from(conversations)
    .innerJoin(channels, eq(channels.id, conversations.channelId))
    .where(and(readableChannelSql(userId), isNull(conversations.hiddenAt), titleLike(needle)))
    .orderBy(desc(activity), desc(conversations.id))
    .limit(limit + 1);
  return {
    data: rows.slice(0, limit).map((r) => ({
      id: r.id,
      channelId: r.channelId,
      title: r.title,
      activeAt: r.activity.toISOString(),
      closed: r.closedAt !== null,
      subsession: r.parentId !== null,
      channelArchived: r.archivedAt !== null,
    })),
    more: rows.length > limit,
  };
}

/**
 * 세션 목록 — 최근 활동(last_message_at, 없으면 created_at)순 20개 한 쪽. q 는 제목 부분 일치(ILIKE — ASCII 만 대소문자를 가리지
 * 않는다, 한글은 대소문자가 없다). nextCursor 는 그 쪽 마지막 행의 (활동 시각, id) — 다음 쪽은 그보다 오래된 것만이라 겹치지 않는다
 */
export async function listConversations(
  db: DbOrTx,
  channelId: string,
  q: { status: "open" | "closed" | "all"; q?: string; cursor?: string; limit?: number; parentId?: string },
): Promise<ConversationList> {
  const limit = q.limit ?? CONVERSATION_PAGE;
  let after: SQL | undefined;
  if (q.cursor !== undefined) {
    const m = CURSOR.exec(q.cursor);
    if (!m) throw apiError("VALIDATION", "cursor가 올바르지 않습니다");
    const at = new Date(Number(m[1]));
    if (Number.isNaN(at.getTime())) throw apiError("VALIDATION", "cursor가 올바르지 않습니다");
    const id = m[2] as string;
    after = or(lt(activity, at), and(eq(activity, at), lt(conversations.id, id)));
  }
  const status =
    q.status === "open"
      ? isNull(conversations.closedAt)
      : q.status === "closed"
        ? isNotNull(conversations.closedAt)
        : undefined;
  const needle = q.q?.trim();
  const titleMatch = needle === undefined || needle === "" ? undefined : titleLike(needle);
  const rows = await db
    .select({ row: conversations, activity })
    .from(conversations)
    // 목록에서 지운 세션은 뺀다 — 링크(GET /conversations/:id)로는 그대로 열린다(비활성 항목 숨김 스펙 4.3)
    .where(
      and(
        eq(conversations.channelId, channelId),
        isNull(conversations.hiddenAt),
        // 최상위 세션만 — 서브세션은 parentId 로 부모 아래에서 따로 읽는다(서브세션 스펙 「세션 목록」)
        q.parentId === undefined
          ? isNull(conversations.parentConversationId)
          : eq(conversations.parentConversationId, q.parentId),
        status,
        titleMatch,
        after,
      ),
    )
    .orderBy(desc(activity), desc(conversations.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    conversations: await hydrateSubsessions(
      db,
      page.map((r) => rowToConversation(r.row)),
    ),
    ...(rows.length > limit && last ? { nextCursor: `${last.activity.getTime()}_${last.row.id}` } : {}),
  };
}
