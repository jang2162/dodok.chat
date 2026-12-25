/**
 * Socket.IO 룸 이름 — `org:<조직 id>:…`(sillplate ADR-0002 의 실시간 채널 규칙). 조직의 것은 모두 여기서 만든다. 빈 룸 목록으로
 * `io.to([])` 를 부르면 서버 전체로 나가므로, 받을 사람이 없을 수 있는 곳은 먼저 길이를 본다
 */
export function orgRooms(orgId: string) {
  return {
    /** 그 조직에 접속한 모두 */
    everyone: `org:${orgId}`,
    user: (userId: string) => `org:${orgId}:user:${userId}`,
    channel: (channelId: string) => `org:${orgId}:channel:${channelId}`,
  };
}
export type OrgRooms = ReturnType<typeof orgRooms>;

/** 세션 단위 끊기용 — Better Auth session 행의 id. 로그인은 조직에 들지 않는다 */
export const sessionRoom = (sessionId: string): string => `session:${sessionId}`;
