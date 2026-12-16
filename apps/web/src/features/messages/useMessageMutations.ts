import { type Message, roleAtLeast } from "@dodok/shared";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { CHANNEL_ARCHIVED_TEXT, CONVERSATION_CLOSED_TEXT } from "@/api/formErrors";
import { api, type ApiRequestError } from "@/api/http";
import type { DmView } from "@/features/dms/context";
import { DM_READ_ONLY_TEXT, dmReadOnlyReasonOf } from "@/features/dms/queries";
import { patchTimeline, updateThread } from "@/realtime/timelineCache";
import { type Timeline, upsert } from "./timeline";

/** 지운 글 자리의 한 줄(메시지 수정·삭제 스펙 결정 3) — 작성자·시각만 남는다 */
export const DELETED_MESSAGE_TEXT = "삭제된 메시지입니다";

/**
 * 고치거나 지울 수 없는 글 — 컴포넌트 카드·시스템 글(스펙 결정 6), 사람·에이전트가 아닌 작성자(자동화), 위임 글(에이전트가 다른 에이전트를
 * 부른 글 — 서브세션을 연 에이전트 앵커 글도 위임 요약이 붙는다. 사람이 연 앵커는 시스템 글), 이미 지운 글. 서버가 정본이다 — 웹은 숨기기만
 */
const fixed = (m: Message): boolean =>
  m.kind !== "normal" ||
  m.components !== undefined ||
  (m.authorType !== "user" && m.authorType !== "agent") ||
  m.delegation !== undefined ||
  m.deletedAt !== undefined;

/** 고치기 — 작성자 본인의 사람 글만(스펙 결정 2) */
export const canEditInWeb = (m: Message, me: string | undefined): boolean =>
  !fixed(m) && me !== undefined && m.authorType === "user" && m.authorId === me;

/**
 * 지우기 — 서버 `canDeleteMessage`(auth/message-access.ts)와 같은 표: 작성자 본인, 일반 채널은 owner·admin 이 남의 글도, 에이전트 DM 은 그
 * DM 의 주인이 에이전트 글을, 사람 DM·그룹 DM(direct)은 작성자만. 틀려도 서버가 거절한다
 */
export function canDeleteInWeb(
  m: Message,
  me: { id: string; role?: string | undefined } | undefined,
  dm: DmView | null,
): boolean {
  if (fixed(m) || me === undefined) return false;
  if (canEditInWeb(m, me.id)) return true;
  if (dm === null) return roleAtLeast(me.role, "admin");
  if (dm.kind === "dm") return m.authorType === "agent" && dm.channel.dmOwnerId === me.id;
  return false;
}

/** 쓰기 거절 코드의 화면 문구 — 보내기와 같은 말(스펙 5.2 「보내기와 같은 거절」) */
function writeErrorText(e: ApiRequestError): string {
  if (e.code === "CHANNEL_ARCHIVED") return CHANNEL_ARCHIVED_TEXT;
  if (e.code === "CONVERSATION_CLOSED") return CONVERSATION_CLOSED_TEXT;
  if (e.code === "DM_READ_ONLY") return DM_READ_ONLY_TEXT[dmReadOnlyReasonOf(e.details)];
  return e.message;
}

/**
 * 서버가 돌려준 글로 캐시를 고친다 — **가진 것만** 갈아 끼운다(같은 변경이 wire `message.updated` 로도 온다). 세션 타임라인은 최상위 글과
 * 채널에도 보낸 답글, 스레드는 루트와 답글
 */
export function applyMessageResult(qc: QueryClient, m: Message): void {
  const replace = (t: Timeline): Timeline => (t.items.some((x) => x.id === m.id) ? upsert(t, m) : t);
  const { channelId, conversationId } = m;
  updateThread(qc, channelId, conversationId, m.threadRootId ?? m.id, replace);
  if (m.threadRootId === undefined || m.alsoInChannel) patchTimeline(qc, channelId, conversationId, replace);
}

/** 글 고치기·지우기(REST `PATCH`·`DELETE /api/v1/messages/:id`). VALIDATION·CONFLICT 는 부르는 자리가 그린다(전역 토스트가 빼는 것) */
export function useMessageMutations(message: Message) {
  const qc = useQueryClient();
  const path = `/messages/${message.id}`;
  const meta = { apiErrorText: writeErrorText };
  const edit = useMutation({
    mutationFn: async (bodyMd: string) =>
      (await api<{ message: Message }>("PATCH", path, { bodyMd })).message,
    onSuccess: (m) => applyMessageResult(qc, m),
    meta,
  });
  const remove = useMutation({
    mutationFn: async () => (await api<{ message: Message }>("DELETE", path)).message,
    onSuccess: (m) => applyMessageResult(qc, m),
    meta,
  });
  return { edit, remove };
}
