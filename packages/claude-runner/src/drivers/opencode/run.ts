import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  renderRunnerPrompt,
  RUNNER_PROGRAM_NAME,
  type RunnerFailure,
  runnerFailureDetail,
  runnerFailureText,
} from "@dodok/shared";
import type { DodokMcpHttp } from "../../dodok-mcp-http";
import type { RunSpec } from "../../driver";
import { createPathMasker, workdirRoots } from "../../mask";
import { createRunMcpServer } from "../../run-tools";
import { abortedFinal, type RunSink } from "../../sink";
import type { CliSpawner } from "../claude/cli-processes";
import type { SdkPort } from "../claude/sdk";
import { hideAddresses } from "../codex/errors";
import { createOpenCodeApprovals } from "./approvals";
import { lockdownConfig, writeConfig } from "./config";
import { lockdownEnv, openCodeEnv, shellEnv } from "./env";
import { AGENT, deniedActions, DODOK_SERVER, openCodeMode, openCodeRules } from "./permissions";
import { at, verifyServer } from "./self-check";
import { OpenCodeApiError, type OpenCodeServer, openOpenCodeServer } from "./server";
import { OPENCODE_TESTED_VERSIONS } from "./version";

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
  sink: RunSink;
  signal: AbortSignal;
  log?: (line: string) => void;
};

/** 막지 못하는 실행 — 까닭을 채널의 사람에게 보인다 */
class Refused extends Error {
  constructor(kind: RunnerFailure, version?: string) {
    super(runnerFailureText(kind, "opencode", version));
  }
}

/** `공급자/모델` — 모델 이름에도 `/` 가 있다 */
export function modelRef(model: string, effort?: string | null): Record<string, string> | undefined {
  const cut = model.indexOf("/");
  if (cut <= 0 || cut === model.length - 1) return undefined;
  return {
    providerID: model.slice(0, cut),
    id: model.slice(cut + 1),
    ...(effort == null ? {} : { variant: effort }),
  };
}

export async function runOpenCode(spec: RunSpec, ctx: OpenCodeRunContext): Promise<void> {
  const { start } = spec;
  const { deliver } = start;
  const { sink, signal } = ctx;
  const refuse = (kind: RunnerFailure) =>
    sink.error("INTERNAL", runnerFailureText(kind, "opencode", ctx.version));
  if (!OPENCODE_TESTED_VERSIONS.includes(ctx.version)) return refuse("untestedVersion");
  const denied = deniedActions(spec.disallowedTools);
  if ("unknown" in denied) {
    ctx.log?.(`dodok-runner: 실행 ${deliver.runId} ${LABEL}에 적용할 수 없는 금지 도구: ${denied.unknown}`);
    sink.error("VALIDATION", runnerFailureText("tool", "opencode"));
    return;
  }
  const model = spec.model === null ? null : modelRef(spec.model, spec.effort);
  if (model === undefined) return refuse("model");

  const mode = openCodeMode(spec.permissionMode);
  const allowOutside = spec.allowOutsideWorkdir === true;
  const workdir = realpathSync.native(spec.workdir);
  const config = lockdownConfig(
    openCodeRules({ mode, denied: denied.actions, allowOutside }),
    ctx.harness?.config,
  );
  const files = writeConfig(config, ctx.baseEnv);
  let server: OpenCodeServer | undefined;
  let endpoint: Awaited<ReturnType<DodokMcpHttp["open"]>> | undefined;
  let sessionId: string | undefined;
  let running = false;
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
      createRunMcpServer({ sdk: ctx.sdk, deliver, sink, workdir, signal }),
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

    const resumed = await resume(api, start.providerSessionId, workdir);
    if (resumed !== undefined) {
      sessionId = resumed;
      if (model !== null) await api.request("POST", `/api/session/${sessionId}/model`, { model });
    } else {
      const made = record(
        record(
          await api.request("POST", "/api/session", {
            agent: AGENT,
            location: { directory: workdir },
            ...(model === null ? {} : { model }),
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
      value: start.channelRulesAppend,
    });

    const root = sessionId;
    let foreign!: () => void;
    const answeredElsewhere = new Promise<"foreign">((resolve) => (foreign = () => resolve("foreign")));
    const approvals = createOpenCodeApprovals({
      runId: deliver.runId,
      sessionKey: deliver.sessionKey,
      workdir,
      autoEdit: mode.autoEdit,
      allowOutside,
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
      onRefused: (_, reason) =>
        ctx.log?.(`dodok-runner: 실행 ${deliver.runId} ${LABEL} 승인을 묻지 않고 거절했습니다: ${reason}`),
    });
    let answer: string[] = [];
    let settle!: (event: { type: string; data: Record<string, unknown> }) => void;
    const settled = new Promise<{ type: string; data: Record<string, unknown> }>((r) => (settle = r));
    api.onEvent((event) => {
      approvals.onEvent(event);
      if (event.data.sessionID !== root) return;
      if (event.type === "session.step.started") answer = [];
      else if (event.type === "session.text.ended" && typeof event.data.text === "string")
        answer.push(event.data.text);
      else if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)) {
        running = false;
        settle(event);
      }
    });
    signal.throwIfAborted();
    running = true;
    await api.request("POST", `${session}/prompt`, {
      text: `${start.turnFacts}\n\n${renderRunnerPrompt(deliver, { continuing: resumed !== undefined })}`,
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
    if (result.type !== "session.execution.succeeded") {
      const { message } = record(result.data.error);
      throw new Error(typeof message === "string" ? message : "알 수 없는 오류");
    }
    sink.final({
      text: answer.join("\n\n"),
      stopReason: "end_turn",
      costKind: "subscription_estimate",
    });
  } catch (error) {
    if (signal.aborted) sink.final(abortedFinal("subscription_estimate", signal.reason));
    else if (error instanceof Refused) sink.error("INTERNAL", error.message);
    else {
      const raw = error instanceof Error ? error.message : String(error);
      ctx.log?.(
        `dodok-runner: ${LABEL} 오류: ${raw} ${server?.stderrTail() ?? ""}`
          .replaceAll(ctx.baseEnv.HOME || homedir(), "~")
          .slice(0, 1000),
      );
      sink.error("INTERNAL", runnerFailureDetail("opencode", hideAddresses(raw, workdir)));
    }
  } finally {
    await interrupt();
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
