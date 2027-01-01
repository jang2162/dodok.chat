/**
 * 가짜 러너 — 실제 러너 어댑터(`/runner` 네임스페이스)에 socket.io-client 로 붙는다. 모델·SDK·CLI 는 흉내 내지 않는다.
 *
 * 실제 러너(`packages/claude-runner`)와 같은 순서·모양: 토큰 handshake → `hello`(RunnerHello — 루트·프로그램·천장) ack →
 * `fs.list`·`project.check` 에 onFsList·onProjectCheck 로 답하고, `run.start` 를 받으면 대본(script)
 * 대로 `run.event`(텍스트·도구) → `run.final`. 대본은 승인 요청(`approval.requested` → `approval.resolve` 대기)·`outbound.post`·
 * 끊기를 부를 수 있다. `run.abort` 를 받으면 실제 러너처럼 `run.final { text: "", stopReason: "aborted" }` 로 끝낸다.
 * 백그라운드 작업(능력 backgroundTasks 를 hello 에 실을 때)은 시험이 tasks·followup 으로 부르고, 서버의 task.stop·session.release 는
 * 기록한다. 통합 시나리오와 dev:fake 가 함께 쓴다
 */
import {
  type ComponentsV1,
  type ControlResult,
  permissionModeRank,
  RUNNER_FS_LIST_MAX,
  RunnerProjectStatusRead,
  type RunnerProjectStatusResult,
  RUNNER_NAMESPACE,
  RUNNER_POST_ID_PREFIX,
  RUNNER_PROTOCOL,
  RUNNER_SUBAGENT_EVENTS_MAX,
  type RunEventBody,
  type RunnerApprovalRequested,
  type RunnerApprovalResolve,
  type AgentCommand,
  ceilingMessage,
  RunnerCommandsList,
  type RunnerCommandsListResult,
  type RunnerHello,
  RunnerHelloResult,
  type RunnerOutboundAck,
  type RunnerOutboundPost,
  type RunnerSurfaceAck,
  RunnerPathCheck,
  type RunnerPathCheckResult,
  type RunnerProgramStatus,
  type RunnerProjectCheckResult,
  type RunnerProjectRef,
  type RunnerFsListResult,
  type RunnerRunAbort,
  type RunnerRunAck,
  type RunnerRunAgent,
  type RunnerRunFinal,
  RunnerRunStart,
  RunnerWorktreeCreate,
  type RunnerWorktreeCreateResult,
  RunnerWorktreeRemove,
  type RunnerWorktreeRemoveResult,
  RunnerRestart,
  type RunnerRestartResult,
  RunnerUpdate,
  type RunnerUpdateResult,
  type BackgroundTask,
  type RunnerFollowupRequest,
  RunnerFollowupResult,
  RunnerSessionRelease,
  RunnerSettingsApply,
  type RunnerSettingsReport,
  type RunnerSubagentEvents,
  RunnerTaskStop,
  type RunnerTaskStopResult,
} from "@dodok/shared";
import { randomUUID } from "node:crypto";
import { io, type Socket } from "socket.io-client";
import type { z } from "zod";

/** 대본 하나가 받는 런 손잡이 — 부르는 순서대로 프레임이 나간다 */
export type FakeRunnerRun = {
  readonly start: RunnerRunStart;
  readonly runId: string;
  /** 텍스트 델타(첫 델타 앞에 TEXT_MESSAGE_START) */
  text(delta: string): void;
  /** 도구 하나 — START·ARGS·END 뒤 RESULT(ok) */
  tool(name: string, args: unknown, result: string): void;
  /** 추론 한 덩이 — START·조각마다 CONTENT·END(실제 러너의 thinking 블록 하나) */
  reasoning(chunks: string[]): void;
  /**
   * 이벤트를 그대로 보낸다 — 결과를 나중에 주는 도구, 서브에이전트 활동. 실제 연결처럼 런이 끝난 뒤에는 LATE_SUBAGENT_MS 마다 묶어
   * subagent.events 로 보내고, 끊긴 동안은 쥐었다가 다시 붙으면 보낸다(그 뒤에 본 답의 이벤트를 주면 서버가 계약 밖으로 버린다)
   */
  events(bodies: RunEventBody[]): void;
  /** approval.requested 를 보내고 서버의 approval.resolve 를 기다린다. 중지되면 withdrawn 을 보내고 null */
  approval(input: {
    toolName: string;
    summary: string;
    /** 도구 입력 전체 — 안 주면 요약만 보내던 옛 러너다 */
    args?: string;
    canAllowAlways?: boolean;
  }): Promise<RunnerApprovalResolve | null>;
  /** outbound.post — deliver 의 채널·에이전트·세션·스레드·runId 를 그대로 싣는다(어댑터가 대조한다) */
  post(input: {
    text?: string;
    /** 입력 모양(기본값 전) — 서버가 경계에서 ComponentsV1 로 파싱한다 */
    components?: z.input<typeof ComponentsV1>;
    attachmentIds?: string[];
    surface?: RunnerOutboundPost["surface"];
  }): Promise<RunnerOutboundAck>;
  /** outbound.surface — 보낸 A2UI 카드를 고친다 */
  surface(surfaceId: string, code: string): Promise<RunnerSurfaceAck>;
  /**
   * control.call 을 보내고 ack(서버의 결과)를 기다린다 — 확인 카드를 기다리는 동안 늦게 온다. runId 는 기본 이 런, 런이 끝난 뒤에도
   * 보낼 수 있다(늦은 호출을 잴 때)
   */
  control(tool: string, args: Record<string, unknown>, opts?: { runId?: string }): Promise<ControlResult>;
  /** run.session — 세션 id 를 스스로 짓는 프로그램(serverSessionIds 없음)처럼 알린다 */
  session(providerSessionId: string): void;
  /** run.model — 실제로 쓰는 모델과 이름 */
  model(model: string, label: string): void;
  final(text: string, opts?: Partial<Omit<RunnerRunFinal, "runId" | "text">>): void;
  error(code: string, message: string): void;
  /** run.abort 를 받으면 풀린다 */
  readonly aborted: Promise<void>;
  readonly isAborted: boolean;
};

export type FakeRunnerScript = (run: FakeRunnerRun) => void | Promise<void>;

export type FakeRunnerOptions = {
  /** 서버 주소(`http://127.0.0.1:<port>`). `/runner` 는 붙여서 접속한다 */
  url: string;
  token: string;
  /** 기본 hello(fakeRunnerHello) 위에 덮는다 — 루트·프로그램·둘러보기 */
  hello?: Partial<RunnerHello>;
  script?: FakeRunnerScript;
  /**
   * 실제 러너의 재접속 규칙(claude-runner connection.ts)을 흉내 낸다 — 서버가 끊은 것(`io server disconnect`)이 아닌 끊김이면
   * minMs·2^n(상한 maxMs) 뒤 다시 붙어 hello 까지 한다. 붙지 못하면(서버가 아직 없음) 같은 규칙으로 또. 없으면 스스로 다시 붙지 않는다
   */
  autoReconnect?: { minMs: number; maxMs: number };
  /**
   * 이 러너 머신의 디렉터리 나무(루트 id 마다). 주면 실제 러너처럼 fs.list·project.check 를 나무로 답하고, run.start 마다 지금
   * hello(루트·프로그램·상한)와 나무로 천장을 본다 — 걸리면 dispatch 뒤 run.error RUNNER_CEILING <항목>(대본은 돌지 않는다)
   */
  tree?: FakeTree;
  /**
   * settings.apply(앱의 러너 설정)에 무엇으로 답할지 — 없으면 천장 없는 러너처럼 받은 버전·루트 모두 ok·깎인 칸 없음. 옵션으로 받는
   * 까닭: 서버는 hello 답 직후에 settings.apply 를 보내므로, startFakeRunner 가 돌아온 뒤 바꿔 끼우면 첫 보고를 놓친다
   */
  onSettingsApply?: (apply: RunnerSettingsApply) => RunnerSettingsReport | undefined;
  /** path.check(앱이 루트를 더하기 전 확인)에 무엇으로 답할지 — 없으면 언제나 있는 디렉터리 */
  onPathCheck?: (req: RunnerPathCheck) => RunnerPathCheckResult | undefined;
};

/**
 * 가짜 러너 머신의 디렉터리 — git 이면 `.git` 이 있는 것처럼(저장소 맨 위). worktree 면 그 브랜치의 git 워크트리(`.git` 이 파일)다 —
 * 가짜 worktree.create 가 나무에 더한다
 */
export type FakeDir = { git?: boolean; worktree?: { branch: string }; children?: Record<string, FakeNode> };
/** 디렉터리, 파일, 또는 루트 밖을 가리키는 심볼릭 링크 */
export type FakeNode = FakeDir | "file" | "outside";
/** 루트 id → 그 루트 디렉터리. hello 가 알리지 않는 루트는 나무에 있어도 「없음」이다(러너 설정에서 지운 루트) */
export type FakeTree = Record<string, FakeDir>;

type Resolved =
  | { ok: true; dir: FakeDir }
  | { ok: false; reason: Exclude<RunnerProjectCheckResult, { ok: true }>["reason"] };

/** 실제 러너 ceiling.ts `resolveProject` 와 같은 갈래 — 루트 없음·없음·루트 밖·파일 */
function resolveFake(hello: RunnerHello, tree: FakeTree, ref: RunnerProjectRef): Resolved {
  const root = tree[ref.rootId];
  if (!root || !hello.roots.some((r) => r.id === ref.rootId)) return { ok: false, reason: "root_missing" };
  let node: FakeNode = root;
  for (const part of ref.relPath === "" ? [] : ref.relPath.split("/")) {
    if (typeof node === "string") return { ok: false, reason: "not_found" };
    const next: FakeNode | undefined = node.children?.[part];
    if (next === undefined) return { ok: false, reason: "not_found" };
    if (next === "outside") return { ok: false, reason: "outside_root" };
    node = next;
  }
  return typeof node === "string" ? { ok: false, reason: "not_directory" } : { ok: true, dir: node };
}

/** 실제 러너 fs-browse.ts `listDirectory` 처럼 — 디렉터리만, 숨김·루트 밖 링크 제외, 코드 포인트 순 500개 */
export function fakeFsList(hello: RunnerHello, tree: FakeTree, ref: RunnerProjectRef): RunnerFsListResult {
  if (!hello.browse) return { ok: false, code: "FORBIDDEN" };
  const resolved = resolveFake(hello, tree, ref);
  if (!resolved.ok) return { ok: false, code: "NOT_FOUND" };
  const dirs = Object.entries(resolved.dir.children ?? {})
    .filter(([name, node]) => !name.startsWith(".") && typeof node !== "string")
    .map(([name, node]) => ({ name, isGitRepo: (node as FakeDir).git === true }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    ok: true,
    entries: dirs.slice(0, RUNNER_FS_LIST_MAX),
    truncated: dirs.length > RUNNER_FS_LIST_MAX,
  };
}

export function fakeProjectCheck(
  hello: RunnerHello,
  tree: FakeTree,
  ref: RunnerProjectRef,
): RunnerProjectCheckResult {
  const resolved = resolveFake(hello, tree, ref);
  if (!resolved.ok) return resolved;
  const isGitRepo = resolved.dir.git === true || resolved.dir.worktree !== undefined;
  // isGitTop 은 워크트리 능력을 알리는(새) 러너만 싣는다 — 옛 러너 흉내는 그대로
  return hello.capabilities.includes("worktrees")
    ? { ok: true, isGitRepo, isGitTop: resolved.dir.git === true }
    : { ok: true, isGitRepo };
}

/** 이 이름의 브랜치로 만든 워크트리는 가짜 worktree.remove 가 dirty 로 답한다(dev:fake 대본 키 — 보관 409 를 손으로 보려고) */
export const FAKE_DIRTY_BRANCH_KEY = "dirty";

/** 나무 안에서 그 저장소(git 디렉터리) 아래 워크트리들의 브랜치 */
function worktreeBranches(dir: FakeDir, out: string[] = []): string[] {
  for (const child of Object.values(dir.children ?? {})) {
    if (typeof child === "string") continue;
    if (child.worktree) out.push(child.worktree.branch);
    worktreeBranches(child, out);
  }
  return out;
}

/**
 * 실제 러너 worktrees.ts `createWorktree` 의 갈래를 나무로 흉내 낸다 — 저장소 맨 위만, `-` 시작·공백 브랜치는 invalid_branch, 같은
 * 브랜치의 워크트리가 이미 있으면 branch_in_use, 같은 자리에 같은 브랜치로 이미 있으면 adopted, 비지 않은 자리는 target_exists. 루트
 * 밖·없는 루트는 경로를 풀어 가른다. 성공하면 나무에 워크트리 디렉터리를 더한다(사이 디렉터리도)
 */
export function fakeWorktreeCreate(
  hello: RunnerHello,
  tree: FakeTree,
  req: RunnerWorktreeCreate,
): RunnerWorktreeCreateResult {
  const repo = resolveFake(hello, tree, req.repo);
  if (!repo.ok)
    return {
      ok: false,
      reason: repo.reason === "root_missing" || repo.reason === "outside_root" ? repo.reason : "not_git",
    };
  if (repo.dir.worktree) return { ok: false, reason: "is_worktree" };
  if (repo.dir.git !== true) return { ok: false, reason: "not_git" };
  if (req.branch.startsWith("-") || /[\s~^:?*[\\]/.test(req.branch))
    return { ok: false, reason: "invalid_branch" };
  const root = tree[req.target.rootId];
  if (!root || !hello.roots.some((r) => r.id === req.target.rootId))
    return { ok: false, reason: "root_missing" };
  const parts = req.target.relPath === "" ? [] : req.target.relPath.split("/");
  const name = parts.pop();
  if (name === undefined) return { ok: false, reason: "target_exists" };
  let node: FakeDir = root;
  const missing: string[] = [];
  for (const part of parts) {
    if (missing.length > 0) {
      missing.push(part);
      continue;
    }
    const next: FakeNode | undefined = node.children?.[part];
    if (next === undefined) missing.push(part);
    else if (next === "outside") return { ok: false, reason: "outside_root" };
    else if (next === "file") return { ok: false, reason: "git_failed", message: "fatal: not a directory" };
    else node = next;
  }
  const existing = missing.length === 0 ? node.children?.[name] : undefined;
  if (existing === "outside") return { ok: false, reason: "outside_root" };
  if (existing !== undefined) {
    if (typeof existing !== "string" && existing.worktree?.branch === req.branch)
      return { ok: true, created: false, adopted: true, base: "fa1e000" };
    if (typeof existing === "string" || Object.keys(existing.children ?? {}).length > 0 || existing.worktree)
      return { ok: false, reason: "target_exists" };
  }
  if (worktreeBranches(repo.dir).includes(req.branch))
    return {
      ok: false,
      reason: "branch_in_use",
      message: `fatal: '${req.branch}' is already used by worktree`,
    };
  for (const part of missing) {
    const dir: FakeDir = { children: {} };
    node.children = { ...node.children, [part]: dir };
    node = dir;
  }
  node.children = { ...node.children, [name]: { worktree: { branch: req.branch }, children: {} } };
  return { ok: true, created: true, adopted: false, base: "fa1e000" };
}

/** 실제 러너 `removeWorktree` 처럼 — 폴더가 없으면 ok(prune), 워크트리가 아니면 not_worktree, 대본 키 브랜치면 dirty */
export function fakeWorktreeRemove(
  hello: RunnerHello,
  tree: FakeTree,
  req: RunnerWorktreeRemove,
): RunnerWorktreeRemoveResult {
  const parts = req.target.relPath === "" ? [] : req.target.relPath.split("/");
  const name = parts.pop();
  const parent = resolveFake(hello, tree, { rootId: req.target.rootId, relPath: parts.join("/") });
  if (!parent.ok) return parent.reason === "not_found" ? { ok: true } : { ok: false, reason: "not_worktree" };
  const node = name === undefined ? undefined : parent.dir.children?.[name];
  if (node === undefined || name === undefined) return { ok: true };
  if (typeof node === "string" || !node.worktree) return { ok: false, reason: "not_worktree" };
  if (node.worktree.branch.includes(FAKE_DIRTY_BRANCH_KEY))
    return {
      ok: false,
      reason: "dirty",
      message: `fatal: '${req.target.relPath}' contains modified or untracked files, use --force to delete it`,
    };
  const { [name]: _gone, ...rest } = parent.dir.children ?? {};
  parent.dir.children = rest;
  return { ok: true };
}

/**
 * 실제 러너 `checkCeiling` 의 순서 root → path(봇이면 bot) → program → permissionMode → allowedTools → outsideWorkdir. 통과면 null.
 * 프로그램 상한은 마지막 설정 보고의 실효값(reported)이 있으면 그것 — 실제 러너가 앱 설정을 받으면 다시 붙지 않고 그 값으로 보듯이
 */
export function fakeCeilingItem(
  hello: RunnerHello,
  tree: FakeTree,
  agent: RunnerRunAgent,
  reported?: RunnerSettingsReport["programs"],
): string | null {
  // 봇 런(러너 봇 스펙 B1) — 봇 폴더는 러너가 만든다. 능력 bots 가 없는 러너라면 형식 오류지만 서버가 보내지 않는다(B7)
  if (agent.bot !== undefined) {
    if (!hello.capabilities.includes("bots")) return "bot";
  } else {
    if (agent.project === undefined) return "path";
    const resolved = resolveFake(hello, tree, agent.project);
    if (!resolved.ok) {
      if (resolved.reason === "root_missing") return "root";
      return ceilingMessage("path", resolved.reason);
    }
  }
  const program = hello.programs.find((p) => p.program === agent.program);
  if (!program?.available) return "program";
  const effective = reported?.[agent.program];
  if (reported !== undefined && !effective?.enabled) return "program";
  const ceiling = effective ?? program.ceiling;
  if (permissionModeRank(agent.permissionMode) > permissionModeRank(ceiling.maxPermissionMode))
    return "permissionMode";
  const allowed = ceiling.allowedToolsCeiling;
  if (allowed !== null && agent.allowedTools?.some((t) => !allowed.includes(t))) return "allowedTools";
  if (agent.allowOutsideWorkdir === true && ceiling.allowOutsideWorkdir !== true) return "outsideWorkdir";
  return null;
}

export type FakeRunner = {
  /** 바꿔 끼울 수 있다 — run.start 를 받은 시점의 값을 쓴다 */
  script: FakeRunnerScript;
  /** run.start 에 무엇으로 ack 할지 — 기본은 즉시 dispatch. undefined 면 ack 하지 않는다 */
  onRunStart: (start: RunnerRunStart) => RunnerRunAck | undefined;
  /** fs.list·project.check 에 무엇으로 답할지 — 기본은 빈 목록·git 아닌 디렉터리. undefined 면 ack 하지 않는다 */
  onFsList: (ref: RunnerProjectRef) => RunnerFsListResult | undefined;
  onProjectCheck: (ref: RunnerProjectRef) => RunnerProjectCheckResult | undefined;
  /** project.status 의 답 — 기본은 읽지 못함 */
  onProjectStatus: (req: RunnerProjectStatusRead) => RunnerProjectStatusResult;
  /** 받은 fs.list·project.check, 도착 순서 */
  readonly fsRequests: Array<["fs.list" | "project.check", RunnerProjectRef]>;
  /**
   * commands.list(에이전트 명령 C8)에 무엇으로 답할지 — 기본은 사용자 명령·스킬 하나씩. undefined 면 ack 하지 않는다. hello 능력에
   * commands 가 없으면 서버가 부르지 않는다
   */
  onCommandsList: (req: RunnerCommandsList) => RunnerCommandsListResult | undefined;
  /** models.refresh(능력 modelsRefresh)에 답할 프로그램 — 기본은 지금 hello 의 것. undefined 면 ack 하지 않는다 */
  onModelsRefresh: () => RunnerProgramStatus[] | undefined;
  /** 스키마를 통과한 commands.list, 도착 순서 */
  readonly commandsRequests: RunnerCommandsList[];
  /**
   * worktree.create·worktree.remove 에 무엇으로 답할지 — 나무가 있으면 fakeWorktreeCreate·fakeWorktreeRemove, 없으면 언제나 ok.
   * undefined 면 ack 하지 않는다
   */
  onWorktreeCreate: (req: RunnerWorktreeCreate) => RunnerWorktreeCreateResult | undefined;
  onWorktreeRemove: (req: RunnerWorktreeRemove) => RunnerWorktreeRemoveResult | undefined;
  /** 스키마를 통과한 worktree.create·worktree.remove, 도착 순서 */
  readonly worktreeRequests: Array<
    ["worktree.create", RunnerWorktreeCreate] | ["worktree.remove", RunnerWorktreeRemove]
  >;
  /** runner.update(원격 업데이트 스펙 U3)에 무엇으로 답할지 — 기본은 ok. undefined 면 ack 하지 않는다(설치가 오래 걸리는 흉내) */
  onRunnerUpdate: (req: RunnerUpdate) => RunnerUpdateResult | Promise<RunnerUpdateResult> | undefined;
  /** 스키마를 통과한 runner.update, 도착 순서 */
  readonly updateRequests: RunnerUpdate[];
  /**
   * runner.restart(러너 다시 시작 스펙 4.1)에 무엇으로 답할지 — 기본은 ok 를 답하고 곧 새 bootId 로 다시 붙는다. undefined 면 ack 하지
   * 않는다
   */
  onRunnerRestart: (req: RunnerRestart) => RunnerRestartResult | Promise<RunnerRestartResult> | undefined;
  /** 스키마를 통과한 runner.restart, 도착 순서 */
  readonly restartRequests: RunnerRestart[];
  /** 스키마를 통과한 run.start, 도착 순서 */
  readonly runStarts: RunnerRunStart[];
  readonly aborts: RunnerRunAbort[];
  readonly resolves: RunnerApprovalResolve[];
  /** task.stop(서버의 「종료」)에 무엇으로 답할지 — 기본은 ok. undefined 면 ack 하지 않는다 */
  onTaskStop: (req: RunnerTaskStop) => RunnerTaskStopResult | undefined;
  /** settings.apply·path.check 에 무엇으로 답할지(옵션 onSettingsApply·onPathCheck). undefined 면 ack 하지 않는다 */
  onSettingsApply: (apply: RunnerSettingsApply) => RunnerSettingsReport | undefined;
  onPathCheck: (req: RunnerPathCheck) => RunnerPathCheckResult | undefined;
  /** 스키마를 통과한 settings.apply·path.check, 도착 순서 */
  readonly settingsApplies: RunnerSettingsApply[];
  readonly pathChecks: RunnerPathCheck[];
  /** 스키마를 통과한 task.stop·session.release, 도착 순서 */
  readonly taskStops: RunnerTaskStop[];
  readonly releases: RunnerSessionRelease[];
  /** tasks.update — 그 세션의 작업 전체(바꿔 끼우는 값) */
  tasks(sessionKey: string, tasks: BackgroundTask[]): void;
  /** subagent.events — 끝난 런의 서브에이전트 활동. hello 능력에 subagentEvents 가 없으면 서버가 버린다 */
  subagentEvents(frame: RunnerSubagentEvents): void;
  /**
   * run.followup — CLI 가 스스로 연 턴처럼 서버에 추가 응답 런을 청한다. 받아 주면 그 런을 script(없으면 지금 script)로 돌린다 —
   * run.start 는 오지 않으므로 손잡이의 start 는 같은 세션의 마지막 run.start 에 받은 deliver 를 끼운 것이다
   */
  followup(
    req: RunnerFollowupRequest,
    script?: FakeRunnerScript,
  ): Promise<{ result: RunnerFollowupResult; run?: FakeRunnerRun }>;
  /** 지금 알리는 hello(기본 위에 덮은 것) — reconnect 의 hello 로 바뀐다 */
  readonly hello: RunnerHello;
  /** 옵션 tree 그대로(같은 객체) — 시험이 고쳐 「디렉터리가 나중에 링크로 바뀜」 따위를 만든다 */
  readonly tree: FakeTree | undefined;
  readonly helloResult: RunnerHelloResult | undefined;
  /** 성공한 hello 수 — 처음 붙은 것 포함. autoReconnect 가 다시 붙으면 는다 */
  readonly helloCount: number;
  readonly connected: boolean;
  /**
   * 서버가 끊은 사유(socket.io-client disconnect reason), 도착 순서. 실제 러너는 `transport close` 면 다시 붙고
   * `io server disconnect` 면 종료한다(Ruling R4) — 가짜는 autoReconnect 를 줄 때만 그 규칙대로 다시 붙는다
   */
  readonly disconnectReasons: string[];
  /** 소켓만 끊는다 — 진행 중인 런은 실제 러너처럼 멈춘다(프레임을 더 보내지 않는다) */
  disconnect(): void;
  /** 다시 붙어 hello ack 까지 기다린다. token·hello 를 주면 그것으로(hello 는 기본 위에 덮는다) */
  reconnect(opts?: { token?: string; hello?: Partial<RunnerHello> }): Promise<RunnerHelloResult>;
  close(): void;
};

/** 가짜 러너가 알리는 루트 — 프로젝트는 이 루트 안에 만든다 */
export const FAKE_RUNNER_ROOT = { id: "src", label: "내 저장소들" } as const;

/** 서버가 세션 id 를 정하는 프로그램(Claude 드라이버와 같은 능력). login 은 싣지 않는다 — 옛 러너 꼴 회귀 */
export const FAKE_CLAUDE_PROGRAM: RunnerProgramStatus = {
  program: "claude",
  available: true,
  version: "2.1.283",
  auth: "ok",
  capabilities: ["serverSessionIds", "approvals", "images", "interrupt", "mcpTools", "costs"],
  ceiling: { maxPermissionMode: "acceptEdits", allowedToolsCeiling: null },
};

/** 세션 id 를 스스로 짓는 프로그램 — run.session 갈래(러너 일반화 계획 판정 PR3)를 잰다. 실제 드라이버는 아직 없다 */
export const FAKE_CODEX_PROGRAM: RunnerProgramStatus = {
  program: "codex",
  available: true,
  version: "0.0.0-fake",
  auth: "ok",
  capabilities: ["approvals", "interrupt", "mcpTools"],
  ceiling: { maxPermissionMode: "default", allowedToolsCeiling: null },
};

/** 끝난 런의 서브에이전트 활동을 묶는 시간 — 실제 러너의 TASKS_THROTTLE_MS */
export const LATE_SUBAGENT_MS = 1_000;

/** 기본 대본 — 받은 글의 첫 줄을 되돌려 준다 */
export const echoScript: FakeRunnerScript = (run) => {
  const line = run.start.deliver.message.text.split("\n")[0] ?? "";
  run.text("받았습니다: ");
  run.text(line);
  run.final(`받았습니다: ${line}`, { usage: { inputTokens: 10, outputTokens: 5 }, costUsd: 0.01 });
};

/** 가짜 러너의 기본 명령 목록 — 실제 러너의 commands.list 꼴(플러그인 감싸개 이름 user·project, 스킬은 접두사 없는 별칭) */
export const FAKE_RUNNER_COMMANDS: ReadonlyArray<AgentCommand> = [
  { name: "compact", description: "대화를 요약해 컨텍스트를 줄인다", argumentHint: "[지시]" },
  { name: "context", description: "컨텍스트 사용량을 본다" },
  { name: "user:review", description: "(user) 코드 리뷰", argumentHint: "<경로>" },
  {
    name: "user:user-skill",
    description: "(user) 내 스킬",
    argumentHint: "<thing>",
    aliases: ["user-skill"],
  },
  { name: "project:deploy-check", description: "(project) 배포 전 점검" },
];

export function fakeRunnerHello(over: Partial<RunnerHello> = {}): RunnerHello {
  return {
    runnerProtocol: RUNNER_PROTOCOL,
    runnerVersion: "0.0.0-fake",
    sdkVersion: "0.3.283",
    bundleSha256: null,
    capabilities: ["threads", "interrupt", "approvals", "attachments"],
    roots: [{ ...FAKE_RUNNER_ROOT }],
    browse: true,
    programs: [FAKE_CLAUDE_PROGRAM, FAKE_CODEX_PROGRAM],
    ...over,
  };
}

const CONNECT_TIMEOUT_MS = 5_000;

export async function startFakeRunner(opts: FakeRunnerOptions): Promise<FakeRunner> {
  let token = opts.token;
  let hello = opts.hello ?? {};
  // 이 가짜 「프로세스」의 bootId(러너 다시 시작 스펙 4.3) — hello 가 bootId 를 덮지 않으면 재접속에도 같은 값
  const bootId = randomUUID();
  const helloNow = () => fakeRunnerHello({ bootId, ...hello });
  let socket: Socket | undefined;
  let helloResult: RunnerHelloResult | undefined;
  let helloCount = 0;
  let closed = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const runStarts: RunnerRunStart[] = [];
  const aborts: RunnerRunAbort[] = [];
  const resolves: RunnerApprovalResolve[] = [];
  const disconnectReasons: string[] = [];
  const fsRequests: Array<["fs.list" | "project.check", RunnerProjectRef]> = [];
  const commandsRequests: RunnerCommandsList[] = [];
  const worktreeRequests: FakeRunner["worktreeRequests"] = [];
  const updateRequests: RunnerUpdate[] = [];
  const restartRequests: RunnerRestart[] = [];
  const taskStops: RunnerTaskStop[] = [];
  const releases: RunnerSessionRelease[] = [];
  const settingsApplies: RunnerSettingsApply[] = [];
  // 마지막 settings.apply 답의 실효 프로그램 상한 — 런의 천장 검사가 hello 대신 본다(없으면 hello)
  let reportedPrograms: RunnerSettingsReport["programs"];
  const pathChecks: RunnerPathCheck[] = [];
  const abortHandlers = new Map<string, () => void>();
  const resolveWaiters = new Map<string, (r: RunnerApprovalResolve) => void>();

  const tree = opts.tree;
  const runner: FakeRunner = {
    script: opts.script ?? echoScript,
    onRunStart: (start) => ({ runId: start.deliver.runId, admission: "dispatch" }),
    onFsList: (ref) =>
      tree ? fakeFsList(fakeRunnerHello(hello), tree, ref) : { ok: true, entries: [], truncated: false },
    onProjectCheck: (ref) =>
      tree ? fakeProjectCheck(fakeRunnerHello(hello), tree, ref) : { ok: true, isGitRepo: false },
    onProjectStatus: () => ({ ok: false, reason: "failed" }),
    fsRequests,
    onRunnerUpdate: () => ({ ok: true }),
    updateRequests,
    // 실제 러너처럼 ok 를 답하고 곧 끊은 뒤 새 프로세스(새 bootId)로 다시 붙는다
    onRunnerRestart: () => {
      setTimeout(() => {
        if (closed) return;
        void runner.reconnect({ hello: { ...hello, bootId: randomUUID() } }).catch(() => {});
      }, 20);
      return { ok: true };
    },
    restartRequests,
    onCommandsList: () => ({ ok: true, commands: FAKE_RUNNER_COMMANDS.map((c) => ({ ...c })) }),
    onModelsRefresh: () => helloNow().programs,
    commandsRequests,
    onWorktreeCreate: (req) =>
      tree
        ? fakeWorktreeCreate(fakeRunnerHello(hello), tree, req)
        : { ok: true, created: true, adopted: false, base: "fa1e000" },
    onWorktreeRemove: (req) => (tree ? fakeWorktreeRemove(fakeRunnerHello(hello), tree, req) : { ok: true }),
    worktreeRequests,
    onTaskStop: () => ({ ok: true }),
    onSettingsApply:
      opts.onSettingsApply ??
      ((apply) => ({
        version: apply.version,
        hasCeiling: false,
        roots: apply.settings.roots.map((r) => ({ id: r.id, status: "ok" as const })),
        clipped: [],
        ceiling: null,
      })),
    onPathCheck: opts.onPathCheck ?? (() => ({ ok: true })),
    settingsApplies,
    pathChecks,
    taskStops,
    releases,
    tasks(sessionKey, list) {
      if (socket?.connected) socket.emit("tasks.update", { sessionKey, tasks: list });
    },
    subagentEvents(frame) {
      if (socket?.connected) socket.emit("subagent.events", frame);
    },
    async followup(req, script) {
      const s = socket;
      if (!s?.connected) throw new Error("fake runner is not connected");
      const result = RunnerFollowupResult.parse(await s.emitWithAck("run.followup", req));
      if (!result.ok) return { result };
      const origin = [...runStarts].reverse().find((r) => r.deliver.sessionKey === req.sessionKey);
      if (!origin) throw new Error(`no run.start for ${req.sessionKey}`);
      const run = handleRun(s, { ...origin, deliver: result.deliver }, script);
      return { result, run };
    },
    tree,
    get hello() {
      return helloNow();
    },
    runStarts,
    aborts,
    resolves,
    disconnectReasons,
    get helloResult() {
      return helloResult;
    },
    get helloCount() {
      return helloCount;
    },
    get connected() {
      return socket?.connected ?? false;
    },
    disconnect() {
      socket?.disconnect();
    },
    async reconnect(next = {}) {
      socket?.disconnect();
      if (next.token !== undefined) token = next.token;
      if (next.hello !== undefined) hello = next.hello;
      return connect();
    },
    close() {
      closed = true;
      clearTimeout(retryTimer);
      socket?.removeAllListeners();
      socket?.disconnect();
    },
  };

  function scheduleReconnect(): void {
    const backoff = opts.autoReconnect;
    if (!backoff || closed || retryTimer) return;
    const delay = Math.min(backoff.maxMs, backoff.minMs * 2 ** attempt);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (closed) return;
      connect().then(
        () => {
          attempt = 0;
        },
        () => scheduleReconnect(),
      );
    }, delay);
  }

  function handleRun(s: Socket, start: RunnerRunStart, script?: FakeRunnerScript): FakeRunnerRun {
    const runId = start.deliver.runId;
    let released = () => {};
    let isAborted = false;
    const aborted = new Promise<void>((resolve) => {
      released = resolve;
    });
    abortHandlers.set(runId, () => {
      isAborted = true;
      released();
    });
    let textId: string | undefined;
    // 런의 끝(run.final·run.error)은 한 번 — 중지 뒤 대본이 부르는 final 은 버린다
    let finished = false;
    const finish = (): boolean => {
      if (finished) return false;
      finished = true;
      abortHandlers.delete(runId);
      return live();
    };
    // 끊긴 소켓·중지한 런에는 더 보내지 않는다 — 실제 러너는 끊기면 CLI 를 멈춘다(Review Focus 1)
    const live = () => s.connected && socket === s;
    const event = (body: RunEventBody) => {
      if (live()) s.emit("run.event", { runId, event: body });
    };
    // 런이 도는 동안 시작해 아직 끝나지 않은 전경 서브에이전트 — 중지하면 실제 CLI 처럼 final 보다 먼저 stopped 로 닫는다
    const foreground = new Set<string>();
    let late: RunEventBody[] = [];
    let lateTimer: ReturnType<typeof setTimeout> | undefined;
    const flushLateSoon = () => {
      lateTimer ??= setTimeout(() => {
        lateTimer = undefined;
        if (closed) return;
        if (!socket?.connected) return flushLateSoon();
        const events = late;
        late = [];
        for (let i = 0; i < events.length; i += RUNNER_SUBAGENT_EVENTS_MAX)
          runner.subagentEvents({
            sessionKey: start.deliver.sessionKey,
            originRunId: runId,
            events: events.slice(i, i + RUNNER_SUBAGENT_EVENTS_MAX),
          });
      }, LATE_SUBAGENT_MS);
      lateTimer.unref();
    };
    const run: FakeRunnerRun = {
      start,
      runId,
      aborted,
      get isAborted() {
        return isAborted;
      },
      text(delta) {
        if (textId === undefined) {
          textId = randomUUID();
          event({ type: "TEXT_MESSAGE_START", runId, messageId: textId, role: "assistant" });
        }
        event({ type: "TEXT_MESSAGE_CONTENT", runId, messageId: textId, delta });
      },
      reasoning(chunks) {
        const messageId = `msg_${randomUUID()}:thinking:0`;
        event({ type: "REASONING_MESSAGE_START", runId, messageId });
        for (const delta of chunks) event({ type: "REASONING_MESSAGE_CONTENT", runId, messageId, delta });
        event({ type: "REASONING_MESSAGE_END", runId, messageId });
      },
      tool(name, args, result) {
        const toolCallId = `toolu_${randomUUID()}`;
        event({ type: "TOOL_CALL_START", runId, toolCallId, toolCallName: name });
        event({ type: "TOOL_CALL_ARGS", runId, toolCallId, delta: JSON.stringify(args) });
        event({ type: "TOOL_CALL_END", runId, toolCallId });
        event({ type: "TOOL_CALL_RESULT", runId, toolCallId, content: result, ok: true });
      },
      events(bodies) {
        for (const body of bodies) {
          if (finished) {
            late.push(body);
            flushLateSoon();
            continue;
          }
          if (body.type === "SUBAGENT_STARTED" && !body.background) foreground.add(body.subagentRunId);
          if (body.type === "SUBAGENT_FINISHED" || body.type === "SUBAGENT_ERROR")
            foreground.delete(body.subagentRunId);
          event(body);
        }
      },
      async approval(input) {
        const request: RunnerApprovalRequested = {
          providerApprovalId: `toolu_${randomUUID()}`,
          runId,
          sessionKey: start.deliver.sessionKey,
          toolCallId: `toolu_${randomUUID()}`,
          toolName: input.toolName,
          summary: input.summary,
          ...(input.args !== undefined && { args: input.args }),
          canAllowAlways: input.canAllowAlways ?? true,
        };
        const decided = new Promise<RunnerApprovalResolve>((resolve) =>
          resolveWaiters.set(request.providerApprovalId, resolve),
        );
        if (live()) s.emit("approval.requested", request);
        const winner = await Promise.race([decided, aborted.then(() => null)]);
        resolveWaiters.delete(request.providerApprovalId);
        if (winner === null && live())
          s.emit("approval.withdrawn", { providerApprovalId: request.providerApprovalId });
        return winner;
      },
      async post(input) {
        const d = start.deliver;
        const post: RunnerOutboundPost = {
          outboundId: `${RUNNER_POST_ID_PREFIX}${randomUUID()}`,
          conversationId: d.conversationId,
          agentId: d.agentId,
          sessionKey: d.sessionKey,
          ...(d.threadId === undefined ? {} : { threadId: d.threadId }),
          runId,
          text: input.text ?? "",
          ...(input.components === undefined
            ? {}
            : { components: input.components as RunnerOutboundPost["components"] }),
          ...(input.surface === undefined ? {} : { surface: input.surface }),
          attachmentIds: input.attachmentIds ?? [],
          ts: new Date().toISOString(),
        };
        return (await s.emitWithAck("outbound.post", post)) as RunnerOutboundAck;
      },
      async surface(surfaceId, code) {
        const d = start.deliver;
        return (await s.emitWithAck("outbound.surface", {
          outboundId: `${RUNNER_POST_ID_PREFIX}${randomUUID()}`,
          conversationId: d.conversationId,
          agentId: d.agentId,
          sessionKey: d.sessionKey,
          ...(d.threadId === undefined ? {} : { threadId: d.threadId }),
          runId,
          surfaceId,
          format: "express",
          code,
          ts: new Date().toISOString(),
        })) as RunnerSurfaceAck;
      },
      async control(tool, args, over = {}) {
        return (await s.emitWithAck("control.call", {
          callId: randomUUID(),
          runId: over.runId ?? runId,
          tool,
          args,
        })) as ControlResult;
      },
      session(providerSessionId) {
        if (live()) s.emit("run.session", { runId, providerSessionId });
      },
      model(model, label) {
        if (live()) s.emit("run.model", { runId, model, label });
      },
      final(text, extra = {}) {
        if (finish()) s.emit("run.final", { runId, text, stopReason: "end_turn", costKind: "api", ...extra });
      },
      error(code, message) {
        if (finish()) s.emit("run.error", { runId, code, message });
      },
    };
    // 실제 러너: interrupt 로 끝난 턴은 빈 답 + stopReason "aborted"(조율자 판정 R1). 비용·토큰 없이 costKind 는
    // abortedFinal() 기본값 그대로 — 대기열에서 중지된 런과 같은 모양(최종 리뷰 M2)
    void aborted.then(() => {
      run.events(
        [...foreground].map((subagentRunId) => ({
          type: "SUBAGENT_ERROR",
          runId,
          subagentRunId,
          message: "stopped",
          code: "stopped",
        })),
      );
      run.final("", { stopReason: "aborted", costKind: "subscription_estimate" });
    });
    const play = script ?? runner.script;
    void (async () => {
      try {
        await play(run);
      } catch (error) {
        run.error("INTERNAL", error instanceof Error ? error.message : String(error));
      }
    })();
    return run;
  }

  function connect(): Promise<RunnerHelloResult> {
    const s = io(`${opts.url}${RUNNER_NAMESPACE}`, {
      auth: { token },
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
    });
    socket = s;
    s.on("disconnect", (reason) => {
      if (reason === "io client disconnect") return;
      disconnectReasons.push(reason);
      if (reason !== "io server disconnect" && socket === s) scheduleReconnect();
    });
    s.on("run.start", (raw: unknown, ack: (r: RunnerRunAck) => void) => {
      const parsed = RunnerRunStart.safeParse(raw);
      if (!parsed.success) return;
      runStarts.push(parsed.data);
      const res = runner.onRunStart(parsed.data);
      if (!res) return;
      ack(res);
      if (res.admission !== "dispatch") return;
      // 실제 러너처럼 dispatch 뒤에 천장을 본다 — 걸린 항목 이름만 보낸다(경로 원문 없음)
      const item = tree
        ? fakeCeilingItem(fakeRunnerHello(hello), tree, parsed.data.agent, reportedPrograms)
        : null;
      if (item !== null)
        s.emit("run.error", { runId: parsed.data.deliver.runId, code: "RUNNER_CEILING", message: item });
      else handleRun(s, parsed.data);
    });
    for (const event of ["fs.list", "project.check"] as const) {
      s.on(event, (ref: RunnerProjectRef, ack: (r: unknown) => void) => {
        fsRequests.push([event, ref]);
        const res = event === "fs.list" ? runner.onFsList(ref) : runner.onProjectCheck(ref);
        if (res !== undefined) ack(res);
      });
    }
    s.on("project.status", (raw: unknown, ack: (r: unknown) => void) => {
      const parsed = RunnerProjectStatusRead.safeParse(raw);
      ack(parsed.success ? runner.onProjectStatus(parsed.data) : { ok: false, reason: "failed" });
    });
    s.on("commands.list", (raw: unknown, ack: (r: unknown) => void) => {
      const parsed = RunnerCommandsList.safeParse(raw);
      if (!parsed.success) return ack({ ok: false, reason: "failed" });
      commandsRequests.push(parsed.data);
      const res = runner.onCommandsList(parsed.data);
      if (res !== undefined) ack(res);
    });
    s.on("models.refresh", (_raw: unknown, ack: (r: unknown) => void) => {
      const programs = runner.onModelsRefresh();
      if (programs) ack({ programs });
    });
    s.on("runner.update", (raw: unknown, ack: (r: unknown) => void) => {
      const parsed = RunnerUpdate.safeParse(raw);
      if (!parsed.success) return ack({ ok: false, reason: "invalid_version" });
      updateRequests.push(parsed.data);
      const res = runner.onRunnerUpdate(parsed.data);
      if (res instanceof Promise) void res.then(ack);
      else if (res !== undefined) ack(res);
    });
    s.on("runner.restart", (raw: unknown, ack: (r: unknown) => void) => {
      const parsed = RunnerRestart.safeParse(raw);
      if (!parsed.success) return ack({ ok: false, reason: "failed" });
      restartRequests.push(parsed.data);
      const res = runner.onRunnerRestart(parsed.data);
      if (res instanceof Promise) void res.then(ack);
      else if (res !== undefined) ack(res);
    });
    s.on("worktree.create", (raw: unknown, ack: (r: unknown) => void) => {
      const parsed = RunnerWorktreeCreate.safeParse(raw);
      if (!parsed.success) return ack({ ok: false, reason: "git_failed" });
      worktreeRequests.push(["worktree.create", parsed.data]);
      const res = runner.onWorktreeCreate(parsed.data);
      if (res !== undefined) ack(res);
    });
    s.on("worktree.remove", (raw: unknown, ack: (r: unknown) => void) => {
      const parsed = RunnerWorktreeRemove.safeParse(raw);
      if (!parsed.success) return ack({ ok: false, reason: "git_failed" });
      worktreeRequests.push(["worktree.remove", parsed.data]);
      const res = runner.onWorktreeRemove(parsed.data);
      if (res !== undefined) ack(res);
    });
    s.on("run.abort", (p: RunnerRunAbort) => {
      aborts.push(p);
      abortHandlers.get(p.runId)?.();
    });
    s.on("task.stop", (raw: unknown, ack: (r: RunnerTaskStopResult) => void) => {
      const parsed = RunnerTaskStop.safeParse(raw);
      if (!parsed.success) return ack({ ok: false });
      taskStops.push(parsed.data);
      const res = runner.onTaskStop(parsed.data);
      if (res !== undefined) ack(res);
    });
    s.on("settings.apply", (raw: unknown, ack: (r: unknown) => void) => {
      const parsed = RunnerSettingsApply.safeParse(raw);
      if (!parsed.success) return;
      settingsApplies.push(parsed.data);
      const res = runner.onSettingsApply(parsed.data);
      if (res !== undefined) {
        reportedPrograms = res.programs;
        ack(res);
      }
    });
    s.on("path.check", (raw: unknown, ack: (r: unknown) => void) => {
      const parsed = RunnerPathCheck.safeParse(raw);
      if (!parsed.success) return ack({ ok: false, reason: "missing" });
      pathChecks.push(parsed.data);
      const res = runner.onPathCheck(parsed.data);
      if (res !== undefined) ack(res);
    });
    s.on("session.release", (raw: unknown) => {
      const parsed = RunnerSessionRelease.safeParse(raw);
      if (parsed.success) releases.push(parsed.data);
    });
    s.on("approval.resolve", (p: RunnerApprovalResolve) => {
      resolves.push(p);
      resolveWaiters.get(p.providerApprovalId)?.(p);
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fake runner connect timed out")), CONNECT_TIMEOUT_MS);
      s.once("connect_error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      s.once("connect", () => {
        s.emitWithAck("hello", helloNow()).then(
          (raw: unknown) => {
            clearTimeout(timer);
            helloResult = RunnerHelloResult.parse(raw);
            helloCount += 1;
            resolve(helloResult);
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    });
  }

  await connect();
  return runner;
}
