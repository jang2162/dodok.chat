import { resolve } from "node:path";
import { APPROVAL_NOTICES, type RunnerApprovalRequested } from "@dodok/shared";
import { createApprovalCards } from "../../approval-cards";
import {
  ARGS_MAX,
  cutArgs,
  LONG_COMMAND_NOTE,
  LONG_COMMAND_REASON,
  revealHidden,
  tooLongToShow,
} from "../../approval-text";
import { finalPath, placeOf } from "../../edit-places";
import type { PathMasker } from "../../mask";
import type { ApprovalOutcome } from "../../sink";
import type { CodexRequest } from "./rpc";

// Codex 가 묻는 것을 사람에게 전한다(실행 프로그램 스펙 4.1·4.2). 아는 것만 묻고, 모르는 물음과 다 보여 줄 수 없는 것은 거절한다.
// 허용은 늘 「이번 한 번」 으로 답한다 — Codex 의 「세션 동안」·「규칙 저장」 은 사용자의 CODEX_HOME 에 남거나 넓게 풀린다. 「항상 허용」 은
// 러너가 이 실행 동안 같은 것만 기억한다

const ACCEPT = { decision: "accept" };
const DECLINE = { decision: "decline" };

type Change = { path: string; kind: string; to?: string; diff: string };

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** `item/started` 의 파일 변경 — 물음에는 무엇을 바꾸는지가 없어 여기서 기억해 둔다. 모양이 다르면 undefined */
function changesOf(item: Record<string, unknown>): Change[] | undefined {
  if (!Array.isArray(item.changes) || item.changes.length === 0) return undefined;
  const out: Change[] = [];
  for (const raw of item.changes) {
    const c = record(raw);
    const kind = record(c.kind);
    const path = text(c.path);
    const type = text(kind.type);
    const to = kind.move_path;
    if (path === undefined || type === undefined || (to != null && typeof to !== "string")) return undefined;
    out.push({ path, kind: type, ...(to == null ? {} : { to }), diff: text(c.diff) ?? "" });
  }
  return out;
}

export type CodexApprovalsDeps = {
  runId: string;
  sessionKey: string;
  workdir: string;
  autoEdit: boolean;
  allowEdit: boolean;
  allowOutside: boolean;
  /** 승인해도 샌드박스가 남는다(permissions.ts confine) */
  confined: boolean;
  mask: PathMasker;
  /** 샌드박스 밖에서 도는 명령의 가림 — 작업 디렉터리 밖 경로를 보인다. 무엇을 허락하는지 알아야 한다 */
  openMask: PathMasker;
  emit: (request: RunnerApprovalRequested) => void;
  withdraw: (id: string) => void;
  waitDecision: (id: string, signal: AbortSignal) => Promise<ApprovalOutcome>;
  signal: AbortSignal;
  /** 묻지 않고 거절한 까닭 — 활동의 그 줄에 보인다 */
  onRefused?: (itemId: string, reason: string) => void;
  /** 그 까닭을 에이전트에게 알린다. Codex 의 거절에는 글을 실을 칸이 없어 모델은 사람이 거절한 것으로 안다 */
  tell?: (threadId: string, note: string) => Promise<void>;
};

export function createCodexApprovals(deps: CodexApprovalsDeps): {
  onRequest(request: CodexRequest): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
} {
  const fileChanges = new Map<string, Change[]>();
  const ask = createApprovalCards(deps);

  async function command(params: Record<string, unknown>): Promise<object> {
    const line = text(params.command);
    const kind = params.kind ?? "command";
    // 네트워크만 따로 여는 물음은 우리가 켜지 않은 기능이다
    if (line === undefined || params.networkApprovalContext != null) return DECLINE;
    if (kind !== "command" && kind !== "writeStdin") return DECLINE;
    const input = {
      command: line,
      ...(text(params.cwd) === undefined ? {} : { cwd: params.cwd }),
      ...(text(params.reason) === undefined ? {} : { reason: params.reason }),
      ...(params.additionalPermissions == null
        ? {}
        : { additionalPermissions: params.additionalPermissions }),
    };
    const args = revealHidden(deps.openMask.json(JSON.stringify(input)));
    if (tooLongToShow(args)) {
      deps.onRefused?.(text(params.itemId) ?? "", LONG_COMMAND_REASON);
      // 거절보다 먼저 넣어야 모델의 다음 차례에 함께 간다
      await deps.tell?.(text(params.threadId) ?? "", LONG_COMMAND_NOTE).catch(() => {});
      return DECLINE;
    }
    const ok = await ask({
      itemId: text(params.itemId) ?? "command",
      toolName: "Shell",
      notice: deps.confined ? APPROVAL_NOTICES.confined : APPROVAL_NOTICES.sandbox,
      summary: revealHidden(deps.openMask(line)),
      args,
      // 셸에 넣는 글은 같은 글이라도 그때의 셸에 따라 뜻이 다르다
      ...(kind === "command"
        ? { key: JSON.stringify([line, params.cwd, params.additionalPermissions]) }
        : {}),
    });
    return ok ? ACCEPT : DECLINE;
  }

  async function fileChange(params: Record<string, unknown>): Promise<object> {
    const itemId = text(params.itemId);
    const changes = itemId === undefined ? undefined : fileChanges.get(itemId);
    // grantRoot 는 그 아래를 실행 내내 여는 물음이다
    if (itemId === undefined || changes === undefined || params.grantRoot != null || !deps.allowEdit)
      return DECLINE;
    const paths = changes.flatMap((c) => (c.to === undefined ? [c.path] : [c.path, c.to]));
    const places = paths.map((p) => placeOf(p, deps.workdir));
    const outside = places.includes("outside");
    if (outside && !deps.allowOutside) {
      deps.onRefused?.(itemId, "작업 디렉터리 밖의 파일을 변경하려고 해 거부했습니다");
      return DECLINE;
    }
    const guarded = places.includes("protected");
    if (deps.autoEdit && !outside && !guarded) return ACCEPT;
    // 밖을 고치면 링크가 닿는 진짜 자리를 보인다
    const name = (path: string) => {
      const full = resolve(deps.workdir, path);
      return placeOf(path, deps.workdir) === "outside"
        ? deps.openMask.path(finalPath(full) ?? full)
        : deps.mask.path(full);
    };
    const shown = changes.map((c) => ({
      path: name(c.path),
      ...(c.to === undefined ? {} : { to: name(c.to) }),
      kind: c.kind,
    }));
    const list = shown.map((s) => `${s.kind} ${s.path}${"to" in s ? ` → ${s.to}` : ""}`).join(", ");
    const files = revealHidden(JSON.stringify(shown));
    if (files.length > ARGS_MAX / 2) {
      deps.onRefused?.(itemId, "변경할 파일이 너무 많아 승인 카드에 다 표시할 수 없습니다");
      return DECLINE;
    }
    // 파일 목록이 먼저다 — 내용이 길어 잘려도 어느 파일인지는 모두 보인다
    const diffs = revealHidden(deps.mask.json(JSON.stringify(changes.map((c) => c.diff))));
    const ok = await ask({
      itemId,
      toolName: "Edit",
      ...(outside
        ? { notice: APPROVAL_NOTICES.outside }
        : guarded
          ? { notice: APPROVAL_NOTICES.protected }
          : {}),
      summary: revealHidden(list),
      args: cutArgs(`{"files":${files},"diffs":${diffs}}`),
      key: JSON.stringify(["edit", paths]),
    });
    if (!ok) return DECLINE;
    // 기다리는 사이 링크가 바뀌었으면 허락받은 자리가 아니다
    return paths.every((p, i) => placeOf(p, deps.workdir) === places[i]) ? ACCEPT : DECLINE;
  }

  return {
    async onRequest({ method, params }) {
      const p = record(params);
      switch (method) {
        case "item/commandExecution/requestApproval":
          return command(p);
        case "item/fileChange/requestApproval":
          return fileChange(p);
        // 권한을 더 달라는 물음 — 아무것도 주지 않는다
        case "item/permissions/requestApproval":
          return { permissions: {}, scope: "turn" };
        case "mcpServer/elicitation/request":
          return { action: "decline", content: null, _meta: null };
        case "item/tool/requestUserInput":
          return { answers: {} };
        case "execCommandApproval":
        case "applyPatchApproval":
          return { decision: "denied" };
        default:
          return undefined;
      }
    },
    onNotification(method, params) {
      const item = record(record(params).item);
      if (item.type !== "fileChange" || typeof item.id !== "string") return;
      if (method === "item/completed") fileChanges.delete(item.id);
      else if (method === "item/started") {
        const changes = changesOf(item);
        if (changes) fileChanges.set(item.id, changes);
      }
    },
  };
}
