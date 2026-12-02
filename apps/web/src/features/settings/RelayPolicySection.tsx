import { type Agent, type Channel, DEFAULT_GATHER_TIMEOUT_MINUTES } from "@dodok/shared";
import { MinusIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { formError, validationField } from "@/api/formErrors";
import { useCanManage } from "@/api/queries";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Switch } from "@/ui/switch";
import { usePatchChannel } from "./mutations";
import { type RelayForm, type RelayFormField, fromForm, toForm } from "./relayPolicyForm";
import { useRegisterDraft } from "./draft";
import { DIRTY_FIELD, Saved, Section } from "./Section";

/**
 * 릴레이 정책(스펙 6.3): 턴 상한, 일일 실행 상한(빈칸 = 없음), 모아 받기 시간(빈칸 = 서버 기본 60분 — 위임 모아 받기 스펙 「시간 초과」), 허용 쌍. 저장은 패널 아래 저장 막대가 한다(`useRegisterDraft`). 「모든 에이전트끼리 허용」을 끄면
 * 채널 에이전트의 보내는 쪽(행) × 받는 쪽(열) 격자(대각선 없음). 검증 오류·서버 VALIDATION·CONFLICT 는 섹션 안, 그 밖은 전역 토스트.
 * admin 미만이면 값만 보이고 잠근다(팀 스펙 2장 — 릴레이 정책·일일 한도는 비용 설정이다)
 */
export function RelayPolicySection({ channel, agents }: { channel: Channel; agents: Agent[] }) {
  const locked = !useCanManage();
  const save = usePatchChannel(channel.id);
  const disabled = save.isPending || locked;
  const [draft, setDraft] = useState<RelayForm>();
  const [error, setError] = useState<{ message: string; field?: RelayFormField }>();
  const [saved, setSaved] = useState(false);
  const id = useId();
  // 잠겼으면 저장되지 않은 초안이 아니라 서버 값을 보인다(강등 직후 — `OverrideEditor` 와 같은 규칙)
  const form = (locked ? undefined : draft) ?? toForm(channel.relayPolicy);

  function edit(next: Partial<RelayForm>) {
    setDraft({ ...form, ...next });
    setError(undefined);
    setSaved(false);
  }

  function togglePair(from: string, to: string, on: boolean) {
    const rest = form.pairs.filter((p) => !(p.from === from && p.to === to));
    edit({ pairs: on ? [...rest, { from, to }] : rest });
  }

  /**
   * 행(`to` 가 null — 그 에이전트가 보내는 쌍 전부)이나 열(`from` 이 null — 받는 쌍 전부)을 한꺼번에 켜고 끈다.
   * 지금 채널 에이전트 사이의 쌍만 건드린다 — 채널에서 빠진 에이전트의 쌍은 남긴다(목록이 그랬듯)
   */
  function setPairs(from: string | null, to: string | null, on: boolean) {
    const targets = agents.flatMap((a) =>
      agents
        .filter((b) => b.id !== a.id && (from === null || a.id === from) && (to === null || b.id === to))
        .map((b) => ({ from: a.id, to: b.id })),
    );
    const hit = (p: { from: string; to: string }) => targets.some((t) => t.from === p.from && t.to === p.to);
    const rest = form.pairs.filter((p) => !hit(p));
    edit({ pairs: on ? [...rest, ...targets] : rest });
  }

  async function submit() {
    if (draft === undefined || locked) throw new Error("저장할 수 없는 초안");
    const sent = draft;
    const parsed = fromForm(sent);
    if (!parsed.ok) {
      setError({ message: parsed.error, field: parsed.field });
      throw new Error(parsed.error);
    }
    setError(undefined);
    try {
      await save.mutateAsync({ relayPolicy: parsed.policy });
    } catch (err) {
      const message = formError(err);
      // 서버 VALIDATION 도 가리킨 칸이 있으면 그 칸에 표시한다(`body — relayPolicy.dailyRunLimit: …`)
      if (message !== undefined)
        setError({
          message,
          field: validationField(message, ["dailyRunLimit", "maxRelayTurns", "gatherTimeoutMinutes"]),
        });
      throw err;
    }
    setDraft((cur) => (cur === sent ? undefined : cur));
    setSaved(true);
  }

  const dirty = dirtyFields(form, toForm(channel.relayPolicy));
  // 스텝퍼의 기준 — 칸이 숫자가 아니면(지우는 중) 0 에서, 범위 밖이면 그 끝에서 움직인다
  const typed = Number.parseInt(form.maxRelayTurns.trim(), 10);
  const turnsValue = Number.isNaN(typed) ? 0 : Math.min(Math.max(typed, 0), MAX_TURNS);
  const changed = Object.values(dirty).filter(Boolean).length;
  useRegisterDraft(
    "relay",
    locked || changed === 0
      ? null
      : { changed, save: submit, reset: () => (setDraft(undefined), setError(undefined)) },
  );

  /** 그 칸의 오류면 표시와 설명을 잇는다 */
  const fieldProps = (field: RelayFormField, hintId: string) =>
    error?.field === field
      ? { "aria-invalid": true as const, "aria-describedby": `${hintId} ${id}-error` }
      : { "aria-describedby": hintId };

  return (
    <Section title="릴레이 정책" locked={locked}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-turns`}>턴 상한</Label>
            <div className="flex items-center gap-1">
              <StepButton
                label="턴 상한 줄이기"
                disabled={disabled}
                atLimit={turnsValue <= 0}
                onStep={() => edit({ maxRelayTurns: String(turnsValue - 1) })}
              >
                <MinusIcon aria-hidden="true" />
              </StepButton>
              <Input
                id={`${id}-turns`}
                inputMode="numeric"
                value={form.maxRelayTurns}
                data-dirty={dirty.maxRelayTurns || undefined}
                className={cn("text-center tabular-nums", DIRTY_FIELD)}
                {...fieldProps("maxRelayTurns", `${id}-turns-hint`)}
                disabled={disabled}
                onChange={(e) => edit({ maxRelayTurns: e.target.value })}
              />
              <StepButton
                label="턴 상한 늘리기"
                disabled={disabled}
                atLimit={turnsValue >= MAX_TURNS}
                onStep={() => edit({ maxRelayTurns: String(turnsValue + 1) })}
              >
                <PlusIcon aria-hidden="true" />
              </StepButton>
            </div>
            <p id={`${id}-turns-hint`} className="text-xs text-muted-foreground">
              에이전트끼리 이어 부르는 횟수(0~32)
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-daily`}>일일 실행 상한</Label>
            <Input
              id={`${id}-daily`}
              inputMode="numeric"
              value={form.dailyRunLimit}
              placeholder="없음"
              data-dirty={dirty.dailyRunLimit || undefined}
              className={DIRTY_FIELD}
              {...fieldProps("dailyRunLimit", `${id}-daily-hint`)}
              disabled={disabled}
              onChange={(e) => edit({ dailyRunLimit: e.target.value })}
            />
            <p id={`${id}-daily-hint`} className="text-xs text-muted-foreground">
              비우면 상한 없음
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-gather`}>모아 받기 시간(분)</Label>
            <Input
              id={`${id}-gather`}
              inputMode="numeric"
              value={form.gatherTimeoutMinutes}
              placeholder={String(DEFAULT_GATHER_TIMEOUT_MINUTES)}
              data-dirty={dirty.gatherTimeoutMinutes || undefined}
              className={DIRTY_FIELD}
              {...fieldProps("gatherTimeoutMinutes", `${id}-gather-hint`)}
              disabled={disabled}
              onChange={(e) => edit({ gatherTimeoutMinutes: e.target.value })}
            />
            <p id={`${id}-gather-hint`} className="text-xs text-muted-foreground">
              다른 에이전트에게 맡긴 일의 결과를 기다리는 시간(1~1440). 비우면{" "}
              {DEFAULT_GATHER_TIMEOUT_MINUTES}분
            </p>
          </div>
        </div>
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <Label htmlFor={`${id}-all`}>모든 에이전트끼리 허용</Label>
            <p id={`${id}-all-hint`} className="text-xs text-muted-foreground">
              끄면 아래 표에서 고른 쌍만 서로 이어 부릅니다
            </p>
          </div>
          <Switch
            id={`${id}-all`}
            checked={form.allowAll}
            aria-describedby={`${id}-all-hint`}
            data-dirty={dirty.allowAll || undefined}
            className="data-dirty:ring-2 data-dirty:ring-primary/40"
            disabled={disabled}
            onCheckedChange={(allowAll) => edit({ allowAll })}
          />
        </div>
        {!form.allowAll && (
          <PairGrid
            agents={agents}
            form={form}
            disabled={disabled}
            onToggle={togglePair}
            onSetMany={setPairs}
          />
        )}
        {error && (
          <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
            {error.message}
          </p>
        )}
        {saved && <Saved />}
      </div>
    </Section>
  );
}

/** 스텝퍼의 끝 — `relayPolicyForm` 의 검증 한계(shared RelayPolicy 와 같은 0~32)와 같은 값 */
const MAX_TURNS = 32;

/**
 * 턴 상한 −/+ 단추. 끝에 닿으면 `disabled` 가 아니라 `aria-disabled` — 키보드로 눌러 끝까지 간 사람의 초점이 `<body>` 로 떨어지지 않게.
 * 권한·저장 중 잠금은 칸과 같이 `disabled`
 */
function StepButton({
  label,
  disabled,
  atLimit,
  onStep,
  children,
}: {
  label: string;
  disabled: boolean;
  atLimit: boolean;
  onStep: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="icon-sm"
      aria-label={label}
      disabled={disabled}
      aria-disabled={atLimit || undefined}
      className="shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      onClick={() => {
        if (!atLimit) onStep();
      }}
    >
      {children}
    </Button>
  );
}

/** 서버 값과 다른 칸 — 저장 막대의 수와 바뀐 칸 표시. 쌍은 순서를 보지 않고, 모두 허용이면 세지 않는다(보내지 않는다) */
function dirtyFields(form: RelayForm, server: RelayForm) {
  const key = (p: { from: string; to: string }) => `${p.from}>${p.to}`;
  const a = new Set(form.pairs.map(key));
  const b = new Set(server.pairs.map(key));
  return {
    maxRelayTurns: form.maxRelayTurns !== server.maxRelayTurns,
    dailyRunLimit: form.dailyRunLimit !== server.dailyRunLimit,
    gatherTimeoutMinutes: form.gatherTimeoutMinutes !== server.gatherTimeoutMinutes,
    allowAll: form.allowAll !== server.allowAll,
    pairs: !form.allowAll && (a.size !== b.size || [...a].some((p) => !b.has(p))),
  };
}

/**
 * 행 = 보내는 쪽, 열 = 받는 쪽. 체크한 쌍만 릴레이된다(비어 있으면 릴레이 없음). 머리 단추는 그 행·열을 모두 켜고,
 * 이미 모두 켜져 있으면 모두 끈다. 넓으면 표만 가로로 밀리고 머리 열은 붙어 있다
 */
function PairGrid({
  agents,
  form,
  disabled,
  onToggle,
  onSetMany,
}: {
  agents: Agent[];
  form: RelayForm;
  disabled: boolean;
  onToggle: (from: string, to: string, on: boolean) => void;
  onSetMany: (from: string | null, to: string | null, on: boolean) => void;
}) {
  const id = useId();
  if (agents.length < 2) {
    return <p className="text-xs text-muted-foreground">에이전트가 둘 이상 있어야 쌍을 고를 수 있습니다.</p>;
  }
  const has = (from: string, to: string) => form.pairs.some((p) => p.from === from && p.to === to);
  const others = (self: string) => agents.filter((a) => a.id !== self);
  const rowFull = (from: string) => others(from).every((to) => has(from, to.id));
  const colFull = (to: string) => others(to).every((from) => has(from.id, to));
  const headButton = "h-auto px-1.5 py-0.5 font-normal whitespace-nowrap";
  return (
    <div className="flex flex-col gap-1">
      <p id={`${id}-caption`} className="text-xs text-muted-foreground">
        행이 보내는 쪽, 열이 받는 쪽입니다
      </p>
      {/* relative: 폼 안 Radix 체크박스의 숨은 input(absolute)이 이 감싸개 밖을 기준 삼으면 스크롤에 안 갇혀 페이지를 넓힌다 */}
      <div className="relative max-w-full overflow-x-auto rounded-md border">
        <table aria-label="허용 쌍" aria-describedby={`${id}-caption`} className="border-collapse text-sm">
          <thead>
            <tr>
              <th scope="col" className="sticky left-0 z-10 bg-background p-1 text-left text-xs font-normal">
                <span className="text-muted-foreground">보냄 ↓ 받음 →</span>
              </th>
              {agents.map((to) => (
                <th key={to.id} scope="col" className="p-1 text-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={headButton}
                    disabled={disabled}
                    aria-label={`@${to.handle} 가 받는 쌍 모두`}
                    onClick={() => onSetMany(null, to.id, !colFull(to.id))}
                  >
                    @{to.handle}
                  </Button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {agents.map((from) => (
              <tr key={from.id} className="border-t">
                <th scope="row" className="sticky left-0 z-10 bg-background p-1 text-left">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={headButton}
                    disabled={disabled}
                    aria-label={`@${from.handle} 가 보내는 쌍 모두`}
                    onClick={() => onSetMany(from.id, null, !rowFull(from.id))}
                  >
                    @{from.handle}
                  </Button>
                </th>
                {agents.map((to) => (
                  <td key={to.id} className="p-1 text-center">
                    {to.id === from.id ? (
                      <span aria-hidden="true" className="text-muted-foreground">
                        —
                      </span>
                    ) : (
                      <Checkbox
                        aria-label={`@${from.handle} → @${to.handle}`}
                        checked={has(from.id, to.id)}
                        disabled={disabled}
                        onCheckedChange={(on) => onToggle(from.id, to.id, on === true)}
                      />
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
