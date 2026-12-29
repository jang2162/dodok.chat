import type { ChannelWork, SidebarLayout } from "@dodok/shared";
import { act, cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "@/app/queryClient";
import { useUnread } from "@/features/reads/useUnread";
import { attachHandlers } from "@/realtime/handlers";
import { createSubscriptions } from "@/realtime/subscriptions";
import { dmChannelOf, dmOf } from "../../../test/dms";
import { createFakeSocket } from "../../../test/fakeSocket";
import { uid } from "../../../test/fixtures";
import { agentOf } from "../../../test/settingsServer";
import { ME, channelOf, json, renderRoute, shellGet } from "../../../test/shellApi";
import { useWorkStore, WORK_APPEAR_MS } from "./store";

// 사이드바의 「작업 중」·「답 필요」 — 서버가 보낸 값만 그리고, 끝나거나 끊기면 남지 않는다

const GENERAL = channelOf(uid(101), { name: "general" });
const RANDOM = channelOf(uid(102), { name: "random" });
const DEV = agentOf(uid(301), "dev", { name: "Dev 봇" });
const CODER = agentOf(uid(302), "coder", { name: "코더" });
const DM_ID = uid(201);
const work = (channelId: string, agentIds: string[], needsReply = false): ChannelWork => ({
  channelId,
  agentIds,
  needsReply,
});
const store = () => useWorkStore.getState();

beforeEach(() => {
  store().reset();
  useUnread.getState().reset();
});
afterEach(() => {
  store().reset();
  useUnread.getState().reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("저장소", () => {
  beforeEach(() => vi.useFakeTimers());

  it("0.5초 이어진 것만 보인다 — 그 전에 끝나면 한 번도 보이지 않는다", () => {
    store().apply(work(GENERAL.id, [DEV.id]));
    vi.advanceTimersByTime(WORK_APPEAR_MS - 1);
    expect(store().byChannel).toEqual({});
    store().apply(work(GENERAL.id, []));
    vi.advanceTimersByTime(WORK_APPEAR_MS * 2);
    expect(store().byChannel).toEqual({});
  });

  it("기다리는 사이 바뀌면 마지막 값이 처음 시작한 때부터 0.5초 뒤에 보인다", () => {
    store().apply(work(GENERAL.id, [DEV.id]));
    vi.advanceTimersByTime(WORK_APPEAR_MS - 100);
    store().apply(work(GENERAL.id, [DEV.id, CODER.id]));
    vi.advanceTimersByTime(100);
    expect(store().byChannel[GENERAL.id]?.agentIds).toEqual([DEV.id, CODER.id]);
    // 보이는 동안의 변화와 끝은 곧바로
    store().apply(work(GENERAL.id, [], true));
    expect(store().byChannel[GENERAL.id]).toEqual({ agentIds: [], needsReply: true });
    store().apply(work(GENERAL.id, []));
    expect(store().byChannel).toEqual({});
  });

  it("스냅숏은 통째로 바꾸고 곧바로 보인다 — 기다리던 것도 버린다", () => {
    store().applySnapshot([work(GENERAL.id, [DEV.id])]);
    store().apply(work(RANDOM.id, [DEV.id]));
    store().applySnapshot([]);
    vi.advanceTimersByTime(WORK_APPEAR_MS * 2);
    expect(store().byChannel).toEqual({});
  });

  it("끊기면 지운다 — 기다리던 것이 뒤늦게 나타나지 않는다", () => {
    const socket = createFakeSocket();
    const qc = createQueryClient(() => undefined);
    const detach = attachHandlers(socket.wire, {
      queryClient: qc,
      subscriptions: createSubscriptions({ socket: socket.wire, queryClient: qc }),
      onUnauthorized: () => undefined,
      notify: {
        currentChannelId: () => undefined,
        currentConversationId: () => undefined,
        openActivity: () => undefined,
      },
    });
    socket.serverEmit("channel.work.snapshot", { channels: [work(GENERAL.id, [DEV.id])] });
    socket.serverEmit("channel.work", work(RANDOM.id, [DEV.id]));
    expect(Object.keys(store().byChannel)).toEqual([GENERAL.id]);
    socket.serverEmit("disconnect", "transport close");
    vi.advanceTimersByTime(WORK_APPEAR_MS * 2);
    expect(store().byChannel).toEqual({});
    detach();
  });
});

describe("사이드바", () => {
  function stub(layout: SidebarLayout = { sections: [] }) {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const url = String(input);
        if (url === "/api/v1/auth/me") return json(200, ME);
        if (url === "/api/v1/orgs/default/channels") return json(200, { channels: [GENERAL, RANDOM] });
        if (url === "/api/v1/orgs/default/agents") return json(200, { agents: [DEV, CODER] });
        if (url === "/api/v1/orgs/default/dms")
          return json(200, { dms: [dmOf(dmChannelOf(DM_ID, ME.user.id, DEV.id), DEV)] });
        if (url === "/api/v1/orgs/default/sidebar") return json(200, layout);
        return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: url });
      }),
    );
  }
  const snapshot = (...channels: ChannelWork[]) => act(() => store().applySnapshot(channels));
  const link = (name: string | RegExp) => screen.findByRole("link", { name });

  it("이름 뒤에 누가 일하는지 읽히고, 멘션 수와 함께 보인다", async () => {
    stub();
    renderRoute(`/c/${RANDOM.id}`);
    await link("general");
    snapshot(work(GENERAL.id, [DEV.id, CODER.id]));
    const row = await link(/^general\s*\(@dev, @coder 작업 중\)$/);
    expect(row.querySelector("[data-work=working]")).toHaveTextContent("2");
    act(() =>
      useUnread.getState().applySnapshot({
        conversations: [
          {
            conversationId: uid(21),
            channelId: GENERAL.id,
            lastReadSeq: 0,
            latestSeq: 3,
            unread: true,
            mentions: 2,
          },
        ],
        channels: [GENERAL.id, RANDOM.id],
      }),
    );
    const both = await link(/^general\s*\(안 읽음\)\s*\(@dev, @coder 작업 중\)\s*\(멘션 2개\)$/);
    // 멘션 수가 맨 끝이다
    const marks = both.querySelectorAll("[data-work], [data-mention-badge]");
    expect([...marks].at(-1)).toHaveAttribute("data-mention-badge");
  });

  it("「답 필요」는 작업 중 대신 보이고, 값이 없는 줄에는 아무것도 없다", async () => {
    stub();
    renderRoute(`/c/${RANDOM.id}`);
    await link("general");
    snapshot(work(GENERAL.id, [DEV.id], true));
    const row = await link(/^general\s*\(답 필요\)$/);
    expect(row.querySelector("[data-work=working]")).toBeNull();
    expect((await link("random")).querySelector("[data-work]")).toBeNull();
  });

  it("DM 줄에도 보인다 — 다른 대화에서 일하는 것은 이 줄에 붙지 않는다", async () => {
    stub();
    renderRoute(`/c/${DM_ID}`);
    snapshot(work(GENERAL.id, [DEV.id]));
    const dms = await screen.findByRole("navigation", { name: "다이렉트 메시지" });
    const row = await within(dms).findByRole("link", { name: /Dev 봇/ });
    expect(row.querySelector("[data-work]")).toBeNull();
    snapshot(work(DM_ID, [DEV.id]));
    expect(row).toHaveAccessibleName(/Dev 봇.*\(@dev 작업 중\)/);
  });

  it("접은 섹션의 머리에는 안의 채널을 모아 보이고, 펴면 줄에만 보인다", async () => {
    const section = (collapsed: boolean) => ({
      sections: [{ id: uid(9_001), name: "업무", collapsed, items: [GENERAL.id, RANDOM.id] }],
    });
    stub(section(true));
    renderRoute("/files");
    const head = await screen.findByRole("button", { name: "업무" });
    snapshot(work(GENERAL.id, [DEV.id]), work(RANDOM.id, [DEV.id, CODER.id]));
    expect(head).toHaveAccessibleName(/^업무\s*\(@dev, @coder 작업 중\)$/);
    snapshot(work(GENERAL.id, [DEV.id]), work(RANDOM.id, [CODER.id], true));
    expect(head).toHaveAccessibleName(/^업무\s*\(답 필요\)$/);
    cleanup();
    stub(section(false));
    renderRoute("/files");
    await link(/^random\s*\(답 필요\)$/);
    expect(await screen.findByRole("button", { name: "업무" })).toBeInTheDocument();
  });
});
