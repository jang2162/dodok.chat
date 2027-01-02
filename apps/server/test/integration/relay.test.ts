/**
 * 서버 코어 스펙 9.2 시나리오 1~5 — 실제 서버(실제 OpenClawAdapter) + 가짜 Gateway + 가짜 플러그인 + wire 클라이언트.
 * 실제 시계. 기다림은 전부 wire 이벤트(WireLog.until)로 한다.
 */
import type { Channel, Message, RunState } from "@dodok/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRunRequestedBy } from "../../src/modules/runs/store";
import { createScenario, type Scenario } from "../fakes/scenario";
import { userWithRole } from "../helpers/app";
import { bootLiveApp, type LiveApp } from "../helpers/live-app";
import {
  getRunRest,
  listRunsRest,
  openChannelWire,
  type RelayChannel,
  rest,
  sendMessage,
  setupRelayChannel,
  type WireLog,
} from "../helpers/scenario-steps";
import { connectWire, type WireClient } from "../helpers/wire";
import { channelConversation } from "../helpers/seed";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const RELAY_POLICY = { maxRelayTurns: 2, allowPairs: "all" as const };

describe("통합 시나리오 1~5 — 릴레이·상한·이어가기·차단", () => {
  let live: LiveApp;
  const sockets: WireClient[] = [];

  beforeEach(async () => {
    live = await bootLiveApp();
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await live.close();
  });

  /** 대본 재생 중 오류(정본 거절·플러그인 끊김)는 scenario.errors 에 모인다 — 조용히 묻히지 않게 끝에서 비어 있음을 본다 */
  function expectNoScenarioErrors(scenario: Scenario) {
    expect(scenario.errors).toEqual([]);
  }

  /**
   * 사람 `@dev 안녕` → dev 가 `@fin`(위임) → fin 의 `@dev 확인` 은 런이 되지 않고(위임자 멘션 억제) fin 이 끝나면 dev 가 정리 런(gather)으로
   * 한 번 깬다 → 정리 런이 `@fin 다시`(새 위임, fin relayDepth 2) → fin 끝 → 둘째 정리 런이 `@fin 한 번 더` → fin relayDepth 3 은 상한(2)에
   * 막혀 relay_limit → 전부 막힌 위임이라 dev 를 한 번 더 깨우고(셋째 정리 런, 「정리했습니다」) 멈춘다
   */
  async function relayUntilLimit(setup: RelayChannel, log: WireLog) {
    const { dev, fin, channel } = setup;
    const scenario = createScenario({
      gateway: live.gateway,
      plugin: live.plugin,
      agents: {
        dev: ({ index }) =>
          index === 0
            ? { deltas: ["@fin ", "부탁해"], reply: "@fin 부탁해" }
            : index === 1
              ? { reply: "@fin 다시" }
              : index === 2
                ? { reply: "@fin 한 번 더" }
                : { reply: "정리했습니다" },
        fin: ({ index }) => (index === 0 ? { reply: "@dev 확인" } : { reply: "이어서 확인했습니다" }),
      },
    });
    const human = await sendMessage(log.socket, channel.id, "@dev 안녕");

    const devFirst = await log.until(
      async () => log.states.find((s) => s.agentId === dev.id && s.relayDepth === 0),
      "dev 첫 런",
    );
    const finRun = await log.until(
      async () => log.states.find((s) => s.agentId === fin.id && s.relayDepth === 1),
      "fin 릴레이 런(relayDepth 1)",
    );
    const wake = (depth: number) =>
      log.until(
        async () =>
          log.states.find((s) => s.agentId === dev.id && s.gather === true && s.relayDepth === depth),
        `dev 정리 런(relayDepth ${depth})`,
      );
    const wake1 = await wake(1);
    const finSecond = await log.until(
      async () => log.states.find((s) => s.agentId === fin.id && s.relayDepth === 2),
      "fin 릴레이 런(relayDepth 2)",
    );
    const wake2 = await wake(2);
    const limit = await log.until(
      async () => log.created.find((m) => m.kind === "system" && m.systemMeta?.kind === "relay_limit"),
      "relay_limit 시스템 메시지",
    );
    const wake3 = await wake(3);
    for (const run of [devFirst, finRun, wake1, finSecond, wake2, wake3])
      expect((await log.terminal(run.id)).status).toBe("done");
    return { scenario, human, devFirst, finRun, wake1, finSecond, wake2, wake3, limit };
  }

  it("시나리오 1 — 로그인 → 채널 → 에이전트 dev·fin 등록 → 멤버 추가 → relayPolicy.maxRelayTurns 2", async () => {
    // 로그인은 bootLiveApp 이 했다 — 세션으로 인증된 요청이 통한다
    expect((await rest(live, "GET", "/channels")).status).toBe(200);

    const setup = await setupRelayChannel(live, RELAY_POLICY);
    expect(setup.statuses).toEqual({
      channel: 201,
      dev: 201,
      fin: 201,
      devMember: 201,
      finMember: 201,
      relayPolicy: 200,
    });
    expect(setup.channel.relayPolicy).toEqual({ maxRelayTurns: 2, allowPairs: "all" });
    expect(setup.dev).toMatchObject({
      providerAgentId: "dev",
      handle: "dev",
      provider: "openclaw",
      enabled: true,
    });
    expect(setup.fin).toMatchObject({
      providerAgentId: "fin",
      handle: "fin",
      provider: "openclaw",
      enabled: true,
    });

    const members = await rest<{ members: Array<{ memberType: string; memberId: string }> }>(
      live,
      "GET",
      `/channels/${setup.channel.id}/members`,
    );
    expect(members.status).toBe(200);
    expect(members.body.members.map((m) => [m.memberType, m.memberId])).toEqual([
      ["user", live.app.ownerUserId],
      ["agent", setup.dev.id],
      ["agent", setup.fin.id],
    ]);
  });

  it("시나리오 2 — @dev 멘션 → run.state queued…streaming…done · run.event · 에이전트 message.created(runId, 정본 본문)", async () => {
    const setup = await setupRelayChannel(live, RELAY_POLICY);
    const { channel, dev } = setup;
    const log = await openChannelWire(live, channel.id, sockets);
    const reply = "@owner 안녕하세요";
    const scenario = createScenario({
      gateway: live.gateway,
      plugin: live.plugin,
      agents: { dev: () => ({ deltas: ["@owner ", "안녕하세요"], reply }) },
    });

    const human = await sendMessage(log.socket, channel.id, "@dev 안녕");
    expect(human.mentions.agents).toEqual([dev.id]);

    const queued = await log.until(
      async () => log.states.find((s) => s.agentId === dev.id),
      "dev 런 run.state",
    );
    const final = await log.terminal(queued.id);
    const agentMessage = await log.until(
      async () => log.created.find((m) => m.authorType === "agent" && m.runId === queued.id),
      "에이전트 message.created",
    );
    // 같은 연결의 ack 왕복 — 이 뒤로 이 런의 run.state·run.event 가 더 오지 않는다
    const replay = await log.socket.emitWithAck("run.events.replay", { runId: queued.id, afterSeq: 0 });
    if (!replay.ok) throw new Error(replay.error.code);

    const states = log.statesOf(queued.id).map((s) => s.status);
    expect(states[0]).toBe("queued");
    expect(states).toContain("streaming");
    expect(states.at(-1)).toBe("done");
    expect(final).toMatchObject({ status: "done", hasCanonical: true, finalSource: "plugin" });

    const types = log.eventsOf(queued.id).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["RUN_STARTED", "TEXT_MESSAGE_CONTENT", "RUN_FINISHED"]));
    expect(types.indexOf("RUN_STARTED")).toBeLessThan(types.indexOf("RUN_FINISHED"));
    expect(types.at(-1)).toBe("RUN_FINISHED");
    const deltas = log
      .eventsOf(queued.id)
      .flatMap((e) => (e.type === "TEXT_MESSAGE_CONTENT" ? [e.delta] : []))
      .join("");
    expect(deltas).toBe(reply);
    expect(log.eventsOf(queued.id).find((e) => e.type === "RUN_FINISHED")).toMatchObject({
      messageIds: [agentMessage.id],
    });

    expect(agentMessage).toMatchObject({
      kind: "normal",
      authorType: "agent",
      authorId: dev.id,
      runId: queued.id,
      bodyMd: `<@u:${live.app.ownerUserId}> 안녕하세요`,
      mentions: { agents: [], users: [live.app.ownerUserId] },
      replyTo: human.id,
    });

    // 인바운드는 사람 메시지를 평문 멘션으로 싣고 온 한 번뿐
    expect(live.plugin.received).toHaveLength(1);
    expect(live.plugin.received[0]).toMatchObject({
      kind: "message",
      agentId: "dev",
      runId: queued.id,
      sessionKey: `agent:dev:dodok:channel:${await channelConversation(live.app.db, channel.id)}`,
      message: { id: human.id, text: "@dev 안녕" },
    });
    expect(await getRunRest(live, queued.id)).toMatchObject({
      triggerKind: "mention",
      relayDepth: 0,
      rootMessageId: human.id,
      providerRunId: queued.id,
      status: "done",
      finalSource: "plugin",
    });
    expectNoScenarioErrors(scenario);
  });

  it("시나리오 3 — dev→fin relayDepth 1 → fin 의 @dev 는 억제·dev 정리 런 → … → fin relayDepth 3 은 런 없이 relay_limit + continue_relay", async () => {
    const setup = await setupRelayChannel(live, RELAY_POLICY);
    const { channel, dev, fin } = setup;
    const log = await openChannelWire(live, channel.id, sockets);
    const { scenario, human, devFirst, finRun, wake1, finSecond, wake2, wake3, limit } =
      await relayUntilLimit(setup, log);

    expect(await getRunRest(live, devFirst.id)).toMatchObject({
      triggerKind: "mention",
      relayDepth: 0,
      rootMessageId: human.id,
    });
    expect(await getRunRest(live, finRun.id)).toMatchObject({
      agentId: fin.id,
      triggerKind: "relay",
      relayDepth: 1,
      rootMessageId: human.id,
    });
    // 옛 핑퐁(fin 의 `@dev` → dev relay 런)은 없다 — 위임자 dev 는 fin 이 끝난 뒤 정리 런 하나로 깬다
    const finMention = log.created.find((m) => m.runId === finRun.id) as Message;
    expect(finMention.mentions.agents).toEqual([dev.id]);
    for (const [run, depth] of [
      [wake1, 1],
      [wake2, 2],
      [wake3, 3],
    ] as const) {
      expect(await getRunRest(live, run.id)).toMatchObject({
        agentId: dev.id,
        triggerKind: "gather",
        relayDepth: depth,
        rootMessageId: human.id,
      });
    }
    expect(await getRunRest(live, finSecond.id)).toMatchObject({ triggerKind: "relay", relayDepth: 2 });

    // dev 의 `@fin 한 번 더` 는 런이 되지 않았다 — 채널 런은 여섯, 인바운드도 여섯
    const runs = await listRunsRest(live, channel.id);
    expect(runs.filter((r) => r.agentId === dev.id && r.triggerKind === "relay")).toEqual([]);
    expect(runs.map((r) => r.id).sort()).toEqual(
      [devFirst.id, finRun.id, wake1.id, finSecond.id, wake2.id, wake3.id].sort(),
    );
    expect(live.plugin.received.map((d) => [d.agentId, d.runId, d.kind])).toEqual([
      ["dev", devFirst.id, "message"],
      ["fin", finRun.id, "message"],
      ["dev", wake1.id, "interaction"],
      ["fin", finSecond.id, "message"],
      ["dev", wake2.id, "interaction"],
      ["dev", wake3.id, "interaction"],
    ]);
    expect(live.plugin.received[2]?.message.author).toEqual({
      type: "system",
      handle: "dodok",
      displayName: "위임 결과",
    });
    expect(live.plugin.received[5]?.message.text).toContain("- @fin · 막힘 — 릴레이 한도(2턴)");

    const devSecondMessage = log.created.find((m) => m.runId === wake2.id) as Message;
    expect(devSecondMessage.bodyMd).toBe(`<@a:${fin.id}> 한 번 더`);
    expect(limit.seq).toBeGreaterThan(devSecondMessage.seq);
    expect(limit).toMatchObject({
      kind: "system",
      authorType: "system",
      bodyMd: "릴레이 한도(2턴)에 도달했습니다. 계속하려면 사람이 멘션하거나 이어가기를 누르세요.",
      systemMeta: {
        kind: "relay_limit",
        relay: { fromAgentId: dev.id, toAgentId: fin.id, sourceRunId: wake2.id, rootMessageId: human.id },
      },
    });
    expect(limit.components?.blocks[0]).toMatchObject({
      type: "actions",
      items: [{ type: "button", id: "continue_relay", label: "이어가기", style: "primary" }],
    });
    expect(limit.components?.id).toMatch(/^cmp_/);
    expect(limit.componentState?.consumed).toEqual([]);
    expectNoScenarioErrors(scenario);
  });

  it("시나리오 4 — relay_limit 카드의 continue_relay 클릭 → fin 에 continue 런(relayDepth 0, root = 시스템 메시지)", async () => {
    const setup = await setupRelayChannel(live, RELAY_POLICY);
    const { channel, fin } = setup;
    const log = await openChannelWire(live, channel.id, sockets);
    const { scenario, finRun, finSecond, limit } = await relayUntilLimit(setup, log);
    const componentId = limit.components?.id as string;

    const ack = await log.socket.emitWithAck("component.interact", {
      messageId: limit.id,
      componentId,
      itemId: "continue_relay",
      values: {},
    });
    if (!ack.ok) throw new Error(`component.interact 실패: ${ack.error.code} ${ack.error.message}`);
    const { interactionId } = ack.data;
    expect(interactionId).toEqual(expect.any(String));

    const continued = await log.until(
      async () => log.states.find((s) => s.agentId === fin.id && s.id !== finRun.id && s.id !== finSecond.id),
      "fin continue 런",
    );
    expect((await log.terminal(continued.id)).status).toBe("done");
    expect(await getRunRest(live, continued.id)).toMatchObject({
      agentId: fin.id,
      triggerKind: "continue",
      relayDepth: 0,
      rootMessageId: limit.id,
      triggerInteractionId: interactionId,
    });

    const consumed = await log.until(
      async () => log.updated.find((m) => m.id === limit.id),
      "relay_limit 카드 message.updated",
    );
    expect(consumed.componentState?.consumed).toEqual(["continue_relay"]);

    const delivery = live.plugin.received.find((d) => d.runId === continued.id);
    expect(delivery).toMatchObject({ kind: "continue", agentId: "fin", message: { id: limit.id } });
    const reply = await log.until(
      async () => log.created.find((m) => m.runId === continued.id),
      "continue 런의 에이전트 메시지",
    );
    expect(reply.bodyMd).toBe("이어서 확인했습니다");

    // 같은 버튼을 다시 누르면 소비됨
    const again = await log.socket.emitWithAck("component.interact", {
      messageId: limit.id,
      componentId,
      itemId: "continue_relay",
      values: {},
    });
    expect(again).toMatchObject({ ok: false, error: { code: "CONSUMED" } });
    expectNoScenarioErrors(scenario);
  });

  it("시나리오 5(a) — 같은 본문을 되풀이하는 릴레이 → repeat 로 막혀 relay_limit(반복 문구 + continue_relay)", async () => {
    // repeat 는 같은 (from, to) 쌍·같은 본문이 한 체인에서 두 번 나와야 한다 — dev 의 첫 위임과 정리 런의 같은 위임(fin relayDepth 2)이다.
    // max_turns 가 먼저 막지 않게 상한을 3 으로 둔다(decideRuns 는 pair → max_turns → repeat 순서로 잰다). fin 의 `@dev` 는 위임자
    // 멘션이라 런이 되지 않는다. 막힌 위임이 dev 를 한 번 더 깨우고, 그 정리 런은 위임하지 않는다
    const setup = await setupRelayChannel(live, { maxRelayTurns: 3, allowPairs: "all" });
    const { channel, dev, fin } = setup;
    const log = await openChannelWire(live, channel.id, sockets);
    const scenario = createScenario({
      gateway: live.gateway,
      plugin: live.plugin,
      agents: {
        dev: ({ index }) => (index < 2 ? { reply: "@fin 같은 말" } : { reply: "정리했습니다" }),
        fin: () => ({ reply: "@dev 같은 말" }),
      },
    });

    const human = await sendMessage(log.socket, channel.id, "@dev 시작");
    const limit = await log.until(
      async () => log.created.find((m) => m.kind === "system"),
      "repeat 시스템 메시지",
    );
    const wake = (depth: number) =>
      log.until(
        async () =>
          log.states.find((s) => s.agentId === dev.id && s.gather === true && s.relayDepth === depth),
        `dev 정리 런(relayDepth ${depth})`,
      );
    const devSecond = await wake(1);
    const devThird = await wake(2);
    for (const run of [devSecond, devThird]) await log.terminal(run.id);

    expect(limit).toMatchObject({
      kind: "system",
      bodyMd: "같은 내용의 릴레이가 반복되어 중지했습니다. 계속하려면 사람이 멘션하거나 이어가기를 누르세요.",
      systemMeta: {
        kind: "relay_limit",
        relay: { fromAgentId: dev.id, toAgentId: fin.id, sourceRunId: devSecond.id, rootMessageId: human.id },
      },
    });
    expect(limit.components?.blocks[0]).toMatchObject({
      type: "actions",
      items: [{ type: "button", id: "continue_relay" }],
    });
    // 둘째 dev→fin 은 런이 아니다: dev(0) · fin(1) · dev 정리(1) · dev 정리(2)
    const runs = await listRunsRest(live, channel.id);
    expect(runs.map((r) => [r.agentId, r.triggerKind, r.relayDepth]).sort()).toEqual(
      [
        [dev.id, "mention", 0],
        [fin.id, "relay", 1],
        [dev.id, "gather", 1],
        [dev.id, "gather", 2],
      ].sort(),
    );
    expect(live.plugin.received).toHaveLength(4);
    expect(log.created.filter((m) => m.kind === "system")).toHaveLength(1);
    expectNoScenarioErrors(scenario);
  });

  it("시나리오 5(b) — allowPairs [dev→fin] 에서 fin 이 @dev 를 부르면 relay_denied(pair_not_allowed)", async () => {
    // 위임 안(dev 가 맡긴 fin)의 `@dev` 는 위임자 멘션이라 억제된다 — 허용 목록을 재려면 위임 밖에서, 사람이 fin 을 부른다
    const setup = await setupRelayChannel(live, ({ dev, fin }) => ({
      maxRelayTurns: 2,
      allowPairs: [{ from: dev.id, to: fin.id }],
    }));
    const { channel, dev, fin } = setup;
    const log = await openChannelWire(live, channel.id, sockets);
    const scenario = createScenario({
      gateway: live.gateway,
      plugin: live.plugin,
      agents: {
        dev: ({ index }) => (index === 0 ? { reply: "@fin 부탁해" } : { reply: "정리했습니다" }),
        fin: ({ index }) => (index === 0 ? { reply: "@dev 확인" } : { reply: "알겠습니다" }),
      },
    });

    const human = await sendMessage(log.socket, channel.id, "@fin 시작");
    const finRun = await log.until(
      async () => log.states.find((s) => s.agentId === fin.id && s.relayDepth === 0),
      "fin 런(사람이 부름)",
    );
    const denied = await log.until(
      async () => log.created.find((m) => m.kind === "system"),
      "relay_denied 시스템 메시지",
    );
    const finState: RunState = await log.terminal(finRun.id);
    expect(finState.status).toBe("done");
    // 전부 막힌 위임 — fin 을 정리 런으로 한 번 깨워 막힘을 알린다
    const wake = await log.until(
      async () => log.states.find((s) => s.agentId === fin.id && s.gather === true),
      "fin 정리 런",
    );
    await log.terminal(wake.id);

    expect(denied).toMatchObject({
      kind: "system",
      bodyMd: "@fin 은 @dev 를 부를 수 없습니다(허용 목록 밖)",
      systemMeta: {
        kind: "relay_denied",
        relay: { fromAgentId: fin.id, toAgentId: dev.id, sourceRunId: finRun.id, rootMessageId: human.id },
      },
    });
    expect(denied.components).toBeUndefined();
    // 막힌 쌍(fin→dev)은 런이 없다
    const deniedRuns = await listRunsRest(live, channel.id);
    expect(deniedRuns.map((r) => [r.agentId, r.triggerKind, r.relayDepth]).sort()).toEqual(
      [
        [fin.id, "mention", 0],
        [fin.id, "gather", 1],
      ].sort(),
    );
    expect(live.plugin.received.map((d) => d.agentId)).toEqual(["fin", "fin"]);
    expect(live.plugin.received[1]?.message.text).toContain("- @dev · 막힘 — 허용하지 않은 짝");

    // 허용된 쌍(dev→fin)은 그대로 릴레이된다
    const human2 = await sendMessage(log.socket, channel.id, "@dev 시작");
    const devRun = await log.until(
      async () => log.states.find((s) => s.agentId === dev.id && s.relayDepth === 0),
      "dev 런(사람이 부름)",
    );
    const finRelay = await log.until(
      async () => log.states.find((s) => s.agentId === fin.id && s.relayDepth === 1 && s.gather !== true),
      "fin 릴레이 런(허용 쌍 dev→fin)",
    );
    const devWake = await log.until(
      async () => log.states.find((s) => s.agentId === dev.id && s.gather === true),
      "dev 정리 런",
    );
    for (const run of [devRun, finRelay, devWake]) expect((await log.terminal(run.id)).status).toBe("done");
    expect(await getRunRest(live, finRelay.id)).toMatchObject({
      agentId: fin.id,
      triggerKind: "relay",
      relayDepth: 1,
      rootMessageId: human2.id,
    });
    const runs = await listRunsRest(live, channel.id);
    expect(runs.map((r) => [r.agentId, r.triggerKind, r.relayDepth]).sort()).toEqual(
      [
        [fin.id, "mention", 0],
        [fin.id, "gather", 1],
        [dev.id, "mention", 0],
        [fin.id, "relay", 1],
        [dev.id, "gather", 1],
      ].sort(),
    );
    expect(live.plugin.received.map((d) => d.agentId)).toEqual(["fin", "fin", "dev", "fin", "dev"]);
    // relay_denied 는 처음 하나뿐이다
    expect(log.created.filter((m) => m.kind === "system")).toHaveLength(1);
    expectNoScenarioErrors(scenario);
  });

  it("그룹 DM(사람 간 DM 스펙 6.3) — @dev 만 런, dev 정본의 @fin 은 fin 릴레이 런(시킨 사람 물려받음), dmAccess 밖의 시킨 사람은 런 없이 시스템 메시지", async () => {
    const { dev, fin } = await setupRelayChannel(live, RELAY_POLICY);
    const kai = await userWithRole(live.app, "kai", "member");
    // 열 때는 참여자 전원이 dmAccess 를 지나야 한다 — 열고 나서 좁힌다
    for (const agent of [dev, fin])
      expect((await rest(live, "PATCH", `/agents/${agent.id}`, { dmAccess: "everyone" })).status).toBe(200);
    const opened = await rest<{ channel: Channel }>(live, "POST", "/directs", {
      userIds: [kai.id],
      agentIds: [dev.id, fin.id],
    });
    expect(opened.status).toBe(200);
    const group = opened.body.channel;
    expect((await rest(live, "PATCH", `/agents/${dev.id}`, { dmAccess: "admins" })).status).toBe(200);
    const log = await openChannelWire(live, group.id, sockets);
    const scenario = createScenario({
      gateway: live.gateway,
      plugin: live.plugin,
      agents: {
        dev: ({ index }) => (index === 0 ? { reply: "@fin 부탁해" } : { reply: "정리했습니다" }),
        fin: () => ({ reply: "확인했습니다" }),
      },
    });

    const quiet = await sendMessage(log.socket, group.id, "멘션 없는 글");
    const human = await sendMessage(log.socket, group.id, "@dev 시작", {
      conversationId: quiet.conversationId,
    });
    const devRun = await log.until(
      async () => log.states.find((s) => s.agentId === dev.id && s.relayDepth === 0),
      "dev 런",
    );
    const finRun = await log.until(
      async () => log.states.find((s) => s.agentId === fin.id && s.relayDepth === 1),
      "fin 릴레이 런",
    );
    // fin 이 끝나면 위임자 dev 가 정리 런으로 한 번 깬다 — 시킨 사람도 물려받는다
    const devWake = await log.until(
      async () => log.states.find((s) => s.agentId === dev.id && s.gather === true),
      "dev 정리 런",
    );
    for (const run of [devRun, finRun, devWake]) expect((await log.terminal(run.id)).status).toBe("done");
    expect(await getRunRequestedBy(live.app.db, devRun.id)).toBe(live.app.ownerUserId);
    expect(await getRunRequestedBy(live.app.db, finRun.id)).toBe(live.app.ownerUserId);
    expect(await getRunRequestedBy(live.app.db, devWake.id)).toBe(live.app.ownerUserId);
    expect(live.plugin.received.map((d) => [d.agentId, d.groupDm])).toEqual([
      ["dev", true],
      ["fin", true],
      ["dev", true],
    ]);

    // member kai 가 시키면 dev(dmAccess admins)는 런 없이 시스템 메시지, 같은 대화는 계속 쓴다
    const kaiSocket = await connectWire(live.app, kai.cookie);
    sockets.push(kaiSocket);
    await sendMessage(kaiSocket, group.id, "@dev 저도요", { conversationId: human.conversationId });
    const blocked = await log.until(
      async () => log.created.find((m) => m.kind === "system"),
      "시킨 사람 관문 시스템 메시지",
    );
    expect(blocked).toMatchObject({
      conversationId: human.conversationId,
      bodyMd: "@dev는 이 요청에 답하지 않았습니다. 요청한 사람이 이 에이전트의 DM 허용 범위 밖입니다",
      systemMeta: { kind: "info" },
    });
    expect((await listRunsRest(live, group.id)).map((r) => r.agentId).sort()).toEqual(
      [dev.id, dev.id, fin.id].sort(),
    );
    expectNoScenarioErrors(scenario);
  });
});
