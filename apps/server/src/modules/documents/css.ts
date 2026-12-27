import { type CSSToken, tokenize, TokenType } from "@csstools/css-tokenizer";

/**
 * 문서의 CSS 에서 바깥으로 나가는 길을 지운다. 정규식이 아니라 CSS 규격의 토크나이저로 읽는다 — `\75rl(` 이나 `@\69mport` 처럼 이스케이프로
 * 적은 것도 이름이 풀려서 온다. 남기는 주소는 `data:` 와 문서 안(`#…`)뿐이다
 */
const DROP_AT = new Set(["import", "charset", "namespace", "document", "-moz-document"]);
/** 글자를 주소로 읽는 함수 */
const LOADERS = new Set([
  "url",
  "src",
  "image",
  "image-set",
  "-webkit-image-set",
  "cross-fade",
  "-webkit-cross-fade",
]);
/** 값을 다른 데서 가져오는 함수 — 위의 함수 안에 있으면 무엇을 읽을지 여기서 알 수 없다 */
const INDIRECT = new Set(["var", "env", "attr", "if", "inherit", "first-valid", "random-item"]);
const DROP_PROPERTY = new Set(["behavior", "-moz-binding"]);

const inert = (address: string): boolean => {
  const v = address.trim();
  return v.startsWith("#") || /^data:(?:image|font|application\/(?:x-)?font)/i.test(v) || v === "data:,";
};

const isFunction = (t: CSSToken): t is Extract<CSSToken, { 0: TokenType.Function }> =>
  t[0] === TokenType.Function;
const nameOf = (t: CSSToken): string =>
  ((t[4] as { value?: unknown } | undefined)?.value as string | undefined)?.toLowerCase?.() ?? "";

export function cleanCss(css: string): { css: string; removed: number } {
  const tokens = tokenize({ css });
  const out: string[] = [];
  let removed = 0;

  /** 여는 괄호 자리에서 짝이 되는 닫는 자리까지. 닫지 않았으면 끝까지 */
  const closing = (from: number): number => {
    let depth = 0;
    for (let i = from; i < tokens.length; i++) {
      const type = tokens[i]![0];
      if (type === TokenType.Function || type === TokenType.OpenParen) depth++;
      else if (type === TokenType.CloseParen && --depth === 0) return i;
    }
    return tokens.length - 1;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const [type, text] = t;
    if (type === TokenType.EOF) break;
    // 주석과 깨진 토큰은 빈칸으로 — 그냥 빼면 앞뒤가 붙어 새 낱말이 된다
    if (type === TokenType.Comment || type === TokenType.CDO || type === TokenType.CDC) {
      out.push(" ");
      continue;
    }
    if (type === TokenType.BadURL || type === TokenType.BadString) {
      removed++;
      out.push(" ");
      continue;
    }
    if (type === TokenType.AtKeyword && DROP_AT.has(nameOf(t))) {
      removed++;
      let depth = 0;
      for (i++; i < tokens.length; i++) {
        const next = tokens[i]![0];
        if (next === TokenType.OpenCurly) depth++;
        else if (next === TokenType.CloseCurly && --depth <= 0) break;
        else if (next === TokenType.Semicolon && depth === 0) break;
      }
      out.push(" ");
      continue;
    }
    if (type === TokenType.URL) {
      if (inert(nameOfRaw(t))) out.push(text);
      else {
        removed++;
        out.push('url("data:,")');
      }
      continue;
    }
    if (
      type === TokenType.Ident &&
      DROP_PROPERTY.has(nameOf(t)) &&
      nextSolid(tokens, i) === TokenType.Colon
    ) {
      removed++;
      out.push("--x");
      continue;
    }
    if (isFunction(t) && LOADERS.has(nameOf(t))) {
      const end = closing(i);
      const inside = tokens.slice(i + 1, end);
      const bad = inside.some(
        (x) =>
          (x[0] === TokenType.String && !inert(nameOfRaw(x))) ||
          (x[0] === TokenType.URL && !inert(nameOfRaw(x))) ||
          x[0] === TokenType.BadURL ||
          x[0] === TokenType.BadString ||
          (isFunction(x) && INDIRECT.has(nameOf(x))),
      );
      // image-set 의 `type("image/png")` 같은 글자도 위에서 걸린다 — 놓치는 것보다 한 장 덜 보이는 쪽이 낫다
      if (bad) {
        removed++;
        out.push('url("data:,")');
        i = end;
      } else out.push(text);
      continue;
    }
    out.push(text);
  }
  // 문서는 이것을 <style> 에 넣는다 — 글자 안의 `</style` 이 요소를 닫지 않게(CSS 에서 `\/` 는 `/` 다)
  return { css: out.join("").replaceAll("</", "<\\/"), removed };
}

function nameOfRaw(t: CSSToken): string {
  return (t[4] as { value?: string } | undefined)?.value ?? "";
}
function nextSolid(tokens: CSSToken[], at: number): TokenType | undefined {
  for (let i = at + 1; i < tokens.length; i++) {
    const type = tokens[i]![0];
    if (type !== TokenType.Whitespace && type !== TokenType.Comment) return type;
  }
  return undefined;
}
