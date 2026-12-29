import {
  AbandonedChannels,
  type ChangeVisibilityBody,
  type Channel,
  ChannelVisibilityInfo,
  MarkedChannels,
} from "@dodok/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/http";
import { applyChannel } from "./archived";

const markedKey = ["channelsMarked"] as const;
const abandonedKey = ["channelsAbandoned"] as const;

/** 창을 열 때마다 새로 받는다 — 수와 사람이 그대로 확인받을 내용이다 */
export const useVisibilityInfo = (channelId: string, enabled: boolean) =>
  useQuery({
    queryKey: ["channelVisibility", channelId],
    queryFn: async () =>
      ChannelVisibilityInfo.parse(await api<unknown>("GET", `/channels/${channelId}/visibility`)),
    enabled,
    staleTime: 0,
    gcTime: 0,
    meta: { silent: true },
  });

/** VALIDATION·CONFLICT(그사이 멤버가 바뀌었다)는 창 안에, 그 밖은 전역 토스트 */
export function useChangeVisibility(channelId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: ChangeVisibilityBody) =>
      (await api<{ channel: Channel }>("POST", `/channels/${channelId}/visibility`, body)).channel,
    onSuccess: (channel) => {
      applyChannel(qc, channel);
      void qc.invalidateQueries({ queryKey: ["channelVisibility", channelId] });
      void qc.invalidateQueries({ queryKey: markedKey });
    },
  });
}

/** 앞 버전에서 비공개 표시만 남은 채널 — 만든 사람과 관리자에게만 온다. 비공개로 바꾸는 길이 열린 뒤에만 묻는다 */
export const useMarkedChannels = (enabled: boolean) =>
  useQuery({
    enabled,
    queryKey: markedKey,
    queryFn: async () => MarkedChannels.parse(await api<unknown>("GET", "/channels/marked")).channels,
    meta: { silent: true },
  });

/** 참여자가 없는 비공개 채널 — 관리자만 부른다 */
export const useAbandonedChannels = (enabled: boolean) =>
  useQuery({
    queryKey: abandonedKey,
    queryFn: async () => AbandonedChannels.parse(await api<unknown>("GET", "/channels/abandoned")).channels,
    enabled,
    meta: { silent: true },
  });

export function useDropAbandoned() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => api<unknown>("DELETE", `/channels/abandoned/${id}`),
    // 그사이 누가 다시 활성화돼 404 여도 목록은 새로 받는다
    onSettled: () => void qc.invalidateQueries({ queryKey: abandonedKey }),
  });
}
