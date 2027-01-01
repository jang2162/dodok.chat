import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutStore } from "@/app/layout/useLayoutWidths";
import { stubMedia } from "../../../test/media";
import { OPS_STATUS_OK, ME, channelOf, json, renderRoute, shellGet } from "../../../test/shellApi";

// 설정 통합 스펙 「설정 통합」 장 — 사이드바 하단은 연결 상태 단추 + 「설정」 하나, 설정은 /settings/<탭> 에서 역할대로

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 셸 기본 응답 + me(역할)·운영 상태. 부른 GET 을 모은다 */
function stubShell({ role = "owner", unacked = { warn: 0, error: 0 } } = {}) {
  const calls: string[] = [];
  let loggedOut = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/api/auth/sign-out") {
      loggedOut = true;
      return json(200, { ok: true });
    }
    if (url === "/api/v1/auth/me")
      return loggedOut
        ? json(401, { code: "UNAUTHORIZED", message: "x" })
        : // 내 계정 탭이 표시 이름 칸을 그린다 — ME 에는 표시 이름이 없다
          json(200, { ...ME, user: { ...ME.user, displayName: "주인" }, role });
    if (url === "/api/v1/orgs/default/ops/status") return json(200, { ...OPS_STATUS_OK, unacked });
    if (url === "/api/v1/orgs/default/channels")
      return json(200, { channels: [channelOf("a", { name: "general" })] });
    return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: "x" });
  });
  vi.stubGlobal("fetch", fetch);
  return { calls, fetch };
}

const sidebar = () => screen.findByRole("complementary");
const tabsNav = () => screen.findByRole("navigation", { name: "설정" });
const tabNames = async () =>
  within(await tabsNav())
    .getAllByRole("link")
    .map((l) => l.textContent?.replace(/\d+$/, "").trim());
const MEMBER_TABS = ["내 계정", "보안", "알림", "에이전트와 연결", "보관한 채널"];
const ADMIN_TABS = [
  "내 계정",
  "보안",
  "알림",
  "에이전트와 연결",
  "업데이트",
  "자동화",
  "멤버",
  "보관한 채널",
  "운영",
];

describe("사이드바 하단", () => {
  it("연결 상태와 「설정」 하나뿐 — 에이전트·멤버·연결·운영·내 계정·로그아웃·알림이 없다", async () => {
    stubShell();
    renderRoute("/c/a");
    const settings = await within(await sidebar()).findByRole("link", { name: /^설정/ });
    expect(settings).toHaveAttribute("href", "/settings");
    for (const name of ["에이전트", "멤버", "연결", /^운영/]) {
      expect(within(await sidebar()).queryByRole("link", { name })).toBeNull();
    }
    for (const name of ["내 계정", "로그아웃", "알림"]) {
      expect(within(await sidebar()).queryByRole("button", { name })).toBeNull();
    }
    // 연결 상태 — wire 없이 띄우므로 「상태 확인 불가」
    expect(
      within(await sidebar()).getByRole("link", {
        name: "상태 확인 불가. Gateway: Gateway 상태 확인 불가, 플러그인: 플러그인 상태 확인 불가",
      }),
    ).toHaveTextContent("상태 확인 불가");
  });

  it("admin 이상이면 「설정」에 확인 안 한 사건 수 배지", async () => {
    stubShell({ role: "admin", unacked: { warn: 2, error: 1 } });
    renderRoute("/c/a");
    const settings = await within(await sidebar()).findByRole("link", { name: /^설정/ });
    await waitFor(() => expect(settings.querySelector("[data-ops-badge]")).toHaveTextContent("3"));
    expect(settings).toHaveAccessibleName(/확인하지 않은 이벤트 3건/);
  });

  it("member 는 배지가 없고 ops API 를 부르지 않는다", async () => {
    const { calls } = stubShell({ role: "member", unacked: { warn: 2, error: 1 } });
    renderRoute("/c/a");
    const settings = await within(await sidebar()).findByRole("link", { name: /^설정/ });
    expect(settings).toHaveAccessibleName("설정");
    expect(settings.querySelector("[data-ops-badge]")).toBeNull();
    expect(calls.filter((c) => c.includes("/ops/"))).toEqual([]);
  });
});

describe("탭 — 역할대로", () => {
  it.each([
    ["member", MEMBER_TABS],
    ["admin", ADMIN_TABS],
    ["owner", ADMIN_TABS],
  ])("%s — %j", async (role, tabs) => {
    stubShell({ role });
    renderRoute("/settings/account");
    await waitFor(async () => expect(await tabNames()).toEqual(tabs));
  });

  // 보이지 않는 탭은 직접 주소로 와도 탭 목록에 끼지 않는다 — 내용 자리만 「권한이 없습니다」
  it.each([
    ["member", "/settings/members", MEMBER_TABS],
    ["member", "/settings/operations", MEMBER_TABS],
    ["member", "/settings/automations", MEMBER_TABS],
  ])("%s 가 숨은 탭 %s 로 직접 오면 — 탭 목록은 %j 그대로", async (role, path, tabs) => {
    stubShell({ role });
    renderRoute(path);
    expect(await screen.findByText(/권한이 없습니다/)).toBeInTheDocument();
    expect(await tabNames()).toEqual(tabs);
    expect(within(await tabsNav()).queryByRole("link", { current: "page" })).not.toBeInTheDocument();
  });

  it("지금 탭은 aria-current=page, 운영 탭에도 배지", async () => {
    stubShell({ unacked: { warn: 1, error: 0 } });
    renderRoute("/settings/members");
    const nav = await tabsNav();
    expect(within(nav).getByRole("link", { name: "멤버" })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: "내 계정" })).not.toHaveAttribute("aria-current");
    const ops = within(nav).getByRole("link", { name: /^운영/ });
    await waitFor(() => expect(ops.querySelector("[data-ops-badge]")).toHaveTextContent("1"));
  });
});

describe("묶음", () => {
  it("나, 에이전트, 워크스페이스로 가르고 보이는 탭이 없는 묶음은 없다", async () => {
    stubShell();
    renderRoute("/settings/account");
    const nav = await tabsNav();
    const names = (group: string) =>
      within(within(nav).getByRole("group", { name: group }))
        .getAllByRole("link")
        .map((l) => l.textContent?.trim());
    expect(names("나")).toEqual(["내 계정", "보안", "알림"]);
    expect(names("에이전트")).toEqual(["에이전트와 연결", "업데이트", "자동화"]);
    expect(names("워크스페이스")).toEqual(["멤버", "보관한 채널", "운영"]);
  });

  it("「업데이트」에 있을 때는 그 탭만 지금 탭이고, 연결 상세에서는 「에이전트와 연결」이다", async () => {
    stubShell();
    const { router } = renderRoute("/settings/connection/updates");
    const nav = await tabsNav();
    const current = () =>
      within(nav)
        .getAllByRole("link", { current: "page" })
        .map((l) => l.textContent?.trim());
    await waitFor(() => expect(current()).toEqual(["업데이트"]));
    await act(() => router.navigate({ to: "/settings/connection/new" }));
    await waitFor(() => expect(current()).toEqual(["에이전트와 연결"]));
  });
});

describe("넓은 화면 — 사이드바 자리의 설정 메뉴", () => {
  const aside = () => screen.getByTestId("app-sidebar");
  const channels = () => screen.queryByRole("navigation", { name: "채널" });

  it("설정에 있는 동안 사이드바가 설정 메뉴가 되고, 「대화로 돌아가기」는 보던 자리로 간다", async () => {
    stubShell();
    const { router } = renderRoute("/c/a/s/a/files?kind=image");
    await userEvent.click(
      await within(await screen.findByTestId("app-sidebar")).findByRole("link", { name: /^설정/ }),
    );
    expect(await within(aside()).findByRole("heading", { name: "설정" })).toBeInTheDocument();
    expect(aside()).toContainElement(await tabsNav());
    expect(channels()).toBeNull();
    // 누른 링크가 사라졌다 — 지금 탭이 초점을 받는다
    await waitFor(() => expect(screen.getByRole("link", { name: "내 계정" })).toHaveFocus());

    await userEvent.click(screen.getByRole("link", { name: "알림" }));
    await screen.findByRole("heading", { level: 1, name: "알림" });
    await userEvent.click(screen.getByRole("link", { name: "대화로 돌아가기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/c/a/s/a/files"));
    expect(router.state.location.search).toEqual({ kind: "image" });
    await waitFor(() => expect(channels()).toBeInTheDocument());
    const settings = within(aside()).getByRole("link", { name: /^설정/ });
    await waitFor(() => expect(settings).toHaveFocus());
  });

  it("설정 주소로 바로 열었으면 「대화로 돌아가기」는 첫 화면으로", async () => {
    stubShell();
    renderRoute("/settings/members");
    expect(await screen.findByRole("link", { name: "대화로 돌아가기" })).toHaveAttribute("href", "/");
  });

  it("데스크톱 앱의 새 버전 줄은 설정에 있는 동안에도 보인다", async () => {
    stubShell();
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: async (cmd: string) => (cmd === "update_state" ? { version: "0.4.0", ready: true } : 0),
      transformCallback: () => 0,
    });
    renderRoute("/settings/account");
    const menu = await sidebar();
    expect(await within(menu).findByRole("button", { name: "업데이트 0.4.0" })).toBeInTheDocument();
    expect(within(menu).getByRole("link", { name: "대화로 돌아가기" })).toBeInTheDocument();
  });

  it("접어 둔 사이드바도 설정에서는 메뉴가 보인다 — 나오면 접힌 그대로다", async () => {
    vi.stubGlobal("innerWidth", 1440);
    layoutStore.setCollapsed(true);
    stubShell();
    const { router } = renderRoute("/settings/account");
    await tabsNav();
    expect(aside()).not.toHaveAttribute("data-collapsed");
    expect(await tabsNav()).toBeVisible();
    await userEvent.keyboard("{Meta>}\\{/Meta}");
    expect(aside()).not.toHaveAttribute("data-collapsed");
    await act(() => router.navigate({ to: "/files" }));
    await waitFor(() => expect(screen.getByTestId("app-sidebar")).toHaveAttribute("data-collapsed"));
    layoutStore.reset();
    window.localStorage.clear();
  });
});

describe("주소", () => {
  // 옛 탭 주소는 「연결」로 — 기록을 바꿔 쓴다(뒤로 가기가 옛 주소에 걸리지 않게)
  it.each(["/agents", "/settings/agents", "/settings/runners"])(
    "옛 %s 는 /settings/connection 으로 넘긴다(replace)",
    async (path) => {
      stubShell();
      const { router, history } = renderRoute("/settings/account");
      await screen.findByRole("heading", { level: 1, name: "내 계정" });
      await act(() => router.navigate({ to: path }));
      expect(await screen.findByTestId("page-connection")).toBeInTheDocument();
      expect(router.state.location.pathname).toBe("/settings/connection");
      // 내 계정 → 연결 둘뿐 — 옛 주소가 기록에 남지 않는다
      expect(history.length).toBe(2);
    },
  );

  it("넓은 화면의 /settings 는 /settings/account 로 넘긴다", async () => {
    stubShell();
    const { router } = renderRoute("/settings");
    expect(await screen.findByRole("heading", { level: 1, name: "내 계정" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings/account");
  });

  it("사이드바 「설정」을 누르면 넓은 화면은 내 계정으로", async () => {
    stubShell();
    const { router } = renderRoute("/c/a");
    await userEvent.click(await within(await sidebar()).findByRole("link", { name: /^설정/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/account"));
  });
});

describe("넓은 화면 레이아웃", () => {
  // jsdom 은 레이아웃을 재지 않는다 — 실제 스크롤은 브라우저 확인이 보고, 여기서는 구조를 고정한다
  it("탭 목록은 고정, 내용 칸만 따로 스크롤한다 — 둘 다 셸의 스크롤 상자 안", async () => {
    stubShell();
    renderRoute("/settings/channels");
    const page = await screen.findByTestId("page-channels");
    const content = screen.getByTestId("settings-content");
    expect(content).toContainElement(page);
    expect(content).toHaveClass("min-h-0", "flex-1", "overflow-y-auto");
    expect(content).not.toContainElement(await tabsNav());
    expect(screen.getByTestId("page-scroll")).toContainElement(content);
  });

  it("탭을 옮기면 초점이 그 탭 내용의 제목으로", async () => {
    stubShell();
    renderRoute("/settings/account");
    await userEvent.click(within(await tabsNav()).getByRole("link", { name: "멤버" }));
    const heading = await screen.findByRole("heading", { level: 1, name: "멤버" });
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it("탭을 옮기면 내용 칸을 맨 위로 돌린다", async () => {
    const scrollTo = vi.spyOn(Element.prototype, "scrollTo");
    stubShell();
    const { router } = renderRoute("/settings/account");
    await screen.findByRole("heading", { level: 1, name: "내 계정" });
    scrollTo.mockClear();
    await act(() => router.navigate({ to: "/settings/connection" }));
    await screen.findByTestId("page-connection");
    await waitFor(() => expect(scrollTo.mock.contexts).toContain(screen.getByTestId("settings-content")));
  });
});

describe("좁은 화면 — 단계 이동", () => {
  it("/settings 는 넘기지 않고 탭 목록 페이지다", async () => {
    stubMedia(true);
    stubShell();
    const { router } = renderRoute("/settings");
    expect(await screen.findByRole("heading", { level: 1, name: "설정" })).toBeInTheDocument();
    expect(await tabNames()).toContain("내 계정");
    expect(router.state.location.pathname).toBe("/settings");
    // 목록 페이지도 사이드바 메뉴 단추가 있다
    expect(screen.getByRole("button", { name: "채널 목록 열기" })).toBeInTheDocument();
  });

  it("탭 → 머리 「← 설정」 → 다른 탭, 뒤로 가기로 거슬러 간다 — 머리는 스크롤에 붙어 있다", async () => {
    stubMedia(true);
    stubShell();
    const { router, history } = renderRoute("/settings");
    await userEvent.click(within(await tabsNav()).getByRole("link", { name: "알림" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/notifications"));
    const heading = await screen.findByRole("heading", { level: 1, name: "알림" });
    await waitFor(() => expect(heading).toHaveFocus());

    const header = screen.getByTestId("settings-header");
    expect(header).toHaveClass("sticky", "top-0");
    // 탭 페이지에는 탭 목록이 없다 — 머리의 메뉴 단추와 「← 설정」
    expect(screen.queryByRole("navigation", { name: "설정" })).toBeNull();
    expect(within(header).getByRole("button", { name: "채널 목록 열기" })).toBeInTheDocument();
    const back = within(header).getByRole("link", { name: "설정" });
    expect(back).toHaveTextContent("← 설정");
    expect(back).toHaveAttribute("href", "/settings");

    await userEvent.click(back);
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "설정" })).toHaveFocus());
    await userEvent.click(within(await tabsNav()).getByRole("link", { name: "에이전트와 연결" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/connection"));
    expect(await screen.findByTestId("page-connection")).toBeInTheDocument();

    act(() => history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
    expect(await tabsNav()).toBeInTheDocument();
    act(() => history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/notifications"));
    expect(await screen.findByRole("heading", { level: 1, name: "알림" })).toBeInTheDocument();
  });

  it("「업데이트」의 머리는 설정으로, 연결 상세의 머리는 「에이전트와 연결」로 돌아간다", async () => {
    stubMedia(true);
    stubShell();
    const { router } = renderRoute("/settings/connection/updates");
    const back = () => within(screen.getByTestId("settings-header")).getByRole("link");
    await screen.findByTestId("settings-header");
    expect(back()).toHaveAttribute("href", "/settings");
    await act(() => router.navigate({ to: "/settings/connection/new" }));
    await waitFor(() => expect(back()).toHaveAttribute("href", "/settings/connection"));
    expect(back()).toHaveTextContent("← 에이전트와 연결");
  });

  it("폭이 넓어지면 /settings 목록 페이지는 내 계정으로 넘어간다", async () => {
    const media = stubMedia(true);
    stubShell();
    const { router } = renderRoute("/settings");
    await screen.findByRole("heading", { level: 1, name: "설정" });
    media.setNarrow(false);
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/account"));
  });
});

describe("내 계정 — 로그아웃", () => {
  it("로그아웃 단추는 POST /api/auth/sign-out 뒤 로그인 화면으로 한 번 간다", async () => {
    const { fetch } = stubShell();
    const { history } = renderRoute("/settings/account");
    const moves: string[] = [];
    history.subscribe(({ location }) => moves.push(location.pathname));
    const page = await screen.findByTestId("page-account");
    await userEvent.click(within(page).getByRole("button", { name: "로그아웃" }));

    expect(await screen.findByRole("heading", { name: "로그인" })).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url]) => String(url) === "/api/auth/sign-out")).toHaveLength(1);
    expect(moves).toEqual(["/login"]);
  });
});
