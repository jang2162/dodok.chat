import {
  asksSecret,
  dateParts,
  initialValue,
  inputLabel,
  inputProblem,
  inputsOf,
  inputText,
  type InputValue,
  isInputValue,
  looksSecret,
  type Message,
  type MessageSurface,
  resolveText,
  resolveValue,
  type SurfaceInput,
  withInputs,
} from "@dodok/shared";
import { useEffect, useMemo, useState } from "react";
import { useMe } from "@/api/queries";
import { type DraftKey, dropDraft, PAGE_ID, readDraft, type Touched, writeDraft } from "./drafts";
import { sentFormOf } from "./sent";

/** 칸 하나를 그리는 데 드는 것 */
export type InputState = {
  value: InputValue;
  /** 보낼 수 없는 까닭. 지금 보일지는 `error` 가 정한다 */
  problem: string | undefined;
  error: string | undefined;
  secret: boolean;
};

const EMPTY: Record<SurfaceInput["component"], () => InputValue> = {
  TextField: () => "",
  CheckBox: () => false,
  ChoicePicker: () => [],
  DateTimeInput: () => "",
};
const INCOMPLETE_DATE = "날짜와 시각을 모두 입력하세요.";

/** 그 날짜의 이 브라우저 시간대(`+09:00`) — 다른 나라의 사람이 보낸 시각을 에이전트가 다르게 읽지 않게 */
export function withOffset(local: string): string {
  const at = new Date(local);
  if (Number.isNaN(at.getTime())) return "";
  const east = -at.getTimezoneOffset();
  const two = (n: number) => String(Math.trunc(n)).padStart(2, "0");
  return `${local.slice(0, 16)}${east < 0 ? "-" : "+"}${two(Math.abs(east) / 60)}:${two(Math.abs(east) % 60)}`;
}

/** 에이전트가 적은 처음 값에는 시간대가 없을 수 있다 */
function normalized(c: SurfaceInput, v: InputValue | undefined): InputValue {
  if (v === undefined) return EMPTY[c.component]();
  if (c.component !== "DateTimeInput" || typeof v !== "string" || v.length !== 16) return v;
  const { date, time } = dateParts(c);
  return date && time ? withOffset(v) : v;
}

/** 칸들의 모양과 처음 값의 지문 — 달라지면 에이전트가 고친 것이다. 진행률처럼 칸과 상관없는 데이터는 들지 않는다 */
function formShape(inputs: readonly SurfaceInput[], data: Record<string, unknown>): number {
  let h = 5381;
  for (const ch of JSON.stringify(inputs.map((c) => resolveValue(c, data)))) h = (h * 33) ^ ch.charCodeAt(0);
  return h >>> 0;
}

/**
 * 폼 하나에 이 사람이 쓰는 값(A2UI 스펙 5부 「쓰는 중인 값」). 손댄 칸만 든다 — 손대지 않은 칸은 에이전트가 고치면 새 값으로 바뀌고, 손댄 칸은
 * 내 값이 남는다. `open` 이 거짓이면(보냈거나 만료됐다) 저장한 초안은 지우되, 복사할 수 있게 화면에 있는 동안은 들고 있는다
 */
export function useForm(message: Message, surface: MessageSurface, open: boolean) {
  const { components, dataModel, surfaceId } = surface.message.createSurface;
  const me = useMe().data;
  const userId = me?.user.id;
  const key = useMemo<DraftKey | undefined>(
    () => (me ? { workspaceId: me.workspaceId, userId: me.user.id, surfaceId } : undefined),
    [me, surfaceId],
  );
  const inputs = useMemo(() => inputsOf(components), [components]);
  const shape = useMemo(() => formShape(inputs, dataModel), [inputs, dataModel]);
  const [draft] = useState(() => (key && inputs.length > 0 ? readDraft(key) : undefined));
  const [touched, setTouched] = useState<Touched>(() => draft?.touched ?? {});
  /** 이 사람이 아는 모양 — 알림을 닫으면 지금 것으로 맞춘다 */
  const [known, setKnown] = useState(() => draft?.shape ?? shape);
  const [restored, setRestored] = useState(() => draft !== undefined && draft.page !== PAGE_ID);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [incomplete, setIncomplete] = useState<ReadonlySet<string>>(new Set());
  const dirty = Object.keys(touched).length > 0;
  // 손댄 것이 없으면 잃을 것도 없다 — 조용히 새 모양을 받는다
  if (!dirty && known !== shape) setKnown(shape);

  const mine = useMemo(
    () =>
      message.interactions
        .filter((ix) => ix.userId === userId)
        .map((ix) => sentFormOf(ix.values))
        .findLast((s) => s?.state === "shown"),
    [message.interactions, userId],
  );

  const states = new Map<string, InputState>();
  for (const c of inputs) {
    const t = Object.hasOwn(touched, c.id) ? touched[c.id] : undefined;
    let value: InputValue | undefined;
    let lost: string | undefined;
    if (t && c.component === "ChoicePicker" && Array.isArray(t.value)) {
      const gone = t.value.filter((v) => !c.options.some((o) => o.value === v));
      const kept = t.value.filter((v) => !gone.includes(v));
      if (gone.length > 0)
        lost = `선택한 ${gone.map((v) => `‘${t.labels?.[v] ?? v}’`).join(", ")} 항목이 없어졌습니다. 다시 선택하세요.`;
      value = isInputValue(c, kept) ? kept : undefined;
    } else if (t && isInputValue(c, t.value)) value = t.value;
    if (!t && open) {
      const sent = mine?.state === "shown" ? mine.fields.find((f) => f.id === c.id) : undefined;
      const before = sent && (sent.value ?? sent.text);
      if (sent && isInputValue(c, before)) value = before;
    }
    const at = normalized(c, value ?? initialValue(c, dataModel));
    const problem = incomplete.has(c.id) ? INCOMPLETE_DATE : (lost ?? inputProblem(c, at, dataModel));
    states.set(c.id, {
      value: at,
      problem,
      error: lost ?? (left.has(c.id) ? problem : undefined),
      secret: asksSecret(c, dataModel) || looksSecret(at),
    });
  }
  const values = Object.fromEntries([...states].map(([id, s]) => [id, s.value]));

  // 비밀을 묻는 칸과 비밀처럼 보이는 값은 저장소에 적지 않는다
  const kept = useMemo(() => {
    const secrets = new Set(inputs.filter((c) => asksSecret(c, dataModel)).map((c) => c.id));
    return Object.fromEntries(
      Object.entries(touched).filter(([id, t]) => !secrets.has(id) && !looksSecret(t.value)),
    );
  }, [touched, inputs, dataModel]);
  useEffect(() => {
    if (!key) return;
    if (open && inputs.length > 0 && Object.keys(kept).length > 0)
      writeDraft(key, {
        channelId: message.channelId,
        messageId: message.id,
        expiresAt: Date.parse(surface.expiresAt),
        touched: kept,
        shape: known,
        page: PAGE_ID,
      });
    else dropDraft(key);
  }, [key, inputs.length, open, kept, known, message.channelId, message.id, surface.expiresAt]);

  const forget = () => {
    setTouched({});
    setLeft(new Set());
    setIncomplete(new Set());
    setRestored(false);
    setKnown(shape);
  };
  const mark = (set: typeof setLeft, id: string, on: boolean) =>
    set((prev) => {
      if (prev.has(id) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  return {
    inputs,
    states,
    dirty,
    restored: restored && dirty,
    changed: dirty && known !== shape,
    /** 쓴 값을 얹은 데이터 — 버튼의 글이 칸에 연결돼 있으면 쓰는 대로 바뀐다 */
    data: inputs.length === 0 || !open ? dataModel : withInputs({ components, dataModel }, values),
    edit(c: SurfaceInput, value: InputValue) {
      setRestored(false);
      const labels =
        c.component === "ChoicePicker" && Array.isArray(value)
          ? Object.fromEntries(
              c.options
                .filter((o) => value.includes(o.value))
                .map((o) => [o.value, resolveText(o.label, dataModel)]),
            )
          : undefined;
      setTouched((prev) => ({ ...prev, [c.id]: { value, ...(labels ? { labels } : {}) } }));
    },
    leave: (id: string) => mark(setLeft, id, true),
    showProblems: (ids: readonly string[]) => setLeft((prev) => new Set([...prev, ...ids])),
    setIncomplete: (id: string, on: boolean) => mark(setIncomplete, id, on),
    seeChange: () => setKnown(shape),
    forget,
    /** 내가 쓴 것을 사람이 읽는 글로 */
    written: () =>
      inputs
        .filter((c) => Object.hasOwn(touched, c.id))
        .map((c) => `${inputLabel(c, dataModel)}: ${inputText(c, values[c.id], dataModel)}`)
        .join("\n"),
  };
}
export type SurfaceForm = ReturnType<typeof useForm>;
