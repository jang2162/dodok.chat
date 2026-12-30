import {
  programModels,
  RUNNER_NO_DRIVER_REASON,
  type RunnerProgram,
  type RunnerProgramStatus,
  type RunnerRootState,
  type RunnerSummary,
} from "@dodok/shared";
import type { ReactNode } from "react";
import { DetailCard, StatusChip } from "@/features/connections/DetailCard";
import type { StateTone } from "@/features/connections/tree";
import { resolvedDefault } from "@/features/programs/models";
import { AUTH_LABEL, LOGIN_LABEL } from "./copy";
import { ProgramBadge } from "./ProgramBadge";
import { PROGRAM_META, type ProgramRowState, programRows } from "./programMeta";

/** 러너가 띄우는 CLI(hello `programs[].cli`) — 판본 뒤 괄호. 옛 러너는 싣지 않아 붙지 않는다 */
const CLI_LABEL = { installed: "설치됨", bundled: "내장" } as const;

/** 끊긴 러너의 프로그램 카드 — programs 가 빈 목록으로 온다(프로그램 줄을 만들지 않는다) */
export const PROGRAMS_DISCONNECTED = "러너가 연결되면 프로그램이 표시됩니다";

/** 줄 끝 상태 칩 — 「로그인 확인 안 됨」(auth unknown)은 칩 없이 판 줄에 */
const ROW_CHIP: Record<Exclude<ProgramRowState, "unknown-auth">, { tone: StateTone; label: string }> = {
  available: { tone: "success", label: "사용 가능" },
  login: { tone: "warning", label: "로그인 필요" },
  "not-installed": { tone: "muted", label: "설치되지 않음" },
  off: { tone: "muted", label: "꺼짐" },
  outdated: { tone: "warning", label: "업데이트 필요" },
  "program-outdated": { tone: "warning", label: "업데이트 필요" },
  unusable: { tone: "muted", label: "사용할 수 없음" },
};

/** 쓰려면 할 일 — 러너의 사유 글(드라이버 없음) 대신 보인다 */
const ROW_NOTE: Partial<Record<ProgramRowState, string>> = {
  off: "실행 설정에서 켜면 사용할 수 있습니다",
  outdated: "러너를 업데이트하면 사용할 수 있습니다",
};

/** 쓸 수 없다고 보고된 루트의 덧붙임 — 「실행 설정」 카드의 루트 상태와 같은 말 */
const ROOT_STATE_NOTE: Partial<Record<RunnerRootState, string>> = {
  outside_ceiling: "보안 제한 밖",
  missing: "루트 없음",
  not_directory: "디렉터리 아님",
};

const rootFact = (root: RunnerSummary["roots"][number]) => {
  const note = root.status && ROOT_STATE_NOTE[root.status];
  return note ? `${root.label}(${note})` : root.label;
};

/** 붙은 러너의 머리 값 줄 — 판본·루트(연결 재설계 스펙 목표 2). 끊긴 러너는 판본·루트 줄을 내지 않는다 */
export function runnerFacts(runner: RunnerSummary): ReactNode[] {
  if (!runner.connected) return [];
  return [
    runner.runnerVersion ? `dodok-runner ${runner.runnerVersion}` : null,
    <span key="roots">
      루트 {runner.roots.length === 0 ? "없음" : runner.roots.map(rootFact).join(" · ")}
      {runner.browse === false && " (둘러보기 꺼짐)"}
    </span>,
  ];
}

/**
 * 「에이전트 프로그램」 카드(연결 재설계 스펙 목표 4) — `RunnerProgram` 의 프로그램마다 한 줄: 배지 · 이름 · 판·로그인·권한 상한 요약 ·
 * 상태 칩. 이 러너 판에 없으면 「업데이트 필요」. 끊긴 러너는 한 줄 안내만
 */
export function ProgramsCard({ runner }: { runner: RunnerSummary }) {
  const rows = programRows(runner.programs, runner.connected && !runner.revoked);
  return (
    <DetailCard title="에이전트 프로그램">
      {rows.kind === "disconnected" ? (
        <p className="text-sm text-ui-muted">{PROGRAMS_DISCONNECTED}</p>
      ) : (
        <ul className="flex flex-col [&>*:nth-last-child(n+2)]:border-b rounded-ui border">
          {rows.rows.map((row) => (
            <ProgramRow key={row.program} program={row.program} state={row.state} status={row.status} />
          ))}
        </ul>
      )}
    </DetailCard>
  );
}

/**
 * 판·로그인·권한 상한 요약 — 「2.1.283 (설치본) · 로그인됨 (평소 로그인) · 권한 상한 acceptEdits · 허용 도구 상한 … · 작업 디렉터리 밖 접근
 * 허용」(마지막은 그 상한을 연 러너만)
 */
function summaryOf(status: RunnerProgramStatus): ReactNode {
  const tools = status.ceiling.allowedToolsCeiling;
  const basic = resolvedDefault(programModels(status));
  return (
    <>
      {status.version}
      {status.cli && <> ({CLI_LABEL[status.cli]})</>} ·{" "}
      {status.auth === "unknown" ? "로그인 확인 안 됨" : AUTH_LABEL[status.auth]}
      {status.login && <> ({LOGIN_LABEL[status.login]})</>}
      {basic !== undefined && <> · 기본 모델 {basic}</>} · 최대 권한{" "}
      <code className="font-mono text-xs">{status.ceiling.maxPermissionMode}</code>
      {tools !== null && <> · 허용 도구 {tools.length === 0 ? "없음" : tools.join(", ")}</>}
      {status.ceiling.allowOutsideWorkdir === true && <> · 작업 디렉터리 밖 접근 허용</>}
    </>
  );
}

function ProgramRow({
  program,
  state,
  status,
}: {
  program: RunnerProgram;
  state: ProgramRowState;
  status?: RunnerProgramStatus;
}) {
  const name = PROGRAM_META[program].name;
  const chip = state === "unknown-auth" ? undefined : ROW_CHIP[state];
  const dim = state !== "available" && state !== "login" && state !== "unknown-auth";
  return (
    <li aria-label={name} className="flex items-start gap-3 px-3 py-2.5 text-sm">
      <ProgramBadge program={program} size="md" className={dim ? "opacity-60" : undefined} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="break-words">
          <span className={dim ? "font-medium text-ui-muted" : "font-medium"}>{name}</span>{" "}
          <span className="text-ui-muted">
            {ROW_NOTE[state] ?? (status && !dim ? summaryOf(status) : null)}
          </span>
        </p>
        {status?.reason && status.reason !== RUNNER_NO_DRIVER_REASON && status.reason !== chip?.label && (
          <p className="text-xs break-words text-ui-muted">{status.reason}</p>
        )}
        {state === "not-installed" && (
          <details className="text-xs">
            <summary className="cursor-pointer text-ui-accent-text underline-offset-4 hover:underline">
              설치 방법
            </summary>
            <p className="mt-1 text-ui-muted">
              러너 머신에 {name} 설치 후 러너를 다시 시작하세요. 실행 설정에서 프로그램이 켜져 있는지도
              확인하세요.
            </p>
          </details>
        )}
      </div>
      {state === "available" && <span className="sr-only">사용 가능</span>}
      {chip && state !== "available" && <StatusChip tone={chip.tone} label={chip.label} />}
    </li>
  );
}
