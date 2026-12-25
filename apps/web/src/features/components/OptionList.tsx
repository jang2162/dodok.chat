import { Checkbox, CheckboxGroup, Radio, RadioGroup } from "@develma/ui";
import { Field } from "@/ui/field";
import type { SelectOption } from "@dodok/shared";
import { type ReactElement, useId } from "react";
import { cn } from "@/lib/utils";

/** 옵션이 이보다 많으면 스크롤 상자에 담는다(스펙 5.3) */
const SCROLL_AFTER = 6;

/** 고른 개수가 [min, max] 안인가 — 셀렉트의 「보내기」와 모달 검사가 함께 쓴다(서버 valuesSchemaFor 와 같은 경계) */
export function withinBounds(count: number, min: number, max: number): boolean {
  return count >= min && count <= max;
}

type Props = {
  /** 무리의 이름. 비면 이름 줄 없이 그린다(셀렉트에 placeholder 가 없을 때) */
  name: string;
  options: SelectOption[];
  /** false → 라디오(하나), true → 체크박스(여럿) */
  multi: boolean;
  value: readonly string[];
  onChange(next: string[]): void;
  /** 목록 전체를 잠근다 — 부르는 쪽의 itemState */
  disabled?: boolean;
  /** 무리를 설명하는 요소 id — 비활성 사유 */
  describedBy?: string;
  /** 목록 아래 오류 문구 */
  error?: string | undefined;
  required?: boolean;
  /** 다중에서 고를 수 있는 최대 개수 — 다다르면 안 고른 항목을 잠그고 까닭을 보인다. 없으면 제한 없음, 단일에서는 무시 */
  max?: number;
};

/**
 * 옵션 목록 한 렌더러(스펙 결정 7) — 셀렉트 블록과 모달의 select·radio 필드가 함께 쓴다.
 * 단일은 라디오, 다중은 체크박스. 무리의 이름은 `Field` 의 라벨이 말한다(스펙 5.7)
 */
export function OptionList({
  name,
  options,
  multi,
  value,
  onChange,
  disabled = false,
  describedBy,
  error,
  required = false,
  max,
}: Props): ReactElement {
  const base = useId();
  const listClass = cn(
    // 줄마다 누르는 자리가 이미 넉넉하다(ui 의 체크 상자·라디오)
    "flex flex-col gap-0",
    options.length > SCROLL_AFTER && "max-h-56 overflow-y-auto p-1",
  );
  // 옵션 수 이상이면 잠길 일이 없다 — 그때는 「최대」 줄도 내지 않는다
  const capped = multi && max !== undefined && max < options.length;
  const full = capped && value.length >= max;
  const maxId = `${base}-max`;

  const group = {
    className: listClass,
    isDisabled: disabled,
    ...(describedBy ? { "aria-describedby": describedBy } : {}),
  };
  return (
    <div data-slot="option-list" className="min-w-0">
      <Field
        label={name || undefined}
        errorMessage={error}
        isInvalid={error !== undefined}
        isRequired={required}
      >
        {capped && (
          <p id={maxId} className="text-xs text-ui-muted">
            {`최대 ${max}개까지 선택할 수 있습니다`}
          </p>
        )}
        {multi ? (
          <CheckboxGroup {...group} value={[...value]} onChange={onChange}>
            {options.map((o, i) => {
              const descId = o.description ? `${base}-${i}-desc` : undefined;
              // 고른 항목은 끌 수 있어야 한다 — 잠그는 것은 안 고른 항목뿐
              const locked = full && !value.includes(o.value);
              const described = [descId, locked ? maxId : undefined].filter(Boolean).join(" ");
              return (
                <OptionRow key={o.value} description={o.description} descId={descId}>
                  <Checkbox
                    value={o.value}
                    isDisabled={disabled || locked}
                    aria-describedby={described || undefined}
                  >
                    {labelOf(o)}
                  </Checkbox>
                </OptionRow>
              );
            })}
          </CheckboxGroup>
        ) : (
          <RadioGroup {...group} value={value[0] ?? ""} onChange={(next) => onChange([next])}>
            {options.map((o, i) => {
              const descId = o.description ? `${base}-${i}-desc` : undefined;
              return (
                <OptionRow key={o.value} description={o.description} descId={descId}>
                  <Radio value={o.value} aria-describedby={descId}>
                    {labelOf(o)}
                  </Radio>
                </OptionRow>
              );
            })}
          </RadioGroup>
        )}
      </Field>
    </div>
  );
}

/** 이모지는 라벨 앞. value 는 화면에 내지 않는다 */
const labelOf = (o: SelectOption) => (o.emoji ? `${o.emoji} ${o.label}` : o.label);

/** 항목 하나와 그 아래 설명 — 설명은 이름에 섞이지 않게 항목 밖에 둔다 */
function OptionRow({
  description,
  descId,
  children,
}: {
  description: string | undefined;
  descId: string | undefined;
  children: ReactElement;
}) {
  if (!description) return children;
  return (
    <div className="grid gap-0.5">
      {children}
      <span id={descId} className="pl-6 text-xs text-ui-muted">
        {description}
      </span>
    </div>
  );
}
