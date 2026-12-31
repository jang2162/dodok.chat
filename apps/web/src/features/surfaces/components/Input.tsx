import {
  Alert,
  Checkbox,
  CheckboxGroup,
  DatePicker,
  Field,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
  Textarea,
  TextInput,
  TimeInput,
} from "@develma/ui";
import {
  type DataModel,
  dateParts,
  inputLabel,
  type InputValue,
  isRequired,
  resolveText,
  type SurfaceComponentOf,
  type SurfaceInput as Input,
} from "@dodok/shared";
import { type CalendarDate, parseDate, parseTime, type Time } from "@internationalized/date";
import { type FocusEvent, useEffect, useRef, useState } from "react";
import { owns } from "@/ui/leaveEditor";
import { type InputState, withOffset } from "../useForm";

/** 하나만 고르는 칸에 선택지가 이보다 많으면 목록으로 접는다 */
const RADIO_MAX = 6;

type Props<C extends Input = Input> = {
  c: C;
  /** 칸을 찾아 초점을 옮길 자리의 id */
  boxId: string;
  state: InputState;
  data: DataModel;
  disabled: boolean;
  onChange(value: InputValue): void;
  /** 이 칸에 쓰기 시작했다 */
  onUse(): void;
  onLeave(): void;
  /** 날짜를 쓰다 말았다 — 값은 앞의 것 그대로라 그대로 보내면 안 된다 */
  onIncomplete(on: boolean): void;
  secretText: string;
};

/** 카드의 입력 칸 하나. 값과 오류는 `useForm` 이 쥔다. 이름, 오류, 필수 표시는 ui 의 `Field` 가 잇는다 */
export function SurfaceInput(props: Props) {
  const { c, boxId, state, data, onUse, onLeave, secretText } = props;
  const leave = (e: FocusEvent<HTMLDivElement>) => {
    // 창을 바꾼 것(초점을 쥔 요소가 그대로다)과 칸이 연 목록·달력으로 간 것은 떠난 것이 아니다
    if (e.currentTarget.contains(document.activeElement) || owns(e.currentTarget, e.relatedTarget)) return;
    onLeave();
  };
  return (
    <div
      id={boxId}
      data-slot="surface-input"
      className="flex min-w-0 flex-col gap-1.5"
      // 되돌리는 단추에 초점이 간 것은 쓰는 중이 아니다
      onFocus={(e) => !e.target.closest("[data-slot=other-value]") && onUse()}
      onBlur={leave}
    >
      <Control {...props} />
      {state.other && <Other other={state.other} label={inputLabel(c, data)} />}
      {state.secret && <Alert color="warn">{secretText}</Alert>}
    </div>
  );
}

/** 첫 조작할 것에 초점을 준다 */
export const focusField = (box: Element | null | undefined): void =>
  box
    ?.querySelector<HTMLElement>(
      'input:not([type="hidden"], [data-ui-guard]), textarea, [role="spinbutton"], button',
    )
    ?.focus({ preventScroll: true });

/** 보이지 않는 쪽의 값 — 「내가 쓴 값: … 되돌리기」 나 「에이전트가 넣은 값: … 적용」 */
function Other({ other, label }: { other: NonNullable<InputState["other"]>; label: string }) {
  const { whose, text, take } = other;
  const [name, verb] = whose === "mine" ? ["내가 쓴 값", "되돌리기"] : ["에이전트가 넣은 값", "적용"];
  return (
    <p data-slot="other-value" className="text-xs wrap-anywhere text-ui-muted">
      {text === undefined ? `${name}이 있습니다.` : `${name}: ${text}`}
      {take && (
        <>
          {" "}
          <button
            key={whose}
            type="button"
            aria-label={`${label} ${verb}`}
            className="ml-1 rounded-xs text-ui-accent-text underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
            // Safari 는 누른 단추에 초점을 주지 않는다. 막지 않으면 쓰던 칸이 먼저 떠나, 누르는 사이 이 줄이 뒤집힌다
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              // 자판으로 눌렀으면 없어질 단추 대신 칸이 초점을 받는다
              if (document.activeElement === e.currentTarget)
                focusField(e.currentTarget.closest("[data-slot=surface-input]"));
              take();
            }}
          >
            {verb}
          </button>
        </>
      )}
    </p>
  );
}

function Control(props: Props) {
  const { c, state, data, disabled, onChange } = props;
  const { value, error } = state;
  const label = inputLabel(c, data);
  const frame = {
    label,
    errorMessage: error,
    isInvalid: error !== undefined,
    isRequired: isRequired(c),
    isDisabled: disabled,
  };
  switch (c.component) {
    case "TextField": {
      const text = {
        value: typeof value === "string" ? value : "",
        placeholder: c.placeholder === undefined ? undefined : resolveText(c.placeholder, data),
        autoComplete: "off",
        disabled,
        onChange: (e: { target: { value: string } }) => onChange(e.target.value),
      };
      return (
        <Field {...frame}>
          {c.variant === "longText" ? (
            <Textarea rows={3} {...text} />
          ) : (
            <TextInput inputMode={c.variant === "number" ? "decimal" : undefined} {...text} />
          )}
        </Field>
      );
    }
    case "CheckBox":
      return (
        <Field
          errorMessage={error}
          isInvalid={frame.isInvalid}
          isRequired={frame.isRequired}
          isDisabled={disabled}
        >
          <Checkbox
            isSelected={value === true}
            isDisabled={disabled}
            onChange={(on) => onChange(on === true)}
          >
            {label}
          </Checkbox>
        </Field>
      );
    case "ChoicePicker":
      return (
        <Field {...frame}>
          <Choices
            c={c}
            label={label}
            picked={Array.isArray(value) ? value : []}
            {...{ data, disabled, onChange }}
          />
        </Field>
      );
    case "DateTimeInput":
      return <DateTime {...(props as Props<SurfaceComponentOf<"DateTimeInput">>)} frame={frame} />;
  }
}

function Choices({
  c,
  label,
  picked,
  data,
  disabled,
  onChange,
}: Pick<Props, "data" | "disabled" | "onChange"> & {
  c: SurfaceComponentOf<"ChoicePicker">;
  label: string;
  picked: string[];
}) {
  const options = c.options.map((o) => ({ value: o.value, text: resolveText(o.label, data) || o.value }));
  // 줄마다 누르는 자리가 이미 넉넉하다
  const list = options.length > RADIO_MAX ? "max-h-56 gap-0 overflow-y-auto p-1" : "gap-0";
  if (c.variant === "multipleSelection")
    return (
      <CheckboxGroup className={list} value={picked} isDisabled={disabled} onChange={onChange}>
        {options.map((o) => (
          <Checkbox key={o.value} value={o.value}>
            {o.text}
          </Checkbox>
        ))}
      </CheckboxGroup>
    );
  if (options.length > RADIO_MAX)
    return (
      <Select
        aria-label={label}
        placeholder="선택"
        selectedKey={picked[0] ?? null}
        isDisabled={disabled}
        onSelectionChange={(k) => onChange(k === null ? [] : [String(k)])}
      >
        {options.map((o) => (
          <SelectItem key={o.value} id={o.value} textValue={o.text}>
            {o.text}
          </SelectItem>
        ))}
      </Select>
    );
  return (
    <RadioGroup
      className={list}
      value={picked[0] ?? ""}
      isDisabled={disabled}
      onChange={(v) => onChange([v])}
    >
      {options.map((o) => (
        <Radio key={o.value} value={o.value}>
          {o.text}
        </Radio>
      ))}
    </RadioGroup>
  );
}

function parsed<T>(parse: (s: string) => T, text: string): T | null {
  try {
    return text === "" ? null : parse(text);
  } catch {
    return null;
  }
}

/**
 * 날짜와 시각. 둘 다 받는 칸은 하나만 고른 동안의 값을 여기서 쥔다 — 폼에는 둘 다 있어야 값이다. 일부만 고친 날짜는 `onChange` 가 오지
 * 않아 앞의 값이 남으므로, ui 가 폼을 막으려고 두는 검사 칸(`data-ui-guard`)을 읽어 알린다
 */
function DateTime({
  c,
  state,
  disabled,
  onChange,
  onIncomplete,
  frame,
}: Props<SurfaceComponentOf<"DateTimeInput">> & {
  frame: { label: string; errorMessage: string | undefined; isInvalid: boolean; isRequired: boolean };
}) {
  const parts = dateParts(c);
  const both = parts.date && parts.time;
  const value = typeof state.value === "string" ? state.value : "";
  const split = (v: string) => (both ? [v.slice(0, 10), v.slice(11, 16)] : parts.date ? [v, ""] : ["", v]);
  const [local, setLocal] = useState(() => ({ from: value, parts: split(value) }));
  // 밖에서 바뀐 값(에이전트의 수정, 비우기)만 받는다. 내가 낸 값이 돌아온 것이면 쥔 것 그대로다
  if (local.from !== value) setLocal({ from: value, parts: split(value) });
  const [date = "", time = ""] = local.parts;

  const box = useRef<HTMLDivElement>(null);
  const report = useRef(onIncomplete);
  report.current = onIncomplete;
  const half = both && (date === "") !== (time === "");
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () =>
      report.current(
        half ||
          [...el.querySelectorAll<HTMLInputElement>("[data-ui-guard]")].some(
            (guard) => guard.validity.badInput || guard.validity.customError,
          ),
      );
    read();
    const observer = new MutationObserver(read);
    observer.observe(el, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, [half]);

  const set = (next: [string, string]) => {
    const [d, t] = next;
    const out = both ? (d && t ? withOffset(`${d}T${t}`) : "") : d || t;
    setLocal({ from: out, parts: next });
    onChange(out);
  };
  const { label } = frame;
  const dateField = parts.date && (
    <Field {...frame} label={both ? `${label} 날짜` : label}>
      <DatePicker
        isDisabled={disabled}
        value={parsed<CalendarDate>(parseDate, date)}
        onChange={(v) => set([v?.toString() ?? "", time])}
      />
    </Field>
  );
  const timeField = parts.time && (
    // 오류는 날짜 쪽에 한 번만 적는다
    <Field
      {...frame}
      label={both ? `${label} 시각` : label}
      errorMessage={both ? undefined : frame.errorMessage}
    >
      <TimeInput
        hourCycle={24}
        isDisabled={disabled}
        value={parsed<Time>(parseTime, time)}
        onChange={(v) => set([date, v ? v.toString().slice(0, 5) : ""])}
      />
    </Field>
  );
  return (
    <div ref={box} className={both ? "grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-3" : undefined}>
      {dateField}
      {timeField}
    </div>
  );
}
