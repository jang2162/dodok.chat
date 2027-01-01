import type { TeamRole } from "@dodok/shared";

/** 역할의 보이는 말 — 멤버 화면과 프로필이 함께 쓴다 */
export const ROLE_LABEL: Record<TeamRole, string> = { owner: "소유자", admin: "관리자", member: "멤버" };
