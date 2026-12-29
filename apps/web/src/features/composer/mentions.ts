import type { JSONContent } from "@tiptap/core";
import type { Agent, ChannelMember, Person } from "@dodok/shared";
import type { MeResponse } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { isDeactivated } from "@/features/members/deactivated";

/** 작성기 @ 후보(스펙 5.1). `id` 는 멘션 노드 attrs.id 그대로 — `"a:<agentId>"`·`"u:<userId>"` */
export type MentionCandidate = {
  id: string;
  /** 멘션에 보이는 핸들 */
  label: string;
  name: string;
  kind: "agent" | "user";
  aliases: string[];
  /** 꺼진 에이전트는 흐리게 + 「꺼짐」(부를 수는 있다 — 서버가 알린다) */
  enabled: boolean;
  /** OpenClaw 에이전트가 속한 Gateway 이름 — 두 Gateway 의 같은 id 를 가른다(멀티 Gateway 스펙 「웹」 절). 연결이 비었으면 없다 */
  gateway?: string;
  /** 이 세션에만 초대한 에이전트(세션 에이전트 초대 스펙 5.4) — 「초대됨」 */
  invited?: true;
  /** 후보 줄의 아바타 사진 — 없으면 이니셜 */
  avatarUrl?: string;
};

/** 후보 목록에 보이는 최대 수 */
export const MAX_MENTIONS = 8;

/**
 * 채널의 에이전트 멤버(멤버 순, `useMembers` × `useAgents`) 다음 사람. 보관(삭제)한 에이전트는 서버 멤버 응답이 이미 빼지만,
 * 다른 탭의 보관 뒤 멤버를 다시 받기 전 틈에도 부르지 않게 여기서도 거른다. 사람은 워크스페이스 멤버 전원(`usePeople`, 가입 순 —
 * membership 이 없는 사람(`role` 없음)과 비활성 멤버는 뺀다, 팀 스펙 5장·채널 보관·멤버 비활성화 스펙 「기록과 목록」 절).
 * 사람 목록을 아직 못 받았으면 나 하나(`useMe`)
 */
export function mentionCandidates(
  members: readonly ChannelMember[] | undefined,
  agents: readonly Agent[] | undefined,
  me: MeResponse | undefined,
  people?: readonly Person[],
  /** 그 세션에 초대한 에이전트(초대한 순) — 채널 에이전트 뒤에 「초대됨」으로 든다. 다른 세션의 작성기는 넘기지 않는다 */
  invited: readonly Agent[] = [],
): MentionCandidate[] {
  const byId = new Map((agents ?? []).map((a) => [a.id, a]));
  const channelAgents = (members ?? []).flatMap((m): MentionCandidate[] => {
    const a = m.memberType === "agent" ? byId.get(m.memberId) : undefined;
    return a && !isArchived(a)
      ? [
          {
            id: `a:${a.id}`,
            label: a.handle,
            name: a.name,
            kind: "agent",
            aliases: m.aliases,
            enabled: a.enabled,
            ...(a.gateway ? { gateway: a.gateway.name } : {}),
            ...(a.avatarUrl ? { avatarUrl: a.avatarUrl } : {}),
          },
        ]
      : [];
  });
  const humans: MentionCandidate[] = people
    ? people.flatMap((p): MentionCandidate[] =>
        p.role === undefined || isDeactivated(p)
          ? []
          : [
              {
                id: `u:${p.id}`,
                label: p.handle,
                name: p.displayName,
                kind: "user",
                aliases: [],
                enabled: true,
                ...(p.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
              },
            ],
      )
    : me
      ? [
          {
            id: `u:${me.user.id}`,
            label: me.user.handle,
            name: me.user.displayName,
            kind: "user",
            aliases: [],
            enabled: true,
            ...(me.user.avatarUrl ? { avatarUrl: me.user.avatarUrl } : {}),
          },
        ]
      : [];
  const seen = new Set(channelAgents.map((c) => c.id));
  const invitedAgents = invited.flatMap((a): MentionCandidate[] =>
    isArchived(a) || seen.has(`a:${a.id}`)
      ? []
      : [
          {
            id: `a:${a.id}`,
            label: a.handle,
            name: a.name,
            kind: "agent",
            aliases: [],
            enabled: a.enabled,
            ...(a.gateway ? { gateway: a.gateway.name } : {}),
            ...(a.avatarUrl ? { avatarUrl: a.avatarUrl } : {}),
            invited: true,
          },
        ],
  );
  return [...channelAgents, ...invitedAgents, ...humans];
}

const fold = (s: string) => s.normalize("NFC").toLowerCase();

/** 손으로 끝까지 친 멘션인가 — 핸들이나 별칭과 똑같으면 칩이 아니어도 서버가 멘션으로 읽는다 */
export const isTypedMention = (candidates: readonly MentionCandidate[], query: string): boolean =>
  candidates.some((c) => [c.label, ...c.aliases].some((s) => fold(s) === fold(query)));

/** 핸들·이름·별칭 앞부분 일치(대소문자 무시, NFC 로 맞춰 — 한글 핸들을 조합형으로 쳐도). 빈 검색어는 전부 */
export function matchMentions(
  candidates: readonly MentionCandidate[],
  query: string,
  limit = MAX_MENTIONS,
): MentionCandidate[] {
  const q = fold(query);
  return candidates
    .filter((c) => [c.label, c.name, ...c.aliases].some((s) => fold(s).startsWith(q)))
    .slice(0, limit);
}

/** 초안의 멘션 노드 id(`a:…`·`u:…`, 목록·인용 안 중첩 포함) — @ 단추가 이미 든 후보를 잠그는 데 쓴다 */
export function mentionIdsIn(doc: JSONContent): ReadonlySet<string> {
  const ids = new Set<string>();
  const walk = (node: JSONContent) => {
    if (node.type === "mention") {
      const id = node.attrs?.["id"];
      if (typeof id === "string") ids.add(id);
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc);
  return ids;
}

/** 커서 자리에 넣을 내용 — 자동완성이 만드는 것과 같은 멘션 노드, 노드마다 뒤에 공백 하나 */
export function mentionContent(picked: readonly Pick<MentionCandidate, "id" | "label">[]): JSONContent[] {
  return picked.flatMap((c): JSONContent[] => [
    { type: "mention", attrs: { id: c.id, label: c.label } },
    { type: "text", text: " " },
  ]);
}
