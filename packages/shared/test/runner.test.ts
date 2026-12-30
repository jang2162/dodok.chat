import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import {
  RUN_EVENT_TYPES,
  RUNNER_ATTACHMENTS_PATH,
  RUNNER_NAMESPACE,
  RUNNER_PROTOCOL,
  RunEventBodySchema,
  RunnerApprovalRequested,
  RunnerApprovalResolve,
  RunnerApprovalWithdrawn,
  RunnerCapability,
  RunnerHello,
  RUNNER_POST_ID_PREFIX,
  RunnerHelloResult,
  RunnerOutboundAck,
  RunnerOutboundPost,
  RunnerProgramStatus,
  RunnerRunAbort,
  RunnerRunAck,
  RunnerUpdate,
  RunnerUpdateResult,
  RunnerRestart,
  RunnerRestartResult,
  RUNNER_RESTART_ACK_TIMEOUT_MS,
  RUNNER_RESTART_RECONNECT_TIMEOUT_MS,
  RunnerFollowupRequest,
  RunnerFollowupResult,
  RunnerSessionRelease,
  RunnerTaskStop,
  RunnerTaskStopResult,
  RunnerTasksUpdate,
  RunnerRunError,
  RunnerRunEvent,
  RunnerRunFinal,
  RunnerRunStart,
  type RunEventBody,
} from "../src";

const ID = "01a09fc9-d204-7551-89d6-38544d07a101";
const CH = "01a09fc9-d204-7551-89d6-38544d07a102";
const MSG = "01a09fc9-d204-7551-89d6-38544d07a103";
const SESSION = "5d3c1c2e-7f0a-4b8e-9c1d-2a3b4c5d6e7f";
const NOW = "2026-09-27T00:00:00.000Z";

const HELLO = {
  runnerProtocol: RUNNER_PROTOCOL,
  runnerVersion: "0.0.0",
  sdkVersion: "0.3.283",
  bundleSha256: null,
  capabilities: ["threads", "interrupt", "approvals", "attachments"],
  roots: [{ id: "src", label: "내 저장소들" }],
  browse: true,
  programs: [],
};
const DELIVER = {
  deliveryId: ID,
  kind: "message",
  channelId: CH,
  conversationId: CH,
  conversationTitle: "배포 점검",
  agentId: "coder",
  sessionKey: `agent:coder:dodok:channel:${CH}`,
  runId: ID,
  message: {
    id: MSG,
    author: { type: "user", handle: "mia", displayName: "Mia" },
    text: "@coder 안녕",
    attachments: [],
    ts: NOW,
  },
  context: {
    recentMessages: [],
    participants: [],
    relayRules: "릴레이 없음",
  },
  options: {},
};
const START = {
  deliver: DELIVER,
  providerSessionId: SESSION,
  channelRulesAppend: "# dodok channel settings",
  turnFacts: "[dodok context]",
  sessionTitle: "general · 코더",
  agent: {
    program: "claude",
    project: { rootId: "src", relPath: "my-repo" },
    model: "sonnet",
    permissionMode: "default",
    allowedTools: null,
    disallowedTools: [],
  },
};
const APPROVAL = {
  providerApprovalId: "ap-1",
  runId: ID,
  sessionKey: `agent:coder:dodok:channel:${CH}`,
  toolCallId: "toolu_1",
  toolName: "Bash",
  summary: "git push",
  canAllowAlways: true,
};
const FINAL = {
  runId: ID,
  text: "끝",
  stopReason: "end_turn",
  usage: { inputTokens: 10, outputTokens: 3 },
  costUsd: 0.12,
  costKind: "subscription_estimate",
};

/** parse 결과가 입력과 같다 — 모르는 키도 기본값도 없는 유효 예 */
function roundTrip(schema: { parse(v: unknown): unknown }, value: unknown) {
  expect(schema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
}

describe("/runner 상수(P1)", () => {
  it("네임스페이스·첨부 경로·프로토콜", () => {
    expect(RUNNER_NAMESPACE).toBe("/runner");
    expect(RUNNER_ATTACHMENTS_PATH).toBe("/runner/attachments");
    expect(RUNNER_PROTOCOL).toBe(2);
    expect(RunnerCapability.options).toEqual([
      "threads",
      "interrupt",
      "approvals",
      "attachments",
      "worktrees",
      "commands",
      "bots",
      "botMcp",
      "runnerControl",
      "remoteUpdate",
      "remoteUpdateOff",
      "backgroundTasks",
      "headerTimeZone",
      "outOfScope",
      "appSettings",
      "appSettingsCeiling",
      "remoteRestart",
      "subagentEvents",
      "documents",
      "boardSelfAdd",
      "projectStatus",
      "a2ui",
      "boardTrees",
      "modelsRefresh",
      "keepModel",
    ]);
  });
});

describe("runner.restart — 본문 없음, 답은 runner.update 와 같은 꼴(러너 다시 시작 스펙 4.1)", () => {
  it("빈 본문만 받는다", () => {
    expect(RunnerRestart.parse({})).toEqual({});
    expect(RunnerRestart.safeParse({ version: "1.0.0" }).success).toBe(false);
  });
  it("답 — ok 또는 사유", () => {
    expect(RunnerRestartResult.parse({ ok: true })).toEqual({ ok: true });
    expect(
      RunnerRestartResult.parse({ ok: false, reason: "failed", message: "설정 파일 검사에 실패했습니다" }),
    ).toEqual({ ok: false, reason: "failed", message: "설정 파일 검사에 실패했습니다" });
    expect(RunnerRestartResult.safeParse({ ok: false, reason: "nope" }).success).toBe(false);
  });
  it("ack 상한은 검사·서비스 다시 시작보다 길다", () => {
    expect(RUNNER_RESTART_ACK_TIMEOUT_MS).toBe(90_000);
  });
  it("hello 가 remoteRestart 능력을 받는다", () => {
    expect(
      RunnerHello.parse({ ...HELLO, capabilities: [...HELLO.capabilities, "remoteRestart"] }).capabilities,
    ).toContain("remoteRestart");
  });
  it("hello 의 bootId 는 선택 — 옛 러너는 싣지 않고, 실으면 빈 글·긴 글은 거절", () => {
    expect(RunnerHello.parse(HELLO).bootId).toBeUndefined();
    const bootId = "6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";
    expect(RunnerHello.parse({ ...HELLO, bootId }).bootId).toBe(bootId);
    expect(RunnerHello.safeParse({ ...HELLO, bootId: "" }).success).toBe(false);
    expect(RunnerHello.safeParse({ ...HELLO, bootId: "x".repeat(65) }).success).toBe(false);
  });
  it("검사(ack)와 다시 붙기 기다림을 더해도 ack 상한 안이다", () => {
    expect(RUNNER_RESTART_RECONNECT_TIMEOUT_MS).toBe(70_000);
    expect(20_000 + RUNNER_RESTART_RECONNECT_TIMEOUT_MS).toBeLessThanOrEqual(RUNNER_RESTART_ACK_TIMEOUT_MS);
  });
});

describe("runner.update — 정확한 semver 만(원격 업데이트 스펙 U3)", () => {
  it.each(["0.9.0", "1.2.3", "0.9.0-rc.1", "10.20.30-beta-2.x"])("받는다 %s", (version) => {
    expect(RunnerUpdate.parse({ version })).toEqual({ version });
  });
  it.each([
    "latest",
    "^0.9.0",
    "~0.9.0",
    ">=0.9.0",
    "0.9",
    "0.9.x",
    "../x",
    "0.9.0/../../x",
    "https://evil.example/runner.tgz",
    "file:/tmp/runner.tgz",
    "git+ssh://x",
    "0.9.0 || 1.0.0",
    "0.9.0\n",
    "",
  ])("거절한다 %s", (version) => {
    expect(RunnerUpdate.safeParse({ version }).success).toBe(false);
  });
  it("답 — ok 또는 사유", () => {
    expect(RunnerUpdateResult.parse({ ok: true })).toEqual({ ok: true });
    expect(
      RunnerUpdateResult.parse({ ok: false, reason: "busy", message: "런이 끝난 뒤 다시 시도하세요" }),
    ).toEqual({ ok: false, reason: "busy", message: "런이 끝난 뒤 다시 시도하세요" });
    expect(RunnerUpdateResult.safeParse({ ok: false, reason: "nope" }).success).toBe(false);
  });
  it("hello 최상위에는 새 키가 없다 — 꺼짐은 능력 문자열로(옛 서버가 새 러너를 거절하지 않게)", () => {
    expect(RunnerHello.safeParse({ ...HELLO, remoteUpdate: true }).success).toBe(false);
    expect(
      RunnerHello.parse({
        ...HELLO,
        capabilities: [...HELLO.capabilities, "remoteUpdate", "remoteUpdateOff"],
      }).capabilities,
    ).toContain("remoteUpdateOff");
  });
});

describe("/runner 프레임 — 유효 예 왕복", () => {
  it.each([
    ["RunnerHello", RunnerHello, HELLO],
    ["RunnerHelloResult ok", RunnerHelloResult, { ok: true, serverVersion: "0.0.0" }],
    [
      "RunnerHelloResult ok + features",
      RunnerHelloResult,
      { ok: true, serverVersion: "0.0.0", features: ["backgroundTasks", "모르는-기능"] },
    ],
    [
      "RunnerHelloResult 거절",
      RunnerHelloResult,
      { ok: false, code: "PROTOCOL_MISMATCH", message: "서버와 러너 판본을 맞추세요" },
    ],
    ["RunnerRunStart", RunnerRunStart, START],
    ["RunnerRunAck", RunnerRunAck, { runId: ID, admission: "dispatch", queuedPosition: 2 }],
    [
      "RunnerRunEvent",
      RunnerRunEvent,
      { runId: ID, event: { type: "TEXT_MESSAGE_CONTENT", runId: ID, messageId: "m1", delta: "안" } },
    ],
    ["RunnerRunFinal", RunnerRunFinal, FINAL],
    ["RunnerRunError", RunnerRunError, { runId: ID, code: "PROVIDER_AUTH", message: "로그인 필요" }],
    ["RunnerRunAbort", RunnerRunAbort, { runId: ID }],
    [
      "RunnerOutboundPost",
      RunnerOutboundPost,
      {
        outboundId: "runner-post:o-1",
        conversationId: CH,
        agentId: "coder",
        sessionKey: `agent:coder:dodok:channel:${CH}`,
        runId: ID,
        text: "카드",
        attachmentIds: [ID],
        ts: NOW,
      },
    ],
    ["RunnerOutboundAck ok", RunnerOutboundAck, { ok: true, messageId: MSG }],
    ["RunnerOutboundAck 거절", RunnerOutboundAck, { ok: false, code: "VALIDATION", message: "빈 글" }],
    ["RunnerApprovalRequested", RunnerApprovalRequested, APPROVAL],
    ["RunnerApprovalWithdrawn", RunnerApprovalWithdrawn, { providerApprovalId: "ap-1" }],
    [
      "RunnerApprovalResolve",
      RunnerApprovalResolve,
      { providerApprovalId: "ap-1", decision: "allow-always" },
    ],
    [
      "RunnerApprovalResolve 기한",
      RunnerApprovalResolve,
      { providerApprovalId: "ap-1", decision: "deny", reason: "expired" },
    ],
  ])("%s", (_name, schema, value) => {
    roundTrip(schema, value);
  });
});

describe("/runner 프레임 — 거절", () => {
  it("RunnerHello — 모르는 capability 는 문자열이면 받는다(서버가 버린다)", () => {
    expect(RunnerHello.parse({ ...HELLO, capabilities: ["threads", "teleport"] }).capabilities).toEqual([
      "threads",
      "teleport",
    ]);
  });

  it("RunnerRunStart — providerSessionId 는 프로그램이 지은 id(run.session)도 받는다, 비거나 128자를 넘으면 거절", () => {
    expect(RunnerRunStart.safeParse({ ...START, providerSessionId: "thread_abc" }).success).toBe(true);
    expect(RunnerRunStart.safeParse({ ...START, providerSessionId: "" }).success).toBe(false);
    expect(RunnerRunStart.safeParse({ ...START, providerSessionId: "a".repeat(129) }).success).toBe(false);
  });

  it("RunnerRunStart — 제목 121자", () => {
    expect(RunnerRunStart.safeParse({ ...START, sessionTitle: "가".repeat(121) }).success).toBe(false);
  });

  it("RunnerApprovalRequested — summary 401자", () => {
    expect(RunnerApprovalRequested.safeParse({ ...APPROVAL, summary: "a".repeat(400) }).success).toBe(true);
    expect(RunnerApprovalRequested.safeParse({ ...APPROVAL, summary: "a".repeat(401) }).success).toBe(false);
  });

  it("RunnerApprovalRequested — args 는 선택, 16,000자까지", () => {
    expect(RunnerApprovalRequested.parse(APPROVAL)).not.toHaveProperty("args");
    expect(RunnerApprovalRequested.safeParse({ ...APPROVAL, args: "a".repeat(16_000) }).success).toBe(true);
    expect(RunnerApprovalRequested.safeParse({ ...APPROVAL, args: "a".repeat(16_001) }).success).toBe(false);
  });

  it("RunnerRunFinal — costUsd 음수", () => {
    expect(RunnerRunFinal.safeParse({ ...FINAL, costUsd: -0.01 }).success).toBe(false);
  });

  it("RunnerRunFinal — costKind 밖의 값", () => {
    expect(RunnerRunFinal.safeParse({ ...FINAL, costKind: "free" }).success).toBe(false);
  });

  it("RunnerRunError — ErrorCode 밖의 코드", () => {
    expect(RunnerRunError.safeParse({ runId: ID, code: "OOPS", message: "x" }).success).toBe(false);
  });

  it("RunnerHelloResult — hello 거절 코드는 서버가 실제로 내는 PROTOCOL_MISMATCH 하나뿐 — 토큰·가드 거절은 핸드셰이크(connect_error)로 간다 [최종 리뷰 M3]", () => {
    for (const code of ["INTERNAL", "UNAUTHORIZED", "RATE_LIMITED"])
      expect(RunnerHelloResult.safeParse({ ok: false, code, message: "x" }).success).toBe(false);
  });

  it("RunnerOutboundPost — outboundId 는 runner-post: 접두사 뒤에 한 글자 이상 [최종 리뷰 M4]", () => {
    const post = {
      conversationId: CH,
      agentId: "coder",
      sessionKey: `agent:coder:dodok:channel:${CH}`,
      runId: ID,
      text: "카드",
      ts: NOW,
    };
    for (const outboundId of [
      `runner-final:${ID}`,
      "o-1",
      RUNNER_POST_ID_PREFIX,
      ` ${RUNNER_POST_ID_PREFIX}x`,
    ])
      expect(RunnerOutboundPost.safeParse({ ...post, outboundId }).success).toBe(false);
    expect(RunnerOutboundPost.safeParse({ ...post, outboundId: `${RUNNER_POST_ID_PREFIX}x` }).success).toBe(
      true,
    );
  });
});

describe("RunEventBodySchema — seq·ts 는 서버가 붙인다", () => {
  it("seq·ts 가 있어도 통과하되 결과에서 빠진다", () => {
    const parsed = RunEventBodySchema.parse({
      type: "TOOL_CALL_START",
      runId: ID,
      seq: 7,
      ts: NOW,
      toolCallId: "toolu_1",
      toolCallName: "Read",
    });
    expect(parsed).toEqual({
      type: "TOOL_CALL_START",
      runId: ID,
      toolCallId: "toolu_1",
      toolCallName: "Read",
    });
    expect(parsed).not.toHaveProperty("seq");
    expect(parsed).not.toHaveProperty("ts");
  });

  it("모르는 이벤트 종류·변형의 필수 필드 누락은 거절", () => {
    expect(RunEventBodySchema.safeParse({ type: "NOPE", runId: ID }).success).toBe(false);
    expect(
      RunEventBodySchema.safeParse({ type: "TEXT_MESSAGE_CONTENT", runId: ID, messageId: "m1" }).success,
    ).toBe(false);
  });

  it("파싱 결과 타입이 어댑터 계약의 RunEventBody 와 같다", () => {
    expectTypeOf<z.infer<typeof RunEventBodySchema>>().toEqualTypeOf<RunEventBody>();
  });

  it("RunEvent 의 모든 변형을 싣는다", () => {
    expect(RunEventBodySchema.options.map((o) => o.shape.type.value)).toEqual(RUN_EVENT_TYPES);
  });
});

const BREAKDOWN = {
  model: "claude-opus-5-5",
  totalTokens: 248_500,
  maxTokens: 800_000,
  percentage: 31.1,
  categories: [
    { name: "Messages", tokens: 215_200, kind: "used" },
    { name: "Free space", tokens: 518_400, kind: "free" },
    { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
    { name: "MCP tools (deferred)", tokens: 21_900, kind: "deferred" },
  ],
};
const PROGRAM = {
  program: "claude",
  available: true,
  auth: "ok",
  capabilities: [],
  ceiling: { maxPermissionMode: "default", allowedToolsCeiling: null },
};
const MODELS = [
  { value: "default", displayName: "Default (recommended)", efforts: ["low", "medium", "high"] },
  { value: "opus", displayName: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { value: "haiku", displayName: "Haiku 5.5", efforts: [] },
];

describe("컨텍스트 세부·모델 목록(작성기 칩 스펙 5.2)", () => {
  it("RunnerRunFinal parses usage.contextBreakdown", () => {
    const final = { ...FINAL, usage: { ...FINAL.usage, contextBreakdown: BREAKDOWN } };
    roundTrip(RunnerRunFinal, final);
    expect(RunnerRunFinal.parse(final).usage?.contextBreakdown?.categories.map((c) => c.kind)).toEqual([
      "used",
      "free",
      "buffer",
      "deferred",
    ]);
  });

  it("rejects 33 categories", () => {
    const categories = Array.from({ length: 33 }, (_, i) => ({ name: `c${i}`, tokens: 1, kind: "used" }));
    const final = { ...FINAL, usage: { contextBreakdown: { ...BREAKDOWN, categories } } };
    expect(RunnerRunFinal.safeParse(final).success).toBe(false);
    expect(
      RunnerRunFinal.safeParse({
        ...FINAL,
        usage: { contextBreakdown: { ...BREAKDOWN, categories: categories.slice(0, 32) } },
      }).success,
    ).toBe(true);
  });

  it("RunnerProgramStatus keeps models", () => {
    roundTrip(RunnerProgramStatus, { ...PROGRAM, models: MODELS });
    roundTrip(RunnerHello, { ...HELLO, programs: [{ ...PROGRAM, models: MODELS }] });
    expect(
      RunnerProgramStatus.safeParse({ ...PROGRAM, models: [{ value: "", displayName: "x", efforts: [] }] })
        .success,
    ).toBe(false);
    expect(
      RunnerProgramStatus.safeParse({
        ...PROGRAM,
        models: Array.from({ length: 33 }, (_, i) => ({ value: `m${i}`, displayName: "m", efforts: [] })),
      }).success,
    ).toBe(false);
  });

  it("옛 서버 스키마(models·contextBreakdown 이 없던 것)는 새 키를 거절하지 않고 지운다", () => {
    const oldStatus = RunnerProgramStatus.omit({ models: true });
    const parsed = oldStatus.parse({ ...PROGRAM, models: MODELS });
    expect(parsed).not.toHaveProperty("models");
    const oldFinal = RunnerRunFinal.extend({
      usage: RunnerRunFinal.shape.usage.unwrap().omit({ contextBreakdown: true }).optional(),
    });
    const final = oldFinal.parse({ ...FINAL, usage: { ...FINAL.usage, contextBreakdown: BREAKDOWN } });
    expect(final.usage).toEqual(FINAL.usage);
  });

  it("옛 페이로드(세부·목록 없음)도 그대로 받는다", () => {
    roundTrip(RunnerRunFinal, FINAL);
    roundTrip(RunnerProgramStatus, PROGRAM);
  });
});

describe("백그라운드 작업 프레임(백그라운드 작업 스펙 6장)", () => {
  const shell = {
    taskId: "b1",
    kind: "shell",
    description: "pnpm dev",
    startedAt: "2026-11-24T00:00:00.000Z",
    originRunId: ID,
  };
  const subagent = {
    taskId: "a1",
    kind: "subagent",
    description: "파일 찾기",
    subagentType: "Explore",
    summary: "src 아래를 본다",
    lastToolName: "Grep",
    startedAt: "2026-11-24T00:00:01.000Z",
    originRunId: ID,
  };

  it("accepts tasks.update with a shell and a subagent", () => {
    roundTrip(RunnerTasksUpdate, { sessionKey: "agent:a:dodok:channel:c", tasks: [shell, subagent] });
    roundTrip(RunnerTasksUpdate, { sessionKey: "agent:a:dodok:channel:c", tasks: [] });
    expect(
      RunnerTasksUpdate.safeParse({ sessionKey: "k", tasks: [{ ...shell, kind: "cron" }] }).success,
    ).toBe(false);
    expect(
      RunnerTasksUpdate.safeParse({ sessionKey: "k", tasks: [{ ...shell, description: "x".repeat(201) }] })
        .success,
    ).toBe(false);
    expect(
      RunnerTasksUpdate.safeParse({ sessionKey: "k", tasks: [{ ...subagent, summary: "x".repeat(301) }] })
        .success,
    ).toBe(false);
  });

  it("rejects tasks.update over 50 tasks", () => {
    const tasks = Array.from({ length: 51 }, (_, i) => ({ ...shell, taskId: `b${i}` }));
    expect(RunnerTasksUpdate.safeParse({ sessionKey: "k", tasks }).success).toBe(false);
    expect(RunnerTasksUpdate.safeParse({ sessionKey: "k", tasks: tasks.slice(0, 50) }).success).toBe(true);
  });

  it("followup result is a discriminated union on ok", () => {
    roundTrip(RunnerFollowupRequest, { sessionKey: "k", originRunId: ID, taskIds: ["b1"] });
    expect(RunnerFollowupRequest.safeParse({ sessionKey: "k", originRunId: ID, taskIds: [] }).success).toBe(
      false,
    );
    roundTrip(RunnerFollowupResult, { ok: true, runId: ID, deliver: { ...DELIVER, kind: "background" } });
    roundTrip(RunnerFollowupResult, { ok: false, reason: "closed" });
    expect(RunnerFollowupResult.safeParse({ ok: false, reason: "nope" }).success).toBe(false);
    expect(RunnerFollowupResult.safeParse({ ok: true, reason: "limit" }).success).toBe(false);
  });

  it("task.stop·session.release", () => {
    roundTrip(RunnerTaskStop, { sessionKey: "k", taskId: "b1" });
    roundTrip(RunnerTaskStopResult, { ok: false });
    roundTrip(RunnerSessionRelease, { sessionKey: "k" });
  });

  it("run ack carries heldSlots", () => {
    roundTrip(RunnerRunAck, { runId: ID, admission: "dispatch", queuedPosition: 1, heldSlots: 2 });
    expect(RunnerRunAck.safeParse({ runId: ID, admission: "dispatch", heldSlots: -1 }).success).toBe(false);
  });

  it("hello keeps unknown capabilities out", () => {
    expect(RunnerCapability.safeParse("backgroundTasks").success).toBe(true);
    expect(RunnerCapability.safeParse("backgroundShells").success).toBe(false);
  });
});
