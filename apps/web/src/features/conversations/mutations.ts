import {
  type ChannelMember,
  CloseBlocked,
  type CloseSubsessionBody,
  type Conversation,
  type ConversationPatch,
  type OpenSubsessionsBody,
} from "@dodok/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "@/api/http";
import { qk } from "@/api/queries";
import type { RequestMeta } from "@/app/queryClient";
import { applyConversation } from "./cache";

/**
 * 제목 바꾸기·닫기·다시 열기(`PATCH /conversations/:id`). 응답으로 세션 캐시·목록 칸을 고친다 — 같은 변경이 wire `conversation.updated`
 * 로도 오지만(다른 탭이 이것으로 안다) 응답이 먼저 와도 늦게 와도 같은 값이다. 403·409 는 전역 토스트가 알린다
 */
export function usePatchConversation(conversationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: ConversationPatch) => sendPatch(conversationId, patch),
    onSuccess: (conversation) => applyConversation(qc, conversation),
  });
}

/** 같은 일을 누를 때 고른 세션에 — 목록처럼 한 자리에서 여러 세션을 다룬다 */
export function usePatchAnyConversation(meta: RequestMeta = {}) {
  const qc = useQueryClient();
  return useMutation({
    meta,
    mutationFn: ({ id, ...patch }: ConversationPatch & { id: string }) => sendPatch(id, patch),
    onSuccess: (conversation) => applyConversation(qc, conversation),
  });
}

const sendPatch = async (id: string, patch: ConversationPatch) =>
  (await api<{ conversation: Conversation }>("PATCH", `/conversations/${id}`, patch)).conversation;

/**
 * 세션 관리자 지정(`PUT`)·해제(`DELETE …/session-managers/:userId`, admin 이상). 응답의 멤버 한 줄로 멤버 캐시를 고친다 — 지정은 채널에
 * 없던 사람을 참여시키므로 없으면 더한다. 서버가 `channel.member.changed` 로 목록 전체도 보낸다
 */
export function useSetSessionManager(channelId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ userId, on }: { userId: string; on: boolean }) =>
      (
        await api<{ member: ChannelMember }>(
          on ? "PUT" : "DELETE",
          `/channels/${channelId}/session-managers/${userId}`,
        )
      ).member,
    onSuccess: (member) =>
      qc.setQueryData<ChannelMember[]>(
        qk.members(channelId),
        (prev) =>
          prev &&
          (prev.some((m) => m.id === member.id)
            ? prev.map((m) => (m.id === member.id ? member : m))
            : [...prev, member]),
      ),
  });
}

/**
 * 닫기가 열린 서브세션 때문에 막혔는가 — 서버는 열린 자손이 있으면 `cascade` 없이 409 CONFLICT(details.openSubsessions = 열린 수)를
 * 낸다(서브세션 스펙 「부모 세션이 닫히거나」). 그 수, 아니면 undefined. CONFLICT 는 폼 오류라 전역 토스트가 없다 — 부르는 자리가 확인을 띄운다
 */
export const openSubsessionsOf = (error: unknown): number | undefined =>
  closeBlockedOf(error)?.openSubsessions;

/** 닫기가 막힌 까닭 — 열린 서브세션, 도는 일(`ifIdle`). 다른 오류면 undefined */
export function closeBlockedOf(error: unknown): CloseBlocked | undefined {
  if (!(error instanceof ApiRequestError) || error.code !== "CONFLICT") return undefined;
  const { data } = CloseBlocked.safeParse(error.details);
  return data?.openSubsessions === undefined && data?.working === undefined ? undefined : data;
}

/** 서버 `OpenSubsessionsResult` — 본 세션에 선 앵커 글, 연 서브세션, 열지 못한 대상 */
export type OpenSubsessionsResult = {
  anchorMessageId: string;
  subsessions: { agentId: string; handle: string; conversationId: string; title: string }[];
  blocked: { agentId?: string; handle: string; reason: string; conversationId?: string }[];
};

/**
 * 사람이 서브세션을 연다(`POST /conversations/:id/subsessions` — 서브세션 스펙 「열기 — 사람」). 새 서브세션·앵커 글·부모의 자식 수는
 * wire(`conversation.created`·`message.created`·부모 `conversation.updated`)로 온다. 실패는 부르는 자리(대화상자)가 그 자리에 보인다
 */
export function useOpenSubsessions(conversationId: string) {
  return useMutation({
    mutationFn: (body: OpenSubsessionsBody) =>
      api<OpenSubsessionsResult>("POST", `/conversations/${conversationId}/subsessions`, body),
    meta: { silent: true },
  });
}

/**
 * 사람이 서브세션을 닫는다(`POST /conversations/:id/close-subsession` — 결과 본문, 열린 자손이 있으면 `cascade`). 응답으로 세션 캐시·자식
 * 목록을 고친다. 409(열린 자손)는 부르는 자리가 `openSubsessionsOf` 로 가려 확인을 띄우고 같은 결과로 `cascade: true` 를 다시 보낸다
 */
export function useCloseSubsession(conversationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: CloseSubsessionBody) =>
      (
        await api<{ conversation: Conversation }>(
          "POST",
          `/conversations/${conversationId}/close-subsession`,
          body,
        )
      ).conversation,
    onSuccess: (conversation) => applyConversation(qc, conversation),
  });
}
