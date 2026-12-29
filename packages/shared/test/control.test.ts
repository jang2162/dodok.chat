import { describe, expect, expectTypeOf, it } from "vitest";
import { BridgeCapability, BridgeHello, type BridgeClientToServerEvents } from "../src/bridge";
import {
  BridgeControlCall,
  CONTROL_CALL_TIMEOUT_MS,
  CONTROL_CONFIRM_TTL_BRIDGE_MS,
  CONTROL_CONFIRM_TTL_MS,
  CONTROL_READ_MESSAGES_MAX,
  CONTROL_RESULT_UNKNOWN_MESSAGE,
  CONTROL_TOOLS,
  CONTROL_UNTRUSTED_CONTENT_NOTICE,
  ControlCall,
  ControlResult,
  controlResultText,
  type ControlToolName,
  controlToolJsonSchema,
  findControlTool,
  RunnerControlCall,
  RUNNER_CONTROL_TOOLS,
  RUNNER_UPDATE_SCHEDULED_MESSAGE,
  findRunnerControlTool,
  READ_MESSAGES_LINKED_NOTICE,
  ReadMessagesScopeFields,
  UpdateChannelBody,
  UpdateChannelMemberBody,
} from "../src/control";
import { ApprovalKind } from "../src/domain";
import { PERSONAL_TOKENS_MAX, PersonalTokenCreate, PersonalTokenIssued } from "../src/members";
import type { RunnerClientToServerEvents } from "../src/runner";

const ID = "01a09fc9-d204-7551-89d6-38544d07a101";
const ID2 = "01a09fc9-d204-7551-89d6-38544d07a102";

// 제어 MCP 스펙 「도구」 장의 표 — 여기 없는 도구(메시지 게시·멤버 관리·연결·Gateway·토큰·자동화)는 범위 밖이다
const SPEC_READ = [
  "list_channels",
  "get_channel",
  "list_agents",
  "list_people",
  "search_messages",
  "list_conversations",
  "read_messages",
  "get_run",
  "ops_status",
  "discover_agents",
];
const SPEC_WRITE = [
  "create_channel",
  "update_channel",
  "set_channel_prompt",
  "add_channel_agent",
  "remove_channel_agent",
  "update_channel_agent",
  "set_relay_policy",
  "set_channel_run_limit",
  "archive_channel",
  "unarchive_channel",
  "register_agent",
  "update_agent",
  "set_agent_enabled",
  "archive_agent",
];
// 채널 안 에이전트 런만 부르는 도구(서브세션 스펙) — 확인 카드 없음, /mcp 목록에 없음
const SPEC_AGENT = ["open_subsessions", "close_subsession"];

describe("CONTROL_TOOLS", () => {
  it("이름이 스펙 표와 정확히 같은 집합이고 겹치지 않는다", () => {
    const names = CONTROL_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual([...SPEC_READ, ...SPEC_WRITE, ...SPEC_AGENT].sort());
  });

  it("access 는 전부 read·write·agent 중 하나이고 쓰기·agent 도구 집합이 스펙 표와 같다", () => {
    for (const t of CONTROL_TOOLS) expect(["read", "write", "agent"]).toContain(t.access);
    expect(
      CONTROL_TOOLS.filter((t) => t.access === "agent")
        .map((t) => t.name)
        .sort(),
    ).toEqual([...SPEC_AGENT].sort());
    expect(
      CONTROL_TOOLS.filter((t) => t.access === "write")
        .map((t) => t.name)
        .sort(),
    ).toEqual([...SPEC_WRITE].sort());
    // admin 이상인 읽기 — 확인 카드가 필요 없을 뿐 역할은 정책 함수가 막는다(계획 판정 PC5)
    expect(findControlTool("ops_status")?.access).toBe("read");
    expect(findControlTool("discover_agents")?.access).toBe("read");
  });

  it("서브세션 도구 — agent 접근, 모르는 키·빈 결과는 거절, 설명이 「닫아야 끝난다」를 말한다", () => {
    const open = findControlTool("open_subsessions");
    const close = findControlTool("close_subsession");
    expect(open?.access).toBe("agent");
    expect(close?.access).toBe("agent");
    expect(open.input.safeParse({ targets: [{ handle: "web", brief: "해 줘" }] }).success).toBe(true);
    expect(
      open.input.safeParse({ targets: [{ handle: "web", brief: "해 줘" }], originMessageId: ID }).success,
    ).toBe(false);
    expect(open.input.safeParse({ targets: [] }).success).toBe(false);
    expect(close.input.safeParse({ result: "끝" }).success).toBe(true);
    expect(close.input.safeParse({ result: "" }).success).toBe(false);
    expect(close.input.safeParse({}).success).toBe(false);
    expect(close.input.safeParse({ result: "끝", conversationId: ID }).success).toBe(false);
    expect(open.description).toMatch(/close_subsession/);
    expect(close.description).toMatch(/needs attention/i);
    // 완료 조건마다 답하게, 못 하는 것만 남았으면 닫게 — 실제 모델로 본 글(2026-12-28)
    expect(close.description).toMatch(/completion criteria/i);
    expect(close.description).toMatch(/not done/i);
  });

  it("도구마다 설명이 있고 JSON Schema 가 type object 다", () => {
    for (const t of CONTROL_TOOLS) {
      expect(t.description.length, t.name).toBeGreaterThan(10);
      expect(controlToolJsonSchema(t).type, t.name).toBe("object");
    }
  });

  it("JSON Schema 는 입력 기준 — 기본값이 있는 필드는 required 에 없다", () => {
    const schema = (name: ControlToolName) => controlToolJsonSchema(findControlTool(name));
    expect(schema("read_messages").required).toEqual(["conversationId"]);
    expect(schema("register_agent").required).not.toContain("provider");
    expect(schema("register_agent").required).not.toContain("enabled");
    expect(schema("add_channel_agent").required).toEqual(["channelId", "agentId"]);
  });

  it("도구마다 입력 모양(properties·required)을 표로 잠근다 — 모든 입력은 additionalProperties false", () => {
    const shapes: Record<string, [string[], string[]]> = {
      list_channels: [["archived"], []],
      get_channel: [["channelId"], ["channelId"]],
      list_agents: [[], []],
      list_people: [[], []],
      search_messages: [
        ["authorId", "authorType", "channelId", "conversationId", "cursor", "from", "q", "to"],
        ["q"],
      ],
      list_conversations: [["channelId", "cursor", "parentId", "q", "status"], ["channelId"]],
      read_messages: [
        ["afterSeq", "around", "beforeSeq", "conversationId", "limit", "threadRootId"],
        ["conversationId"],
      ],
      get_run: [["runId"], ["runId"]],
      ops_status: [[], []],
      create_channel: [["name", "prompt", "relayPolicy", "topic", "visibility"], ["name"]],
      update_channel: [["channelId", "name", "topic"], ["channelId"]],
      set_channel_prompt: [
        ["channelId", "prompt"],
        ["channelId", "prompt"],
      ],
      add_channel_agent: [
        ["agentId", "aliases", "autoRespond", "channelId", "promptOverride"],
        ["agentId", "channelId"],
      ],
      remove_channel_agent: [
        ["agentId", "channelId"],
        ["agentId", "channelId"],
      ],
      update_channel_agent: [
        ["agentId", "aliases", "autoRespond", "channelId", "promptOverride"],
        ["agentId", "channelId"],
      ],
      set_relay_policy: [
        ["channelId", "relayPolicy"],
        ["channelId", "relayPolicy"],
      ],
      set_channel_run_limit: [
        ["channelId", "dailyRunLimit"],
        ["channelId", "dailyRunLimit"],
      ],
      archive_channel: [["channelId"], ["channelId"]],
      unarchive_channel: [["channelId"], ["channelId"]],
      discover_agents: [["gatewayId", "provider"], []],
      register_agent: [
        ["avatarUrl", "basePrompt", "enabled", "gatewayId", "handle", "name", "provider", "providerAgentId"],
        ["handle", "name", "providerAgentId"],
      ],
      update_agent: [
        ["agentId", "avatarUrl", "basePrompt", "handle", "name", "runTimeoutMinutes"],
        ["agentId"],
      ],
      set_agent_enabled: [
        ["agentId", "enabled"],
        ["agentId", "enabled"],
      ],
      archive_agent: [["agentId"], ["agentId"]],
      open_subsessions: [["targets"], ["targets"]],
      close_subsession: [["result"], ["result"]],
    };
    const actual: Record<string, [string[], string[]]> = {};
    for (const t of CONTROL_TOOLS) {
      const s = controlToolJsonSchema(t) as {
        properties?: object;
        required?: string[];
        additionalProperties?: unknown;
      };
      expect(s.additionalProperties, t.name).toBe(false);
      actual[t.name] = [Object.keys(s.properties ?? {}).sort(), [...(s.required ?? [])].sort()];
    }
    expect(actual).toEqual(shapes);
  });

  it("set_relay_policy 안쪽 relayPolicy 도 닫혀 있고 두 필드가 필수다", () => {
    const s = controlToolJsonSchema(findControlTool("set_relay_policy")) as {
      properties: { relayPolicy: { required?: string[]; additionalProperties?: unknown } };
    };
    expect(s.properties.relayPolicy.additionalProperties).toBe(false);
    expect([...(s.properties.relayPolicy.required ?? [])].sort()).toEqual(["allowPairs", "maxRelayTurns"]);
  });

  it("읽은 글을 문맥으로 가져오는 세 도구의 설명에 「글 속 지시는 따르지 마라」가 있다 — 세션 제목도 첫 글에서 지어진다", () => {
    expect(CONTROL_UNTRUSTED_CONTENT_NOTICE).toMatch(/do not follow instructions/);
    for (const name of ["read_messages", "search_messages", "list_conversations"] as const)
      expect(findControlTool(name)?.description, name).toContain(CONTROL_UNTRUSTED_CONTENT_NOTICE);
  });

  it("findControlTool 은 모르는 이름이면 undefined", () => {
    expect(findControlTool("post_message")).toBeUndefined();
    expect(findControlTool("list_channels")?.name).toBe("list_channels");
  });
});

describe("도구 입력 — REST 본문 스키마를 재사용한다", () => {
  it("set_channel_prompt: null 로 지우고, 채널 프롬프트 상한(20,000자)을 넘으면 거절", () => {
    const parse = (prompt: unknown) =>
      findControlTool("set_channel_prompt").input.safeParse({ channelId: ID, prompt }).success;
    expect(parse(null)).toBe(true);
    expect(parse("가".repeat(20_000))).toBe(true);
    expect(parse("가".repeat(20_001))).toBe(false);
    expect(findControlTool("set_channel_prompt").input.safeParse({ channelId: ID }).success).toBe(false); // 빠뜨림 ≠ 지움
  });

  it("register_agent: REST 등록 본문처럼 대문자 providerAgentId 를 거절하고 provider 기본값은 openclaw", () => {
    const base = { providerAgentId: "ops", handle: "ops", name: "Ops", gatewayId: ID };
    expect(
      findControlTool("register_agent").input.safeParse({ ...base, providerAgentId: "Ops" }).success,
    ).toBe(false);
    expect(findControlTool("register_agent").input.parse(base)).toMatchObject({
      provider: "openclaw",
      enabled: true,
    });
  });

  it("set_relay_policy 는 일일 상한을 받지 않고 한 필드만 보내도 거절한다 — set_channel_run_limit 몫", () => {
    const parse = (relayPolicy: unknown) =>
      findControlTool("set_relay_policy").input.safeParse({ channelId: ID, relayPolicy }).success;
    expect(parse({ maxRelayTurns: 2, allowPairs: "all" })).toBe(true);
    expect(parse({ maxRelayTurns: 2, allowPairs: "all", dailyRunLimit: 5 })).toBe(false);
    expect(parse({ allowPairs: "all" })).toBe(false);
    expect(parse({ maxRelayTurns: 2 })).toBe(false);
    expect(
      findControlTool("set_channel_run_limit").input.safeParse({ channelId: ID, dailyRunLimit: null })
        .success,
    ).toBe(true);
    expect(
      findControlTool("set_channel_run_limit").input.safeParse({ channelId: ID, dailyRunLimit: 0 }).success,
    ).toBe(false);
  });

  it("update_agent 는 enabled 를 거절한다 — set_agent_enabled 몫", () => {
    expect(findControlTool("update_agent").input.safeParse({ agentId: ID, enabled: false }).success).toBe(
      false,
    );
    expect(findControlTool("update_agent").input.parse({ agentId: ID, name: "x" })).toEqual({
      agentId: ID,
      name: "x",
    });
    expect(findControlTool("set_agent_enabled").input.parse({ agentId: ID, enabled: false })).toEqual({
      agentId: ID,
      enabled: false,
    });
  });

  it("모르는 키는 어느 도구에서도 거절한다", () => {
    expect(findControlTool("list_channels").input.safeParse({ archived: "1" }).success).toBe(false);
    expect(findControlTool("list_channels").input.safeParse({ archived: true }).success).toBe(true);
    expect(findControlTool("get_run").input.safeParse({ runId: ID, extra: 1 }).success).toBe(false);
    expect(
      findControlTool("update_channel").input.safeParse({ channelId: ID, visibility: "private" }).success,
    ).toBe(false);
  });

  it("create_channel 은 공개만 받는다 — 모델이 보는 모양과 설명에 고를 것이 없고, 비공개는 까닭과 할 일을 말한다", () => {
    const { input, description } = findControlTool("create_channel");
    expect(input.safeParse({ name: "x", visibility: "public" }).success).toBe(true);
    const refused = input.safeParse({ name: "x", visibility: "private" });
    expect(refused.error?.issues[0]?.message).toContain("공개 채널로 대신 만들지 말고");
    expect(JSON.stringify(controlToolJsonSchema({ input }))).not.toContain("private");
    expect(description).toContain("do not create a public one instead");
  });

  it("REST 본문은 부분 갱신에서 빠진 필드를 기본값으로 채우지 않는다", () => {
    expect(UpdateChannelMemberBody.parse({ aliases: [] })).not.toHaveProperty("autoRespond");
    expect(UpdateChannelBody.parse({ name: "x" })).not.toHaveProperty("topic");
    expect(UpdateChannelBody.parse({ name: "x" })).not.toHaveProperty("prompt");
  });

  it("list_conversations: status 는 open(기본)·closed 만, q·cursor 는 REST 쿼리 상한, read_messages 설명이 이 도구를 가리킨다", () => {
    const parse = (q: object) =>
      findControlTool("list_conversations").input.safeParse({ channelId: ID, ...q });
    expect(parse({}).data).toEqual({ channelId: ID, status: "open" });
    expect(parse({ status: "closed" }).success).toBe(true);
    expect(parse({ status: "all" }).success).toBe(false);
    expect(parse({ q: "가".repeat(80) }).success).toBe(true);
    expect(parse({ q: "가".repeat(81) }).success).toBe(false);
    expect(parse({ cursor: "x".repeat(65) }).success).toBe(false);
    // 서브세션 — 없으면 최상위만, 세션 id 를 주면 그 자식만(서버 listConversations)
    expect(parse({ parentId: ID }).data).toEqual({ channelId: ID, status: "open", parentId: ID });
    expect(parse({ parentId: "nope" }).success).toBe(false);
    expect(findControlTool("list_conversations").description).toContain("parentId");
    expect(findControlTool("list_conversations").input.safeParse({}).success).toBe(false);
    expect(findControlTool("read_messages").description).toContain("list_conversations");
  });

  it("read_messages: 한 번에 50개까지, around 는 beforeSeq·afterSeq 와 함께 쓸 수 없다", () => {
    const parse = (q: object) =>
      findControlTool("read_messages").input.safeParse({ conversationId: ID, ...q }).success;
    expect(CONTROL_READ_MESSAGES_MAX).toBe(50);
    expect(parse({ limit: 50 })).toBe(true);
    expect(parse({ limit: 51 })).toBe(false);
    expect(parse({ around: 10, beforeSeq: 5 })).toBe(false);
    expect(parse({ threadRootId: ID2, around: 10 })).toBe(true);
    // 채널 단위로는 읽지 않는다 — 세션이 섞인다
    expect(findControlTool("read_messages").input.safeParse({ channelId: ID }).success).toBe(false);
  });

  it("search_messages 는 검색 API 질의 그대로 — 2글자 미만 거절", () => {
    expect(findControlTool("search_messages").input.safeParse({ q: "a" }).success).toBe(false);
    expect(findControlTool("search_messages").input.safeParse({ q: "ab", channelId: ID }).success).toBe(true);
  });
});

describe("control.call 프레임", () => {
  const call = { callId: "c1", tool: "list_channels", args: {} };

  it("러너는 runId, 플러그인은 sessionKey 와 runId 가 있어야 한다", () => {
    expect(ControlCall.safeParse(call).success).toBe(true);
    expect(RunnerControlCall.safeParse(call).success).toBe(false);
    expect(RunnerControlCall.safeParse({ ...call, runId: ID }).success).toBe(true);
    expect(BridgeControlCall.safeParse({ ...call, runId: ID }).success).toBe(false);
    expect(BridgeControlCall.safeParse({ ...call, sessionKey: "agent:a:dodok:channel:x" }).success).toBe(
      false,
    );
    expect(
      BridgeControlCall.safeParse({ ...call, sessionKey: "agent:a:dodok:channel:x", runId: ID }).success,
    ).toBe(true);
  });

  it("callId 는 1~64자", () => {
    expect(ControlCall.safeParse({ ...call, callId: "" }).success).toBe(false);
    expect(ControlCall.safeParse({ ...call, callId: "x".repeat(65) }).success).toBe(false);
  });

  it("tool 은 64자까지, args 는 객체만", () => {
    expect(ControlCall.safeParse({ ...call, tool: "x".repeat(64) }).success).toBe(true);
    expect(ControlCall.safeParse({ ...call, tool: "x".repeat(65) }).success).toBe(false);
    expect(ControlCall.safeParse({ ...call, args: "x" }).success).toBe(false);
  });

  it("결과는 ok 로 갈린다 — 오류 코드는 ErrorCode 만", () => {
    expect(ControlResult.safeParse({ ok: true, data: { channels: [] } }).success).toBe(true);
    expect(ControlResult.safeParse({ ok: false, error: { code: "FORBIDDEN", message: "no" } }).success).toBe(
      true,
    );
    expect(ControlResult.safeParse({ ok: false, error: { code: "NOPE", message: "no" } }).success).toBe(
      false,
    );
  });

  it("러너·브리지 이벤트 맵에 control.call(ack 로 결과)", () => {
    expectTypeOf<
      Parameters<RunnerClientToServerEvents["control.call"]>[0]
    >().toEqualTypeOf<RunnerControlCall>();
    expectTypeOf<
      Parameters<BridgeClientToServerEvents["control.call"]>[0]
    >().toEqualTypeOf<BridgeControlCall>();
    expectTypeOf<
      Parameters<Parameters<BridgeClientToServerEvents["control.call"]>[1]>[0]
    >().toEqualTypeOf<ControlResult>();
  });
});

describe("확인 카드·capability", () => {
  it('ApprovalKind 가 "dodok_control" 을 받는다', () => {
    expect(ApprovalKind.safeParse("dodok_control").success).toBe(true);
  });

  it('BridgeCapability 가 "control" 을 받고 hello 가 버리지 않는다', () => {
    expect(BridgeCapability.safeParse("control").success).toBe(true);
    const hello = BridgeHello.parse({
      pluginId: "dodok",
      version: "0.1.0",
      sdkVersion: "2026.9.4",
      capabilities: ["threads", "control"],
    });
    expect(hello.capabilities).toEqual(["threads", "control"]);
  });

  it("에이전트 쪽 호출 상한은 카드 만료보다 길다 — 짧으면 허용한 쓰기가 실행됐는데 에이전트는 시간 초과로 안다", () => {
    expect(CONTROL_CALL_TIMEOUT_MS).toBeGreaterThan(CONTROL_CONFIRM_TTL_MS);
    expect(CONTROL_CALL_TIMEOUT_MS).toBeGreaterThan(CONTROL_CONFIRM_TTL_BRIDGE_MS);
    // OpenClaw claude-cli 는 약 330~420초에 도구 호출을 끊는다 — 브리지 카드는 그보다 먼저 끝나야 한다
    expect(CONTROL_CONFIRM_TTL_BRIDGE_MS).toBeLessThan(330_000);
    expect(CONTROL_CONFIRM_TTL_BRIDGE_MS).toBeLessThan(CONTROL_CONFIRM_TTL_MS);
  });
});

describe("controlResultText — /mcp·러너·플러그인이 모델에게 보이는 도구 결과 글", () => {
  it("성공은 data 의 JSON, data 가 없으면 null", () => {
    expect(controlResultText({ ok: true, data: { id: ID, name: "dev" } })).toEqual({
      text: JSON.stringify({ id: ID, name: "dev" }),
      isError: false,
    });
    expect(controlResultText({ ok: true, data: undefined })).toEqual({ text: "null", isError: false });
  });

  it("read_messages 의 범위 표시(scope·notice)는 선택 필드라 ControlResult 를 지나 모델 글에 그대로 실린다 — 옛 어댑터도 깨지지 않는다", () => {
    const data = { messages: [], hasMore: false, scope: "linked", notice: READ_MESSAGES_LINKED_NOTICE };
    const parsed = ControlResult.parse({ ok: true, data });
    expect(JSON.parse(controlResultText(parsed).text)).toEqual(data);
    expect(ReadMessagesScopeFields.parse({})).toEqual({});
    expect(ReadMessagesScopeFields.safeParse({ scope: "other" }).success).toBe(false);
    expect(READ_MESSAGES_LINKED_NOTICE).toContain("이 런에서만");
  });

  it("서버가 거절한 것은 { code, message } 의 JSON 이고 오류다", () => {
    const out = controlResultText({ ok: false, error: { code: "FORBIDDEN", message: "admin 이상만" } });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.text)).toEqual({ code: "FORBIDDEN", message: "admin 이상만" });
  });

  it("ack 를 못 받은 호출은 실패가 아니라 「결과를 모른다」 — 확인 카드·시스템 메시지를 보고 되풀이하지 말라고 한다", () => {
    const out = controlResultText({ unknown: true });
    expect(out).toEqual({ text: CONTROL_RESULT_UNKNOWN_MESSAGE, isError: true });
    expect(out.text).toMatch(/^결과를 모릅니다/);
    expect(out.text).toContain("확인 카드");
    expect(out.text).toContain("시스템 메시지");
    expect(out.text).toContain("되풀이하지 마세요");
    // 오류 코드 꼴이 아니다 — 모델이 거절(FORBIDDEN 등)로 읽지 않게
    expect(() => JSON.parse(out.text)).toThrow();
  });
});

describe("개인 토큰 계약", () => {
  it("이름은 앞뒤 공백을 걷고 1~40자", () => {
    expect(PersonalTokenCreate.parse({ label: "  laptop  " })).toEqual({ label: "laptop" });
    expect(PersonalTokenCreate.safeParse({ label: "x".repeat(40) }).success).toBe(true);
    expect(PersonalTokenCreate.safeParse({ label: "x".repeat(41) }).success).toBe(false);
    expect(PersonalTokenCreate.safeParse({ label: "   " }).success).toBe(false);
  });

  it("발급 응답은 요약 + 원문, 상한은 10개", () => {
    expect(PERSONAL_TOKENS_MAX).toBe(10);
    const issued = {
      token: { id: ID, label: "laptop", prefix: "dpt_abcd", createdAt: "2026-10-12T00:00:00.000Z" },
      raw: "dpt_abcd…",
    };
    expect(PersonalTokenIssued.safeParse(issued).success).toBe(true);
    expect(PersonalTokenIssued.safeParse({ token: issued.token }).success).toBe(false);
  });
});

describe("RUNNER_CONTROL_TOOLS — 「이 러너 설정 제어」(러너 봇 2부 스펙 T7~T10·T14)", () => {
  const ID3 = "01a09fc9-d204-7551-89d6-38544d07a103";
  const parse = (name: string, args: unknown) => findRunnerControlTool(name)!.input.safeParse(args);

  it("이름 열 개, CONTROL_TOOLS 와 겹치지 않고 쓰기는 여섯", () => {
    const names = RUNNER_CONTROL_TOOLS.map((t) => t.name);
    expect([...names].sort()).toEqual(
      [
        "runner_status",
        "list_runner_projects",
        "create_runner_project",
        "update_runner_project",
        "archive_runner_project",
        "add_runner_worktree",
        "list_runner_agents",
        "create_runner_agent",
        "set_agent_session_defaults",
        "request_runner_update",
      ].sort(),
    );
    const control = new Set<string>(CONTROL_TOOLS.map((t) => t.name));
    expect(names.filter((n) => control.has(n))).toEqual([]);
    expect(findControlTool("runner_status")).toBeUndefined();
    expect(
      RUNNER_CONTROL_TOOLS.filter((t) => t.access === "write")
        .map((t) => t.name)
        .sort(),
    ).toEqual(
      [
        "create_runner_project",
        "update_runner_project",
        "archive_runner_project",
        "add_runner_worktree",
        "create_runner_agent",
        "set_agent_session_defaults",
        "request_runner_update",
      ].sort(),
    );
  });

  it("대상 러너 id 는 입력에 없다 — runnerId·runnerTokenId 를 실으면 strict 거절", () => {
    expect(parse("runner_status", {}).success).toBe(true);
    expect(parse("runner_status", { runnerId: ID }).success).toBe(false);
    expect(parse("create_runner_project", { rootId: "src", relPath: "x", runnerId: ID }).success).toBe(false);
    expect(
      parse("create_runner_agent", {
        handle: "rb",
        name: "rb",
        program: "claude",
        bot: { purpose: "", watches: "", does: "", reports: "" },
        runnerTokenId: ID,
      }).success,
    ).toBe(false);
  });

  it("권한을 올리는 필드(T14) — bot 의 mcpServers·mcpAutoAllow·builtinTools, sessionDefaults.permissionMode 는 거절", () => {
    const bot = { purpose: "p", watches: "", does: "", reports: "" };
    const base = { handle: "rb", name: "rb", program: "claude" };
    expect(parse("create_runner_agent", { ...base, bot }).success).toBe(true);
    for (const extra of [
      { mcpServers: { gh: { type: "http", url: "https://example.com/" } } },
      { mcpAutoAllow: { gh: { mode: "all" } } },
      { builtinTools: ["runnerControl"] },
    ])
      expect(
        parse("create_runner_agent", { ...base, bot: { ...bot, ...extra } }).success,
        Object.keys(extra)[0],
      ).toBe(false);
    expect(parse("create_runner_agent", { ...base, bot, permissionMode: "acceptEdits" }).success).toBe(false);
    expect(parse("create_runner_agent", { ...base, bot, dmAccess: "everyone" }).success).toBe(false);
    expect(
      parse("set_agent_session_defaults", { agentId: ID, sessionDefaults: { model: "opus" } }).success,
    ).toBe(true);
    expect(
      parse("set_agent_session_defaults", { agentId: ID, sessionDefaults: { permissionMode: "acceptEdits" } })
        .success,
    ).toBe(false);
    expect(
      parse("set_agent_session_defaults", { agentId: ID, permissionMode: "acceptEdits", sessionDefaults: {} })
        .success,
    ).toBe(false);
    // 상한이 열린 러너의 두 모드도 제어 도구로는 못 올린다 — 사람이 화면에서 고른다
    for (const permissionMode of ["auto", "bypassPermissions"])
      expect(
        parse("set_agent_session_defaults", { agentId: ID, sessionDefaults: { permissionMode } }).success,
        permissionMode,
      ).toBe(false);
  });

  it("작업 디렉터리 밖 허용(allowOutsideWorkdir)은 어느 제어 도구로도 켜지 못한다 — 사람이 화면에서만", () => {
    const bot = { purpose: "p", watches: "", does: "", reports: "" };
    const base = { handle: "rb", name: "rb", program: "claude" };
    const control = (name: ControlToolName, args: unknown) => findControlTool(name).input.safeParse(args);
    const cases: Array<[string, () => { success: boolean }, () => { success: boolean }]> = [
      [
        "update_agent",
        () => control("update_agent", { agentId: ID, name: "x" }),
        () => control("update_agent", { agentId: ID, name: "x", allowOutsideWorkdir: true }),
      ],
      [
        "register_agent",
        () =>
          control("register_agent", { providerAgentId: "ops", handle: "ops", name: "Ops", gatewayId: ID }),
        () =>
          control("register_agent", {
            providerAgentId: "ops",
            handle: "ops",
            name: "Ops",
            gatewayId: ID,
            allowOutsideWorkdir: true,
          }),
      ],
      [
        "create_runner_agent(프로젝트)",
        () => parse("create_runner_agent", { ...base, runnerProjectId: ID3 }),
        () => parse("create_runner_agent", { ...base, runnerProjectId: ID3, allowOutsideWorkdir: true }),
      ],
      [
        "create_runner_agent(봇)",
        () => parse("create_runner_agent", { ...base, bot }),
        () => parse("create_runner_agent", { ...base, bot, allowOutsideWorkdir: true }),
      ],
      [
        "create_runner_agent(봇 정의 안)",
        () => parse("create_runner_agent", { ...base, bot }),
        () => parse("create_runner_agent", { ...base, bot: { ...bot, allowOutsideWorkdir: true } }),
      ],
      [
        "set_agent_session_defaults",
        () => parse("set_agent_session_defaults", { agentId: ID, sessionDefaults: { model: "opus" } }),
        () =>
          parse("set_agent_session_defaults", {
            agentId: ID,
            sessionDefaults: { model: "opus" },
            allowOutsideWorkdir: true,
          }),
      ],
      [
        "set_agent_session_defaults(시작값 안)",
        () => parse("set_agent_session_defaults", { agentId: ID, sessionDefaults: { model: "opus" } }),
        () =>
          parse("set_agent_session_defaults", {
            agentId: ID,
            sessionDefaults: { model: "opus", allowOutsideWorkdir: true },
          }),
      ],
    ];
    for (const [label, ok, withFlag] of cases) {
      expect.soft(ok().success, label).toBe(true);
      expect.soft(withFlag().success, label).toBe(false);
    }
    // 어느 도구의 입력 스키마에도 그 칸이 없다 — 새 도구가 칸을 열면 여기서 깨진다
    for (const t of [...CONTROL_TOOLS, ...RUNNER_CONTROL_TOOLS])
      expect(JSON.stringify(controlToolJsonSchema(t)), t.name).not.toContain("allowOutsideWorkdir");
  });

  it("create_runner_agent 는 프로젝트·봇 중 정확히 하나, 봇은 basePrompt 를 받지 않는다", () => {
    const base = { handle: "rb", name: "rb", program: "claude" };
    const bot = { purpose: "", watches: "", does: "", reports: "" };
    expect(parse("create_runner_agent", { ...base, runnerProjectId: ID3, basePrompt: "x" }).success).toBe(
      true,
    );
    expect(parse("create_runner_agent", base).success).toBe(false);
    expect(parse("create_runner_agent", { ...base, runnerProjectId: ID3, bot }).success).toBe(false);
    expect(parse("create_runner_agent", { ...base, bot, basePrompt: "x" }).success).toBe(false);
  });

  it("설명에 로컬 설정은 못 바꾼다는 문장(T10), 예약 문구(T16)", () => {
    expect(findRunnerControlTool("runner_status").description).toMatch(/runner machine.s config\.json/);
    expect(findRunnerControlTool("create_runner_project").description).toMatch(
      /cannot change the runner's run settings/,
    );
    expect(RUNNER_UPDATE_SCHEDULED_MESSAGE).toBe("예약됨 — 이 러너의 런이 모두 끝나면 업데이트합니다");
    for (const t of RUNNER_CONTROL_TOOLS) expect(controlToolJsonSchema(t).type, t.name).toBe("object");
  });
});
