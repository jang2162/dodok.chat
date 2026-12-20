import type { CodeHighlighterPlugin } from "streamdown";

/** Streamdown 이 그리는 토큰 결과 — 타입을 내보내지 않아 플러그인 서명에서 꺼낸다 */
type HighlightResult = NonNullable<ReturnType<CodeHighlighterPlugin["highlight"]>>;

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

/** 칠한 조각 — `grammarState` 는 다음 조각이 이어받을 문법의 상태 */
export type Painted = HighlightResult & { grammarState?: unknown };

/** 지연 로딩되는 쪽(`./shikiEngine`) — 문법을 불러 두고, 불러 둔 문법으로 동기 토큰화한다 */
export interface HighlightEngine {
  loadLanguage(lang: LanguageId): Promise<void>;
  /** 한 줄(긴 줄이면 그 조각)을 칠한다. `after` 는 바로 앞 조각의 결과 — 줄을 넘는 문자열·주석을 잇는다 */
  tokens(code: string, lang: LanguageId, after?: Painted): Painted;
}

/**
 * 한 번에 칠하는 길이. 문법의 정규식은 한 번 찾을 때마다 줄 끝까지 읽어 줄이 길수록 제곱보다 빠르게 느려진다 —
 * 한 줄 100 KB 의 셸 글은 한 번 찾는 데 65초가 걸렸고, 엔진의 시간 제한은 찾는 도중에는 듣지 않는다
 */
const MAX_PIECE = 500;
/** 화면을 붙들고 이어 칠하는 시간 — 남은 것은 다음 차례로 미룬다 */
const SLICE_MS = 50;
/**
 * 코드 블록 하나에 쓰는 시간과 칸(<span>)의 상한 — 닿으면 나머지는 칠하지 않고 글자만 둔다.
 * 100 KB 의 보통 코드는 4초·2만 칸쯤까지고(압축된 한 줄 js 가 가장 많다) 병든 코드는 수십 초다
 */
const MAX_MS = 10_000;
const MAX_TOKENS = 22_000;

/** 긴 줄을 끊을 자리 — 되도록 낱말이나 문자열의 가운데가 아닌 쉼표·세미콜론·괄호 뒤 */
function pieceEnd(line: string): number {
  if (line.length <= MAX_PIECE) return line.length;
  const tail = /[,;{}\s][^,;{}\s]*$/.exec(line.slice(MAX_PIECE / 2, MAX_PIECE));
  return tail ? MAX_PIECE / 2 + tail.index + 1 : MAX_PIECE;
}

/** 조각 하나를 칠할 때마다 멈춰 선다 — 부르는 쪽이 시간을 보고 이어 간다. 던지면 거기까지만 칠한다 */
function* paint(
  engine: HighlightEngine,
  code: string,
  lang: LanguageId,
): Generator<void, HighlightResult | null, void> {
  const lines: HighlightResult["tokens"] = [];
  let last: Painted | undefined;
  let spent = 0;
  let count = 0;
  let stopped = false;
  for (const line of code.split(/\r?\n/)) {
    const tokens: HighlightResult["tokens"][number] = [];
    for (let rest = line; rest;) {
      if (stopped) {
        tokens.push({ content: rest });
        break;
      }
      const piece = rest.slice(0, pieceEnd(rest));
      const started = performance.now();
      try {
        last = engine.tokens(piece, lang, last);
      } catch {
        stopped = true;
        continue;
      }
      for (const token of last.tokens[0] ?? []) tokens.push(token);
      rest = rest.slice(piece.length);
      count += last.tokens[0]?.length ?? 0;
      spent += performance.now() - started;
      stopped = spent > MAX_MS || count > MAX_TOKENS;
      yield;
    }
    lines.push(tokens);
  }
  if (!last) return null;
  return code.length <= MAX_PIECE && lines.length === 1 ? last : { ...last, tokens: lines };
}

/** 밝음·어두움 테마 — Streamdown 이 밝음을 `--sdm-c`, 어두움을 `--shiki-dark` 로 싣고 `dark:` 변형(시스템 설정)으로 고른다 */
export const THEMES: [string, string] = ["github-light", "github-dark"];

/**
 * Streamdown 코드 하이라이터 플러그인. 엔진은 처음으로 칠할 코드 블록이 그려질 때 한 번 불러온다(초기 번들에 shiki 가 없다).
 * - 준비 전이면 null 을 내고, 준비되면 `callback` 으로 결과를 넘긴다. 준비 뒤에는 바로 결과를 낸다
 * - 오래 걸리는 코드는 null 을 내고 SLICE_MS 씩 나눠 칠한 뒤 `callback` 으로 넘긴다. 한 화면의 블록들은 한 줄로 서서
 *   그 시간을 나눠 쓴다 — 블록마다 따로 쓰면 작은 블록 여럿이 화면을 멈춘다
 * - 모르는 언어·엔진이나 문법 로딩 실패·첫 줄부터 던진 토큰화는 null — Streamdown 이 지금 모양(칠하지 않은 줄)을 그대로 둔다
 * - 실패는 페이지 수명 동안 기억한다: 블록마다 다시 받으러 가면 조각이 없는 동안(옛 탭·오프라인) 요청이 블록 수만큼 쌓인다.
 *   경고는 엔진·언어마다 한 번
 * 요청의 `themes` 는 보지 않는다 — 엔진은 THEMES 둘만 들고 있다(`getThemes` 가 Streamdown 에 같은 값을 알린다)
 */
export function createCodeHighlighter(loadEngine: () => Promise<HighlightEngine>): CodeHighlighterPlugin {
  let engine: Promise<HighlightEngine | undefined> | undefined;
  let ready: HighlightEngine | undefined;
  const languages = new Map<LanguageId, Promise<boolean>>();
  const loaded = new Set<LanguageId>();

  const getEngine = () =>
    (engine ??= loadEngine().then(
      (e) => (ready = e),
      (err: unknown) => {
        console.warn("[dodok] 코드 하이라이트 엔진을 불러오지 못했다 — 코드 블록은 칠하지 않는다", err);
        return undefined;
      },
    ));

  const ensure = (lang: LanguageId) => {
    let p = languages.get(lang);
    if (!p) {
      p = getEngine().then(async (e) => {
        if (!e) return false;
        try {
          await e.loadLanguage(lang);
          loaded.add(lang);
          return true;
        } catch (err) {
          console.warn(`[dodok] ${lang} 문법을 불러오지 못했다 — 그 언어는 칠하지 않는다`, err);
          return false;
        }
      });
      languages.set(lang, p);
    }
    return p;
  };

  type Job = { work: ReturnType<typeof paint>; done: (result: HighlightResult | null) => void };
  const queue: Job[] = [];
  let left = SLICE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** 이번 차례에 남은 시간만큼 칠한다. 다 칠했으면 true */
  const advance = ({ work, done }: Job): boolean => {
    const started = performance.now();
    let step = work.next();
    while (!step.done && performance.now() - started < left) step = work.next();
    left -= performance.now() - started;
    if (step.done) done(step.value);
    return step.done === true;
  };

  /** 브라우저에 화면을 한 번 돌려준 뒤 새 차례를 연다 */
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      left = SLICE_MS;
      while (queue[0] && left > 0 && advance(queue[0])) queue.shift();
      if (queue.length > 0) schedule();
    });
  };

  const tokens = (code: string, lang: LanguageId, callback?: (result: HighlightResult) => void) => {
    if (!ready) return null;
    let now: HighlightResult | null = null;
    const job: Job = { work: paint(ready, code, lang), done: (result) => (now = result) };
    schedule();
    if (queue.length === 0 && left > 0 && advance(job)) return now;
    job.done = (result) => result && callback?.(result);
    queue.push(job);
    return null;
  };

  return {
    name: "shiki",
    type: "code-highlighter",
    getSupportedLanguages: () => [...BY_NAME.keys()],
    getThemes: () => THEMES,
    supportsLanguage: (name) => resolveLanguage(name) !== undefined,
    highlight({ code, language }, callback) {
      const lang = resolveLanguage(language);
      if (!lang) return null;
      if (loaded.has(lang)) return tokens(code, lang, callback);
      void ensure(lang).then((ok) => {
        const result = ok ? tokens(code, lang, callback) : null;
        if (result) callback?.(result);
      });
      return null;
    },
  };
}

/** 앱이 쓰는 하나 — 엔진 모듈은 동적 import 라 별도 조각으로 나간다 */
export const codeHighlighter = createCodeHighlighter(() =>
  import("./shikiEngine").then((m) => m.createShikiEngine()),
);
