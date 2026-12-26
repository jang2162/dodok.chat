import { Checkbox, DatePicker, TextInput, Textarea } from "@develma/ui";
import { type CalendarDate, parseDate } from "@internationalized/date";
import { Field } from "@/ui/field";
import type { Field as ModalFieldSpec } from "@dodok/shared";
import { useEffect, useRef } from "react";

import { OptionList } from "../OptionList";

type Props = {
  field: ModalFieldSpec;
  /** 화면이 든 값 — 모양은 validate.ts 의 FieldValues */
  value: unknown;
  /** 칸 아래 오류 문구. 있을 때만 칸이 aria-describedby 로 가리킨다 */
  error: string | undefined;
  onChange(next: unknown): void;
};

const text = (v: unknown) => (typeof v === "string" ? v : "");
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** number 칸의 값 — 비면 undefined. 못 읽는 입력(「e」「-」「1e」)도 value 는 "" 라 여기서는 빈 칸과 같다(`unreadableFieldIds`) */
const numberOf = (el: HTMLInputElement) => (el.value === "" ? undefined : Number(el.value));

/** 화면 값(`YYYY-MM-DD`) → 날짜. 계약 밖의 옛 행처럼 못 읽는 값이면 빈 칸 */
function dateOf(v: string): CalendarDate | undefined {
  try {
    return parseDate(v);
  } catch {
    return undefined;
  }
}

/**
 * 읽을 수 없는 입력을 쥔 칸(number·date)의 id — 제출하는 순간 칸에서 읽는다.
 * 빈 number 칸의 「e」「-」는 value 가 "" 라 화면 값(state)으로는 빈 칸과 같다. date 는 덜 채웠거나 없는 날짜면 화면 값에 앞의
 * 날짜가 남아 있다 — ui 의 `DatePicker` 가 폼을 막으려고 두는 검사 칸(`data-ui-guard`)을 읽는다.
 * 칸은 name 이 아니라 `data-field-id` 로 찾는다 — 칸 id 가 「elements」「submit」 같으면 name 이 form 의 속성을 가린다
 */
export function unreadableFieldIds(form: HTMLFormElement): string[] {
  return [...form.querySelectorAll<HTMLElement>("[data-field-id]")].flatMap((el) => {
    const input = el instanceof HTMLInputElement ? el : el.querySelector<HTMLInputElement>("[data-ui-guard]");
    const bad = input?.validity.badInput || input?.validity.customError;
    return bad && el.dataset.fieldId ? [el.dataset.fieldId] : [];
  });
}

type DateFieldProps = {
  id: string;
  frame: { label: string; errorMessage: string | undefined; isInvalid: boolean; isRequired: boolean };
  value: string;
  onChange(next: string): void;
};

/**
 * date 칸 — 네이티브(`type="date"`)가 아니다: Safari 는 빈 칸에 오늘을 그려 고른 것처럼 보인다.
 * 일부만 고친 것은 `onChange` 가 오지 않으므로 칸의 글이 바뀌는 것을 보고 알린다 — 그 칸의 오류를 내리게. 값은 앞의 것 그대로다
 */
function DateField({ id, frame, value, onChange }: DateFieldProps) {
  const box = useRef<HTMLDivElement>(null);
  const live = useRef({ value, onChange });
  live.current = { value, onChange };
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    // 오류 문구도 이 안에 그려진다 — 연·월·일 칸만 본다
    const read = () => [...el.querySelectorAll('[role="spinbutton"]')].map((s) => s.textContent).join("|");
    let before = read();
    const observer = new MutationObserver(() => {
      const now = read();
      if (now === before) return;
      before = now;
      live.current.onChange(live.current.value);
    });
    observer.observe(el, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={box} data-field-id={id}>
      <Field {...frame}>
        <DatePicker
          defaultValue={dateOf(value) ?? null}
          onChange={(next) => {
            live.current.value = next?.toString() ?? "";
            onChange(live.current.value);
          }}
        />
      </Field>
    </div>
  );
}

/**
 * 모달 필드 한 칸(스펙 5.4) — 필드 7종 → 위젯. 이름·오류·필수 표시는 ui 의 `Field` 가 잇는다
 */
export function ModalField({ field, value, error, onChange }: Props) {
  const invalid = error !== undefined;
  const frame = {
    label: field.label,
    errorMessage: error,
    isInvalid: invalid,
    isRequired: field.required ?? false,
  };

  let widget;
  switch (field.type) {
    case "text":
      widget = (
        <Field {...frame}>
          <TextInput
            value={text(value)}
            placeholder={field.placeholder}
            autoComplete="off"
            onChange={(e) => onChange(e.target.value)}
          />
        </Field>
      );
      break;
    case "textarea":
      widget = (
        <Field {...frame}>
          <Textarea
            value={text(value)}
            placeholder={field.placeholder}
            onChange={(e) => onChange(e.target.value)}
          />
        </Field>
      );
      break;
    case "number":
      widget = (
        <Field {...frame}>
          {/* 빈 칸은 "" 로 그린다 — 못 읽는 입력도 value 가 "" 라 브라우저가 쥔 원문(「1e」)을 React 가 덮지 않는다.
              step 이 없으면 소수도 받는다(서버가 step 을 안 본다).
              onChange 가 아니라 onInput — 빈 칸에 「e」를 치거나 지워도 value 는 "" 그대로라 onChange 가 안 불린다.
              그래도 칸을 고친 것이니 그 칸의 오류를 내린다 */}
          <TextInput
            type="number"
            data-field-id={field.id}
            value={typeof value === "number" ? value : ""}
            min={field.min}
            max={field.max}
            step={field.step ?? "any"}
            onInput={(e) => onChange(numberOf(e.currentTarget))}
          />
        </Field>
      );
      break;
    case "date":
      widget = <DateField id={field.id} frame={frame} value={text(value)} onChange={onChange} />;
      break;
    case "select":
      widget = (
        <OptionList
          name={field.label}
          options={field.options}
          multi={field.multi}
          value={strings(value)}
          onChange={onChange}
          error={error}
          required={field.required ?? false}
        />
      );
      break;
    case "checkbox":
      widget = (
        <Field errorMessage={error} isInvalid={invalid} isRequired={field.required ?? false}>
          <Checkbox isSelected={value === true} onChange={(next) => onChange(next === true)}>
            {field.label}
          </Checkbox>
        </Field>
      );
      break;
    case "radio":
      widget = (
        <OptionList
          name={field.label}
          options={field.options}
          multi={false}
          value={typeof value === "string" && value !== "" ? [value] : []}
          onChange={(next) => onChange(next[0])}
          error={error}
          required={field.required ?? false}
        />
      );
      break;
  }

  return <div data-slot="modal-field">{widget}</div>;
}
