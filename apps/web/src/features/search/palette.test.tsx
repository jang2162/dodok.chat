import type {
  Agent,
  Channel,
  DocumentSummary,
  FoundConversation,
  Person,
  RecentConversation,
  SearchResult,
  TitleSearchResult,
} from "@dodok/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT, CH, CH2, uid } from "../../../test/fixtures";
import { channelOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";

// 찾기 하나로 — 채널, 세션, 사람과 에이전트, 문서, 메시지. 메시지의 자세한 것은 search.test.tsx
const MIA = uid(50);
const AT = "2027-01-01T00:00:00.000Z";
const session = (n: number, over: Partial<FoundConversation> = {}): FoundConversation => ({
  id: uid(200 + n),
  channelId: CH,
  title: `재고 세션 ${n}`,
  activeAt: AT,
  closed: false,
  subsession: false,
  channelArchived: false,
  ...over,
});
const doc = (over: Partial<DocumentSummary> = {}): DocumentSummary => ({
  id: uid(400),
  channelId: CH,
  conversationId: uid(201),
  conversationTitle: "재고 세션 1",
  title: "재고 정리 안내",
  version: 1,
  author: { type: "user", id: ME.user.id },
  createdAt: AT,
  updatedAt: AT,
  channelArchived: false,
  shared: false,
  ...over,
});

let channels: Channel[];
let agents: Partial<Agent>[];
let people: Partial<Person>[];
let titles: (q: string) => TitleSearchResult | Response | Promise<TitleSearchResult>;
let messages: SearchResult | Response;
let recent: RecentConversation[];
let role: string;
let asked: string[];

const none: TitleSearchResult = {
  conversations: { data: [], more: false },
  documents: { data: [], more: false },
};

beforeEach(() => {
  channels = [channelOf(CH, { name: "재고", topic: "책과 문구" }), channelOf(CH2, { name: "배송" })];
  agents = [
    { id: AGENT, handle: "stock", name: "재고봇", enabled: true, archivedAt: null, dmAccess: "everyone" },
  ];
  people = [
    { id: ME.user.id, handle: "owner", displayName: "재고 담당 나", role: "owner", deactivatedAt: null },
    { id: MIA, handle: "mia", displayName: "재고 미아", role: "member", deactivatedAt: null },
  ];
  titles = () => none;
  messages = { hits: [], limited: false };
  recent = [];
  role = "owner";
  asked = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://x");
      const path = url.pathname.replace("/api/v1/orgs/default", "");
      if (path.startsWith("/search")) asked.push(`${path}${url.search}`);
      if (path === "/api/v1/auth/me") return json(200, { ...ME, role });
      if (path === "/channels" && !url.search) return json(200, { channels });
      if (path === "/agents") return json(200, { agents });
      if (path === "/people") return json(200, { people });
      if (path === "/home/conversations") return json(200, { data: recent });
      if (path === "/search/titles") {
        const found = await titles(url.searchParams.get("q") ?? "");
        return found instanceof Response ? found : json(200, found);
      }
      if (path === "/search") return messages instanceof Response ? messages : json(200, messages);
      if (path === "/directs" && init?.method === "POST")
        return json(200, { channel: channelOf(uid(60), { kind: "direct", name: "direct" }) });
      return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: path });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function open(text = "", at = "/files") {
  const rendered = renderRoute(at);
  await screen.findByRole("link", { name: /재고/ });
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const dialog = await screen.findByRole("dialog", { name: "검색" });
  if (text) await userEvent.setup({ delay: null }).type(within(dialog).getByRole("textbox"), text);
  return { ...rendered, dialog };
}
const group = (name: string) => screen.findByRole("group", { name: new RegExp(`^${name}`) });
const items = (el: HTMLElement) =>
  within(el)
    .getAllByRole("menuitem")
    .map((i) => i.textContent);
const path = (r: { router: { state: { location: { pathname: string } } } }) =>
  r.router.state.location.pathname;

describe("아무것도 치지 않았을 때", () => {
  it("최근 대화를 보인다 — 지금 보는 것은 뺀다", async () => {
    recent = [
      { id: CH, channelId: CH, title: "지금 세션", lastMessageAt: AT },
      { id: uid(202), channelId: CH2, title: "배송 지연", lastMessageAt: AT },
    ];
    const r = await open("", `/c/${CH}/s/${CH}`);
    const list = await group("최근 대화");
    expect(items(list)).toHaveLength(1);
    expect(list).toHaveTextContent("#배송");
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(path(r)).toBe(`/c/${CH2}/s/${uid(202)}`));
    expect(asked).toEqual([]);
  });

  it("최근 대화가 없으면 무엇을 찾는지 알린다", async () => {
    await open();
    expect(await screen.findByText("채널, 세션, 사람, 문서, 메시지를 검색합니다.")).toBeInTheDocument();
  });
});

describe("이름으로 찾기", () => {
  it("채널, 세션, 사람과 에이전트, 문서 순으로 나오고 나는 없다", async () => {
    titles = () => ({
      conversations: { data: [session(1), session(2, { closed: true })], more: false },
      documents: { data: [doc()], more: false },
    });
    await open("재고");
    expect(items(await group("세션"))).toHaveLength(2);
    const found = screen.getAllByRole("menuitem").map((i) => i.textContent ?? "");
    const at = (text: string) => found.findIndex((f) => f.includes(text));
    expect(at("책과 문구")).toBe(0);
    expect(at("재고 세션 1")).toBeLessThan(at("재고 미아"));
    expect(at("재고봇")).toBeGreaterThan(at("재고 세션 2"));
    expect(at("재고 정리 안내")).toBeGreaterThan(at("재고봇"));
    expect(found.join()).not.toContain("재고 담당 나");
    expect(found[at("재고 세션 2")]).toContain("닫힘");
  });

  it("채널은 그 채널로, 세션은 그 세션으로, 문서는 그 문서로 간다", async () => {
    titles = () => ({
      conversations: { data: [session(1)], more: false },
      documents: { data: [doc()], more: false },
    });
    const r = await open("재고");
    await userEvent.click(within(await group("세션")).getByRole("menuitem"));
    await waitFor(() => expect(path(r)).toBe(`/c/${CH}/s/${uid(201)}`));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("문서를 연다", async () => {
    titles = () => ({ ...none, documents: { data: [doc()], more: false } });
    const r = await open("재고");
    await userEvent.click(within(await group("문서")).getByRole("menuitem"));
    await waitFor(() => expect(path(r)).toBe(`/d/${uid(400)}`));
  });

  it("받아 둔 이름은 서버를 기다리지 않는다 — 치자마자 Enter 면 그 채널로", async () => {
    titles = () => new Promise(() => {});
    const r = await open("배송{Enter}");
    await waitFor(() => expect(path(r)).toMatch(`/c/${CH2}`));
  });

  it("「#」 은 채널, 「@」 은 핸들로도 찾는다", async () => {
    await open("#배");
    expect(items(await group("채널"))).toHaveLength(1);
    await userEvent.clear(screen.getByRole("textbox"));
    await userEvent.type(screen.getByRole("textbox"), "@mi");
    expect(await group("사람과 에이전트")).toHaveTextContent("재고 미아");
  });

  it("에이전트를 고르면 그 에이전트와의 DM 으로, 사람이면 그 사람과의 DM 을 연다", async () => {
    const r = await open("재고");
    const folk = await group("사람과 에이전트");
    await userEvent.click(within(folk).getByRole("menuitem", { name: /재고 미아/ }));
    await waitFor(() => expect(path(r)).toMatch(`/c/${uid(60)}`));
  });

  it("DM 을 열 수 없는 에이전트와 비활성 사람은 나오지 않는다", async () => {
    role = "member";
    agents = [{ ...agents[0], dmAccess: "admins" }];
    people = [{ ...people[1], deactivatedAt: AT }];
    await open("재고");
    await group("채널");
    expect(screen.queryByRole("group", { name: /사람과 에이전트/ })).toBeNull();
  });

  it("더 있으면 더 자세히 치라고 한다", async () => {
    titles = () => ({
      conversations: { data: Array.from({ length: 6 }, (_, i) => session(i + 1)), more: true },
      documents: { data: [], more: false },
    });
    await open("재고");
    expect(await group("세션")).toHaveTextContent("더 많은 결과가 있습니다");
  });
});

describe("기다리는 동안과 실패", () => {
  it("글자를 더 치면 앞의 결과에서 맞는 것만 남기고, 새 답이 오면 바꾼다", async () => {
    let answer: (r: TitleSearchResult) => void = () => {};
    titles = (q) =>
      q === "재고"
        ? { ...none, conversations: { data: [session(1), session(2)], more: false } }
        : new Promise((resolve) => (answer = resolve));
    await open("재고");
    expect(items(await group("세션"))).toHaveLength(2);
    await userEvent.type(screen.getByRole("textbox"), " 세션 2");
    expect(items(await group("세션"))).toHaveLength(1);
    await waitFor(() => expect(asked.filter((a) => a.startsWith("/search/titles"))).toHaveLength(2));
    answer({ ...none, conversations: { data: [session(9, { title: "재고 세션 2 정리" })], more: false } });
    expect(await screen.findByText(/정리/)).toBeInTheDocument();
  });

  it("아무것도 없으면 없다고 한다", async () => {
    await open("없는 말");
    expect(await screen.findByText("검색 결과가 없습니다")).toBeInTheDocument();
  });

  it("이름 찾기가 실패해도 받아 둔 채널과 메시지는 나온다", async () => {
    titles = () => json(400, { code: "VALIDATION", message: "안 됩니다" });
    await open("재고");
    await group("채널");
    expect(
      await screen.findByRole("menuitem", { name: /세션과 문서를 검색하지 못했습니다/ }),
    ).toHaveAttribute("aria-disabled", "true");
  });
});
