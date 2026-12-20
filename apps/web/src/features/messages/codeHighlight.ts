import type { CodeHighlighterPlugin } from "streamdown";

/** Streamdown 이 그리는 토큰 결과 — 타입을 내보내지 않아 플러그인 서명에서 꺼낸다 */
export type HighlightResult = NonNullable<ReturnType<CodeHighlighterPlugin["highlight"]>>;

/**
 * 칠하는 언어와 별칭 — 에이전트가 채널에 흔히 내는 것만 둔다(웹·서버 코드 ts·tsx·js·html·css, 데이터·설정 json·yaml,
 * 명령 bash, 스크립트·도구 python·go·rust, 질의 sql, 변경분 diff). 문법은 언어마다 따로 지연 로딩하므로 목록에 있어도
 * 쓰이기 전에는 받지 않는다 — 늘릴 때 드는 값은 서비스 워커 사전 저장(문법 조각 크기)뿐이다.
 * 별칭은 shiki 문법이 스스로 선언하는 것(`bundledLanguagesInfo` 의 aliases) 그대로다. 없는 이름은 지금 모양(칠하지 않음)
 */
const LANGUAGES = {
  typescript: ["ts", "cts", "mts"],
  tsx: [],
  javascript: ["js", "cjs", "mjs"],
  json: [],
  shellscript: ["bash", "sh", "shell", "zsh"],
  python: ["py"],
  go: [],
  rust: ["rs"],
  sql: [],
  yaml: ["yml"],
  diff: [],
  html: [],
  css: [],
} as const satisfies Record<string, readonly string[]>;

export type LanguageId = keyof typeof LANGUAGES;

const BY_NAME = new Map<string, LanguageId>(
  Object.entries(LANGUAGES).flatMap(([id, aliases]) =>
    [id, ...aliases].map((name) => [name, id as LanguageId] as const),
  ),
);

/** 펜스의 언어 이름(` ```TS `) → 문법 id. 대소문자·앞뒤 공백은 무시, 모르면 undefined */
export function resolveLanguage(name: string): LanguageId | undefined {
  return BY_NAME.get(name.trim().toLowerCase());
}

/**
 * 지연 로딩되는 쪽(`./codeWorkerClient`) — 정규식이 화면을 붙들지 않게 워커에서 돈다. `wanted` 가 거짓이면 아무도 보지 않는
 * 코드라 건너뛰거나 그만두고 undefined 를 낸다. null 은 칠할 수 없는 코드다(시간이 넘었다)
 */
export interface HighlightEngine {
  loadLanguage(lang: LanguageId): Promise<void>;
  tokens(
    code: string,
    lang: LanguageId,
    wanted: () => boolean,
  ): HighlightResult | Promise<HighlightResult | null | undefined>;
}

/** 밝음·어두움 테마 — Streamdown 이 밝음을 `--sdm-c`, 어두움을 `--shiki-dark` 로 싣고 `dark:` 변형(시스템 설정)으로 고른다 */
export const THEMES: [string, string] = ["github-light", "github-dark"];

/** 한 덩어리(메시지·파일)가 쓰는 몫 */
export type CodeView = { plugin: CodeHighlighterPlugin; close: () => void };

export type CodeHighlighter = CodeHighlighterPlugin & {
  /**
   * 덩어리마다 하나. Streamdown 은 글이 바뀌거나 블록이 사라져도 알려 주지 않으므로, 그때 `close` 로 맡긴 일을 거둔다 —
   * 거두지 않으면 늦게 온 옛 글의 결과가 새 글을 덮고, 사라진 블록이 새 블록을 기다리게 한다.
   * `replacing` 이면 앞 글을 그린 자리다: Streamdown 은 null 을 받으면 앞 글을 그대로 두므로 칠하지 않은 새 글을 낸다
   */
  view(replacing: boolean): CodeView;
};

/**
 * 칠한 결과를 들고 있는 양(칸) — 목록을 오르내리며 다시 나타난 블록이 색 없이 시작하지 않게.
 * 화면에 보이는 블록의 결과는 어차피 React 가 들고 있어, 이것은 지나간 블록의 몫이다
 */
const MAX_HELD = 100_000;

const sizeOf = (result: HighlightResult) => result.tokens.reduce((n, line) => n + line.length + 1, 0);

/** Streamdown 이 칠하기 전에 그리는 것과 같은 모양 */
const unpainted = (code: string): HighlightResult => ({
  bg: "transparent",
  fg: "inherit",
  tokens: code.split("\n").map((content) => [{ content, color: "inherit", htmlStyle: {} }]),
});

/**
 * Streamdown 코드 하이라이터 플러그인. 엔진은 처음으로 칠할 코드 블록이 그려질 때 한 번 불러온다(초기 번들에 shiki 가 없다).
 * - 이미 칠한 글이면 바로 결과를, 아니면 null 을 내고 다 되면 `callback` 으로 넘긴다. 같은 글은 한 번만 칠한다
 * - 모르는 언어·엔진이나 문법 로딩 실패·던지거나 시간이 넘은 토큰화는 null — Streamdown 이 지금 모양(칠하지 않은 줄)을 그대로 둔다
 * - 실패는 페이지 수명 동안 기억한다: 블록마다 다시 받으러 가면 조각이 없는 동안(옛 탭·오프라인) 요청이 블록 수만큼 쌓이고,
 *   시간이 넘은 글을 다시 시키면 그때마다 다른 블록이 기다린다. 로딩 실패의 경고는 엔진·언어마다 한 번
 * 요청의 `themes` 는 보지 않는다 — 엔진은 THEMES 둘만 들고 있다(`getThemes` 가 Streamdown 에 같은 값을 알린다)
 */
export function createCodeHighlighter(loadEngine: () => Promise<HighlightEngine>): CodeHighlighter {
  type Callback = (result: HighlightResult) => void;
  let engine: Promise<HighlightEngine | undefined> | undefined;
  const languages = new Map<LanguageId, Promise<HighlightEngine | undefined>>();
  /** 오래전에 쓴 것부터 */
  const painted = new Map<string, HighlightResult>();
  let held = 0;
  const unpaintable = new Set<string>();
  const waiting = new Map<string, Set<Callback>>();

  const getEngine = () =>
    (engine ??= loadEngine().catch((err: unknown) => {
      console.warn("[dodok] 코드 하이라이트 엔진을 불러오지 못했다 — 코드 블록은 칠하지 않는다", err);
      return undefined;
    }));

  const ensure = (lang: LanguageId) => {
    let p = languages.get(lang);
    if (!p) {
      p = getEngine().then(async (e) => {
        try {
          await e?.loadLanguage(lang);
          return e;
        } catch (err) {
          console.warn(`[dodok] ${lang} 문법을 불러오지 못했다 — 그 언어는 칠하지 않는다`, err);
          return undefined;
        }
      });
      languages.set(lang, p);
    }
    return p;
  };

  const keep = (key: string, result: HighlightResult) => {
    painted.set(key, result);
    held += sizeOf(result);
    for (const [oldest, old] of painted) {
      if (held <= MAX_HELD) break;
      painted.delete(oldest);
      held -= sizeOf(old);
    }
  };

  const paint = async (key: string, code: string, lang: LanguageId, callbacks: Set<Callback>) => {
    let result: HighlightResult | null | undefined;
    try {
      result = await (await ensure(lang))?.tokens(code, lang, () => callbacks.size > 0);
    } catch {
      result = null;
    }
    waiting.delete(key);
    if (result === null) unpaintable.add(key);
    if (!result) return;
    keep(key, result);
    // 같은 긴 코드가 여러 블록에 있을 때 한꺼번에 그리면 화면이 그만큼 멈춘다
    for (const callback of callbacks) {
      callback(result);
      await new Promise((next) => setTimeout(next));
    }
  };

  /** 바로 낼 결과가 없으면 null 을 내고 일을 맡긴다. 맡긴 일을 거두는 함수는 `drops` 에 더한다 */
  const request = (code: string, language: string, callback?: Callback, drops?: Set<() => void>) => {
    const lang = resolveLanguage(language);
    if (!lang) return null;
    const key = `${lang}\n${code}`;
    const known = painted.get(key);
    if (known) {
      painted.delete(key);
      painted.set(key, known);
      return known;
    }
    if (!callback || unpaintable.has(key)) return null;
    let callbacks = waiting.get(key);
    if (!callbacks) {
      waiting.set(key, (callbacks = new Set()));
      void paint(key, code, lang, callbacks);
    }
    callbacks.add(callback);
    drops?.add(() => callbacks.delete(callback));
    return null;
  };

  const plugin: CodeHighlighterPlugin = {
    name: "shiki",
    type: "code-highlighter",
    getSupportedLanguages: () => [...BY_NAME.keys()],
    getThemes: () => THEMES,
    supportsLanguage: (name) => resolveLanguage(name) !== undefined,
    highlight: ({ code, language }, callback) => request(code, language, callback),
  };
  return {
    ...plugin,
    view(replacing) {
      const drops = new Set<() => void>();
      return {
        plugin: {
          ...plugin,
          highlight: ({ code, language }, callback) =>
            request(code, language, callback, drops) ?? (replacing ? unpainted(code) : null),
        },
        close() {
          for (const drop of drops) drop();
          drops.clear();
        },
      };
    },
  };
}

/** 앱이 쓰는 하나 — 워커를 부르는 쪽도 동적 import 라 별도 조각(`hl-`, vite.config.ts)으로 나간다 */
export const codeHighlighter = createCodeHighlighter(() =>
  import("./codeWorkerClient").then((m) => m.createWorkerEngine()),
);
