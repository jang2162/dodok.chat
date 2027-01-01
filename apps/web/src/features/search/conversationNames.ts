import { useCallback, useMemo } from "react";
import { useArchivedChannels, useChannels } from "@/api/queries";
import { directTitle, isLoneGroup, isOneStream, useDirects } from "@/features/directs/queries";
import { useDms } from "@/features/dms/queries";

/**
 * 대화 이름 — ⌘K 결과 줄과 파일함이 같이 쓴다(파일함 계획 판정 PF6). 채널 `#이름`, 에이전트 DM `DM · <에이전트 이름>`, 사람 DM·그룹 DM
 * `DM · <참여자 이름>`(1:1 은 상대 이름, 그룹은 나를 뺀 이름 나열 — 상대가 하나뿐인 그룹은 사이드바처럼 「 (그룹)」, `isLoneGroup`).
 * 웹 캐시에서만 찾는다 — 모르는 채널이면 undefined(부르는 쪽이 대신할 글자를 정한다). 보관한 채널은 사이드바 목록에 없어
 * `includeArchived` 일 때만 보관 목록을 받아 함께 찾는다
 */
export function useConversationNames(
  opts: { includeArchived?: boolean } = {},
): (channelId: string) => string | undefined {
  const channels = useChannels().data;
  const archived = useArchivedChannels({ enabled: opts.includeArchived === true }).data;
  const dms = useDms().data;
  const directs = useDirects().data;
  const names = useMemo(
    () =>
      new Map([
        ...[...(channels ?? []), ...(archived ?? [])].map((c): [string, string] => [c.id, `#${c.name}`]),
        ...(dms ?? []).map((d): [string, string] => [d.channel.id, `DM · ${d.agent.name}`]),
        ...(directs ?? []).map((d): [string, string] => [
          d.channel.id,
          `DM · ${directTitle(d)}${isLoneGroup(d) ? " (그룹)" : ""}`,
        ]),
      ]),
    [channels, archived, dms, directs],
  );
  return useCallback((channelId: string) => names.get(channelId), [names]);
}

/**
 * 여러 곳의 대화를 한 줄기로 늘어놓을 때의 이름 둘 — 그 대화의 제목과 있는 곳. 세션이 없는 사람 DM 은 제목이 없어(서버는 늘 「DM」 을 준다)
 * 상대의 이름이 제목이다
 */
export function useConversationPlace(opts: { includeArchived?: boolean } = {}): (c: {
  channelId: string;
  title: string;
}) => {
  title: string;
  place: string;
} {
  const nameOf = useConversationNames(opts);
  const directs = useDirects().data;
  return ({ channelId, title }) => {
    const direct = directs?.find((d) => d.channel.id === channelId);
    return direct && isOneStream(direct)
      ? { title: `${directTitle(direct)}${isLoneGroup(direct) ? " (그룹)" : ""}`, place: "DM" }
      : { title, place: nameOf(channelId) ?? "#알 수 없는 채널" };
  };
}
