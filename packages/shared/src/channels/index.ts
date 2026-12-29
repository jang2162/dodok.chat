import { z } from "zod";
import { Id, IsoDateTime } from "../common";
import { Channel } from "../domain";

/** 비공개 채널을 만들고 비공개로 바꾸는 길 — 서버의 기본값과 만들기 창이 함께 본다. 이미 있는 비공개 채널의 판정과는 상관없다 */
export const PRIVATE_CHANNELS_OPEN: boolean = false;

/** GET /channels/:id/visibility — 공개 범위를 바꾸기 전에 보일 것. 읽는 사람 누구나 본다 */
export const ChannelVisibilityInfo = z.object({
  visibility: Channel.shape.visibility,
  /** 앞 버전에서 비공개 표시만 남아 있어 어느 쪽인지 골라야 하는 공개 채널 */
  marked: z.boolean(),
  /** 부른 사람이 지금 반대쪽으로 바꿀 수 있는가 */
  mayChange: z.boolean(),
  /** 비공개로 바꾸면(또는 이미 비공개라) 볼 사람 — 들어온 차례 */
  participants: z.array(Id),
  /** 활성 멤버 전체의 수 */
  people: z.int().min(0),
  /** 링크로 공개 중인 문서 — 비공개로 바꾸면 멈춘다 */
  sharedDocuments: z.int().min(0),
  sessions: z.int().min(0),
  messages: z.int().min(0),
  files: z.int().min(0),
  documents: z.int().min(0),
});
export type ChannelVisibilityInfo = z.infer<typeof ChannelVisibilityInfo>;

/**
 * POST /channels/:id/visibility. 비공개로 — participants 는 창에 보인 그 사람들이다. 여기에 없는 사람은 그사이 들어왔어도 빠진다. 공개로 —
 * 비공개 채널이면 채널 이름을 그대로 적어야 한다. 표시만 남은 공개 채널에 보내면 표시를 지운다
 */
export const ChangeVisibilityBody = z.discriminatedUnion("visibility", [
  z.object({ visibility: z.literal("private"), participants: z.array(Id).max(1000) }),
  z.object({ visibility: z.literal("public"), name: z.string().max(200).optional() }),
]);
export type ChangeVisibilityBody = z.infer<typeof ChangeVisibilityBody>;

/** GET /channels/marked — 앞 버전에서 비공개 표시만 남은 채널. 관리자는 모두, 그 밖의 사람은 자기가 만든 것 */
export const MarkedChannels = z.object({
  channels: z.array(z.object({ id: Id, name: z.string(), participants: z.array(Id) })),
});
export type MarkedChannels = z.infer<typeof MarkedChannels>;

/** GET /channels/abandoned(관리자) — 활성 참여자가 없는 비공개 채널. 이름과 참여자는 싣지 않는다 */
export const AbandonedChannels = z.object({
  channels: z.array(
    z.object({
      id: Id,
      createdAt: IsoDateTime,
      lastActivityAt: IsoDateTime.nullable(),
      messages: z.int().min(0),
    }),
  ),
});
export type AbandonedChannels = z.infer<typeof AbandonedChannels>;
