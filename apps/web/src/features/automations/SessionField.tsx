import { NativeSelect, Radio, RadioGroup, TextInput } from "@develma/ui";
import {
  type AutomationKind,
  type AutomationSession,
  periodAt,
  periodLabel,
  SESSION_EVERY_MAX,
  SESSION_UNITS,
  SESSIONS_PER_DAY_MAX,
  type SessionPeriod,
  type SessionUnit,
} from "@dodok/shared";
import { useId } from "react";
import { periodText, UNIT_LABEL } from "./copy";

/** `every` 는 적은 그대로 — 지우는 도중의 빈칸도 둔다 */
export type SessionDraft = { mode: AutomationSession["mode"]; every: string; unit: SessionUnit };

export const sessionDraftOf = (s: AutomationSession | undefined): SessionDraft => ({
  mode: s?.mode ?? "same",
  every: s?.mode === "period" ? String(s.period.every) : "1",
  unit: s?.mode === "period" ? s.period.unit : "day",
});

function periodOf({ every, unit }: SessionDraft): SessionPeriod | undefined {
  const n = Number(every);
  return /^\d+$/.test(every) && n >= 1 && n <= SESSION_EVERY_MAX[unit] ? { every: n, unit } : undefined;
}

/** 숫자가 틀렸으면 undefined */
export function sessionOf(d: SessionDraft): AutomationSession | undefined {
  if (d.mode !== "period") return { mode: d.mode };
  const period = periodOf(d);
  return period && { mode: "period", period };
}

/** 지금 게시하면 붙을 말. 이 브라우저가 모르는 시간대면 undefined */
function labelNow(period: SessionPeriod, since: Date | undefined, timeZone: string): string | undefined {
  const now = new Date();
  try {
    return periodLabel(period, periodAt(period, since ?? now, now, timeZone));
  } catch {
    return undefined;
  }
}

export function SessionField({
  value,
  onChange,
  name,
  kind,
  since,
  timeZone,
}: {
  value: SessionDraft;
  onChange: (next: SessionDraft) => void;
  name: string;
  kind: AutomationKind;
  /** 저장된 그대로일 때 그것을 고른 때 */
  since: Date | undefined;
  timeZone: string | undefined;
}) {
  const id = useId();
  const title = name.trim() || "이름";
  const period = periodOf(value);
  const label = period && timeZone ? labelNow(period, since, timeZone) : undefined;
  const invalid = value.mode === "period" && !period;
  const pick = (patch: Partial<SessionDraft>) => onChange({ ...value, mode: "period", ...patch });
  return (
    <div className="grid gap-2">
      {/* ui 의 `Field` 로 감싸면 안에 든 숫자와 단위 칸의 이름까지 「세션」이 된다 */}
      <div className="grid gap-1.5">
        <p id={`${id}-label`} className="text-sm font-medium">
          세션
        </p>
        <RadioGroup
          aria-labelledby={`${id}-label`}
          value={value.mode}
          onChange={(mode) => onChange({ ...value, mode: mode as SessionDraft["mode"] })}
        >
          <Radio value="same">
            <Option label="늘 같은 세션">
              ‘⚙ {title}’ 세션에 계속 게시합니다. 에이전트가 지난 대화를 이어 갑니다.
            </Option>
          </Radio>
          <div className="grid gap-1.5 pb-1">
            <Radio value="period">
              <Option label="기간마다 새 세션">
                {period
                  ? `${period.every === 1 && period.unit === "day" ? "하루" : periodText(period)}에 하나 만듭니다.${label ? ` 지금은 ‘${title} · ${label}’입니다.` : ""}`
                  : "기간마다 하나 만듭니다."}
              </Option>
            </Radio>
            {/* 라디오 묶음은 화살표 키로 고른 것을 옮긴다 — 숫자를 올리거나 단위를 고르는 키까지 가져가지 않게. 창을 닫는 Esc 는 지나가야 한다 */}
            <div
              className="flex items-center gap-2 pl-7 text-sm"
              onKeyDown={(e) => e.key.startsWith("Arrow") && e.stopPropagation()}
            >
              <TextInput
                type="number"
                min={1}
                max={SESSION_EVERY_MAX[value.unit]}
                step={1}
                inputMode="numeric"
                className="w-20"
                aria-label="기간의 숫자"
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? `${id}-error` : undefined}
                value={value.every}
                onChange={(e) => pick({ every: e.target.value })}
              />
              <NativeSelect
                aria-label="기간의 단위"
                className="w-24"
                value={value.unit}
                onChange={(e) => pick({ unit: e.target.value as SessionUnit })}
              >
                {SESSION_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {UNIT_LABEL[u]}
                  </option>
                ))}
              </NativeSelect>
              마다
            </div>
            {invalid && (
              <p id={`${id}-error`} role="alert" className="pl-7 text-xs text-ui-danger-text">
                1에서 {SESSION_EVERY_MAX[value.unit]} 사이의 숫자를 입력하세요
              </p>
            )}
          </div>
          <Radio value="each">
            <Option label="게시할 때마다 새 세션">
              {kind === "webhook"
                ? `요청마다 하나 만듭니다. 하루 ${SESSIONS_PER_DAY_MAX}개를 넘으면 마지막 세션에 게시합니다.`
                : "실행마다 하나 만듭니다."}
            </Option>
          </Radio>
        </RadioGroup>
      </div>
      {value.mode !== "same" && (
        <p className="text-xs text-ui-muted">
          {value.mode === "period"
            ? "기간이 바뀌면 에이전트가 지난 기간의 대화를 모르는 채로 시작합니다."
            : "에이전트가 지난 게시의 대화를 모르는 채로 시작합니다."}{" "}
          지난 세션은 저절로 닫히지 않습니다.
        </p>
      )}
    </div>
  );
}

function Option({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span className="grid min-w-0 py-0.5">
      <span>{label}</span>
      <span className="text-xs wrap-anywhere text-ui-muted">{children}</span>
    </span>
  );
}
