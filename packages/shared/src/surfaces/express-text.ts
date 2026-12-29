/** Express 의 글자와 주석(규격 `Express.g4` 의 토큰 순서 그대로) */
export const EXPRESS_LITERALS =
  /[rR]"""[\s\S]*?"""|"""(?:\\[\s\S]|[^\\])*?"""|[rR]"[^\r\n"]*"|"(?:\\[\s\S]|[^\\"])*"|\/\*[\s\S]*?\*\/|(?:#|\/\/)[^\r\n]*/g;

/**
 * Express 글의 따옴표 안에만 `fn` 을 건다. 주석은 비운다. 글 전체에 걸면 호스트 경로를 가리는 규칙이 데이터 경로 `$/done` 도 지운다
 */
export const mapExpressStrings = (code: string, fn: (text: string) => string): string =>
  code.replace(EXPRESS_LITERALS, (s) => (/^(?:[rR]?")/.test(s) ? fn(s) : s.replace(/[^\n]/g, " ")));
