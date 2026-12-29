import { isChannelLike } from "./channel-access";
import { type Message, roleAtLeast } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { type DbOrTx, one } from "../db/client";
import { channels } from "../db/schema";
import type { canReadChannel } from "./channel-access";
import { roleOf } from "./roles";

// 메시지 고치기·지우기 권한(메시지 수정·삭제 스펙 결정 2·5.3). 읽기 판정(assertChannelReadable)은 부르는 쪽이 먼저 한다 — 못 읽는
// 대화의 글은 권한보다 NOT_FOUND 가 먼저다. 카드·시스템 글 거절(VALIDATION)도 부르는 쪽이 이보다 먼저 한다

type ChannelAccessFacts = Parameters<typeof canReadChannel>[2];

/** 고치기 — 작성자 본인의 사람 글만 */
export function canEditMessage(msg: Message, userId: string): boolean {
  return msg.authorType === "user" && msg.authorId === userId;
}

/**
 * 지우기 — 작성자 본인(사람 글)은 어디서나. 그 밖에는 대화 종류마다: 일반 채널(channel)은 owner·admin 이 사람 글·에이전트 글을, 에이전트
 * DM(dm)은 그 DM 의 주인이 에이전트 글을. 사람 간 DM·그룹 DM(direct)과 모르는 kind 는 작성자만(기본이 닫힘) — 그래서 그룹 DM 에 낀 에이전트의
 * 글은 아무도 지우지 못한다(스펙 5.3)
 */
export async function canDeleteMessage(
  db: DbOrTx,
  msg: Message,
  channel: ChannelAccessFacts,
  userId: string,
): Promise<boolean> {
  if (canEditMessage(msg, userId)) return true;
  if (msg.authorType !== "user" && msg.authorType !== "agent") return false;
  if (isChannelLike(channel)) {
    const row = await one(
      db.select({ workspaceId: channels.workspaceId }).from(channels).where(eq(channels.id, channel.id)),
    );
    return row !== undefined && roleAtLeast(await roleOf(db, row.workspaceId, userId), "admin");
  }
  if (channel.kind === "dm") return channel.dmOwnerId === userId;
  return false;
}
