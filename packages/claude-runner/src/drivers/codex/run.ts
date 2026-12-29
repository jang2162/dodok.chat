import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import {
  renderRunnerPrompt,
  RUNNER_PROGRAM_NAME,
  type RunnerFailure,
  runnerFailureText,
} from "@dodok/shared";
import { createControlTools } from "../../control-tools";
import { createDocumentTools } from "../../document-tools";
import type { DodokMcpHttp } from "../../dodok-mcp-http";
import type { RunSpec } from "../../driver";
import { ENV_ALLOWLIST, withDirectLoopback } from "../../env";
import { imageFailureNote, loadImageBlocks } from "../../images";
import { createPathMasker, workdirRoots } from "../../mask";
import { createDodokMcpServer, createPoster } from "../../post-tool";
import { abortedFinal, type RunSink } from "../../sink";
import { createSurfaceTools } from "../../surface-tools";
import type { CliSpawner } from "../claude/cli-processes";
import type { SdkPort } from "../claude/sdk";
import { createCodexApprovals } from "./approvals";
import { appServerArgs, dodokServerName, lockdownConfig, namedOverrides, verifyThread } from "./lockdown";
import { codexFailure, CodexTurnError, hideAddresses, LOGIN_REQUIRED, needsLogin } from "./errors";
import { codexMode, codexTools, readProfile } from "./permissions";
import { type GitReads, gitReads, toolReads } from "./reads";
import { type CodexRpc, CodexRpcError, openCodexRpc } from "./rpc";
import { hasSavedAllow, layerRulesDirs, rulesDirs } from "./rules";
import { sandboxNote } from "./sandbox-note";
import { canaryIn, checkSandbox } from "./self-check";
import { createCodexMapper } from "./stream-map";
import { CODEX_TESTED_VERSIONS } from "./version";

const LABEL = RUNNER_PROGRAM_NAME.codex;
const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
/** 중지한 뒤 턴이 끝나기를 기다리는 시간 — 지나면 프로세스를 끈다 */
const INTERRUPT_GRACE_MS = 3_000;

export type CodexRunContext = {
  executable: string;
  version: string;
  /** 그 판이 아는 기능 이름 */
  features: ReadonlySet<string>;
  baseEnv: NodeJS.ProcessEnv;
  spawnCli: CliSpawner;
  sdk: Pick<SdkPort, "createMcpServer">;
  mcp: DodokMcpHttp;
  netTools?: readonly (readonly string[])[];
  sink: RunSink;
  signal: AbortSignal;
  log?: (line: string) => void;
};

const failure = (kind: RunnerFailure, version?: string) => runnerFailureText(kind, "codex", version);
/** 막지 못하는 실행 — 까닭을 채널의 사람에게 보인다 */
class Refused extends Error {
  constructor(kind: RunnerFailure) {
    super(failure(kind));
  }
}

export const codexHome = (env: NodeJS.ProcessEnv, configDir?: string): string =>
  configDir ?? (env.CODEX_HOME || join(env.HOME || homedir(), ".codex"));

export function codexEnv(base: NodeJS.ProcessEnv, configDir?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  // 평소 로그인이면 셸의 값 그대로 — 없으면 넣지 않는다(~/.codex)
  const home = configDir ?? (base.CODEX_HOME || undefined);
  if (home !== undefined) env.CODEX_HOME = home;
  return withDirectLoopback(env);
}

/** 떠 있는 판을 돌려준다 — 답에 없으면 undefined */
export async function initialize(rpc: CodexRpc): Promise<string | undefined> {
  const answer = await rpc.request("initialize", {
    clientInfo: { name: "dodok", title: "dodok", version: "1" },
    capabilities: { experimentalApi: true },
  });
  rpc.notify("initialized");
  const agent = record(answer).userAgent;
  return typeof agent === "string" ? /^[^/\s]+\/(\d+\.\d+\.\d+)/.exec(agent)?.[1] : undefined;
}

export async function runCodex(
  spec: RunSpec,
  ctx: CodexRunContext,
  /** 사람의 git 설정을 열지 — 열어서 샌드박스가 뜨지 않으면 열지 않고 한 번 더 한다 */
  openGitConfig = true,
): Promise<void> {
  const began = Date.now();
  const { start } = spec;
  const { deliver } = start;
  const { sink, signal } = ctx;
  const mode = codexMode(spec.permissionMode);
  const workdir = realpathSync.native(spec.workdir);
  const tools = codexTools(spec.disallowedTools, mode.sandbox !== null);
  if ("unknown" in tools) {
    ctx.log?.(`dodok-runner: 실행 ${deliver.runId} ${LABEL}에 적용할 수 없는 금지 도구: ${tools.unknown}`);
    sink.error("VALIDATION", failure("tool"));
    return;
  }
  const outside = spec.allowOutsideWorkdir === true;
  const codexDir = codexHome(ctx.baseEnv, spec.configDir);
  const tested = CODEX_TESTED_VERSIONS.includes(ctx.version);
  const saved = hasSavedAllow(rulesDirs(codexDir));
  if (mode.sandbox !== null && saved && !tested) {
    sink.error("INTERNAL", failure("untested", ctx.version));
    return;
  }
  const confine = mode.approvalPolicy === "never" || saved;
  const git: GitReads =
    mode.sandbox === null || !openGitConfig
      ? { paths: [], secret: false }
      : await gitReads(workdir, ctx.baseEnv);
  if (git.secret)
    ctx.log?.(
      "dodok-runner: git 설정에 비밀로 보이는 값이 있어 Codex의 샌드박스에서 읽지 못하게 했습니다. git 명령은 승인을 받아야 실행됩니다",
    );
  // 이름이 겹치면 사용자의 프로필과 섞인다
  const profile =
    mode.sandbox === null
      ? undefined
      : {
          name: `dodok-${randomBytes(6).toString("hex")}`,
          rules: readProfile(workdir, {
            allowOutside: outside,
            confine,
            reads: [...toolReads(ctx.executable), ...git.paths],
          }),
        };
  const locked = lockdownConfig(profile, git.config);

  const home = ctx.baseEnv.HOME || homedir();
  const openMask = createPathMasker(workdirRoots(workdir), { showOutside: true });
  const refusals = new Map<string, string>();
  const approvals = createCodexApprovals({
    runId: deliver.runId,
    sessionKey: deliver.sessionKey,
    workdir,
    autoEdit: mode.autoEdit,
    allowEdit: tools.edit,
    allowOutside: outside,
    confined: confine,
    mask: sink.mask,
    openMask,
    emit: (r) => sink.requestApproval(r),
    withdraw: (id) => sink.withdrawApproval(id),
    waitDecision: (id, s) => sink.waitDecision(id, s),
    signal,
    onRefused: (itemId, reason) => {
      refusals.set(itemId, reason);
      ctx.log?.(`dodok-runner: 실행 ${deliver.runId} ${LABEL} 승인을 묻지 않고 거절했습니다: ${reason}`);
    },
  });
  // 다른 앱이 임시 폴더에 둔 것이 묻지 않고 읽히지 않게 빈 폴더를 준다. 승인한 명령은 여기에 쓴다
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dodok-codex-run-")));
  // 작업 디렉터리에서 띄우지 않는다 — 스레드를 열기 전에 저장소의 설정을 읽는다
  const rpc = openCodexRpc(
    ctx.spawnCli,
    {
      command: ctx.executable,
      args: appServerArgs(locked, ctx.features, tools),
      cwd: parse(workdir).root,
      env: { ...codexEnv(ctx.baseEnv, spec.configDir), TMPDIR: temp },
    },
    (request) => approvals.onRequest(request),
  );
  const endpoint = await ctx.mcp
    .open(
      deliver.runId,
      createDodokMcpServer({
        sdk: ctx.sdk as SdkPort,
        post: createPoster({
          workdir,
          deliver,
          http: sink.http,
          send: (m) => sink.post(m),
          mask: sink.mask,
          signal,
        }),
        tools: [
          ...createControlTools({
            runId: deliver.runId,
            call: (call) => sink.control(call),
            board: sink.board,
            boardSelfAdd: sink.boardSelfAdd,
          }),
          ...(sink.documents
            ? createDocumentTools({
                workdir,
                binding: async () => ({
                  runId: deliver.runId,
                  conversationId: deliver.conversationId,
                  signal,
                  http: sink.http,
                  mask: sink.mask,
                  control: (call) => sink.control(call),
                }),
              })
            : []),
          ...(sink.a2ui
            ? createSurfaceTools({
                binding: async () => ({
                  deliver,
                  signal,
                  post: (m) => sink.post(m),
                  updateSurface: (u) => sink.updateSurface(u),
                }),
                unbound: "",
              })
            : []),
        ],
      }),
    )
    .catch(() => undefined);

  let again = false;
  try {
    if (!endpoint) throw new Error("dodok 도구의 서버를 열지 못했습니다");
    const running = await initialize(rpc);
    if (running !== undefined && running !== ctx.version) throw new Refused("updated");
    // 로그인하지 않았으면 요청을 내보내지 않는다
    if (needsLogin(await rpc.request("account/read", { refreshToken: false }))) {
      sink.error("PROVIDER_AUTH", LOGIN_REQUIRED);
      return;
    }
    if (profile) {
      const check = await checkSandbox(rpc, {
        profile: profile.name,
        workdir,
        ...(ctx.netTools ? { netTools: ctx.netTools } : {}),
        ...(outside ? {} : { secret: canaryIn(codexDir) }),
      });
      if (!check.ok) {
        ctx.log?.(`dodok-runner: ${LABEL} 샌드박스 점검 실패(${check.reason}): ${check.detail}`);
        if (check.reason === "unavailable" && git.paths.length > 0 && !signal.aborted) {
          again = true;
          return;
        }
        throw new Refused(check.reason === "leak" ? "leak" : "sandbox");
      }
    }
    const configRead = await rpc.request("config/read", { cwd: workdir, includeLayers: true });
    const named = namedOverrides({
      configRead,
      skillsList: await rpc.request("skills/list", { cwds: [workdir], forceReload: true }),
      workdir,
    });
    const server = dodokServerName(named.takenServers);
    const open = {
      cwd: workdir,
      runtimeWorkspaceRoots: [workdir],
      model: spec.model,
      approvalPolicy: mode.approvalPolicy,
      approvalsReviewer: "user",
      ...(profile ? { permissions: profile.name } : { sandbox: "danger-full-access" }),
      config: {
        ...locked,
        ...named.config,
        mcp_servers: {
          ...Object.fromEntries(named.mcpServers.map((name) => [name, { enabled: false }])),
          [server]: {
            url: endpoint.url,
            http_headers: endpoint.headers,
            // 쓰기는 서버의 확인 카드가 묻는다. 여기서도 물으면 post 마다 카드가 뜬다
            default_tools_approval_mode: "approve",
            // 도구가 많으면 Codex 가 찾아야 보이게 숨긴다 — 답을 올리는 post 는 첫 요청부터 보여야 한다
            omit_tools_from: ["deferred"],
            ...(tools.disabledDodokTools.length > 0 ? { disabled_tools: tools.disabledDodokTools } : {}),
          },
        },
      },
    };
    const resume = start.providerSessionId;
    const resumed =
      resume === undefined
        ? undefined
        : await rpc.request("thread/resume", { ...open, threadId: resume }).catch((error: unknown) => {
            // 로그인 폴더를 바꿨거나 사람이 기록을 지웠다 — 없는 세션을 계속 찾으면 그 대화에서는 다시 답하지 못한다
            if (
              !(error instanceof CodexRpcError && error.answered && /no rollout found/i.test(error.message))
            )
              throw error;
            ctx.log?.(`dodok-runner: 실행 ${deliver.runId} 이어 갈 ${LABEL} 세션이 없어 새로 엽니다`);
            return undefined;
          });
    const opened = record(resumed ?? (await rpc.request("thread/start", open)));
    const wrong = verifyThread(opened, {
      workdir,
      approvalPolicy: mode.approvalPolicy,
      profile: profile?.name ?? null,
      codexHome: codexDir,
    });
    if (wrong !== undefined) {
      ctx.log?.(`dodok-runner: ${LABEL}가 권한 설정을 그대로 적용하지 않았습니다(${wrong})`);
      throw new Refused("settings");
    }
    // 규칙은 스레드를 열 때 읽힌다 — 우리가 본 뒤에 생긴 것이 들어갔을 수 있다. 연 뒤에 생기는 것은 이 실행에 닿지 않는다
    // 갇히는 것을 잰 판에서 이미 가뒀으면 상관없다
    if (
      profile &&
      !(confine && tested) &&
      hasSavedAllow([...rulesDirs(codexDir), ...layerRulesDirs(configRead)])
    )
      throw new Refused("rulesSaved");
    const threadId = record(opened.thread).id;
    if (typeof threadId !== "string") throw new Error("Codex가 세션 번호를 주지 않았습니다");
    if (resumed === undefined) sink.session(threadId, resume);
    ctx.log?.(
      `dodok-runner: 실행 ${deliver.runId} ${LABEL} 세션 ${resumed === undefined ? "새로 열기" : "resume"}(준비 ${((Date.now() - began) / 1000).toFixed(1)}초)`,
    );
    await turn(spec, ctx, rpc, approvals, {
      threadId,
      continuing: resumed !== undefined,
      refusals,
      note: sandboxNote({ mode, confined: confine, tools }),
    });
  } catch (error) {
    if (signal.aborted) sink.final(abortedFinal("subscription_estimate", signal.reason));
    else if (error instanceof Refused) sink.error("INTERNAL", error.message);
    else {
      ctx.log?.(
        `dodok-runner: ${LABEL} 오류: ${error instanceof Error ? error.message : String(error)} ${rpc.stderrTail()}`
          .replaceAll(home, "~")
          .slice(0, 1000),
      );
      const { code, message } = codexFailure(error, (t) => hideAddresses(t, workdir));
      sink.error(code, message);
    }
  } finally {
    await endpoint?.close();
    await rpc.close();
    rmSync(temp, { recursive: true, force: true });
    if (again) {
      ctx.log?.("dodok-runner: 사용자의 git 설정을 열지 않고 다시 확인합니다");
      await runCodex(spec, ctx, false);
    }
  }
}

/** 턴 하나 — 활동을 내보내고 답과 사용량으로 끝낸다 */
async function turn(
  spec: RunSpec,
  ctx: CodexRunContext,
  rpc: CodexRpc,
  approvals: ReturnType<typeof createCodexApprovals>,
  thread: {
    threadId: string;
    continuing: boolean;
    refusals: ReadonlyMap<string, string>;
    note: string;
  },
): Promise<void> {
  const { start } = spec;
  const { sink, signal } = ctx;
  const { threadId } = thread;
  let turnId: string | undefined;
  let done!: (turn: Record<string, unknown>) => void;
  const completed = new Promise<Record<string, unknown>>((resolve) => (done = resolve));
  const mapper = createCodexMapper({
    runId: start.deliver.runId,
    threadId,
    mask: sink.mask,
    refusalOf: (itemId) => thread.refusals.get(itemId),
    emit: (event) => {
      if (!signal.aborted) sink.event(event);
    },
  });
  rpc.onNotification((method, params) => {
    approvals.onNotification(method, params);
    mapper.onNotification(method, params);
    const p = record(params);
    if (method === "turn/completed" && p.threadId === threadId) done(record(p.turn));
  });
  const images = await loadImageBlocks(start.deliver, sink.http, signal);
  const text = [
    `${start.turnFacts}\n\n${renderRunnerPrompt(start.deliver, { continuing: thread.continuing })}`,
    ...(images.failed > 0 ? [imageFailureNote(images.failed)] : []),
  ].join("\n\n");
  const interrupt = async () => {
    if (turnId !== undefined)
      await rpc.request("turn/interrupt", { threadId, turnId }, INTERRUPT_GRACE_MS).catch(() => undefined);
  };
  const usage = () => {
    const measured = mapper.usage();
    return measured === undefined ? {} : { usage: measured };
  };
  signal.throwIfAborted();
  const started = record(
    await rpc.request("turn/start", {
      threadId,
      input: [
        { type: "text", text, text_elements: [] },
        ...images.blocks.map(({ source }) => ({
          type: "image",
          url: `data:${source.media_type};base64,${source.data}`,
        })),
      ],
      // 채널 규칙과 샌드박스 안내. 스레드를 열 때 주는 지시는 이어 갈 때 바뀌지 않는다. 이 자리는 달라졌을 때만 다시 실리고 압축한 뒤에도 남는다
      additionalContext: {
        dodok: { kind: "application", value: start.channelRulesAppend },
        dodok_sandbox: { kind: "application", value: thread.note },
      },
      ...(spec.effort == null ? {} : { effort: spec.effort }),
    }),
  );
  turnId = record(started.turn).id as string | undefined;
  const stopped = new Promise<"stopped">((resolve) => {
    const stop = () => void interrupt().then(() => resolve("stopped"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  const result = await Promise.race([completed, stopped, rpc.exited.then(() => "exited" as const)]);
  if (signal.aborted || result === "stopped") {
    sink.final({ ...abortedFinal("subscription_estimate", signal.reason), ...usage() });
    return;
  }
  if (result === "exited") throw new Refused("exited");
  if (result.status !== "completed") throw new CodexTurnError(result.error);
  sink.final({
    text: mapper.answer(),
    stopReason: "end_turn",
    costKind: "subscription_estimate",
    ...usage(),
  });
}
