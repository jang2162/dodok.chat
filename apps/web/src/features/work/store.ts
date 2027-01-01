import type { ChannelWork } from "@dodok/shared";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

/** 이보다 짧게 끝난 일은 보이지 않는다 — 곧바로 끝나는 실행마다 줄이 깜빡이지 않게 */
export const WORK_APPEAR_MS = 500;

export type Work = Pick<ChannelWork, "agentIds" | "needsReply">;
type WorkState = {
  /** 채널 id → 도는 일. 없는 채널은 도는 일이 없거나 모른다 */
  byChannel: Record<string, Work>;
  /** 연결 직후(재접속 포함) — 통째로 바꾼다 */
  applySnapshot(channels: readonly ChannelWork[]): void;
  /** 채널 하나의 지금 값 */
  apply(work: ChannelWork): void;
  /** 끊겼다·로그아웃했다 — 끝을 놓칠 수 있으니 표시를 지운다. 다시 붙으면 스냅숏이 온다 */
  reset(): void;
};

/** 막 시작해 아직 보이지 않는 것 */
const starting = new Map<string, { work: ChannelWork; timer: ReturnType<typeof setTimeout> }>();
function forget(channelId: string): void {
  clearTimeout(starting.get(channelId)?.timer);
  starting.delete(channelId);
}
const forgetAll = () => {
  for (const id of starting.keys()) forget(id);
};
export const isIdle = (w: Work) => w.agentIds.length === 0 && !w.needsReply;

/** 채널마다 도는 일 — 서버가 이 사람이 읽을 수 있는 채널의 것만, 「답 필요」는 이 사람이 답할 때만 참으로 보낸다(서버 modules/work/hub.ts) */
export const useWorkStore = create<WorkState>()((set, get) => {
  const show = ({ channelId, agentIds, needsReply }: ChannelWork) =>
    set((s) => ({ byChannel: { ...s.byChannel, [channelId]: { agentIds, needsReply } } }));
  return {
    byChannel: {},
    applySnapshot: (channels) => {
      forgetAll();
      set({ byChannel: Object.fromEntries(channels.map(({ channelId, ...work }) => [channelId, work])) });
    },
    apply: (work) => {
      const { channelId } = work;
      if (isIdle(work)) {
        forget(channelId);
        set((s) => {
          if (!(channelId in s.byChannel)) return s;
          const { [channelId]: _, ...rest } = s.byChannel;
          return { byChannel: rest };
        });
        return;
      }
      if (channelId in get().byChannel) return show(work);
      const waiting = starting.get(channelId);
      if (waiting) {
        waiting.work = work;
        return;
      }
      const timer = setTimeout(() => {
        const entry = starting.get(channelId);
        starting.delete(channelId);
        if (entry) show(entry.work);
      }, WORK_APPEAR_MS);
      starting.set(channelId, { work, timer });
    },
    reset: () => {
      forgetAll();
      set({ byChannel: {} });
    },
  };
});

/** 그 채널들의 일을 모은 것 — 접은 섹션의 머리는 여럿, 줄은 하나를 넘긴다 */
export function useWork(channelIds: readonly string[]): Work {
  const agentIds = useWorkStore(
    useShallow((s) => [...new Set(channelIds.flatMap((id) => s.byChannel[id]?.agentIds ?? []))]),
  );
  const needsReply = useWorkStore((s) => channelIds.some((id) => s.byChannel[id]?.needsReply === true));
  return { agentIds, needsReply };
}
