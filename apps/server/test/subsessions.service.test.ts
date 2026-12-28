/**
 * 서브세션 서비스(서브세션 스펙 「열기」·「닫기와 결과」·「부모 세션이 닫히거나」·「확인 필요와 알림」) — 실제 라우터·관문·오케스트레이터·위임
 * 서비스를 묶은 createServices 위에서 FakeAdapter 로 런을 돌린다
 */
import { one } from "../src/db/client";
import { mapAsync } from "../src/async";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { type Agent, type Conversation, type Message, parseDodokSessionKey, type Run } from "@dodok/shared";
import { and, asc, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdapterRegistry } from "../src/adapters/registry";
import {
  agents,
  channels,
  conversations as conversationsTable,
  memberships,
  messages,
  runs as runsTable,
  users,
} from "../src/db/schema";
import { HttpError } from "../src/http/errors";
import type { Logger } from "../src/logger";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import { insertInvite, invitedAgentIds } from "../src/modules/conversations/invited-agents";
import {
  hideClosedConversations,
  hideConversation,
  PARENT_CLOSED_RESULT,
  setConversationClosed,
} from "../src/modules/conversations/service";
import { getConversation } from "../src/modules/conversations/store";
import { getDelegation, listMembers } from "../src/modules/delegations/store";
import { createUserMessage, getMessage } from "../src/modules/messages/service";
import { CLOSING_NOTICE } from "../src/modules/ops/budget";
import { patchOpsSettings } from "../src/modules/ops/settings";
import { getRun, getRunRequestedBy, insertRun, toRunState, updateRun } from "../src/modules/runs/store";
import {
  descendantsOf,
  finalizeClose,
  hydrateSubsession,
  insertSubsession,
  reserveClose,
} from "../src/modules/subsessions/store";
import { watchBackgroundWork } from "../src/modules/subsessions/working";
import { ServerBus } from "../src/realtime/bus";
import { createServices, type Services, type ServicesDeps } from "../src/wiring";
import { newTestDb, quiet } from "./helpers/db";
import { FAKE_GATEWAY_ID, insertGateway } from "./helpers/gateways";
import { seedConversation, seedWorkspace } from "./helpers/seed";

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function boot(opts: Pick<ServicesDeps, "subsessionTimings"> = {}) {
  const db = await newTestDb();
  const bus = new ServerBus();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() };
  const { workspaceId, userId } = await seedWorkspace(db, { userHandle: "jang" });
  await db.insert(memberships).values({ id: uuid(), workspaceId, userId, role: "owner" });
  await insertGateway(db, workspaceId);
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "guide" });
  const member = async (handle: string): Promise<Agent> => {
    const agent = await createAgent(db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId,
      providerAgentId: handle,
      handle,
      name: handle.toUpperCase(),
    });
    await addMember(db, channel.id, { memberType: "agent", memberId: agent.id }, logger);
    return agent;
  };
  const dev = await member("dev");
  const fin = await member("fin");
  const ops = await member("ops");
  const adapter = new FakeAdapter();
  const services: Services = await createServices({
    db,
    bus,
    logger: logger as unknown as Logger,
    registry: createAdapterRegistry([adapter]),
    workspaceId,
    ...opts,
  });
  stops.push(async () => {
    services.subsessions.stop();
    services.delegations.stop();
    await services.orchestrator.stop();
  });
  const main = await seedConversation(db, channel.id, { createdBy: userId, title: "지침 갱신" });
  const attention: { conversationId: string; userIds: string[] }[] = [];
  bus.on("subsession.attention", ({ conversation, userIds }) =>
    attention.push({ conversationId: conversation.id, userIds }),
  );
  const byId = new Map([dev, fin, ops].map((a) => [a.id, a]));
  const runsOf = async (agent: Agent, conversationId?: string): Promise<Run[]> =>
    mapAsync(
      await db
        .select({ id: runsTable.id })
        .from(runsTable)
        .where(
          and(
            eq(runsTable.agentId, agent.id),
            conversationId === undefined ? undefined : eq(runsTable.conversationId, conversationId),
          ),
        )
        .orderBy(asc(runsTable.createdAt), asc(runsTable.id)),
      async (r) => (await getRun(db, r.id)) as Run,
    );
  const latest = async (agent: Agent, conversationId?: string) =>
    (await runsOf(agent, conversationId)).at(-1) as Run;
  const settle = () => quiet(db);
  let n = 0;
  /** 그 런이 정본 하나를 낸다(final 이면 끝난다) */
  const reply = async (run: Run, text: string, opts: { final?: boolean } = {}) => {
    const agent = byId.get(run.agentId) as Agent;
    await services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await services.orchestrator.onCanonical(
      {
        outboundId: `out-s-${++n}`,
        conversationId: run.conversationId,
        agentId: agent.providerAgentId,
        sessionKey: run.sessionKey,
        runId: run.id,
        text,
        attachmentIds: [],
        ts: new Date().toISOString(),
      },
      "openclaw",
      FAKE_GATEWAY_ID,
    );
    if (opts.final !== false) await services.orchestrator.signal(run.id, { kind: "gateway_final" });
    await settle();
  };
  /** 런 하나를 끝낸다(정본 없이) */
  const finish = async (run: Run) => {
    await services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await services.orchestrator.signal(run.id, { kind: "gateway_final" });
    await settle();
  };
  const human = async (conversationId: string, bodyMd: string) => {
    const message = await createUserMessage(db, bus, {
      conversationId,
      authorId: userId,
      bodyMd,
      clientMsgId: `h-${++n}`,
    });
    await services.router.routeMessage(message);
    await settle();
    return message;
  };
  /** 사람이 @dev 를 불러 본 세션에 dev 의 런 RA 를 세운다 */
  const delegatorRun = async () => {
    await human(main, "@dev 지침을 프로젝트마다 검토시켜 줘");
    return latest(dev, main);
  };
  const conv = async (id: string) => hydrateSubsession(db, (await getConversation(db, id)) as Conversation);
  const systemTexts = async (conversationId: string) =>
    (
      await db
        .select({ bodyMd: messages.bodyMd })
        .from(messages)
        .where(and(eq(messages.conversationId, conversationId), eq(messages.kind, "system")))
    ).map((m) => m.bodyMd);
  return {
    db,
    bus,
    workspaceId,
    userId,
    channel,
    dev,
    fin,
    ops,
    adapter,
    services,
    main,
    attention,
    runsOf,
    latest,
    settle,
    reply,
    finish,
    human,
    delegatorRun,
    conv,
    systemTexts,
  };
}

/** 실패를 주입하는 대상의 제목 */
const FAILING_TITLE = "실패할 칸";

/** 대상 셋(fin·가운데 qa·ops) — 가운데 qa 의 제목만 「실패할 칸」이다 */
const threeTargets = async (t: Awaited<ReturnType<typeof boot>>) => {
  const qa = await createAgent(t.db, {
    gatewayId: FAKE_GATEWAY_ID,
    workspaceId: t.workspaceId,
    providerAgentId: "qa",
    handle: "qa",
    name: "QA",
  });
  await addMember(t.db, t.channel.id, { memberType: "agent", memberId: qa.id }, { warn: vi.fn() });
  return {
    qa,
    targets: [
      { handle: "fin", brief: "oxc 를 봐 줘" },
      { handle: "qa", brief: "시험을 봐 줘", title: FAILING_TITLE },
      { handle: "ops", brief: "orca 를 봐 줘" },
    ],
  };
};

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return err.body.code;
    throw err;
  }
  return "OK";
};

describe("openByAgent", () => {
  it("opens one subsession per valid target, blocks the archived one, and starts brief runs at depth 0", async () => {
    const t = await boot();
    const archived = await createAgent(t.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: t.workspaceId,
      providerAgentId: "old",
      handle: "old",
      name: "OLD",
    });
    await addMember(t.db, t.channel.id, { memberType: "agent", memberId: archived.id }, { warn: vi.fn() });
    await t.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, archived.id));
    const ra = await t.delegatorRun();

    const result = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [
        { handle: "fin", brief: "oxc 지침을 검토해 줘", title: "oxc 검토" },
        { agentId: t.ops.id, brief: "orca 바꿈\n충돌을 확인해 줘" },
        { handle: "old", brief: "쓰지 않는다" },
      ],
    });
    await t.settle();

    expect(result.subsessions.map((s) => s.handle)).toEqual(["fin", "ops"]);
    expect(result.blocked).toEqual([{ agentId: archived.id, handle: "old", reason: "disabled" }]);
    const [finSub, opsSub] = await mapAsync(result.subsessions, async (s) => t.conv(s.conversationId));
    expect(finSub?.title).toBe("oxc 검토");
    expect(opsSub?.title).toBe("@ops · orca 바꿈 충돌을 확인해 줘");
    expect(finSub?.subsession).toMatchObject({
      parentConversationId: t.main,
      originMessageId: result.anchorMessageId,
      depth: 1,
      brief: "oxc 지침을 검토해 줘",
      state: "open",
    });
    expect(new Set(finSub?.subsession?.agentIds)).toEqual(new Set([t.fin.id, t.dev.id]));

    // 앵커 글 — 위임자 이름, 그 런의 글, 멘션 토큰 없음
    const anchor = await getMessage(t.db, result.anchorMessageId);
    expect(anchor).toMatchObject({
      authorType: "agent",
      authorId: t.dev.id,
      runId: ra.id,
      conversationId: t.main,
    });
    expect(anchor?.mentions).toEqual({ agents: [], users: [] });
    expect(anchor?.bodyMd).toContain("서브세션 2개로 맡김");

    // 브리프 런 — 서브세션마다 하나, 깊이 0, 루트는 브리프 글, 세션 키의 대화는 그 서브세션
    for (const [agent, sub] of [
      [t.fin, finSub],
      [t.ops, opsSub],
    ] as const) {
      const runs = await t.runsOf(agent, sub?.id);
      expect(runs).toHaveLength(1);
      const brief = await getMessage(t.db, runs[0]?.rootMessageId ?? "");
      expect(brief).toMatchObject({ conversationId: sub?.id, authorType: "agent", authorId: t.dev.id });
      expect(brief?.runId).toBeUndefined();
      expect(brief?.mentions.agents).toEqual([agent.id]);
      expect(runs[0]).toMatchObject({ relayDepth: 0, triggerKind: "mention" });
      expect(await getRunRequestedBy(t.db, runs[0]?.id ?? "")).toBe(t.userId);
      expect(parseDodokSessionKey(runs[0]?.sessionKey ?? "")?.conversationId).toBe(sub?.id);
    }
    // 본 세션에는 런이 더 서지 않는다(브리프는 라우터를 거치지 않는다)
    expect(await t.runsOf(t.fin, t.main)).toHaveLength(0);
    expect(await t.runsOf(t.ops, t.main)).toHaveLength(0);

    // 모아 받기 위임 — 구성원은 서브세션 둘 + 막힌 칸 하나
    const members = await listMembers(t.db, result.anchorMessageId);
    expect(members.map((m) => [m.subsessionId, m.blockedReason])).toEqual([
      [finSub?.id, null],
      [opsSub?.id, null],
      [null, "disabled"],
    ]);
  });

  it("an agent invited only to the parent session is invited to its subsession too", async () => {
    const t = await boot();
    const guest = await createAgent(t.db, {
      gatewayId: FAKE_GATEWAY_ID,
      workspaceId: t.workspaceId,
      providerAgentId: "guest",
      handle: "guest",
      name: "GUEST",
    });
    await insertInvite(t.db, { conversationId: t.main, agentId: guest.id, invitedBy: t.userId });
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "guest", brief: "봐 줘" }],
    });
    const sub = opened.subsessions[0]?.conversationId as string;
    expect(await invitedAgentIds(t.db, sub)).toEqual([guest.id]);
    // 그 서브세션 안에서 멘션으로 다시 부를 수 있다
    await t.human(sub, "@guest 하나 더");
    expect(
      await t.db
        .select({ id: runsTable.id })
        .from(runsTable)
        .where(and(eq(runsTable.agentId, guest.id), eq(runsTable.conversationId, sub))),
    ).toHaveLength(2);
  });

  it("rejects a third level, a run without a requester, and the delegator itself", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    const sub = opened.subsessions[0]?.conversationId as string;
    const level2 = await t.services.subsessions.openByAgent({
      run: await t.latest(t.fin, sub),
      targets: [{ handle: "ops", brief: "더 나눠서" }],
    });
    const grand = level2.subsessions[0]?.conversationId as string;
    expect((await t.conv(grand)).subsession?.depth).toBe(2);
    await t.settle();
    expect(
      await codeOf(
        t.services.subsessions.openByAgent({
          run: await t.latest(t.ops, grand),
          targets: [{ handle: "dev", brief: "셋째 단" }],
        }),
      ),
    ).toBe("VALIDATION");

    const unattended = await insertRun(t.db, {
      channelId: t.channel.id,
      conversationId: t.main,
      agentId: t.dev.id,
      triggerKind: "mention",
      rootMessageId: uuid(),
      relayDepth: 0,
      sessionKey: "k:nobody",
      createdAt: new Date(),
    });
    expect(
      await codeOf(
        t.services.subsessions.openByAgent({ run: unattended, targets: [{ handle: "fin", brief: "x" }] }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await codeOf(t.services.subsessions.openByAgent({ run: ra, targets: [{ handle: "dev", brief: "x" }] })),
    ).toBe("VALIDATION");
  });

  it("a run at the channel's relay turn limit cannot open subsessions, one below it can", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    await t.db
      .update(channels)
      .set({ relayPolicy: { maxRelayTurns: 2, allowPairs: "all" } })
      .where(eq(channels.id, t.channel.id));
    // 위임자가 깨어난 깊이를 흉내 낸다 — 정리 런은 위임자 런 깊이 + 1 이다
    const atDepth = async (relayDepth: number) => {
      await t.db.update(runsTable).set({ relayDepth }).where(eq(runsTable.id, ra.id));
      return (await getRun(t.db, ra.id)) as Run;
    };
    const err = await t.services.subsessions
      .openByAgent({ run: await atDepth(2), targets: [{ handle: "fin", brief: "봐 줘" }] })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).body).toMatchObject({
      code: "CONFLICT",
      message: "릴레이 턴 한도에 도달해 이 실행에서는 서브세션을 더 열 수 없습니다",
    });
    expect(await t.runsOf(t.fin)).toHaveLength(0);

    const opened = await t.services.subsessions.openByAgent({
      run: await atDepth(1),
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    expect(opened.subsessions).toHaveLength(1);
    // 서브세션 안의 브리프 런은 깊이 0 부터 다시 센다
    expect((await t.latest(t.fin, opened.subsessions[0]?.conversationId)).relayDepth).toBe(0);
  });

  it("a brief run blocked by the gate leaves the subsession open and needing attention right away", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    // 오늘 런 수 = 지금 런 수 — 다음 런부터 막힌다
    const count = (await t.db.select({ id: runsTable.id }).from(runsTable)).length;
    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: count });
    const result = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    const sub = result.subsessions[0]?.conversationId as string;
    expect(result.blocked).toEqual([
      { agentId: t.fin.id, handle: "fin", reason: "run_limit", conversationId: sub },
    ]);
    expect(await t.runsOf(t.fin)).toHaveLength(0);
    expect((await t.conv(sub)).subsession?.state).toBe("needs_attention");
    expect(t.attention).toEqual([{ conversationId: sub, userIds: [t.userId] }]);
    // 그 서브세션은 위임의 구성원이다 — 사람이 닫거나 정리할 때까지 기다린다
    expect((await listMembers(t.db, result.anchorMessageId)).map((m) => m.subsessionId)).toEqual([sub]);
  });

  it("a target that fails before its subsession exists is blocked open_failed and the others still open", async () => {
    const t = await boot();
    const { qa, targets } = await threeTargets(t);
    const ra = await t.delegatorRun();
    // 서브세션 행을 넣는 트랜잭션이 qa 칸에서만 던진다 — 트랜잭션이 되돌려져 그 행은 남지 않는다
    const realTx = t.db.tx.bind(t.db);
    vi.spyOn(t.db, "tx").mockImplementation(((fn: (tx: unknown) => Promise<unknown>) =>
      realTx(async (tx) => {
        const out = await fn(tx);
        if ((out as Conversation | undefined)?.title === FAILING_TITLE) throw new Error("boom");
        return out;
      })) as never);

    const result = await t.services.subsessions.openByAgent({ run: ra, targets });
    await t.settle();

    expect(result.subsessions.map((s) => s.handle)).toEqual(["fin", "ops"]);
    expect(result.blocked).toEqual([{ agentId: qa.id, handle: "qa", reason: "open_failed" }]);
    expect(
      await t.db.select().from(conversationsTable).where(eq(conversationsTable.title, FAILING_TITLE)),
    ).toHaveLength(0);
    // 나머지 둘은 브리프 런이 섰다
    for (const s of result.subsessions)
      expect(await t.runsOf(s.handle === "fin" ? t.fin : t.ops, s.conversationId)).toHaveLength(1);
    // 위임은 열린다 — 서브세션 칸 둘 + 막힌 칸 하나
    const [finSub, opsSub] = result.subsessions.map((s) => s.conversationId);
    expect(
      (await listMembers(t.db, result.anchorMessageId)).map((m) => [m.subsessionId, m.blockedReason]),
    ).toEqual([
      [finSub, null],
      [opsSub, null],
      [null, "open_failed"],
    ]);
    expect((await getDelegation(t.db, result.anchorMessageId))?.status).toBe("gathering");
    expect(t.attention).toEqual([]);

    // 나머지가 닫히면 위임자가 깨어나고, 결과 본문의 막힌 칸이 못 연 사실을 알린다
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: finSub as string });
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: opsSub as string });
    await t.settle();
    const delegation = await getDelegation(t.db, result.anchorMessageId);
    expect(delegation?.status).toBe("summarizing");
    expect(delegation?.resultText).toContain("- @qa · 막힘 — 서브세션을 열지 못함");
  });

  it("a target that fails after its subsession exists is opened, blocked open_failed with its id, and needs attention", async () => {
    const t = await boot();
    const { qa, targets } = await threeTargets(t);
    const ra = await t.delegatorRun();
    // 서브세션 행이 들어간 뒤(conversation.created)에 qa 칸에서만 던진다 — 브리프 글이 서지 않는다
    t.bus.on("conversation.created", ({ conversation }) => {
      if (conversation.title === FAILING_TITLE) throw new Error("boom");
    });

    const result = await t.services.subsessions.openByAgent({ run: ra, targets });
    await t.settle();

    expect(result.subsessions.map((s) => s.handle)).toEqual(["fin", "qa", "ops"]);
    const [finSub, qaSub, opsSub] = result.subsessions.map((s) => s.conversationId);
    expect(result.blocked).toEqual([
      { agentId: qa.id, handle: "qa", reason: "open_failed", conversationId: qaSub },
    ]);
    expect(await t.runsOf(qa)).toHaveLength(0);
    expect(await t.runsOf(t.fin, finSub)).toHaveLength(1);
    expect(await t.runsOf(t.ops, opsSub)).toHaveLength(1);
    // 위임은 열린다 — 서브세션 칸 셋(qa 의 서브세션도 구성원이다)
    expect(
      (await listMembers(t.db, result.anchorMessageId)).map((m) => [m.subsessionId, m.blockedReason]),
    ).toEqual([
      [finSub, null],
      [qaSub, null],
      [opsSub, null],
    ]);
    expect((await getDelegation(t.db, result.anchorMessageId))?.status).toBe("gathering");
    // 그 서브세션은 곧바로 「확인 필요」
    expect((await t.conv(qaSub as string)).subsession?.state).toBe("needs_attention");
    expect(t.attention).toEqual([{ conversationId: qaSub, userIds: [t.userId] }]);
  });
});

describe("closing", () => {
  it("close is reserved until the calling run ends", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    await t.reply(ra, "맡겼어요", { final: false });
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    await t.finish(ra);
    const sub = opened.subsessions[0]?.conversationId as string;
    const rb = await t.latest(t.fin, sub);
    await t.services.orchestrator.signal(rb.id, { kind: "gateway_started" });

    expect(await t.services.subsessions.reserveCloseByRun({ run: rb, result: "oxc 는 그대로 둔다" })).toEqual(
      {
        closing: true,
        conversationId: sub,
        openDescendants: 0,
      },
    );
    expect((await t.conv(sub)).subsession?.state).toBe("closing");
    expect((await t.conv(sub)).closedAt).toBeUndefined();

    // 그 사이 사람 글은 받되 새 런은 서지 않는다
    await t.human(sub, "@fin 하나 더 봐 줘");
    expect(await t.runsOf(t.fin, sub)).toHaveLength(1);
    expect(await t.systemTexts(sub)).toContain(CLOSING_NOTICE);

    // 같은 런의 마지막 답이 저장되고, 런이 끝난 뒤에 닫힌다
    await t.reply(rb, "검토 끝 — 바꿀 것 없음");
    const last = await t.db
      .select({ bodyMd: messages.bodyMd })
      .from(messages)
      .where(and(eq(messages.runId, rb.id), eq(messages.kind, "normal")));
    expect(last.map((m) => m.bodyMd)).toEqual(["검토 끝 — 바꿀 것 없음"]);
    const closed = await t.conv(sub);
    expect(closed.closedAt).toBeDefined();
    expect(closed.subsession).toMatchObject({ state: "closed", resultText: "oxc 는 그대로 둔다" });
    // 위임의 유일한 구성원이 닫혔다 — 위임자가 본 세션에서 한 번 깨어난다
    const devRuns = await t.runsOf(t.dev, t.main);
    expect(devRuns.map((r) => r.triggerKind)).toEqual(["mention", "gather"]);
    expect(t.adapter.calls.send.find((d) => d.runId === devRuns[1]?.id)?.message.text).toContain(
      "oxc 는 그대로 둔다",
    );
    // 닫기 예약 중 두 번째 호출은 CONFLICT
    expect(
      await codeOf(
        Promise.resolve().then(async () =>
          t.services.subsessions.reserveCloseByRun({ run: rb, result: "x" }),
        ),
      ),
    ).toBe("CONFLICT");
  });

  it("close_subsession outside a subsession is VALIDATION", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    expect(
      await codeOf(
        Promise.resolve().then(async () =>
          t.services.subsessions.reserveCloseByRun({ run: ra, result: "x" }),
        ),
      ),
    ).toBe("VALIDATION");
  });

  it("notifies once on entering needs_attention, and again after a new run leaves it", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    const sub = opened.subsessions[0]?.conversationId as string;
    expect((await t.conv(sub)).subsession?.state).toBe("open");
    const rb = await t.latest(t.fin, sub);
    await t.reply(rb, "질문이 있어요 — 이 절은 바꿈으로 둘까요?");
    expect((await t.conv(sub)).subsession?.state).toBe("needs_attention");
    expect(t.attention).toEqual([{ conversationId: sub, userIds: [t.userId] }]);
    // 같은 종료가 다시 와도 다시 알리지 않는다
    await t.services.subsessions.onRunState(toRunState((await getRun(t.db, rb.id)) as Run));
    expect(t.attention).toHaveLength(1);
    // 사람이 답해 새 런이 서면 벗어나고, 그 런이 또 닫지 않고 끝나면 다시 알린다
    await t.human(sub, "@fin 바꿈으로 둬");
    expect((await t.conv(sub)).subsession?.state).toBe("open");
    await t.reply(await t.latest(t.fin, sub), "알겠어요");
    expect(t.attention).toHaveLength(2);
    expect(t.attention[1]).toEqual({ conversationId: sub, userIds: [t.userId] });
  });

  it("a follow-up run of a background task leaves needs_attention too — the anchor updates and the next idle end notifies again", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "시험을 돌려 줘" }],
    });
    const sub = opened.subsessions[0]?.conversationId as string;
    const rb = await t.latest(t.fin, sub);
    await t.reply(rb, "시험을 뒤에서 돌리고 있어요");
    expect(t.attention).toHaveLength(1);
    const states: (string | undefined)[] = [];
    t.bus.on("conversation.updated", ({ conversation }) => {
      if (conversation.id === sub) states.push(conversation.subsession?.state);
    });
    // 추가 응답 런은 queued 를 거치지 않고 곧바로 streaming 이다
    const followup = await t.services.orchestrator.adoptRun(
      {
        agentId: rb.agentId,
        triggerKind: "background",
        rootMessageId: rb.rootMessageId,
        relayDepth: rb.relayDepth,
        channelId: rb.channelId,
        conversationId: sub,
      },
      {
        message: (await getMessage(t.db, rb.rootMessageId)) as Message,
        requestedBy: null,
        backgroundOriginRunId: rb.id,
        threadRootId: rb.triggerMessageId as string,
        sessionKey: rb.sessionKey,
        connectionId: FAKE_GATEWAY_ID,
      },
    );
    await t.settle();
    expect(states).toEqual(["open"]);
    await t.services.orchestrator.signal(followup.id, { kind: "gateway_final" });
    await t.services.orchestrator.signal(followup.id, { kind: "canonical_received" });
    await t.settle();
    expect(t.attention).toHaveLength(2);
  });

  it("reopening a subsession clears the notified mark so a later idle end notifies again", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    const sub = opened.subsessions[0]?.conversationId as string;
    const rb = await t.latest(t.fin, sub);
    await t.reply(rb, "질문이 있어요");
    expect(t.attention).toHaveLength(1);
    const deps = {
      db: t.db,
      bus: t.bus,
      runs: t.services.orchestrator,
      subsessions: t.services.subsessions.closeHooks,
    };
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: sub });
    await setConversationClosed(deps, { conversationId: sub, byUserId: t.userId, closed: false });
    const notified = async () =>
      (
        await one(
          t.db
            .select({ at: conversationsTable.attentionNotifiedAt })
            .from(conversationsTable)
            .where(eq(conversationsTable.id, sub)),
        )
      )?.at;
    expect(await notified()).toBeNull();
    // 다시 연 뒤 런 없이 끝남을 다시 재도(늦게 온 종료) 알림이 간다 — 앞 알림 표시가 막지 않는다
    await t.services.subsessions.onRunState(toRunState((await getRun(t.db, rb.id)) as Run));
    expect(t.attention).toHaveLength(2);
    // 새 런이 서고 닫지 않고 끝나면 또 알린다
    await t.human(sub, "@fin 다시 봐 줘");
    await t.reply(await t.latest(t.fin, sub), "봤어요");
    expect(t.attention).toHaveLength(3);
  });

  it("a subsession cannot be reopened while an ancestor is closed", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "하나" }],
    });
    await t.reply(ra, "맡겼어요");
    const sub = opened.subsessions[0]?.conversationId as string;
    const nested = await t.services.subsessions.openByAgent({
      run: await t.latest(t.fin, sub),
      targets: [{ handle: "ops", brief: "셋" }],
    });
    const grand = nested.subsessions[0]?.conversationId as string;
    const deps = {
      db: t.db,
      bus: t.bus,
      runs: t.services.orchestrator,
      subsessions: t.services.subsessions.closeHooks,
    };
    await setConversationClosed(deps, {
      conversationId: t.main,
      byUserId: t.userId,
      closed: true,
      cascade: true,
    });
    await t.settle();
    const reopen = (id: string) =>
      setConversationClosed(deps, { conversationId: id, byUserId: t.userId, closed: false });
    // 조상 둘이 닫혀 있다 — 바로 위(S)든 그 위(본 세션)든
    let err: HttpError | undefined;
    try {
      await reopen(grand);
    } catch (e) {
      err = e as HttpError;
    }
    expect(err?.body).toMatchObject({
      code: "CONFLICT",
      message: "본 세션이 닫혀 있습니다. 본 세션을 먼저 다시 여세요",
    });
    expect(await codeOf(reopen(sub))).toBe("CONFLICT");
    expect((await t.conv(sub)).closedAt).toBeDefined();
    expect((await t.conv(grand)).closedAt).toBeDefined();
    // 위에서부터 다시 열면 된다
    await reopen(t.main);
    expect(await codeOf(reopen(grand))).toBe("CONFLICT");
    await reopen(sub);
    await reopen(grand);
    expect((await t.conv(grand)).closedAt).toBeUndefined();
  });

  it("hiding a closed subsession re-emits its parent with the new subsessionCount", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [
        { handle: "fin", brief: "하나" },
        { handle: "ops", brief: "둘" },
      ],
    });
    const [finSub, opsSub] = opened.subsessions.map((s) => s.conversationId) as [string, string];
    expect((await t.conv(t.main)).subsessionCount).toBe(2);
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: finSub });
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: opsSub });
    const updated: Conversation[] = [];
    t.bus.on("conversation.updated", ({ conversation }) => updated.push(conversation));

    await hideConversation(t.db, t.bus, finSub);
    expect(updated.filter((c) => c.id === t.main).map((c) => c.subsessionCount)).toEqual([1]);
    // 채널의 닫힌 세션 모두 지우기도 부모를 다시 낸다(열린 부모만 — 닫혀 함께 지운 부모는 목록에 없다)
    expect(await hideClosedConversations(t.db, t.bus, t.channel.id)).toBe(1);
    expect(updated.filter((c) => c.id === t.main).map((c) => c.subsessionCount)).toEqual([1, undefined]);
  });

  it("closing parent cascades", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [
        { handle: "fin", brief: "하나" },
        { handle: "ops", brief: "둘" },
      ],
    });
    // 위임자 런이 정말 끝나야 한다 — 돌던 채면 부모 닫기가 그 런을 멈춰 위임이 그 길로 stopped 가 된다(연쇄의 위임 닫기를 재지 못한다)
    await t.reply(ra, "맡겼어요");
    expect((await getRun(t.db, ra.id))?.status).toBe("done");
    const [finSub, opsSub] = opened.subsessions.map((s) => s.conversationId) as [string, string];
    // 손자 — fin 이 자기 서브세션 안에서 다시 연다
    const nested = await t.services.subsessions.openByAgent({
      run: await t.latest(t.fin, finSub),
      targets: [{ handle: "ops", brief: "셋" }],
    });
    const grand = nested.subsessions[0]?.conversationId as string;
    const deps = {
      db: t.db,
      bus: t.bus,
      runs: t.services.orchestrator,
      subsessions: t.services.subsessions.closeHooks,
    };

    let conflict: HttpError | undefined;
    try {
      await setConversationClosed(deps, { conversationId: t.main, byUserId: t.userId, closed: true });
    } catch (err) {
      conflict = err as HttpError;
    }
    expect(conflict?.body).toMatchObject({ code: "CONFLICT", details: { openSubsessions: 3 } });
    expect((await t.conv(t.main)).closedAt).toBeUndefined();

    await setConversationClosed(deps, {
      conversationId: t.main,
      byUserId: t.userId,
      closed: true,
      cascade: true,
    });
    await t.settle();
    for (const id of [finSub, opsSub, grand]) {
      expect((await t.conv(id)).subsession).toMatchObject({
        state: "closed",
        resultText: PARENT_CLOSED_RESULT,
      });
    }
    expect((await t.conv(t.main)).closedAt).toBeDefined();
    // 위임은 깨우지 않고 닫는다 — 위임자 정리 런이 없다
    expect((await getDelegation(t.db, opened.anchorMessageId))?.status).toBe("stopped");
    expect((await getDelegation(t.db, nested.anchorMessageId))?.status).toBe("stopped");
    expect((await t.runsOf(t.dev)).map((r) => r.triggerKind)).toEqual(["mention"]);
    expect((await t.runsOf(t.fin)).filter((r) => r.triggerKind === "gather")).toHaveLength(0);
    // 부모를 다시 열어도 자식은 닫힌 채다
    await setConversationClosed(deps, { conversationId: t.main, byUserId: t.userId, closed: false });
    expect((await t.conv(finSub)).closedAt).toBeDefined();
  });

  /** 본 세션 dev → fin 서브세션 S, fin 이 S 안에서 ops 손자 G 를 연다(위임 D2, 위임자 fin, 대화 S). fin 의 런 rb 는 돌던 채 */
  const nestedOpen = async (t: Awaited<ReturnType<typeof boot>>) => {
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "하나" }],
    });
    await t.reply(ra, "맡겼어요");
    const sub = opened.subsessions[0]?.conversationId as string;
    const rb = await t.latest(t.fin, sub);
    await t.services.orchestrator.signal(rb.id, { kind: "gateway_started" });
    const nested = await t.services.subsessions.openByAgent({
      run: rb,
      targets: [{ handle: "ops", brief: "셋" }],
    });
    const grand = nested.subsessions[0]?.conversationId as string;
    return { opened, sub, rb, nested, grand };
  };

  it("an agent close cascades to open descendants when its run ends — no gather into the closed subsession", async () => {
    const t = await boot();
    const { opened, sub, rb, nested, grand } = await nestedOpen(t);

    expect(await t.services.subsessions.reserveCloseByRun({ run: rb, result: "다 봤어요" })).toEqual({
      closing: true,
      conversationId: sub,
      openDescendants: 1,
    });
    await t.reply(rb, "정리 끝");
    await t.settle();

    expect((await t.conv(sub)).subsession).toMatchObject({ state: "closed", resultText: "다 봤어요" });
    expect((await t.conv(grand)).subsession).toMatchObject({
      state: "closed",
      resultText: PARENT_CLOSED_RESULT,
    });
    // 닫힌 S 안의 위임은 깨우지 않고 닫는다 — fin 의 정리 런이 없다
    expect((await getDelegation(t.db, nested.anchorMessageId))?.status).toBe("stopped");
    expect((await t.runsOf(t.fin)).filter((r) => r.triggerKind === "gather")).toHaveLength(0);
    // G 의 ops 런은 멈췄다
    expect((await t.runsOf(t.ops, grand)).every((r) => r.status === "aborted")).toBe(true);
    // 본 세션의 위임은 S 가 닫혀 dev 를 한 번 깨운다
    expect((await t.runsOf(t.dev, t.main)).map((r) => r.triggerKind)).toEqual(["mention", "gather"]);
    expect((await getDelegation(t.db, opened.anchorMessageId))?.status).toBe("summarizing");
  });

  it("a person's cascade also closes a subsession opened while it waits for runs to stop", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [
        { handle: "fin", brief: "하나" },
        { handle: "ops", brief: "둘" },
      ],
    });
    await t.reply(ra, "맡겼어요");
    const [, opsSub] = opened.subsessions.map((s) => s.conversationId) as [string, string];
    const orchestrator = t.services.orchestrator;
    const abort = orchestrator.abortConversation.bind(orchestrator);
    let late: string | undefined;
    // 첫 하위 런을 멈추는 사이 아직 열린 ops 서브세션 안에 손자가 열린다
    vi.spyOn(orchestrator, "abortConversation").mockImplementationOnce(async (id) => {
      const r = await t.services.subsessions.openByPerson({
        userId: t.userId,
        parentConversationId: opsSub,
        targets: [{ handle: "dev", brief: "늦게 연 것" }],
      });
      late = r.subsessions[0]?.conversationId;
      await abort(id);
    });
    await setConversationClosed(
      { db: t.db, bus: t.bus, runs: orchestrator, subsessions: t.services.subsessions.closeHooks },
      { conversationId: t.main, byUserId: t.userId, closed: true, cascade: true },
    );
    await t.settle();
    expect(late).toBeDefined();
    expect((await t.conv(late as string)).subsession).toMatchObject({
      state: "closed",
      resultText: PARENT_CLOSED_RESULT,
    });
    expect((await descendantsOf(t.db, t.main)).filter((c) => c.closedAt === undefined)).toEqual([]);
  });

  it("a person's cascade stops a delegation an agent opens in a child while it waits for runs to stop", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [
        { handle: "fin", brief: "하나" },
        { handle: "ops", brief: "둘" },
      ],
    });
    await t.reply(ra, "맡겼어요");
    const [, opsSub] = opened.subsessions.map((s) => s.conversationId) as [string, string];
    const orchestrator = t.services.orchestrator;
    const abort = orchestrator.abortConversation.bind(orchestrator);
    let late: string | undefined;
    // 첫 하위 런을 멈추는 사이 아직 열린 ops 서브세션의 런이 서브세션을 연다 — 위임의 대화는 이미 정리를 지난 ops 서브세션이다
    vi.spyOn(orchestrator, "abortConversation").mockImplementationOnce(async (id) => {
      const rb = await t.latest(t.ops, opsSub);
      await orchestrator.signal(rb.id, { kind: "gateway_started" });
      const r = await t.services.subsessions.openByAgent({
        run: rb,
        targets: [{ handle: "dev", brief: "늦게 맡긴 것" }],
      });
      late = r.anchorMessageId;
      // 위임자 런이 먼저 끝난다 — 중지로는 위임이 닫히지 않는다
      await t.reply(rb, "맡겼어요");
      await abort(id);
    });
    await setConversationClosed(
      { db: t.db, bus: t.bus, runs: orchestrator, subsessions: t.services.subsessions.closeHooks },
      { conversationId: t.main, byUserId: t.userId, closed: true, cascade: true },
    );
    await t.settle();
    expect(late).toBeDefined();
    expect((await getDelegation(t.db, late as string))?.status).toBe("stopped");
  });

  it("an agent close cascade also closes a subsession opened while it waits for runs to stop", async () => {
    const t = await boot();
    const { sub, rb } = await nestedOpen(t);
    const orchestrator = t.services.orchestrator;
    const abort = orchestrator.abortConversation.bind(orchestrator);
    const late = uuid();
    // 손자 런을 멈추는 사이 예약 전에 시작한 열기가 S 아래에 서브세션 하나를 더 넣는다
    vi.spyOn(orchestrator, "abortConversation").mockImplementationOnce(async (id) => {
      await insertSubsession(t.db, {
        id: late,
        channelId: t.channel.id,
        parentConversationId: sub,
        originMessageId: uuid(),
        depth: 2,
        brief: "늦게 연 것",
        title: "늦게",
        createdBy: { type: "agent", id: t.fin.id },
        agents: [{ agentId: t.dev.id, role: "delegatee" }],
        createdAt: new Date(),
      });
      await abort(id);
    });
    await t.services.subsessions.reserveCloseByRun({ run: rb, result: "다 봤어요" });
    await t.reply(rb, "정리 끝");
    await t.settle();
    expect((await t.conv(sub)).subsession?.state).toBe("closed");
    expect((await t.conv(late)).subsession).toMatchObject({
      state: "closed",
      resultText: PARENT_CLOSED_RESULT,
    });
    expect((await descendantsOf(t.db, sub)).filter((c) => c.closedAt === undefined)).toEqual([]);
  });

  it("an agent cannot open a subsession inside one that is closing", async () => {
    const t = await boot();
    const { sub, rb } = await nestedOpen(t);
    await t.services.subsessions.reserveCloseByRun({ run: rb, result: "다 봤어요" });
    expect(
      await codeOf(
        t.services.subsessions.openByAgent({ run: rb, targets: [{ handle: "dev", brief: "넷" }] }),
      ),
    ).toBe("CONFLICT");
    expect((await t.runsOf(t.dev)).filter((r) => r.conversationId !== t.main)).toHaveLength(0);
    expect((await t.conv(sub)).subsession?.state).toBe("closing");
  });

  it("a person cannot open a subsession inside one that is closing", async () => {
    const t = await boot();
    const { sub, rb } = await nestedOpen(t);
    await t.services.subsessions.reserveCloseByRun({ run: rb, result: "다 봤어요" });
    expect(
      await codeOf(
        t.services.subsessions.openByPerson({
          userId: t.userId,
          parentConversationId: sub,
          targets: [{ handle: "dev", brief: "넷" }],
        }),
      ),
    ).toBe("CONFLICT");
    expect((await t.runsOf(t.dev)).filter((r) => r.conversationId !== t.main)).toHaveLength(0);
    expect((await t.conv(sub)).subsession?.state).toBe("closing");
  });

  it("reserving a close for a run that has already ended closes right away", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    await t.reply(ra, "맡겼어요");
    const sub = opened.subsessions[0]?.conversationId as string;
    const rb = await t.latest(t.fin, sub);
    // 주체 확인과 예약 사이에 런이 끝났다 — onRunState 는 이미 지나갔다
    await t.reply(rb, "다 봤어요");
    expect((await getRun(t.db, rb.id))?.status).toBe("done");
    await t.services.subsessions.reserveCloseByRun({ run: rb, result: "끝난 뒤 보고" });
    await t.settle();
    expect((await t.conv(sub)).subsession).toMatchObject({ state: "closed", resultText: "끝난 뒤 보고" });
    expect((await t.runsOf(t.dev, t.main)).map((r) => r.triggerKind)).toEqual(["mention", "gather"]);
  });

  it("a delegation whose conversation is already closed is stopped instead of waking its delegator", async () => {
    const t = await boot();
    const { sub, nested, grand } = await nestedOpen(t);
    // 연쇄 없이 S 만 닫힌 옛 상태 — G 를 사람이 닫아 D2 가 모두 끝나도 닫힌 S 에 fin 을 깨우지 않는다
    await finalizeClose(t.db, sub, { resultText: "옛 길" });
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: grand, result: "끝" });
    await t.settle();
    expect((await getDelegation(t.db, nested.anchorMessageId))?.status).toBe("stopped");
    expect((await t.runsOf(t.fin)).filter((r) => r.triggerKind === "gather")).toHaveLength(0);
  });

  it("closing a subsession after its delegation closed writes the result under the anchor without waking", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    await t.finish(ra);
    const sub = opened.subsessions[0]?.conversationId as string;
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: sub, result: "첫 결과" });
    await t.settle();
    const wake = await t.latest(t.dev, t.main);
    expect(wake.triggerKind).toBe("gather");
    await t.reply(wake, "정리했어요");
    expect((await getDelegation(t.db, opened.anchorMessageId))?.status).toBe("done");

    // 다시 열고 다시 닫는다 — 위임은 이미 닫혔다
    const deps = {
      db: t.db,
      bus: t.bus,
      runs: t.services.orchestrator,
      subsessions: t.services.subsessions.closeHooks,
    };
    await setConversationClosed(deps, { conversationId: sub, byUserId: t.userId, closed: false });
    await t.services.subsessions.closeByPerson({
      userId: t.userId,
      conversationId: sub,
      result: "고친 결과",
    });
    await t.settle();
    expect((await t.runsOf(t.dev, t.main)).filter((r) => r.triggerKind === "gather")).toHaveLength(1);
    expect(await t.systemTexts(t.main)).toContain(
      `서브세션 ‘${(await t.conv(sub)).title}’ 결과\n\n고친 결과`,
    );
  });

  it("a person closing without a result leaves the default result", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    const sub = opened.subsessions[0]?.conversationId as string;
    const closed = await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: sub });
    expect(closed.subsession).toMatchObject({ state: "closed", resultText: "(결과 없이 사람이 닫음)" });
  });

  it("recover reserved close on boot", async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const opened = await t.services.subsessions.openByAgent({
      run: ra,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    await t.finish(ra);
    const sub = opened.subsessions[0]?.conversationId as string;
    const rb = await t.latest(t.fin, sub);
    await reserveClose(t.db, sub, { runId: rb.id, resultText: "꺼지기 전 결과" });
    // 예약한 런이 끝났는데 서버가 꺼져 닫기를 못 했다 — run.state 를 내지 않고 DB 만 끝낸다
    await updateRun(t.db, rb.id, { status: "done", endedAt: new Date() });

    await t.services.subsessions.recoverOnBoot();
    await t.services.delegations.recoverOnBoot();
    await t.settle();
    expect((await t.conv(sub)).subsession).toMatchObject({ state: "closed", resultText: "꺼지기 전 결과" });
    expect((await t.runsOf(t.dev, t.main)).filter((r) => r.triggerKind === "gather")).toHaveLength(1);
    // 한 번 더 불러도 같다
    await t.services.subsessions.recoverOnBoot();
    await t.services.delegations.recoverOnBoot();
    await t.settle();
    expect((await t.runsOf(t.dev, t.main)).filter((r) => r.triggerKind === "gather")).toHaveLength(1);
  });
});

describe("openByPerson", () => {
  it("anchors with a system message, opens no delegation, and posts the result under the anchor on close", async () => {
    const t = await boot();
    const root = await t.human(t.main, "스레드 시작");
    const reply = await createUserMessage(t.db, t.bus, {
      conversationId: t.main,
      authorId: t.userId,
      bodyMd: "여기서 열자",
      clientMsgId: "thread-reply",
      threadRootId: root.id,
    });
    const opened = await t.services.subsessions.openByPerson({
      userId: t.userId,
      parentConversationId: t.main,
      originMessageId: reply.id,
      targets: [{ handle: "fin", brief: "봐 줘" }],
    });
    const anchor = await getMessage(t.db, opened.anchorMessageId);
    expect(anchor).toMatchObject({ kind: "system", conversationId: t.main, threadRootId: root.id });
    expect(await getDelegation(t.db, opened.anchorMessageId)).toBeUndefined();
    const sub = opened.subsessions[0]?.conversationId as string;
    expect(await t.conv(sub)).toMatchObject({ createdBy: { type: "user", id: t.userId } });
    expect((await t.conv(sub)).subsession?.agentIds).toEqual([t.fin.id]);
    const brief = await getMessage(t.db, (await t.latest(t.fin, sub)).rootMessageId);
    expect(brief).toMatchObject({ authorType: "user", authorId: t.userId });

    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: sub, result: "끝" });
    const results = (
      await t.db
        .select({ bodyMd: messages.bodyMd, threadRootId: messages.threadRootId })
        .from(messages)
        .where(and(eq(messages.conversationId, t.main), eq(messages.kind, "system")))
    ).filter((m) => m.bodyMd.startsWith("서브세션 ‘"));
    expect(results).toEqual([
      { bodyMd: `서브세션 ‘${(await t.conv(sub)).title}’ 결과\n\n끝`, threadRootId: root.id },
    ]);
  });

  const subsessionTitles = async (t: Awaited<ReturnType<typeof boot>>) =>
    (
      await t.db
        .select({ title: conversationsTable.title })
        .from(conversationsTable)
        .where(eq(conversationsTable.parentConversationId, t.main))
    ).map((c) => c.title);

  it("a target whose subsession insert fails is blocked open_failed and the others still open", async () => {
    const t = await boot();
    const { qa, targets } = await threeTargets(t);
    const realTx = t.db.tx.bind(t.db);
    vi.spyOn(t.db, "tx").mockImplementation(((fn: (tx: unknown) => Promise<unknown>) =>
      realTx(async (tx) => {
        const out = await fn(tx);
        if ((out as Conversation | undefined)?.title === FAILING_TITLE) throw new Error("boom");
        return out;
      })) as never);

    const result = await t.services.subsessions.openByPerson({
      userId: t.userId,
      parentConversationId: t.main,
      targets,
    });
    await t.settle();

    expect(result.subsessions.map((s) => s.handle)).toEqual(["fin", "ops"]);
    expect(result.blocked).toEqual([{ agentId: qa.id, handle: "qa", reason: "open_failed" }]);
    expect(await subsessionTitles(t)).not.toContain(FAILING_TITLE);
    for (const s of result.subsessions)
      expect(await t.runsOf(s.handle === "fin" ? t.fin : t.ops, s.conversationId)).toHaveLength(1);
    expect(t.attention).toEqual([]);
  });

  it("a channel archived while opening stops before the next target and throws CHANNEL_ARCHIVED", async () => {
    const t = await boot();
    const { qa, targets } = await threeTargets(t);
    // qa 의 서브세션 행이 들어간 뒤(브리프 글 전) 채널이 보관된다 — 사람의 브리프 글이 CHANNEL_ARCHIVED 로 막힌다
    t.bus.on("conversation.created", async ({ conversation }) => {
      if (conversation.title === FAILING_TITLE)
        await t.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, t.channel.id));
    });

    expect(
      await codeOf(
        t.services.subsessions.openByPerson({ userId: t.userId, parentConversationId: t.main, targets }),
      ),
    ).toBe("CHANNEL_ARCHIVED");
    await t.settle();

    // 보관을 만난 뒤에는 서브세션 행을 더 만들지 않는다 — ops 의 서브세션은 없다
    const titles = await subsessionTitles(t);
    expect(titles).toHaveLength(2);
    expect(titles).toContain(FAILING_TITLE);
    expect(await t.runsOf(t.fin)).toHaveLength(1);
    expect(await t.runsOf(qa)).toHaveLength(0);
    expect(await t.runsOf(t.ops)).toHaveLength(0);
    // 보관 채널의 서브세션을 「확인 필요」로 알리지 않는다
    expect(t.attention).toEqual([]);
  });

  it("session policy managers keeps a plain member from opening", async () => {
    const t = await boot();
    const mia = uuid();
    await t.db.insert(users).values({
      id: mia,
      workspaceId: t.workspaceId,
      handle: "mia",
      displayName: "mia",
      authProvider: "local",
      createdAt: new Date(),
    });
    await t.db
      .insert(memberships)
      .values({ id: uuid(), workspaceId: t.workspaceId, userId: mia, role: "member" });
    await t.db
      .update(channels)
      .set({ sessionPolicy: { create: "managers" } })
      .where(eq(channels.id, t.channel.id));
    expect(
      await codeOf(
        t.services.subsessions.openByPerson({
          userId: mia,
          parentConversationId: t.main,
          targets: [{ handle: "fin", brief: "봐 줘" }],
        }),
      ),
    ).toBe("FORBIDDEN");
  });
});

describe("work in progress reaches up from nested subsessions", () => {
  /** 본 세션 dev → fin 서브세션(sub) → ops 서브세션(grand). fin 은 맡기고 자기 런을 끝냈다 */
  const nestedOpen = async () => {
    const t = await boot();
    const ra = await t.delegatorRun();
    const sub = (
      await t.services.subsessions.openByAgent({ run: ra, targets: [{ handle: "fin", brief: "봐 줘" }] })
    ).subsessions[0]?.conversationId as string;
    const rb = await t.latest(t.fin, sub);
    const nested = await t.services.subsessions.openByAgent({
      run: rb,
      targets: [{ handle: "ops", brief: "더 봐 줘" }],
    });
    await t.reply(rb, "맡겼어요");
    return { t, sub, nested, grand: nested.subsessions[0]?.conversationId as string };
  };
  const notified = (t: Awaited<ReturnType<typeof boot>>) => t.attention.map((a) => a.conversationId);

  it("a parent whose child still works is in progress, and both need attention once the child stops", async () => {
    const { t, sub, grand } = await nestedOpen();
    expect((await t.conv(sub)).subsession?.state).toBe("open");
    expect(notified(t)).toEqual([]);

    await t.reply(await t.latest(t.ops, grand), "이대로 할까요?");
    expect((await t.conv(grand)).subsession?.state).toBe("needs_attention");
    expect((await t.conv(sub)).subsession?.state).toBe("needs_attention");
    expect(notified(t)).toEqual([grand, sub]);
  });

  it("answering in the child clears the parent too, and stopping again notifies both again", async () => {
    const { t, sub, grand } = await nestedOpen();
    await t.reply(await t.latest(t.ops, grand), "이대로 할까요?");
    await t.human(grand, "@ops 네");
    expect((await t.conv(sub)).subsession?.state).toBe("open");
    await t.reply(await t.latest(t.ops, grand), "하나만 더요");
    expect(notified(t)).toEqual([grand, sub, grand, sub]);
  });

  it("a gather run stopped by the daily limit notifies and refreshes the waiting subsession", async () => {
    const { t, sub, nested, grand } = await nestedOpen();
    const updated: string[] = [];
    t.bus.on("conversation.updated", ({ conversation }) => {
      if (conversation.subsession?.state === "needs_attention") updated.push(conversation.id);
    });
    const count = (await t.db.select({ id: runsTable.id }).from(runsTable)).length;
    await patchOpsSettings(t.db, t.workspaceId, { dailyRunLimit: count });
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: grand, result: "됨" });
    await t.settle();
    expect((await getDelegation(t.db, nested.anchorMessageId))?.status).toBe("wake_blocked");
    expect(notified(t)).toEqual([sub]);
    expect(updated).toEqual([sub]);
  });

  it("a delegator turned off while waiting leaves its subsession needing attention", async () => {
    const { t, sub, nested, grand } = await nestedOpen();
    await t.db.update(agents).set({ enabled: false }).where(eq(agents.id, t.fin.id));
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: grand, result: "됨" });
    await t.settle();
    expect((await getDelegation(t.db, nested.anchorMessageId))?.status).toBe("no_delegator");
    expect(notified(t)).toEqual([sub]);
  });

  it("the gather run that starts keeps the parent quiet", async () => {
    const { t, sub, grand } = await nestedOpen();
    await t.services.subsessions.closeByPerson({ userId: t.userId, conversationId: grand, result: "됨" });
    await t.settle();
    expect((await t.latest(t.fin, sub)).triggerKind).toBe("gather");
    expect(notified(t)).toEqual([]);
  });

  /** 러너 작업이 있는 서브세션 — 작업 목록은 시험이 바꾼다 */
  const withTasks = async () => {
    const t = await boot({ subsessionTimings: { settleMs: 5, restartRecheckMs: 5 } });
    const ra = await t.delegatorRun();
    const sub = (
      await t.services.subsessions.openByAgent({ run: ra, targets: [{ handle: "fin", brief: "봐 줘" }] })
    ).subsessions[0]?.conversationId as string;
    const tasks = new Set([sub]);
    watchBackgroundWork(t.db, (id) => tasks.has(id));
    await t.reply(await t.latest(t.fin, sub), "뒤에서 돌리는 중이에요");
    return { t, sub, tasks };
  };

  it("background tasks of a connected runner are work, and losing them without a follow-up notifies", async () => {
    const { t, sub, tasks } = await withTasks();
    expect((await t.conv(sub)).subsession?.state).toBe("open");
    expect(notified(t)).toEqual([]);
    tasks.clear();
    await t.services.subsessions.onBackgroundTasks(sub, false);
    expect(notified(t)).toEqual([]);
    await vi.waitFor(() => expect(notified(t)).toEqual([sub]));
  });

  it("closing with ifIdle treats background tasks as work", async () => {
    const { t, sub, tasks } = await withTasks();
    const deps = { db: t.db, bus: t.bus, runs: t.services.orchestrator };
    const close = async () =>
      setConversationClosed(deps, { conversationId: sub, byUserId: t.userId, closed: true, ifIdle: true });
    await expect(close()).rejects.toMatchObject({ body: { code: "CONFLICT", details: { working: true } } });
    expect((await t.conv(sub)).closedAt).toBeUndefined();
    tasks.clear();
    expect((await close()).closedAt).toBeDefined();
  });

  it("tasks that come back before the settle time cancel the check", async () => {
    const { t, sub, tasks } = await withTasks();
    tasks.clear();
    await t.services.subsessions.onBackgroundTasks(sub, false);
    tasks.add(sub);
    await t.services.subsessions.onBackgroundTasks(sub, true);
    await new Promise((r) => setTimeout(r, 30));
    await t.settle();
    expect(notified(t)).toEqual([]);
  });

  it("after a restart the lost task list is checked again once runners had time to report", async () => {
    const { t, sub, tasks } = await withTasks();
    tasks.clear();
    await t.services.subsessions.recoverOnBoot();
    expect(notified(t)).toEqual([]);
    await vi.waitFor(() => expect(notified(t)).toEqual([sub]));
  });
});
