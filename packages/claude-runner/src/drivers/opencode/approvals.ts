import { isAbsolute, resolve } from "node:path";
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
import { isInside } from "../../ceiling";
import { finalPath, placeOf } from "../../edit-places";
import { filesPlace, patternBase, type SessionFiles } from "../../inbound-files";
import type { PathMasker } from "../../mask";
import type { ApprovalOutcome } from "../../sink";
import { HELPER } from "./permissions";
import type { OpenCodeEvent } from "./server";

// OpenCode 가 묻는 것(`permission.asked`)에 답한다(실행 프로그램 스펙 15장). 읽기는 링크를 풀어 안인지 보고 대신 답하고, 셸과 파일 변경은 사람에게
// 묻는다. 서브에이전트의 물음도 같은 서버의 같은 이벤트로 온다. 모르는 물음과 다 보여 줄 수 없는 것은 거절한다.
// 허용은 늘 `once` 다 — `always` 는 사람의 DB 에 저장되어 터미널의 OpenCode 까지 묻지 않게 된다

export type Reply = { decision: "once" } | { decision: "reject"; message: string };
const ONCE: Reply = { decision: "once" };
/** 까닭을 적지 않고 거절하면 OpenCode 가 실행을 통째로 멈춘다 */
const DENIED: Reply = { decision: "reject", message: "The user did not approve this." };
const blocked = (why: string): Reply => ({
  decision: "reject",
  message: `Blocked by the dodok runner: ${why}`,
});

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const list = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") ? v : undefined;

export type OpenCodeApprovalsDeps = {
  runId: string;
  sessionKey: string;
  workdir: string;
  autoEdit: boolean;
  allowOutside: boolean;
  /** 이 세션의 첨부 — 묻지 않고 읽는다. 다른 세션의 것은 밖을 열었어도 막는다 */
  files?: SessionFiles;
  mask: PathMasker;
  /** 셸 명령의 가림 — 작업 디렉터리 밖 경로를 보인다. 무엇을 허락하는지 알아야 한다 */
  openMask: PathMasker;
  emit: (request: RunnerApprovalRequested) => void;
  withdraw: (id: string) => void;
  waitDecision: (id: string, signal: AbortSignal) => Promise<ApprovalOutcome>;
  signal: AbortSignal;
  /** OpenCode 에 답을 보낸다 */
  reply: (sessionId: string, requestId: string, reply: Reply) => Promise<void>;
  /** 우리가 답하지 않은 물음이 허용되었다 */
  onForeignAnswer: () => void;
  /** 묻지 않고 거절한 까닭 — 활동의 그 줄에 보인다 */
  onRefused?: (callId: string, reason: string) => void;
};

/** 이 경로를 묻지 않고 읽어도 되나 — 링크를 끝까지 푼다 */
export function readable(path: string, workdir: string): boolean {
  if (path.startsWith("~")) return false;
  const root = finalPath(workdir);
  const final = finalPath(resolve(workdir, path));
  return root !== undefined && final !== undefined && isInside(root, final);
}
/** 찾는 무늬가 폴더 밖으로 나갈 수 있나 */
const escapes = (pattern: string): boolean =>
  isAbsolute(pattern) || pattern.startsWith("~") || /(^|[/{,(|\\])\.\.([/},)|\\]|$)/.test(pattern);

export function createOpenCodeApprovals(deps: OpenCodeApprovalsDeps): {
  onEvent(event: OpenCodeEvent): void;
} {
  const ask = createApprovalCards(deps);
  /** 도구 호출 — 물음에는 셸의 폴더와 배경 실행 여부가 없다 */
  const calls = new Map<string, { name?: string; input?: Record<string, unknown> }>();
  const answered = new Set<string>();
  const keyOf = (sessionId: unknown, callId: unknown) => JSON.stringify([sessionId, callId]);

  async function shell(call: Record<string, unknown>, itemId: string): Promise<Reply> {
    const line = text(call.command);
    const folder = call.workdir === undefined ? "." : text(call.workdir);
    if (line === undefined || folder === undefined) return blocked("unreadable command");
    // 폴더가 밖을 가리키는 링크여도 OpenCode 는 말하지 않는다
    const cwd = finalPath(resolve(deps.workdir, folder));
    if (cwd === undefined || folder.startsWith("~")) return blocked("the working directory does not exist");
    const { command: _, workdir: __, description: ___, ...options } = call;
    const args = revealHidden(deps.openMask.json(JSON.stringify({ command: line, cwd, ...options })));
    if (tooLongToShow(args)) {
      deps.onRefused?.(itemId, LONG_COMMAND_REASON);
      return { decision: "reject", message: LONG_COMMAND_NOTE };
    }
    const ok = await ask({
      itemId,
      toolName: "Shell",
      summary: revealHidden(deps.openMask(line)),
      args,
      key: JSON.stringify([line, cwd, options]),
    });
    if (!ok) return DENIED;
    // 기다리는 사이 링크가 바뀌었으면 허락받은 자리가 아니다
    return finalPath(resolve(deps.workdir, folder)) === cwd ? ONCE : blocked("the working directory changed");
  }

  async function edit(
    resources: string[],
    metadata: Record<string, unknown>,
    itemId: string,
  ): Promise<Reply> {
    const files = Array.isArray(metadata.files) ? metadata.files.map(record) : [];
    const paths = [...new Set([...resources, ...files.flatMap((f) => text(f.file) ?? [])])];
    if (paths.some((p) => p.startsWith("~"))) return blocked("unreadable path");
    const places = paths.map((p) => placeOf(p, deps.workdir));
    const outside = places.includes("outside");
    if (outside && !deps.allowOutside) {
      deps.onRefused?.(itemId, "작업 디렉터리 밖의 파일을 변경하려고 해 거부했습니다");
      return blocked("the file is outside the working directory");
    }
    const guarded = places.includes("protected");
    if (deps.autoEdit && !outside && !guarded) return ONCE;
    const name = (path: string) => {
      const full = resolve(deps.workdir, path);
      return placeOf(path, deps.workdir) === "outside"
        ? deps.openMask.path(finalPath(full) ?? full)
        : deps.mask.path(full);
    };
    const shown = paths.map((path) => {
      const status = text(files.find((f) => f.file === path)?.status);
      return { path: name(path), ...(status === undefined ? {} : { kind: status }) };
    });
    const names = revealHidden(JSON.stringify(shown));
    if (names.length > ARGS_MAX / 2) {
      deps.onRefused?.(itemId, "변경할 파일이 너무 많아 승인 카드에 다 표시할 수 없습니다");
      return blocked("too many files to show for approval");
    }
    // 파일 목록이 먼저다 — 내용이 길어 잘려도 어느 파일인지는 모두 보인다
    const diffs = revealHidden(deps.mask.json(JSON.stringify(files.map((f) => text(f.patch) ?? ""))));
    const ok = await ask({
      itemId,
      toolName: "Edit",
      ...(outside
        ? { notice: APPROVAL_NOTICES.outside }
        : guarded
          ? { notice: APPROVAL_NOTICES.protected }
          : {}),
      summary: revealHidden(shown.map((s) => `${s.kind ?? "modified"} ${s.path}`).join(", ")),
      args: cutArgs(`{"files":${names},"diffs":${diffs}}`),
      key: JSON.stringify(["edit", paths]),
    });
    if (!ok) return DENIED;
    return paths.every((p, i) => placeOf(p, deps.workdir) === places[i]) ? ONCE : blocked("the file moved");
  }

  async function judge(data: Record<string, unknown>): Promise<Reply> {
    const callId = text(record(data.source).id);
    const resources = list(data.resources);
    if (callId === undefined || resources === undefined) return blocked("unknown request");
    const metadata = record(data.metadata);
    const call = calls.get(keyOf(data.sessionID, callId));
    // 물음의 상대 경로는 작업 디렉터리가 기준이다(잰 것). 도구에 준 경로와 다른 자리를 가리키면 기준이 바뀐 것이라 믿지 않는다
    const given = text(call?.input?.path);
    const place = (path: string) => finalPath(resolve(deps.workdir, path)) ?? resolve(deps.workdir, path);
    const told = data.action === "glob" || data.action === "grep" ? text(metadata.path) : resources[0];
    if (
      ["read", "glob", "grep", "edit"].includes(String(data.action)) &&
      given !== undefined &&
      !given.startsWith("~") &&
      (told === undefined || place(told) !== place(given))
    )
      return blocked("unreadable path");
    const received = (path: unknown, search = false) =>
      deps.files === undefined || typeof path !== "string" || path.startsWith("~")
        ? "elsewhere"
        : filesPlace(path, deps.workdir, deps.files, search);
    const inside = (ok: boolean, places: ReturnType<typeof received>[] = []): Reply => {
      if (places.includes("other")) {
        deps.onRefused?.(callId, "다른 대화의 첨부 파일을 읽으려고 해 거부했습니다");
        return blocked("the path holds files from other conversations");
      }
      if (ok || deps.allowOutside || (places.length > 0 && places.every((p) => p === "own"))) return ONCE;
      deps.onRefused?.(callId, "작업 디렉터리 밖을 읽으려고 해 거부했습니다");
      return blocked("the path is outside the working directory");
    };
    switch (data.action) {
      case "read":
        return inside(
          resources.every((path) => readable(path, deps.workdir)),
          resources.map((path) => received(path)),
        );
      case "glob":
      case "grep": {
        const path = metadata.path ?? ".";
        const patterns = [...(data.action === "glob" ? resources : []), metadata.include ?? ""];
        const stays = patterns.every((p) => typeof p === "string" && !escapes(p));
        const searched = [
          path,
          ...(data.action === "glob" && typeof path === "string"
            ? resources.map((p) => patternBase(p, path))
            : []),
        ].map((p) => received(p, true));
        return inside(
          typeof path === "string" && readable(path, deps.workdir) && stays,
          // 무늬가 밖으로 나갈 수 있으면 시작한 자리만으로 허락하지 않는다
          searched.map((p) => (p === "own" && !stays ? "elsewhere" : p)),
        );
      }
      // 이 물음 뒤에 그 도구의 물음이 따로 온다. 셸은 그 카드에 폴더와 명령이 모두 보인다
      case "external_directory":
        return call?.name === "shell" ? ONCE : inside(false);
      case "shell":
        return call?.name === "shell" && call.input !== undefined
          ? shell(call.input, callId)
          : blocked("unknown command");
      case "edit":
        return edit(resources, metadata, callId);
      case "subagent":
        return resources.every((r) => r === HELPER) ? ONCE : blocked("this subagent is not available");
      default:
        return blocked("this action is not available");
    }
  }

  return {
    onEvent({ type, data }) {
      const key = keyOf(data.sessionID, data.id);
      if (type === "session.tool.input.started") calls.set(key, { ...calls.get(key), name: text(data.name) });
      else if (type === "session.tool.called")
        calls.set(key, { ...calls.get(key), input: record(data.input) });
      else if (type === "session.tool.success" || type === "session.tool.failed") calls.delete(key);
      else if (type === "permission.replied") {
        // 같은 사용자로 도는 명령은 서버의 비밀번호를 읽어 스스로 허용할 수 있다. 막지는 못하고 보는 즉시 멈춘다
        if (data.reply !== "reject" && !answered.has(String(data.requestID))) deps.onForeignAnswer();
      } else if (type === "permission.asked") {
        const id = text(data.id);
        const sessionId = text(data.sessionID);
        if (id === undefined || sessionId === undefined) return;
        void judge(data)
          .catch(() => blocked("could not check this request"))
          .then((reply) => {
            if (reply.decision === "once") answered.add(id);
            return deps.reply(sessionId, id, reply);
          })
          .catch(() => {});
      }
    },
  };
}
