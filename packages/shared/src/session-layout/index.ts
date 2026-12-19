import { z } from "zod";
import { Id } from "../common";
import { Conversation } from "../domain";

// 세션 고정과 그룹(세션 그룹 스펙) — 사람·채널마다 배치 한 벌, 본인만 읽고 쓴다.
// 배열 순서가 화면 순서다. pinned·items 는 최상위 세션의 대화 id

export const SESSION_LAYOUT_LIMITS = { groups: 50, nameMax: 40, sessions: 500 } as const;

export const SessionGroup = z.object({
  /** 클라이언트가 만든 UUID */
  id: Id,
  name: z.string().trim().min(1).max(SESSION_LAYOUT_LIMITS.nameMax),
  collapsed: z.boolean(),
  items: z.array(Id).max(SESSION_LAYOUT_LIMITS.sessions),
});
export type SessionGroup = z.infer<typeof SessionGroup>;

/**
 * 그룹 id, pinned 안, 그룹 사이에서 세션 id 가 겹치면 거절한다. pinned 와 그룹에 함께 있는 것은 된다 — 고정을 풀면 그 그룹으로
 * 돌아간다(G4). 상한(G13)은 서로 다른 세션 수로 센다
 */
export const SessionLayout = z
  .object({
    pinned: z.array(Id).max(SESSION_LAYOUT_LIMITS.sessions),
    groups: z.array(SessionGroup).max(SESSION_LAYOUT_LIMITS.groups),
  })
  .superRefine((layout, ctx) => {
    const pinned = new Set<string>();
    layout.pinned.forEach((id, i) => {
      if (pinned.has(id))
        ctx.addIssue({ code: "custom", path: ["pinned", i], message: "session is pinned twice" });
      pinned.add(id);
    });
    const groupIds = new Set<string>();
    const grouped = new Set<string>();
    layout.groups.forEach((group, i) => {
      if (groupIds.has(group.id))
        ctx.addIssue({ code: "custom", path: ["groups", i, "id"], message: "duplicate group id" });
      groupIds.add(group.id);
      group.items.forEach((id, j) => {
        if (grouped.has(id))
          ctx.addIssue({
            code: "custom",
            path: ["groups", i, "items", j],
            message: "session is in more than one place",
          });
        grouped.add(id);
      });
    });
    if (new Set([...pinned, ...grouped]).size > SESSION_LAYOUT_LIMITS.sessions)
      ctx.addIssue({ code: "custom", path: ["groups"], message: "too many sessions" });
  });
export type SessionLayout = z.infer<typeof SessionLayout>;

export const EMPTY_SESSION_LAYOUT: SessionLayout = { pinned: [], groups: [] };

/** GET /channels/:id/session-layout — 배치에 든 세션도 함께(열림·닫힘, 목록에서 지운 것은 빼고). 목록의 첫 쪽에 없는 오래된 세션을 그린다 */
export const SessionLayoutView = z.object({
  layout: SessionLayout,
  conversations: z.array(Conversation),
});
export type SessionLayoutView = z.infer<typeof SessionLayoutView>;
