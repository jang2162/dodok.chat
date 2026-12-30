import {
  type Channel,
  type ChannelMember,
  type ChannelVisibilityInfo,
  PRIVATE_CHANNELS_OPEN,
} from "@dodok/shared";
import { HashIcon, LockIcon } from "lucide-react";
import { create } from "zustand";
import { useCachedChannel, useCachedMe, useCachedMembers, useCanManage } from "@/api/queries";

/** 초대한 사람만 보는 채널인가. DM 도 옛 사본에는 `private` 로 적혀 있어 종류를 함께 본다 */
export const isPrivateChannel = (channel: Pick<Channel, "kind" | "visibility"> | undefined): boolean =>
  channel?.visibility === "private" && (channel.kind === undefined || channel.kind === "channel");

/** 비공개 채널을 만드는 길이 열렸는가 — 시험이 바꿔 끼운다 */
export const privateChannelsOpen = (): boolean => PRIVATE_CHANNELS_OPEN;

/** 채널 이름 앞의 표시 — 공개는 `#`, 비공개는 자물쇠 */
export function ChannelIcon({
  channel,
  className,
}: {
  channel: Pick<Channel, "kind" | "visibility"> | undefined;
  className: string;
}) {
  return isPrivateChannel(channel) ? (
    <LockIcon role="img" aria-label="비공개 채널" className={className} />
  ) : (
    <HashIcon className={className} aria-hidden />
  );
}

/** 이 채널에서의 내 자리 — 비공개 채널의 채널 관리자는 그 채널의 설정을 관리자처럼 다룬다(서버 seats.ts `roleInChannel`) */
export function useSeat(channelId: string) {
  const channel = useCachedChannel(channelId);
  const members = useCachedMembers(channelId);
  const meId = useCachedMe()?.user.id;
  const manager = useCanManage();
  const isPrivate = isPrivateChannel(channel);
  const channelAdmin =
    isPrivate &&
    members?.some((m) => m.memberType === "user" && m.memberId === meId && m.channelAdmin) === true;
  return {
    isPrivate,
    channelAdmin,
    meId,
    canManage: manager || channelAdmin,
    /** 내보낼 수 있는가 — 나가기는 따로 본다 */
    mayRemove: !isPrivate || channelAdmin,
    isMe: (m: ChannelMember) => m.memberType === "user" && m.memberId === meId,
  };
}

/** 공개로 바꾸면 드러날 것 */
export const revealed = (info: ChannelVisibilityInfo): string =>
  `세션 ${info.sessions}개 · 메시지 ${info.messages}개 · 파일 ${info.files}개 · 문서 ${info.documents}개`;

/** 열어 둔 채 못 보게 된 채널의 이름 — 이미 알던 채널이라 이름을 보인다. 새로고침하면 없는 채널과 같다 */
export const useLostChannels = create<{ names: Record<string, string> }>(() => ({ names: {} }));
export const noteLost = (id: string, name: string) =>
  useLostChannels.setState((s) => ({ names: { ...s.names, [id]: name } }));

/** 지운 채널마다 그 채널과 세션의 id. 이 탭이 그 쿼리를 다시 받으면 404 인데, 화면이 이미 말하므로 토스트하지 않는다(app/queryClient) */
const forgotten = new Map<string, ReadonlySet<string>>();
export const noteForgotten = (id: string, ids: ReadonlySet<string>) => void forgotten.set(id, ids);
export const isForgotten = (queryKey: readonly unknown[]): boolean =>
  [...forgotten.values()].some((ids) => queryKey.some((part) => typeof part === "string" && ids.has(part)));

/** 다시 볼 수 있게 된 채널 */
export const clearLost = (id: string) => {
  forgotten.delete(id);
  useLostChannels.setState((s) => {
    if (!(id in s.names)) return s;
    const { [id]: _, ...names } = s.names;
    return { names };
  });
};
