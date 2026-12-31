import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  renderRunnerPrompt,
  RUNNER_PROGRAM_NAME,
  type RunnerFailure,
  runnerFailureMessage,
} from "@dodok/shared";
import type { DodokMcpHttp } from "../../dodok-mcp-http";
import type { RunSpec } from "../../driver";
import { imageFailureNote, loadImageBlocks } from "../../images";
import { loadInboundFiles } from "../../inbound-files";
import { createPathMasker, workdirRoots } from "../../mask";
import { createRunMcpServer } from "../../run-tools";
import { abortedFinal, type RunSink } from "../../sink";
import type { CliSpawner } from "../claude/cli-processes";
import type { SdkPort } from "../claude/sdk";
import { hideAddresses } from "../codex/errors";
import { createOpenCodeApprovals } from "./approvals";
import { lockdownConfig, writeConfig } from "./config";
import { lockdownEnv, openCodeEnv, shellEnv } from "./env";
import { LOGIN_REQUIRED, openCodeFailure, OpenCodeRunError } from "./errors";
import { defaultEntry, modelValue, type OpenCodeModel, readDefault, readModels } from "./models";
import { AGENT, deniedActions, DODOK_SERVER, openCodeMode, openCodeRules } from "./permissions";
import { at, verifyServer } from "./self-check";
import { OpenCodeApiError, type OpenCodeServer, openOpenCodeServer } from "./server";
import { createOpenCodeMapper } from "./stream-map";
import { OPENCODE_TESTED_VERSIONS, untested } from "./version";

const LABEL = RUNNER_PROGRAM_NAME.opencode;
const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
/** 중지한 뒤 실행이 끝나기를 기다리는 시간 */
const INTERRUPT_GRACE_MS = 3_000;

/** 시험이 바꿔 끼운다 — 가짜 모델의 공급자와, 바깥으로 요청을 내지 않게 하는 변수 */
export type OpenCodeHarness = { config: Record<string, unknown>; env: Record<string, string> };

export type OpenCodeRunContext = {
  executable: string;
  version: string;
  baseEnv: NodeJS.ProcessEnv;
  spawnCli: CliSpawner;
  sdk: Pick<SdkPort, "createMcpServer">;
  mcp: DodokMcpHttp;
  harness?: OpenCodeHarness;
  /** 서버가 서브에이전트의 소속을 안다 */
  subagents: boolean;
  sink: RunSink;
  signal: AbortSignal;
  log?: (line: string) => void;
};

/** 막지 못하는 실행 — 까닭을 채널의 사람에게 보인다 */
class Refused extends Error {
  constructor(kind: RunnerFailure, version?: string) {
    super(runnerFailureMessage(kind, "opencode", version));
  }
}

/** 매 실행에 붙는 글 — 백그라운드 셸이 끝나면 알려 준다는 OpenCode 의 말이 여기서는 맞지 않는다 */
const SHELL_NOTE =
  "Background and persistent shell commands are stopped when you finish your reply. Wait for any result you need before replying.";

export async function runOpenCode(spec: RunSpec, ctx: OpenCodeRunContext): Promise<void> {
  const { start } = spec;
  const { deliver } = start;
  const { sink, signal } = ctx;
  if (!OPENCODE_TESTED_VERSIONS.includes(ctx.version)) {
    sink.error("INTERNAL", runnerFailureMessage("untestedVersion", "opencode", untested(ctx.version)));
    return;
  }
  const denied = deniedActions(spec.disallowedTools);
  if ("unknown" in denied) {
    ctx.log?.(`dodok-runner: 실행 ${deliver.runId} ${LABEL}에 적용할 수 없는 금지 도구: ${denied.unknown}`);
    sink.error("VALIDATION", runnerFailureMessage("tool", "opencode"));
    return;
  }

  const mode = openCodeMode(spec.permissionMode);
  const allowOutside = spec.allowOutsideWorkdir === true;
  const workdir = realpathSync.native(spec.workdir);
  const config = lockdownConfig(
    openCodeRules({
      mode,
      denied: denied.actions,
      allowOutside,
      ...(spec.files ? { files: spec.files.dir } : {}),
    }),
    ctx.harness?.config,
  );
  const files = writeConfig(config, ctx.baseEnv);
  let server: OpenCodeServer | undefined;
  let endpoint: Awaited<ReturnType<DodokMcpHttp["open"]>> | undefined;
  let sessionId: string | undefined;
  let running = false;
  let found: OpenCodeModel[] = [];
  let mapper: ReturnType<typeof createOpenCodeMapper> | undefined;
  const refusals = new Map<string, string>();
  const measured = () => {
    const usage = mapper?.usage();
    return usage === undefined ? {} : { usage };
  };
  const interrupt = async () => {
    // 멈추지 않고 끄면 「끊긴 세션」 으로 남는다
    if (server && sessionId !== undefined && running)
      await server
        .request("POST", `/api/session/${sessionId}/interrupt`, undefined, INTERRUPT_GRACE_MS)
        .catch(() => undefined);
  };
  try {
    endpoint = await ctx.mcp.open(
      deliver.runId,
      createRunMcpServer({
        sdk: ctx.sdk,
        deliver,
        sink,
        workdir,
        signal,
        ...(spec.files ? { files: spec.files } : {}),
      }),
    );
    server = await openOpenCodeServer(ctx.spawnCli, {
      command: ctx.executable,
      env: { ...openCodeEnv(ctx.baseEnv, spec.configDir), ...ctx.harness?.env, ...lockdownEnv(files.folder) },
    });
    const api = server;
    if (record(await api.request("GET", "/api/info")).version !== ctx.version) throw new Refused("updated");
    await api.request("PUT", `/api/experimental/mcp/${DODOK_SERVER}${at(workdir)}`, {
      config: {
        type: "remote",
        url: endpoint.url,
        headers: endpoint.headers,
        oauth: false,
        // 도구가 `execute` 뒤에 숨으면 모델이 post 를 보지 못한다. 규칙도 `execute` 를 막는다
        codemode: false,
      },
    });
    const wrong = await verifyServer(api, { workdir, folder: files.folder, config, mcp: true });
    if (wrong !== undefined) {
      ctx.log?.(`dodok-runner: ${LABEL}가 설정을 그대로 적용하지 않았습니다: ${wrong}`);
      throw new Refused("settings");
    }
    signal.throwIfAborted();

    // 로그인한 공급자가 없거나 없는 모델이면 요청을 내보내지 않는다
    const known = await readModels(api, workdir);
    if (known.models.length === 0) {
      sink.error("PROVIDER_AUTH", LOGIN_REQUIRED);
      return;
    }
    found = known.models;
    const wanted = spec.model ?? spec.keepModel;
    const chosen = wanted === undefined ? known.basic : known.models.find((m) => modelValue(m) === wanted);
    if (!chosen) throw new Refused(spec.model === null && wanted !== undefined ? "keptModel" : "model");
    sink.model(modelValue(chosen), chosen.name);
    const model = { ...chosen.ref, ...(spec.effort == null ? {} : { variant: spec.effort }) };
    signal.throwIfAborted();

    const resumed = await resume(api, start.providerSessionId, workdir);
    if (resumed !== undefined) {
      sessionId = resumed;
      await api.request("POST", `/api/session/${sessionId}/model`, { model });
    } else {
      const made = record(
        record(
          await api.request("POST", "/api/session", {
            agent: AGENT,
            location: { directory: workdir },
            model,
          }),
        ).data,
      );
      // 상대 경로의 기준이다
      if (record(made.location).directory !== workdir) throw new Refused("settings");
      if (typeof made.id !== "string") throw new Error("OpenCode가 세션 번호를 주지 않았습니다");
      sessionId = made.id;
      sink.session(sessionId, start.providerSessionId);
    }
    const session = `/api/session/${sessionId}`;
    // 서버의 환경에는 비밀번호와 설정의 자리가 있다
    await api.request("PUT", `${session}/environment`, { variables: shellEnv(ctx.baseEnv) });
    await api.request("PUT", `/api/experimental/session/${sessionId}/instructions/entries/dodok`, {
      value: `${start.channelRulesAppend}\n\n${SHELL_NOTE}`,
    });
    const images = await loadImageBlocks(deliver, sink.http, signal);
    const received = await loadInboundFiles(deliver, spec.files, sink.http, signal);

    const root = sessionId;
    let foreign!: () => void;
    const answeredElsewhere = new Promise<"foreign">((resolve) => (foreign = () => resolve("foreign")));
    const approvals = createOpenCodeApprovals({
      runId: deliver.runId,
      sessionKey: deliver.sessionKey,
      workdir,
      autoEdit: mode.autoEdit,
      allowOutside,
      ...(spec.files ? { files: spec.files } : {}),
      mask: sink.mask,
      openMask: createPathMasker(workdirRoots(workdir), { showOutside: true }),
      emit: (r) => sink.requestApproval(r),
      withdraw: (id) => sink.withdrawApproval(id),
      waitDecision: (id, s) => sink.waitDecision(id, s),
      signal,
      reply: async (session, request, reply) => {
        await api.request("POST", `/api/session/${session}/permission/${request}/reply`, reply);
      },
      onForeignAnswer: () => foreign(),
      onRefused: (callId, reason) => {
        refusals.set(callId, reason);
        ctx.log?.(`dodok-runner: 실행 ${deliver.runId} ${LABEL} 승인을 묻지 않고 거절했습니다: ${reason}`);
      },
    });
    mapper = createOpenCodeMapper({
      runId: deliver.runId,
      root,
      mask: sink.mask,
      contextWindow: chosen.contextWindow,
      refusalOf: (callId) => refusals.get(callId),
      subagents: ctx.subagents,
      emit: (event) => {
        if (!signal.aborted) sink.event(event);
      },
    });
    const { onEvent, settled } = mapper;
    api.onEvent((event) => {
      // 활동의 줄이 먼저 있어야 승인 카드가 그 줄에 붙는다
      onEvent(event);
      approvals.onEvent(event);
    });
    signal.throwIfAborted();
    running = true;
    await api.request("POST", `${session}/prompt`, {
      text: [
        `${start.turnFacts}\n\n${renderRunnerPrompt(deliver, { continuing: resumed !== undefined })}`,
        ...(images.failed > 0 ? [imageFailureNote(images.failed)] : []),
      ]
        .join("\n\n")
        .concat(received(resumed !== undefined)),
      ...(images.blocks.length === 0
        ? {}
        : {
            files: images.blocks.map(({ source }, i) => ({
              uri: `data:${source.media_type};base64,${source.data}`,
              name: `image-${i + 1}.${source.media_type.slice(6)}`,
            })),
          }),
    });
    const aborted = new Promise<"aborted">((resolve) => {
      const stop = () => resolve("aborted");
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
    const result = await Promise.race([
      settled,
      aborted,
      answeredElsewhere,
      api.ended.then(() => "ended" as const),
    ]);
    if (result === "foreign") throw new Refused("answered");
    signal.throwIfAborted();
    if (result === "ended" || result === "aborted") throw new Refused("exited");
    running = false;
    if (result.error !== undefined) throw new OpenCodeRunError(result.error);
    sink.final({
      text: mapper.answer(),
      stopReason: "end_turn",
      costKind: "subscription_estimate",
      ...measured(),
    });
  } catch (error) {
    if (signal.aborted)
      sink.final({ ...abortedFinal("subscription_estimate", signal.reason), ...measured() });
    else if (error instanceof Refused) sink.error("INTERNAL", error.message);
    else {
      const raw = error instanceof Error ? error.message : String(error);
      ctx.log?.(
        `dodok-runner: ${LABEL} 오류: ${raw} ${server?.stderrTail() ?? ""}`
          .replaceAll(ctx.baseEnv.HOME || homedir(), "~")
          .slice(0, 1000),
      );
      const { code, message } = openCodeFailure(error, (t) => hideAddresses(t, workdir));
      sink.error(code, message);
    }
  } finally {
    mapper?.close();
    await interrupt();
    // 이 실행이 「기본」을 바꿨을 수 있고, 그사이 터미널에서 바뀌었을 수도 있다
    if (server && found.length > 0)
      await readDefault(server, workdir, found).then(
        (basic) => sink.defaultModel(defaultEntry(basic)),
        () => undefined,
      );
    await server?.close();
    await endpoint?.close();
    files.remove();
  }
}

/** 이어 갈 수 있는 세션인가 — 없어졌거나 우리 것이 아니거나 다른 폴더의 것이면 새로 연다 */
async function resume(
  server: OpenCodeServer,
  id: string | undefined,
  workdir: string,
): Promise<string | undefined> {
  if (id === undefined || !/^ses_\w+$/.test(id)) return undefined;
  const found = await server.request("GET", `/api/session/${id}`).catch((error: unknown) => {
    if (error instanceof OpenCodeApiError && error.status === 404) return undefined;
    throw error;
  });
  const session = record(record(found).data);
  // 세션에 적힌 규칙은 에이전트의 규칙보다 뒤라 이긴다. 우리는 적지 않는다
  const extra = Array.isArray(session.permissions) && session.permissions.length > 0;
  return session.agent === AGENT && record(session.location).directory === workdir && !extra ? id : undefined;
}
