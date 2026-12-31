import { marked } from "marked";

/** 코드(그대로 둔다), 주소를 감싼 `<…>`(링크로 남긴다), 태그의 시작 */
const CODE_OR_TAG = /(`+)(?!`)[^]*?[^`]\1(?!`)|<(?:https?:\/\/|mailto:)[^\s<>]*>|<(?=[a-z/!?])/gi;
const escapeTags = (text: string): string => text.replace(CODE_OR_TAG, (m) => (m === "<" ? "&lt;" : m));
/** 이어진 두 줄 사이 — 메시지에서는 줄바꿈이고, 마크다운에서는 빈칸이다 */
const SOFT_BREAK = /([^\s\\])[ \t]*\n(?=[ \t]*\S)/g;

/**
 * 메시지의 글을 문서의 마크다운으로. 보이던 모양을 지킨다 — 메시지는 한 번의 줄바꿈을 그대로 보이고, HTML 을 글자로 보인다(웹
 * MarkdownView). 문서의 마크다운은 반대다
 */
export function messageSource(text: string): string {
  return marked
    .lexer(text, { gfm: true })
    .map((token) => {
      if (token.type === "code" || token.type === "space") return token.raw;
      if (token.type === "table" || token.type === "heading" || token.type === "hr")
        return escapeTags(token.raw);
      // 목록과 인용 안의 코드 울타리는 줄 끝에 빈칸을 더하지 않는다 — 코드의 글자가 바뀐다
      const escaped = /^[ \t>]*(?:[-*+]|\d+[.)])?[ \t]*(?:```|~~~)/m.test(token.raw)
        ? token.raw
        : escapeTags(token.raw).replace(SOFT_BREAK, "$1  \n");
      return escaped;
    })
    .join("");
}

/** 제목이 없는 글의 이름 — 첫 줄에서 마크다운의 표시를 걷은 것 */
export function messageTitle(text: string): string {
  const line = text.split("\n").find((l) => /[\p{L}\p{N}]/u.test(l)) ?? "";
  const plain = line
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[\s>#*+-]+|^\s*\d+[.)]\s+/g, "")
    .replace(/[*_`]+|~~/g, "")
    .trim();
  const chars = Array.from(plain);
  return chars.length > 60 ? `${chars.slice(0, 59).join("")}…` : plain;
}
