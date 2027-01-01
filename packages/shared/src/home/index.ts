import { z } from "zod";
import { Id, IsoDateTime } from "../common";
import { Approval, ConversationTitle } from "../domain";

// 홈 — 여러 대화에서 내가 답할 것과 최근에 움직인 대화. 현황판의 항목은 `GET /board-items/overview` 가 준다

/** 승인은 이만큼만 싣는다. 몇 개인지는 `total` 이 말한다 */
export const HOME_APPROVAL_LIMIT = 50;
export const RECENT_CONVERSATION_LIMIT = 20;

/** `GET /home/approvals` — 지금 받는 사람이 결정할 수 있는 승인만, 먼저 만료되는 것부터. 결정할 수 없는 것은 개수에도 없다 */
export const HomeApprovals = z.object({
  data: z.array(z.object({ approval: Approval, conversationTitle: ConversationTitle })),
  total: z.int().min(0),
});
export type HomeApprovals = z.infer<typeof HomeApprovals>;

export const RecentConversation = z.object({
  id: Id,
  channelId: Id,
  title: ConversationTitle,
  lastMessageAt: IsoDateTime,
});
export type RecentConversation = z.infer<typeof RecentConversation>;

/** `GET /home/conversations` — 읽을 수 있는 대화 가운데 최근에 글이 온 열린 세션. 서브세션과 보관한 채널의 것은 없다 */
export const RecentConversations = z.object({ data: z.array(RecentConversation) });
export type RecentConversations = z.infer<typeof RecentConversations>;
