import { type BackgroundTask, type RunEvent, SUBAGENT_TRUNCATED_EVENT } from "@dodok/shared";
import { type ActivityRow, type SubagentRow, type ToolRow, toActivityRows } from "./timeline";

/** 한 실행의 이벤트가 말하는 서브에이전트 하나(서브에이전트 보기 스펙 5.4) */
export type SubagentInfo = {
  subagentRunId: string;
  runId: string;
  name: string;
  description?: string;
  parentSubagentRunId?: string;
  parentToolCallId?: string;
  background: boolean;
  /** 이벤트가 말하는 상태 — 화면은 `subagentStatus` 를 쓴다(끝을 못 본 것이 모두 도는 것은 아니다) */
  state: "running" | "finished" | "error";
  message?: string;
  code?: string;
  /** 상한에 닿아 뒤의 활동이 없다 */
  truncated: boolean;
  startedAt: string;
  /** 안의 활동을 보내지 않던 옛 러너의 기록(시작에 `label` 이 실렸다) */
  legacy: boolean;
};

/** 한 실행의 서브에이전트들 — 시작 순서. 시작을 못 본 것은 들지 않는다 */
export function subagentsOf(events: readonly RunEvent[]): SubagentInfo[] {
  const found = new Map<string, SubagentInfo>();
  for (const e of events) {
    if (e.type !== "SUBAGENT_STARTED" || found.has(e.subagentRunId)) continue;
    const info: SubagentInfo = {
      subagentRunId: e.subagentRunId,
      runId: e.runId,
      name: e.name,
      background: e.background === true,
      state: "running",
      truncated: false,
      startedAt: e.ts,
      legacy: e.label !== undefined,
    };
    if (e.description !== undefined) info.description = e.description;
    if (e.parentSubagentRunId !== undefined) info.parentSubagentRunId = e.parentSubagentRunId;
    if (e.parentToolCallId !== undefined) info.parentToolCallId = e.parentToolCallId;
    found.set(e.subagentRunId, info);
  }
  if (found.size === 0) return [];
  for (const e of events) {
    if (e.type === "SUBAGENT_FINISHED") {
      const info = found.get(e.subagentRunId);
      if (info) info.state = "finished";
    } else if (e.type === "SUBAGENT_ERROR") {
      const info = found.get(e.subagentRunId);
      if (!info) continue;
      info.state = "error";
      info.message = e.message;
      if (e.code !== undefined) info.code = e.code;
    } else if (e.type === "CUSTOM" && e.name === SUBAGENT_TRUNCATED_EVENT && e.subagentRunId !== undefined) {
      const info = found.get(e.subagentRunId);
      if (info) info.truncated = true;
    }
  }
  return [...found.values()];
}

/**
 * 서브에이전트 하나의 행 — 행 모양은 `toActivityRows` 와 같고, 그것이 띄운 서브에이전트는 kind "subagent" 행이다.
 * 도구가 아직 도는지는 부르는 쪽이 `ToolCallRow` 의 `live` 로 준다(`subagentLive`)
 */
export const toSubagentRows = (events: readonly RunEvent[], subagentRunId: string): ActivityRow[] =>
  toActivityRows(events, { subagentRunId });

export type SubagentStatus = "running" | "finished" | "stopped" | "failed" | "unknown";

/**
 * 서브에이전트가 지금 어떤 상태인가 — 알약·패널·타임라인이 모두 이것으로 정한다. `runActive` 는 띄운 실행이 아직 도는가,
 * `tasks` 는 그 실행이 띄운 백그라운드 작업.
 * - 작업 목록에 있으면 오류가 적혀 있어도 도는 중이다: 러너가 잠깐 끊긴 사이 서버가 잘못 닫은 기록일 수 있다.
 * - 끝난 실행에서 끝도 없고 목록에도 없으면 모른다: 옛 러너는 실행 뒤의 끝을 보내지 않았다
 */
export function subagentStatus(
  info: { subagentRunId: string; state: SubagentInfo["state"] | SubagentRow["state"]; code?: string },
  { runActive, tasks }: { runActive: boolean; tasks: readonly BackgroundTask[] },
): SubagentStatus {
  if (info.state === "finished") return "finished";
  if (tasks.some((t) => t.subagentRunId === info.subagentRunId)) return "running";
  if (info.state === "error") return info.code === "stopped" ? "stopped" : "failed";
  return runActive ? "running" : "unknown";
}

export const SUBAGENT_STATUS_LABEL: Record<SubagentStatus, string> = {
  running: "진행 중",
  finished: "완료",
  stopped: "중지됨",
  failed: "실패",
  unknown: "종료 여부 알 수 없음",
};

/** 결과가 오지 않은 도구·끝나지 않은 생각을 도는 중으로 그릴까 — 상한에 닿은 뒤의 결과는 오지 않는다 */
export const subagentLive = (status: SubagentStatus, truncated: boolean): boolean =>
  status === "running" && !truncated;

/** 도구 줄에 그것이 띄운 서브에이전트를 얹은 행 */
export type JoinedRow = ActivityRow | (SubagentRow & { tool: ToolRow });

/**
 * 서브에이전트를 띄운 도구 줄(Claude Code 의 `Agent`)과 그 서브에이전트 줄을 한 줄로 합친다. 둘 중 먼저 나온 자리에 선다 —
 * 어느 쪽이 먼저 오는지는 정해져 있지 않다. 짝이 없으면 그대로다
 */
export function joinSubagentTools(rows: readonly ActivityRow[]): JoinedRow[] {
  const tools = new Map<string, ToolRow>();
  for (const r of rows) if (r.kind === "tool") tools.set(r.toolCallId, r);
  const joined = new Map<string, SubagentRow & { tool: ToolRow }>();
  for (const r of rows) {
    if (r.kind !== "subagent" || r.parentToolCallId === undefined) continue;
    const tool = tools.get(r.parentToolCallId);
    if (tool && !joined.has(tool.toolCallId)) joined.set(tool.toolCallId, { ...r, tool });
  }
  if (joined.size === 0) return [...rows];
  const placed = new Set<string>();
  return rows.flatMap((r): JoinedRow[] => {
    const id = r.kind === "tool" ? r.toolCallId : r.kind === "subagent" ? r.parentToolCallId : undefined;
    const row = id === undefined ? undefined : joined.get(id);
    if (!row || (r.kind === "subagent" && r.subagentRunId !== row.subagentRunId)) return [r];
    if (placed.has(row.key)) return [];
    placed.add(row.key);
    return [row];
  });
}

/** 알약의 한 줄 — 백그라운드 작업이거나, 도는 실행 안의 서브에이전트를 같은 모양으로 옮긴 것 */
export type ActiveWork = {
  key: string;
  runId: string;
  /** 없으면 어느 서브에이전트인지 모른다(셸, 옛 러너의 작업) — 패널을 열 수 없다 */
  subagentRunId?: string;
  /** 작업 목록에 있는가 — 「종료」는 여기에만 */
  background: boolean;
  task: BackgroundTask;
};

/**
 * 한 대화에서 지금 도는 일. `running` 은 도는 실행마다의 이벤트, `tasks` 는 그 대화의 백그라운드 작업. 중첩 서브에이전트는 부모가 도는
 * 동안 세지 않고, 부모가 끝났는데 아직 돌면 센다(스펙 S15). 부모는 이벤트와 작업 목록 둘 다에서 안다 — 전경 중첩은 목록에 없고,
 * 끝난 실행의 이벤트는 이 탭에 없을 수 있다.
 * 같은 서브에이전트가 둘 다에 있으면 한 줄이다. 작업에 `subagentRunId` 가 없으면(옛 러너, 그리고 시작한 뒤 첫 목록 — 1초쯤 뒤의 목록이
 * 싣는다) 같은 실행에서 이름이나 설명이 맞는 하나를 짝으로 본다
 */
export function activeWork(
  running: readonly (readonly RunEvent[])[],
  tasks: readonly BackgroundTask[],
): ActiveWork[] {
  const infos = running.flatMap(subagentsOf);
  const active = infos.filter((info) => subagentStatus(info, { runActive: true, tasks }) === "running");
  const parents = new Map(
    [...infos, ...tasks].flatMap(({ subagentRunId, parentSubagentRunId }) =>
      subagentRunId !== undefined && parentSubagentRunId !== undefined
        ? [[subagentRunId, parentSubagentRunId]]
        : [],
    ),
  );
  const listed = new Set(tasks.flatMap((t) => t.subagentRunId ?? []));
  const alive = new Set([...listed, ...active.map((info) => info.subagentRunId)]);
  const insideParent = (id: string) => {
    const parent = parents.get(id);
    return parent !== undefined && alive.has(parent);
  };
  const unnamed = tasks.filter((t) => t.kind === "subagent" && t.subagentRunId === undefined);
  const items: ActiveWork[] = [];
  for (const { subagentRunId, runId, name, description, startedAt } of active) {
    if (listed.has(subagentRunId) || insideParent(subagentRunId)) continue;
    const twin = unnamed.findIndex(
      (t) =>
        t.originRunId === runId &&
        (t.subagentType === name || t.description === name || t.description === description),
    );
    if (twin >= 0) {
      unnamed.splice(twin, 1);
      continue;
    }
    items.push({
      key: subagentRunId,
      runId,
      subagentRunId,
      background: false,
      task: {
        taskId: subagentRunId,
        kind: "subagent",
        description: description ?? name,
        ...(description !== undefined && description !== name && { subagentType: name }),
        startedAt,
        originRunId: runId,
      },
    });
  }
  for (const task of tasks) {
    const { subagentRunId } = task;
    if (subagentRunId !== undefined && insideParent(subagentRunId)) continue;
    items.push({
      key: subagentRunId ?? task.taskId,
      runId: task.originRunId,
      ...(subagentRunId !== undefined && { subagentRunId }),
      background: true,
      task,
    });
  }
  return items.sort((a, b) => Date.parse(a.task.startedAt) - Date.parse(b.task.startedAt));
}

/** 종류마다 수 */
export function countWork(items: readonly ActiveWork[]): Record<BackgroundTask["kind"], number> {
  const counts = { subagent: 0, shell: 0, other: 0 };
  for (const { task } of items) counts[task.kind] += 1;
  return counts;
}
