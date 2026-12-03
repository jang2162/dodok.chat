import {
  type AppMcpMode,
  RUNNER_PERMISSION_MODES,
  RunnerProgram,
  type RunnerCeilingView,
  type RunnerPermissionMode,
  type RunnerSettings,
  type RunnerSettingsProgram,
  type RunnerSettingsRoot,
  type RunnerSettingsRootStatus,
} from "@dodok/shared";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { ApiRequestError } from "@/api/http";
import { DetailCard } from "@/features/connections/DetailCard";
import { DetailPending } from "@/features/connections/NotFoundDetail";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Switch } from "@/ui/switch";
import { PERMISSION_MODE_LABEL, runnerRequestError } from "./copy";
import { useCheckRunnerPath, useSaveRunnerSettings } from "./mutations";
import { PROGRAM_META } from "./programMeta";
import { type RunnerSettingsView, useRunnerSettings } from "./queries";

/** 계획 Task 6 이 고정한 문구 */
export const CEILING_NOTE = "이 러너는 머신의 보안 천장 안에서만 바뀝니다";
export const CLIPPED = "천장으로 제한됨";
export const UNSUPPORTED = "이 러너 판본은 앱 설정을 받지 않습니다 — 러너를 업데이트하세요";
export const PATH_UNCHECKED = "러너가 꺼져 있어 확인하지 못했습니다 — 저장하면 다시 붙을 때 확인합니다";
export const APP_MCP_ALL_WARNING =
  "앱의 러너 주인·admin 을 이 머신에서 코드를 돌려도 되는 사람으로 믿는다는 뜻입니다";
export const CEILING_ROOT_AS_IS = "천장 루트 그대로";
export const CONFLICT = "다른 곳에서 설정이 바뀌었습니다 — 다시 불러온 뒤 고쳐 주세요";

const ROOT_STATUS: Record<Exclude<RunnerSettingsRootStatus, "ok">, string> = {
  outside_ceiling: "천장 밖",
  missing: "루트 없음",
  not_directory: "디렉터리 아님",
};

const PATH_REASON: Record<"missing" | "not_directory" | "outside_ceiling", string> = {
  missing: "그 경로가 러너 머신에 없습니다",
  not_directory: "그 경로는 디렉터리가 아닙니다",
  outside_ceiling: "그 경로는 머신의 보안 천장 밖입니다",
};

const APP_MCP_LABEL: Record<AppMcpMode, string> = {
  off: "off — 앱 MCP 를 붙이지 않음",
  http: "http — 앱 MCP 를 HTTP 로만",
  all: "all — 명령 실행 MCP 까지",
};

/** 승인 카드 없이 도는 권한 상한 — 이것으로 올리는 저장은 확인을 거친다 */
const WIDE_MODES: readonly RunnerPermissionMode[] = ["auto", "bypassPermissions"];

const SELECT =
  "h-9 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50";

/** 새 루트의 임시 id — 서버가 새 id 를 짓는다(있는 id 는 그대로 둔다) */
const NEW_ROOT_PREFIX = "new-";

const DEFAULT_PROGRAM: RunnerSettingsProgram = {
  enabled: true,
  maxPermissionMode: "default",
  disallowedTools: [],
  allowedToolsCeiling: null,
  allowOutsideWorkdir: false,
};

/** 루트 자리 — 경로, 천장 루트 그대로, 또는 `천장 루트 라벨/상대 경로` */
function rootPlace(root: RunnerSettingsRoot, ceiling: RunnerCeilingView | null | undefined): string {
  if (root.source.kind === "path") return root.source.path;
  if (root.source.relPath === "") return CEILING_ROOT_AS_IS;
  const ceilingId = root.source.ceilingRootId;
  const label = ceiling?.roots?.find((r) => r.id === ceilingId)?.label ?? ceilingId;
  return `${label}/${root.source.relPath}`;
}

/**
 * 저장이 무엇을 넓히는가 — 루트 추가, 권한 상한 auto·bypassPermissions, 밖 접근 켜기, 앱 MCP all(스펙 「권한」). 한 줄씩, 없으면 빈
 * 목록(확인 대화상자 없이 보낸다)
 */
export function wideningLines(
  saved: RunnerSettings,
  draft: RunnerSettings,
  ceiling: RunnerCeilingView | null | undefined,
): string[] {
  const lines: string[] = [];
  const savedRootIds = new Set(saved.roots.map((r) => r.id));
  for (const root of draft.roots)
    if (!savedRootIds.has(root.id))
      lines.push(`루트 추가 ${rootPlace(root, ceiling)} — 에이전트가 이 폴더에서 돌 수 있습니다`);
  for (const program of RunnerProgram.options) {
    const next = draft.programs[program];
    if (!next?.enabled) continue;
    const before = saved.programs[program]?.enabled ? saved.programs[program] : undefined;
    const name = PROGRAM_META[program].name;
    if (WIDE_MODES.includes(next.maxPermissionMode) && before?.maxPermissionMode !== next.maxPermissionMode)
      lines.push(`${name} 권한 상한 ${next.maxPermissionMode} — 승인 카드 없이 도구를 씁니다`);
    if (next.allowOutsideWorkdir && !before?.allowOutsideWorkdir)
      lines.push(`${name} 작업 디렉터리 밖 접근 허용 — 프로젝트 폴더 밖 파일에 닿을 수 있습니다`);
  }
  if (draft.appMcp === "all" && saved.appMcp !== "all") lines.push(`앱 MCP all — ${APP_MCP_ALL_WARNING}`);
  return lines;
}

/** 쉼표로 가른 도구 이름 */
const parseTools = (text: string) =>
  text
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");

/**
 * 러너 상세의 「실행 설정」 카드(러너 설정 앱 스펙 「동작」, 계획 Task 6) — 서버가 정본인 러너 설정을 고친다. 실효값 판정은 러너가 하고
 * (report), 천장으로 깎인 칸은 「천장으로 제한됨」. 고친 것은 초안에 모았다가 「저장」으로 한 번에 보낸다 — 넓히는 저장은 확인
 * 대화상자를 거친다. 옛 러너(supported false)·편집 권한 없는 사람은 읽기 전용
 */
export function RunnerSettingsCard({ runnerId, editable }: { runnerId: string; editable: boolean }) {
  const query = useRunnerSettings(runnerId);
  return (
    <DetailCard title="실행 설정">
      {query.data ? (
        <SettingsBody
          runnerId={runnerId}
          view={query.data}
          editable={editable && query.data.supported}
          reload={() => query.refetch()}
        />
      ) : (
        <DetailPending failed={query.isError} retry={() => void query.refetch()} />
      )}
    </DetailCard>
  );
}

function SettingsBody({
  runnerId,
  view,
  editable,
  reload,
}: {
  runnerId: string;
  view: RunnerSettingsView;
  editable: boolean;
  reload: () => Promise<{ data?: RunnerSettingsView | undefined }>;
}) {
  const save = useSaveRunnerSettings(runnerId);
  // 초안과 그 바탕 — 바탕 버전은 다음 저장의 baseVersion
  const [base, setBase] = useState({ version: view.version, settings: view.settings });
  const [draft, setDraft] = useState(view.settings);
  // 도구 입력 칸을 초안과 함께 되돌리는 열쇠
  const [resetKey, setResetKey] = useState(0);
  const [confirmLines, setConfirmLines] = useState<string[] | null>(null);
  const [error, setError] = useState<{ conflict: boolean; text: string } | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(base.settings);

  const reset = (next: { version: number; settings: RunnerSettings }) => {
    setBase(next);
    setDraft(next.settings);
    setResetKey((k) => k + 1);
  };

  // 고치지 않은 채면 새로 받은 값(다른 탭의 저장·러너 보고)을 따라간다. 고치는 중이면 그대로 두고, 저장이 409 로 알린다
  useEffect(() => {
    if (!dirty && view.version !== base.version) reset({ version: view.version, settings: view.settings });
  }, [view.version]);

  const report = view.report;
  // 러너가 꺼져 report 가 없으면 서버가 저장해 둔 마지막 천장 보기로 — 천장 루트를 둔 러너에 경로 입력을 띄우지 않는다
  const ceiling = report ? report.ceiling : (view.ceiling ?? null);
  const clipped = new Set(report?.clipped ?? []);
  const statusOf = (id: string) => report?.roots.find((r) => r.id === id)?.status;

  const send = () => {
    setError(null);
    save.mutate(
      { settings: draft, baseVersion: base.version },
      {
        onSuccess: (next) => {
          setConfirmLines(null);
          reset({ version: next.version, settings: next.settings });
        },
        onError: (e) => {
          setConfirmLines(null);
          if (e instanceof ApiRequestError && e.status === 409) setError({ conflict: true, text: CONFLICT });
          else
            setError({
              conflict: false,
              text: runnerRequestError(e) ?? (e instanceof Error ? e.message : "저장하지 못했습니다"),
            });
        },
      },
    );
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const lines = wideningLines(base.settings, draft, ceiling);
    if (lines.length > 0) setConfirmLines(lines);
    else send();
  };

  const reloadNow = async () => {
    const { data } = await reload();
    if (data) reset({ version: data.version, settings: data.settings });
    setError(null);
  };

  const setProgram = (program: RunnerProgram, patch: Partial<RunnerSettingsProgram>) =>
    setDraft((d) => ({
      ...d,
      programs: { ...d.programs, [program]: { ...(d.programs[program] ?? DEFAULT_PROGRAM), ...patch } },
    }));

  return (
    <form className="flex flex-col gap-4 text-sm" onSubmit={submit} aria-label="러너 설정">
      {!view.supported && <p className="text-muted-foreground">{UNSUPPORTED}</p>}
      {ceiling && <CeilingSummary ceiling={ceiling} />}
      <fieldset disabled={!editable || save.isPending} className="flex min-w-0 flex-col gap-4">
        <section className="flex flex-col gap-2">
          <h3 className="font-medium">루트</h3>
          {draft.roots.length === 0 ? (
            <p className="text-muted-foreground">루트가 없습니다.</p>
          ) : (
            <ul aria-label="루트" className="flex flex-col divide-y rounded-md border">
              {draft.roots.map((root) => {
                const status = statusOf(root.id);
                return (
                  <li key={root.id} aria-label={root.label} className="flex items-center gap-2 px-3 py-2">
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="font-medium">{root.label}</span>
                      <span className="font-mono text-xs break-all text-muted-foreground">
                        {rootPlace(root, ceiling)}
                      </span>
                    </div>
                    {status && status !== "ok" && (
                      <span className="text-xs text-destructive">{ROOT_STATUS[status]}</span>
                    )}
                    {editable && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`${root.label} 빼기`}
                        onClick={() =>
                          setDraft((d) => ({ ...d, roots: d.roots.filter((r) => r.id !== root.id) }))
                        }
                      >
                        빼기
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {editable && (
            <AddRoot
              runnerId={runnerId}
              ceiling={ceiling}
              taken={draft.roots.map((r) => r.id)}
              onAdd={(root) => setDraft((d) => ({ ...d, roots: [...d.roots, root] }))}
            />
          )}
        </section>

        <Field label="동시 실행 수" clipped={clipped.has("maxConcurrentRuns")}>
          {(id) => (
            <RunsInput
              key={resetKey}
              id={id}
              value={draft.maxConcurrentRuns}
              onChange={(n) => setDraft((d) => ({ ...d, maxConcurrentRuns: n }))}
            />
          )}
        </Field>

        <SwitchRow
          label="둘러보기"
          clipped={clipped.has("browse")}
          checked={draft.browse}
          onChange={(browse) => setDraft((d) => ({ ...d, browse }))}
        />

        <Field label="앱 MCP" clipped={clipped.has("appMcp")}>
          {(id) => (
            <>
              <select
                id={id}
                className={SELECT}
                value={draft.appMcp}
                onChange={(e) => setDraft((d) => ({ ...d, appMcp: e.target.value as AppMcpMode }))}
              >
                {(["off", "http", "all"] as const).map((mode) => (
                  <option key={mode} value={mode}>
                    {APP_MCP_LABEL[mode]}
                  </option>
                ))}
              </select>
              {draft.appMcp === "all" && <p className="text-xs text-destructive">{APP_MCP_ALL_WARNING}</p>}
            </>
          )}
        </Field>

        {RunnerProgram.options.map((program) => (
          <ProgramFields
            key={`${program}-${resetKey}`}
            program={program}
            value={draft.programs[program]}
            clipped={clipped}
            onChange={(patch) => setProgram(program, patch)}
          />
        ))}
      </fieldset>

      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
          <p>{error.text}</p>
          {error.conflict && (
            <Button type="button" size="sm" variant="outline" onClick={() => void reloadNow()}>
              다시 불러오기
            </Button>
          )}
        </div>
      )}

      {editable && (
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
            {save.isPending ? "저장하는 중…" : "저장"}
          </Button>
          {dirty && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={save.isPending}
              onClick={() => reset(base)}
            >
              되돌리기
            </Button>
          )}
        </div>
      )}

      <Dialog
        open={confirmLines !== null}
        onOpenChange={(open) => !open && !save.isPending && setConfirmLines(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>설정을 넓힐까요?</DialogTitle>
            <DialogDescription>저장하면 이 러너에서 아래가 열립니다.</DialogDescription>
          </DialogHeader>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
            {confirmLines?.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="outline" disabled={save.isPending} onClick={() => setConfirmLines(null)}>
              취소
            </Button>
            <Button variant="destructive" disabled={save.isPending} onClick={send}>
              {save.isPending ? "저장하는 중…" : "넓혀서 저장"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  );
}

/** 머신 천장(읽기 전용) — 적은 칸만 */
function CeilingSummary({ ceiling }: { ceiling: RunnerCeilingView }) {
  const items: string[] = [];
  if (ceiling.roots)
    items.push(`루트 ${ceiling.roots.length === 0 ? "금지" : ceiling.roots.map((r) => r.label).join(" · ")}`);
  if (ceiling.maxConcurrentRuns !== undefined) items.push(`동시 실행 수 ${ceiling.maxConcurrentRuns}`);
  if (ceiling.browse !== undefined) items.push(`둘러보기 ${ceiling.browse ? "켜짐" : "꺼짐"}`);
  if (ceiling.appMcp !== undefined) items.push(`앱 MCP ${ceiling.appMcp}`);
  if (ceiling.programs) {
    for (const program of RunnerProgram.options) {
      const p = ceiling.programs[program];
      const name = PROGRAM_META[program].name;
      if (!p) {
        items.push(`${name} 금지`);
        continue;
      }
      if (p.maxPermissionMode) items.push(`${name} 권한 상한 ${p.maxPermissionMode}`);
      if (p.disallowedTools?.length) items.push(`${name} 금지 도구 ${p.disallowedTools.join(", ")}`);
      if (p.allowedToolsCeiling)
        items.push(`${name} 허용 도구 상한 ${p.allowedToolsCeiling.join(", ") || "없음"}`);
      if (p.allowOutsideWorkdir !== undefined)
        items.push(`${name} 작업 디렉터리 밖 접근 ${p.allowOutsideWorkdir ? "허용" : "막음"}`);
    }
  }
  return (
    <div className="flex flex-col gap-1 rounded-md border bg-muted/40 px-3 py-2">
      <p>{CEILING_NOTE}</p>
      <ul aria-label="머신 천장" className="flex flex-col text-xs text-muted-foreground">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/** 루트 더하기 — 천장에 루트가 있는 러너는 천장 루트 + 상대 경로, 없으면 경로를 받아 러너에 확인한 뒤 초안에 더한다 */
function AddRoot({
  runnerId,
  ceiling,
  taken,
  onAdd,
}: {
  runnerId: string;
  ceiling: RunnerCeilingView | null;
  taken: string[];
  onAdd: (root: RunnerSettingsRoot) => void;
}) {
  const ids = useId();
  const check = useCheckRunnerPath(runnerId);
  const ceilingRoots = ceiling?.roots;
  const [path, setPath] = useState("");
  const [label, setLabel] = useState("");
  const [ceilingRootId, setCeilingRootId] = useState(ceilingRoots?.[0]?.id ?? "");
  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);

  const newId = () => {
    let n = taken.length + 1;
    while (taken.includes(`${NEW_ROOT_PREFIX}${n}`)) n += 1;
    return `${NEW_ROOT_PREFIX}${n}`;
  };
  const labelOr = (fallback: string) => (label.trim() || fallback || "루트").slice(0, 64);
  const done = (root: RunnerSettingsRoot, text: string | null) => {
    onAdd(root);
    setPath("");
    setLabel("");
    setNote(text === null ? null : { error: false, text });
  };

  const add = () => {
    const value = path.trim();
    if (ceilingRoots) {
      if (!ceilingRootId) return;
      const ceilingLabel = ceilingRoots.find((r) => r.id === ceilingRootId)?.label ?? ceilingRootId;
      const relPath = value.replace(/^\/+|\/+$/g, "");
      done(
        {
          id: newId(),
          label: labelOr(relPath.split("/").at(-1) || ceilingLabel),
          source: { kind: "ceiling", ceilingRootId, relPath },
        },
        null,
      );
      return;
    }
    if (value === "") return;
    setNote(null);
    check.mutate(value, {
      onSuccess: (result) => {
        if (result.ok === false) {
          setNote({ error: true, text: PATH_REASON[result.reason] });
          return;
        }
        const root: RunnerSettingsRoot = {
          id: newId(),
          label: labelOr(value.replace(/\/+$/, "").split("/").at(-1) ?? ""),
          source: { kind: "path", path: value },
        };
        done(root, result.ok === null ? PATH_UNCHECKED : null);
      },
      onError: (e) =>
        setNote({
          error: true,
          text: runnerRequestError(e) ?? (e instanceof Error ? e.message : "확인하지 못했습니다"),
        }),
    });
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-dashed p-3">
      <div className="flex flex-wrap items-end gap-2">
        {ceilingRoots && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${ids}-ceiling`}>천장 루트</Label>
            <select
              id={`${ids}-ceiling`}
              className={SELECT}
              value={ceilingRootId}
              onChange={(e) => setCeilingRootId(e.target.value)}
            >
              {ceilingRoots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="flex min-w-40 flex-1 flex-col gap-1">
          <Label htmlFor={`${ids}-path`}>{ceilingRoots ? "상대 경로" : "루트 경로"}</Label>
          <Input
            id={`${ids}-path`}
            value={path}
            placeholder={ceilingRoots ? "비우면 천장 루트 그대로" : "~/src 또는 /srv/app"}
            onChange={(e) => setPath(e.target.value)}
          />
        </div>
        <div className="flex w-36 flex-col gap-1">
          <Label htmlFor={`${ids}-label`}>루트 이름</Label>
          <Input
            id={`${ids}-label`}
            value={label}
            maxLength={64}
            placeholder="폴더 이름"
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={check.isPending || (!ceilingRoots && path.trim() === "")}
          onClick={add}
        >
          {check.isPending ? "확인하는 중…" : "루트 더하기"}
        </Button>
      </div>
      {note && (
        <p className={note.error ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
          {note.text}
        </p>
      )}
    </div>
  );
}

/** 동시 실행 수 — 지우고 다시 치는 동안의 빈 칸·범위 밖 값은 칸에만 두고, 1~16 일 때만 초안에 넣는다 */
function RunsInput({ id, value, onChange }: { id: string; value: number; onChange: (n: number) => void }) {
  const [text, setText] = useState(String(value));
  return (
    <Input
      id={id}
      type="number"
      min={1}
      max={16}
      className="w-24"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value !== "" && Number.isInteger(n) && n >= 1 && n <= 16) onChange(n);
      }}
    />
  );
}

function ClippedMark({ on }: { on: boolean }) {
  return on ? <span className="text-xs text-amber-700 dark:text-amber-400">{CLIPPED}</span> : null;
}

function Field({
  label,
  clipped,
  children,
}: {
  label: string;
  clipped: boolean;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Label htmlFor={id}>{label}</Label>
        <ClippedMark on={clipped} />
      </div>
      {children(id)}
    </div>
  );
}

function SwitchRow({
  label,
  clipped,
  checked,
  onChange,
}: {
  label: string;
  clipped: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      <Label htmlFor={id}>{label}</Label>
      <ClippedMark on={clipped} />
    </div>
  );
}

/** 프로그램 하나 — 켜기·권한 상한·금지 도구·허용 도구 상한·밖 접근. 꺼져 있으면 켜기만 */
function ProgramFields({
  program,
  value,
  clipped,
  onChange,
}: {
  program: RunnerProgram;
  value: RunnerSettingsProgram | undefined;
  clipped: Set<string>;
  onChange: (patch: Partial<RunnerSettingsProgram>) => void;
}) {
  const name = PROGRAM_META[program].name;
  const key = (field: string) => `programs.${program}.${field}`;
  const on = value?.enabled === true;
  const [disallowed, setDisallowed] = useState((value?.disallowedTools ?? []).join(", "));
  const [allowed, setAllowed] = useState((value?.allowedToolsCeiling ?? []).join(", "));
  const ceilingId = useId();
  return (
    <fieldset aria-label={name} className="flex min-w-0 flex-col gap-2 rounded-md border p-3">
      <SwitchRow
        label={`${name} 켜기`}
        clipped={clipped.has(key("enabled"))}
        checked={on}
        onChange={(enabled) => onChange({ enabled })}
      />
      {on && value && (
        <>
          <Field label={`${name} 권한 상한`} clipped={clipped.has(key("maxPermissionMode"))}>
            {(id) => (
              <select
                id={id}
                className={SELECT}
                value={value.maxPermissionMode}
                onChange={(e) => onChange({ maxPermissionMode: e.target.value as RunnerPermissionMode })}
              >
                {RUNNER_PERMISSION_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {PERMISSION_MODE_LABEL[mode]}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label={`${name} 금지 도구`} clipped={clipped.has(key("disallowedTools"))}>
            {(id) => (
              <Input
                id={id}
                value={disallowed}
                placeholder="쉼표로 가름 — 예: Bash, WebFetch"
                onChange={(e) => {
                  setDisallowed(e.target.value);
                  onChange({ disallowedTools: parseTools(e.target.value) });
                }}
              />
            )}
          </Field>
          <div className="flex items-center gap-2">
            <Checkbox
              id={ceilingId}
              checked={value.allowedToolsCeiling !== null}
              onCheckedChange={(checked) =>
                onChange({ allowedToolsCeiling: checked === true ? parseTools(allowed) : null })
              }
            />
            <Label htmlFor={ceilingId}>{name} 허용 도구 상한 두기</Label>
            <ClippedMark on={clipped.has(key("allowedToolsCeiling"))} />
          </div>
          {value.allowedToolsCeiling !== null && (
            <Field label={`${name} 허용 도구 상한`} clipped={false}>
              {(id) => (
                <Input
                  id={id}
                  value={allowed}
                  placeholder="쉼표로 가름 — 비우면 도구를 쓰지 않음"
                  onChange={(e) => {
                    setAllowed(e.target.value);
                    onChange({ allowedToolsCeiling: parseTools(e.target.value) });
                  }}
                />
              )}
            </Field>
          )}
          <SwitchRow
            label={`${name} 작업 디렉터리 밖 접근 허용`}
            clipped={clipped.has(key("allowOutsideWorkdir"))}
            checked={value.allowOutsideWorkdir}
            onChange={(allowOutsideWorkdir) => onChange({ allowOutsideWorkdir })}
          />
        </>
      )}
    </fieldset>
  );
}
