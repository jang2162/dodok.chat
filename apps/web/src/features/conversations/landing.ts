import type { Conversation } from "@dodok/shared";
import { NEW_CONVERSATION } from "@/features/messages/timeline";

/**
 * 채널을 열면 갈 세션 — 목록(최근 활동순)에서 글이 있는 첫 세션. 글이 없는 세션은 만든 때로 줄을 서서, 막 만든 현황판의 세션이 맨 위에
 * 온다. 모두 비었으면 첫 세션, 열린 세션이 없으면 새 세션 창
 */
export const landingConversation = (list: readonly Conversation[]): string =>
  (list.find((c) => c.lastMessageAt !== undefined) ?? list[0])?.id ?? NEW_CONVERSATION;
