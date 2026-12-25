import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "@/app/queryClient";
import { subsessionKeys } from "@/features/conversations/cache";
import { useSubsessions } from "@/features/conversations/queries";
import { openclawAdapterStatus, qk, useAgents, usePeople } from "./queries";

const CAPS = { agentsList: true, configSet: true };
const G1 = {
  id: "01a00000-0000-7000-8000-0000000000a1",
  name: "사무실",
  enabled: true,
  gateway: "connected",
  bridge: "connected",
} as const;
const G2 = { ...G1, id: "01a00000-0000-7000-8000-0000000000a2", name: "집" } as const;

describe("openclawAdapterStatus", () => {
  it("어댑터 목록에서 OpenClaw 상태와 그 capabilities 를 한 캐시 값으로 고른다 — 다른 제공자는 무시한다", () => {
    expect(
      openclawAdapterStatus({
        statuses: [
          { provider: "runner", runners: { connected: 1, tokens: 1 } },
          { provider: "openclaw", gateways: [G1, { ...G2, gateway: "reconnecting", bridge: "down" }] },
        ],
        capabilities: { runner: { ...CAPS, configSet: false }, openclaw: CAPS },
      }),
    ).toEqual({
      provider: "openclaw",
      gateways: [G1, { ...G2, gateway: "reconnecting", bridge: "down" }],
      capabilities: CAPS,
    });
  });

  it("OpenClaw 어댑터가 없으면 null", () => {
    expect(
      openclawAdapterStatus({
        statuses: [{ provider: "runner", runners: { connected: 0, tokens: 0 } }],
        capabilities: { runner: CAPS },
      }),
    ).toBeNull();
  });
});

describe("qk 무효화용 앞머리", () => {
  // 앞머리로 무효화하는 자리(재연결 — realtime/handlers)가 리터럴 대신 이 키를 쓴다. 앞머리가 어긋나면 무효화가 아무것도 고르지 않는다
  const startsWith = (key: readonly unknown[], prefix: readonly unknown[]) =>
    prefix.every((part, i) => key[i] === part);
  it("세션 하나·세션 목록 칸 앞머리는 그 키들의 앞머리다", () => {
    expect(startsWith(qk.conversation("c1"), qk.conversationAll)).toBe(true);
    expect(startsWith(qk.conversationList("ch", "open", ""), qk.conversationListAll)).toBe(true);
    expect(startsWith(qk.channelConversationLists("ch"), qk.conversationListAll)).toBe(true);
    // 세션 목록 첫 쪽(`conversations`)은 다른 앞머리다 — 세션 하나 무효화에 끌려가지 않는다
    expect(startsWith(qk.conversations("ch", "open"), qk.conversationAll)).toBe(false);
  });
});

describe("사람·에이전트·서브세션 목록 — 글 줄이 설 때마다 다시 받지 않는다", () => {
  const LISTS = [
    { name: "people", useList: usePeople, key: qk.people, path: "/api/v1/orgs/default/people" },
    { name: "agents", useList: useAgents, key: qk.agents, path: "/api/v1/orgs/default/agents" },
    {
      name: "subsessions",
      useList: () => useSubsessions("ch", "parent"),
      key: subsessionKeys.of("ch", "parent"),
      path: "/api/v1/orgs/default/channels/ch/conversations?status=all&parentId=parent",
    },
  ] as const;
  const fetchMock = vi.fn<typeof fetch>();
  const calls = (path: string) => fetchMock.mock.calls.filter((c) => String(c[0]) === path).length;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ people: [], agents: [], conversations: [] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  /** 가상 목록의 줄 하나처럼 훅을 세운다 — 줄이 화면을 벗어나면 `unmount` */
  const mountRow = (qc: QueryClient, useList: () => unknown) =>
    renderHook(() => useList(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: qc }, children),
    });
  /** 첫 줄을 세워 목록을 받아 둔다 */
  async function loaded(list: (typeof LISTS)[number]) {
    const qc = createQueryClient(() => {});
    const row = mountRow(qc, list.useList);
    await waitFor(() => expect(qc.getQueryState(list.key)?.status).toBe("success"));
    expect(calls(list.path)).toBe(1);
    return { qc, row };
  }

  it.each(LISTS)(
    "$name: 60초 안에 다시 선 줄은 요청하지 않고, 지난 뒤에 선 줄은 다시 받는다",
    async (list) => {
      const { qc, row } = await loaded(list);
      row.unmount();

      vi.setSystemTime(Date.now() + 59_000);
      mountRow(qc, list.useList).unmount();
      mountRow(qc, list.useList).unmount();
      expect(calls(list.path)).toBe(1);

      // wire 가 알리지 않는 변화(프로젝트 이름 등)가 끝내 남지 않게 — 무한이 아니다
      vi.setSystemTime(Date.now() + 2_000);
      mountRow(qc, list.useList);
      await waitFor(() => expect(calls(list.path)).toBe(2));
    },
  );

  it.each(LISTS)("$name: 60초 안이라도 무효화하면 곧바로 다시 받는다", async (list) => {
    const { qc } = await loaded(list);
    void qc.invalidateQueries({ queryKey: list.key, exact: true });
    await waitFor(() => expect(calls(list.path)).toBe(2));
  });

  it.each(LISTS)(
    "$name: 이 화면이 뜨기 전에 받은 값(오프라인 사본)은 방금 것이라도 다시 받는다",
    async (list) => {
      const qc = createQueryClient(() => {});
      // 새로 고침 10초 전에 받은 사본 — 닫혀 있던 사이의 변화는 wire 가 알리지 않는다
      qc.setQueryData(list.key, [], { updatedAt: performance.timeOrigin - 10_000 });
      vi.setSystemTime(performance.timeOrigin + 1_000);
      mountRow(qc, list.useList);
      await waitFor(() => expect(calls(list.path)).toBe(1));
    },
  );

  it("뜬 때는 받은 때와 같은 시계로 잰다 — performance.timeOrigin 이 어긋나도 사본만 낡은 것으로 본다", async () => {
    vi.resetModules();
    const skewed = vi.spyOn(performance, "timeOrigin", "get");
    try {
      const { ROW_LIST_STALE_MS, rowListStaleTime } = await import("./queries");
      const loaded = Date.now();
      const staleTime = (dataUpdatedAt: number) => rowListStaleTime({ state: { dataUpdatedAt } });
      for (const skew of [-3_600_000, 3_600_000]) {
        skewed.mockReturnValue(loaded + skew);
        expect(staleTime(loaded - 10_000)).toBe(0);
        expect(staleTime(loaded + 10_000)).toBe(ROW_LIST_STALE_MS);
      }
    } finally {
      skewed.mockRestore();
      vi.resetModules();
    }
  });
});
