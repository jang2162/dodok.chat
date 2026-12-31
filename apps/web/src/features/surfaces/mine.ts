import {
  asksSecret,
  type DataModel,
  inputText,
  type InputValue,
  isInputValue,
  looksSecret,
  resolveText,
  resolveValue,
  type SurfaceFills,
  type SurfaceInput,
} from "@dodok/shared";
import type { Touched } from "./drafts";

// 내가 쓴 값과 에이전트가 넣은 값 가운데 무엇을 보일지(A2UI 스펙 5부 「쓰는 동안 에이전트가 고쳤을 때」). 나중에 넣은 쪽이다

/** 내가 쓴 값 하나. `state` 가 없으면 이 값을 보인다 */
export type Mine = Touched[string] & { revision: number };
export type MineMap = Record<string, Mine>;
/** 칸 id → 에이전트의 값. 내가 손대지 않으면 보이는 것 */
export type Theirs = ReadonlyMap<string, InputValue>;

export const sameValue = (a: InputValue | undefined, b: InputValue | undefined): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

const filledAfter = (id: string, t: Mine, fills: SurfaceFills | undefined): number | undefined => {
  const at = fills && Object.hasOwn(fills, id) ? fills[id]!.revision : 0;
  return at > t.revision ? at : undefined;
};

/** 에이전트의 값이 와 있지만 내 값을 보이고 있다 — 쓰는 중이거나, 보고도 이어서 썼다 */
export const isOffered = (id: string, t: Mine, fills: SurfaceFills | undefined): boolean =>
  t.state !== "aside" && (t.state === "offered" || filledAfter(id, t, fills) !== undefined);

/**
 * 에이전트가 나중에 넣은 칸에서 내 값을 물린다. 쓰고 있는 칸(`using`)은 떠날 때까지 둔다. 물린 것을 여기 적어 두므로, 뒤에 그 칸을 눌러도
 * 옛 값으로 돌아가지 않는다. 바꿀 것이 없으면 받은 것 그대로다
 */
export function settle(
  mine: MineMap,
  theirs: Theirs,
  fills: SurfaceFills | undefined,
  using?: string,
): MineMap {
  let next = mine;
  for (const [id, t] of Object.entries(mine)) {
    if (t.state === "aside" || id === using || !theirs.has(id)) continue;
    const revision = filledAfter(id, t, fills);
    if (revision === undefined) continue;
    const { state: _, ...rest } = t;
    const same = sameValue(t.value, theirs.get(id));
    next = { ...next, [id]: same ? { ...rest, revision } : { ...rest, revision, state: "aside" } };
  }
  return next;
}

/** 칸 아래의 한 줄 — 보이지 않는 쪽의 값 */
export type OtherValue = {
  whose: "mine" | "agent";
  /** 비밀이면 undefined — 있다는 것만 말한다 */
  text: string | undefined;
  /** 그 값으로 바꿀 수 있는가. 고른 선택지가 없어졌으면 아니다 */
  usable: boolean;
};

const LINE_MAX = 100;
const line = (text: string): string =>
  text.trim() === "" ? "비어 있음" : text.length > LINE_MAX ? `${text.slice(0, LINE_MAX)}…` : text;

/** 내가 쓴 값을 읽는 글로. 그사이 없어진 선택지는 고를 때의 이름이다 */
export const mineText = (c: SurfaceInput, t: Mine, data: DataModel): string =>
  c.component === "ChoicePicker" && Array.isArray(t.value)
    ? t.value
        .map((v) => {
          const option = c.options.find((o) => o.value === v);
          return option ? resolveText(option.label, data) : (t.labels?.[v] ?? v);
        })
        .join(", ")
    : inputText(c, t.value, data);

const isSecret = (c: SurfaceInput, v: InputValue, data: DataModel) => asksSecret(c, data) || looksSecret(v);
/** 물러나 있는 비밀 — 화면에 보이지 않으므로 복사한 글에도 넣지 않는다 */
export const isHiddenSecret = (c: SurfaceInput, t: Mine, data: DataModel): boolean =>
  t.state === "aside" && isSecret(c, t.value, data);

/** 그 칸이 여전히 그런 값을 받는 종류인가 — 에이전트가 칸의 종류를 바꿨을 수 있다 */
const fitsKind = (c: SurfaceInput, v: InputValue): boolean =>
  c.component === "ChoicePicker"
    ? Array.isArray(v)
    : typeof v === (c.component === "CheckBox" ? "boolean" : "string");

export function otherValue(
  c: SurfaceInput,
  t: Mine | undefined,
  theirs: InputValue,
  data: DataModel,
  fills: SurfaceFills | undefined,
): OtherValue | undefined {
  if (!t || sameValue(t.value, theirs) || !fitsKind(c, t.value)) return undefined;
  if (t.state === "aside")
    return {
      whose: "mine",
      text: isSecret(c, t.value, data) ? undefined : line(mineText(c, t, data)),
      usable: isInputValue(c, t.value),
    };
  if (!isOffered(c.id, t, fills)) return undefined;
  return {
    whose: "agent",
    text: isSecret(c, theirs, data) ? undefined : line(inputText(c, theirs, data)),
    usable: true,
  };
}

/** 이 사람이 알고 있는 카드 — 칸들의 모양과, 칸마다 에이전트의 값의 지문 */
export type Seen = { shape: number; values: Record<string, number> };

function hash(v: unknown): number {
  let h = 5381;
  for (const ch of JSON.stringify(v) ?? "") h = (h * 33) ^ ch.charCodeAt(0);
  return h >>> 0;
}

/** 진행률처럼 칸과 상관없는 데이터는 들지 않는다. 값은 `values` 에 따로 있어 모양에서 뺀다(검사도 그 칸의 값을 가리킨다) */
export function seenOf(inputs: readonly SurfaceInput[], theirs: Theirs, data: DataModel): Seen {
  const shapes = inputs.map((input) => {
    const { value: _, "@checks": checks, ...c } = input;
    return [
      resolveValue(c, data),
      checks?.map(({ message, condition }) => [
        message,
        condition["@call"],
        { ...condition.args, value: undefined },
      ]),
    ];
  });
  return {
    shape: hash(shapes),
    values: Object.fromEntries(inputs.map((c) => [c.id, hash(theirs.get(c.id))])),
  };
}
