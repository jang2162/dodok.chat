import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { APPROVAL_NOTICES, type RunnerApprovalRequested } from "@dodok/shared";
import { ARGS_MAX, cutArgs, elide, revealHidden, SUMMARY_MAX } from "../../approval-text";
import { isInside } from "../../ceiling";
import type { PathMasker } from "../../mask";
import type { ApprovalOutcome } from "../../sink";
import type { CodexRequest } from "./rpc";

// Codex 가 묻는 것을 사람에게 전한다(실행 프로그램 스펙 4.1·4.2). 아는 것만 묻고, 모르는 물음과 다 보여 줄 수 없는 것은 거절한다.
// 허용은 늘 「이번 한 번」 으로 답한다 — Codex 의 「세션 동안」·「규칙 저장」 은 사용자의 CODEX_HOME 에 남거나 넓게 풀린다. 「항상 허용」 은
// 러너가 이 실행 동안 같은 것만 기억한다

const ACCEPT = { decision: "accept" };
const DECLINE = { decision: "decline" };

/** 묻지 않고 고치지 않는 자리 — 여기 쓴 것은 다음에 저절로 실행되거나 권한을 바꾼다. 대소문자를 가리지 않는 디스크가 있다 */
const PROTECTED = new Set([
  ".git",
  ".codex",
  ".opencode",
  ".claude",
  ".agents",
  ".cursor",
  ".husky",
  ".vscode",
  ".idea",
  ".gitconfig",
  ".gitmodules",
  ".mcp.json",
  ".claude.json",
  ".ripgreprc",
  ".npmrc",
  ".pnpmfile.cjs",
  ".envrc",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".bash_login",
]);

type Change = { path: string; kind: string; to?: string; diff: string };

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** 링크를 끝까지 푼 자리 — 아직 없는 파일이면 있는 부모까지 풀고 나머지를 붙인다. 풀 수 없으면(끊긴 링크, 권한) undefined */
export function finalPath(path: string): string | undefined {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(realpathSync.native(at), ...rest);
    } catch (error) {
      // 끊긴 링크도 ENOENT 다 — 링크 자체는 있으므로 부모 목록으로 넘어가면 밖을 안으로 본다
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || isLink(at) || dirname(at) === at)
        return undefined;
      rest.unshift(basename(at));
    }
  }
}
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 이 파일 변경이 닿는 자리 */
export function placeOf(path: string, workdir: string): "inside" | "protected" | "outside" {
  const final = finalPath(resolve(workdir, path));
  const root = finalPath(workdir);
  if (final === undefined || root === undefined || !isInside(root, final) || final === root) return "outside";
  const parts = final.slice(root.length).split("/");
  return parts.some((p) => PROTECTED.has(p.normalize("NFC").toLowerCase())) ? "protected" : "inside";
}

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
};

export function createCodexApprovals(deps: CodexApprovalsDeps): {
  onRequest(request: CodexRequest): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
} {
  const fileChanges = new Map<string, Change[]>();
  const always = new Set<string>();
  let count = 0;

  /** 카드를 띄우고 답을 기다린다 — 허용이면 true. 답이 없으면(시간 초과, 중지, 끊김) false */
  async function ask(card: {
    itemId: string;
    toolName: string;
    notice?: string;
    summary: string;
    args: string;
    key?: string;
  }): Promise<boolean> {
    if (deps.signal.aborted) return false;
    if (card.key !== undefined && always.has(card.key)) return true;
    // 같은 항목이 두 번 물을 수 있다(붙들어 둔 셸에 글 넣기)
    const id = `${card.itemId.slice(0, 80)}:${++count}`;
    const decision = deps.waitDecision(id, deps.signal);
    const head = card.notice === undefined ? "" : `${card.notice}\n`;
    deps.emit({
      providerApprovalId: id,
      runId: deps.runId,
      sessionKey: deps.sessionKey,
      toolCallId: card.itemId,
      toolName: card.toolName,
      summary: head + elide(card.summary, SUMMARY_MAX - head.length),
      args: card.args,
      canAllowAlways: card.key !== undefined,
    });
    let outcome: ApprovalOutcome;
    try {
      outcome = await decision;
    } catch {
      deps.withdraw(id);
      return false;
    }
    if (outcome.decision === "deny") return false;
    if (outcome.decision === "allow-always" && card.key !== undefined) always.add(card.key);
    return true;
  }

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
    // 끝이 잘린 채 허락받지 않는다
    if (args.length > ARGS_MAX) {
      deps.onRefused?.(text(params.itemId) ?? "", "명령이 너무 길어 승인 카드에 다 표시할 수 없습니다");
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
      deps.onRefused?.(itemId, "작업 디렉터리 밖의 파일을 변경하려고 해 거절했습니다");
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
