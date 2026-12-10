import { z } from "zod";
import { Id } from "../common";
import { ConversationTitle } from "./index";

// 서브세션(서브세션 스펙) — 열기·닫기의 입력. 상태·대화 칸(SubsessionState·ConversationSubsession·SUBSESSION_MAX_DEPTH)은
// Conversation 이 쓰므로 ./index 에 있다. 이 파일은 ./index 를 가져오기만 한다 — 거꾸로 가져오면 순환 import 로 초기화 전 값을 읽는다

/** 한 번에 여는 대상 수 */
export const SUBSESSION_TARGETS_MAX = 10;
/** 브리프(서브세션 첫 글) 길이 */
export const SUBSESSION_BRIEF_MAX = 8_000;
/** 닫을 때의 결과 본문 길이 */
export const SUBSESSION_RESULT_MAX = 8_000;

/** 서브세션 하나의 대상 — agentId·handle 가운데 정확히 하나, 모르는 키는 거절(오타가 조용히 버려지지 않게). 제목이 없으면 서버가 `@핸들 · 브리프 앞부분` 으로 짓는다 */
export const SubsessionTarget = z
  .strictObject({
    agentId: Id.optional(),
    handle: z.string().optional(),
    brief: z.string().min(1).max(SUBSESSION_BRIEF_MAX),
    title: ConversationTitle.optional(),
  })
  .refine((t) => (t.agentId === undefined) !== (t.handle === undefined), {
    message: "agentId 나 handle 가운데 정확히 하나를 적는다",
  });
export type SubsessionTarget = z.infer<typeof SubsessionTarget>;

/** POST /conversations/:id/subsessions(사람이 연다) — originMessageId 가 없으면 앵커 글은 대화의 메인에 선다 */
export const OpenSubsessionsBody = z.object({
  originMessageId: Id.optional(),
  targets: z.array(SubsessionTarget).min(1).max(SUBSESSION_TARGETS_MAX),
});
export type OpenSubsessionsBody = z.infer<typeof OpenSubsessionsBody>;

/**
 * POST /conversations/:id/close-subsession(사람이 닫는다) — 결과가 없으면 「(결과 없음 — 사람이 닫음)」. 열린 자손이 있으면 cascade 없이는
 * 409(details.openSubsessions), cascade 면 결과를 지키며 자손도 「(부모 세션이 닫힘)」로 닫는다
 */
export const CloseSubsessionBody = z.object({
  result: z.string().max(SUBSESSION_RESULT_MAX).optional(),
  cascade: z.boolean().optional(),
});
export type CloseSubsessionBody = z.infer<typeof CloseSubsessionBody>;
