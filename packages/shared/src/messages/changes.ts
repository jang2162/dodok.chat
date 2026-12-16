import { z } from "zod";
import { Id, IsoDateTime } from "../common";

// 이 파일은 bridge 를 값으로 가져오지 않는다 — bridge 의 InboundContext 가 여기 스키마를 쓰므로, 거꾸로 가져오면 모듈 순환에서
// 스키마가 아직 안 만들어진 채로 읽힌다

/** 사람이 글을 고칠 때의 본문(PATCH /api/v1/messages/:id) — 상한은 보내기(MessageSend.bodyMd)와 같다. 빈 본문 판정은 첨부를 아는 서버가 한다 */
export const EditMessageBody = z.object({ bodyMd: z.string().max(100_000) });
export type EditMessageBody = z.infer<typeof EditMessageBody>;

/** 한 런에 싣는 고쳐지거나 지워진 글 수의 상한(InboundContext.messageChanges) — 서버가 이 값으로 자른다 */
export const INBOUND_MESSAGE_CHANGES_MAX = 20;
/** 고친 글의 새 본문(InboundMessageChange.text) 길이 상한 — 서버가 renderForAgent 결과를 이 안으로 자른다 */
export const INBOUND_MESSAGE_CHANGE_TEXT_MAX = 1000;

/**
 * 그 세션이 이미 받았을 수 있는 글 가운데 지난 턴 뒤 고쳐지거나 지워진 것 하나(메시지 수정·삭제 스펙 5.4). 문구는 formatMessageChanges 가
 * 만든다. text 는 고친 글만 싣는다 — 지운 글의 옛 본문은 어디에도 싣지 않는다. by 는 지운 사람이 작성자가 아닐 때만
 */
export const InboundMessageChange = z.object({
  messageId: Id,
  kind: z.enum(["edited", "deleted"]),
  author: z.object({ handle: z.string() }),
  by: z.object({ handle: z.string() }).optional(),
  ts: IsoDateTime,
  text: z.string().max(INBOUND_MESSAGE_CHANGE_TEXT_MAX).optional(),
});
export type InboundMessageChange = z.infer<typeof InboundMessageChange>;

/** 줄바꿈으로 헤더 줄을 지어내지 못하게 한 줄로 접는다 — 사람이 쓴 글이다 */
function oneLine(text: string): string {
  return text
    .replace(/\p{Cf}/gu, "")
    .replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim();
}

/**
 * 에이전트가 지난 턴 뒤 고쳐지거나 지워진 글을 읽는 블록. 플러그인 헤더와 러너 턴 사실이 같은 함수를 써서 두 어댑터의 문구가 갈라지지
 * 않는다. 줄 순서는 ts 오름차순, 시각 꼴은 부르는 쪽의 「최근 대화」와 같게 hhmm 으로 받는다. 비면 null
 */
export function formatMessageChanges(
  changes: readonly InboundMessageChange[],
  omitted: number | undefined,
  hhmm: (iso: string) => string,
): string | null {
  if (changes.length === 0) return null;
  const lines = ["고쳐지거나 지워진 글:"];
  for (const c of [...changes].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const author = `@${c.author.handle}`;
    if (c.kind === "edited") {
      lines.push(`[${hhmm(c.ts)}] ${author} 글을 고침: ${oneLine(c.text ?? "")}`);
    } else if (c.by !== undefined && c.by.handle !== c.author.handle) {
      lines.push(`[${hhmm(c.ts)}] ${author} 글을 @${c.by.handle} 이 지움`);
    } else {
      lines.push(`[${hhmm(c.ts)}] ${author} 글을 지움`);
    }
  }
  if (omitted !== undefined && omitted > 0) lines.push(`(그 밖에 ${omitted}건)`);
  return lines.join("\n");
}
