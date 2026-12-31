import {
  childrenOf,
  type InputCheck,
  type InputComponentName,
  isInputName,
  readComponent,
  type StoredSurfaceComponent,
  SURFACE_LIMITS,
  type SurfaceComponentOf,
} from "./catalog";
import { fail } from "./error";
import {
  type DataModel,
  isReservedKey,
  parsePointer,
  pathOf,
  readPointer,
  resolveText,
  sameJson,
  setPointer,
} from "./eval";

// 입력 폼(A2UI 스펙 5부) — 웹과 서버가 같은 함수로 값을 읽고 검사한다. 마지막 판단은 서버다

/** 사람이 채우는 칸 하나 */
export type SurfaceInput = { [K in InputComponentName]: SurfaceComponentOf<K> }[InputComponentName];
type CardParts = { components: readonly StoredSurfaceComponent[]; dataModel: DataModel };
/** 칸의 값 — 글(숫자·날짜도), 참·거짓, 고른 값들 */
export type InputValue = string | boolean | string[];
export type InputValues = Record<string, unknown>;

export const REUSABLE_FORM_MESSAGE =
  "입력 칸이 있는 카드에는 reusable 을 쓸 수 없습니다. 한 사람이 한 번 보내는 폼만 됩니다";

const asInput = (c: StoredSurfaceComponent | undefined): SurfaceInput | undefined => {
  if (c === undefined || !isInputName(c.component)) return undefined;
  return readComponent(c) as SurfaceInput | undefined;
};

/** `root` 에서 보이는 순서대로의 칸들 */
export function inputsOf(components: readonly StoredSurfaceComponent[]): SurfaceInput[] {
  const byId = new Map(components.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const found: SurfaceInput[] = [];
  const walk = (id: string): void => {
    const c = byId.get(id);
    if (c === undefined || seen.has(id)) return;
    seen.add(id);
    const input = asInput(c);
    if (input) found.push(input);
    childrenOf(c).forEach(walk);
  };
  walk("root");
  return found;
}

export const hasInputs = (components: readonly StoredSurfaceComponent[]): boolean =>
  components.some((c) => isInputName(c.component));

/** 안에 적힌 `@path` 들 */
function pathsIn(v: unknown, into: string[][] = []): string[][] {
  const path = pathOf(v);
  if (path !== undefined) into.push(parsePointer(path) ?? []);
  else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) pathsIn(x, into);
  return into;
}

/** 한쪽이 다른 쪽을 품는가 — `/f` 와 `/f/date`, 고른 값 하나만 보내는 `/f/room/0` 과 `/f/room` */
const overlaps = (a: readonly string[], b: readonly string[]): boolean =>
  a.slice(0, b.length).every((s, i) => s === b[i]);

const pathSegments = (c: SurfaceInput): string[] => parsePointer(c.value["@path"]) ?? [];

/**
 * 그 버튼이 보내는 칸들 — `context` 와, 버튼의 글이나 `userMessage` 가 가리키는 것. 웹은 이것만 보내고 이것만 검사한다. 칸과 상관없는
 * 「취소」 를 누르며 쓰다 만 값이 나가지 않는다
 */
export function inputsSentBy(
  components: readonly StoredSurfaceComponent[],
  buttonId: string,
): SurfaceInput[] {
  const byId = new Map(components.map((c) => [c.id, c]));
  const raw = byId.get(buttonId);
  const button = raw && readComponent(raw);
  if (button?.component !== "Button" || !("event" in button.action)) return [];
  const { context, userMessage } = button.action.event;
  const paths = pathsIn([context, userMessage, byId.get(button.child)]);
  return inputsOf(components).filter((c) => paths.some((p) => overlaps(p, pathSegments(c))));
}

/** 칸이 받는 날짜의 모양. 둘 다 끄면 날짜다 */
export function dateParts(c: SurfaceComponentOf<"DateTimeInput">): { date: boolean; time: boolean } {
  const time = c.enableTime === true;
  return { date: c.enableDate === true || !time, time };
}

/**
 * 고치면서 값을 넣은 칸들의 id. 칸의 경로를 바로 썼으면 값이 같아도 넣은 것이다 — 사람이 고친 칸을 「다시 3시로」 바꿀 때 데이터는 그대로라,
 * 값만 견주면 모른다. 위를 통째로 썼으면(`/f`) 값이 달라진 칸만이다 — 하나를 고치려고 다시 적은 나머지로 사람이 쓴 것을 지우지 않는다
 */
export function filledInputs(before: CardParts, after: CardParts, written: readonly string[]): string[] {
  const paths = written.map((p) => parsePointer(p) ?? []);
  const old = new Map(inputsOf(before.components).map((c) => [c.id, c]));
  return inputsOf(after.components)
    .filter((c) => {
      const at = pathSegments(c);
      if (paths.some((p) => p.length >= at.length && at.every((s, i) => s === p[i]))) return true;
      const was = old.get(c.id);
      return !sameJson(was && initialValue(was, before.dataModel), initialValue(c, after.dataModel));
    })
    .map((c) => c.id);
}

const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;
const TIME = String.raw`([01]\d|2[0-3]):[0-5]\d`;
const OFFSET = String.raw`(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)`;
const DATE_RE = new RegExp(`^${DATE}$`);
const TIME_RE = new RegExp(`^${TIME}$`);
const LOCAL_RE = new RegExp(`^${DATE}T${TIME}(?:${OFFSET})?$`);
const ZONED_RE = new RegExp(`^${DATE}T${TIME}${OFFSET}$`);

/** 달력에 있는 날인가 — `2027-02-30` 은 `Date` 가 3월로 넘긴다 */
function realDate(v: string): boolean {
  const [, y, m, d] = DATE_RE.exec(v.slice(0, 10)) ?? [];
  if (y === undefined) return false;
  const at = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return at.getUTCMonth() === Number(m) - 1 && at.getUTCDate() === Number(d);
}

/** `zoned` — 사람이 보낸 날짜와 시각에는 시간대가 있어야 한다. 에이전트가 적은 처음 값에는 없어도 된다 */
function isDateText(c: SurfaceComponentOf<"DateTimeInput">, v: string, zoned: boolean): boolean {
  const { date, time } = dateParts(c);
  if (!date) return TIME_RE.test(v);
  if (!time) return DATE_RE.test(v) && realDate(v);
  return (zoned ? ZONED_RE : LOCAL_RE).test(v) && realDate(v);
}

/** 앞서면 음수. 둘 다 시간대가 있으면 같은 순간으로 견주고, 아니면 적힌 시각으로 견준다 */
function compareDates(a: string, b: string): number {
  if (ZONED_RE.test(a) && ZONED_RE.test(b)) return Date.parse(a) - Date.parse(b);
  const [x, y] = [a.slice(0, 16), b.slice(0, 16)];
  return x < y ? -1 : x > y ? 1 : 0;
}

const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const numberOf = (v: string): number | undefined => {
  const n = NUMBER_RE.test(v.trim()) ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
};

const isMulti = (c: SurfaceComponentOf<"ChoicePicker">) => c.variant === "multipleSelection";

/** 글자 수 — 이모지 하나를 둘로 세지 않는다 */
const countChars = (v: string) => [...v].length;
export const textLimit = (c: SurfaceComponentOf<"TextField">): number =>
  c.variant === "longText" ? SURFACE_LIMITS.longText : SURFACE_LIMITS.shortText;

/** 카드에 저장된 칸의 처음 값. 모델은 빈 선택을 `""`, 숫자를 숫자로 적기 쉽다. 칸에 맞지 않는 값이면 undefined */
export function initialValue(c: SurfaceInput, data: DataModel): InputValue | undefined {
  const v = readPointer(data, c.value["@path"]) ?? undefined;
  switch (c.component) {
    case "CheckBox":
      return v === undefined || v === "" ? false : typeof v === "boolean" ? v : undefined;
    case "ChoicePicker": {
      const list = v === undefined || v === "" ? [] : Array.isArray(v) ? v : [v];
      return isPicked(c, list) ? list : undefined;
    }
    case "DateTimeInput":
      return v === undefined || v === ""
        ? ""
        : typeof v === "string" && isDateText(c, v, false)
          ? v
          : undefined;
    default:
      if (v === undefined) return "";
      if (typeof v === "number") return String(v);
      return typeof v === "string" && countChars(v) <= textLimit(c) ? v : undefined;
  }
}

/** 선택지에 있는 값들인가. 하나만 고르는 칸은 하나까지, 같은 값은 한 번 */
function isPicked(c: SurfaceComponentOf<"ChoicePicker">, v: readonly unknown[]): v is string[] {
  return (
    v.length <= (isMulti(c) ? c.options.length : 1) &&
    new Set(v).size === v.length &&
    v.every((x) => c.options.some((o) => o.value === x))
  );
}

/** 칸이 받는 모양인가 — 화면을 거치지 않고 온 값을 거른다 */
export function isInputValue(c: SurfaceInput, v: unknown): v is InputValue {
  switch (c.component) {
    case "CheckBox":
      return typeof v === "boolean";
    case "ChoicePicker":
      return Array.isArray(v) && isPicked(c, v);
    case "DateTimeInput":
      return typeof v === "string" && (v === "" || isDateText(c, v, true));
    default:
      return typeof v === "string";
  }
}

export const isEmptyInput = (v: InputValue): boolean =>
  typeof v === "string" ? v.trim() === "" : typeof v === "boolean" ? !v : v.length === 0;

/** 변환기는 문구가 없는 검사에 영어 문구를 넣는다 */
const GENERATED_MESSAGE = /^(?:Required|Length|Numeric) check failed$/;

/** 검사 하나를 통과하지 못한 까닭. `length` 와 `numeric` 은 빈 값을 통과시킨다 — 비워도 되는지는 `required` 가 정한다 */
function failedCheck(c: SurfaceInput, { condition }: InputCheck, v: InputValue): string | undefined {
  const pick = c.component === "ChoicePicker" || c.component === "DateTimeInput";
  if (condition["@call"] === "required") {
    if (!isEmptyInput(v)) return undefined;
    return c.component === "CheckBox" ? "체크하세요." : pick ? "선택하세요." : "입력하세요.";
  }
  if (isEmptyInput(v) || typeof v === "boolean") return undefined;
  const { min, max } = condition.args;
  const n =
    condition["@call"] === "numeric"
      ? typeof v === "string"
        ? numberOf(v)
        : undefined
      : typeof v === "string"
        ? countChars(v)
        : v.length;
  if (n !== undefined && n >= (min ?? n) && n <= (max ?? n)) return undefined;
  if (condition["@call"] === "numeric") {
    if (min !== undefined && max !== undefined) return `${min}에서 ${max} 사이의 숫자를 입력하세요.`;
    return min !== undefined ? `${min} 이상의 숫자를 입력하세요.` : `${max} 이하의 숫자를 입력하세요.`;
  }
  const [unit, verb] = pick ? ["개", "선택"] : ["자", "입력"];
  if (min !== undefined && max !== undefined) return `${min}${unit}에서 ${max}${unit}까지 ${verb}하세요.`;
  return min !== undefined ? `${min}${unit} 이상 ${verb}하세요.` : `${max}${unit}까지 ${verb}하세요.`;
}

/** 이 값을 보낼 수 없는 까닭 — 칸 아래에 보인다. 보낼 수 있으면 undefined. 문구에 값을 넣지 않는다 */
export function inputProblem(c: SurfaceInput, v: unknown, data: DataModel): string | undefined {
  if (!isInputValue(c, v)) return "사용할 수 없는 값입니다.";
  if (c.component === "TextField" && typeof v === "string") {
    if (countChars(v) > textLimit(c)) return `${textLimit(c)}자까지 입력하세요.`;
    if (c.variant === "number" && !isEmptyInput(v) && numberOf(v) === undefined) return "숫자를 입력하세요.";
  }
  if (c.component === "DateTimeInput" && typeof v === "string" && v !== "") {
    const [min, max] = [c.min, c.max].map((x) => {
      const at = x === undefined ? "" : resolveText(x, data);
      return isDateText(c, at, false) ? at : undefined;
    });
    if (min !== undefined && compareDates(v, min) < 0) return `${dateText(min)} 이후로 선택하세요.`;
    if (max !== undefined && compareDates(v, max) > 0) return `${dateText(max)} 이전으로 선택하세요.`;
  }
  for (const check of c["@checks"] ?? []) {
    const why = failedCheck(c, check, v);
    if (why !== undefined)
      return check.message && !GENERATED_MESSAGE.test(check.message) ? check.message : why;
  }
  return undefined;
}

export const isRequired = (c: SurfaceInput): boolean =>
  (c["@checks"] ?? []).some((k) => k.condition["@call"] === "required");

/** 칸의 값을 얹은 데이터. 받은 데이터는 그대로다 */
export function withInputs(s: CardParts, values: InputValues): DataModel {
  let data = JSON.parse(JSON.stringify(s.dataModel)) as DataModel;
  for (const c of inputsOf(s.components))
    if (Object.hasOwn(values, c.id) && values[c.id] !== undefined)
      data = setPointer(data, c.value["@path"], structuredCopy(values[c.id]));
  return data;
}
/** 데이터에 건 배열을 화면의 상태와 나눠 갖지 않게 */
const structuredCopy = (v: unknown): unknown => (Array.isArray(v) ? [...v] : v);

const WEEKDAYS = "일월화수목금토";
/** 적힌 시각 그대로 — 보는 사람의 시간대로 바꾸지 않는다 */
function dateText(v: string): string {
  if (!DATE_RE.test(v.slice(0, 10))) return v;
  const [y, m, d] = v.slice(0, 10).split("-").map(Number) as [number, number, number];
  const day = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return [`${y}년 ${m}월 ${d}일 (${day})`, v.slice(11, 16)].filter(Boolean).join(" ");
}

/** 칸의 이름. 비었으면 id */
export const inputLabel = (c: SurfaceInput, data: DataModel): string =>
  resolveText(c.label, data).trim() || c.id;

/** 사람이 읽는 값. 비었으면 "" */
export function inputText(c: SurfaceInput, v: unknown, data: DataModel): string {
  if (c.component === "CheckBox") return v === true ? "예" : "아니요";
  if (c.component === "ChoicePicker")
    return (Array.isArray(v) ? v : [])
      .map((x) => {
        const option = c.options.find((o) => o.value === x);
        return option ? resolveText(option.label, data) : String(x);
      })
      .join(", ");
  if (typeof v !== "string") return "";
  return c.component === "DateTimeInput" ? dateText(v) : v;
}

/** 보낸 칸 하나. `value` 는 글과 다를 때만 — 에이전트가 다시 물을 때 보낸 사람의 칸을 채운다 */
export type SentField = { id: string; label: string; text: string; value?: unknown };
const LABEL_KEPT = 100;
/** 보낸 순간의 이름과 글 — 에이전트가 뒤에 칸을 없애거나 선택지를 바꿔도 무엇을 보냈는지 남는다 */
export const sentFields = (
  inputs: readonly SurfaceInput[],
  values: InputValues,
  data: DataModel,
): SentField[] =>
  inputs.map((c) => {
    const value = values[c.id];
    const text = inputText(c, value, data);
    const label = inputLabel(c, data).slice(0, LABEL_KEPT);
    return { id: c.id, label, text, ...(value === text ? {} : { value }) };
  });

/** 칸의 이름이 비밀을 묻는가 — 이름으로만 보므로 「토큰 이름」 도 걸리고, 다른 말로 물으면 놓친다 */
const SECRET_LABEL =
  /비밀번호|패스워드|암호(?!화)|토큰|API\s*키|인증\s*번호|인증\s*코드|카드\s*번호|주민\s*등록\s*번호|주민\s*번호|시크릿|\b(?:password|passwd|passcode|secret|tokens?|api[\s_-]*keys?|otp|cvc|cvv)\b/i;
export const asksSecret = (c: SurfaceInput, data: DataModel): boolean =>
  c.component === "TextField" &&
  SECRET_LABEL.test(`${resolveText(c.label, data)}\n${resolveText(c.placeholder ?? "", data)}`);

/** 널리 쓰는 비밀의 꼴인가 */
const SECRET_VALUE =
  /\bsk-[\w-]{16,}|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bA(?:KIA|SIA)[A-Z0-9]{16}\b|\bxox[a-z]-[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/;
export const looksSecret = (v: unknown): boolean => typeof v === "string" && SECRET_VALUE.test(v);

/** 저장할 수 있는 폼인가. 부품 하나하나의 모양은 `validateSurface` 가 먼저 본다 */
export function validateForm(s: CardParts): void {
  const inputs = inputsOf(s.components);
  if (inputs.length === 0) return;
  if (inputs.length > SURFACE_LIMITS.inputs) fail(`입력 칸은 ${SURFACE_LIMITS.inputs}개까지입니다`);

  const sent = new Set(
    s.components
      .filter((c) => c.component === "Button")
      .flatMap((b) => inputsSentBy(s.components, b.id).map((c) => c.id)),
  );
  const paths: { id: string; path: string[] }[] = [];
  for (const c of inputs) {
    const at = `\`${c.id}\``;
    if (isReservedKey(c.id)) fail(`${at} 는 쓸 수 없는 이름입니다`);
    const path = parsePointer(c.value["@path"]) ?? [];
    if (path.length === 0) fail(`${at} 의 value 는 \`$/이름\` 이어야 합니다`);
    const other = paths.find((p) => overlaps(p.path, path));
    if (other) fail(`\`${other.id}\` 와 ${at} 의 value 가 겹칩니다. 칸마다 다른 경로를 쓰세요`);
    paths.push({ id: c.id, path });
    if (!sent.has(c.id))
      fail(
        `${at} 의 값을 보내는 버튼이 없습니다. 버튼의 Event 의 context 에 \`$/${path.join("/")}\` 를 넣으세요`,
      );

    if (c.component === "ChoicePicker") {
      const values = c.options.map((o) => o.value);
      if (new Set(values).size !== values.length) fail(`${at} 의 options 에 같은 value 가 두 번 나옵니다`);
    }
    if (c.component === "DateTimeInput")
      for (const key of ["min", "max"] as const) {
        const v = c[key] === undefined ? "" : resolveText(c[key], s.dataModel);
        if (v !== "" && !isDateText(c, v, false)) fail(`${at} 의 ${key} 는 ${dateShape(c)} 여야 합니다`);
      }
    if (initialValue(c, s.dataModel) === undefined) fail(`${at} 의 처음 값은 ${valueShape(c)} 여야 합니다`);
    for (const check of c["@checks"] ?? []) checkRule(c, check);
  }
  // 처음 값이 없는 경로와 배열 안의 경로도 써 넣을 수 있는지 지금 본다. 누를 때 알면 고칠 사람이 없다
  withInputs(s, Object.fromEntries(inputs.map((c) => [c.id, initialValue(c, s.dataModel)])));
}

const dateShape = (c: SurfaceComponentOf<"DateTimeInput">): string => {
  const { date, time } = dateParts(c);
  return date && time ? '"2027-01-05T14:00"' : date ? '"2027-01-05"' : '"14:00"';
};
const valueShape = (c: SurfaceInput): string => {
  if (c.component === "CheckBox") return "true 나 false";
  if (c.component === "ChoicePicker") return `[] 나 options 의 value ${isMulti(c) ? "들" : "하나"}`;
  if (c.component === "DateTimeInput") return `"" 나 ${dateShape(c)}`;
  return `${textLimit(c)}자까지의 글`;
};

function checkRule(c: SurfaceInput, { condition }: InputCheck): void {
  const name = condition["@call"];
  const at = `\`${c.id}\` 의 ?${name}`;
  if (condition.args.value["@path"] !== c.value["@path"]) fail(`${at} 는 그 칸의 값만 볼 수 있습니다`);
  if (condition["@call"] === "required") return;
  const allowed =
    c.component === "TextField" || (c.component === "ChoicePicker" && condition["@call"] === "length");
  if (!allowed) fail(`${at} 는 ${c.component} 에 쓸 수 없습니다`);
  const { min, max } = condition.args;
  if (min !== undefined && max !== undefined && min > max) fail(`${at} 의 하한이 상한보다 큽니다`);
  if (condition["@call"] !== "length") return;
  const most = c.component === "ChoicePicker" ? (isMulti(c) ? c.options.length : 1) : textLimit(c as never);
  if (Math.max(min ?? 0, max ?? 0) > most) fail(`${at} 는 ${most} 까지 쓸 수 있습니다`);
}
