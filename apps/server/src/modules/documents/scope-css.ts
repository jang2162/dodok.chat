import { stringify, type CSSToken, tokenize, TokenType } from "@csstools/css-tokenizer";

/** shadow DOM 안에는 `<html>` 과 `<body>` 를 둘 수 없다 — 그 자리의 이름. 정리가 모르는 요소를 벗기므로 문서가 흉내 낼 수 없다 */
export const SCOPED = { html: "dodok-html", body: "dodok-body" } as const;

/** 선택자의 `html`, `:root`, `body` 를 shadow DOM 안의 자리로 옮긴다 — 문서의 바탕과 색 변수가 그대로 듣게. 안전과는 무관하다 */
export function scopeCss(css: string): string {
  const out: CSSToken[] = [];
  let from = 0; // 이번 규칙의 앞부분이 시작한 자리
  const selector = (): void => {
    const first = out.slice(from).find((t) => t[0] !== TokenType.Whitespace);
    if (!first || first[0] === TokenType.AtKeyword) return;
    let brackets = 0;
    for (let i = from; i < out.length; i++) {
      const t = out[i]!;
      if (t[0] === TokenType.OpenSquare) brackets++;
      if (t[0] === TokenType.CloseSquare) brackets--;
      if (t[0] !== TokenType.Ident || brackets > 0) continue;
      const name = t[4].value.toLowerCase();
      const before = out[i - 1];
      if (name === "root" && before?.[0] === TokenType.Colon) {
        out[i - 1] = [TokenType.Whitespace, "", before[2], before[3], undefined];
        out[i] = [TokenType.Ident, SCOPED.html, t[2], t[3], { value: SCOPED.html }];
      } else if (
        (name === "html" || name === "body") &&
        before?.[0] !== TokenType.Colon &&
        !(before?.[0] === TokenType.Delim && before[1] === ".")
      )
        out[i] = [TokenType.Ident, SCOPED[name], t[2], t[3], { value: SCOPED[name] }];
    }
  };
  for (const t of tokenize({ css })) {
    if (t[0] === TokenType.EOF) break;
    if (t[0] === TokenType.OpenCurly) selector();
    out.push(t);
    if (t[0] === TokenType.OpenCurly || t[0] === TokenType.CloseCurly || t[0] === TokenType.Semicolon)
      from = out.length;
  }
  return stringify(...out);
}
