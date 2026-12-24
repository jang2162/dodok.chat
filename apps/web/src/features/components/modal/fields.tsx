import { Checkbox, TextInput, Textarea } from "@develma/ui";
import { Field } from "@/ui/field";
import type { Field as ModalFieldSpec } from "@dodok/shared";
import { useId, useRef } from "react";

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

/**
 * date 칸이 브라우저 안에서 쥔 상태 — 부분 입력은 value 가 "" 이고 badInput 만 켜지므로 둘을 함께 본다.
 * 키를 누를 때 적어 두고 뗄 때 견줘 **달라졌을 때만** 칸을 고친 것으로 본다(`ModalField` 의 date).
 * 키 이름으로 가르면(편집 키 허용 목록) 떼기 전에 Enter 를 누른 롤오버(`202` → 6↓ Enter↓ 6↑)에서 늦게 온 keyup 이
 * 암묵 제출이 방금 띄운 오류를 지운다. 부분 입력끼리 바뀌는 것(`2026` → `2027`)은 못 보지만 그때의 「날짜 형식」 문구는 여전히 참이다
 */
const dateState = (el: HTMLInputElement) => `${el.value}|${el.validity.badInput}`;

/**
 * 브라우저가 못 읽는 입력을 쥔 칸(number·date)의 id — 제출하는 순간 칸의 `validity.badInput` 을 읽는다.
 * 못 읽는 입력은 value 가 "" 라 화면 값(state)으로는 빈 칸과 같다: 빈 number 칸의 「e」「-」는 value 가 그대로여서
 * React onChange 가 안 불리고, date 의 부분 입력(「02/31」)은 input·change 이벤트조차 없다.
 * 칸은 name 이 아니라 `data-field-id` 로 찾는다 — 칸 id 가 「elements」「submit」 같으면 name 이 form 의 속성을 가린다
 */
export function unreadableFieldIds(form: HTMLFormElement): string[] {
  return [...form.querySelectorAll<HTMLInputElement>("input[data-field-id]")].flatMap((el) =>
    el.validity.badInput && el.dataset.fieldId ? [el.dataset.fieldId] : [],
  );
}

/**
 * 모달 필드 한 칸(스펙 5.4) — 필드 7종 → 위젯. 이름·오류·필수 표시는 ui 의 `Field` 가 잇는다
 */
export function ModalField({ field, value, error, onChange }: Props) {
  // date 칸: 마지막 keydown 때의 칸 상태(`dateState`). 칸을 떠나면 버린다 — 다른 데서 누른 키의 keyup 을 견주지 않게
  const keyDownState = useRef<string | undefined>(undefined);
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
      widget = (
        <Field {...frame}>
          {/* 부분 입력(「2026」만)은 치거나 지워도 input·change 가 안 난다 — 키를 누르기 전과 뗀 뒤의 칸 상태가 다르면
              칸을 고친 것으로 알고 그 칸의 오류를 내린다(`dateState`). Tab·Shift 의 keyup 은 keydown 없이 들어온다 */}
          <TextInput
            type="date"
            data-field-id={field.id}
            value={text(value)}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              keyDownState.current = dateState(e.currentTarget);
            }}
            onKeyUp={(e) => {
              const before = keyDownState.current;
              const now = dateState(e.currentTarget);
              keyDownState.current = now;
              if (before !== undefined && before !== now) onChange(e.currentTarget.value);
            }}
            onBlur={() => {
              keyDownState.current = undefined;
            }}
          />
        </Field>
      );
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
