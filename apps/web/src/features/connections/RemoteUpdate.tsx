import { Button } from "@develma/ui";
import {
  compareVersions,
  type GatewaySetup,
  type GatewayUpdatePreview,
  type RemoteUpdateProgress,
  type RemoteUpdateStarted,
  type RunnerSummary,
  UPDATE_BLOCK_TEXT,
  type UpdateBlock,
  updateBlockOf,
} from "@dodok/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiRequestError, api } from "@/api/http";
import { qk } from "@/api/queries";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { CopyBlock } from "@/features/setup/sections";
import { ArrowUpCircleIcon } from "lucide-react";
import { queuedNote, useCancelUpdates, useConnectionUpdate } from "./updates";

// 원격 업데이트(원격 업데이트 스펙 U8·U9) — 러너 상세 머리의 「러너 업데이트」와 「판 X · 최신 Y」, Gateway 상세의 「[업데이트]」. 누르면 확인 → 「업데이트 중…」 →
// 다시 붙으면 새 판(진행이 사라진다) / 실패면 사유 한 줄 / 상한 안에 다시 붙지 않으면 「응답이 없습니다. …에서 확인하세요.」

/** 붙든 프로세스는 업데이트의 busy 로 세지 않는다 — 대신 확인에서 꺼질 작업 수를 알린다(백그라운드 작업 스펙 5.6) */
export const backgroundTasksOffText = (n: number) => `백그라운드 작업 ${n}개가 종료됩니다.`;

/** 옛 러너(능력 remoteUpdate 없음)에 보이는 명령 한 줄(U8) */
export const RUNNER_UPDATE_COMMAND = "npm i -g @dodok/runner@latest";
export const NO_RESPONSE_TEXT = "응답이 없습니다. 러너 머신에서 확인하세요.";
export const GATEWAY_NO_RESPONSE_TEXT =
  "10분 동안 다시 연결되지 않았습니다. Gateway가 있는 컴퓨터의 터미널에서 Gateway를 시작하세요:";
/** 플러그인을 업데이트하는 동안 — 언제까지 기다리면 되는지, 끊긴 것이 정상인지 */
export function gatewayUpdatingText(startedAt: string, connected: boolean, now: number): string {
  const minutes = Math.floor((now - Date.parse(startedAt)) / 60_000);
  const passed = minutes < 1 ? "" : ` ${minutes}분 지났습니다.`;
  const doing = connected
    ? "업데이트를 준비하고 있습니다."
    : "Gateway를 다시 시작하고 있습니다. 그동안 연결이 끊깁니다.";
  const until =
    minutes < 2 ? "보통 1분쯤 걸립니다." : "하던 일이 있으면 끝나기를 기다리느라 10분까지 걸릴 수 있습니다.";
  return `${doing}${passed} ${until}`;
}
/** 버튼이 늘 거절되는 Gateway — 버튼 대신 까닭과 명령을 보인다. 명령 앞에 붙는 글과 뒤에 붙는 글 */
export const BLOCKED_TEXT: Record<UpdateBlock, { before: string; after: string }> = {
  app: {
    before: `${UPDATE_BLOCK_TEXT.app} Gateway가 있는 컴퓨터의 터미널에서 실행하세요:`,
    after:
      "마지막에 ‘Gateway service not loaded’가 나와도 괜찮습니다. OpenClaw 앱이 Gateway를 다시 시작합니다. 몇 분이 지나도 연결되지 않으면 앱을 종료했다가 다시 여세요.",
  },
  container: {
    before: `${UPDATE_BLOCK_TEXT.container} 컨테이너 안에서 실행하세요:`,
    after: "설치가 끝나면 컨테이너를 다시 시작하세요.",
  },
};
/** 업데이트 중에 상태를 다시 받는 간격 — 다시 붙음은 wire 로도 오지만 상한 지남은 오지 않는다 */
const POLL_MS = 3_000;

/** 서버 오류의 사람 문구 — 서버가 이 화면에 맞춰 한국어 문구를 싣는다(409·503). 네트워크·그 밖은 고정 문구 */
function updateError(error: unknown): string {
  if (error instanceof ApiRequestError && (error.status === 409 || error.status === 503))
    return error.message;
  return "업데이트를 시작하지 못했습니다. 잠시 뒤 다시 시도하세요.";
}

/** updating 인데 상한이 지났으면 「응답이 없습니다」로 — 서버도 다음 읽기에 timeout 으로 바꾼다 */
function useProgressView(update: RemoteUpdateProgress | null | undefined, refresh: () => void) {
  const [now, setNow] = useState(() => Date.now());
  const updating = update?.state === "updating";
  useEffect(() => {
    if (!updating) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [updating, refresh]);
  if (update?.state === "updating" && now > Date.parse(update.deadline)) return { state: "timeout" as const };
  return update ?? null;
}

/** 실패한 업데이트의 기록 — 접어 둔다 */
export function UpdateLog({ detail }: { detail: string | undefined }) {
  if (!detail) return null;
  return (
    <details className="min-w-0 text-sm">
      <summary className="cursor-pointer text-ui-muted">기록 보기</summary>
      <div className="mt-1.5">
        <CopyBlock text={detail} label="업데이트 기록 복사" wrap />
      </div>
    </details>
  );
}

/** Gateway 를 켜는 명령마다 — PATH 의 openclaw 가 더 새 판이면 켜기 전에 OpenClaw 의 업데이트부터 해서 3분쯤 걸린다 */
export function GatewayCommandWait() {
  return <p className="text-sm text-ui-muted">몇 분 걸릴 수 있습니다. 끊지 말고 기다리세요.</p>;
}

/** 꺼진 채 남았을 수 있는 Gateway — 켜는 명령을 먼저 */
export function GatewayNoResponse({ name, command }: { name: string; command: string }) {
  return (
    <>
      <p role="alert" className="text-sm font-medium text-ui-danger-text">
        {GATEWAY_NO_RESPONSE_TEXT}
      </p>
      <CopyBlock text={command} label={`${name} 시작 명령 복사`} />
      <GatewayCommandWait />
    </>
  );
}

function ProgressLine({
  view,
  noResponse = NO_RESPONSE_TEXT,
  updatingText = "업데이트 중…",
}: {
  view: ReturnType<typeof useProgressView>;
  noResponse?: string;
  updatingText?: string;
}) {
  if (!view) return null;
  if (view.state === "updating")
    return (
      <p role="status" className="text-sm text-ui-muted">
        {updatingText}
      </p>
    );
  if (view.state === "failed")
    return (
      <>
        <p role="alert" className="text-sm font-medium text-ui-danger-text">
          업데이트하지 못했습니다. {view.message}
        </p>
        <UpdateLog detail={view.detail} />
      </>
    );
  return (
    <p role="alert" className="text-sm font-medium text-ui-danger-text">
      {noResponse}
    </p>
  );
}

/**
 * 러너 업데이트의 상태(U2·U3) — 머리의 「러너 업데이트」 단추(`RunnerUpdateButton`)와 머리 아래 상태 줄(`RunnerUpdateStatus`)이 함께 쓴다
 * (연결 재설계 스펙 목표 2 — 자주 쓰는 동작 하나는 머리 오른쪽). 붙어 있지 않거나 판을 모르면 `null`(진행 중이거나 응답이 없으면 아니다)
 */
export function useRunnerUpdate(runner: RunnerSummary) {
  const qc = useQueryClient();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const refresh = useRef(() => void qc.invalidateQueries({ queryKey: qk.runners() })).current;
  const view = useProgressView(runner.update, refresh);
  const start = useMutation({
    mutationFn: () => api<RemoteUpdateStarted>("POST", `/runners/${runner.id}/update`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.updates });
      return qc.invalidateQueries({ queryKey: qk.runners() });
    },
    onSuccess: () => setOpen(false),
  });
  const live = runner.connected && runner.runnerVersion !== null && runner.latestVersion !== undefined;
  // 러너는 업데이트하는 동안 끊겨 있다 — 끊겼다고 진행 줄까지 지우지 않는다
  if (!live && view?.state !== "updating" && view?.state !== "timeout") return null;
  const latest = runner.latestVersion ?? null;
  const newer =
    live &&
    latest !== null &&
    runner.runnerVersion !== null &&
    compareVersions(latest, runner.runnerVersion) > 0;
  return {
    runner,
    live,
    button,
    open,
    setOpen,
    view,
    start,
    latest,
    newer,
    updating: view?.state === "updating",
  };
}
export type RunnerUpdateState = NonNullable<ReturnType<typeof useRunnerUpdate>>;

/** 머리의 「러너 업데이트」 — 최신보다 낮고 그 머신이 원격 업데이트를 켰을 때만 */
export function RunnerUpdateButton({ update: u }: { update: RunnerUpdateState | null }) {
  if (!u || !u.newer || u.runner.remoteUpdate !== "on") return null;
  return (
    <Button
      size="sm"
      color="neutral"
      ref={u.button}
      disabled={u.updating || u.start.isPending}
      onClick={() => {
        u.start.reset();
        u.setOpen(true);
      }}
    >
      <ArrowUpCircleIcon />
      러너 업데이트
    </Button>
  );
}

/** 머리 아래의 판 X · 최신 Y 와 안내·진행·실패 줄, 확인 대화상자 */
export function RunnerUpdateStatus({ update: u }: { update: RunnerUpdateState | null }) {
  if (!u) return null;
  const { runner, latest, newer, start, open } = u;
  if (!u.live)
    return (
      <div aria-label="러너 업데이트" role="group" className="flex flex-col gap-1.5 text-sm">
        <ProgressLine view={u.view} />
        {u.view?.state === "timeout" && (
          <>
            <p className="text-ui-muted">계속 안 되면 러너 머신에서 직접 설치하고 러너를 다시 시작하세요:</p>
            <CopyBlock text={RUNNER_UPDATE_COMMAND} label="업데이트 명령 복사" />
          </>
        )}
      </div>
    );
  return (
    <div aria-label="러너 업데이트" role="group" className="flex flex-col gap-1.5 text-sm">
      <p className="text-ui-muted">
        버전 {runner.runnerVersion} · 최신 {latest ?? "알 수 없음"}
      </p>
      {latest === null && (
        <p className="text-ui-muted">npm 레지스트리에 연결하지 못해 최신 버전을 확인할 수 없습니다</p>
      )}
      {newer && runner.remoteUpdate === "off" && (
        <p className="text-ui-muted">원격 업데이트가 꺼져 있습니다. 러너 머신에서 직접 업데이트하세요.</p>
      )}
      {newer && runner.remoteUpdate === "unsupported" && (
        <>
          <p className="text-ui-muted">
            이 러너 버전은 원격 업데이트를 지원하지 않습니다. 러너 머신에서 실행하세요:
          </p>
          <CopyBlock text={RUNNER_UPDATE_COMMAND} label="업데이트 명령 복사" />
        </>
      )}
      <ProgressLine view={u.view} />
      {start.isError && !open && (
        <p role="alert" className="font-medium text-ui-danger-text">
          {updateError(start.error)}
        </p>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          u.setOpen(next);
          if (!next) start.reset();
        }}
        title={`러너를 ${latest ?? ""} 버전으로 업데이트할까요?`}
        description={
          start.isError
            ? updateError(start.error)
            : `설치한 뒤 러너가 다시 시작됩니다. 진행 중인 실행이 있으면 끝난 뒤에 업데이트합니다.${runner.backgroundTasks !== undefined && runner.backgroundTasks > 0 ? ` ${backgroundTasksOffText(runner.backgroundTasks)}` : ""}`
        }
        confirmLabel="업데이트"
        pendingLabel="보내는 중…"
        pending={start.isPending}
        destructive={runner.backgroundTasks !== undefined && runner.backgroundTasks > 0}
        returnFocus={u.button}
        onConfirm={() => start.mutate()}
      />
    </div>
  );
}

/** 업데이트의 줄에서 기다리는 플러그인 — 왜 기다리는지와 「취소」 */
function PluginQueued({ gatewayId }: { gatewayId: string }) {
  const item = useConnectionUpdate({ kind: "gateway", id: gatewayId });
  const cancel = useCancelUpdates();
  if (!item?.queued) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="status" className="text-ui-muted">
        {queuedNote(item)}
      </p>
      <Button size="sm" color="neutral" disabled={cancel.isPending} onClick={() => cancel.mutate([item])}>
        취소
      </Button>
    </div>
  );
}

/** 실패했거나 응답이 없는 뒤의 안내 */
function ManualUpdate({ command }: { command: string }) {
  return (
    <>
      <p className="text-ui-muted">그래도 안 되면 플러그인을 직접 설치하세요:</p>
      <CopyBlock text={command} label="업데이트 명령 복사" />
      <GatewayCommandWait />
    </>
  );
}

/**
 * Gateway 플러그인 — 서버가 품은 빌드와 다르면 업데이트(U4·U5). 확인 대화상자는 그 Gateway 의 끝나지 않은 런 수를 먼저 받아 「실행
 * N개가 끝난 뒤에 업데이트합니다」 라고 한다(U6)
 */
export function PluginUpdate({
  gateway,
  pluginFileAvailable,
  npmRelease = null,
}: {
  gateway: GatewaySetup;
  pluginFileAvailable: boolean;
  /** 서버가 고른 npm 판(플러그인 npm 배포 D3·D6) — 능력 npmUpdate 가 있는 플러그인은 이 판과 견준다 */
  npmRelease?: string | null;
}) {
  const qc = useQueryClient();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [activeRuns, setActiveRuns] = useState<number | null>(null);
  const refresh = useRef(() => void qc.invalidateQueries({ queryKey: qk.setupStatus })).current;
  const view = useProgressView(gateway.update, refresh);
  const start = useMutation({
    mutationFn: () => api<RemoteUpdateStarted>("POST", `/gateways/${gateway.id}/update`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.updates });
      return qc.invalidateQueries({ queryKey: qk.setupStatus });
    },
    onSuccess: () => setOpen(false),
  });
  const plugin = gateway.bridge.plugin;
  const { commands } = gateway;
  if (!plugin) {
    // Gateway 를 내렸다 올리는 동안과, 올라오지 않은 채 상한이 지난 뒤 — 플러그인이 없다고 진행 줄까지 지우지 않는다
    if (view?.state !== "updating" && view?.state !== "timeout") return null;
    return (
      <div aria-label="플러그인 업데이트" role="group" className="flex flex-col gap-1.5 text-sm">
        {view.state === "timeout" ? (
          <GatewayNoResponse name={gateway.name} command={commands.start} />
        ) : (
          <ProgressLine view={view} updatingText={gatewayUpdatingText(view.startedAt, false, Date.now())} />
        )}
        {view.state === "timeout" && commands.update !== null && <ManualUpdate command={commands.update} />}
      </div>
    );
  }
  if (plugin.remoteUpdate === undefined) return null;
  // npm 갈래(D3) — 「플러그인 X · 최신 Y」, 최신이 더 높을 때만 단추. 깔 수 없으면 단추를 잠그고 까닭(Gateway 판·맞는 판 없음)
  const npm = plugin.npmUpdate === true;
  const npmBehind = npm && npmRelease !== null && compareVersions(npmRelease, plugin.version) > 0;
  const npmReason = npm ? (gateway.pluginNpm?.reason ?? null) : null;
  const npmLocked = npm && gateway.pluginNpm?.installable === false;
  // 같은 빌드면 할 것이 없다. 진행·실패가 남아 있으면 그 줄은 보인다
  const behind = npm ? npmBehind : pluginFileAvailable && gateway.pluginMatches !== true;
  const updating = view?.state === "updating";
  const manual = npmBehind && !npmLocked ? commands.update : null;
  const block = updateBlockOf(gateway.bridge.install);
  const openDialog = () => {
    start.reset();
    setActiveRuns(null);
    setOpen(true);
    void api<GatewayUpdatePreview>("GET", `/gateways/${gateway.id}/update`).then(
      (p) => setActiveRuns(p.activeRuns),
      () => setActiveRuns(null),
    );
  };
  const runsLine =
    activeRuns === null
      ? "진행 중인 실행을 확인하는 중…"
      : activeRuns > 0
        ? `진행 중인 실행 ${activeRuns}개가 끝난 뒤에 업데이트합니다.`
        : "진행 중인 실행이 없습니다.";
  return (
    <div aria-label="플러그인 업데이트" role="group" className="flex flex-col gap-1.5 text-sm">
      {npm && npmRelease !== null && !(behind && plugin.remoteUpdate === "on") && (
        <p>
          플러그인 {plugin.version} · 최신 {npmRelease}
        </p>
      )}
      {behind && plugin.remoteUpdate === "on" && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>
            {npm
              ? `플러그인 ${plugin.version} · 최신 ${npmRelease}`
              : `플러그인 ${plugin.version} · 서버에 포함된 빌드로 업데이트 가능`}
          </span>
          <Button
            size="sm"
            color="neutral"
            ref={button}
            disabled={updating || start.isPending || npmLocked}
            onClick={openDialog}
          >
            업데이트
          </Button>
        </p>
      )}
      {npmReason && <p className="text-ui-muted">{npmReason}</p>}
      {behind && plugin.remoteUpdate === "off" && (
        <p className="text-ui-muted">
          원격 업데이트가 꺼져 있습니다. ‘새 토큰 발급’의 설치 명령을 Gateway 호스트에서 실행하세요.
        </p>
      )}
      {behind &&
        plugin.remoteUpdate === "unsupported" &&
        (manual ? (
          <>
            <p className="text-ui-muted">
              {block
                ? BLOCKED_TEXT[block].before
                : "이 플러그인 버전은 원격 업데이트를 지원하지 않습니다. Gateway 호스트의 터미널에서 실행하세요:"}
            </p>
            <CopyBlock text={manual} label="업데이트 명령 복사" />
            {block && <p className="text-ui-muted">{BLOCKED_TEXT[block].after}</p>}
            <GatewayCommandWait />
          </>
        ) : (
          <p className="text-ui-muted">
            이 플러그인 버전은 원격 업데이트를 지원하지 않습니다. ‘새 토큰 발급’의 설치 명령을 Gateway
            호스트에서 실행하세요.
          </p>
        ))}
      <PluginQueued gatewayId={gateway.id} />
      {view?.state === "timeout" ? (
        <GatewayNoResponse name={gateway.name} command={commands.start} />
      ) : (
        <ProgressLine
          view={view}
          {...(view?.state === "updating"
            ? { updatingText: gatewayUpdatingText(view.startedAt, true, Date.now()) }
            : {})}
        />
      )}
      {manual && plugin.remoteUpdate === "on" && (view?.state === "failed" || view?.state === "timeout") && (
        <ManualUpdate command={manual} />
      )}
      {start.isError && !open && (
        <p role="alert" className="font-medium text-ui-danger-text">
          {updateError(start.error)}
        </p>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) start.reset();
        }}
        title={
          npm
            ? `플러그인을 ${npmRelease} 버전으로 업데이트할까요?`
            : "플러그인을 서버에 포함된 빌드로 업데이트할까요?"
        }
        description={start.isError ? updateError(start.error) : `Gateway가 다시 시작됩니다. ${runsLine}`}
        confirmLabel="업데이트"
        pendingLabel="보내는 중…"
        pending={start.isPending}
        returnFocus={button}
        onConfirm={() => start.mutate()}
      />
    </div>
  );
}
