import { z } from "zod";
import { diffCounts, lineDiff, textLines } from "./lineDiff";
import { isTruncated, type ToolRow } from "./timeline";

/** 사람이 읽는 말로 보일 수 있는 도구 호출. 풀지 못한 인자는 원문으로 남는다 — 짐작한 내용을 보이지 않는다 */
export type ToolView =
  | { kind: "edit"; path: string; edits: { before: string; after: string; all: boolean }[] }
  | { kind: "write"; path: string; content: string }
  | { kind: "read"; path: string }
  | { kind: "command"; command: string }
  | { kind: "search"; pattern: string };

const filled = z.string().refine((text) => text.trim() !== "");
const editFields = { old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() };
const toEdit = (e: { old_string: string; new_string: string; replace_all?: boolean | undefined }) => ({
  before: e.old_string,
  after: e.new_string,
  all: e.replace_all === true,
});
const search = z
  .object({ pattern: filled })
  .transform((args): ToolView => ({ kind: "search", pattern: args.pattern }));

const command = z
  .object({ command: filled })
  .transform((args): ToolView => ({ kind: "command", command: args.command }));

/** Claude Code 의 도구 이름과 인자 칸. 이름만 같고 칸이 다른 도구(다른 에이전트의 `Read` 등)는 여기서 걸러진다 */
const TOOLS = new Map<string, z.ZodType<ToolView>>([
  [
    "Edit",
    z
      .object({ file_path: filled, ...editFields })
      .transform((args): ToolView => ({ kind: "edit", path: args.file_path, edits: [toEdit(args)] })),
  ],
  [
    "MultiEdit",
    z
      .object({ file_path: filled, edits: z.array(z.object(editFields)).min(1) })
      .transform((args): ToolView => ({ kind: "edit", path: args.file_path, edits: args.edits.map(toEdit) })),
  ],
  [
    "Write",
    z
      .object({ file_path: filled, content: z.string() })
      .transform((args): ToolView => ({ kind: "write", path: args.file_path, content: args.content })),
  ],
  [
    "Read",
    z.object({ file_path: filled }).transform((args): ToolView => ({ kind: "read", path: args.file_path })),
  ],
  ["Bash", command],
  // Codex — 러너가 명령의 껍데기를 벗겨 이 이름으로 보낸다. 파일 변경은 위의 이름을 쓴다
  ["Shell", command],
  ["Grep", search],
  ["Glob", search],
]);

export function parseToolView(name: string, args: string | undefined): ToolView | undefined {
  const schema = TOOLS.get(name);
  if (!schema || args === undefined || isTruncated(args)) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(args);
  } catch {
    // 아직 흐르는 인자(조각)
    return undefined;
  }
  return schema.safeParse(json).data;
}

/** 경로의 마지막 두 조각. Windows 러너의 `\` 도 구분자로 본다 */
export function shortPath(path: string): string {
  return (
    path
      .split(/[\\/]/)
      .filter((part) => part !== "")
      .slice(-2)
      .join("/") || path
  );
}

/** 도구 호출의 결말 — 줄의 상태 원과 글이 함께 쓴다. `missing` 은 결과 없이 런이 끝난 것 */
export type ToolOutcome = "running" | "done" | "failed" | "missing";

/**
 * 끝남은 `row.state` 가 아니라 결과로 정한다 — Claude 러너의 `TOOL_CALL_END` 는 입력 블록이 닫힌 것뿐이고,
 * 도구는 그 뒤에 승인을 기다리거나 돈다(ADR 0007)
 */
export function toolOutcome(row: Pick<ToolRow, "ok" | "result">, live: boolean): ToolOutcome {
  if (row.ok === false) return "failed";
  if (row.ok !== undefined || row.result !== undefined) return "done";
  return live ? "running" : "missing";
}

const UNFINISHED: Partial<Record<ToolOutcome, string>> = {
  running: " 중",
  failed: " 실패",
  missing: " · 결과 없음",
};

/** 줄에 적는 말. 줄 수는 끝난 호출에만 적는다 — 도는 중이거나 실패한 수정이 바뀐 것처럼 읽히지 않게 */
export function toolLabel(view: ToolView, outcome: ToolOutcome): string {
  const unfinished = UNFINISHED[outcome];
  switch (view.kind) {
    case "edit":
      return `${shortPath(view.path)} 수정${unfinished ?? editSize(view.edits)}`;
    case "write":
      return `${shortPath(view.path)} 쓰기${unfinished ?? ` · ${textLines(view.content).length}줄`}`;
    case "read":
      return `${shortPath(view.path)} 읽기${unfinished ?? ""}`;
    case "command":
      return view.command.replace(/\s+/g, " ").trim();
    case "search":
      return `"${view.pattern}" 검색`;
  }
}

/**
 * 모두 바꾸기는 몇 곳인지 인자로 알 수 없어 줄 수를 적지 않는다. 러너가 경로를 가려 앞뒤가 같아진 수정도 적지 않는다 —
 * `+0 −0` 은 아무것도 안 바꾼 것으로 읽힌다
 */
function editSize(edits: Extract<ToolView, { kind: "edit" }>["edits"]): string {
  if (edits.some((edit) => edit.all)) return " · 모두 변경";
  const total = { added: 0, removed: 0 };
  for (const edit of edits) {
    const { added, removed } = diffCounts(lineDiff(edit.before, edit.after));
    total.added += added;
    total.removed += removed;
  }
  if (total.added === 0 && total.removed === 0) return "";
  return ` +${total.added} −${total.removed}`;
}
