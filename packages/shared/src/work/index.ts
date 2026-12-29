import { z } from "zod";
import { Id } from "../common";

/**
 * 채널(DM 포함) 하나에서 지금 도는 일 — 사이드바가 쓴다. 그 채널의 지금 값 전체라 받은 쪽은 바꿔 끼운다. 읽을 수 있는 사람에게만 간다.
 * 어느 세션인지, 무엇을 하는지는 싣지 않는다
 */
export const ChannelWork = z.object({
  channelId: Id,
  /** 끝나지 않은 실행이 있는 에이전트(차례를 기다리는 것 포함) */
  agentIds: z.array(Id),
  /** 받는 사람이 답해야 하는 승인이나 질문이 있다 — 서버가 받는 사람마다 가른다. 남에게는 있다는 것도 알리지 않는다 */
  needsReply: z.boolean(),
});
export type ChannelWork = z.infer<typeof ChannelWork>;
