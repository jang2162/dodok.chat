import type { Agent, Channel, DirectSummary, Person } from "@dodok/shared";
import { directPeer, directTitle, isLoneGroup, personName } from "@/features/directs/queries";
import { canMessagePerson } from "@/features/directs/usePersonDm";
import { canOpenDm } from "@/features/dms/queries";

/** 갈래마다 보이는 수. 세션과 문서는 서버가 같은 수를 준다(shared `TITLE_SEARCH_LIMIT`) */
const LIMIT = 6;

/** 글자를 견줄 꼴 — macOS 의 조합형 한글과 대소문자를 가리지 않는다 */
const fold = (s: string) => s.normalize("NFC").toLowerCase();
export const includes = (name: string, text: string): boolean => fold(name).includes(fold(text));

export type Found<T> = { data: T[]; more: boolean };
const limited = <T>(all: readonly T[]): Found<T> => ({
  data: all.slice(0, LIMIT),
  more: all.length > LIMIT,
});

/** 이름이 그 글로 시작하는 것을 앞에 */
const startsFirst = <T>(list: readonly T[], nameOf: (x: T) => string, text: string): T[] => {
  const starts = (x: T) => fold(nameOf(x)).startsWith(fold(text));
  return [...list.filter(starts), ...list.filter((x) => !starts(x))];
};

/** 사이드바에 있는 채널 — `#` 을 붙여 쳐도 찾는다 */
export function findChannels(channels: readonly Channel[], text: string): Found<Channel> {
  const name = text.replace(/^#/, "");
  return limited(
    startsFirst(
      channels.filter((c) => includes(c.name, name)),
      (c) => c.name,
      name,
    ),
  );
}

export type Folk =
  | {
      kind: "person" | "agent";
      id: string;
      name: string;
      handle: string;
      avatarUrl: string | undefined;
    }
  /** 그룹 DM — `id` 는 그 채널이다 */
  | { kind: "group"; id: string; name: string };

/** 대화를 열 수 있는 사람과 에이전트, 그리고 이미 있는 그룹 DM — 이름과 핸들로 찾고, 고르면 그 대화로 간다 */
export function findFolk(
  from: {
    people: readonly Person[];
    agents: readonly Agent[];
    directs: readonly DirectSummary[];
    me: { id: string | undefined; role: string | undefined };
  },
  text: string,
): Found<Folk> {
  const name = text.replace(/^@/, "");
  const all: Folk[] = [
    ...from.people
      .filter((p) => canMessagePerson(p, from.me.id))
      .map((p) => ({
        kind: "person" as const,
        id: p.id,
        name: personName(p),
        handle: p.handle,
        avatarUrl: p.avatarUrl,
      })),
    ...from.agents
      .filter((a) => canOpenDm(a, from.me.role))
      .map((a) => ({
        kind: "agent" as const,
        id: a.id,
        name: a.name,
        handle: a.handle,
        avatarUrl: a.avatarUrl,
      })),
    // 사람 하나와의 DM 은 그 사람이 대신한다
    ...from.directs
      .filter((d) => directPeer(d) === undefined)
      .map((d) => ({
        kind: "group" as const,
        id: d.channel.id,
        name: `${directTitle(d)}${isLoneGroup(d) ? " (그룹)" : ""}`,
      })),
  ];
  return limited(
    startsFirst(
      all.filter((f) => includes(f.name, name) || (f.kind !== "group" && includes(f.handle, name))),
      (f) => f.name,
      name,
    ),
  );
}
