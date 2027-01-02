/**
 * A2UI 카드 — 실제 서버 + 가짜 플러그인 + wire. 보내기 → 고치기 → 새 탭 → 누르기 → 그 에이전트의 다음 런까지 한 줄로 잰다
 * (A2UI 스펙 3부 「끝난 모습」).
 */
import { dodokSessionKey, type Message } from "@dodok/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createScenario } from "../fakes/scenario";
import { bootLiveApp, type LiveApp } from "../helpers/live-app";
import { openChannelWire, sendMessage, setupRelayChannel, subscribe } from "../helpers/scenario-steps";
import { DEPLOY } from "../helpers/surfaces";
import { connectWire, type WireClient } from "../helpers/wire";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 20_000 });

const progress = (m: Message | undefined) => m?.surface?.message.createSurface.dataModel.done;

describe("A2UI 카드의 전 구간", () => {
  let live: LiveApp;
  const sockets: WireClient[] = [];
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await live.close();
  });

  it("3/8 이 8/8 로 바뀌고 새 탭에서도 8/8 이며, 「중지」 는 다음 런에 stop_deploy 로 간다", async () => {
    live = await bootLiveApp({});
    expect(live.plugin.helloResult?.features).toContain("a2ui");
    const { channel } = await setupRelayChannel(live, { maxRelayTurns: 2, allowPairs: "all" });
    const log = await openChannelWire(live, channel.id, sockets);
    const scenario = createScenario({
      gateway: live.gateway,
      plugin: live.plugin,
      agents: { dev: ({ index }) => ({ reply: `답 ${index}` }) },
    });
    const asked = await sendMessage(log.socket, channel.id, "@dev 배포해줘");
    await log.until(async () => log.created.find((m) => m.bodyMd === "답 0"), "첫 답");

    const { conversationId } = asked;
    const from = { conversationId, agentId: "dev", sessionKey: dodokSessionKey("dev", conversationId) };
    const surface = { format: "express" as const, ttlMs: 60_000, reusable: false };
    const sent = { ...from, text: "배포를 시작했습니다", attachmentIds: [], outboundId: "card-1" };
    const made = await live.plugin.sendOutbound({ ...sent, surface: { ...surface, code: DEPLOY } });
    // 브리지가 기억한 답에도 카드 id 가 있다
    expect(await live.plugin.sendOutbound({ ...sent, surface: { ...surface, code: DEPLOY } })).toEqual(made);
    const { messageId, surfaceId = "" } = made;
    const card = await log.until(async () => log.created.find((m) => m.id === messageId), "카드");
    expect(progress(card)).toBe(3);

    // 틀린 카드와 틀린 수정은 고칠 곳을 적은 문구로 돌아온다
    await expect(
      live.plugin.sendOutbound({
        ...from,
        text: "a",
        attachmentIds: [],
        surface: { ...surface, code: "root = Colum([])" },
      }),
    ).rejects.toThrow("VALIDATION: 1번째 줄: `Colum` 은 없는 부품입니다");
    expect(await live.plugin.updateSurface({ ...from, surfaceId, code: "$/steps/9 = 1" })).toMatchObject({
      ok: false,
      error: { code: "VALIDATION", message: expect.stringContaining("항목이 2개뿐입니다") },
    });
    expect(await live.plugin.updateSurface({ ...from, surfaceId: "srf_none", code: "$/a = 1" })).toEqual({
      ok: false,
      error: { code: "NOT_FOUND", message: "카드가 없습니다" },
    });

    expect(await live.plugin.updateSurface({ ...from, surfaceId, code: "$/done = 8" })).toEqual({
      ok: true,
      data: { surfaceId, revision: 2 },
    });
    await log.until(async () => log.updated.find((m) => m.id === messageId && progress(m) === 8), "8/8");
    const fresh = await connectWire(live.app, live.auth.cookie);
    sockets.push(fresh);
    const page = await subscribe(fresh, channel.id, 0);
    expect(progress(page.messages.find((m) => m.id === messageId))).toBe(8);

    const press = {
      messageId,
      surfaceId,
      sourceComponentId: "stop",
      componentsRevision: 1,
      inputs: {},
      seenContext: { total: 8 },
      seenTexts: ["중지", "배포 중지"],
    };
    // 계약이 막는 것 — 큰 값은 서비스까지 가지 않는다
    expect(
      await log.socket.emitWithAck("surface.action", { ...press, seenContext: { v: "x".repeat(9000) } }),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    const res = await log.socket.emitWithAck("surface.action", press);
    expect(res).toMatchObject({ ok: true });
    const done = await log.until(
      async () => log.updated.find((m) => m.id === messageId && m.interactions.length > 0),
      "누른 기록",
    );
    expect(done.surface?.consumed).toEqual(["stop"]);
    await log.until(async () => log.created.find((m) => m.bodyMd === "답 1"), "누른 뒤의 답");
    const text = scenario.turns[1]?.delivery.message.text ?? "";
    expect(text).toMatch(/^\[dodok a2ui action\] user=@owner — [^\n]+\n\{/);
    expect(JSON.parse(text.split("\n")[1] ?? "")).toMatchObject({
      action: { name: "stop_deploy", surfaceId, context: { total: 8 } },
    });
    expect(scenario.errors).toEqual([]);
  });
});
