import type { Message } from "@dodok/shared";

/** 결과 본문의 구성원 한 덩이(위임 모아 받기 스펙 「깨우기」 넘기는 것) */
export type ResultMember = {
  handle: string;
  /** closed 는 닫힌 서브세션 — body 는 그 결과(result_text) */
  state: "done" | "error" | "aborted" | "blocked" | "timed_out" | "closed";
  body?: string;
  reason?: string;
  /** 서브세션 칸이면 그 제목 — 상태 뒤에 「제목」으로 싣는다 */
  subsessionTitle?: string;
};

/** 구성원 하나의 본문 상한·전체 상한(계획 Global Constraints — 스펙이 빌더에게 남긴 값) */
export const MEMBER_BODY_MAX = 4_000;
export const RESULT_TEXT_MAX = 24_000;
const TASK_LINE_MAX = 120;

const STATE_LABEL: Record<ResultMember["state"], string> = {
  done: "끝남",
  error: "실패",
  aborted: "중지",
  blocked: "막힘",
  timed_out: "시간 초과",
  closed: "닫힘",
};

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 위임자를 깨울 때 트리거 본문으로 싣는 결과 — 맡긴 글의 첫 줄과 구성원마다 상태·사유·마지막 글. 끝에 지시는 넣지 않는다(무엇을 할지는
 * 위임자와 채널 지시가 정한다)
 */
export function buildResultText(input: {
  delegationMessage: Pick<Message, "bodyMd">;
  members: ResultMember[];
}): string {
  const task = (input.delegationMessage.bodyMd.split("\n")[0] ?? "").slice(0, TASK_LINE_MAX);
  const lines = [`[위임 결과] 맡긴 글: ${task}`];
  for (const m of input.members) {
    const title = m.subsessionTitle === undefined ? "" : ` · 「${m.subsessionTitle}」`;
    lines.push(`- @${m.handle} · ${STATE_LABEL[m.state]}${title}${m.reason ? ` — ${m.reason}` : ""}`);
    const body = m.body?.trim();
    if (body) lines.push(clip(body, MEMBER_BODY_MAX));
  }
  return clip(lines.join("\n"), RESULT_TEXT_MAX);
}
