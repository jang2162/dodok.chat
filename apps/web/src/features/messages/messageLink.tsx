import { type Message, messageLinkPath } from "@dodok/shared";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { toast } from "@/ui/toast";
import { api, ApiRequestError } from "@/api/http";
import { copyWithToast, SelectedField } from "./copyText";
import { requestJump } from "./jumpTarget";

export const LINK_COPIED = "링크를 복사했습니다";
export const LINK_UNREADABLE = "볼 수 없는 메시지입니다";

/** `GET /api/v1/messages/:id` 의 응답(메시지 링크 스펙 「주소」) */
export type LinkedMessageView = {
  message: Message;
  channelKind: "channel" | "dm" | "direct";
  channelName: string;
  conversationTitle: string;
};

/**
 * 링크한 메시지 하나 — 키 `["message", id]`, 못 읽거나 없으면(404) null. 카드·주소 진입이 같은 캐시를 쓴다. 오류는 부르는 자리가 그린다
 * (카드는 그리지 않고, 진입은 토스트) — 전역 토스트를 끈다
 */
export const linkedMessageQuery = (id: string) =>
  queryOptions({
    queryKey: ["message", id] as const,
    queryFn: async (): Promise<LinkedMessageView | null> => {
      try {
        return await api<LinkedMessageView>("GET", `/messages/${id}`);
      } catch (e) {
        if (e instanceof ApiRequestError && (e.status === 404 || e.status === 400)) return null;
        throw e;
      }
    },
    staleTime: 60_000,
    retry: false,
    meta: { silent: true },
  });

export const useLinkedMessage = (id: string) => useQuery(linkedMessageQuery(id));

/** 그 메시지를 여는 주소 — 지금 웹 오리진 + `messageLinkPath` */
export function messageLinkUrl(
  m: Pick<Message, "id" | "channelId" | "conversationId" | "threadRootId">,
): string {
  return `${window.location.origin}${messageLinkPath({
    channelId: m.channelId,
    conversationId: m.conversationId,
    messageId: m.id,
    ...(m.threadRootId === undefined ? {} : { threadRootId: m.threadRootId }),
  })}`;
}

/** 「링크 복사」(메시지 링크 스펙 「복사 자리」) — 누른 핸들러 안에서 부른다. 실패하면 주소를 선택된 읽기 전용 칸으로 띄운다 */
export function copyMessageLink(
  m: Pick<Message, "id" | "channelId" | "conversationId" | "threadRootId">,
): Promise<void> {
  const url = messageLinkUrl(m);
  return copyWithToast(url, {
    id: "message-link-copy",
    copied: LINK_COPIED,
    failed: "링크를 복사하지 못했습니다 — 아래 주소를 복사하세요",
    fallback: <SelectedField label="메시지 링크" value={url} />,
  });
}

/**
 * `?m=<메시지>` 주소로 들어오면(메시지 링크 스펙 「주소」) 그 메시지를 받아 결과로 가기와 같은 길(`requestJump`)로 그 자리에 가서
 * 강조하고, 주소에서 `m` 을 지운다(기록을 바꿔 쓴다 — 뒤로 가기·새로고침이 다시 뛰지 않게). 주소의 채널·대화와 응답이 다르면 응답을
 * 따른다. 못 읽으면 「볼 수 없는 메시지입니다」 뒤 그 주소의 대화만 연다
 */
export function useMessageLinkEntry(): void {
  const m = useRouterState({
    select: (s) => (s.location.search as Record<string, unknown>).m,
  });
  const qc = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  useEffect(() => {
    if (typeof m !== "string" || m === "") return;
    let live = true;
    const stripM = () => {
      const { pathname, search } = router.state.location;
      const { m: _, ...rest } = search as Record<string, unknown>;
      void navigate({ to: pathname, search: rest as never, replace: true });
    };
    void qc
      .fetchQuery(linkedMessageQuery(m))
      .catch(() => null)
      .then((found) => {
        if (!live) return;
        if (!found?.message) {
          toast.error(LINK_UNREADABLE, { id: "message-link-open" });
          stripM();
          return;
        }
        const msg = found.message;
        // 채널에도 보낸 답글은 세션 타임라인에도 있다 — 세션 주소로 열었으면 스레드로 옮기지 않고 그 글로 간다
        const inSession =
          msg.alsoInChannel === true && !/\/t\/[^/]+\/?$/.test(router.state.location.pathname);
        const threadRootId = inSession ? undefined : msg.threadRootId;
        requestJump({
          conversationId: msg.conversationId,
          messageId: msg.id,
          seq: msg.seq,
          ...(threadRootId === undefined ? {} : { threadRootId }),
        });
        const params = { channelId: msg.channelId, conversationId: msg.conversationId };
        const { view } = router.state.location.search as { view?: unknown };
        if (threadRootId === undefined)
          void navigate({ to: "/c/$channelId/s/$conversationId", params, replace: true });
        else
          void navigate({
            to: "/c/$channelId/s/$conversationId/t/$rootId",
            params: { ...params, rootId: threadRootId },
            search: view === "main" ? { view: "main" } : {},
            replace: true,
          });
      });
    return () => {
      live = false;
    };
  }, [m, qc, navigate, router]);
}
