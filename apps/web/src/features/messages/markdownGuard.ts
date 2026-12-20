/**
 * 꾸미다가 화면을 멈추거나 탭을 죽이는 마크다운을 가린다 — 걸리면 꾸미지 않고 글자 그대로 둔다.
 *
 * 글의 생김새로 어림하지 않고 파서(micromark)가 실제로 하는 일을 센다: 코드 안의 기호나 문단·목록의 경계를 따로
 * 흉내 내면 틀린 만큼 멈추거나 멀쩡한 글이 걸린다. 파서는 Streamdown 안에 있어 remark 플러그인으로 끼어든다
 */

/**
 * 되짚는 일의 상한 — 파서는 닫는 기호(`*` `_` `~` `]`)마다 그 문단의 앞을 되짚어, 한 문단에 쌓인 만큼 제곱으로 느려진다.
 * 100 KiB 의 보통 보고서가 10만~40만, 병든 글은 수천만~수십억이다
 */
const MAX_WORK = 20_000_000;
/** 줄마다, 요소마다 드는 일의 상한 — 100 KiB 의 보통 글은 4천 줄·1만 7천 개 안쪽 */
const MAX_LINES = 10_000;
const MAX_NODES = 20_000;
/** 겹친 깊이 — Chromium 은 인용 1,600 겹에서 탭이 죽었다 */
const MAX_DEPTH = 100;
/** 인용·목록이 시작하는 칸 — 하나가 한 칸 넘게 먹으므로 파서가 이보다 깊이 들어가지 않는다 */
const MAX_COLUMN = 400;

/** 글자 그대로 둘 글이 든 링크의 주소(MarkdownView 가 이 링크를 글로 그린다) — 손으로 쓴 주소와 겹치지 않게 매번 뽑는다 */
export const PLAIN_HREF = `#plain-${crypto.getRandomValues(new Uint32Array(2)).join("")}`;

class TooHeavy extends Error {}

/** mdast 에서 쓰는 만큼만 */
type MdNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  align?: unknown[];
  children?: MdNode[];
  data?: unknown;
};

/** micromark 에서 쓰는 만큼만 */
type Code = number | null;
type State = (code: Code) => unknown;
type Effects = { enter: (type: string) => unknown; consume: (code: Code) => void };
type Context = {
  events: [kind: string, token: { type: string; _tokenizer?: { events: unknown[] } }][];
  now: () => { line: number; column: number; offset: number };
  parser: { lazy: Record<number, boolean> };
};
type Tokenize = (this: Context, effects: Effects, ok: State, nok: State) => State;
type Processor = {
  parser: (text: string, file: unknown) => MdNode;
  data: () => { micromarkExtensions?: unknown[]; fromMarkdownExtensions?: unknown[] };
};

const NEWLINE = /\r\n|\r|\n/g;
const count = (text: string, pattern: RegExp) => {
  let n = 0;
  for (const _ of text.matchAll(pattern)) n++;
  return n;
};

/** remark 플러그인 — 무거운 글이면 나무 대신 글 전체가 든 PLAIN_HREF 링크 하나를 낸다 */
export function remarkGuard(this: unknown): void {
  const processor = this as Processor;
  const parse = processor.parser;
  const watched = new WeakSet<Effects>();
  let installed = false;
  let work = 0;
  let containers = 0;
  let lastContainer = -1;
  let label: { context: Context; at: number } | undefined;

  const spend = (amount: number) => {
    work += amount;
    if (work > MAX_WORK) throw new TooHeavy();
  };

  /** 문단을 다 읽은 뒤 조각난 글자를 잇느라 조각마다 뒤를 당겨 온다 — 되짚는 걸음보다 여덟 배쯤 가볍다 */
  const join = (context: Context) => spend(context.events.length / 8);

  /** 글자를 읽을 때마다 센다 — 닫히지 않은 백틱·태그는 열릴 때마다 문단 끝까지 읽고 되돌아온다 */
  const watch = (context: Context, effects: Effects, inText = true) => {
    if (watched.has(effects)) return;
    watched.add(effects);
    const { consume } = effects;
    let previous: Code = null;
    let repeated = 0;
    effects.consume = (code) => {
      // 한 글자가 되짚는 걸음 하나보다 다섯 배, 문단 밖(인용·목록·가로줄인지 볼 때)이면 스무 배쯤 무겁다. 길게 이어진 같은 기호(`****…`)는 둘씩 풀려 겹치므로 길이만큼 더한다
      repeated = code === previous && (code === 42 || code === 95) ? repeated + 1 : 0;
      previous = code;
      spend((inText ? 5 : 20) + repeated);
      // 줄바꿈은 -5~-3 이다. 인용·목록 표시 없이 이어진 줄은 그때까지의 문단을 되짚는다
      if (code !== null && code < -2) {
        if (inText) join(context);
        else if (context.parser.lazy[context.now().line])
          spend(context.events.at(-1)?.[1]._tokenizer?.events.length ?? 0);
      }
      consume(code);
    };
  };

  // 파서가 그 글자의 본래 규칙보다 먼저 부르는 것들 — 세기만 하고 늘 「아니다」(nok)로 답해 본래 규칙에 넘긴다
  const reading: Tokenize = function (effects, _, nok) {
    watch(this, effects);
    join(this);
    return nok;
  };
  // 낱말의 첫 글자 — 맨 주소인지 보려고, 닫히지 않은 `[` 가 앞에 있으면 거기까지 되짚는다
  const word: Tokenize = function (effects, _, nok) {
    watch(this, effects);
    if (label?.context === this) spend(this.events.length - label.at);
    return nok;
  };
  const openLabel: Tokenize = function (effects, ok, nok) {
    label = { context: this, at: this.events.length };
    return lookingBack.call(this, effects, ok, nok);
  };
  const openImage: Tokenize = function (effects, _, nok) {
    watch(this, effects);
    join(this);
    const opened = { context: this, at: this.events.length };
    return (code) => {
      effects.enter("imageMark");
      effects.consume(code);
      return (next: Code) => {
        if (next === 91) label = opened;
        return nok(next);
      };
    };
  };
  const closeLabel: Tokenize = function (effects, ok, nok) {
    label = undefined;
    return lookingBack.call(this, effects, ok, nok);
  };
  const lookingBack: Tokenize = function (effects, _, nok) {
    watch(this, effects);
    spend(this.events.length);
    return nok;
  };
  const nesting: Tokenize = function (effects, _, nok) {
    watch(this, effects, false);
    const { column, offset } = this.now();
    if (column > MAX_COLUMN) throw new TooHeavy();
    // 목록을 닫을 때 항목마다 앞 항목들을 다시 훑는다. 한 자리에서 두 번 불리기도 한다
    if (offset !== lastContainer) spend(++containers);
    lastContainer = offset;
    return nok;
  };
  // 다른 것 안에 든 각주 정의(`[^`)는 하나마다 백 배쯤 무겁다
  const note: Tokenize = function (effects, ok, nok) {
    const inner = this.now().column > 4;
    nesting.call(this, effects, ok, nok);
    return (code) => {
      effects.enter("labelMarker");
      effects.consume(code);
      return (next: Code) => {
        if (inner && next === 94) spend(100 * containers);
        return nok(next);
      };
    };
  };
  /** 앞 글자를 받는다. 거짓이면 그 자리에서 시작하지 않는다 */
  type Previous = (this: Context, code: Code) => boolean;
  // 코드의 본래 규칙과 같다 — 없으면 닫히지 않은 백틱 줄의 가운데에서 코드가 다시 시작한다
  const notAfterTick: Previous = function (code) {
    return code !== 96 || this.events.at(-1)?.[1].type === "characterEscape";
  };
  const at = (chars: string, construct: { tokenize: Tokenize; previous?: Previous }) =>
    Object.fromEntries(Array.from(chars, (c) => [c.charCodeAt(0), construct]));

  const install = () => {
    const data = processor.data();
    (data.micromarkExtensions ??= []).push({
      text: {
        // previous 가 거짓이면 낱말 가운데에서 글자를 끊지 않는다
        ...at("+-.0123456789", { tokenize: word, previous: () => false }),
        ...at("abcdefghijklmnopqrstuvwxyz", { tokenize: word, previous: () => false }),
        ...at("ABCDEFGHIJKLMNOPQRSTUVWXYZ", { tokenize: word, previous: () => false }),
        ...at("*_~", { tokenize: lookingBack }),
        ...at("[", { tokenize: openLabel }),
        ...at("!", { tokenize: openImage }),
        ...at("]", { tokenize: closeLabel }),
        ...at("`", { tokenize: reading, previous: notAfterTick }),
        ...at("<\\&", { tokenize: reading }),
      },
      document: { ...at(">*+-0123456789", { tokenize: nesting }), ...at("[", { tokenize: note }) },
    });
    // gfm 이 나무에서 메일 주소를 찾기 전에 본다 — 그 정규식도 제곱으로 느려진다
    (data.fromMarkdownExtensions ??= []).unshift({ transforms: [measure] });
  };

  /** 되짚기가 아니라 양과 깊이로 느린 것을 나무에서 잰다 — 깊을 수 있어 재귀로 걷지 않는다 */
  const measure = (root: MdNode) => {
    let nodes = 0;
    let references = 0;
    let longestTarget = 0;
    const rest: [MdNode, number][] = [[root, 0]];
    for (let next = rest.pop(); next; next = rest.pop()) {
      const [node, depth] = next;
      nodes += weigh(node);
      if (depth > MAX_DEPTH || nodes > MAX_NODES) throw new TooHeavy();
      if (node.type === "definition")
        longestTarget = Math.max(longestTarget, (node.url?.length ?? 0) + (node.title?.length ?? 0));
      else if (node.type.endsWith("Reference")) references++;
      for (const child of node.children ?? []) rest.push([child, depth + 1]);
    }
    // 참조마다 주소를 옮겨 적는다
    spend(references * longestTarget);
  };

  /** 그려질 요소의 수(어림) */
  const weigh = ({ type, value = "", align, children }: MdNode): number => {
    if (type === "text") {
      // 메일 주소를 찾는 정규식은 이 덩어리를 기호마다 다시 읽는다
      for (const [run] of value.matchAll(/[-.\w+]{100,}(?:@[-.\w]*)?/g))
        spend(run.length * count(run, /[-._+]/g));
      // 줄바꿈과, 이 뒤에 gfm 이 링크로 바꿀 맨 주소
      return 1 + 2 * count(value, NEWLINE) + 2 * count(value, /https?:\/\/|www\./gi);
    }
    // 코드 블록의 머리·단추와 줄
    if (type === "code") return 15 + count(value, NEWLINE);
    // 첫 줄보다 모자란 칸은 빈칸으로 채워진다
    if (type === "table")
      return (children ?? []).reduce(
        (n, row) => n + Math.max(0, (align?.length ?? 0) - (row.children?.length ?? 0)),
        1,
      );
    if (type === "inlineCode") return 2;
    // 위 첨자의 링크와 각주 끝의 되돌아가기
    if (type === "footnoteReference") return 6;
    return 1;
  };

  processor.parser = (text, file) => {
    if (!installed) {
      // 파서는 나중에 더한 것을 먼저 부른다 — 다른 플러그인이 모두 붙은 뒤인 첫 글에서 더한다
      installed = true;
      install();
    }
    work = 0;
    containers = 0;
    lastContainer = -1;
    try {
      if (count(text, NEWLINE) >= MAX_LINES) throw new TooHeavy();
      return parse(text, file);
    } catch (error) {
      // 파서의 재귀가 스택을 넘으면 RangeError, Firefox 는 InternalError
      const overflowed = error instanceof RangeError || (error as Error).name === "InternalError";
      if (!(error instanceof TooHeavy || overflowed)) throw error;
      const hChildren = [{ type: "text", value: text }];
      return {
        type: "root",
        children: [{ type: "link", url: PLAIN_HREF, children: [], data: { hChildren } }],
      };
    }
  };
}

/** 확정 본문은 통째로 그린다 — Streamdown 은 이때도 블록을 나눠 보고(쓰지는 않는다) 그 나누기가 파서보다 먼저 멈춘다 */
export const wholeText = (markdown: string): string[] => [markdown];

/**
 * 스트리밍 버블에서 Streamdown 이 파서 앞에 돌리는 둘(열린 기호 닫아 주기, 블록 나누기)도 한 문단에 기호가 몰리거나
 * 깊이 겹치면 멈추거나 던진다. 그때는 둘을 건너뛰고 통째로 넘긴다 — 꾸밀지는 그대로 remarkGuard 가 정하므로 넉넉히 거른다
 */
export function isRiskyToSplit(markdown: string): boolean {
  let marks = 0;
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    if (!line.trim()) marks = 0;
    marks += count(line, /[*_~[\]]/g);
    if (marks > 1_000 || (/^[\s>*+\-\d.)]*/.exec(line)?.[0].length ?? 0) > MAX_COLUMN) return true;
  }
  return false;
}
