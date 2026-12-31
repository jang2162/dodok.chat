import {
  asksSecret,
  dateParts,
  initialValue,
  inputLabel,
  inputProblem,
  inputsOf,
  type InputValue,
  isInputValue,
  looksSecret,
  type Message,
  type MessageSurface,
  resolveText,
  type SurfaceInput,
  withInputs,
} from "@dodok/shared";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMe } from "@/api/queries";
import { type DraftKey, dropDraft, PAGE_ID, readDraft, writeDraft } from "./drafts";
import {
  isHiddenSecret,
  isOffered,
  type MineMap,
  mineText,
  otherValue,
  type OtherValue,
  sameValue,
  type Seen,
  seenOf,
  settle,
} from "./mine";
import { sentFormOf } from "./sent";

/** 칸 하나를 그리는 데 드는 것 */
export type InputState = {
  value: InputValue;
  /** 보낼 수 없는 까닭. 지금 보일지는 `error` 가 정한다 */
  problem: string | undefined;
  error: string | undefined;
  secret: boolean;
  /** 보이지 않는 쪽의 값과, 그것으로 바꾸는 일 */
  other: (OtherValue & { take?: (() => void) | undefined }) | undefined;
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

/** 값이 저절로 바뀐 뒤 이만큼은 보내지 않는다 — 바뀌기 전의 값을 보고 누른 것일 수 있다 */
const HOLD_MS = 500;

/**
 * 폼 하나에 이 사람이 쓰는 값(A2UI 스펙 5부 「쓰는 중인 값」). 손댄 칸만 든다 — 에이전트가 그 뒤에 값을 넣은 칸은 새 값을 보이고 내 값은
 * 물러나 있는다(mine.ts). `open` 이 거짓이면(보냈거나 만료됐다) 저장한 초안은 지우되, 복사할 수 있게 화면에 있는 동안은 들고 있는다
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
  const theirs = useMemo(
    () => new Map(inputs.map((c) => [c.id, normalized(c, initialValue(c, dataModel))])),
    [inputs, dataModel],
  );
  const now = useMemo(() => seenOf(inputs, theirs, dataModel), [inputs, theirs, dataModel]);
  const [draft] = useState(() => (key && inputs.length > 0 ? readDraft(key) : undefined));
  const [touched, setTouched] = useState<MineMap>(() =>
    Object.fromEntries(
      Object.entries(draft?.touched ?? {}).map(([id, t]) => [
        id,
        { ...t, revision: t.revision ?? surface.revision },
      ]),
    ),
  );
  /** 이 사람이 아는 카드 — 알림을 닫으면 지금 것으로 맞춘다 */
  const [seen, setSeen] = useState<Seen>(() =>
    draft?.values ? { shape: draft.shape, values: draft.values } : now,
  );
  /** 쓰고 있는 칸 */
  const [using, setUsing] = useState<string>();
  const [restored, setRestored] = useState(() => draft !== undefined && draft.page !== PAGE_ID);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [incomplete, setIncomplete] = useState<ReadonlySet<string>>(new Set());
  const dirty = Object.keys(touched).length > 0;
  // 손댄 것이 없으면 잃을 것도 없다 — 조용히 새 모양을 받는다
  if (!dirty && seen !== now) setSeen(now);
  const { filled } = surface;
  const settled = open ? settle(touched, theirs, filled, using) : touched;
  if (settled !== touched) setTouched(settled);

  const mine = useMemo(
    () =>
      message.interactions
        .filter((ix) => ix.userId === userId)
        .map((ix) => ({ at: ix.createdAt, form: sentFormOf(ix.values) }))
        .findLast((s) => s.form?.state === "shown"),
    [message.interactions, userId],
  );

  const mineAt = (id: string) => (Object.hasOwn(touched, id) ? touched[id] : undefined);
  /** 그 칸이 바뀐 것을 이 사람이 안다 */
  const know = (id: string) =>
    setSeen((prev) => ({ ...prev, values: { ...prev.values, [id]: now.values[id] ?? 0 } }));
  const drop = (gone: (id: string) => boolean) =>
    setTouched((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !gone(id))));
  const take = (id: string, whose: OtherValue["whose"]) => () => {
    know(id);
    if (whose === "agent") return drop((x) => x === id);
    setTouched((prev) => {
      const { state: _, ...t } = prev[id]!;
      return { ...prev, [id]: { ...t, revision: surface.revision } };
    });
  };

  const states = new Map<string, InputState>();
  for (const c of inputs) {
    const own = mineAt(c.id);
    const t = own?.state === "aside" ? undefined : own;
    let value: InputValue | undefined;
    let lost: string | undefined;
    if (t && c.component === "ChoicePicker" && Array.isArray(t.value)) {
      const gone = t.value.filter((v) => !c.options.some((o) => o.value === v));
      const kept = t.value.filter((v) => !gone.includes(v));
      if (gone.length > 0)
        lost = `선택한 ${gone.map((v) => `‘${t.labels?.[v] ?? v}’`).join(", ")} 항목이 없어졌습니다. 다시 선택하세요.`;
      value = isInputValue(c, kept) ? kept : undefined;
    } else if (t && isInputValue(c, t.value)) value = t.value;
    // 보낸 뒤 에이전트가 넣은 칸은 그 값이다
    if (!own && open && mine?.form?.state === "shown" && !((filled?.[c.id]?.at ?? "") > mine.at)) {
      const sent = mine.form.fields.find((f) => f.id === c.id);
      const before = sent && (sent.value ?? sent.text);
      if (sent && isInputValue(c, before)) value = before;
    }
    const agents = theirs.get(c.id) ?? EMPTY[c.component]();
    const at = value === undefined ? agents : normalized(c, value);
    const other = open ? otherValue(c, own, agents, dataModel, filled) : undefined;
    const problem = incomplete.has(c.id) ? INCOMPLETE_DATE : (lost ?? inputProblem(c, at, dataModel));
    states.set(c.id, {
      value: at,
      problem,
      error: lost ?? (left.has(c.id) ? problem : undefined),
      secret: asksSecret(c, dataModel) || looksSecret(at),
      other: other && { ...other, take: other.usable ? take(c.id, other.whose) : undefined },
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
        ...seen,
        page: PAGE_ID,
      });
    else dropDraft(key);
  }, [key, inputs.length, open, kept, seen, message.channelId, message.id, surface.expiresAt]);

  const forget = () => {
    setTouched({});
    setLeft(new Set());
    setIncomplete(new Set());
    setRestored(false);
    setSeen(now);
  };

  const heldUntil = useRef(0);
  const asides = Object.keys(touched)
    .filter((id) => touched[id]!.state === "aside")
    .join("\n");
  const last = useRef({ values: now.values, asides });
  useLayoutEffect(() => {
    const before = last.current;
    last.current = { values: now.values, asides };
    const wasAside = new Set(before.asides.split("\n"));
    if (
      JSON.stringify(before.values) !== JSON.stringify(now.values) ||
      asides.split("\n").some((id) => !wasAside.has(id))
    )
      heldUntil.current = Date.now() + HOLD_MS;
  }, [now.values, asides]);

  const differs = (c: SurfaceInput) => !sameValue(mineAt(c.id)?.value, theirs.get(c.id));
  const isNew = (c: SurfaceInput) =>
    Object.hasOwn(seen.values, c.id) && seen.values[c.id] !== now.values[c.id];
  const offered = inputs.filter((c) => {
    const t = mineAt(c.id);
    return t !== undefined && isOffered(c.id, t, filled) && differs(c);
  });
  const replaced = inputs.filter((c) => {
    const t = mineAt(c.id);
    return t ? t.state === "aside" && differs(c) : dirty && isNew(c);
  });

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
    /** 에이전트가 바꿔 새 값이 보이는 칸들 */
    replaced,
    /** 에이전트가 새 값을 넣었지만 쓰는 중이라 내 값을 보이는 칸들 */
    offered,
    /** 칸의 이름, 선택지, 검사처럼 값이 아닌 것이 바뀌었다 */
    changed:
      dirty &&
      (seen.shape !== now.shape ||
        inputs.some((c) => mineAt(c.id)?.state === undefined && isNew(c) && differs(c))),
    /** 보고 누른 값이 아닐 수 있다 */
    justChanged: () => Date.now() < heldUntil.current,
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
      const t = mineAt(c.id);
      const state = t && isOffered(c.id, t, filled) ? ("offered" as const) : undefined;
      if (!state) know(c.id);
      setTouched((prev) => ({
        ...prev,
        [c.id]: {
          value,
          revision: surface.revision,
          ...(labels ? { labels } : {}),
          ...(state ? { state } : {}),
        },
      }));
    },
    use: setUsing,
    leave: (id: string) => {
      setUsing((prev) => (prev === id ? undefined : prev));
      mark(setLeft, id, true);
    },
    showProblems: (ids: readonly string[]) => setLeft((prev) => new Set([...prev, ...ids])),
    setIncomplete: (id: string, on: boolean) => mark(setIncomplete, id, on),
    seeChange: () => {
      setSeen(now);
      setTouched((prev) =>
        Object.fromEntries(
          Object.entries(prev)
            .filter(([, t]) => t.state !== "aside")
            .map(([id, t]) => [id, { ...t, state: undefined, revision: surface.revision }]),
        ),
      );
    },
    forget,
    /** 내가 쓴 것을 사람이 읽는 글로 */
    written: () =>
      inputs
        .flatMap((c) => {
          const t = mineAt(c.id);
          if (!t || isHiddenSecret(c, t, dataModel)) return [];
          return [`${inputLabel(c, dataModel)}: ${mineText(c, t, dataModel)}`];
        })
        .join("\n"),
  };
}
export type SurfaceForm = ReturnType<typeof useForm>;
