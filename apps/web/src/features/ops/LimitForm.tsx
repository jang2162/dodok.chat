import { Button, Meter, TextInput } from "@develma/ui";
import { Field } from "@/ui/field";
import type { OpsStatus } from "@dodok/shared";
import { type FormEvent, useId, useState } from "react";
import { ApiRequestError } from "@/api/http";
import { Section } from "@/features/setup/sections";

import { useSaveRunLimit } from "./mutations";

/** shared OpsSettingsPatch 와 같은 범위 — 서버 VALIDATION 보다 먼저 막는다 */
const MIN = 1;
const MAX = 10_000;
export const LIMIT_RANGE_ERROR = `${MIN}~${MAX} 사이 정수로 적거나 비워 두세요(비우면 무제한)`;

const NUM = new Intl.NumberFormat("ko-KR");

/** 칸 → 저장할 값. 빈칸은 무제한(null), 범위 밖·정수 아님은 undefined */
export function parseLimit(text: string): number | null | undefined {
  const t = text.trim();
  if (t === "") return null;
  if (!/^\d+$/.test(t)) return undefined;
  const n = Number(t);
  return n >= MIN && n <= MAX ? n : undefined;
}

function Usage({ status }: { status: OpsStatus }) {
  const { runsToday, dailyRunLimit: limit } = status;
  if (limit === null) return <p className="text-sm">오늘 {NUM.format(runsToday)}회 · 무제한</p>;
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm">
        오늘 {NUM.format(runsToday)} / {NUM.format(limit)}회
      </p>
      <Meter
        aria-label="오늘 사용량"
        value={Math.min(runsToday, limit)}
        maxValue={limit}
        color={runsToday >= limit ? "danger" : "primary"}
      />
    </div>
  );
}

/**
 * 한도(스펙 7장): 워크스페이스 일일 런 상한(비우면 무제한)과 오늘 사용량 막대. 채널별 한도는 채널 설정에 있다.
 * 검증 오류·서버 거절은 섹션 안에 그린다
 */
export function LimitForm({ status }: { status: OpsStatus }) {
  const save = useSaveRunLimit();
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const value = draft ?? (status.dailyRunLimit === null ? "" : String(status.dailyRunLimit));

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (save.isPending) return;
    const limit = parseLimit(value);
    if (limit === undefined) {
      setError(LIMIT_RANGE_ERROR);
      return;
    }
    setError(undefined);
    save.mutate(limit, {
      onSuccess: () => {
        setDraft(undefined);
        setSaved(true);
      },
      onError: (err) =>
        setError(
          `저장하지 못했습니다 — ${err instanceof ApiRequestError ? err.message : "서버 연결을 확인하세요"}`,
        ),
    });
  }

  return (
    <Section title="한도">
      <Usage status={status} />
      {status.blockedToday > 0 && (
        <p className="text-sm text-ui-danger-text">
          오늘 워크스페이스 상한으로 막힌 런 {NUM.format(status.blockedToday)}회
        </p>
      )}
      <form onSubmit={submit} noValidate className="flex flex-col gap-1.5">
        <Field
          label="워크스페이스 일일 런 상한"
          description="비우면 무제한."
          errorMessage={error}
          isInvalid={error !== undefined}
        >
          <div className="flex flex-wrap items-center gap-2">
            <TextInput
              inputMode="numeric"
              placeholder="무제한"
              className="w-32"
              value={value}
              disabled={save.isPending}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(undefined);
                setSaved(false);
              }}
            />
            <Button size="sm" type="submit" disabled={save.isPending}>
              {save.isPending ? "저장 중…" : "저장"}
            </Button>
            <span role="status" className="text-xs text-ui-muted">
              {saved ? "저장했습니다" : ""}
            </span>
          </div>
        </Field>
      </form>
    </Section>
  );
}
