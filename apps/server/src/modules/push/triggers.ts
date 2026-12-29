/** 버스 이벤트 → 받을 사람·알림(스펙 5.2). 누가·어디·무엇만 싣는다(결정 1) — 본문·승인 내용은 넣지 않는다 */
import type { Approval, Conversation, Message, PushPayload } from "@dodok/shared";
import { josa } from "../../util/josa";

export type TriggerLookups = {
  channelName(id: string): Promise<string | undefined>;
  userHandle(id: string): Promise<string | undefined>;
  agentHandle(id: string): Promise<string | undefined>;
  /** 자동화 이름 — 지운 자동화면 undefined */
  automationName(id: string): Promise<string | undefined>;
  /** 채널의 사람 멤버 id */
  humanMembers(channelId: string): Promise<string[]>;
  /** 워크스페이스의 owner·admin id — 승인은 관리 일이라 채널 참여와 무관하게 이들에게만 간다 */
  admins(): Promise<string[]>;
  /** 보관한 채널이면 true — 그 채널을 겨눈 알림은 보내지 않는다(채널 보관 스펙 「보관할 때 서버가 하는 일」 절) */
  channelArchived(id: string): Promise<boolean>;
  /** DM 이면 그 주인 id, 일반 채널·없는 채널이면 null — DM 의 알림은 주인에게만 간다(에이전트 DM 계획 판정 PD7) */
  dmOwner(channelId: string): Promise<string | null>;
  /** DM 이면 그 에이전트 id, 일반 채널·없는 채널이면 null — run_error 알림의 「누가」 */
  dmAgent(channelId: string): Promise<string | null>;
  /**
   * direct 면 비활성이 아닌 사람 참여자 id, 모르는 kind 면 [](아무도), 일반 채널·DM·없는 채널이면 null. 손으로 짠 풀기(시험)가 빼면
   * direct 가 없는 것으로 읽는다 — 서버의 풀기(push/service.ts createTriggerLookups)는 늘 채운다
   */
  directParticipants?(channelId: string): Promise<string[] | null>;
  /** 사람의 표시 이름 — direct 사람 글 알림의 제목. 없으면 핸들로 */
  userName?(id: string): Promise<string | undefined>;
  /** 이 서브세션에 맡긴 현황판 항목의 맡긴 사람 — 그 사람에게는 항목의 알림이 간다. 항목이 없거나 닫혔으면 undefined */
  boardSponsor?(conversationId: string): Promise<string | undefined>;
  /** 런의 에이전트와 시킨 사람 — direct 의 run_error 알림이 「누가」·「누구에게」로 쓴다. 없는 런이면 undefined */
  runFacts?(runId: string): Promise<{ agentId: string; requestedBy: string | null } | undefined>;
};
/**
 * `conversationId` 는 거르기(「그 세션을 보고 있으면 안 보냄」 — 채널 세션 계획 판정 PS7)에만 쓰고 페이로드에는 싣지 않는다 — 같은 채널의
 * 다른 세션을 보고 있는 사람에게는 간다
 */
export type PushTarget = { userId: string; conversationId: string; payload: PushPayload };

const TITLE = "dodok";
const directOf = async (l: TriggerLookups, id: string) => (await l.directParticipants?.(id)) ?? null;
/** 알림 본문의 자리 — 일반 채널은 「#이름」, 에이전트 DM·direct 는 「DM」(이름은 내부용이다) */
const channelLabel = async (l: TriggerLookups, id: string) =>
  (await l.dmOwner(id)) === null && (await directOf(l, id)) === null
    ? `#${(await l.channelName(id)) ?? "채널"}`
    : "DM";
/** 누르면 그 세션(웹 /c/<채널>/s/<세션>) — 꼴을 바꾸면 서비스 워커의 허용 꼴(apps/web/src/pwa/sw-logic.ts SAFE_URL)도 함께 바꾼다 */
const sessionUrl = (channelId: string, conversationId: string) => `/c/${channelId}/s/${conversationId}`;
/** 스레드 안 메시지면 「#채널 스레드」, 누르면 그 세션의 그 스레드(…/t/<rootId>) */
const placeOf = async (l: TriggerLookups, m: Message) => {
  const session = sessionUrl(m.channelId, m.conversationId);
  return m.threadRootId === undefined
    ? { label: await channelLabel(l, m.channelId), url: session }
    : { label: `${await channelLabel(l, m.channelId)} 스레드`, url: `${session}/t/${m.threadRootId}` };
};

/** 멘션 알림의 보낸 이 — 사람·에이전트는 「@핸들이」, 자동화는 「자동화 <이름>이」(지웠으면 「자동화가」), 모르면 「누군가가」 */
async function whoOf(m: Message, l: TriggerLookups): Promise<string> {
  if (m.authorType === "automation") {
    const name = m.authorId === undefined ? undefined : await l.automationName(m.authorId);
    return name ? `자동화 ${name}${josa(name, "이", "가")}` : "자동화가";
  }
  const author =
    m.authorId === undefined
      ? undefined
      : m.authorType === "agent"
        ? await l.agentHandle(m.authorId)
        : await l.userHandle(m.authorId);
  return author ? `@${author}${josa(author, "이", "가")}` : "누군가가";
}

/**
 * DM 의 알림 — 에이전트의 최상위 보통 메시지(정본)와 run_error 만, 주인에게(에이전트 DM 계획 판정 PD11). DM 메시지에는 멘션이 없다
 * (messages/service.ts plainInDm). 제목이 「누가」(`@<핸들>이 답했습니다`), 본문이 「어디」(「DM」) — 본문은 싣지 않는다. tag 는 세션마다
 */
async function targetsForDm(m: Message, l: TriggerLookups, owner: string): Promise<PushTarget[]> {
  if (m.threadRootId !== undefined) return [];
  const reply = m.kind === "normal" && m.authorType === "agent";
  const failed = m.kind === "system" && m.systemMeta?.kind === "run_error";
  if (!reply && !failed) return [];
  const title = await repliedTitle(l, reply ? m.authorId : ((await l.dmAgent(m.channelId)) ?? undefined));
  return [
    {
      userId: owner,
      conversationId: m.conversationId,
      payload: {
        kind: "mention",
        channelId: m.channelId,
        title,
        body: await channelLabel(l, m.channelId),
        url: sessionUrl(m.channelId, m.conversationId),
        tag: `dm:${m.conversationId}`,
      },
    },
  ];
}

/** 에이전트 답 알림의 제목 — 「@<핸들>이 답했습니다」, 핸들을 모르면 「에이전트가 답했습니다」 */
async function repliedTitle(l: TriggerLookups, agentId: string | undefined): Promise<string> {
  const handle = agentId === undefined ? undefined : await l.agentHandle(agentId);
  return handle ? `@${handle}${josa(handle, "이", "가")} 답했습니다` : "에이전트가 답했습니다";
}

/**
 * direct 의 run_error — 그 런을 시킨 사람에게만(사람 간 DM 스펙 7.1). 꼴은 에이전트 답 알림과 같다(에이전트 DM 의 run_error 와 같은 기대).
 * 시킨 사람이 없거나 런을 모르면 아무에게도 가지 않는다
 */
async function targetsForDirectRunError(m: Message, l: TriggerLookups): Promise<PushTarget[]> {
  const runId = m.systemMeta?.runId;
  const facts = runId === undefined ? undefined : await l.runFacts?.(runId);
  if (!facts?.requestedBy) return [];
  return [
    {
      userId: facts.requestedBy,
      conversationId: m.conversationId,
      payload: {
        kind: "mention",
        channelId: m.channelId,
        title: await repliedTitle(l, facts.agentId),
        body: "DM",
        url: (await placeOf(l, m)).url,
        tag: `direct:${m.conversationId}`,
      },
    },
  ];
}

/**
 * direct 의 보통 글(최상위·스레드, 사람·에이전트) — 멘션과 무관하게 작성자를 뺀 사람 참여자 전원에게(사람 간 DM 스펙 7.1). 제목이 「누가」
 * (사람은 `<이름> 님의 메시지`, 에이전트는 `@<핸들>이 답했습니다`), 본문은 「DM」 — 본문은 싣지 않는다. tag 는 세션마다
 */
async function targetsForDirect(
  m: Message,
  l: TriggerLookups,
  participants: string[],
): Promise<PushTarget[]> {
  const receivers = participants.filter((userId) => !(m.authorType === "user" && userId === m.authorId));
  const author = m.authorId;
  let title = TITLE;
  if (author !== undefined && m.authorType === "user") {
    const name = (await l.userName?.(author)) ?? (await l.userHandle(author));
    if (name) title = `${name} 님의 메시지`;
  } else if (author !== undefined && m.authorType === "agent") {
    title = await repliedTitle(l, author);
  }
  const { url } = await placeOf(l, m);
  return receivers.map((userId) => ({
    userId,
    conversationId: m.conversationId,
    payload: {
      kind: "mention",
      channelId: m.channelId,
      title,
      body: "DM",
      url,
      tag: `direct:${m.conversationId}`,
    },
  }));
}

export async function targetsForMessage(m: Message, l: TriggerLookups): Promise<PushTarget[]> {
  const dmOwner = await l.dmOwner(m.channelId);
  if (dmOwner !== null) return targetsForDm(m, l, dmOwner);
  const direct = await directOf(l, m.channelId);
  // direct 의 run_error 는 시킨 사람에게만, 그 밖의 시스템 메시지는 아래 일반 갈래(relay_limit 만 사람 멤버에게)를 그대로 지난다
  if (direct !== null && m.kind === "normal") return targetsForDirect(m, l, direct);
  if (direct !== null && m.kind === "system" && m.systemMeta?.kind === "run_error")
    return targetsForDirectRunError(m, l);
  if (m.kind === "system") {
    if (m.systemMeta?.kind !== "relay_limit") return [];
    const place = await placeOf(l, m);
    const body = `${place.label}의 에이전트 대화가 한도에 도달했습니다`;
    // 릴레이 사슬은 세션 안에서만 이어진다 — 세션마다 따로 바꿔 끼운다(uuid 라 80자 안)
    return (await l.humanMembers(m.channelId)).map((userId) => ({
      userId,
      conversationId: m.conversationId,
      payload: {
        kind: "relay_limit",
        channelId: m.channelId,
        title: TITLE,
        body,
        url: place.url,
        tag: `relay:${m.conversationId}`,
      },
    }));
  }
  const receivers = [...new Set(m.mentions.users)].filter(
    // 자기 멘션은 없다 — 작성자가 사람일 때만 같은 id 를 뺀다(Review Focus 3)
    (userId) => !(m.authorType === "user" && userId === m.authorId),
  );
  if (receivers.length === 0) return [];
  const place = await placeOf(l, m);
  const body = `${await whoOf(m, l)} ${place.label}에서 불렀습니다`;
  // 같은 tag 는 푸시 서비스가 바꿔 끼운다 — 세션·스레드마다 따로 둔다(80자 상한이라 채널 id 는 빼고 세션 id·루트 id 만)
  const tag = m.threadRootId === undefined ? `mention:${m.conversationId}` : `mention:t:${m.threadRootId}`;
  return receivers.map((userId) => ({
    userId,
    conversationId: m.conversationId,
    payload: {
      kind: "mention",
      channelId: m.channelId,
      title: TITLE,
      body,
      url: place.url,
      tag,
    },
  }));
}

export async function targetsForApproval(a: Approval, l: TriggerLookups): Promise<PushTarget[]> {
  const body = `${await channelLabel(l, a.channelId)}에 승인 요청이 있습니다`;
  // 확인 카드(dodok_control)는 그 일을 시킨 사람 본인만 결정한다 — 알림도 그 사람에게만(제어 MCP 스펙 「확인 카드」 장).
  // DM 의 승인은 종류와 무관하게 주인만 결정한다 — owner·admin 은 그 DM 을 볼 수 없다(에이전트 DM 계획 판정 PD7).
  // 그룹 DM(direct)의 승인은 종류와 무관하게 그 런을 시킨 사람만 결정한다 — 알림도 그 사람에게만(사람 간 DM 결정 7·스펙 7.1)
  const dmOwner = await l.dmOwner(a.channelId);
  const receivers =
    dmOwner !== null
      ? [dmOwner]
      : a.kind === "dodok_control" || (await directOf(l, a.channelId)) !== null
        ? a.requestedBy === undefined
          ? []
          : [a.requestedBy]
        : // 비공개 채널은 요청한 사람도 결정한다(일반 채널의 승인에는 요청한 사람이 적히지 않는다). 참여하지 않은 관리자는 발송 직전에 걷는다
          [...new Set([...(a.requestedBy === undefined ? [] : [a.requestedBy]), ...(await l.admins())])];
  return receivers.map((userId) => ({
    userId,
    conversationId: a.conversationId,
    payload: {
      kind: "approval",
      channelId: a.channelId,
      title: TITLE,
      body,
      url: `${sessionUrl(a.channelId, a.conversationId)}/activity`,
      tag: `approval:${a.id}`,
    },
  }));
}

/**
 * 서브세션이 「확인 필요」에 들어섰다(서브세션 스펙 「확인 필요와 알림」) — 받을 사람은 서브세션 서비스가 고른다(맡긴 위임자 런을 시킨
 * 사람·연 사람·그 서브세션에 글을 쓴 사람). 꼴은 멘션 알림, 누르면 그 서브세션. 본문은 「어디」만 — 제목·결과는 싣지 않는다. tag 는
 * 서브세션마다(다시 들어서면 바꿔 끼운다)
 */
export async function targetsForSubsessionAttention(
  conversation: Conversation,
  userIds: readonly string[],
  l: TriggerLookups,
): Promise<PushTarget[]> {
  const body = `${await channelLabel(l, conversation.channelId)}의 서브세션에 확인이 필요합니다`;
  // 항목의 알림이 따로 간다 — 한 사건에 두 번 울리지 않게
  const sponsor = await l.boardSponsor?.(conversation.id);
  return [...new Set(userIds)]
    .filter((id) => id !== sponsor)
    .map((userId) => ({
      userId,
      conversationId: conversation.id,
      payload: {
        kind: "mention",
        channelId: conversation.channelId,
        title: TITLE,
        body,
        url: sessionUrl(conversation.channelId, conversation.id),
        tag: `subsession:${conversation.id}`,
      },
    }));
}

/**
 * 현황판의 항목이 「확인 필요」에 들어섰을 때 — 맡긴 사람에게만. 번호만 싣고 제목과 내용은 싣지 않는다. 누르면 맡긴 서브세션 옆에 그 항목이
 * 열린다. `conversationId` 가 서브세션이라 그것을 보고 있으면 보내지 않는다
 */
export async function targetsForBoardAttention(
  p: { channelId: string; itemId: string; number: number | null; conversationId: string; userId: string },
  l: TriggerLookups,
): Promise<PushTarget[]> {
  if (await l.channelArchived(p.channelId)) return [];
  const what = p.number === null ? "항목" : `${p.number}번`;
  return [
    {
      userId: p.userId,
      conversationId: p.conversationId,
      payload: {
        kind: "mention",
        channelId: p.channelId,
        title: TITLE,
        body: `${await channelLabel(l, p.channelId)}의 현황판 ${what}에 확인이 필요합니다`,
        url: `${sessionUrl(p.channelId, p.conversationId)}/board/${p.itemId}`,
        tag: `board:${p.itemId}`,
      },
    },
  ];
}
