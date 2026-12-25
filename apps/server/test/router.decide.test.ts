import type { Agent, Channel, ChannelMember, Message, Run } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import {
  computeRelayHash,
  decideRuns,
  normalizeForHash,
  type RoutingInput,
} from "../src/modules/router/decide";

const ID = (n: number) => `01a09fc9-d204-7551-89d6-38544d07a1${n.toString(16).padStart(2, "0")}`;
const NOW = "2026-09-14T09:00:00+09:00";
const WS = ID(0);
const CH = ID(1);
const USER = ID(2);
const A = ID(10);
const B = ID(11);
const C = ID(12);

const agent = (id: string, handle: string, enabled = true): Agent => ({
  id,
  workspaceId: WS,
  provider: "openclaw",
  providerAgentId: handle,
  handle,
  name: handle,
  enabled,
  createdAt: NOW,
  archivedAt: null,
  dmAccess: "admins",
  program: null,
  createdBy: null,
  runTimeoutMinutes: null,
});
const member = (memberId: string, extra: Partial<ChannelMember> = {}): ChannelMember => ({
  id: ID(20),
  channelId: CH,
  memberType: "agent",
  memberId,
  autoRespond: false,
  aliases: [],
  joinedAt: NOW,
  ...extra,
});
const channel = (relayPolicy: Partial<Channel["relayPolicy"]> = {}): Channel => ({
  id: CH,
  workspaceId: WS,
  name: "g",
  relayPolicy: { maxRelayTurns: 4, allowPairs: "all", ...relayPolicy },
  visibility: "public",
  createdBy: USER,
  createdAt: NOW,
  archivedAt: null,
  sessionPolicy: { create: "members" },
  kind: "channel",
  dmOwnerId: null,
  dmAgentId: null,
});
const userMsg = (agents: string[], bodyMd = "hi"): Message => ({
  id: ID(30),
  channelId: CH,
  conversationId: CH,
  seq: 1,
  kind: "normal",
  authorType: "user",
  authorId: USER,
  bodyMd,
  mentions: { agents, users: [] },
  attachments: [],
  interactions: [],
  reactions: [],
  createdAt: NOW,
});
const agentMsg = (author: string, agents: string[], bodyMd = "reply"): Message => ({
  id: ID(31),
  channelId: CH,
  conversationId: CH,
  seq: 2,
  kind: "normal",
  authorType: "agent",
  authorId: author,
  bodyMd,
  mentions: { agents, users: [] },
  attachments: [],
  interactions: [],
  reactions: [],
  runId: ID(40),
  createdAt: NOW,
});
const run = (agentId: string, relayDepth: number): Run => ({
  id: ID(40),
  channelId: CH,
  conversationId: CH,
  agentId,
  triggerKind: "mention",
  triggerMessageId: ID(30),
  rootMessageId: ID(30),
  relayDepth,
  sessionKey: "k",
  status: "done",
  hasCanonical: true,
  createdAt: NOW,
});
const input = (partial: Partial<RoutingInput>): RoutingInput => ({
  message: userMsg([]),
  channel: channel(),
  members: [member(A), member(B)],
  agents: [agent(A, "a"), agent(B, "b")],
  invitedAgentIds: [],
  chainHashes: new Set(),
  now: new Date(NOW),
  ...partial,
});

const automationMsg = (agents: string[], extra: Partial<Message> = {}): Message => ({
  ...userMsg(agents),
  authorType: "automation",
  authorId: ID(50),
  ...extra,
});

describe("decideRuns — 자동화 메시지(결정 6: 멘션으로만)", () => {
  it("멘션된 활성 에이전트마다 mention 런, depth 0, root = 메시지", async () => {
    const r = await decideRuns(input({ message: automationMsg([A, B]) }));
    expect(r).toEqual({
      runs: [
        { agentId: A, triggerKind: "mention", rootMessageId: ID(30), relayDepth: 0 },
        { agentId: B, triggerKind: "mention", rootMessageId: ID(30), relayDepth: 0 },
      ],
      blocked: [],
    });
  });
  it("멘션이 없으면 자동 응답 에이전트가 있어도 런 없음", async () => {
    const r = await decideRuns(
      input({ message: automationMsg([]), members: [member(A, { autoRespond: true }), member(B)] }),
    );
    expect(r).toEqual({ runs: [], blocked: [] });
  });
  it("멘션된 에이전트가 꺼졌거나 채널 밖이면 런 없음 — 자동 응답으로 넘어가지 않는다", async () => {
    const r = await decideRuns(
      input({
        message: automationMsg([A, C]),
        members: [member(A), member(B, { autoRespond: true })],
        agents: [agent(A, "a", false), agent(B, "b")],
      }),
    );
    expect(r).toEqual({ runs: [], blocked: [] });
  });
  it("멘션 일부만 활성이면 그것만, 중복은 한 번", async () => {
    const r = await decideRuns(input({ message: automationMsg([A, A, C]) }));
    expect(r.runs.map((x) => x.agentId)).toEqual([A]);
  });
  it("스레드 루트가 에이전트 글이어도 스레드 응답자로 넘어가지 않는다", async () => {
    const root = agentMsg(A, []);
    const r = await decideRuns(
      input({ message: automationMsg([], { threadRootId: root.id }), threadRoot: root }),
    );
    expect(r.runs).toEqual([]);
  });
});

describe("decideRuns — 사람 메시지", () => {
  it("멘션된 활성 에이전트마다 mention 런, depth 0, root = 메시지", async () => {
    const r = await decideRuns(input({ message: userMsg([A, B]) }));
    expect(r.blocked).toEqual([]);
    expect(r.runs).toEqual([
      { agentId: A, triggerKind: "mention", rootMessageId: ID(30), relayDepth: 0 },
      { agentId: B, triggerKind: "mention", rootMessageId: ID(30), relayDepth: 0 },
    ]);
  });
  it("보관한 에이전트는 켜져 있어도 멘션·자동 응답 대상이 아니다(계획 판정 PS2)", async () => {
    const archived = { ...agent(A, "a"), archivedAt: NOW };
    const mention = await decideRuns(input({ message: userMsg([A]), agents: [archived, agent(B, "b")] }));
    expect(mention.runs).toEqual([]);
    const auto = await decideRuns(
      input({
        message: userMsg([]),
        members: [member(A, { autoRespond: true })],
        agents: [archived],
      }),
    );
    expect(auto.runs).toEqual([]);
  });
  it("비활성·비소속 에이전트는 조용히 제외", async () => {
    const r = await decideRuns(
      input({ message: userMsg([A, B, C]), agents: [agent(A, "a", false), agent(B, "b"), agent(C, "c")] }),
    );
    expect(r.runs.map((x) => x.agentId)).toEqual([B]);
  });
  it("중복 멘션은 한 번만", async () => {
    expect((await decideRuns(input({ message: userMsg([A, A]) }))).runs).toHaveLength(1);
  });
  it("멘션 없음 → autoRespond 에이전트 1개 (joinedAt 가장 이른 것)", async () => {
    const r = await decideRuns(
      input({
        members: [
          member(A, { autoRespond: true, joinedAt: "2026-09-14T10:00:00+09:00" }),
          member(B, { autoRespond: true, joinedAt: "2026-09-14T09:00:00+09:00" }),
        ],
      }),
    );
    expect(r.runs).toEqual([
      { agentId: B, triggerKind: "auto_respond", rootMessageId: ID(30), relayDepth: 0 },
    ]);
  });
  it("멘션 없음 + autoRespond 없음 → 런 없음", async () => {
    expect((await decideRuns(input({}))).runs).toEqual([]);
  });
  it("joinedAt은 시각(오프셋 포함)으로 비교한다, 문자열 비교가 아니라", async () => {
    const r = await decideRuns(
      input({
        members: [
          member(A, { autoRespond: true, joinedAt: "2026-09-14T10:00:00+09:00" }), // 01:00Z
          member(B, { autoRespond: true, joinedAt: "2026-09-14T02:00:00Z" }), // 02:00Z
        ],
      }),
    );
    expect(r.runs).toEqual([
      { agentId: A, triggerKind: "auto_respond", rootMessageId: ID(30), relayDepth: 0 },
    ]);
  });
  it("멘션이 전부 비활성이면 autoRespond로 폴백하지 않는다", async () => {
    const r = await decideRuns(
      input({
        message: userMsg([A]),
        agents: [agent(A, "a", false), agent(B, "b")],
        members: [member(A), member(B, { autoRespond: true })],
      }),
    );
    expect(r.runs).toEqual([]);
  });
});

describe("decideRuns — 에이전트 메시지(릴레이)", () => {
  it("sourceRun이 없으면 릴레이하지 않는다", async () => {
    expect((await decideRuns(input({ message: agentMsg(A, [B]) }))).runs).toEqual([]);
  });
  it("자기 멘션 제외, depth+1, root는 sourceRun의 root, relayHash 포함", async () => {
    const r = await decideRuns(input({ message: agentMsg(A, [A, B], "B야 봐줘"), sourceRun: run(A, 0) }));
    expect(r.runs).toEqual([
      {
        agentId: B,
        triggerKind: "relay",
        rootMessageId: ID(30),
        relayDepth: 1,
        relayHash: computeRelayHash(A, B, "B야 봐줘"),
      },
    ]);
  });
  it("autoRespond는 에이전트 메시지에 적용되지 않는다", async () => {
    const r = await decideRuns(
      input({
        message: agentMsg(A, []),
        sourceRun: run(A, 0),
        members: [member(A), member(B, { autoRespond: true })],
      }),
    );
    expect(r.runs).toEqual([]);
  });
  it("pair_not_allowed", async () => {
    const r = await decideRuns(
      input({
        message: agentMsg(A, [B]),
        sourceRun: run(A, 0),
        channel: channel({ allowPairs: [{ from: B, to: A }] }),
      }),
    );
    expect(r.runs).toEqual([]);
    expect(r.blocked).toEqual([{ agentId: B, reason: "pair_not_allowed" }]);
  });
  it("max_turns: depth 4에서 5로 넘어가면 차단, 3→4는 허용", async () => {
    expect((await decideRuns(input({ message: agentMsg(A, [B]), sourceRun: run(A, 4) }))).blocked).toEqual([
      { agentId: B, reason: "max_turns" },
    ]);
    expect(
      (await decideRuns(input({ message: agentMsg(A, [B]), sourceRun: run(A, 3) }))).runs[0]?.relayDepth,
    ).toBe(4);
  });
  it("repeat: 체인에 같은 해시가 있으면 차단", async () => {
    const h = computeRelayHash(A, B, "reply");
    const r = await decideRuns(
      input({ message: agentMsg(A, [B], "reply"), sourceRun: run(A, 0), chainHashes: new Set([h]) }),
    );
    expect(r.blocked).toEqual([{ agentId: B, reason: "repeat" }]);
  });
  it("disabled: 비활성 대상은 blocked로 알린다", async () => {
    const r = await decideRuns(
      input({
        message: agentMsg(A, [B]),
        sourceRun: run(A, 0),
        agents: [agent(A, "a"), agent(B, "b", false)],
      }),
    );
    expect(r.blocked).toEqual([{ agentId: B, reason: "disabled" }]);
  });
});

const ROOT = ID(50);
/** 스레드 루트 — 작성자 종류만 바꿔 쓴다 */
const rootMsg = (authorType: "user" | "agent", authorId: string): Message => ({
  id: ROOT,
  channelId: CH,
  conversationId: CH,
  seq: 1,
  kind: "normal",
  authorType,
  authorId,
  bodyMd: "root",
  mentions: { agents: [], users: [] },
  attachments: [],
  interactions: [],
  reactions: [],
  createdAt: NOW,
});
const inThread = (m: Message): Message => ({ ...m, threadRootId: ROOT });

describe("decideRuns — 스레드 답글(스펙 2.2)", () => {
  it("사람 답글의 멘션 → 에이전트마다 그 스레드의 mention 런", async () => {
    const r = await decideRuns(
      input({ message: inThread(userMsg([A, B])), threadRoot: rootMsg("user", USER) }),
    );
    expect(r.runs).toEqual([
      { agentId: A, triggerKind: "mention", rootMessageId: ID(30), relayDepth: 0, threadRootId: ROOT },
      { agentId: B, triggerKind: "mention", rootMessageId: ID(30), relayDepth: 0, threadRootId: ROOT },
    ]);
  });
  it("멘션 없음 + 루트가 에이전트 메시지 → 그 에이전트(자동 응답 에이전트보다 먼저)", async () => {
    const r = await decideRuns(
      input({
        message: inThread(userMsg([])),
        threadRoot: rootMsg("agent", B),
        members: [member(A, { autoRespond: true }), member(B)],
      }),
    );
    expect(r.runs).toEqual([
      { agentId: B, triggerKind: "auto_respond", rootMessageId: ID(30), relayDepth: 0, threadRootId: ROOT },
    ]);
  });
  it("멘션 없음 + 루트 에이전트가 비활성·비소속 → 채널 자동 응답 에이전트", async () => {
    for (const setup of [
      {
        agents: [agent(A, "a"), agent(B, "b", false)],
        members: [member(A, { autoRespond: true }), member(B)],
      },
      { agents: [agent(A, "a"), agent(B, "b")], members: [member(A, { autoRespond: true })] },
    ]) {
      const r = await decideRuns(
        input({ message: inThread(userMsg([])), threadRoot: rootMsg("agent", B), ...setup }),
      );
      expect(r.runs).toEqual([
        { agentId: A, triggerKind: "auto_respond", rootMessageId: ID(30), relayDepth: 0, threadRootId: ROOT },
      ]);
    }
  });
  it("멘션 없음 + 사람 루트 → 채널 자동 응답 에이전트, 없으면 런 없음", async () => {
    const withAuto = await decideRuns(
      input({
        message: inThread(userMsg([])),
        threadRoot: rootMsg("user", USER),
        members: [member(A), member(B, { autoRespond: true })],
      }),
    );
    expect(withAuto.runs).toEqual([
      { agentId: B, triggerKind: "auto_respond", rootMessageId: ID(30), relayDepth: 0, threadRootId: ROOT },
    ]);
    expect(
      (await decideRuns(input({ message: inThread(userMsg([])), threadRoot: rootMsg("user", USER) }))).runs,
    ).toEqual([]);
  });
  it("멘션이 전부 비활성이면 루트 에이전트로도 폴백하지 않는다", async () => {
    const r = await decideRuns(
      input({
        message: inThread(userMsg([C])),
        threadRoot: rootMsg("agent", A),
      }),
    );
    expect(r.runs).toEqual([]);
  });
  it("에이전트 답글의 멘션은 같은 스레드의 릴레이", async () => {
    const r = await decideRuns(
      input({ message: inThread(agentMsg(A, [B], "B야")), sourceRun: { ...run(A, 0), threadRootId: ROOT } }),
    );
    expect(r.runs).toEqual([
      {
        agentId: B,
        triggerKind: "relay",
        rootMessageId: ID(30),
        relayDepth: 1,
        relayHash: computeRelayHash(A, B, "B야"),
        threadRootId: ROOT,
      },
    ]);
  });
  it("최상위 메시지의 런에는 threadRootId 가 없다", async () => {
    const r = await decideRuns(input({ message: userMsg([A]) }));
    expect(r.runs[0]).not.toHaveProperty("threadRootId");
  });
});

/** 세션에 초대한 에이전트(세션 에이전트 초대 스펙 I5·I10·I11) — G 는 채널 멤버가 아니라 그 대화에 초대됐다 */
const G = ID(13);
describe("decideRuns — 세션에 초대한 에이전트", () => {
  const invited = (partial: Partial<RoutingInput> = {}) =>
    input({
      agents: [agent(A, "a"), agent(B, "b"), agent(G, "g")],
      invitedAgentIds: [G],
      ...partial,
    });

  it("그 세션에서 초대한 에이전트를 멘션하면 mention 런", async () => {
    expect((await decideRuns(invited({ message: userMsg([G]) }))).runs).toEqual([
      { agentId: G, triggerKind: "mention", rootMessageId: ID(30), relayDepth: 0 },
    ]);
  });

  it("초대가 없는 다른 세션의 같은 멘션은 런이 없다 [Review Focus 1]", async () => {
    const r = await decideRuns(
      input({ message: userMsg([G]), agents: [agent(A, "a"), agent(B, "b"), agent(G, "g")] }),
    );
    expect(r).toEqual({ runs: [], blocked: [] });
  });

  it("초대한 에이전트의 글이 루트인 스레드에 멘션 없이 답하면 그 에이전트가 답한다(I10)", async () => {
    const r = await decideRuns(
      invited({
        message: { ...userMsg([]), threadRootId: ROOT },
        threadRoot: rootMsg("agent", G),
        members: [member(A, { autoRespond: true }), member(B)],
      }),
    );
    expect(r.runs).toEqual([
      { agentId: G, triggerKind: "auto_respond", rootMessageId: ID(30), relayDepth: 0, threadRootId: ROOT },
    ]);
  });

  it("채널 자동 응답은 초대한 에이전트로 가지 않는다(I5)", async () => {
    expect((await decideRuns(invited({ message: userMsg([]) }))).runs).toEqual([]);
    const r = await decideRuns(
      invited({ message: userMsg([]), members: [member(A, { autoRespond: true }), member(B)] }),
    );
    expect(r.runs.map((p) => p.agentId)).toEqual([A]);
  });

  it("허용 목록 채널에서 초대한 에이전트가 낀 쌍은 양방향 통과, 무관한 막힌 쌍은 여전히 pair_not_allowed [Review Focus 5]", async () => {
    const policy = channel({ allowPairs: [{ from: A, to: B }] });
    const toGuest = await decideRuns(
      invited({ message: agentMsg(A, [G]), sourceRun: run(A, 0), channel: policy }),
    );
    expect(toGuest.blocked).toEqual([]);
    expect(toGuest.runs.map((p) => [p.agentId, p.triggerKind])).toEqual([[G, "relay"]]);
    const fromGuest = await decideRuns(
      invited({ message: agentMsg(G, [A]), sourceRun: run(G, 0), channel: policy }),
    );
    expect(fromGuest.blocked).toEqual([]);
    expect(fromGuest.runs.map((p) => p.agentId)).toEqual([A]);
    const unrelated = await decideRuns(
      invited({ message: agentMsg(B, [A]), sourceRun: run(B, 0), channel: policy }),
    );
    expect(unrelated).toEqual({ runs: [], blocked: [{ agentId: A, reason: "pair_not_allowed" }] });
  });

  it("턴 한도·반복 차단은 초대한 에이전트에도 걸린다(I11)", async () => {
    const policy = channel({ allowPairs: [{ from: A, to: B }] });
    expect(
      (await decideRuns(invited({ message: agentMsg(A, [G]), sourceRun: run(A, 4), channel: policy })))
        .blocked,
    ).toEqual([{ agentId: G, reason: "max_turns" }]);
    const h = computeRelayHash(A, G, "reply");
    expect(
      (
        await decideRuns(
          invited({
            message: agentMsg(A, [G]),
            sourceRun: run(A, 0),
            channel: policy,
            chainHashes: new Set([h]),
          }),
        )
      ).blocked,
    ).toEqual([{ agentId: G, reason: "repeat" }]);
  });

  it("꺼진 초대 에이전트는 멘션해도 런이 없다", async () => {
    const r = await decideRuns(
      invited({ message: userMsg([G]), agents: [agent(A, "a"), agent(B, "b"), agent(G, "g", false)] }),
    );
    expect(r.runs).toEqual([]);
  });
});

describe("해시", () => {
  it("normalizeForHash: 토큰 제거, 공백 축약, 소문자, 앞 300자", () => {
    expect(normalizeForHash(`  Hello   <@a:${A}>  World\n\n`)).toBe("hello world");
    expect(normalizeForHash("x".repeat(400))).toHaveLength(300);
  });
  it("computeRelayHash는 64자 hex이고 방향에 따라 다르다", () => {
    expect(computeRelayHash(A, B, "t")).toMatch(/^[0-9a-f]{64}$/);
    expect(computeRelayHash(A, B, "t")).not.toBe(computeRelayHash(B, A, "t"));
  });
});

describe("decideRuns — 에이전트 명령(에이전트 명령 스펙 C2·C4·C7)", () => {
  const runnerAgent = (id: string, handle: string): Agent => ({
    ...agent(id, handle),
    provider: "runner",
    program: "claude",
  });

  it("command mention creates one command run", async () => {
    const r = await decideRuns(input({ message: userMsg([A], `<@a:${A}> /status`) }));
    expect(r).toEqual({
      runs: [
        {
          agentId: A,
          triggerKind: "command",
          rootMessageId: ID(30),
          relayDepth: 0,
          command: { name: "status", args: "" },
        },
      ],
      blocked: [],
    });
  });

  it("two mentions with slash → normal mention runs", async () => {
    const r = await decideRuns(input({ message: userMsg([A, B], `<@a:${A}> <@a:${B}> /status`) }));
    expect(r.runs.map((p) => p.triggerKind)).toEqual(["mention", "mention"]);
    expect(r.notice).toBeUndefined();
  });

  it("첨부가 있으면 명령이 아니다", async () => {
    const msg = { ...userMsg([A], `<@a:${A}> /status`), attachments: [{ id: ID(60) }] } as unknown as Message;
    expect((await decideRuns(input({ message: msg }))).runs[0]?.triggerKind).toBe("mention");
  });

  it("blocked command → no run + system line text", async () => {
    const r = await decideRuns(input({ message: userMsg([A], `<@a:${A}> /restart`) }));
    expect(r).toEqual({
      runs: [],
      blocked: [],
      notice: { agentId: A, text: "dodok에서 사용할 수 없는 명령입니다" },
    });
    const runner = await decideRuns(
      input({ message: userMsg([A], `<@a:${A}> /model opus`), agents: [runnerAgent(A, "a"), agent(B, "b")] }),
    );
    expect(runner.notice).toEqual({ agentId: A, text: "모델은 입력칸 아래에서 변경하세요" });
  });

  it("러너 내장은 허용 목록 — 막는 내장·목록 밖 이름은 막고, 사람 명령·스킬 별칭은 넘긴다", async () => {
    const agents = [runnerAgent(A, "a"), agent(B, "b")];
    const aliases = new Set(["my-skill"]);
    const decide = async (name: string, commandSkillAliases?: ReadonlySet<string>) =>
      decideRuns(
        input({
          message: userMsg([A], `<@a:${A}> /${name}`),
          agents,
          ...(commandSkillAliases === undefined ? {} : { commandSkillAliases }),
        }),
      );
    for (const name of ["insights", "heapdump", "recap", "nope"]) {
      expect(await decide(name, aliases)).toEqual({
        runs: [],
        blocked: [],
        notice: { agentId: A, text: "dodok에서 사용할 수 없는 명령입니다" },
      });
    }
    // 별칭 목록을 몰라도 막는 내장
    expect((await decide("insights")).notice?.text).toBe("dodok에서 사용할 수 없는 명령입니다");
    for (const name of ["compact", "context", "user:x", "my-skill"]) {
      expect((await decide(name, aliases)).runs.map((p) => p.command?.name)).toEqual([name]);
    }
  });

  it("인자에 멘션이 있으면 명령이 아니다 — 멘션 모두가 런을 받는다", async () => {
    const r = await decideRuns(input({ message: userMsg([A, B], `<@a:${A}> /compact <@a:${B}>`) }));
    expect(r.runs.map((p) => [p.agentId, p.triggerKind])).toEqual([
      [A, "mention"],
      [B, "mention"],
    ]);
    expect(r.notice).toBeUndefined();
  });

  it("old runner without commands capability → C7 line", async () => {
    const r = await decideRuns(
      input({
        message: userMsg([A], `<@a:${A}> /compact`),
        agents: [runnerAgent(A, "a"), agent(B, "b")],
        supportsCommands: async () => false,
      }),
    );
    expect(r).toEqual({
      runs: [],
      blocked: [],
      notice: { agentId: A, text: "명령을 지원하지 않는 에이전트입니다. 러너나 플러그인을 업데이트하세요." },
    });
  });

  it("@dev /stop → use_stop line", async () => {
    const r = await decideRuns(input({ message: userMsg([A], `<@a:${A}> /stop`) }));
    expect(r.notice).toEqual({ agentId: A, text: "중지하려면 `/stop`만 입력하세요" });
    expect(r.runs).toEqual([]);
  });

  it("1:1 에이전트 DM 은 맨 앞 /이름", async () => {
    const dm = { ...channel(), kind: "dm" as const, dmOwnerId: USER, dmAgentId: A };
    const r = await decideRuns(
      input({
        channel: dm,
        members: [member(A, { autoRespond: true })],
        agents: [agent(A, "a")],
        message: userMsg([], "/think high"),
      }),
    );
    expect(r.runs).toEqual([
      {
        agentId: A,
        triggerKind: "command",
        rootMessageId: ID(30),
        relayDepth: 0,
        command: { name: "think", args: "high" },
      },
    ]);
    // 일반 채널의 맨 앞 /status 는 평범한 글(자동 응답)
    const plain = await decideRuns(
      input({ message: userMsg([], "/status"), members: [member(A, { autoRespond: true })] }),
    );
    expect(plain.runs[0]?.triggerKind).toBe("auto_respond");
  });

  it("relay from command run is suppressed", async () => {
    const source = { ...run(A, 0), triggerKind: "command" as const };
    const r = await decideRuns(input({ message: agentMsg(A, [B], `<@a:${B}> 봐 줘`), sourceRun: source }));
    expect(r).toEqual({ runs: [], blocked: [] });
    // 대조 — 멘션 런의 답은 릴레이한다
    expect(
      (await decideRuns(input({ message: agentMsg(A, [B], `<@a:${B}> 봐 줘`), sourceRun: run(A, 0) }))).runs,
    ).toHaveLength(1);
  });
});
