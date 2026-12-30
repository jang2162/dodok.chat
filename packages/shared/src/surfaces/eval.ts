import { SafeUrl } from "../components";
import { SURFACE_LIMITS, type SurfaceButtonAction } from "./catalog";
import { fail } from "./error";

/** 카드의 데이터 */
export type DataModel = Record<string, unknown>;

const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
export const isReservedKey = (key: string): boolean => RESERVED.has(key);

/** 배열 칸 번호로 읽는 조각 */
export const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

/**
 * JSON Pointer → 조각들. 규격대로 겹친 `/` 와 끝의 `/` 를 접고, 앞에 `/` 가 없으면 뿌리부터 읽는다(목록 템플릿이 없어 다른 기준이 없다).
 * 거절할 조각이 있으면 undefined
 */
export function parsePointer(path: string): string[] | undefined {
  const segments = path
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  return segments.some(isReservedKey) ? undefined : segments;
}

/** 경로의 값 — 없거나 거절할 경로면 undefined. 물려받은 속성은 읽지 않는다 */
export function readPointer(data: unknown, path: string): unknown {
  const segments = parsePointer(path);
  if (segments === undefined) return undefined;
  let at = data;
  for (const s of segments) {
    if (typeof at !== "object" || at === null || !Object.hasOwn(at, s)) return undefined;
    // 배열의 `length` 도 자기 속성이다
    if (Array.isArray(at) && !ARRAY_INDEX_RE.test(s)) return undefined;
    at = (at as Record<string, unknown>)[s];
  }
  return at;
}

type Container = Record<string, unknown> | unknown[];
const isContainer = (v: unknown): v is Container => typeof v === "object" && v !== null;

/** `path` 의 값을 바꾼다(`data` 를 고친다). 없는 경로는 만들고 null 은 지운다. 배열에서 지우면 뒤가 당겨진다 */
export function setPointer(data: DataModel, path: string, value: unknown): DataModel {
  const segments = parsePointer(path) ?? fail(`\`${path}\` 는 쓸 수 없는 경로입니다`);
  const last = segments.pop();
  if (last === undefined) {
    if (value === null) return {};
    if (!isContainer(value) || Array.isArray(value)) return fail("데이터 전체는 객체여야 합니다");
    return value;
  }
  let at: Container = data;
  for (const [i, s] of segments.entries()) {
    checkIndex(at, s, path);
    const here = at as Record<string, unknown>;
    let next = Object.hasOwn(here, s) ? here[s] : undefined;
    if (next === undefined || next === null) {
      if (value === null) return data;
      next = ARRAY_INDEX_RE.test(segments[i + 1] ?? last) ? [] : {};
      here[s] = next;
    }
    if (!isContainer(next)) return fail(`\`${path}\` 를 고칠 수 없습니다. \`${s}\` 는 값 하나입니다`);
    at = next;
  }
  if (value === null) {
    if (!Array.isArray(at)) delete at[last];
    else if (ARRAY_INDEX_RE.test(last)) at.splice(Number(last), 1);
    return data;
  }
  checkIndex(at, last, path);
  (at as Record<string, unknown>)[last] = value;
  return data;
}

function checkIndex(at: Container, segment: string, path: string): void {
  if (!Array.isArray(at)) return;
  if (!ARRAY_INDEX_RE.test(segment)) fail(`\`${path}\` 의 \`${segment}\` 는 배열 번호여야 합니다`);
  if (Number(segment) > at.length)
    fail(`\`${path}\` 를 고칠 수 없습니다. 배열에 항목이 ${at.length}개뿐입니다`);
}

export const pathOf = (v: unknown): string | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.hasOwn(v, "@path")
    ? String((v as { "@path": unknown })["@path"])
    : undefined;

/** 글자 그대로의 값이나 `@path` 를 푼다. 배열과 객체는 안쪽도 푼다(`[{ label: { "@path": … } }]`). 데이터에서 읽은 값은 다시 풀지 않는다 */
export function resolveValue(v: unknown, data: DataModel): unknown {
  const path = pathOf(v);
  if (path !== undefined) return readPointer(data, path);
  if (Array.isArray(v)) return v.map((x) => resolveValue(x, data));
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.entries(v).map(([key, x]) => [key, resolveValue(x, data)]));
}

/** 규격의 글자 변환 — 없는 값은 빈 글, 객체와 배열은 JSON */
export function toText(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export const resolveText = (v: unknown, data: DataModel): string => toText(resolveValue(v, data));

/** 유한한 수가 아니면 undefined — 화면과 검사가 저마다 정한다 */
export function resolveNumber(v: unknown, data: DataModel): number | undefined {
  const n = resolveValue(v, data);
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/** `https://` 와 `artifact://` 만. 데이터에서 읽은 주소도 이것으로 본다 */
export const isSafeUrl = (url: unknown): url is string => SafeUrl.safeParse(url).success;

export type ResolvedAction =
  | { kind: "event"; name: string; userMessage?: string; context: Record<string, unknown> }
  /** `url` 이 없으면 열 수 없는 주소다 */
  | { kind: "link"; url?: string };

/** 버튼이 보내는 값의 상한 안인가 — 카드를 받을 때와 누를 때 함께 본다 */
export const actionFits = (a: ResolvedAction): boolean =>
  a.kind === "link" || fitsJson([a.userMessage ?? "", a.context], SURFACE_LIMITS.actionBytes);

/** 버튼을 누르면 일어날 일. 웹이 보여 주고 서버가 저장된 카드로 다시 계산한다(설계 A7) */
export function resolveAction(action: SurfaceButtonAction, data: DataModel): ResolvedAction {
  if ("functionCall" in action) {
    const url = resolveValue(action.functionCall.args.url, data);
    return isSafeUrl(url) ? { kind: "link", url } : { kind: "link" };
  }
  const { name, userMessage, context } = action.event;
  return {
    kind: "event",
    name,
    ...(userMessage === undefined ? {} : { userMessage: resolveText(userMessage, data) }),
    // 없는 값은 null 로 싣는다 — undefined 는 JSON 에서 칸째 사라져 웹과 서버의 계산이 달라 보인다
    context: Object.fromEntries(
      Object.entries(context ?? {}).map(([key, v]) => [key, resolveValue(v, data) ?? null]),
    ),
  };
}

/** UTF-8 바이트 수 — shared 에는 Node 와 DOM 의 타입이 없다 */
export function utf8Bytes(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

/**
 * JSON 으로 쓰면 `max` 바이트 안인가. 넘는 순간 멈춘다 — `@path` 로 푼 값은 같은 객체를 여러 번 가리켜, 메모리에서는 작아도 JSON 으로
 * 쓰면 수십 MB 가 된다. 너무 깊은 것도 거절한다
 */
export function fitsJson(value: unknown, max: number): boolean {
  let left = max;
  const take = (n: number) => (left -= n) >= 0;
  const walk = (v: unknown, depth: number): boolean => {
    if (typeof v === "string") return take(v.length) && take(utf8Bytes(JSON.stringify(v)) - v.length);
    if (typeof v !== "object" || v === null) return take(String(v ?? null).length);
    if (depth > MAX_JSON_DEPTH) return false;
    // 괄호 둘과 쉼표들. 객체는 이름마다 쌍점 하나를 더한다
    const punctuation = (n: number) => 2 + Math.max(0, n - 1);
    if (Array.isArray(v)) return take(punctuation(v.length)) && v.every((x) => walk(x, depth + 1));
    const entries = Object.entries(v);
    return (
      take(punctuation(entries.length) + entries.length) &&
      entries.every(([key, x]) => walk(key, depth) && walk(x, depth + 1))
    );
  };
  return walk(value, 0);
}
/** 부품의 겹(동작, context, 항목) 안에 데이터의 중첩 상한만큼 */
const MAX_JSON_DEPTH = SURFACE_LIMITS.nesting * 2;

/** 키 순서를 보지 않고 같은 JSON 인가 — DB 의 jsonb 는 키 순서를 바꾼다 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (k) =>
        Object.hasOwn(b, k) && sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}
