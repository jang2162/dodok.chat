import { Alert, Badge, Button, Checkbox, Spinner } from "@develma/ui";
import type { ConnectionUpdate, UpdateRef } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import { ArrowUpCircleIcon, CheckIcon, LaptopIcon, ServerIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppSettingsCard } from "@/desktop/AppSettings";
import { CopyBlock } from "@/features/setup/sections";
import { cn } from "@/lib/utils";
import { NAV_ROW } from "@/ui/selected";
import { DetailCard } from "./DetailCard";
import { DetailHeader } from "./DetailHeader";
import { DetailPending } from "./NotFoundDetail";
import { canManageConnection, useViewer } from "./permissions";
import { useConnectionList } from "./queries";
import {
  backgroundTasksOffText,
  BLOCKED_TEXT,
  GatewayCommandWait,
  GatewayNoResponse,
  gatewayUpdatingText,
  NO_RESPONSE_TEXT,
  UpdateLog,
  RUNNER_UPDATE_COMMAND,
} from "./RemoteUpdate";
import {
  groupUpdates,
  isMoving,
  queuedNote,
  updateKey,
  useCancelUpdates,
  useResumeUpdates,
  useStartUpdates,
  useUpdateBatch,
  useUpdates,
} from "./updates";

const NO_ITEMS: ConnectionUpdate[] = [];

function useGroups() {
  const updates = useUpdates();
  const batch = useUpdateBatch((s) => s.items);
  const list = useConnectionList().data;
  const { role, meId } = useViewer();
  const items = updates.data?.items ?? NO_ITEMS;
  const inUse = ({ kind, id }: UpdateRef) => {
    if (!list) return true;
    const found =
      kind === "runner"
        ? list.runners.find((r) => r.id === id && !r.revoked)
        : list.gateways.find((g) => g.id === id && g.enabled && g.approved);
    return found !== undefined && canManageConnection(role, meId, found.owner?.id ?? null);
  };
  return { updates, groups: groupUpdates(items, batch, inUse) };
}

/** 연결 목록 맨 위의 한 줄 — 할 것도 진행 중인 것도 없으면 없다 */
export function UpdatesLink({ onNavigate }: { onNavigate: () => void }) {
  const { progress, done, ready, manual } = useGroups().groups;
  const moving = progress.filter(isMoving);
  const total = progress.length + ready.length + manual.length;
  if (total === 0) return null;
  const halted = moving.length > 0 && moving.every((i) => i.queued?.waiting === "halted");
  return (
    <Link
      to="/settings/connection/updates"
      onClick={onNavigate}
      className={cn("flex min-h-9 min-w-0 items-center gap-2 px-2 py-1 text-sm", NAV_ROW)}
    >
      {moving.length > 0 && !halted ? (
        <Spinner size="sm" decorative />
      ) : (
        <ArrowUpCircleIcon aria-hidden className="size-4 shrink-0 text-ui-muted" />
      )}
      <span className="flex-1 text-left font-medium">
        {halted ? "업데이트 멈춤" : moving.length > 0 ? "업데이트 중" : "업데이트"}
      </span>
      {moving.length > 0 ? (
        <span className="text-xs text-ui-muted tabular-nums">
          {progress.length + done.length}개 중 {done.length}개 완료
        </span>
      ) : (
        <>
          <Badge aria-hidden>{total}</Badge>
          <span className="sr-only"> ({total}개)</span>
        </>
      )}
    </Link>
  );
}

/** `/settings/connection/updates` — 고르고, 하나씩 업데이트되는 것을 본다. 다른 화면에 갔다 와도 이어진다 */
export function UpdatesPage() {
  const { updates, groups } = useGroups();
  const { progress, done, ready, manual, offline } = groups;
  const { meId } = useViewer();
  const start = useStartUpdates();
  const cancel = useCancelUpdates();
  const resume = useResumeUpdates();
  // 고른 것 — 손대지 않았으면 내 연결만. 다른 사람의 컴퓨터를 실수로 다시 시작하지 않게
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const isPicked = (i: ConnectionUpdate) => picked[updateKey(i)] ?? (meId !== null && i.owner?.id === meId);
  const chosen = ready.filter(isPicked);
  const queued = progress.filter((i) => i.queued !== null);
  const halted = queued.filter((i) => i.queued?.waiting === "halted");
  const moving = progress.some(isMoving);

  // 다 끝난 것을 보고 나가면 다음에는 처음부터. 진행이 바뀔 때가 아니라 나갈 때만 지운다
  const movingNow = useRef(moving);
  movingNow.current = moving;
  useEffect(
    () => () => {
      if (!movingNow.current) useUpdateBatch.getState().clear();
    },
    [],
  );

  if (!updates.data)
    return updates.isError || updates.isFetching ? (
      <DetailPending failed={updates.isError} retry={() => void updates.refetch()} />
    ) : (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-ui-muted">관리하는 연결이 없습니다</p>
        <AppSettingsCard />
      </div>
    );
  const { latest } = updates.data;
  const nothing = progress.length + done.length + ready.length + manual.length === 0;
  return (
    <article aria-label="업데이트" className="flex flex-col gap-4">
      <DetailHeader
        icon={<ArrowUpCircleIcon />}
        title="업데이트"
        facts={[
          `최신 러너 ${latest.runner ?? "알 수 없음"}`,
          `최신 플러그인 ${latest.plugin ?? "알 수 없음"}`,
        ]}
        primary={
          ready.length > 0 && (
            <Button
              disabled={chosen.length === 0 || start.isPending}
              onClick={() => start.mutate(chosen, { onSuccess: () => setPicked({}) })}
            >
              {chosen.length}개 업데이트
            </Button>
          )
        }
      />
      {start.isError && (
        <Alert color="danger">업데이트를 시작하지 못했습니다. 잠시 뒤 다시 시도하세요.</Alert>
      )}
      {(cancel.isError || resume.isError) && (
        <Alert color="danger">
          변경하지 못했습니다. 이미 시작했을 수 있습니다. 상태를 확인하고 다시 시도하세요.
        </Alert>
      )}
      {start.data && start.data.refused.length > 0 && (
        <Alert color="danger">
          {start.data.refused.map((r) => {
            const name = start.variables?.find((i) => updateKey(i) === updateKey(r))?.name;
            return (
              <p key={updateKey(r)}>
                ‘{name}’을 업데이트하지 못했습니다. {r.message}
              </p>
            );
          })}
        </Alert>
      )}
      {nothing && <p className="text-sm text-ui-muted">모두 최신 버전입니다</p>}

      {progress.length + done.length > 0 && (
        <DetailCard
          title="업데이트 진행"
          count={progress.length + done.length}
          action={
            queued.length > 1 && (
              <Button
                size="sm"
                color="neutral"
                buttonStyle="plain"
                disabled={cancel.isPending}
                onClick={() => cancel.mutate(queued)}
              >
                대기 모두 취소
              </Button>
            )
          }
        >
          {halted.length > 0 && (
            <Alert color="warn">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <p className="min-w-0 flex-1 basis-60">
                  응답이 없는 연결이 있어 나머지 {halted.length}개를 멈췄습니다. 그 컴퓨터를 먼저 확인하세요.
                </p>
                <Button
                  size="sm"
                  color="neutral"
                  disabled={resume.isPending}
                  onClick={() => resume.mutate(halted)}
                >
                  나머지 계속
                </Button>
              </div>
            </Alert>
          )}
          <ul className="flex flex-col divide-y">
            {[...done, ...progress].map((item) => (
              <li key={updateKey(item)} className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
                <ProgressRow
                  item={item}
                  done={done.includes(item)}
                  busy={start.isPending || cancel.isPending}
                  onCancel={() => cancel.mutate([item])}
                  onRetry={() => start.mutate([item])}
                />
              </li>
            ))}
          </ul>
        </DetailCard>
      )}

      {ready.length > 0 && (
        <DetailCard title="업데이트 가능" count={ready.length}>
          <p className="text-sm text-ui-muted">
            하나씩, 실행이 끝난 뒤에 업데이트합니다. 업데이트하는 동안 그 연결의 에이전트는 답하지 못합니다.
          </p>
          <ul className="flex flex-col divide-y">
            {ready.map((item) => (
              <li
                key={updateKey(item)}
                className="flex min-w-0 items-center gap-3 py-2.5 first:pt-0 last:pb-0"
              >
                <Checkbox
                  aria-label={item.name}
                  isSelected={isPicked(item)}
                  onChange={(on) => setPicked((p) => ({ ...p, [updateKey(item)]: on === true }))}
                />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <Name item={item} />
                  <Note>
                    {[
                      item.activeRuns > 0 && `실행 ${item.activeRuns}개가 끝나면 시작합니다.`,
                      item.backgroundTasks > 0 && backgroundTasksOffText(item.backgroundTasks),
                    ]
                      .filter(Boolean)
                      .join(" ")}
                  </Note>
                </span>
              </li>
            ))}
          </ul>
        </DetailCard>
      )}

      {manual.length > 0 && (
        <DetailCard title="직접 업데이트 필요" count={manual.length}>
          <ul className="flex flex-col divide-y">
            {manual.map((item) => (
              <li key={updateKey(item)} className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0">
                <Name item={item} />
                <Note>{manualReason(item)}</Note>
                {item.reason !== "blocked" && <Command item={item} />}
              </li>
            ))}
          </ul>
        </DetailCard>
      )}

      {offline.length > 0 && (
        <p className="text-sm text-ui-muted">
          연결이 끊겨 버전을 확인할 수 없는 연결: {offline.map((i) => i.name).join(", ")}
        </p>
      )}

      <AppSettingsCard />
    </article>
  );
}

const commandOf = (item: ConnectionUpdate): string | null =>
  item.kind === "runner" ? RUNNER_UPDATE_COMMAND : (item.commands?.update ?? null);

function Command({ item }: { item: ConnectionUpdate }) {
  const command = commandOf(item);
  return command === null ? null : (
    <>
      <CopyBlock text={command} label={`${item.name} 업데이트 명령 복사`} wrap />
      {(item.reason === "app" || item.reason === "container") && (
        <Note>{BLOCKED_TEXT[item.reason].after}</Note>
      )}
      {item.kind === "gateway" && <GatewayCommandWait />}
    </>
  );
}

function manualReason(item: ConnectionUpdate): string {
  if (item.reason === "blocked") return item.reasonText ?? "";
  if (item.reason === "app" || item.reason === "container") return BLOCKED_TEXT[item.reason].before;
  const why =
    item.reason === "off" ? "원격 업데이트가 꺼져 있습니다." : "이 버전은 앱에서 업데이트할 수 없습니다.";
  if (commandOf(item) === null) return `${why} Gateway 화면의 ‘새 토큰 발급’에 있는 설치 명령을 실행하세요.`;
  return item.kind === "runner"
    ? `${why} 러너가 있는 컴퓨터에서 실행한 뒤 러너를 다시 시작하세요.`
    : `${why} Gateway가 있는 컴퓨터의 터미널에서 실행하세요. Gateway가 다시 시작됩니다.`;
}

function Note({ children, danger = false }: { children: string | undefined; danger?: boolean }) {
  if (!children) return null;
  return (
    <span
      role={danger ? "alert" : undefined}
      className={cn("text-sm break-words", danger ? "text-ui-danger-text" : "text-ui-muted")}
    >
      {children}
    </span>
  );
}

function Name({ item }: { item: ConnectionUpdate }) {
  const { meId } = useViewer();
  const Icon = item.kind === "gateway" ? ServerIcon : LaptopIcon;
  const to = item.latest ?? (item.kind === "gateway" ? "서버에 포함된 빌드" : null);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm">
      <Icon aria-hidden className="size-4 shrink-0 text-ui-muted" />
      <span className="min-w-0 truncate font-medium">{item.name}</span>
      <span className="text-xs text-ui-muted">
        {item.kind === "gateway" ? "플러그인" : "러너"}
        {item.version !== null && ` ${item.version}`}
        {to !== null && item.version !== to && ` → ${to}`}
        {item.owner && item.owner.id !== meId && ` · 소유자 ${item.owner.name}`}
      </span>
    </span>
  );
}

function ProgressRow({
  item,
  done,
  busy,
  onCancel,
  onRetry,
}: {
  item: ConnectionUpdate;
  done: boolean;
  busy: boolean;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const state = done
    ? "done"
    : item.update?.state === "updating"
      ? "updating"
      : item.queued
        ? "queued"
        : item.update?.state;
  const failed = !item.queued && item.update?.state === "failed" ? item.update : null;
  return (
    <>
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Name item={item} />
          {state === "queued" && <Note>{queuedNote(item)}</Note>}
          {failed && <Note danger>{`업데이트하지 못했습니다. ${failed.message}`}</Note>}
          {state === "updating" && item.kind === "gateway" && item.update?.state === "updating" && (
            <Note>{gatewayUpdatingText(item.update.startedAt, item.state !== "offline", Date.now())}</Note>
          )}
          {state === "timeout" && item.kind === "runner" && <Note danger>{NO_RESPONSE_TEXT}</Note>}
        </span>
        <span role="status" className="flex shrink-0 items-center gap-2 text-sm">
          {state === "updating" && (
            <>
              <Spinner size="sm" decorative />
              업데이트 중
            </>
          )}
          {state === "done" && (
            <span className="flex items-center gap-1.5 text-ui-success-text">
              <CheckIcon aria-hidden className="size-4" />
              완료
            </span>
          )}
          {state === "queued" && <span className="text-ui-muted">대기</span>}
        </span>
        {state === "queued" && (
          <Button
            size="sm"
            color="neutral"
            buttonStyle="plain"
            aria-label={`${item.name} 취소`}
            disabled={busy}
            onClick={onCancel}
          >
            취소
          </Button>
        )}
        {failed && item.state === "ready" && (
          <Button
            size="sm"
            color="neutral"
            aria-label={`${item.name} 다시 시도`}
            disabled={busy}
            onClick={onRetry}
          >
            다시 시도
          </Button>
        )}
      </div>
      {failed && <UpdateLog detail={failed.detail} />}
      {failed && item.state !== "current" && commandOf(item) !== null && <Note>직접 설치하려면:</Note>}
      {state === "timeout" && item.kind === "gateway" && (
        <>
          {item.commands && <GatewayNoResponse name={item.name} command={item.commands.start} />}
          {item.state !== "current" && <Note>그래도 안 되면 플러그인을 직접 설치하세요:</Note>}
        </>
      )}
      {(failed !== null || state === "timeout") && item.state !== "current" && <Command item={item} />}
    </>
  );
}
