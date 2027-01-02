// 승인 카드에 실을 글 — 숨는 글자를 드러내고 길이를 맞춘다. 드라이버가 함께 쓴다

// shared RunnerApprovalRequested 의 길이 — 넘으면 어댑터가 프레임을 버려 결정이 영영 안 온다
export const SUMMARY_MAX = 400;
export const ARGS_MAX = 16_000;

/** 코드 포인트 경계에서 UTF-16 길이 max 안으로 — 스키마 길이는 UTF-16 이고 서로게이트 쌍을 가르지 않는다 */
export function clip(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** clip 의 뒤쪽판 — 끝에서부터 max 안으로 */
function clipEnd(text: string, max: number): string {
  const chars = Array.from(text);
  let out = "";
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i]!;
    if (out.length + ch.length > max) break;
    out = ch + out;
  }
  return out;
}

const elisionMark = (omitted: number): string => ` …(가운데 ${omitted}자 생략)… `;

/**
 * max 를 넘으면 가운데를 줄이고 표시를 남긴다 — 앞만 남기면 `echo aaa…; curl … | sh` 의 꼬리를 사람이 못 보고 허용한다.
 * 앞 약 2/3, 뒤 약 1/3(400 이면 앞 약 250·뒤 약 125). 생략 수는 코드 포인트
 */
export function elide(text: string, max: number): string {
  if (text.length <= max) return text;
  // 표시 길이는 생략 수의 자릿수에 달렸다 — 글 전체 길이의 자릿수로 넉넉히 잡는다
  const room = max - elisionMark(text.length).length;
  const tail = clipEnd(text, Math.floor(room / 3));
  const head = clip(text, room - tail.length);
  const omitted = Array.from(text).length - Array.from(head).length - Array.from(tail).length;
  return head + elisionMark(omitted) + tail;
}

// 카드에서 글을 숨기거나 뒤집는 글자 — 목록이 아니라 부류로 잡는다. 제어 문자 \p{Cc}(줄바꿈·탭·CR·ESC 등), 서식 문자 \p{Cf}
// (양방향 서식·ZWSP·BOM·소프트 하이픈·태그 — ZWJ 만 빼 ZWJ 이모지를 살린다), 줄·문단 구분자 \p{Zl}·\p{Zp}, U+0020 이 아닌 공백
// \p{Zs}(NBSP·U+3000 등), 폭은 있고 글리프가 빈 한글 채움 문자(U+115F·1160·3164·FFA0)와 점자 빈칸(U+2800).
// 줄바꿈이나 빈 글자 수백 개로 꼬리를 인자 상자 밖으로 밀거나 U+202E 로 꼬리를 뒤집어 보이게 할 수 있다(N1·N1′)
const HIDING_CHARS =
  /(?![\u{20}\u{200D}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\u{115F}\u{1160}\u{3164}\u{FFA0}\u{2800}]/gu;
const NAMED_ESCAPES: Record<string, string> = { "\n": "⏎", "\r": "\\r", "\t": "\\t" };

/** 숨기는 글자를 보이게 바꾼다 — 줄바꿈은 ⏎ 로 한 줄에 접고, 나머지는 `\r`·`\t`·`\u{202E}` 꼴 */
export function revealHidden(text: string): string {
  return text.replace(
    HIDING_CHARS,
    (ch) => NAMED_ESCAPES[ch] ?? `\\u{${ch.codePointAt(0)!.toString(16).toUpperCase()}}`,
  );
}

/**
 * 승인 카드에 다 보일 수 없는 명령인가 — 끝이 잘린 채 허락받지 않고 거부한다. 가림을 거쳐 카드에 실릴 글(옵션까지 든 입력 JSON)의 길이로
 * 잰다. 파일의 내용은 재지 않는다 — 평소에도 길고, 잘려도 어느 파일인지는 보인다
 */
export const tooLongToShow = (args: string): boolean => args.length > ARGS_MAX;
/** 활동의 그 줄에 보이는 까닭 — 세 프로그램이 함께 쓴다 */
export const LONG_COMMAND_REASON = "명령이 너무 길어 승인을 요청하지 않고 거부했습니다";
/** 에이전트가 받는 까닭과 다음에 할 일 */
export const LONG_COMMAND_NOTE =
  "Blocked by the dodok runner: the command is too long to show for approval, so no one was asked and it did not run. The limit is 16,000 characters, options included. Split it into shorter commands, or write the long part to a file with your file editing tool and run that file. Do not send the same command again.";

const argsCutMark = (omitted: number): string => ` …(뒤 ${omitted}자 생략)`;

/** 「전체 보기」의 글이 길면 끝을 자르고 표시를 남긴다 */
export function cutArgs(text: string): string {
  if (text.length <= ARGS_MAX) return text;
  const head = clip(text, ARGS_MAX - argsCutMark(text.length).length);
  return head + argsCutMark(Array.from(text).length - Array.from(head).length);
}
