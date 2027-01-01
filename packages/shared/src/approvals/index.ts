import type { DmAccess } from "../domain";
import { roleAtLeast, type TeamRole } from "../members";

/** dmAccess 가 그 역할을 들이는가 — off 는 아무도, admins 는 admin 이상, everyone 은 모든 활성 멤버(역할이 없으면 아무도) */
export function dmAccessAllows(access: DmAccess, role: string | undefined): boolean {
  if (access === "off") return false;
  return roleAtLeast(role, access === "admins" ? "admin" : "member");
}

/** 승인이 있는 자리 — 부르는 쪽이 채널에서 고른다. 모르는 종류는 `unknown` 이고 아무도 결정하지 못한다 */
export type ApprovalPlace = "public" | "private" | "dm" | "direct" | "unknown";
export type ApprovalDecisionInput = {
  place: ApprovalPlace;
  approval: { kind: string; requestedBy?: string | null | undefined };
  who: { id: string | undefined; role: TeamRole | string | undefined };
  /** 에이전트 DM 의 주인 */
  dmOwnerId?: string | null | undefined;
  /** 비공개 채널에서만 본다 — 그 에이전트의 지금 값. 없거나 `active` 가 거짓(보관, 꺼짐)이면 참여한 관리자만 남는다 */
  agent?: { active: boolean; dmAccess: DmAccess } | undefined;
  /** 비공개 채널에서만 본다 — 지금 그 채널의 채널 관리자인가 */
  channelAdmin?: boolean;
};
/** 결정할 수 없는 까닭 — 보이는 글은 부르는 쪽이 갖는다 */
export type ApprovalRefusal =
  | "not_member"
  | "requester_only"
  | "dm_owner_only"
  | "admin_only"
  | "private_channel"
  | "unknown_place";

/**
 * 이 승인을 그 사람이 결정할 수 없는 까닭 — 결정할 수 있으면 null. 서버(누르기, 푸시, 「답 필요」)와 웹(카드의 단추, 알림)이 이 표
 * 하나를 쓴다. 그 채널을 읽는지는 여기서 보지 않는다 — 비공개 채널과 DM 은 참여자만 묻는 것으로 친다.
 *
 * - 에이전트 DM 은 주인, 그룹 DM 은 종류와 상관없이 그 일을 시킨 사람만이다. 역할은 보지 않는다.
 * - 확인 카드(`dodok_control`)는 채널 어디서든 시킨 사람만이다.
 * - 공개 채널은 관리자 이상이다.
 * - 비공개 채널은 참여한 관리자, 그리고 그 에이전트와 DM 할 수 있는 참여자다(그 사람은 DM 에서도 같은 에이전트의 같은 도구를 승인한다).
 *   시킨 사람이 없는 실행이면 그 가운데 채널 관리자만이다.
 */
export function approvalRefusal(input: ApprovalDecisionInput): ApprovalRefusal | null {
  const { place, approval, who, agent } = input;
  if (who.id === undefined || !roleAtLeast(who.role, "member")) return "not_member";
  const requested = approval.requestedBy != null;
  const requester = requested && approval.requestedBy === who.id;
  if (place === "dm") return input.dmOwnerId === who.id ? null : "dm_owner_only";
  if (place === "direct") return requester ? null : "requester_only";
  if (place !== "public" && place !== "private") return "unknown_place";
  if (approval.kind === "dodok_control") return requester ? null : "requester_only";
  if (roleAtLeast(who.role, "admin")) return null;
  if (place === "public") return "admin_only";
  const trusted = agent?.active === true && dmAccessAllows(agent.dmAccess, who.role);
  return trusted && (requested || input.channelAdmin === true) ? null : "private_channel";
}

export { isCutText, type WholeRequest, wholeRequest } from "./whole";
