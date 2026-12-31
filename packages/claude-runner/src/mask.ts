import { readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { EXPRESS_LITERALS, SURFACE_LIMITS } from "@dodok/shared";

// 호스트 경로 원문은 run.event·run.final·오류 문구에 싣지 않는다(러너 계획 Global Constraints) — 작업 디렉터리 안은
// 상대 경로로, 밖은 표지로 바꾼다. 도구 인자·결과·오류 문구·모델 답 글(델타·최종 답)·승인 요약·post 글에 쓴다.
// 에이전트의 「작업 디렉터리 밖 접근 허용」을 켠 런은 밖 경로를 그대로 낸다(showOutside) — 사람이 어느 파일인지 보고 승인하고,
// 답에 적힌 명령을 그대로 쓸 수 있어야 한다.
// 보지 않는 것: Windows 경로(`C:\…`), 작업 디렉터리 밖 경로 안의 공백 뒤 꼬리(`/a/My Docs/x` → `<밖> Docs/x`,
// `/a/내 문서/x` → `<밖> 문서/x` — 경로 키 값은 통째로 본다), 상대 경로(`../../etc/passwd`), 낱말 바로 뒤 경로(`-I/a/include`), 호스트가 붙은
// URL(`file://localhost/…`·`vscode://file/…`), 명령 치환 바로 뒤(`$(id -u)/…` — 서비스 이름 같은 경로 아닌 것이 온다),
// 이 컴퓨터의 최상위 폴더로 시작하지 않는 것(`/api/v1/users`·`/없는폴더/x` — 웹 주소의 경로이거나 여기에 있는 경로가 아니다)

export const OUTSIDE_WORKDIR = "<작업 디렉터리 밖>";
/** 이 대화에서 받은 첨부의 자리 — 활동에서 어느 파일을 읽었는지 보인다 */
export const FILES_LABEL = "첨부 파일";

/** 작업 디렉터리의 설정 경로와 realpath(다를 수 있다 — macOS /tmp → /private/tmp) */
export function workdirRoots(workdir: string): string[] {
  try {
    return [workdir, realpathSync(workdir)];
  } catch {
    return [workdir];
  }
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 경로가 시작될 수 있는 자리. 앞 글자가 낱말·`/`·`.`(./ ../)·`~`·`-`·`\` 이면 시작이 아니다. 예외 셋 —
// JSON 원문의 `\n`·`\t`·`\r` 바로 뒤(도구 인자는 JSON 원문이라 줄바꿈이 백슬래시+글자다), `file://` 바로 뒤,
// `:` 바로 뒤(`ENOENT:/…`)는 시작이다. 단 `://` 는 URL 이라 시작이 아니다. 셸의 `$(…)`·`${…}` 바로 뒤도 시작이 아니다 — 앞 값에
// 이어진 글이다. 다른 `)`·`}` 뒤는 시작으로 본다(`(참고)/etc/…`)
const AFTER_SUBSTITUTION = String.raw`(?<!\$\([^()\n]{0,200}\)|\$\{[^{}\n]{0,200}\})`;
const PATH_START = String.raw`(?:(?<=\\[ntr])|(?<=\bfile://)|(?<=:)(?!//)|(?<![\w:/.~\\-])${AFTER_SUBSTITUTION})`;
// 백슬래시에서 끊는다 — JSON 원문의 `\n` 을 경로의 일부로 삼키지 않게
const STOP = String.raw`\s"'\x60,;)\]}<>|\\`;
const PATH_PIECE = new RegExp(String.raw`~?/[^${STOP}]+`, "g");

// 앞 글에 이어진 `/` — 「단면/양면」·`(a+b)/c`·`src/**/*.ts`·`"$DIR"/x`. 경로일 때도 있어(「경로는/Users/…」) 뒤를 보고 정한다.
// ASCII 낱말 뒤는 PATH_START 가 이미 뺀다
const JOINED = String.raw`(?<=(?![\x00-\x7F])[\p{L}\p{M}\p{N}」』”’）】]|[\])}%$+#]|[\p{L}\p{M}\p{N}_/.)\]}\-]\*{1,3}|(?:\w{3}|[})])["'])`;

// 자리만 보면 경로 같지만 명령과 코드에 흔한 것 — 가리면 승인 카드의 명령이 실제와 달라 보인다
const CLOSING_TAG = String.raw`(?<=<)/[A-Za-z][\w:.\-]*>`;
// 최상위 폴더를 읽지 못했을 때만 본다 — 읽었으면 이름이 가른다
const NOT_PATH = [
  CLOSING_TAG,
  // 주석과 글롭 `/*`·`/**`·`/*x*/` — 뒤에 `/` 로 더 이어지면(`/*/mina/x`) 경로다
  String.raw`/\*[^\s/]*(?:/(?=[${STOP}]|$)|(?=[${STOP}]|$))`,
  // cron 의 `*/5`
  String.raw`(?<=\*)/\d+(?=[${STOP}]|$)`,
  // 정규식과 sed·awk 의 `/foo/g` — 줄바꿈 이스케이프는 JSON 원문의 줄 끝일 수 있어 뺀다
  String.raw`/(?:\\[^\sntr]|[^\s/\\"'\x60])+/[dgimsuvyp]{0,8}(?=[${STOP}.:{]|$)`,
].join("|");

// 다른 컴퓨터(컨테이너·ssh)의 경로도 글에 오므로 이 컴퓨터에 없는 이름도 둔다
const COMMON_TOP_LEVEL =
  "Applications Library Network System Users Volumes bin boot cores data dev etc home lib lib64 media mnt nix opt private proc root run sbin snap srv sys tmp usr var workspace workspaces".split(
    " ",
  );

/**
 * 이 컴퓨터의 최상위 폴더 — 여기에 실제로 있는 경로는 모두 이 가운데 하나로 시작한다. 켜 둔 사이에 디스크를 붙일 수 있어 부를 때마다
 * 읽는다. 읽지 못하면 null 이고, 그때는 자리만 보고 모두 가린다
 */
function readTopLevel(): readonly string[] | null {
  try {
    return readdirSync("/");
  } catch {
    return null;
  }
}

/** 대소문자를 가리지 않는 정규식 조각 — macOS 는 `/users/me` 로도 같은 파일을 연다 */
const anyCase = (s: string) =>
  escapeRegExp(s).replace(/[a-z]/gi, (c) => `[${c.toUpperCase()}${c.toLowerCase()}]`);
const anyOf = (names: Iterable<string>) => `(?:${[...new Set(names)].map(anyCase).join("|")})`;
/** 최상위 폴더 이름의 끝 — `/etc에`·`/tmp.` 는 그 이름이고 `/etc-old`·`/etc.d` 는 아니다 */
const NAME_END = String.raw`(?![\w\-]|\.\w)`;

/**
 * 밖 경로를 표지로 바꾸는 함수. 도구 결과는 자르기 전에 지나므로 글 길이에 비례해야 한다 — 시작 자리마다 뒤를 끝까지 훑는 규칙을 정규식에
 * 넣지 않는다(`(/` 를 되풀이한 파일 하나로 러너가 멈춘다)
 */
function outsideMasker(
  known: readonly string[],
  machine: readonly string[] | null,
  homes: readonly string[],
): (text: string) => string {
  const names = [...known, ...(machine ?? [])].flatMap((n) => [n.normalize("NFC"), n.normalize("NFD")]);
  // 경로는 STOP 에서 끊긴다 — 이름에 공백 같은 것이 든 폴더(`/My Disk`)는 그 앞까지만 보고 정한다
  const cut = names.flatMap((n) => {
    const head = n.split(new RegExp(`[${STOP}]`))[0] ?? "";
    return head === n || head === "" ? [] : [head];
  });
  const top = [
    // 이름만 있는 것(「개발/dev 서버」)은 앞 글에 이어졌으면 경로로 보지 않는다 — 가릴 내용이 없다
    // `/./tmp/x` 는 `/tmp/x` 다
    String.raw`(?:/+\.(?=/))*/+${anyOf(names)}/+[^${STOP}/]`,
    ...(cut.length > 0 ? [`/+${anyOf(cut)}${NAME_END}`] : []),
  ].join("|");
  // 앞 글에 이어지지 않은 `/` — 이름 하나뿐이어도(`/etc`), `/../Users/x`·`/Us*/x` 처럼 돌려 써도 경로다. 그 밖의 이름은 웹 주소의
  // 경로(`/api/v1/users`)이거나 이 컴퓨터에 없는 것이다
  const alone =
    machine === null
      ? `(?!${NOT_PATH})`
      : String.raw`(?!${CLOSING_TAG})(?=/${anyOf([...names, ".", ".."])}${NAME_END}|/(?=[\w.\-]*[*?])[\w.\-*?]+/+[^${STOP}/])`;
  // 경로 안의 괄호·따옴표 뒤로 이어지는 꼬리(`/a/[id]/b`·`"/a"/b`)까지 한 번에 잡는다 — 따로 보면 앞 글에 이어진 `/` 로 보인다
  const tail = String.raw`(?:(?:["'\x60]|[,)\]}](?:[^\s/"'\x60;<>|\\]*[)\]}])?)/[^${STOP}]+)*`;
  const body = `~?/[^${STOP}]+${tail}`;
  const plain = new RegExp(`${PATH_START}(?:(?=${top})|(?=~/)|(?!${JOINED}|//)${alone})${body}`, "gu");
  if (machine === null) return (text) => text.replace(plain, hide);

  // 웹 주소의 경로에 이 컴퓨터의 경로가 통째로 든 것(`/@fs/Users/mina/x`·`/files//etc/x`)도 가린다. 든 자리와 끊는 글자를 한 번씩만 훑고,
  // 시작 자리에서 다음 끊는 글자보다 먼저 든 자리가 있는지 본다
  const start = new RegExp(`${PATH_START}(?!${JOINED}|//)(?!${CLOSING_TAG})(?=/)`, "gu");
  const real = new RegExp(
    `(?=${homes.map(escapeRegExp).join("|")}|/Users/[^${STOP}/]+/|(?<!/)//+${anyOf(names)}/)`,
    "gu",
  );
  const bodyAt = new RegExp(body, "yu");
  const wrapping = (text: string): number[] => {
    const inner = cursor(text, real);
    if (inner(0) === Infinity) return [];
    const breaks = cursor(text, /[\s"'\x60,;<>|\\]/g);
    return Array.from(text.matchAll(start), (m) => m.index).filter((at) => inner(at) < breaks(at));
  };
  return (text) => {
    const starts = wrapping(text);
    if (starts.length === 0) return text.replace(plain, hide);
    let out = "";
    let end = 0;
    const take = (m: RegExpExecArray) => {
      out += text.slice(end, m.index) + hide(m[0]);
      end = m.index + m[0].length;
    };
    const next = () => {
      plain.lastIndex = end;
      return plain.exec(text);
    };
    let found = next();
    for (const at of starts) {
      for (; found && found.index < at; found = next()) {
        if (found.index >= end) take(found);
      }
      if (at < end) continue;
      bodyAt.lastIndex = at;
      const m = bodyAt.exec(text);
      if (m) take(m);
    }
    for (; found; found = next()) if (found.index >= end) take(found);
    return out + text.slice(end);
  };
}

/**
 * 어느 컴퓨터에나 있는 장치 — 사람의 정보가 없고, 가리면 허락하는 명령이 실제와 달라 보인다(`2>/dev/null`). 잡은 경로가 이 이름 하나일
 * 때만이다. 뒤에 무엇이든 이어지면(`/dev/null/../Users/x`) 가린다
 */
const DEVICE = /^\/dev\/(?:null|zero|stdin|stdout|stderr|tty|random|urandom|fd\/\d+)$/;

const hide = (path: string) => (DEVICE.test(path) ? path : path.replace(PATH_PIECE, OUTSIDE_WORKDIR));

/** `at` 부터 처음 맞는 자리(없으면 Infinity). `at` 은 커지기만 해야 한다 — 글을 한 번만 훑는다 */
function cursor(text: string, pattern: RegExp): (at: number) => number {
  const found = text.matchAll(pattern);
  let index = -1;
  return (at) => {
    while (index < at) index = found.next().value?.index ?? Infinity;
    return index;
  };
}

// 글 끝에 걸린 명령 치환 — 아직 안 닫혔거나, 닫혔지만 붙은 낱말이 끝나지 않았다
const OPEN_SUBSTITUTION = /^\$\([^()\n]{0,200}(?:\)\S*)?$/;
// 도구 인자에서 값 전체가 경로인 키 — 공백이 든 경로도 통째로 가린다(Read·Write·Edit·NotebookEdit·Glob·Grep)
const PATH_KEY = /(?:^|_)path$|^(?:cwd|dir|directory)$/;

// 카드 도구(`show_ui`·`update_ui`)의 글이 담기는 키. 따옴표 밖의 `$/users/0` 은 호스트 경로가 아니라 카드의 데이터 경로다
const CARD_KEY = "ui";
const DATA_PATH = new RegExp(String.raw`(\$(?:/[^/=${STOP}]+)+)`);

export type PathMasker = {
  (text: string): string;
  /** 도구 인자(JSON 원문) — 파싱되면 값 안 문자열을 재귀로 가리고 다시 stringify, 안 되면(잘린 JSON) 원문 가림 */
  json(text: string): string;
  /** JSON.stringify 하기 전의 값 — stringify 뒤에는 줄바꿈이 `\n` 이 되어 가림이 어긋날 수 있다 */
  value(v: unknown): unknown;
  /** 값 전체가 경로 하나인 글(공백이 있어도) — 안이면 상대 경로, 밖이면 표지 */
  path(p: string): string;
  /**
   * 스트리밍 글에서 지금 가려 내보내도 되는 길이. 가림 규칙의 경로는 공백을 품지 않으므로 마지막 공백까지는 안전하고,
   * 그 뒤 꼬리는 다음 조각과 이어질 경로의 앞부분일 수 있어 쥔다. 공백이 든 작업 디렉터리의 앞부분으로 끝나면 그 앞까지.
   * 명령 치환(`$(id -u)/x`)은 공백을 품으므로 그것이 든 낱말의 앞까지 — 나눠 가리면 뒤 조각의 `/x` 가 경로로 보인다
   */
  safeCut(text: string): number;
};

export const NO_MASK: PathMasker = Object.assign((text: string) => text, {
  json: (text: string) => text,
  value: (v: unknown) => v,
  path: (p: string) => p,
  safeCut: (text: string) => text.length,
});

/**
 * topLevel 은 경로로 볼 최상위 폴더 이름(기본은 이 컴퓨터의 것, null 이면 모두 가린다) — 흔한 이름과 roots·홈의 것은 늘 더한다.
 * roots 는 작업 디렉터리의 절대 경로들(설정의 경로와 realpath 가 다를 수 있다 — macOS /private/tmp 등).
 * showOutside 면 밖 경로를 그대로 둔다. files 는 첨부 폴더 — 가릴 때 메시지 id 는 빼고 `첨부 파일/<이름>` 으로 보인다
 */
export function createPathMasker(
  roots: readonly string[],
  {
    showOutside = false,
    topLevel = readTopLevel(),
    files,
  }: { showOutside?: boolean; topLevel?: readonly string[] | null; files?: string } = {},
): PathMasker {
  const sorted = [...new Set(roots.map((r) => r.replace(/\/+$/, "")).filter((r) => r.length > 1))].sort(
    (a, b) => b.length - a.length,
  );
  const inside =
    sorted.length > 0
      ? new RegExp(`${PATH_START}(?:${sorted.map(escapeRegExp).join("|")})(?:/+|(?![\\w.-]))`, "g")
      : undefined;
  const first = [...sorted, homedir()].flatMap((p) => /^\/+([^/]+)/.exec(p)?.[1] ?? []);
  const hideOutside = outsideMasker([...COMMON_TOP_LEVEL, ...first], topLevel, [...sorted, homedir()]);
  // 공백이 든 작업 디렉터리의 「공백까지 앞부분」들 — safeCut 이 그 앞에서 자른다
  const spacedPrefixes = sorted.flatMap((r) =>
    [...r.matchAll(/\s/g)].map((m) => r.slice(0, (m.index ?? 0) + 1)),
  );

  const received =
    files === undefined || showOutside
      ? undefined
      : new RegExp(`${PATH_START}${escapeRegExp(files)}(?![\\w.-])(?:/[0-9a-f-]{36}(?![\\w.-]))?`, "g");

  const mask = (given: string): string => {
    const text = received ? given.replace(received, FILES_LABEL) : given;
    const relative = inside ? text.replace(inside, (m) => (m.endsWith("/") ? "" : ".")) : text;
    return showOutside ? relative : hideOutside(relative);
  };

  const maskWholePath = (s: string): string => {
    if (received && files !== undefined && (s === files || s.startsWith(`${files}/`))) return mask(s);
    for (const root of sorted) {
      if (s === root) return ".";
      // 나머지도 본다 — 인자에는 모델이 무엇이든 쓸 수 있다(`<작업 디렉터리>/a\n/밖/경로`)
      if (s.startsWith(`${root}/`)) return mask(s.slice(root.length).replace(/^\/+/, "")) || ".";
    }
    return !showOutside && /^~?\//.test(s) && !DEVICE.test(s) ? OUTSIDE_WORKDIR : mask(s);
  };

  const maskCard = (code: string): string => {
    // 서버가 받지 않을 만큼 긴 글은 카드로 읽지 않는다 — 닫지 않은 `/*` 마다 끝까지 훑는다
    if (code.length > SURFACE_LIMITS.expressBytes) return mask(code);
    const outsideQuotes = (s: string) =>
      s
        .split(DATA_PATH)
        .map((part, i) => (i % 2 === 1 ? part : mask(part)))
        .join("");
    let out = "";
    let at = 0;
    for (const m of code.matchAll(EXPRESS_LITERALS)) {
      out += outsideQuotes(code.slice(at, m.index)) + mask(m[0]);
      at = m.index + m[0].length;
    }
    return out + outsideQuotes(code.slice(at));
  };

  const value = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") {
      if (key === CARD_KEY) return maskCard(v);
      return key !== undefined && PATH_KEY.test(key) ? maskWholePath(v) : mask(v);
    }
    if (Array.isArray(v)) return v.map((x) => value(x));
    if (v && typeof v === "object") {
      // 키에도 경로가 올 수 있다(MCP 도구의 맵 인자·구조화 결과). 경로 키 판정은 원래 키로. 가린 키가 겹치면 뒤 것만 남는다
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [mask(k), value(x, k)]));
    }
    return v;
  };

  return Object.assign(mask, {
    json(text: string): string {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return mask(text);
      }
      return JSON.stringify(value(parsed));
    },
    value: (v: unknown) => value(v),
    path: maskWholePath,
    safeCut(text: string): number {
      const lastSpace = text.search(/\s\S*$/);
      let cut = lastSpace < 0 ? 0 : lastSpace + 1;
      let open = text.lastIndexOf("$(");
      if (open >= 0 && OPEN_SUBSTITUTION.test(text.slice(open))) {
        while (open > 0 && !/\s/.test(text[open - 1]!)) open--;
        cut = Math.min(cut, open);
      }
      for (let moved = true; moved;) {
        moved = false;
        for (const prefix of spacedPrefixes) {
          if (cut >= prefix.length && text.slice(0, cut).endsWith(prefix)) {
            cut -= prefix.length;
            moved = true;
          }
        }
      }
      return cut;
    },
  });
}
