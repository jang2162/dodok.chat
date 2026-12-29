import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { renderRunnerPrompt, RUNNER_PROGRAM_NAME } from "@dodok/shared";
import { createControlTools } from "../../control-tools";
import { createDocumentTools } from "../../document-tools";
import type { DodokMcpHttp } from "../../dodok-mcp-http";
import type { RunSpec } from "../../driver";
import { ENV_ALLOWLIST } from "../../env";
import { createPathMasker, workdirRoots } from "../../mask";
import { createDodokMcpServer, createPoster } from "../../post-tool";
import { abortedFinal, type RunSink } from "../../sink";
import type { CliSpawner } from "../claude/cli-processes";
import type { SdkPort } from "../claude/sdk";
import { createCodexApprovals } from "./approvals";
import { appServerArgs, dodokServerName, lockdownConfig, namedOverrides, verifyThread } from "./lockdown";
import { codexMode, codexTools, readProfile } from "./permissions";
import { type CodexRpc, openCodexRpc } from "./rpc";
import { hasSavedAllow, layerRulesDirs, rulesDirs } from "./rules";
import { canaryIn, checkSandbox } from "./self-check";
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

const untestedMessage = (version: string): string =>
  `${LABEL} ${version}은(는) 저장된 허용 규칙을 막는지 확인하지 않은 버전이라 실행하지 않았습니다. 이 컴퓨터의 Codex 폴더(.codex/rules)에서 허용 규칙을 지우거나, 러너 설정의 programs.codex.configDir로 전용 로그인을 쓰세요`;

/** 막지 못하는 실행 — 까닭을 사람에게 보인다 */
class Refused extends Error {}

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
  return env;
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

export async function runCodex(spec: RunSpec, ctx: CodexRunContext): Promise<void> {
  const { start } = spec;
  const { deliver } = start;
  const { sink, signal } = ctx;
  const mode = codexMode(spec.permissionMode);
  const workdir = realpathSync.native(spec.workdir);
  const tools = codexTools(spec.disallowedTools, mode.sandbox !== null);
  if ("unknown" in tools) {
    sink.error(
      "VALIDATION",
      `금지 도구 ${tools.unknown}을(를) ${LABEL}에 적용할 수 없어 실행하지 않았습니다`,
    );
    return;
  }
  const outside = spec.allowOutsideWorkdir === true;
  const codexDir = codexHome(ctx.baseEnv, spec.configDir);
  const tested = CODEX_TESTED_VERSIONS.includes(ctx.version);
  const saved = hasSavedAllow(rulesDirs(codexDir));
  if (mode.sandbox !== null && saved && !tested) {
    sink.error("INTERNAL", untestedMessage(ctx.version));
    return;
  }
  const confine = mode.approvalPolicy === "never" || saved;
  // 이름이 겹치면 사용자의 프로필과 섞인다
  const profile =
    mode.sandbox === null
      ? undefined
      : {
          name: `dodok-${randomBytes(6).toString("hex")}`,
          rules: readProfile(workdir, { allowOutside: outside, confine }),
        };
  const locked = lockdownConfig(profile);

  const home = ctx.baseEnv.HOME || homedir();
  const openMask = createPathMasker(workdirRoots(workdir), { showOutside: true });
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
    onRefused: (reason) =>
      ctx.log?.(`dodok-runner: 실행 ${deliver.runId} ${LABEL} 승인을 묻지 않고 거절했습니다: ${reason}`),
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
        ],
      }),
    )
    .catch(() => undefined);

  try {
    if (!endpoint) throw new Error("dodok 도구의 서버를 열지 못했습니다");
    const running = await initialize(rpc);
    if (running !== undefined && running !== ctx.version)
      throw new Refused(`실행을 준비하는 동안 ${LABEL}가 업데이트되어 실행하지 않았습니다. 다시 실행하세요`);
    if (profile) {
      const check = await checkSandbox(rpc, {
        profile: profile.name,
        workdir,
        ...(ctx.netTools ? { netTools: ctx.netTools } : {}),
        ...(outside ? {} : { secret: canaryIn(codexDir) }),
      });
      if (!check.ok) {
        ctx.log?.(`dodok-runner: ${LABEL} 샌드박스 점검 실패(${check.reason}): ${check.detail}`);
        throw new Refused(
          check.reason === "leak"
            ? `${LABEL}의 샌드박스가 막아야 할 것을 막지 못해 실행하지 않았습니다`
            : `이 컴퓨터에서 ${LABEL}의 샌드박스를 쓸 수 없어 실행하지 않았습니다`,
        );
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
      developerInstructions: start.channelRulesAppend,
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
    const opened = record(
      resume === undefined
        ? await rpc.request("thread/start", open)
        : await rpc.request("thread/resume", { ...open, threadId: resume }),
    );
    const wrong = verifyThread(opened, {
      workdir,
      approvalPolicy: mode.approvalPolicy,
      profile: profile?.name ?? null,
      codexHome: codexDir,
    });
    if (wrong !== undefined)
      throw new Refused(`${LABEL}가 권한 설정을 그대로 적용하지 않아 실행하지 않았습니다(${wrong})`);
    // 규칙은 스레드를 열 때 읽힌다 — 우리가 본 뒤에 생긴 것이 들어갔을 수 있다. 연 뒤에 생기는 것은 이 실행에 닿지 않는다
    // 갇히는 것을 잰 판에서 이미 가뒀으면 상관없다
    if (
      profile &&
      !(confine && tested) &&
      hasSavedAllow([...rulesDirs(codexDir), ...layerRulesDirs(configRead)])
    )
      throw new Refused(
        `실행을 준비하는 동안 이 컴퓨터의 ${LABEL}에 허용 규칙이 저장되어 실행하지 않았습니다. 다시 실행하세요`,
      );
    const threadId = record(opened.thread).id;
    if (typeof threadId !== "string") throw new Error("Codex가 세션 번호를 주지 않았습니다");
    if (resume === undefined) sink.session(threadId);
    await turn(spec, ctx, rpc, approvals, threadId);
  } catch (error) {
    if (signal.aborted) sink.final(abortedFinal("subscription_estimate", signal.reason));
    else if (error instanceof Refused) sink.error("INTERNAL", error.message);
    else {
      ctx.log?.(`dodok-runner: ${LABEL} 오류: ${rpc.stderrTail().replaceAll(home, "~").slice(-500)}`);
      sink.error("INTERNAL", error instanceof Error ? error.message : String(error));
    }
  } finally {
    await endpoint?.close();
    await rpc.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

/** 턴 하나 — 마지막 답을 돌려준다. 활동과 사용량은 아직 싣지 않는다 */
async function turn(
  spec: RunSpec,
  ctx: CodexRunContext,
  rpc: CodexRpc,
  approvals: ReturnType<typeof createCodexApprovals>,
  threadId: string,
): Promise<void> {
  const { start } = spec;
  const { sink, signal } = ctx;
  let answer = "";
  let turnId: string | undefined;
  let done!: (turn: Record<string, unknown>) => void;
  const completed = new Promise<Record<string, unknown>>((resolve) => (done = resolve));
  rpc.onNotification((method, params) => {
    approvals.onNotification(method, params);
    const p = record(params);
    if (p.threadId !== threadId) return;
    const item = record(p.item);
    if (method === "item/completed" && item.type === "agentMessage" && typeof item.text === "string")
      answer = item.text;
    if (method === "turn/completed") done(record(p.turn));
  });
  const text = `${start.turnFacts}\n\n${renderRunnerPrompt(start.deliver, { continuing: start.providerSessionId !== undefined })}`;
  const interrupt = async () => {
    if (turnId !== undefined)
      await rpc.request("turn/interrupt", { threadId, turnId }, INTERRUPT_GRACE_MS).catch(() => undefined);
  };
  signal.throwIfAborted();
  const started = record(
    await rpc.request("turn/start", {
      threadId,
      input: [{ type: "text", text, text_elements: [] }],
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
    sink.final(abortedFinal("subscription_estimate", signal.reason));
    return;
  }
  if (result === "exited") throw new Error("Codex가 실행 도중 종료되었습니다");
  if (result.status !== "completed") {
    const message = record(result.error).message;
    throw new Error(typeof message === "string" ? message : "Codex가 답을 끝내지 못했습니다");
  }
  sink.final({ text: answer, stopReason: "end_turn", costKind: "subscription_estimate" });
}
