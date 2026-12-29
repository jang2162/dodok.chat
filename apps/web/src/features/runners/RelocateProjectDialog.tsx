import type { RunnerProject, RunnerSummary } from "@dodok/shared";
import { Alert, Button } from "@develma/ui";
import { type RefObject, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiRequestError } from "@/api/http";
import { qk } from "@/api/queries";
import { AppDialog, DialogActions } from "@/ui/app-dialog";
import { type Picked, PickPlace } from "./AddProjectDialog";
import { CHECK_REASON, projectPlace, RUNNER_OFFLINE, runnerRequestError } from "./copy";
import { useRelocateRunnerProject } from "./mutations";

function errorText(e: unknown): string {
  const transport = runnerRequestError(e);
  if (transport) return transport;
  if (e instanceof ApiRequestError) {
    const reason = e.details?.reason;
    if (typeof reason === "string") {
      if (reason in CHECK_REASON) return CHECK_REASON[reason as keyof typeof CHECK_REASON];
      if (reason === "active_worktrees")
        return "이 프로젝트의 워크트리가 있습니다. 현황의 항목을 닫거나 워크트리를 보관한 뒤 다시 시도하세요.";
      if (reason === "running") return "이 프로젝트에서 실행 중인 일이 있습니다. 끝난 뒤 다시 시도하세요.";
      if (reason === "place_taken") return "이 위치에 다른 프로젝트가 이미 있습니다. 다른 폴더를 선택하세요.";
      if (reason === "board_connected")
        return "현황판에 연결한 프로젝트의 위치는 러너의 소유자만 바꿀 수 있습니다.";
    }
  }
  return "위치를 변경하지 못했습니다. 다시 시도하세요.";
}

/** 「위치 변경」 — 옮긴 폴더를 다시 고른다. 같은 러너 안에서만이고, 에이전트의 러너 세션은 새로 열린다 */
export function RelocateProjectDialog({
  project,
  runner,
  open,
  onOpenChange,
  returnFocus,
}: {
  project: RunnerProject;
  runner: RunnerSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const relocate = useRelocateRunnerProject();
  const qc = useQueryClient();
  const [picked, setPicked] = useState<Picked>();
  const [last, setLast] = useState<Picked>();
  function change(next: boolean) {
    if (relocate.isPending) return;
    if (!next) {
      setPicked(undefined);
      setLast(undefined);
      relocate.reset();
      // 그새 폴더가 바뀌었을 수 있다
      qc.removeQueries({ queryKey: qk.runnerFsOf(runner.id) });
    }
    onOpenChange(next);
  }
  const root = runner.roots.find((r) => r.id === picked?.rootId);
  return (
    <AppDialog
      open={open}
      onOpenChange={change}
      title={<>‘{project.label}’ 위치 변경</>}
      description="옮긴 폴더를 선택하세요. 파일은 옮기지 않습니다."
      returnFocus={returnFocus}
      busy={relocate.isPending}
      size="xl"
    >
      {!runner.connected || runner.revoked ? (
        <Alert color="danger" live="assertive">
          {RUNNER_OFFLINE}
        </Alert>
      ) : picked === undefined ? (
        <PickPlace runner={runner} last={last} onPick={setPicked} />
      ) : (
        <div className="flex min-w-0 flex-col gap-3 text-sm">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-ui-muted">지금 위치</dt>
            <dd className="break-all">
              <code className="font-mono">{projectPlace(project)}</code>
            </dd>
            <dt className="text-ui-muted">새 위치</dt>
            <dd className="break-all">
              <code className="font-mono">{projectPlace({ ...picked, rootLabel: root?.label ?? null })}</code>
            </dd>
          </dl>
          {project.agentCount > 0 && (
            <p className="text-ui-muted">
              에이전트 {project.agentCount}개가 새 위치에서 일합니다. 하던 러너 세션은 이어지지 않고, 다음
              실행부터 최근 대화를 다시 읽습니다.
            </p>
          )}
          {relocate.error && (
            <Alert color="danger" live="assertive">
              {errorText(relocate.error)}
            </Alert>
          )}
          <DialogActions>
            <Button
              color="neutral"
              buttonStyle="plain"
              disabled={relocate.isPending}
              onClick={() => {
                relocate.reset();
                setLast(picked);
                setPicked(undefined);
              }}
            >
              뒤로
            </Button>
            <Button
              loading={relocate.isPending}
              onClick={() =>
                relocate.mutate(
                  { id: project.id, rootId: picked.rootId, relPath: picked.relPath },
                  { onSuccess: () => change(false) },
                )
              }
            >
              확인하고 변경
            </Button>
          </DialogActions>
        </div>
      )}
    </AppDialog>
  );
}
