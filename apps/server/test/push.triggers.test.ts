import { type Approval, type Conversation, type Message, PushPayload } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import {
  type TriggerLookups,
  targetsForApproval,
  targetsForBoardAttention,
  targetsForMessage,
  targetsForSubsessionAttention,
} from "../src/modules/push/triggers";

const CH = "0199a000-0000-7000-8000-000000000001";
/** CH 의 세션 — 채널 id 와 다르게 둬 링크·tag 가 세션을 가리키는지 보인다 */
const CONV = "0199a000-0000-7000-8000-000000000c01";
const ALICE = "0199a000-0000-7000-8000-00000000a11c";
const BOB = "0199a000-0000-7000-8000-000000000b0b";
const SAM = "0199a000-0000-7000-8000-000000005a70";
const DEV = "0199a000-0000-7000-8000-000000000de0";
const AP = "0199a000-0000-7000-8000-0000000000a9";
const GHOST = "0199a000-0000-7000-8000-00000000dead";
const DAWN = "0199a000-0000-7000-8000-00000000da00";
const MORNING = "0199a000-0000-7000-8000-000000000a0e";

const L: TriggerLookups = {
  channelName: async (id) => ({ [CH]: "프로젝트" })[id],
  userHandle: async (id) => ({ [ALICE]: "alice", [BOB]: "bob", [SAM]: "sam" })[id],
  agentHandle: async (id) => ({ [DEV]: "dev" })[id],
  automationName: async (id) => ({ [DAWN]: "새벽 배포", [MORNING]: "아침 점검" })[id],
  humanMembers: async (id) => (id === CH ? [ALICE, BOB] : []),
  // SAM 은 채널 밖 admin, ALICE 는 채널 안 member — 승인은 채널 참여와 무관하게 owner·admin 에게만
  // 누가 결정하는지는 approvals/deciders.ts 의 규칙이다 — 여기서는 그 사람들에게만 가는지를 본다
  approvalDeciders: async (a) =>
    a.kind === "dodok_control" ? (a.requestedBy === undefined ? [] : [a.requestedBy]) : [SAM, BOB],
  channelArchived: async () => false,
  dmOwner: async () => null,
  dmAgent: async () => null,
};

function msg(over: Partial<Message>): Message {
  return {
    id: "0199a000-0000-7000-8000-0000000000ff",
    channelId: CH,
    conversationId: CONV,
    seq: 1,
    kind: "normal",
    authorType: "user",
    authorId: ALICE,
    bodyMd: "",
    mentions: { users: [], agents: [] },
    attachments: [],
    interactions: [],
    reactions: [],
    createdAt: "2026-09-23T00:00:00.000Z",
    ...over,
  };
}

function approval(over: Partial<Approval>): Approval {
  return {
    id: AP,
    providerApprovalId: "plugin:x",
    kind: "plugin",
    channelId: CH,
    conversationId: CONV,
    agentId: DEV,
    title: "t",
    severity: "warning",
    allowedDecisions: ["allow-once", "deny"],
    status: "pending",
    expiresAt: "2026-09-23T00:02:00.000Z",
    createdAt: "2026-09-23T00:00:00.000Z",
    ...over,
  };
}

describe("targetsForMessage — 멘션(스펙 5.2 첫 줄)", () => {
  it("에이전트가 사람을 멘션 → 그 사람에게, 본문 없음(josa(dev) = 「가」)", async () => {
    const m = msg({
      authorType: "agent",
      authorId: DEV,
      bodyMd: `비밀 계획입니다 <@u:${ALICE}>`,
      mentions: { users: [ALICE], agents: [] },
    });
    const t = await targetsForMessage(m, L);
    expect(t).toEqual([
      {
        userId: ALICE,
        conversationId: CONV,
        payload: {
          kind: "mention",
          channelId: CH,
          title: "dodok",
          body: "@dev가 #프로젝트에서 불렀습니다",
          url: `/c/${CH}/s/${CONV}`,
          tag: `mention:${CONV}`,
        },
      },
    ]);
    expect(JSON.stringify(t)).not.toContain("비밀");
    // 계약 스키마를 통과한다(상한 포함)
    for (const x of t) expect(PushPayload.safeParse(x.payload).success).toBe(true);
  });

  it("[판정 PS7] 같은 채널의 다른 세션 멘션은 그 세션을 가리킨다 — 링크·tag·거르기 세션이 메시지의 세션", async () => {
    const OTHER_CONV = "0199a000-0000-7000-8000-000000000c02";
    const t = await targetsForMessage(
      msg({
        authorType: "agent",
        authorId: DEV,
        conversationId: OTHER_CONV,
        mentions: { users: [ALICE], agents: [] },
      }),
      L,
    );
    expect(t).toEqual([
      expect.objectContaining({
        conversationId: OTHER_CONV,
        payload: expect.objectContaining({ url: `/c/${CH}/s/${OTHER_CONV}`, tag: `mention:${OTHER_CONV}` }),
      }),
    ]);
  });

  it("[Review Focus 3] 자기 멘션은 없다, 사람이 사람을 멘션하면 있다(josa(alice) = 「가」 — 끝 묵음 e 앞 c)", async () => {
    expect(
      await targetsForMessage(
        msg({ authorType: "user", authorId: ALICE, mentions: { users: [ALICE], agents: [] } }),
        L,
      ),
    ).toEqual([]);
    const t = await targetsForMessage(
      msg({ authorType: "user", authorId: ALICE, mentions: { users: [ALICE, BOB], agents: [] } }),
      L,
    );
    expect(t.map((x) => [x.userId, x.payload.body])).toEqual([[BOB, "@alice가 #프로젝트에서 불렀습니다"]]);
  });

  it("자동화가 사람을 멘션 → 그 사람에게, 보낸 이는 「자동화 <이름>」(받침에 따라 이·가), 지운 자동화면 「자동화가」", async () => {
    const by = async (authorId: string) =>
      targetsForMessage(
        msg({ authorType: "automation", authorId, mentions: { users: [ALICE, BOB], agents: [] } }),
        L,
      );
    const dawn = await by(DAWN);
    expect(dawn.map((x) => x.userId)).toEqual([ALICE, BOB]);
    expect(dawn[0]?.payload).toEqual({
      kind: "mention",
      channelId: CH,
      title: "dodok",
      body: "자동화 새벽 배포가 #프로젝트에서 불렀습니다",
      url: `/c/${CH}/s/${CONV}`,
      tag: `mention:${CONV}`,
    });
    for (const x of dawn) expect(PushPayload.safeParse(x.payload).success).toBe(true);
    expect((await by(MORNING))[0]?.payload.body).toBe("자동화 아침 점검이 #프로젝트에서 불렀습니다");
    expect((await by(GHOST))[0]?.payload.body).toBe("자동화가 #프로젝트에서 불렀습니다");
  });

  it("받침으로 끝나는 핸들은 「이」(josa(sam) = 「이」), 받침 없는 핸들은 「가」(josa(bob) = 「가」)", async () => {
    const bySam = await targetsForMessage(
      msg({ authorType: "user", authorId: SAM, mentions: { users: [ALICE], agents: [] } }),
      L,
    );
    expect(bySam[0]?.payload.body).toBe("@sam이 #프로젝트에서 불렀습니다");
    const byBob = await targetsForMessage(
      msg({ authorType: "user", authorId: BOB, mentions: { users: [ALICE], agents: [] } }),
      L,
    );
    expect(byBob[0]?.payload.body).toBe("@bob가 #프로젝트에서 불렀습니다");
  });

  it("핸들을 못 풀면 「누군가가」, 채널 이름을 못 풀면 「채널」", async () => {
    const t = await targetsForMessage(
      msg({
        authorType: "agent",
        authorId: GHOST,
        channelId: GHOST,
        conversationId: GHOST,
        mentions: { users: [ALICE], agents: [] },
      }),
      L,
    );
    expect(t[0]?.payload.body).toBe("누군가가 #채널에서 불렀습니다");
    expect(t[0]?.payload).toMatchObject({ url: `/c/${GHOST}/s/${GHOST}`, tag: `mention:${GHOST}` });
  });

  it("에이전트 id 와 같은 사람 id 가 멘션돼도 에이전트 작성자는 자기 멘션이 아니다 — 작성자 = 사람일 때만 뺀다", async () => {
    // authorType 을 보지 않고 id 만 비교하면 이 줄이 빠진다(서로 다른 테이블의 id 는 겹치지 않지만 규칙은 사람 기준)
    const t = await targetsForMessage(
      msg({ authorType: "agent", authorId: ALICE, mentions: { users: [ALICE], agents: [] } }),
      L,
    );
    expect(t.map((x) => x.userId)).toEqual([ALICE]);
  });

  it("같은 사람이 두 번 들어 있어도 한 번만", async () => {
    const t = await targetsForMessage(
      msg({ authorType: "agent", authorId: DEV, mentions: { users: [BOB, BOB], agents: [] } }),
      L,
    );
    expect(t.map((x) => x.userId)).toEqual([BOB]);
  });

  it("에이전트만 멘션한 메시지는 없다", async () => {
    expect(await targetsForMessage(msg({ mentions: { users: [], agents: [DEV] } }), L)).toEqual([]);
  });
});

describe("targetsForMessage — 시스템 메시지(스펙 5.2 셋째 줄)", () => {
  it("릴레이 한도 시스템 메시지 → 채널의 사람 멤버 모두", async () => {
    const m = msg({
      kind: "system",
      authorType: "system",
      authorId: undefined,
      bodyMd: "@dev 와 @fin 의 대화가 상한 2 에 닿았습니다",
      systemMeta: { kind: "relay_limit" },
      mentions: { users: [], agents: [] },
    });
    const t = await targetsForMessage(m, L);
    expect(t.map((x) => [x.userId, x.payload.kind, x.payload.body, x.payload.url, x.payload.tag])).toEqual([
      [
        ALICE,
        "relay_limit",
        "#프로젝트의 에이전트 대화가 한도에 도달했습니다",
        `/c/${CH}/s/${CONV}`,
        `relay:${CONV}`,
      ],
      [
        BOB,
        "relay_limit",
        "#프로젝트의 에이전트 대화가 한도에 도달했습니다",
        `/c/${CH}/s/${CONV}`,
        `relay:${CONV}`,
      ],
    ]);
    // 거르기는 그 세션으로(채널 세션 계획 판정 PS7)
    expect(t.map((x) => x.conversationId)).toEqual([CONV, CONV]);
    expect(t[0]?.payload.title).toBe("dodok");
    expect(JSON.stringify(t)).not.toContain("상한 2");
  });

  it("다른 시스템 메시지(run_error·info·relay_denied·systemMeta 없음)는 없다 — 멘션이 있어도", async () => {
    for (const systemMeta of [
      { kind: "run_error" as const },
      { kind: "info" as const },
      { kind: "relay_denied" as const },
      undefined,
    ]) {
      const m = msg({
        kind: "system",
        authorType: "system",
        authorId: undefined,
        ...(systemMeta ? { systemMeta } : {}),
        mentions: { users: [ALICE], agents: [] },
      });
      expect(await targetsForMessage(m, L)).toEqual([]);
    }
  });
});

describe("targetsForApproval (스펙 5.2 둘째 줄)", () => {
  it("승인 요청 → 워크스페이스의 owner·admin(채널 참여와 무관), 활동 탭 url, 승인 제목·설명은 싣지 않는다", async () => {
    const t = await targetsForApproval(
      approval({ title: "rm -rf 실행", description: "비밀", detail: "기밀 세부", toolName: "Bash" }),
      L,
    );
    expect(t.map((x) => x.userId)).toEqual([SAM, BOB]);
    expect(t.map((x) => x.payload)).toEqual([
      {
        kind: "approval",
        channelId: CH,
        title: "dodok",
        body: "#프로젝트에 승인 요청이 있습니다",
        url: `/c/${CH}/s/${CONV}/activity`,
        tag: `approval:${AP}`,
      },
      expect.objectContaining({ tag: `approval:${AP}` }),
    ]);
    expect(t.map((x) => x.conversationId)).toEqual([CONV, CONV]);
    for (const x of t) expect(PushPayload.safeParse(x.payload).success).toBe(true);
    expect(JSON.stringify(t)).not.toMatch(/rm -rf|비밀|기밀|Bash/);
  });

  it("owner·admin 이 없으면 없다 — 채널의 사람 멤버에게로 새지 않는다", async () => {
    expect(await targetsForApproval(approval({}), { ...L, approvalDeciders: async () => [] })).toEqual([]);
  });

  it("확인 카드(dodok_control)는 시킨 사람 본인에게만 — owner·admin 에게 가지 않는다", async () => {
    const t = await targetsForApproval(approval({ kind: "dodok_control", requestedBy: ALICE }), L);
    expect(t.map((x) => x.userId)).toEqual([ALICE]);
    expect(t[0]?.payload).toMatchObject({ kind: "approval", tag: `approval:${AP}` });
    expect(await targetsForApproval(approval({ kind: "dodok_control" }), L)).toEqual([]);
  });
});

describe("targetsForMessage — 스레드(스펙 4.2 푸시)", () => {
  const ROOT = "0199a000-0000-7000-8000-00000000f00d";

  it("스레드 멘션 → 「스레드에서 불렀습니다」, 링크는 그 스레드, tag 는 스레드마다", async () => {
    const t = await targetsForMessage(
      msg({
        authorType: "agent",
        authorId: DEV,
        threadRootId: ROOT,
        mentions: { users: [ALICE], agents: [] },
      }),
      L,
    );
    expect(t).toEqual([
      {
        userId: ALICE,
        conversationId: CONV,
        payload: {
          kind: "mention",
          channelId: CH,
          title: "dodok",
          body: "@dev가 #프로젝트 스레드에서 불렀습니다",
          url: `/c/${CH}/s/${CONV}/t/${ROOT}`,
          tag: `mention:t:${ROOT}`,
        },
      },
    ]);
    // tag 상한 80 — 스레드 꼴이 가장 길다
    expect(`mention:t:${ROOT}`.length).toBeLessThanOrEqual(80);
    for (const x of t) expect(PushPayload.safeParse(x.payload).success).toBe(true);
  });

  it("스레드 안 relay_limit → 스레드 문구·링크", async () => {
    const t = await targetsForMessage(
      msg({
        kind: "system",
        authorType: "system",
        authorId: undefined,
        threadRootId: ROOT,
        systemMeta: { kind: "relay_limit" },
      }),
      L,
    );
    expect(t.map((x) => [x.payload.body, x.payload.url])).toEqual([
      ["#프로젝트 스레드의 에이전트 대화가 한도에 도달했습니다", `/c/${CH}/s/${CONV}/t/${ROOT}`],
      ["#프로젝트 스레드의 에이전트 대화가 한도에 도달했습니다", `/c/${CH}/s/${CONV}/t/${ROOT}`],
    ]);
    for (const x of t) expect(PushPayload.safeParse(x.payload).success).toBe(true);
  });
});

describe("targetsForSubsessionAttention (서브세션 스펙 「확인 필요와 알림」)", () => {
  const SUB = "0199a000-0000-7000-8000-000000000c02";
  const sub: Conversation = {
    id: SUB,
    channelId: CH,
    title: "@dev · 지침 검토",
    titleSource: "auto",
    createdBy: { type: "agent", id: DEV },
    createdAt: "2026-09-23T00:00:00.000Z",
    lastSeq: 1,
    subsession: {
      parentConversationId: CONV,
      originMessageId: AP,
      depth: 1,
      brief: "봐 줘",
      state: "needs_attention",
      agentIds: [DEV],
    },
  };

  it("고른 사람마다 한 번, 누르면 그 서브세션 — 제목·브리프는 싣지 않는다", async () => {
    const targets = await targetsForSubsessionAttention(sub, [ALICE, BOB, ALICE], L);
    expect(targets.map((t) => t.userId)).toEqual([ALICE, BOB]);
    expect(targets[0]).toEqual({
      userId: ALICE,
      conversationId: SUB,
      payload: {
        kind: "mention",
        channelId: CH,
        title: "dodok",
        body: "#프로젝트의 서브세션에 확인이 필요합니다",
        url: `/c/${CH}/s/${SUB}`,
        tag: `subsession:${SUB}`,
      },
    });
    expect(PushPayload.safeParse(targets[0]?.payload).success).toBe(true);
    expect(JSON.stringify(targets)).not.toContain("지침 검토");
  });
});

describe("현황판 — 맡긴 사람에게만, 제목 없이", () => {
  const ITEM = "0199a000-0000-7000-8000-00000000b0a1";
  const p = { channelId: CH, itemId: ITEM, number: 12, conversationId: CONV, userId: ALICE };

  it("번호와 채널만 싣고 누르면 그 서브세션 옆의 항목이다", async () => {
    const [t, ...rest] = await targetsForBoardAttention(p, L);
    expect(rest).toEqual([]);
    expect(t).toMatchObject({ userId: ALICE, conversationId: CONV });
    expect(PushPayload.parse(t!.payload)).toMatchObject({
      body: "#프로젝트의 현황판 12번에 확인이 필요합니다",
      url: `/c/${CH}/s/${CONV}/board/${ITEM}`,
    });
  });

  it("맡긴 사람에게는 서브세션의 알림을 겹쳐 보내지 않는다", async () => {
    const c = { id: CONV, channelId: CH } as Conversation;
    const l = { ...L, boardSponsor: async () => ALICE };
    expect((await targetsForSubsessionAttention(c, [ALICE, BOB], l)).map((t) => t.userId)).toEqual([BOB]);
    expect((await targetsForSubsessionAttention(c, [ALICE, BOB], L)).map((t) => t.userId)).toEqual([
      ALICE,
      BOB,
    ]);
  });
});
