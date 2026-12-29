import { Alert, Badge, Button, Radio, RadioGroup, Segment, SegmentedControl, TextInput } from "@develma/ui";
import { Field } from "@/ui/field";
import { isSelectableRoot, RunnerRelPath, type RunnerSummary } from "@dodok/shared";
import { FolderIcon, GitBranchIcon, PlusIcon } from "lucide-react";
import { type FormEvent, type RefObject, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiRequestError } from "@/api/http";
import { qk } from "@/api/queries";

import {
  BROWSE_OFF,
  CHECK_REASON,
  PROJECT_LABEL_MAX,
  PROJECT_LABEL_RULE,
  RUNNER_OFFLINE,
  runnerRequestError,
} from "./copy";
import { useCreateRunnerProject } from "./mutations";
import { useRunnerFs } from "./queries";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/** 둘러보기 목록이 잘렸을 때(러너 fs.list 는 이름순 500개) */
export const TRUNCATED_NOTE = "500개까지만 보입니다. 찾는 디렉터리가 없으면 경로를 직접 입력하세요.";
/** 직접 입력한 경로가 shared `RunnerRelPath` 밖 */
export const REL_PATH_RULE = "루트 안의 상대 경로를 입력하세요. 예: website/admin";
/** 둘러보기 429 — 서버가 사용자당 분당 60번으로 막는다(`LIMITS.runnerBrowsePerMin`) */
export const BROWSE_RATE_LIMITED = "잠시 뒤 다시 시도하세요. 둘러보기는 1분에 60번까지입니다.";
/** 둘러보기 줄의 이름이 `RunnerRelPath` 를 못 지난다(\·NUL 이 든 이름 — macOS·Linux 에서는 쓸 수 있다) */
export const UNUSABLE_NAME = "사용할 수 없는 문자(\\ 등)가 있습니다. 디렉터리 이름을 변경하세요.";
/** 열린 대화상자의 러너가 붙어 있지만 루트를 하나도 알리지 않는다 */
export const NO_ROOTS =
  "사용할 수 있는 루트가 없습니다. 러너 상세의 실행 설정에서 루트를 추가하거나 확인하세요.";

/** 고른 자리 — `git` 은 둘러보기에서 고른 디렉터리만 안다(직접 입력·루트 자신은 모른다) */
export type Picked = {
  /** 직접 입력으로 골랐다 — 「뒤로」 가면 거기로 돌아간다 */
  typed: boolean;
  rootId: string;
  relPath: string;
  git?: boolean;
};

/** 더하기 실패 문구 — 서버가 먼저 러너 project.check 를 묻는다(실패면 400 `details.reason`) */
function createError(e: unknown): string {
  const transport = runnerRequestError(e);
  if (transport) return transport;
  if (e instanceof ApiRequestError) {
    const reason = e.details?.reason;
    if (e.code === "VALIDATION" && typeof reason === "string" && reason in CHECK_REASON)
      return CHECK_REASON[reason as keyof typeof CHECK_REASON];
    if (e.code === "VALIDATION") return e.details?.field === "label" ? PROJECT_LABEL_RULE : REL_PATH_RULE;
    if (e.code === "CONFLICT") return "이 위치에 프로젝트가 이미 있거나 러너 토큰이 폐기되었습니다";
  }
  return "프로젝트를 추가하지 못했습니다. 다시 시도하세요.";
}

/** 서버가 비워 둔 라벨에 붙이는 이름 — 경로 마지막 성분, 루트 자신이면 루트 라벨 */
const defaultLabel = (picked: Picked, rootLabel: string) => picked.relPath.split("/").at(-1) || rootLabel;

/**
 * 「프로젝트 추가」(러너 일반화 스펙 7장) — 루트 고르기 → 둘러보기(빵 부스러기·git 표시) 또는 상대 경로 직접 입력 → 자리와 이름을
 * 보고 더하기. 자리의 확인(project.check)은 더하기가 한다 — 따로 묻는 경로가 없다. 그래서 확인 실패 사유는 더하기 결과에 보인다.
 * 러너가 둘러보기를 껐으면(hello `browse: false` 또는 fs 403) 직접 입력만 남는다. 붙어 있지 않은 러너면 열 수 없다
 */
export function AddProjectDialog({
  runner,
  triggerRef,
  triggerVariant = "default",
}: {
  runner: RunnerSummary;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** 카드 머리에 둘 때는 고스트(연결 재설계 스펙 목표 3) — 기본은 지금의 주요 버튼 */
  triggerVariant?: "default" | "ghost";
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const create = useCreateRunnerProject(runner.id);
  const [picked, setPicked] = useState<Picked>();
  const [last, setLast] = useState<Picked>();
  // 마지막 보고가 쓸 수 없다고 한 루트(없음·디렉터리 아님·천장 밖)는 고르지 않는다 — 「확인 전」은 러너가 판정한다
  const roots = runner.roots.filter(isSelectableRoot);
  const live = runner.connected && !runner.revoked && roots.length > 0;
  const root = roots.find((r) => r.id === picked?.rootId) ?? roots[0];

  function onOpenChange(next: boolean) {
    if (!next && create.isPending) return;
    if (next) {
      // 지난번에 받은 둘러보기는 버린다 — 그새 디렉터리가 바뀌었을 수 있다
      qc.removeQueries({ queryKey: qk.runnerFsOf(runner.id) });
      setPicked(undefined);
      setLast(undefined);
      create.reset();
    }
    setOpen(next);
  }

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      trigger={
        <Button
          size="sm"
          ref={triggerRef}
          disabled={!live}
          {...(triggerVariant === "ghost" ? { color: "neutral", buttonStyle: "plain" } : {})}
        >
          <PlusIcon />
          프로젝트 추가
        </Button>
      }
      title={<>프로젝트 추가: {runner.label}</>}
      busy={create.isPending}
      size="xl"
    >
      {!runner.connected || runner.revoked ? (
        // 열어 둔 사이에 러너가 끊겼다(둘러보기·확인 어느 단계든) — 다시 붙으면 고른 자리 그대로 돌아온다
        <Alert color="danger" live="assertive">
          {RUNNER_OFFLINE}
        </Alert>
      ) : !root ? (
        <p className="text-sm text-ui-muted">{NO_ROOTS}</p>
      ) : picked ? (
        <ConfirmStep
          picked={picked}
          rootLabel={root.label}
          pending={create.isPending}
          error={create.isError ? createError(create.error) : undefined}
          onBack={() => {
            create.reset();
            setLast(picked);
            setPicked(undefined);
          }}
          onSubmit={(label) =>
            create.mutate(
              { rootId: picked.rootId, relPath: picked.relPath, ...(label ? { label } : {}) },
              { onSuccess: () => setOpen(false) },
            )
          }
        />
      ) : (
        <PickPlace runner={runner} last={last} onPick={setPicked} />
      )}
    </AppDialog>
  );
}

/** 루트를 고르고 둘러보거나 직접 입력해 폴더 하나를 고른다 — 「프로젝트 추가」와 「위치 변경」이 같이 쓴다 */
export function PickPlace({
  runner,
  last,
  onPick,
}: {
  runner: RunnerSummary;
  /** 앞에 골랐던 것 — 「뒤로」 돌아왔을 때 */
  last: Picked | undefined;
  onPick: (picked: Picked) => void;
}) {
  const [rootId, setRootId] = useState(last?.rootId);
  const [denied, setDenied] = useState(false);
  const [mode, setMode] = useState<"browse" | "type">(last?.typed ? "type" : "browse");
  const roots = runner.roots.filter(isSelectableRoot);
  const root = roots.find((r) => r.id === rootId) ?? roots[0];
  const browseOff = runner.browse === false || denied;
  const typing = browseOff || mode === "type";
  if (!root) return <p className="text-sm text-ui-muted">{NO_ROOTS}</p>;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {roots.length > 1 && (
        <Field label="루트">
          <RadioGroup value={root.id} onChange={setRootId} orientation="horizontal">
            {roots.map((r) => (
              <Radio key={r.id} value={r.id}>
                {r.label}
              </Radio>
            ))}
          </RadioGroup>
        </Field>
      )}
      {browseOff ? (
        <p role="note" className="text-sm text-ui-muted">
          {BROWSE_OFF}
        </p>
      ) : (
        <SegmentedControl
          aria-label="선택 방법"
          size="sm"
          className="self-start"
          value={mode}
          onChange={(v) => setMode(v as "browse" | "type")}
        >
          <Segment value="browse">둘러보기</Segment>
          <Segment value="type">직접 입력</Segment>
        </SegmentedControl>
      )}
      {typing ? (
        <TypedPath
          key={root.id}
          rootLabel={root.label}
          onPick={(relPath) => onPick({ typed: true, rootId: root.id, relPath })}
        />
      ) : (
        <DirectoryBrowser
          key={root.id}
          runnerId={runner.id}
          root={root}
          onDenied={() => setDenied(true)}
          onPick={(relPath, git) =>
            onPick({ typed: false, rootId: root.id, relPath, ...(git === undefined ? {} : { git }) })
          }
        />
      )}
    </div>
  );
}

/**
 * 상대 경로 직접 입력 — 비우면 루트 자신. shared `RunnerRelPath` 로 보내기 전에 거른다. 뒤의 `/` 는 걷어 주고 앞의 `/` 는 거절한다 —
 * 호스트의 절대 경로를 적은 것이라 서버로 보내지 않는다
 */
function TypedPath({ rootLabel, onPick }: { rootLabel: string; onPick: (relPath: string) => void }) {
  const [raw, setRaw] = useState("");
  const [error, setError] = useState<string>();

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = raw.trim();
    // 앞 / 는 뒤 / 를 걷기 전에 본다 — 「/」·「///」 가 걷혀 루트 자신이 되지 않게
    const relPath = trimmed.startsWith("/") ? trimmed : trimmed.replace(/\/+$/, "");
    if (trimmed.startsWith("/") || !RunnerRelPath.safeParse(relPath).success) {
      setError(REL_PATH_RULE);
      return;
    }
    onPick(relPath);
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-1.5">
      <Field
        label="루트 안의 경로"
        errorMessage={error}
        isInvalid={error !== undefined}
        description="비우면 루트를 사용합니다."
      >
        <TextInput
          prefix={`${rootLabel}/`}
          value={raw}
          placeholder="work/app"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setRaw(e.target.value);
            setError(undefined);
          }}
        />
      </Field>
      <Button size="sm" type="submit" className="self-end">
        다음
      </Button>
    </form>
  );
}

/**
 * 디렉터리 둘러보기 — 빵 부스러기로 위로, 줄을 눌러 아래로. git 저장소는 표시. 403 이면 둘러보기를 접고 직접 입력으로(`onDenied`),
 * 404·끊김·429 는 이 칸 안에 문구와 「다시 시도」. 서버가 분당 60번으로 막으므로 한 번 받은 목록은 이 대화상자가 열린 동안 다시 받지 않는다
 * (wire 러너 상태도 둘러보기는 낡게 하지 않는다)
 */
export function DirectoryBrowser({
  runnerId,
  root,
  onDenied,
  onPick,
}: {
  runnerId: string;
  root: { id: string; label: string };
  onDenied: () => void;
  onPick: (relPath: string, git: boolean | undefined) => void;
}) {
  const [trail, setTrail] = useState<{ name: string; git: boolean }[]>([]);
  const relPath = trail.map((t) => t.name).join("/");
  const fs = useRunnerFs(runnerId, root.id, relPath, true);
  const forbidden = fs.error instanceof ApiRequestError && fs.error.code === "FORBIDDEN";
  useEffect(() => {
    if (forbidden) onDenied();
  }, [forbidden, onDenied]);

  let listing;
  if (fs.isPending) {
    listing = (
      <p role="status" className="text-sm text-ui-muted">
        불러오는 중…
      </p>
    );
  } else if (fs.data) {
    listing =
      fs.data.entries.length === 0 ? (
        <p className="text-sm text-ui-muted">하위 디렉터리가 없습니다</p>
      ) : (
        <ul aria-label="하위 디렉터리" className="flex max-h-64 flex-col overflow-y-auto rounded-ui border">
          {fs.data.entries.map((entry) => {
            // 서버가 받지 않을 경로(\·NUL 이 든 이름)는 눌러 봐야 400 이 되풀이된다 — 잠그고 까닭을 보인다
            const usable = RunnerRelPath.safeParse(
              relPath === "" ? entry.name : `${relPath}/${entry.name}`,
            ).success;
            return (
              <li key={entry.name}>
                <button
                  type="button"
                  disabled={!usable}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm outline-none hover:bg-ui-hover focus-visible:bg-ui-hover disabled:text-ui-muted disabled:hover:bg-transparent"
                  onClick={() => setTrail([...trail, { name: entry.name, git: entry.isGitRepo }])}
                >
                  <FolderIcon aria-hidden className="size-4 shrink-0 text-ui-muted" />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {!usable && <span className="shrink-0 text-xs">{UNUSABLE_NAME}</span>}
                  {entry.isGitRepo && (
                    <Badge>
                      <GitBranchIcon aria-hidden />
                      git
                    </Badge>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      );
  } else if (!forbidden) {
    const code = fs.error instanceof ApiRequestError ? fs.error.code : undefined;
    listing = (
      <div className="flex flex-col items-start gap-2">
        <Alert color="danger" live="assertive">
          {code === "NOT_FOUND"
            ? "디렉터리를 찾지 못했습니다. 위로 올라가거나 경로를 직접 입력하세요."
            : code === "RATE_LIMITED"
              ? BROWSE_RATE_LIMITED
              : (runnerRequestError(fs.error) ?? "목록을 받지 못했습니다. 다시 시도하세요.")}
        </Alert>
        <Button size="sm" color="neutral" onClick={() => void fs.refetch()}>
          다시 시도
        </Button>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <nav aria-label="경로">
        <ol className="flex flex-wrap items-center gap-1 text-sm">
          {[{ name: root.label, git: false }, ...trail].map((crumb, i) => {
            const current = i === trail.length;
            return (
              <li key={`${i}-${crumb.name}`} className="flex items-center gap-1">
                {i > 0 && (
                  <span aria-hidden className="text-ui-muted">
                    /
                  </span>
                )}
                <button
                  type="button"
                  aria-current={current ? "location" : undefined}
                  className="rounded-ui-sm px-1 underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ui-focus aria-[current=location]:font-medium aria-[current=location]:no-underline"
                  onClick={() => setTrail(trail.slice(0, i))}
                >
                  {crumb.name}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>
      {listing}
      {fs.data?.truncated && <p className="text-xs text-ui-muted">{TRUNCATED_NOTE}</p>}
      <Button
        size="sm"
        className="self-end"
        disabled={!fs.data}
        onClick={() => onPick(relPath, trail.at(-1)?.git)}
      >
        선택
      </Button>
    </div>
  );
}

/** 고른 자리와 이름을 보고 더한다 — 이름을 비우면 서버가 경로 마지막 성분(루트 자신이면 루트 라벨)으로 짓는다 */
function ConfirmStep({
  picked,
  rootLabel,
  pending,
  error,
  onBack,
  onSubmit,
}: {
  picked: Picked;
  rootLabel: string;
  pending: boolean;
  error: string | undefined;
  onBack: () => void;
  onSubmit: (label: string | undefined) => void;
}) {
  const [label, setLabel] = useState("");
  const [labelError, setLabelError] = useState<string>();
  const place = picked.relPath === "" ? rootLabel : `${rootLabel}/${picked.relPath}`;

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    const trimmed = label.trim();
    if (trimmed.length > PROJECT_LABEL_MAX) {
      setLabelError(PROJECT_LABEL_RULE);
      return;
    }
    onSubmit(trimmed === "" ? undefined : trimmed);
  }

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-3">
      <dl className="flex flex-col gap-1 text-sm">
        <div className="flex flex-wrap gap-x-2">
          <dt className="text-ui-muted">위치</dt>
          <dd className="min-w-0 break-all">
            <code className="font-mono">{place}</code>
            {picked.git === true && <> · git 저장소</>}
          </dd>
        </div>
      </dl>
      <Field label="이름" errorMessage={labelError} isInvalid={labelError !== undefined}>
        <TextInput
          value={label}
          maxLength={PROJECT_LABEL_MAX}
          placeholder={defaultLabel(picked, rootLabel)}
          autoComplete="off"
          disabled={pending}
          onChange={(e) => {
            setLabel(e.target.value);
            setLabelError(undefined);
          }}
        />
      </Field>
      {error !== undefined && (
        <Alert color="danger" live="assertive">
          {error}
        </Alert>
      )}
      <DialogActions>
        <Button color="neutral" buttonStyle="plain" disabled={pending} onClick={onBack}>
          뒤로
        </Button>
        <Button type="submit" disabled={pending}>
          {pending ? "확인하는 중…" : "확인하고 추가"}
        </Button>
      </DialogActions>
    </form>
  );
}
