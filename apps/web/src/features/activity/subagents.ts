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
