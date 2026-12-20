import { createHighlighterCore, type GrammarState, type LanguageInput } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import githubDark from "shiki/themes/github-dark.mjs";
import githubLight from "shiki/themes/github-light.mjs";
import type { HighlightResult, LanguageId } from "./codeHighlight";

/**
 * 코드 하이라이트 엔진 — 워커(`codeWorker.ts`) 안에서만 돈다. 문법의 정규식은 짧은 코드에서도 끝나지 않을 수 있다.
 * 정규식은 JS 엔진(RegExp) — oniguruma WASM 을 쓰지 않아 CSP 에 `wasm-unsafe-eval` 이 필요 없다.
 * `forgiving` 은 JS 로 못 옮기는 패턴 하나 때문에 문법 전체가 던지지 않고 그 패턴만 건너뛰게 한다
 */

/** 문법마다 따로 동적 import — 쓰인 언어의 문법만 받는다. 키는 codeHighlight.ts 의 LANGUAGES 와 같아야 한다(타입이 건다) */
const GRAMMARS: Record<LanguageId, () => Promise<{ default: LanguageInput }>> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
};

/**
 * 이보다 긴 줄은 PIECE 자 남짓으로 나눠 칠한다. 문법의 정규식은 한 번 찾을 때마다 줄 끝까지 읽어 줄이 길수록 제곱보다
 * 빠르게 느려진다 — 압축된 한 줄 js 100 KB 를 통째로 주면 몇 분이고, 150자씩이면 500자씩보다 두세 배 빠르다
 */
const MAX_LINE = 500;
const PIECE = 150;
/** 띄어쓰기 없는 문자열(base64)은 읽는 시간이 길이의 제곱이다(8천 자에 3초) — 이보다 길면 색이 틀려도 끊는다 */
const MAX_SOLID = 2_000;
/** 코드 하나의 칸(<span>) 상한 — 닿으면 나머지는 칠하지 않고 글자만 둔다. 한꺼번에 화면에 넣는 시간을 정한다 */
const MAX_TOKENS = 15_000;

type Line = HighlightResult["tokens"][number];
type Style = Record<string, string>;

/** 긴 줄의 앞 `length` 자 남짓 — 되도록 낱말 가운데가 아닌 세미콜론·괄호·쉼표·빈칸 뒤에서 끊는다 */
function head(line: string, length: number): string {
  if (line.length <= Math.max(length, MAX_LINE)) return line;
  const from = length / 2;
  const tail = line.slice(from, length);
  const at = (/[;{}][^;{}]*$/.exec(tail) ?? /[,\s][^,\s]*$/.exec(tail))?.index;
  return line.slice(0, at === undefined ? length : from + at + 1);
}

export interface ShikiEngine {
  loadLanguage(lang: LanguageId): Promise<void>;
  /** `ms` 가 지나면 나머지는 칠하지 않고 글자만 둔다 — 한 번 찾는 데 오래 걸리는 정규식은 그래도 멈추지 않는다 */
  paint(code: string, lang: LanguageId, ms: number): HighlightResult;
}

export async function createShikiEngine(): Promise<ShikiEngine> {
  const highlighter = await createHighlighterCore({
    themes: [githubLight, githubDark],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });

  /** 줄(긴 줄이면 그 조각) 하나 — `after` 는 앞 조각이 남긴 문법의 상태라 줄을 넘는 문자열·주석이 이어진다 */
  const read = (piece: string, lang: LanguageId, after: GrammarState | undefined) => {
    const { tokens, fg, grammarState } = highlighter.codeToTokens(piece, {
      lang,
      themes: { light: "github-light", dark: "github-dark" },
      tokenizeTimeLimit: 0,
      grammarState: after,
    });
    const line = tokens[0] ?? [];
    // 끊은 자리에서 한 줄짜리 주석·문자열은 끝난 것으로 읽힌다. 그 안이면 마지막 글자가 테마의 바탕 글자색이 아니다
    const color = String((line.at(-1)?.htmlStyle as Style | undefined)?.color).toLowerCase();
    const inCode = fg?.toLowerCase().startsWith(color) ?? false;
    return { line, fg, inCode, state: grammarState };
  };

  return {
    async loadLanguage(lang) {
      await highlighter.loadLanguage((await GRAMMARS[lang]()).default);
    },
    paint(code, lang, ms) {
      const started = performance.now();
      const styles = new Map<string, Style>();
      const lines: Line[] = [];
      let state: GrammarState | undefined;
      let fg: string | undefined;
      let count = 0;
      for (const text of code.split(/\r?\n/)) {
        const line: Line = [];
        for (let rest = text; rest;) {
          if (count > MAX_TOKENS || performance.now() - started > ms) {
            line.push({ content: rest });
            break;
          }
          let length = PIECE;
          let piece = head(rest, length);
          let next = read(piece, lang, state);
          // 끊은 자리가 주석·문자열 안이면 더 길게 다시 읽는다
          while (
            piece.length < rest.length &&
            !next.inCode &&
            (length < MAX_SOLID || /[;{},\s]$/.test(piece))
          ) {
            length *= 2;
            piece = head(rest, length);
            next = read(piece, lang, state);
          }
          const before = line.length;
          for (const token of next.line) add(line, token.content, (token.htmlStyle ?? {}) as Style, styles);
          count += line.length - before;
          rest = rest.slice(piece.length);
          ({ state, fg } = next);
        }
        lines.push(line);
      }
      // 바탕은 앱 토큰(코드 블록 틀) 그대로 — 테마 바탕(`bg`·`rootStyle` 의 --shiki-dark-bg)은 넘기지 않는다
      return { tokens: lines, fg, bg: "transparent" };
    },
  };
}

/**
 * 조각을 줄에 더한다. 색이 같거나 빈칸뿐인 이웃은 한 칸으로 잇는다 — 화면에 넣는 시간은 칸의 수가 정한다.
 * 같은 모양은 객체 하나를 함께 써 워커에서 넘기는 양을 줄인다
 */
function add(line: Line, content: string, style: Style, styles: Map<string, Style>): void {
  const key = JSON.stringify(style);
  const shared = styles.get(key) ?? style;
  styles.set(key, shared);
  const last = line.at(-1);
  const joins = (a: Style, blank: string) => !blank.trim() && !a["text-decoration"];
  if (last && (last.htmlStyle === shared || joins(last.htmlStyle as Style, content))) last.content += content;
  else if (last && joins(shared, last.content)) {
    last.content += content;
    last.htmlStyle = shared;
  } else line.push({ content, htmlStyle: shared });
}
