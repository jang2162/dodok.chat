import type { Approval } from "../domain";
import { splitApprovalNotice } from "../runner";

/** 하려는 일을 줄이지 않고 적은 것. `whole` 이 거짓이면 일부만 왔다 — 그것만 보고 허용하게 하지 않는다 */
export type WholeRequest = {
  /** 승인하면 넓어지는 것 */
  notice?: string;
  text?: string;
  command?: string;
  /** 누가 시킨 일인가(확인 카드) */
  origin?: string;
  whole: boolean;
};

/** 보내는 쪽이 줄였다는 표시 — Gateway 의 `[+N chars hidden]`, 러너의 가운데 생략과 뒤 생략 */
const TRUNCATED = /\[\+\d+ chars hidden\]|…\(가운데 \d+자 생략\)…|…\(뒤 \d+자 생략\)$/;
/** Gateway 연결은 길이의 상한에서 자르고 끝에 「…」 만 남긴다. 원래 그렇게 끝나는 글도 잘린 것으로 본다 */
export const isCutText = (text: string): boolean => TRUNCATED.test(text) || text.endsWith("…");

/** 도구 입력 JSON — 명령이 있으면 명령을 줄 그대로, 나머지 칸은 그 아래에. 숨는 글자를 드러내며 JSON 이 아니게 된 것은 받은 그대로 */
function inputLines(detail: string): string {
  try {
    const { command, ...rest } = JSON.parse(detail) as { command?: unknown };
    if (typeof command !== "string") return detail;
    return Object.keys(rest).length === 0 ? command : `${command}\n\n${JSON.stringify(rest)}`;
  } catch {
    return detail;
  }
}

/** 대화를 안 보고 답하는 자리(홈)에 보일 것. 대화 안의 카드는 요약을 보이고 전체는 펼치게 한다(`ApprovalCard`) */
export function wholeRequest(a: Approval): WholeRequest {
  const { description, detail } = a;
  if (a.kind === "dodok_control")
    return {
      ...(description && { text: description }),
      ...(detail && { origin: detail }),
      // 값마다 앞부분만 싣고 그 자리에 「…」 를 남긴다 — 끝이 아닐 수 있다
      whole: !`${a.title}${description ?? ""}`.includes("…"),
    };
  if (a.kind === "tool") {
    // 옛 러너는 요약만 보낸다 — 파일 도구면 경로뿐이고 줄였다는 표시도 없다
    if (description === undefined || detail === undefined)
      return { command: detail ?? description ?? "", whole: false };
    const { notice } = splitApprovalNotice(description);
    return { ...(notice && { notice }), command: inputLines(detail), whole: !isCutText(detail) };
  }
  const command = detail ?? description;
  if (!command) return { whole: false };
  const text = detail === undefined || description === detail ? undefined : description;
  return { ...(text && { text }), command, whole: !isCutText(command) && !(text && isCutText(text)) };
}
