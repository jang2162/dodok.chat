import { onlineManager, QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { AppUI } from "@/ui/AppUI";
import { conversationOf, shellGet } from "../../test/shellApi";
import { LAYOUT_KEY, layoutStore } from "./layout/useLayoutWidths";
import { RouteError } from "./RouteError";
import { createQueryClient } from "./queryClient";
import { channelIdOf, conversationIdOf, createAppRouter, isPublicPath, safeNext } from "./router";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ME = { user: { id: "u", handle: "owner" }, workspaceId: "w" };

function renderAt(path: string, queryClient: QueryClient = createQueryClient(() => {})) {
  const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [path] }));
  render(
    <QueryClientProvider client={queryClient}>
      <AppUI router={router}>
        <RouterProvider router={router} />
      </AppUI>
    </QueryClientProvider>,
  );
  return router;
}

it("/auth/me 가 401 이면 /login?next= 로 보낸다", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => json(401, { code: "UNAUTHORIZED", message: "x" })),
  );
  const router = renderAt("/agents");
  expect(await screen.findByRole("heading", { name: "로그인" })).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/login");
  expect(router.state.location.search).toEqual({ next: "/agents" });
});

it("로그인돼 있으면 앱 레이아웃 안의 페이지가 뜬다", async () => {
  vi.stubGlobal(
    "fetch",
    // 셸(사이드바·배너·채널 헤더)이 부르는 조회는 기본 응답, 그 밖은 me
    vi.fn<typeof fetch>(async (input, init) => shellGet(input, init) ?? json(200, ME)),
  );
  renderAt("/agents");
  expect(await screen.findByTestId("page-connection")).toBeInTheDocument();
  expect(screen.getByTestId("app-shell")).toContainElement(screen.getByTestId("page-connection"));
});

it("/c/$channelId/s/$conversationId/settings 는 세션 화면의 Outlet 자리에 설정 패널을 둔다", async () => {
  vi.stubGlobal(
    "fetch",
    // 셸(사이드바·배너·채널 헤더)이 부르는 조회는 기본 응답, 그 밖은 me
    vi.fn<typeof fetch>(async (input, init) => shellGet(input, init) ?? json(200, ME)),
  );
  renderAt("/c/abc/s/abc/settings");
  const settings = await screen.findByTestId("page-channel-panel");
  expect(screen.getByTestId("page-channel")).toContainElement(settings);
});

describe("채널 주소 — 세션으로 넘긴다(채널 세션 스펙 「웹」 장)", () => {
  const SESSION = "01a00000-0000-7000-8000-000000003001";
  /** 셸 기본 응답 + 그 채널의 열린 세션 목록(최근 활동순) — 목록 조회 주소를 모은다 */
  function serve(sessions: Array<{ id: string; lastMessageAt?: string }>) {
    const lists: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (/\/channels\/abc\/conversations/.test(url)) {
          lists.push(url);
          return json(200, { conversations: sessions.map((c) => conversationOf("abc", c)) });
        }
        if (url.startsWith("/api/v1/orgs/default/attachments")) return json(200, { items: [] });
        return shellGet(input, init) ?? json(200, ME);
      }),
    );
    return lists;
  }

  it("/c/<ch> 는 열린 세션 가운데 최근 활동한 것으로 바꿔 간다(replace — 뒤로 가기가 채널 주소에 걸리지 않게)", async () => {
    const lists = serve([{ id: SESSION }, { id: "abc" }]);
    const router = renderAt("/c/abc");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/abc/s/${SESSION}`));
    expect(lists).toEqual(["/api/v1/orgs/default/channels/abc/conversations?status=open"]);
    expect(router.history.length).toBe(1);
  });

  it("글이 없는 세션(막 만든 현황판의 세션)은 건너뛴다 — 만든 때가 최근이라 목록의 맨 위에 온다", async () => {
    serve([{ id: "abc" }, { id: SESSION, lastMessageAt: "2026-12-30T01:00:00.000Z" }]);
    const router = renderAt("/c/abc");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/abc/s/${SESSION}`));
  });

  it("열린 세션이 없으면 새 세션 창(/s/new)으로", async () => {
    serve([]);
    const router = renderAt("/c/abc");
    await waitFor(() => expect(router.state.location.pathname).toBe("/c/abc/s/new"));
    expect(await screen.findByTestId("page-channel")).toBeInTheDocument();
  });

  it("세션 전의 채널 탭 주소(/c/<ch>/settings·activity)는 최근 세션의 같은 탭으로", async () => {
    serve([{ id: SESSION }]);
    const router = renderAt("/c/abc/settings");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/abc/s/${SESSION}/settings`));
    expect(await screen.findByTestId("page-channel-panel")).toBeInTheDocument();
  });

  it("세션 전의 스레드 주소(/c/<ch>/t/<root>)는 그 채널의 「이전 대화」(id = 채널 id)의 스레드로 — 목록을 묻지 않는다", async () => {
    const lists = serve([{ id: SESSION }]);
    const router = renderAt("/c/abc/t/root1");
    await waitFor(() => expect(router.state.location.pathname).toBe("/c/abc/s/abc/t/root1"));
    expect(lists).toEqual([]);
  });

  describe("스레드 주소의 view(UI 시안 06)", () => {
    afterEach(() => {
      window.localStorage.clear();
      layoutStore.reset();
    });

    it("옛 스레드 주소도 view=main 을 넘긴다", async () => {
      serve([{ id: SESSION }]);
      const router = renderAt("/c/abc/t/root1?view=main");
      await waitFor(() => expect(router.state.location.pathname).toBe("/c/abc/s/abc/t/root1"));
      expect(router.state.location.search).toEqual({ view: "main" });
    });

    it("view 는 main 만 메인 보기다 — 다른 값이면 패널로", async () => {
      serve([{ id: SESSION }]);
      renderAt(`/c/abc/s/${SESSION}/t/root1?view=split`);
      expect(await screen.findByTestId("page-channel-panel")).toHaveAttribute("data-panel-tab", "thread");
      expect(screen.queryByTestId("thread-main")).toBeNull();
    });

    it("주소에 view 가 없으면 패널 — 마지막으로 고른 보기가 메인이어도 바꿔 쓰지 않는다(뒤로 가기가 튕기지 않게)", async () => {
      window.localStorage.setItem(LAYOUT_KEY, JSON.stringify({ threadView: "main" }));
      layoutStore.reset();
      serve([{ id: SESSION }]);
      const router = renderAt(`/c/abc/s/${SESSION}/t/root1`);
      expect(await screen.findByTestId("page-channel-panel")).toHaveAttribute("data-panel-tab", "thread");
      expect(router.state.location.search).toEqual({});
      expect(screen.queryByTestId("thread-main")).toBeNull();
    });
  });

  it("/c/<ch>/s/<conv>/files 는 그 세션 화면에 파일 탭, /files 는 전체 화면", async () => {
    serve([{ id: SESSION }]);
    const router = renderAt(`/c/abc/s/${SESSION}/files`);
    expect(await screen.findByTestId("page-channel-panel")).toHaveAttribute("data-panel-tab", "files");
    await act(() => router.navigate({ to: "/files" }));
    expect(await screen.findByTestId("page-files")).toBeInTheDocument();
    expect(screen.queryByTestId("page-channel")).toBeNull();
  });

  it("?m= 메시지 링크 — 세션·스레드 주소가 받고, 그 메시지로 간 뒤 m 만 지운다(스레드의 view=main 은 남는다)", async () => {
    const MID = "01a00000-0000-7000-8000-000000003099";
    const reply = { id: MID, channelId: "abc", conversationId: SESSION, seq: 7, threadRootId: "root1" };
    serve([{ id: SESSION }]);
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      String(input) === `/api/v1/orgs/default/messages/${MID}`
        ? json(200, { message: reply, channelKind: "channel", channelName: "abc", conversationTitle: "t" })
        : base(input, init),
    );
    const router = renderAt(`/c/abc/s/${SESSION}/t/root1?view=main&m=${MID}`);
    await waitFor(() => expect(router.state.location.search).toEqual({ view: "main" }));
    expect(router.state.location.pathname).toBe(`/c/abc/s/${SESSION}/t/root1`);
  });

  it("/c/<ch>/s/<conv>/t/<root> 새로고침은 그 세션과 그 스레드 패널을 연다", async () => {
    serve([{ id: SESSION }]);
    const router = renderAt(`/c/abc/s/${SESSION}/t/root1`);
    const panel = await screen.findByTestId("page-channel-panel");
    expect(panel).toHaveAttribute("data-panel-tab", "thread");
    expect(router.state.location.pathname).toBe(`/c/abc/s/${SESSION}/t/root1`);
  });

  describe("목록을 받을 수 없으면 이 채널의 마지막으로 본 세션(오프라인 사본)으로", () => {
    const SEEN = "01a00000-0000-7000-8000-000000003002";
    const clients: QueryClient[] = [];
    // 연결을 되돌리기 전에 그 테스트의 클라이언트를 비운다 — 쉬던 재시도가 되살아나 다음 테스트의 fetch 를 부르지 않게
    afterEach(() => {
      for (const c of clients.splice(0)) c.clear();
      onlineManager.setOnline(true);
    });

    /** 로그인·사본(그 채널의 마지막으로 본 세션)이 복원된 클라이언트. 목록 재시도는 기다리지 않는다 */
    function restored(seen?: string) {
      const queryClient = createQueryClient(() => {});
      clients.push(queryClient);
      queryClient.setQueryData(qk.me, ME);
      if (seen) queryClient.setQueryData(qk.recentConversations, { abc: seen });
      queryClient.setQueryDefaults(qk.conversations("abc", "open"), { retryDelay: 0 });
      return queryClient;
    }
    /** 셸 기본 응답 + 세션 목록은 `list` 로 — 목록 조회 주소를 모은다 */
    function serveList(list: () => Response | Promise<Response>) {
      const lists: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const url = String(input);
          if (/\/channels\/abc\/conversations/.test(url)) {
            lists.push(url);
            return list();
          }
          return shellGet(input, init) ?? json(200, ME);
        }),
      );
      return lists;
    }
    const offline = () => {
      throw new TypeError("Failed to fetch");
    };

    it("오프라인이면 목록을 묻지 않고(쉬어 멈추지 않게) 사본의 세션으로 바꿔 간다", async () => {
      const lists = serveList(offline);
      onlineManager.setOnline(false);
      const router = renderAt("/c/abc", restored(SEEN));
      await waitFor(() => expect(router.state.location.pathname).toBe(`/c/abc/s/${SEEN}`));
      expect(lists).toEqual([]);
      expect(router.history.length).toBe(1);
    });

    it("오프라인이고 사본도 없으면 넘기지 않고 오프라인임을 말한다 — 연결되면 목록을 받아 넘긴다", async () => {
      let up = false;
      serveList(() =>
        up ? json(200, { conversations: [conversationOf("abc", { id: SESSION })] }) : offline(),
      );
      onlineManager.setOnline(false);
      const router = renderAt("/c/abc", restored());
      expect(await screen.findByText("오프라인이라 이 채널을 열 수 없습니다")).toBeInTheDocument();
      expect(router.state.location.pathname).toBe("/c/abc");

      up = true;
      onlineManager.setOnline(true);
      await waitFor(() => expect(router.state.location.pathname).toBe(`/c/abc/s/${SESSION}`));
    });

    it("온라인인데 서버가 실패하면(5xx·네트워크) 재시도 뒤 사본의 세션으로", async () => {
      const lists = serveList(() => json(503, { code: "INTERNAL", message: "down" }));
      const router = renderAt("/c/abc", restored(SEEN));
      await waitFor(() => expect(router.state.location.pathname).toBe(`/c/abc/s/${SEEN}`));
      expect(lists).toHaveLength(3);
    });

    it("서버가 실패하고 사본도 없으면 넘기지 않고 오류 화면 — 「다시 시도」", async () => {
      serveList(() => json(503, { code: "INTERNAL", message: "down" }));
      const router = renderAt("/c/abc", restored());
      expect(await screen.findByText("채널을 불러오지 못했습니다")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "다시 시도" })).toBeInTheDocument();
      expect(router.state.location.pathname).toBe("/c/abc");
    });

    it("없는 채널(404)은 사본으로 가리지 않는다 — 「채널을 찾을 수 없습니다」", async () => {
      serveList(() => json(404, { code: "NOT_FOUND", message: "channel not found" }));
      const router = renderAt("/c/abc", restored(SEEN));
      expect(await screen.findByText("채널을 찾을 수 없습니다")).toBeInTheDocument();
      expect(router.state.location.pathname).toBe("/c/abc");
    });

    it("묻는 사이 오프라인이 되어도 재시도가 쉬지 않고 실패로 끝나 사본의 세션으로", async () => {
      let fail!: () => void;
      const failed = new Promise<void>((r) => (fail = r));
      serveList(async () => {
        await failed;
        return offline();
      });
      const router = renderAt("/c/abc", restored(SEEN));
      await waitFor(() => expect(router.state.status).toBe("pending"));
      onlineManager.setOnline(false);
      fail();
      await waitFor(() => expect(router.state.location.pathname).toBe(`/c/abc/s/${SEEN}`));
    });
  });

  it("conversationIdOf — 세션 주소의 대화 id(새 세션 창이면 new), 채널 주소·설정이면 없다", () => {
    expect(conversationIdOf(`/c/abc/s/${SESSION}/t/x`)).toBe(SESSION);
    expect(conversationIdOf("/c/abc/s/new")).toBe("new");
    expect(conversationIdOf("/c/abc")).toBeUndefined();
    expect(conversationIdOf("/settings/account")).toBeUndefined();
  });
});

it("/auth/me 가 네트워크 실패면 재시도 뒤 오류 화면 — 「다시 시도」로 복구한다", async () => {
  let up = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    if (!up) throw new TypeError("Failed to fetch");
    return shellGet(input, init) ?? json(200, ME);
  });
  vi.stubGlobal("fetch", fetch);
  // React 오류 경계·라우터가 잡은 오류를 console 에 찍는다 — 예상한 것이라 조용히
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const queryClient = createQueryClient(() => {});
  queryClient.setQueryDefaults(qk.me, { retryDelay: 0 });
  renderAt("/agents", queryClient);

  expect(await screen.findByText("서버에 연결할 수 없습니다")).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(screen.queryByTestId("page-connection")).not.toBeInTheDocument();

  up = true;
  await userEvent.click(screen.getByRole("button", { name: "다시 시도" }));
  expect(await screen.findByTestId("page-connection")).toBeInTheDocument();
});

it("오류 화면은 코드 오류(TypeError)를 서버 연결 문제로 보지 않는다", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const root = createRootRoute({
    beforeLoad: () => {
      throw new TypeError("Cannot read properties of undefined");
    },
    errorComponent: RouteError,
  });
  render(<RouterProvider router={createRouter({ routeTree: root, history: createMemoryHistory() })} />);
  expect(await screen.findByText("화면을 표시할 수 없습니다")).toBeInTheDocument();
});

// 승인 알림이 「같은 채널을 보고 있는가」를 가리는 근거(설계 5.4)
it("channelIdOf 는 채널 경로와 그 아래 탭에서만 채널 id 를 준다", () => {
  expect(channelIdOf("/c/abc")).toBe("abc");
  expect(channelIdOf("/c/abc/activity")).toBe("abc");
  expect(channelIdOf("/c/abc/settings")).toBe("abc");
  for (const other of ["/", "/agents", "/login", "/c", "/c/"]) {
    expect(channelIdOf(other)).toBeUndefined();
  }
});

it("isPublicPath 는 로그인 없이 여는 링크의 화면만 참이다", () => {
  for (const open of ["/join/dit_x", "/reset/drt_x", "/recover", "/setup", "/sign-in/app"])
    expect(isPublicPath(open)).toBe(true);
  for (const other of [
    "/login",
    "/",
    "/c/abc",
    "/joiner/x",
    "/c/join/x",
    "/join",
    "/reset",
    "/sign-in",
    "/sign-in/app/x",
  ])
    expect(isPublicPath(other)).toBe(false);
});

it("safeNext 는 앱 안 경로만 받는다", () => {
  expect(safeNext("/c/abc/settings")).toBe("/c/abc/settings");
  expect(safeNext("/agents?x=1#y")).toBe("/agents?x=1#y");
  expect(safeNext("/")).toBe("/");
  for (const bad of [
    "//evil.example",
    "/\\evil.example",
    "https://evil.example",
    "javascript:alert(1)",
    "agents",
    "",
    "/login",
    "/login?next=/a",
    "/\t/evil.example",
    "/\n/evil.example",
    "/\x00x",
    42,
  ]) {
    expect(safeNext(bad)).toBeUndefined();
  }
  expect(safeNext("/loginx")).toBe("/loginx");
});

it("next 의 제어문자 변형(/\\t/evil.example)은 safeNext 가 버린다 — 로그인 뒤 앱 안 `/` 에 머문다", async () => {
  // 걸러 두지 않으면 @tanstack/history 의 parseHref 가 탭을 지우고 `//` 머리를 접어 앱 안 `/evil.example`(Not Found)로 간다
  vi.stubGlobal(
    "fetch",
    // 셸(사이드바·배너·채널 헤더)이 부르는 조회는 기본 응답, 그 밖은 me
    vi.fn<typeof fetch>(async (input, init) => shellGet(input, init) ?? json(200, ME)),
  );
  const router = renderAt(`/login?next=${encodeURIComponent("/\t/evil.example")}`);
  expect(await screen.findByTestId("page-home")).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/");
  expect(router.history.location.href).toBe("/");
});

it("없는 경로는 한 줄 안내와 첫 화면 링크(defaultNotFoundComponent) — 로그인 여부와 상관없이 셸 밖", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => shellGet(input, init) ?? json(200, ME)),
  );
  renderAt("/nope/deeper");
  expect(await screen.findByRole("heading", { name: "페이지를 찾을 수 없습니다" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "첫 화면으로" })).toHaveAttribute("href", "/");
  expect(screen.queryByTestId("app-shell")).not.toBeInTheDocument();
});
