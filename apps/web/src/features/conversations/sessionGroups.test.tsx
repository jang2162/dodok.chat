import type { Conversation, SessionGroup, SessionLayout } from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "@/ui/toast";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
/** 낮으로 고정한다 — 자정 직후면 몇십 분 전 세션이 어제 것이 되어 줄에 시각 대신 날짜가 붙고, 제목의 번호와 이어 읽힌다 */
const NOW = new Date(2026, 11, 24, 12).getTime();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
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
      if (url === `/api/v1/orgs/default/channels/${CH}/session-layout`) {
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
      const list = /^\/api\/v1\/orgs\/default\/channels\/[^/]+\/conversations\?(.*)$/.exec(url);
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
      const one = /^\/api\/v1\/orgs\/default\/conversations\/([^/?]+)$/.exec(url);
      const found = one && state.conversations.find((c) => c.id === one[1]);
      if (found) return json(200, { conversation: found });
      if (url === `/api/v1/orgs/default/channels/${CH}`) return json(200, { channel: channelOf(CH) });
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
  vi.useRealTimers();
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
 * 메뉴를 키보드로 연다 — jsdom 은 초점을 가진 요소가 사라진 뒤의 첫 focus() 에서 엉뚱한 blur 를 내고, react-aria 는 그것을 메뉴를
 * 떠난 것으로 보고 닫는다(실제 브라우저에는 없다)
 */
async function openMenu(user: ReturnType<typeof userEvent.setup>, button: HTMLElement) {
  act(() => button.focus());
  await user.keyboard("{Enter}");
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
    expect(zone("기타")).toBeNull();
    expect(screen.queryByRole("heading", { name: "기타", hidden: true })).toBeNull();
  });

  it("둘째 쪽에만 있는 세션이 고정돼 있으면 처음부터 「고정」에 보인다 — 순서는 고정 → 그룹 → 나머지", async () => {
    stubServer({ conversations: convs(30), layout: layoutOf([27], [group(G1, "문서", [3, 2])]) });
    open();
    await waitFor(() => expect(rows("고정")).toEqual([27]));
    expect(rows("문서")).toEqual([3, 2]);
    expect(rows("기타")).toEqual([1, ...range(4, 20)]);
    expect(all()).toEqual([27, 3, 2, 1, ...range(4, 20)]);
  });

  it("닫으면 그룹에서 사라지고 다시 열면 같은 자리로 온다", async () => {
    stubServer({ conversations: convs(4), layout: layoutOf([], [group(G1, "문서", [2, 3, 4])]) });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([2, 3, 4]));
    emit("conversation.updated", { conversation: conv(3, { closedAt: new Date(NOW).toISOString() }) });
    await waitFor(() => expect(rows("문서")).toEqual([2, 4]));
    expect(rows("기타")).toEqual([1]);
    emit("conversation.updated", { conversation: conv(3) });
    await waitFor(() => expect(rows("문서")).toEqual([2, 3, 4]));
  });

  it("「닫힘」과 제목 검색 중에는 묶지 않는다 — 「닫힘」 줄의 「⋯」에는 고정과 그룹이 없다", async () => {
    const user = userEvent.setup();
    stubServer({
      conversations: [...convs(3), conv(4, { closedAt: new Date(NOW).toISOString() })],
      layout: layoutOf([1], [group(G1, "문서", [2, 4])]),
    });
    open();
    await waitFor(() => expect(rows("고정")).toEqual([1]));
    await user.type(screen.getByRole("searchbox"), "세션 2");
    await waitFor(() => expect(all()).toEqual([2]));
    for (const name of ["고정", "문서", "기타"]) expect(zone(name)).toBeNull();
    expect(menuButton(2)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "그룹 만들기" })).toBeNull();
    await user.clear(screen.getByRole("searchbox"));
    await user.click(screen.getByRole("radio", { name: "닫힘" }));
    await waitFor(() => expect(all()).toEqual([4]));
    for (const name of ["고정", "문서", "기타"]) expect(zone(name)).toBeNull();
    await openMenu(user, menuButton(4));
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual([
      "다시 열기",
      "목록에서 제거",
      "세션 ID 복사",
    ]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("button", { name: "그룹 만들기" })).toBeNull();
  });

  it("에이전트 DM — 날짜 머리는 「기타」 안에 남고 고정·그룹에는 없다", async () => {
    stubServer({ conversations: convs(3), layout: layoutOf([1], [group(G1, "문서", [2])]) });
    open({ byDate: true });
    await waitFor(() => expect(rows("고정")).toEqual([1]));
    const rest = within(zone("기타") as HTMLElement).getByRole("group", { name: "오늘" });
    expect(titlesIn(rest)).toEqual(["세션 3"]);
    expect(screen.getAllByRole("group", { name: /오늘|어제/ })).toHaveLength(1);
  });

  it("배치를 받지 못하면 지금 목록 그대로 — 「그룹」이 없고 「⋯」에는 이름과 ID 복사, 닫기만, 저장하지 않는다", async () => {
    const server = stubServer({
      conversations: convs(3),
      layout: layoutOf([3], [group(G1, "문서", [2])]),
      layoutFails: true,
    });
    open();
    await waitFor(() => expect(all()).toEqual([1, 2, 3]));
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: "그룹 만들기" })).toBeNull();
    const user = userEvent.setup();
    await openMenu(user, menuButton(1));
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual([
      "이름 바꾸기…",
      "세션 ID 복사",
      "세션 닫기",
    ]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(zone("고정")).toBeNull();
    expect(screen.getByRole("link", { name: /^세션 1/ })).not.toHaveAttribute("aria-roledescription");
    expect(server.puts).toEqual([]);
  });

  it("그룹만 있고 열린 세션이 없어도 그룹 머리는 보인다", async () => {
    stubServer({ layout: layoutOf([], [group(G1, "문서", [])]) });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([]));
    expect(screen.queryByText("열린 세션이 없습니다")).toBeNull();
  });
});

describe("세션 고정과 그룹 — 메뉴", () => {
  it("「상단에 고정」 → PUT 한 번, 줄이 「고정」으로. 「고정 해제」 → 들어 있던 그룹의 그 자리로", async () => {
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
    await pick(user, 2, "고정 해제");
    await waitFor(() => expect(rows("문서")).toEqual([2, 3]));
    expect(zone("고정")).toBeNull();
    await waitFor(() => expect(server.puts).toHaveLength(2));
  });

  it("그룹이 없고 첫 쪽에 없던 세션의 고정을 풀면 「기타」에 곧바로 보인다", async () => {
    const user = userEvent.setup();
    stubServer({ conversations: convs(30), layout: layoutOf([27], [group(G1, "문서", [])]) });
    open();
    await waitFor(() => expect(rows("고정")).toEqual([27]));
    await pick(user, 27, "고정 해제");
    await waitFor(() => expect(rows("기타")).toEqual([...range(1, 20), 27]));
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
    expect(rows("기타")).toEqual(range(1, 20));
  });

  it("「그룹으로 이동」 — 지금 그룹은 빼고 보이고, 옮기면 맨 아래. 그룹에 들었을 때만 「그룹에서 제거」", async () => {
    const user = userEvent.setup();
    const server = stubServer({
      conversations: convs(4),
      layout: layoutOf([], [group(G1, "문서", [2]), group(G2, "개편", [3])]),
    });
    open();
    await waitFor(() => expect(rows("문서")).toEqual([2]));
    await openMenu(user, menuButton(2));
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual([
      "이름 바꾸기…",
      "상단에 고정",
      "개편",
      "새 그룹…",
      "그룹에서 제거",
      "세션 ID 복사",
      "세션 닫기",
    ]);
    expect(screen.getByText("그룹으로 이동")).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "개편" }));
    await waitFor(() => expect(rows("개편")).toEqual([3, 2]));
    await pick(user, 2, "그룹에서 제거");
    await waitFor(() => expect(rows("기타")).toEqual([1, 2, 4]));
    await openMenu(user, menuButton(4));
    expect(screen.queryByRole("menuitem", { name: "그룹에서 제거" })).toBeNull();
    await waitFor(() => expect(server.puts).toHaveLength(2));
  });

  it("「세션 ID 복사」·「서브세션 ID 복사」 — 줄마다 그 세션의 ID 이고 채널 ID 가 아니다", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const child = conv(9, {
      title: "자식",
      subsession: {
        parentConversationId: id(2),
        originMessageId: uid(8_001),
        depth: 1,
        brief: "할 일",
        state: "open",
        agentIds: [],
      },
    });
    stubServer({ conversations: [conv(1), conv(2, { subsessionCount: 1 }), child] });
    open({ current: 9 });
    const sub = await screen.findByRole("button", { name: "자식 메뉴" });
    await pick(user, 2, "세션 ID 복사");
    expect(write.mock.calls).toEqual([[`session:${id(2)}`]]);
    await openMenu(user, sub);
    expect(screen.queryByRole("menuitem", { name: "세션 ID 복사" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "서브세션 ID 복사" }));
    expect(write).toHaveBeenLastCalledWith(`session:${id(9)}`);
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
    expect(rows("기타")).toEqual([1, 3]);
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

  it("그룹 머리 — 접기 저장, 이름 바꾸기, 위로·아래로, 지우면 안의 줄은 「기타」로", async () => {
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
    await menu("문서", "아래로 이동");
    await waitFor(() => expect(server.puts.at(-1)?.groups.map((g) => g.name)).toEqual(["개편", "문서"]));
    await menu("문서", "위로 이동");
    await waitFor(() => expect(server.puts.at(-1)?.groups.map((g) => g.name)).toEqual(["문서", "개편"]));
    await menu("개편", "이름 바꾸기");
    const input = within(await screen.findByRole("dialog", { name: "그룹 이름 바꾸기" })).getByLabelText(
      "이름",
    );
    await user.clear(input);
    await user.type(input, "로그인{Enter}");
    await waitFor(() => expect(rows("로그인")).toEqual([3]));
    await menu("로그인", "삭제");
    const dialog = await screen.findByRole("alertdialog", { name: "‘로그인’ 그룹을 삭제할까요?" });
    expect(dialog).toHaveTextContent("그룹만 삭제되고, 안의 세션은 그대로 남습니다.");
    expect(server.state.layout.groups.map((g) => g.name)).toEqual(["문서", "로그인"]);
    await user.click(within(dialog).getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(rows("기타")).toEqual([1, 3, 4]));
    expect(server.state.layout.groups.map((g) => g.name)).toEqual(["문서"]);
    await waitFor(() => expect(screen.getByRole("button", { name: "문서" })).toHaveFocus());
  });

  it("그룹 「삭제」의 취소와 Esc 는 그대로 두고 초점이 「⋯」로, 마지막 그룹을 지우면 「그룹 만들기」로", async () => {
    const user = userEvent.setup();
    const server = stubServer({ conversations: convs(3), layout: layoutOf([], [group(G1, "문서", [2])]) });
    open({ inSheet: true });
    await waitFor(() => expect(rows("문서")).toEqual([2]));
    const ask = async () => {
      await openMenu(user, screen.getByRole("button", { name: "문서 그룹 메뉴" }));
      await user.click(await screen.findByRole("menuitem", { name: "삭제" }));
      return screen.findByRole("alertdialog");
    };
    for (const cancel of [
      () => user.click(screen.getByRole("button", { name: "취소" })),
      () => user.keyboard("{Escape}"),
    ]) {
      await ask();
      await cancel();
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await waitFor(() => expect(screen.getByRole("button", { name: "문서 그룹 메뉴" })).toHaveFocus());
    }
    expect(server.puts).toEqual([]);
    expect(rows("문서")).toEqual([2]);
    await user.click(within(await ask()).getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(zone("문서")).toBeNull());
    expect(all()).toEqual([1, 2, 3]);
    await waitFor(() => expect(screen.getByRole("button", { name: "그룹 만들기" })).toHaveFocus());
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
        originMessageId: uid(8_001),
        depth: 1,
        brief: "할 일",
        state: "open",
        agentIds: [],
      },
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

describe("세션 고정과 그룹 — 「기타」 채우기", () => {
  it("첫 쪽이 모두 그룹에 들었으면 둘째 쪽을 저절로 받고, 10줄이 차면 멈춘다", async () => {
    const server = stubServer({
      conversations: convs(70),
      layout: layoutOf([], [group(G1, "문서", range(1, 20))]),
    });
    open();
    await waitFor(() => expect(rows("기타")).toEqual(range(21, 40)));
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

describe("세션 고정과 그룹 — 끌어다 놓기(키보드 센서)", () => {
  /** jsdom 은 배치를 계산하지 않는다 — 끌기가 재는 자리([data-dnd-node])마다 문서 순서대로 40px 씩 아래에 둔다(sidebar.test 와 같다) */
  beforeEach(() => {
    const original = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const self = this.hasAttribute("data-dnd-overlay") ? document.querySelector("[data-dragging]") : this;
      if (!self?.hasAttribute("data-dnd-node")) return original.call(this);
      const index = [...document.querySelectorAll("[data-dnd-node]")].indexOf(self);
      return DOMRect.fromRect({ x: 0, y: index * 40, width: 200, height: 32 });
    });
  });

  const linkTo = (n: number) => screen.getByRole("link", { name: new RegExp(`^세션 ${n}(?!\\d)`) });
  const live = () =>
    screen
      .getAllByRole("status")
      .map((el) => el.textContent ?? "")
      .join(" ");
  /** 들고, 화살표를 하나씩 눌러 target 위로 간 뒤 key 로 끝낸다 — 자리는 안내(라이브 영역)가 말한다 */
  async function drag(
    user: ReturnType<typeof userEvent.setup>,
    el: HTMLElement,
    arrow: "ArrowUp" | "ArrowDown",
    target: string,
    key = "Space",
  ) {
    act(() => el.focus());
    await user.keyboard("[Space]");
    await waitFor(() => expect(live()).toMatch(/선택함/));
    for (let i = 0; i < 12 && !live().includes(`→ ${target}`); i++) {
      const before = live();
      await user.keyboard(`[${arrow}]`);
      await waitFor(() => expect(live()).not.toBe(before));
    }
    expect(live()).toContain(`→ ${target}`);
    if (key) await user.keyboard(`[${key}]`);
  }
  /** 고정 1, 문서 [2, 3], 개편 [4], 나머지 5·6 */
  const base = () => ({
    conversations: convs(6),
    layout: layoutOf([1], [group(G1, "문서", [2, 3]), group(G2, "개편", [4])]),
  });
  async function ready(over: Partial<Parameters<typeof stubServer>[0]> = {}, current = 6) {
    const user = userEvent.setup();
    const server = stubServer({ ...base(), ...over });
    open({ current });
    await waitFor(() => expect(rows("문서")).not.toBeNull());
    return { user, server };
  }
  const saved = async (server: ReturnType<typeof stubServer>, expected: SessionLayout) => {
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]).toEqual(expected);
  };

  it("나머지 → 그룹 줄 앞", async () => {
    const { user, server } = await ready();
    await drag(user, linkTo(5), "ArrowUp", "세션 4");
    await saved(server, layoutOf([1], [group(G1, "문서", [2, 3]), group(G2, "개편", [5, 4])]));
    await waitFor(() => expect(rows("개편")).toEqual([5, 4]));
    expect(rows("기타")).toEqual([6]);
  });

  it("그룹 안 순서 — 아래로 옮기면 그 줄 뒤", async () => {
    const { user, server } = await ready();
    await drag(user, linkTo(2), "ArrowDown", "세션 3");
    await saved(server, layoutOf([1], [group(G1, "문서", [3, 2]), group(G2, "개편", [4])]));
  });

  it("그룹 → 다른 그룹 머리는 맨 아래", async () => {
    const { user, server } = await ready();
    await drag(user, linkTo(3), "ArrowDown", "개편");
    await saved(server, layoutOf([1], [group(G1, "문서", [2]), group(G2, "개편", [4, 3])]));
  });

  it("그룹 → 나머지 머리는 그룹에서 빼기", async () => {
    const { user, server } = await ready();
    await drag(user, linkTo(4), "ArrowDown", "기타");
    await saved(server, layoutOf([1], [group(G1, "문서", [2, 3]), group(G2, "개편", [])]));
    await waitFor(() => expect(rows("기타")).toEqual([4, 5, 6]));
  });

  it("그룹 → 고정은 배치의 그룹에 남는다", async () => {
    const { user, server } = await ready();
    await drag(user, linkTo(2), "ArrowUp", "세션 1");
    await saved(server, layoutOf([2, 1], [group(G1, "문서", [2, 3]), group(G2, "개편", [4])]));
    await waitFor(() => expect(rows("고정")).toEqual([2, 1]));
    expect(rows("문서")).toEqual([3]);
  });

  it("고정 → 그룹은 고정을 푼다", async () => {
    const { user, server } = await ready();
    await drag(user, linkTo(1), "ArrowDown", "세션 2");
    await saved(server, layoutOf([], [group(G1, "문서", [1, 2, 3]), group(G2, "개편", [4])]));
    await waitFor(() => expect(zone("고정")).toBeNull());
  });

  it("그룹 순서 — 머리에서 들고 위로. 그룹을 드는 동안 빈 「고정」은 생기지 않는다", async () => {
    const { user, server } = await ready({
      layout: layoutOf([], [group(G1, "문서", [2, 3]), group(G2, "개편", [4])]),
    });
    await drag(user, screen.getByRole("button", { name: "개편" }), "ArrowUp", "문서", "");
    expect(zone("고정")).toBeNull();
    await user.keyboard("[Space]");
    await saved(server, layoutOf([], [group(G2, "개편", [4]), group(G1, "문서", [2, 3])]));
  });

  it("빈 「고정」 — 평소에는 없고, 줄을 드는 동안 놓을 자리가 생기며, 놓으면 고정된다", async () => {
    const { user, server } = await ready({ layout: layoutOf([], [group(G1, "문서", [2])]) });
    expect(zone("고정")).toBeNull();
    await drag(user, linkTo(2), "ArrowUp", "고정", "");
    expect(zone("고정")).not.toBeNull();
    await user.keyboard("[Space]");
    await saved(server, layoutOf([2], [group(G1, "문서", [2])]));
    await waitFor(() => expect(rows("고정")).toEqual([2]));
  });

  it("고정도 그룹도 없을 때도 끌어서 고정할 수 있다", async () => {
    const user = userEvent.setup();
    const server = stubServer({ conversations: convs(2) });
    open();
    await screen.findByRole("button", { name: "그룹 만들기" });
    await drag(user, linkTo(1), "ArrowUp", "고정");
    await saved(server, layoutOf([1]));
    await waitFor(() => expect(rows("기타")).toEqual([2]));
  });

  it("Esc 는 취소 — 저장하지 않고 빈 「고정」도 사라진다", async () => {
    const { user, server } = await ready({ layout: layoutOf([], [group(G1, "문서", [2])]) });
    await drag(user, linkTo(2), "ArrowUp", "고정", "Escape");
    await waitFor(() => expect(live()).toMatch(/이동 취소/));
    expect(zone("고정")).toBeNull();
    expect(server.puts).toEqual([]);
  });

  it("끌기 중 온 me.sessionLayout 은 놓은 뒤 그려지고, 놓은 자리는 새 배치 위에서 정한다", async () => {
    const { user, server } = await ready();
    await drag(user, linkTo(2), "ArrowDown", "세션 3", "");
    const G3 = uid(9_003);
    emit("me.sessionLayout", {
      channelId: CH,
      layout: layoutOf([1], [group(G1, "문서", [3]), group(G2, "개편", [4]), group(G3, "새", [])]),
    });
    expect(zone("새")).toBeNull();
    expect(rows("문서")).toEqual([2, 3]);
    await user.keyboard("[Space]");
    await saved(
      server,
      layoutOf([1], [group(G1, "문서", [3, 2]), group(G2, "개편", [4]), group(G3, "새", [])]),
    );
    await waitFor(() => expect(rows("새")).toEqual([]));
  });

  it("500개가 찬 채 새 세션을 놓으면 저장하지 않고 알린다 — 든 세션은 옮겨진다", async () => {
    const toastError = vi.spyOn(toast, "error");
    const full = [group(G1, "문서", [2, ...range(101, 599)]), group(G2, "개편", [])];
    const { user, server } = await ready({ layout: layoutOf([], full) });
    await drag(user, linkTo(1), "ArrowUp", "개편");
    await waitFor(() => expect(toastError.mock.calls[0]?.[0]).toBe("세션은 500개까지 묶을 수 있습니다"));
    expect(server.puts).toEqual([]);
    await drag(user, linkTo(2), "ArrowDown", "개편");
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.groups[1]?.items).toEqual([id(2)]);
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it("「닫힘」·검색 중에는 끌 수 없다 — 줄에 안내도 없다", async () => {
    const { user } = await ready({
      conversations: [...convs(6), conv(7, { closedAt: new Date(NOW).toISOString() })],
    });
    const DRAGGABLE = ["aria-roledescription", "끌 수 있는 항목"] as const;
    expect(linkTo(2)).toHaveAttribute(...DRAGGABLE);
    await user.type(screen.getByRole("searchbox"), "세션 2");
    await waitFor(() => expect(all()).toEqual([2]));
    expect(linkTo(2)).not.toHaveAttribute("aria-roledescription");
    expect(linkTo(2)).not.toHaveAttribute("aria-describedby");
    await user.clear(screen.getByRole("searchbox"));
    await user.click(screen.getByRole("radio", { name: "닫힘" }));
    await waitFor(() => expect(all()).toEqual([7]));
    expect(linkTo(7)).not.toHaveAttribute("aria-roledescription");
  });

  it("메뉴 항목을 누른 채 움직이거나 대화상자에서 글자를 긁어도 끌기가 시작되지 않는다 — 머리와 줄 자체를 끌면 시작된다", async () => {
    const { user } = await ready();
    /** 마우스로 누른 채 30px 움직인 동안 끌리고 있는가 */
    const scrub = (el: HTMLElement) => {
      fireEvent.mouseDown(el, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.mouseMove(document, { clientX: 40, clientY: 10 });
      const lifted = document.querySelector("[data-dragging]") !== null;
      fireEvent.mouseUp(document);
      return lifted;
    };
    for (const [menu, item] of [
      ["문서 그룹 메뉴", "이름 바꾸기"],
      ["세션 2 메뉴", "새 그룹…"],
    ] as const) {
      await openMenu(user, screen.getByRole("button", { name: menu }));
      const entry = await screen.findByRole("menuitem", { name: item });
      expect(scrub(entry)).toBe(false);
      await user.click(entry);
      expect(scrub(await screen.findByRole("textbox", { name: "이름" }))).toBe(false);
      await user.keyboard("[Escape]");
    }
    expect(scrub(screen.getByRole("button", { name: "문서" }))).toBe(true);
    await waitFor(() => expect(document.querySelector("[data-dragging]")).toBeNull());
    expect(scrub(linkTo(2))).toBe(true);
  });

  describe("마우스로 — 자리는 40px 간격, 줄 높이 32", () => {
    /** y0 에서 눌러 y1 까지 끌고 놓는다 */
    async function mouseDrag(el: HTMLElement, y0: number, y1: number) {
      fireEvent.mouseDown(el, { button: 0, clientX: 10, clientY: y0 });
      fireEvent.mouseMove(document, { clientX: 20, clientY: y0 });
      await waitFor(() => expect(document.querySelector("[data-dragging]")).not.toBeNull());
      await act(async () => undefined);
      fireEvent.mouseMove(document, { clientX: 20, clientY: y1 });
      await waitFor(() => expect(document.querySelector("[data-dnd-overlay]")).not.toBeNull());
      await act(async () => undefined);
      fireEvent.mouseUp(document, { clientX: 20, clientY: y1 });
    }

    it("스크롤할 것이 없는 목록 — 빈 「고정」이 생겨 줄이 밀려도 손이 있는 자리에 놓인다(첫 고정)", async () => {
      const server = stubServer({ conversations: convs(3) });
      open();
      await screen.findByRole("button", { name: "그룹 만들기" });
      // 줄 2 는 40~72, 「고정」은 들면 0~32 에 생긴다
      await mouseDrag(linkTo(2), 56, 16);
      await saved(server, layoutOf([2]));
    });

    it("맨 윗줄을 들었다 바로 놓으면 — 빈 「고정」이 손 밑에 생겨도 고정하지 않는다. 조금이라도 옮겨 놓으면 고정한다", async () => {
      const server = stubServer({ conversations: convs(3) });
      open();
      await screen.findByRole("button", { name: "그룹 만들기" });
      // 줄 1 과 들면 생기는 「고정」이 둘 다 0~32 다
      await mouseDrag(linkTo(1), 5, 5);
      await waitFor(() => expect(zone("고정")).toBeNull());
      await act(async () => undefined);
      expect(server.puts).toEqual([]);
      await mouseDrag(linkTo(1), 5, 10);
      await saved(server, layoutOf([1]));
    });

    it("그룹이 있어도 「고정」 한가운데에 놓으면 첫 그룹이 아니라 「고정」", async () => {
      const { server } = await ready({ layout: layoutOf([], [group(G1, "문서", [1])]) });
      const y = linkTo(5).closest("li")?.getBoundingClientRect().y ?? 0;
      await mouseDrag(linkTo(5), y + 16, 16);
      await saved(server, layoutOf([5], [group(G1, "문서", [1])]));
    });

    it("밀린 목록에서도 그룹의 줄을 들었다 바로 놓으면 순서가 그대로다", async () => {
      const { server } = await ready({ layout: layoutOf([], [group(G1, "문서", [2, 3, 4])]) });
      const y = linkTo(3).closest("li")?.getBoundingClientRect().y ?? 0;
      await mouseDrag(linkTo(3), y + 16, y + 16);
      await waitFor(() => expect(zone("고정")).toBeNull());
      await act(async () => undefined);
      expect(server.puts).toEqual([]);
    });

    it("스크롤로 줄을 손 밑에 붙잡은 목록은 손이 빈 「고정」 위에 있어도 든 줄의 가운데로 판정한다", async () => {
      const spy = vi.mocked(Element.prototype.getBoundingClientRect);
      const placed = spy.getMockImplementation();
      // 빈 「고정」이 생긴 만큼 스크롤된 것처럼 모두 40px 위에 둔다
      spy.mockImplementation(function (this: Element) {
        const rect = placed?.call(this) ?? new DOMRect();
        return zone("고정")
          ? DOMRect.fromRect({ x: rect.x, y: rect.y - 40, width: rect.width, height: rect.height })
          : rect;
      });
      const server = stubServer({ conversations: convs(3) });
      open();
      await screen.findByRole("button", { name: "그룹 만들기" });
      // 줄 1(0~32)을 위 끝에서 잡아 손만 「고정」(-40~-8)에 든다 — 줄의 가운데(5)는 아직 제자리에 가깝다
      await mouseDrag(linkTo(1), 2, -9);
      await waitFor(() => expect(zone("고정")).toBeNull());
      await act(async () => undefined);
      expect(server.puts).toEqual([]);
    });

    it("줄이 밀리지 않는 목록은 지금처럼 든 줄의 가운데로 판정한다", async () => {
      const { server } = await ready();
      const top = (n: number) => linkTo(n).closest("li")?.getBoundingClientRect().y ?? 0;
      // 줄 5 를 아래 끝(30)에서 잡아 손은 줄 4 의 아래 빈틈을 지난 자리, 줄의 가운데는 줄 4 쪽
      await mouseDrag(linkTo(5), top(5) + 30, top(4) + 37);
      await saved(server, layoutOf([1], [group(G1, "문서", [2, 3]), group(G2, "개편", [5, 4])]));
    });
  });

  describe("마우스로 — 빈 「고정」이 생겨 40px 밀린 짧은 목록", () => {
    const top = (el: HTMLElement) => (el.closest("[data-dnd-node]") ?? el).getBoundingClientRect().y;
    const header = (name: string) =>
      screen.getByRole("button", { name: new RegExp(`^${name}`), expanded: true });
    /** 줄 가운데를 잡고 옆으로 들어 `to()` 로 옮긴다 — `to` 는 들어서 밀린 뒤에 잰다. 놓지는 않는다 */
    async function lift(el: HTMLElement, to: () => number) {
      const y0 = top(el) + 16;
      fireEvent.mouseDown(el, { button: 0, clientX: 10, clientY: y0 });
      fireEvent.mouseMove(document, { clientX: 20, clientY: y0 });
      await waitFor(() => expect(document.querySelector("[data-dnd-overlay]")).not.toBeNull());
      await act(async () => undefined);
      const y = to();
      fireEvent.mouseMove(document, { clientX: 20, clientY: y });
      await act(async () => undefined);
      return { y0, y, drop: () => fireEvent.mouseUp(document, { clientX: 20, clientY: y }) };
    }
    const nothingSaved = async (server: { puts: unknown[] }) => {
      await waitFor(() => expect(zone("고정")).toBeNull());
      await act(async () => undefined);
      expect(server.puts).toEqual([]);
    };
    const pinnedEmpty = () => layoutOf([], [group(G1, "문서", [1, 2, 3]), group(G2, "개편", [])]);

    it("빈 그룹의 머리에 놓으면 그 그룹에 들어간다 — 그룹이 여럿이어도 손 밑의 그룹이다", async () => {
      const { server } = await ready({
        layout: layoutOf([], [group(G1, "문서", []), group(G2, "개편", [])]),
      });
      (await lift(linkTo(5), () => top(header("개편")) + 16)).drop();
      await saved(server, layoutOf([], [group(G1, "문서", []), group(G2, "개편", [5])]));
      server.puts.length = 0;
      (await lift(linkTo(6), () => top(header("문서")) + 16)).drop();
      await saved(server, layoutOf([], [group(G1, "문서", [6]), group(G2, "개편", [5])]));
    });

    it("손을 따라가는 이름표도 손 밑에 온다 — 놓이는 자리와 보이는 자리가 같다", async () => {
      await ready({ layout: pinnedEmpty() });
      const { y0, y, drop } = await lift(linkTo(5), () => top(header("개편")) + 16);
      // 이름표의 틀은 밀린 줄의 자리(40px 아래)에서 시작한다
      const overlay = document.querySelector<HTMLElement>("[data-dnd-overlay]")?.parentElement;
      expect(overlay?.style.transform).toContain(`translate3d(10px, ${y - y0 - 40}px, 0)`);
      drop();
    });

    it("그룹 안에서 손 밑의 줄 자리로 순서를 바꾸고, 「기타」에 놓으면 빠진다", async () => {
      const { server } = await ready({ layout: pinnedEmpty() });
      (await lift(linkTo(3), () => top(linkTo(1)) + 16)).drop();
      await saved(server, layoutOf([], [group(G1, "문서", [3, 1, 2]), group(G2, "개편", [])]));
      server.puts.length = 0;
      (await lift(linkTo(1), () => top(linkTo(5)) + 16)).drop();
      await saved(server, layoutOf([], [group(G1, "문서", [3, 2]), group(G2, "개편", [])]));
    });

    it("세로로 들었다 바로 놓아도 순서가 그대로다 — 들리기까지 움직인 만큼은 옮긴 것이 아니다", async () => {
      const { server } = await ready({ layout: pinnedEmpty() });
      const y0 = top(linkTo(2)) + 16;
      for (const dir of [-1, 1]) {
        fireEvent.mouseDown(linkTo(2), { button: 0, clientX: 10, clientY: y0 });
        for (const d of [7, 9]) {
          fireEvent.mouseMove(document, { clientX: 10, clientY: y0 + d * dir });
          await act(async () => undefined);
        }
        expect(document.querySelector("[data-dnd-overlay]")).not.toBeNull();
        fireEvent.mouseUp(document, { clientX: 10, clientY: y0 + 9 * dir });
        await nothingSaved(server);
      }
    });

    it("그룹 머리를 끄는 동안에는 밀리지 않는다 — 이름표는 그대로 손을 따르고 순서가 바뀐다", async () => {
      const { server } = await ready({ layout: pinnedEmpty() });
      const { y0, y, drop } = await lift(header("개편"), () => top(header("문서")) - 40);
      const overlay = document.querySelector<HTMLElement>("[data-dnd-overlay]")?.parentElement;
      expect(overlay?.style.transform).toContain(`translate3d(10px, ${y - y0}px, 0)`);
      drop();
      await saved(server, layoutOf([], [group(G2, "개편", []), group(G1, "문서", [1, 2, 3])]));
    });
  });

  it("줄을 든 채 목록이 사라지면 미루기가 풀린다 — 다른 탭의 배치가 그려지고 다음 저장이 덮지 않는다", async () => {
    const { user, server } = await ready();
    act(() => linkTo(5).focus());
    await user.keyboard("[Space]");
    await waitFor(() => expect(live()).toMatch(/선택함/));
    await user.click(screen.getByRole("radio", { name: "닫힘" }));
    await user.click(screen.getByRole("radio", { name: "열림" }));
    await waitFor(() => expect(rows("고정")).toEqual([1]));
    emit("me.sessionLayout", { channelId: CH, layout: layoutOf([1, 4]) });
    await waitFor(() => expect(rows("고정")).toEqual([1, 4]));
    await pick(user, 6, "상단에 고정");
    await saved(server, layoutOf([1, 4, 6]));
  });

  it("서브세션 줄은 끌리지 않는다 — 부모의 줄만 끌 수 있다", async () => {
    const child = conv(9, {
      title: "자식",
      subsession: {
        parentConversationId: id(2),
        originMessageId: uid(8_001),
        depth: 1,
        brief: "할 일",
        state: "open",
        agentIds: [],
      },
    });
    await ready({ conversations: [conv(1), conv(2, { subsessionCount: 1 }), child] }, 9);
    const link = await screen.findByRole("link", { name: /자식/ });
    expect(link).not.toHaveAttribute("aria-roledescription");
    expect(linkTo(2)).toHaveAttribute("aria-roledescription", "끌 수 있는 항목");
  });
});
