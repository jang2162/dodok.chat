import type { Conversation, SessionGroup, SessionLayout } from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useUnread } from "@/features/reads/useUnread";
import { attachHandlers } from "@/realtime/handlers";
import { createSubscriptions } from "@/realtime/subscriptions";
import { createFakeSocket } from "../../../test/fakeSocket";
import { CH, uid, USER } from "../../../test/fixtures";
import { authorsClient, renderWithClient } from "../../../test/messages";
import { channelOf, conversationOf, json, shellGet } from "../../../test/shellApi";
import { byActivity } from "./cache";
import { ConversationList } from "./ConversationList";

// 세션 고정과 그룹의 화면(세션 그룹 계획 Task 4·5). 세션 n 은 제목 「세션 n」, 활동 시각은 n 이 작을수록 최근이다

const id = (n: number) => uid(5_000 + n);
const G1 = uid(9_001);
const G2 = uid(9_002);
const PAGE = 20;
const NOW = Date.now();
const conv = (n: number, over: Partial<Conversation> = {}): Conversation =>
  conversationOf(CH, {
    id: id(n),
    title: `세션 ${n}`,
    createdBy: { type: "user", id: USER },
    createdAt: new Date(NOW - n * 60_000).toISOString(),
    ...over,
  });
const convs = (count: number) => Array.from({ length: count }, (_, i) => conv(i + 1));
const group = (gid: string, name: string, ns: number[], collapsed = false): SessionGroup => ({
  id: gid,
  name,
  collapsed,
  items: ns.map(id),
});
const layoutOf = (pinned: number[], groups: SessionGroup[] = []): SessionLayout => ({
  pinned: pinned.map(id),
  groups,
});

/** 쪽·커서와 session-layout 을 서버처럼 흉내 낸다 */
function stubServer({
  conversations = [],
  layout = layoutOf([]),
  layoutFails = false,
  failPage,
}: {
  conversations?: Conversation[];
  layout?: SessionLayout;
  layoutFails?: boolean;
  /** 이 쪽(1부터)을 달라는 요청은 실패한다 */
  failPage?: number;
} = {}) {
  const state = { conversations: [...conversations], layout };
  /** 열림 목록에서 달라고 한 쪽(1부터) */
  const asked: number[] = [];
  const puts: SessionLayout[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `/api/v1/channels/${CH}/session-layout`) {
        if (method === "PUT") {
          state.layout = JSON.parse(String(init?.body)) as SessionLayout;
          puts.push(state.layout);
          return json(200, state.layout);
        }
        if (layoutFails) return json(404, { code: "NOT_FOUND", message: "no route" });
        const placed = new Set([...state.layout.pinned, ...state.layout.groups.flatMap((g) => g.items)]);
        return json(200, {
          layout: state.layout,
          conversations: state.conversations.filter((c) => placed.has(c.id)),
        });
      }
      const list = /^\/api\/v1\/channels\/[^/]+\/conversations\?(.*)$/.exec(url);
      if (list) {
        const params = new URLSearchParams(list[1]);
        const parentId = params.get("parentId");
        const status = params.get("status");
        const q = params.get("q") ?? "";
        const rows = state.conversations
          .filter((c) => (c.subsession?.parentConversationId ?? null) === parentId)
          .filter((c) => status === "all" || (status === "closed") === (c.closedAt !== undefined))
          .filter((c) => c.title.includes(q))
          .sort(byActivity);
        const start = Number(params.get("cursor") ?? "0");
        const page = start / PAGE + 1;
        if (status === "open" && q === "" && parentId === null) {
          asked.push(page);
          if (page === failPage) return json(500, { code: "INTERNAL", message: "x" });
        }
        const next = start + PAGE;
        return json(200, {
          conversations: rows.slice(start, next),
          ...(next < rows.length ? { nextCursor: String(next) } : {}),
        });
      }
      const one = /^\/api\/v1\/conversations\/([^/?]+)$/.exec(url);
      const found = one && state.conversations.find((c) => c.id === one[1]);
      if (found) return json(200, { conversation: found });
      if (url === `/api/v1/channels/${CH}`) return json(200, { channel: channelOf(CH) });
      return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: url });
    }),
  );
  return { state, asked, puts };
}

let detach: (() => void) | undefined;
let emit: (event: string, ...payload: unknown[]) => void;
/** 목록 칸을 띄운다 — 다른 탭·사람의 변경은 실제 핸들러로 온다 */
function open({
  current = 1,
  byDate = false,
  inSheet = false,
  retry = true,
}: {
  current?: number;
  byDate?: boolean;
  inSheet?: boolean;
  /** 앱 공통의 5xx 다시 시도(2회, 몇 초) — 끄면 실패가 곧바로 화면에 온다 */
  retry?: boolean;
} = {}) {
  const qc: QueryClient = authorsClient();
  if (!retry) qc.setDefaultOptions({ queries: { ...qc.getDefaultOptions().queries, retry: false } });
  const fake = createFakeSocket();
  fake.socket.connected = true;
  fake.socket.active = true;
  detach = attachHandlers(fake.wire, {
    queryClient: qc,
    subscriptions: createSubscriptions({ socket: fake.wire, queryClient: qc }),
    onUnauthorized: () => undefined,
    notify: {
      currentChannelId: () => undefined,
      currentConversationId: () => undefined,
      openActivity: () => {},
    },
  });
  emit = (event, ...payload) => act(() => fake.serverEmit(event, ...payload));
  return renderWithClient(
    <ConversationList channelId={CH} conversationId={id(current)} byDate={byDate} inSheet={inSheet} />,
    qc,
  );
}
afterEach(() => {
  detach?.();
  detach = undefined;
  useUnread.getState().reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const zone = (name: string) => screen.queryByRole("group", { name });
const titlesIn = (el: HTMLElement) =>
  within(el)
    .queryAllByRole("link")
    .flatMap((a) => /세션 \d+/.exec(a.textContent ?? "") ?? []);
/** 묶음의 줄 번호 — 묶음이 없으면 null */
const rows = (name: string) => {
  const el = zone(name);
  return el && titlesIn(el).map((t) => Number(t.slice(3)));
};
/** 칸 전체의 줄 번호(화면 순서) */
const all = () => titlesIn(screen.getByTestId("conversation-list")).map((t) => Number(t.slice(3)));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const menuButton = (n: number) => screen.getByRole("button", { name: `세션 ${n} 메뉴` });
/**
 * 메뉴를 연다 — 초점을 먼저 준다. jsdom 은 초점을 가진 요소가 사라진 뒤의 첫 focus() 에서 window 에 blur 를 내고, Radix 메뉴는 그것을
 * 창을 떠난 것으로 보고 닫는다(실제 브라우저에는 없다)
 */
async function openMenu(user: ReturnType<typeof userEvent.setup>, button: HTMLElement) {
  act(() => button.focus());
  await user.click(button);
}
async function pick(user: ReturnType<typeof userEvent.setup>, n: number, item: string) {
  await openMenu(user, menuButton(n));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}
const dot = (name: string) => zone(name)?.querySelector("[data-section-unread]") ?? null;
const unreadOf = (over: Record<number, { unread?: boolean; mentions?: number }>) =>
  useUnread.setState({
    ready: true,
    byConversation: Object.fromEntries(
      Object.entries(over).map(([n, v]) => [
        id(Number(n)),
        { channelId: CH, lastReadSeq: 0, seenSeq: 3, unread: false, mentions: 0, ...v },
      ]),
    ),
  });

describe("세션 고정과 그룹 — 그리기", () => {
  it("고정도 그룹도 없으면 머리 없이 지금 모양 그대로이고 「그룹」 단추만 더 보인다", async () => {
    stubServer({ conversations: convs(3) });
    open();
    expect(await screen.findByRole("button", { name: "그룹 만들기" })).toHaveTextContent("그룹");
    expect(all()).toEqual([1, 2, 3]);
    expect(zone("고정")).toBeNull();
    expect(zone("나머지")).toBeNull();
    expect(screen.queryByRole("heading", { name: "나머지", hidden: true })).toBeNull();
  });

  it("둘째 쪽에만 있는 세션이 고정돼 있으면 처음부터 「고정」에 보인다 — 순서는 고정 → 그룹 → 나머지", async () => {
    stubServer({ conversations: convs(30), layout: layoutOf([27], [group(G1, "문서", [3, 2])]) });
    open();
    await waitFor(() => expect(rows("고정")).toEqual([27]));
    expect(rows("문서")).toEqual([3, 2]);
    expect(rows("나머지")).toEqual([1, ...range(4, 20)]);
    expect(all()).toEqual([27, 3, 2, 1, ...range(4, 20)]);
  });

  it("닫으면 그룹에서 사라지고 다시 열면 같은 자리로 온다", async () => {
    stubServer({ conversations: convs(4), layout: layoutOf([], [group(G1, "문서", [2, 3, 4])]) });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([2, 3, 4]));
    emit("conversation.updated", { conversation: conv(3, { closedAt: new Date(NOW).toISOString() }) });
    await waitFor(() => expect(rows("문서")).toEqual([2, 4]));
    expect(rows("나머지")).toEqual([1]);
    emit("conversation.updated", { conversation: conv(3) });
    await waitFor(() => expect(rows("문서")).toEqual([2, 3, 4]));
  });

  it("「닫힘」과 제목 검색 중에는 묶지 않는다 — 검색 결과 줄에는 「⋯」가 있고 「닫힘」 줄에는 없다", async () => {
    const user = userEvent.setup();
    stubServer({
      conversations: [...convs(3), conv(4, { closedAt: new Date(NOW).toISOString() })],
      layout: layoutOf([1], [group(G1, "문서", [2, 4])]),
    });
    open();
    await waitFor(() => expect(rows("고정")).toEqual([1]));
    await user.type(screen.getByRole("searchbox"), "세션 2");
    await waitFor(() => expect(all()).toEqual([2]));
    for (const name of ["고정", "문서", "나머지"]) expect(zone(name)).toBeNull();
    expect(menuButton(2)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "그룹 만들기" })).toBeNull();
    await user.clear(screen.getByRole("searchbox"));
    await user.click(screen.getByRole("button", { name: "닫힘" }));
    await waitFor(() => expect(all()).toEqual([4]));
    for (const name of ["고정", "문서", "나머지"]) expect(zone(name)).toBeNull();
    expect(screen.queryByRole("button", { name: "세션 4 메뉴" })).toBeNull();
    expect(screen.queryByRole("button", { name: "그룹 만들기" })).toBeNull();
  });

  it("에이전트 DM — 날짜 머리는 「나머지」 안에 남고 고정·그룹에는 없다", async () => {
    stubServer({ conversations: convs(3), layout: layoutOf([1], [group(G1, "문서", [2])]) });
    open({ byDate: true });
    await waitFor(() => expect(rows("고정")).toEqual([1]));
    const label = new Date(NOW - 3 * 60_000).getDate() === new Date().getDate() ? "오늘" : "어제";
    const rest = within(zone("나머지") as HTMLElement).getByRole("group", { name: label });
    expect(titlesIn(rest)).toEqual(["세션 3"]);
    expect(screen.getAllByRole("group", { name: /오늘|어제/ })).toHaveLength(1);
  });

  it("배치를 받지 못하면 지금 목록 그대로 — 「그룹」·「⋯」가 없고 저장하지 않는다", async () => {
    const server = stubServer({
      conversations: convs(3),
      layout: layoutOf([3], [group(G1, "문서", [2])]),
      layoutFails: true,
    });
    open();
    await waitFor(() => expect(all()).toEqual([1, 2, 3]));
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: "그룹 만들기" })).toBeNull();
    expect(screen.queryByRole("button", { name: /메뉴$/ })).toBeNull();
    expect(zone("고정")).toBeNull();
    expect(server.puts).toEqual([]);
  });

  it("그룹만 있고 열린 세션이 없어도 그룹 머리는 보인다", async () => {
    stubServer({ layout: layoutOf([], [group(G1, "문서", [])]) });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([]));
    expect(screen.queryByText("열린 세션이 없습니다.")).toBeNull();
  });
});

describe("세션 고정과 그룹 — 메뉴", () => {
  it("「상단에 고정」 → PUT 한 번, 줄이 「고정」으로. 「고정 풀기」 → 들어 있던 그룹의 그 자리로", async () => {
    const user = userEvent.setup();
    const server = stubServer({
      conversations: convs(4),
      layout: layoutOf([], [group(G1, "문서", [2, 3])]),
    });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([2, 3]));
    await pick(user, 2, "상단에 고정");
    await waitFor(() => expect(rows("고정")).toEqual([2]));
    expect(rows("문서")).toEqual([3]);
    await waitFor(() => expect(server.puts).toEqual([layoutOf([2], [group(G1, "문서", [2, 3])])]));
    // 줄이 다른 묶음으로 옮겨 그려져도 초점은 그 줄에 남는다
    await waitFor(() => expect(menuButton(2)).toHaveFocus());
    await pick(user, 2, "고정 풀기");
    await waitFor(() => expect(rows("문서")).toEqual([2, 3]));
    expect(zone("고정")).toBeNull();
    await waitFor(() => expect(server.puts).toHaveLength(2));
  });

  it("그룹이 없고 첫 쪽에 없던 세션의 고정을 풀면 「나머지」에 곧바로 보인다", async () => {
    const user = userEvent.setup();
    stubServer({ conversations: convs(30), layout: layoutOf([27], [group(G1, "문서", [])]) });
    open();
    await waitFor(() => expect(rows("고정")).toEqual([27]));
    await pick(user, 27, "고정 풀기");
    await waitFor(() => expect(rows("나머지")).toEqual([...range(1, 20), 27]));
  });

  it("검색으로 찾은(첫 쪽에 없는) 세션을 고정하면 검색을 지운 뒤 「고정」에 보인다", async () => {
    const user = userEvent.setup();
    const server = stubServer({ conversations: convs(30) });
    open();
    await screen.findByRole("button", { name: "그룹 만들기" });
    await user.type(screen.getByRole("searchbox"), "세션 27");
    await waitFor(() => expect(all()).toEqual([27]));
    await pick(user, 27, "상단에 고정");
    await waitFor(() => expect(server.puts).toEqual([layoutOf([27])]));
    await user.clear(screen.getByRole("searchbox"));
    await waitFor(() => expect(rows("고정")).toEqual([27]));
    expect(rows("나머지")).toEqual(range(1, 20));
  });

  it("「그룹으로 옮기기」 — 지금 그룹은 빼고 보이고, 옮기면 맨 아래. 그룹에 들었을 때만 「그룹에서 빼기」", async () => {
    const user = userEvent.setup();
    const server = stubServer({
      conversations: convs(4),
      layout: layoutOf([], [group(G1, "문서", [2]), group(G2, "개편", [3])]),
    });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([2]));
    await openMenu(user, menuButton(2));
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual([
      "상단에 고정",
      "개편",
      "새 그룹…",
      "그룹에서 빼기",
    ]);
    expect(screen.getByText("그룹으로 옮기기")).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "개편" }));
    await waitFor(() => expect(rows("개편")).toEqual([3, 2]));
    await pick(user, 2, "그룹에서 빼기");
    await waitFor(() => expect(rows("나머지")).toEqual([1, 2, 4]));
    await openMenu(user, menuButton(4));
    expect(screen.queryByRole("menuitem", { name: "그룹에서 빼기" })).toBeNull();
    await waitFor(() => expect(server.puts).toHaveLength(2));
  });

  it("「새 그룹…」 → 만들면서 넣기는 PUT 한 번", async () => {
    const user = userEvent.setup();
    const server = stubServer({ conversations: convs(3) });
    open();
    await screen.findByRole("button", { name: "그룹 만들기" });
    await pick(user, 2, "새 그룹…");
    const dialog = await screen.findByRole("dialog", { name: "새 그룹" });
    await user.type(within(dialog).getByLabelText("이름"), " 로그인 개편 ");
    await user.click(within(dialog).getByRole("button", { name: "만들기" }));
    await waitFor(() => expect(rows("로그인 개편")).toEqual([2]));
    expect(rows("나머지")).toEqual([1, 3]);
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.groups).toMatchObject([{ name: "로그인 개편", items: [id(2)], collapsed: false }]);
  });

  it("「＋ 그룹」 → 대화상자 → 맨 아래에 빈 그룹. 50개면 잠긴다", async () => {
    const user = userEvent.setup();
    const server = stubServer({
      conversations: convs(2),
      layout: layoutOf(
        [],
        range(1, 49).map((n) => group(uid(9_100 + n), `그룹${n}`, [])),
      ),
    });
    open();
    const add = await screen.findByRole("button", { name: "그룹 만들기" });
    await user.click(add);
    const dialog = await screen.findByRole("dialog", { name: "새 그룹" });
    await user.type(within(dialog).getByLabelText("이름"), "마지막");
    await user.click(within(dialog).getByRole("button", { name: "만들기" }));
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.groups.at(-1)).toMatchObject({ name: "마지막", items: [], collapsed: false });
    expect(add).toBeDisabled();
    await openMenu(user, menuButton(1));
    expect(screen.getByRole("menuitem", { name: "새 그룹…" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "마지막" })).not.toHaveAttribute("aria-disabled");
  });

  it("500개가 찼으면 안 든 세션의 고정·옮기기가 잠기고, 든 세션은 그대로 바꿀 수 있다", async () => {
    const user = userEvent.setup();
    stubServer({
      conversations: convs(2),
      layout: layoutOf([], [group(G1, "문서", [1, ...range(101, 599)]), group(G2, "개편", [])]),
    });
    open({ current: 2 });
    await waitFor(() => expect(rows("문서")).toEqual([1]));
    const locked = async (n: number) => {
      await openMenu(user, menuButton(n));
      const out = screen
        .getAllByRole("menuitem")
        .filter((m) => m.getAttribute("aria-disabled") === "true")
        .map((m) => m.textContent);
      await user.keyboard("[Escape]");
      return out;
    };
    expect(await locked(2)).toEqual(["상단에 고정", "문서", "개편", "새 그룹…"]);
    expect(await locked(1)).toEqual([]);
  });

  it("그룹 머리 — 접기 저장, 이름 바꾸기, 위로·아래로, 지우면 안의 줄은 「나머지」로", async () => {
    const user = userEvent.setup();
    const server = stubServer({
      conversations: convs(4),
      layout: layoutOf([], [group(G1, "문서", [2]), group(G2, "개편", [3])]),
    });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([2]));
    const menu = async (name: string, item: string) => {
      await openMenu(user, screen.getByRole("button", { name: `${name} 그룹 메뉴` }));
      await user.click(await screen.findByRole("menuitem", { name: item }));
    };
    await user.click(screen.getByRole("button", { name: "문서" }));
    expect(rows("문서")).toEqual([]);
    await waitFor(() => expect(server.puts.at(-1)?.groups[0]?.collapsed).toBe(true));
    await menu("문서", "아래로");
    await waitFor(() => expect(server.puts.at(-1)?.groups.map((g) => g.name)).toEqual(["개편", "문서"]));
    await menu("문서", "위로");
    await waitFor(() => expect(server.puts.at(-1)?.groups.map((g) => g.name)).toEqual(["문서", "개편"]));
    await menu("개편", "이름 바꾸기");
    const input = within(await screen.findByRole("dialog", { name: "그룹 이름 바꾸기" })).getByLabelText(
      "이름",
    );
    await user.clear(input);
    await user.type(input, "로그인{Enter}");
    await waitFor(() => expect(rows("로그인")).toEqual([3]));
    await menu("로그인", "지우기");
    await waitFor(() => expect(rows("나머지")).toEqual([1, 3, 4]));
    expect(server.state.layout.groups.map((g) => g.name)).toEqual(["문서"]);
  });
});

describe("세션 고정과 그룹 — 접힌 그룹", () => {
  it("안 읽은 세션이 있으면 점 — 멘션만 남은 세션도 센다. 펴 있거나 읽으면 없다", async () => {
    stubServer({ conversations: convs(3), layout: layoutOf([], [group(G1, "문서", [2, 3], true)]) });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([]));
    expect(dot("문서")).toBeNull();
    act(() => unreadOf({ 2: { unread: true } }));
    expect(dot("문서")).not.toBeNull();
    act(() => unreadOf({ 3: { mentions: 1 } }));
    expect(dot("문서")).not.toBeNull();
    act(() => unreadOf({ 1: { unread: true } }));
    expect(dot("문서")).toBeNull();
  });

  it("지금 세션의 줄은 보인다 — 보이는 줄만 안 읽었으면 점이 없다", async () => {
    stubServer({ conversations: convs(3), layout: layoutOf([], [group(G1, "문서", [2, 3], true)]) });
    open({ current: 3 });
    await waitFor(() => expect(rows("문서")).toEqual([3]));
    act(() => unreadOf({ 3: { unread: true } }));
    expect(dot("문서")).toBeNull();
    act(() => unreadOf({ 2: { unread: true } }));
    expect(dot("문서")).not.toBeNull();
  });

  it("지금 세션이 서브세션이면 그 부모 줄이 보인다", async () => {
    const child = conv(9, {
      title: "자식",
      subsession: {
        parentConversationId: id(2),
        state: "active",
        openedBy: { type: "user", id: USER },
        agentId: uid(11),
      } as unknown as Conversation["subsession"],
    });
    stubServer({
      conversations: [conv(1), conv(2, { subsessionCount: 1 }), conv(3), child],
      layout: layoutOf([], [group(G1, "문서", [2, 3], true)]),
    });
    open({ current: 9 });
    await waitFor(() => expect(rows("문서")).toEqual([2]));
    expect(await within(zone("문서") as HTMLElement).findByRole("link", { name: /자식/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });
});

describe("세션 고정과 그룹 — 「나머지」 채우기", () => {
  it("첫 쪽이 모두 그룹에 들었으면 둘째 쪽을 저절로 받고, 10줄이 차면 멈춘다", async () => {
    const server = stubServer({
      conversations: convs(70),
      layout: layoutOf([], [group(G1, "문서", range(1, 20))]),
    });
    open();
    await waitFor(() => expect(rows("나머지")).toEqual(range(21, 40)));
    await act(async () => undefined);
    expect(server.asked).toEqual([1, 2]);
    expect(screen.getByRole("button", { name: "더 보기" })).toBeEnabled();
  });

  it("다섯 쪽까지만 잇는다 — 여섯째 쪽은 「더 보기」로", async () => {
    const user = userEvent.setup();
    const server = stubServer({
      conversations: convs(130),
      layout: layoutOf([], [group(G1, "문서", range(1, 120), true)]),
    });
    open();
    await waitFor(() => expect(server.asked).toEqual([1, 2, 3, 4, 5]));
    const more = await screen.findByRole("button", { name: "더 보기" });
    await act(async () => undefined);
    expect(server.asked).toHaveLength(5);
    await user.click(more);
    await waitFor(() => expect(server.asked).toEqual([1, 2, 3, 4, 5, 6]));
    await screen.findByRole("button", { name: "더 보기" });
    await act(async () => undefined);
    expect(server.asked).toHaveLength(6);
  });

  it("다음 쪽이 실패하면 되풀이하지 않고 「더 보기」가 남는다", async () => {
    const server = stubServer({
      conversations: convs(45),
      layout: layoutOf([], [group(G1, "문서", range(1, 20))]),
      failPage: 2,
    });
    open({ retry: false });
    await waitFor(() => expect(server.asked).toEqual([1, 2]));
    expect(await screen.findByRole("button", { name: "더 보기" })).toBeEnabled();
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(server.asked).toEqual([1, 2]);
    expect(rows("문서")).toEqual(range(1, 20));
  });

  it("고정도 그룹도 없으면 저절로 받지 않는다", async () => {
    const server = stubServer({ conversations: convs(45) });
    open();
    await waitFor(() => expect(all()).toEqual(range(1, 20)));
    for (const n of range(1, 15))
      emit("conversation.updated", { conversation: conv(n, { closedAt: new Date(NOW).toISOString() }) });
    await waitFor(() => expect(all()).toEqual(range(16, 20)));
    await act(async () => undefined);
    expect(server.asked).toEqual([1]);
  });
});
