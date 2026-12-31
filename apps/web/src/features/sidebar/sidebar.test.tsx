import type { Channel, ConversationUnread, DmSummary, SidebarLayout } from "@dodok/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "@/ui/toast";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createQueryClient } from "@/app/queryClient";
import { useUnread } from "@/features/reads/useUnread";
import { attachHandlers } from "@/realtime/handlers";
import { createSubscriptions } from "@/realtime/subscriptions";
import { dmChannelOf, dmOf } from "../../../test/dms";
import { createFakeSocket } from "../../../test/fakeSocket";
import { uid } from "../../../test/fixtures";
import { agentOf } from "../../../test/settingsServer";
import { ME, channelOf, json, renderRoute, shellGet } from "../../../test/shellApi";
import { SIDEBAR_SAVE_FAILED_TEXT } from "./queries";

// 사이드바 개인 섹션 — 그리기·메뉴·접기·안 읽은 표시·실패 되돌림·wire(사이드바 섹션 계획 태스크 3)

type Reply = Response | Promise<Response>;

const S1 = uid(9_001);
const S2 = uid(9_002);
const GENERAL = channelOf(uid(101), { name: "general" });
const RANDOM = channelOf(uid(102), { name: "random" });
const DEVCH = channelOf(uid(103), { name: "dev" });
const LOBBY = channelOf(uid(104), { name: "lobby" });
const ARCHIVED_ID = uid(105);
const DM_ID = uid(201);
const DEV_AGENT = agentOf(uid(301), "dev", { name: "Dev 봇" });
const DM: DmSummary = dmOf(dmChannelOf(DM_ID, ME.user.id, DEV_AGENT.id), DEV_AGENT);

const section = (id: string, name: string, items: string[], collapsed = false) => ({
  id,
  name,
  collapsed,
  items,
});

/** 배치를 서버 상태로 들고 있는 가짜 서버 — PUT 은 `put` 이 있으면 그 응답, 없으면 받은 배치를 저장해 돌려준다 */
function stubServer(
  opts: {
    channels?: Channel[];
    dms?: DmSummary[];
    layout?: SidebarLayout;
    put?: (body: SidebarLayout) => Reply;
  } = {},
) {
  let layout: SidebarLayout = opts.layout ?? { sections: [] };
  const puts: SidebarLayout[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/v1/auth/me") return json(200, ME);
    if (method === "GET" && url === "/api/v1/orgs/default/channels")
      return json(200, { channels: opts.channels ?? [GENERAL, RANDOM, DEVCH, LOBBY] });
    if (method === "GET" && url === "/api/v1/orgs/default/dms") return json(200, { dms: opts.dms ?? [] });
    if (method === "GET" && url === "/api/v1/orgs/default/sidebar") return json(200, layout);
    if (method === "PUT" && url === "/api/v1/orgs/default/sidebar") {
      const body = JSON.parse(String(init?.body)) as SidebarLayout;
      puts.push(body);
      if (opts.put) return opts.put(body);
      layout = body;
      return json(200, body);
    }
    return (
      shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: `예상 밖 요청 ${method} ${url}` })
    );
  });
  vi.stubGlobal("fetch", fetch);
  return { puts, current: () => layout };
}

const nav = (name: string) => screen.findByRole("navigation", { name });
const linkNames = (el: HTMLElement) =>
  within(el)
    .queryAllByRole("link")
    .map((a) => a.textContent);

/** 메뉴는 트리거에 초점을 준 뒤 Enter 로 연다(reactions.test 의 까닭 — jsdom 의 window blur 가 메뉴를 닫는다) */
async function openMenu(user: ReturnType<typeof userEvent.setup>, label: string) {
  const trigger = await screen.findByRole("button", { name: label });
  trigger.focus();
  await user.keyboard("{Enter}");
  return screen.findByRole("menu");
}
async function choose(user: ReturnType<typeof userEvent.setup>, label: string, item: string) {
  const menu = await openMenu(user, label);
  await user.click(within(menu).getByRole("menuitem", { name: item }));
}

let toastError: MockInstance<typeof toast.error>;
beforeEach(() => {
  toastError = vi.spyOn(toast, "error");
  useUnread.getState().reset();
});
afterEach(() => {
  useUnread.getState().reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("사이드바 개인 섹션 — 그리기", () => {
  it("섹션은 두 절 위에, 섹션에 든 채널·DM 은 기본 절에서 빠진다", async () => {
    stubServer({ dms: [DM], layout: { sections: [section(S1, "업무", [RANDOM.id, DM_ID])] } });
    renderRoute(`/c/${LOBBY.id}`);
    const work = await nav("업무");
    await waitFor(() => expect(linkNames(work)).toEqual(["random", expect.stringContaining("Dev 봇")]));
    const channels = await nav("채널");
    expect(linkNames(channels)).toEqual(["general", "dev", "lobby"]);
    const dms = await nav("다이렉트 메시지");
    expect(linkNames(dms)).toEqual([]);
    // 문서 순서 — 섹션이 「채널」 절보다 앞
    expect(work.compareDocumentPosition(channels) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("보관한 채널 id 는 그리지 않고 배치에 남긴다 — 다른 항목을 옮기는 PUT 이 그 id 를 지우지 않는다", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: { sections: [section(S1, "업무", [ARCHIVED_ID, RANDOM.id])] } });
    renderRoute(`/c/${LOBBY.id}`);
    const work = await nav("업무");
    await waitFor(() => expect(linkNames(work)).toEqual(["random"]));
    await choose(user, "general 메뉴", "업무");
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.sections[0]?.items).toEqual([ARCHIVED_ID, RANDOM.id, GENERAL.id]);
  });

  it("배치를 못 받으면 섹션 없이 기본 두 절에 전부 — 「섹션 만들기」는 누를 수 없다", async () => {
    stubServer();
    const fetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) =>
        String(input) === "/api/v1/orgs/default/sidebar"
          ? json(500, { code: "INTERNAL", message: "x" })
          : fetch(input, init),
      ),
    );
    renderRoute(`/c/${LOBBY.id}`);
    const channels = await nav("채널");
    await waitFor(() => expect(linkNames(channels)).toEqual(["general", "random", "dev", "lobby"]));
    expect(screen.getByRole("button", { name: "섹션 만들기" })).toBeDisabled();
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("사이드바 개인 섹션 — 메뉴", () => {
  it("「섹션 만들기」 → 이름 → 맨 아래에 빈 섹션", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: { sections: [section(S1, "업무", [])] } });
    renderRoute(`/c/${LOBBY.id}`);
    await nav("업무");
    await user.click(screen.getByRole("button", { name: "섹션 만들기" }));
    await user.type(await screen.findByLabelText("이름"), "  개인  ");
    await user.click(screen.getByRole("button", { name: "만들기" }));
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.sections.map((s) => s.name)).toEqual(["업무", "개인"]);
    expect(await nav("개인")).toBeInTheDocument();
  });

  it("항목 메뉴 — 섹션으로 넣기(맨 아래)·다른 섹션으로·섹션에서 빼면 기본 절의 원래 자리로", async () => {
    const user = userEvent.setup();
    const server = stubServer({
      layout: { sections: [section(S1, "업무", [DEVCH.id]), section(S2, "개인", [])] },
    });
    renderRoute(`/c/${LOBBY.id}`);
    const work = await nav("업무");
    await waitFor(() => expect(linkNames(work)).toEqual(["dev"]));

    await choose(user, "general 메뉴", "업무");
    await waitFor(() => expect(linkNames(work)).toEqual(["dev", "general"]));
    expect(linkNames(await nav("채널"))).toEqual(["random", "lobby"]);

    await choose(user, "general 메뉴", "개인");
    await waitFor(() =>
      expect(linkNames(screen.getByRole("navigation", { name: "개인" }))).toEqual(["general"]),
    );
    expect(linkNames(work)).toEqual(["dev"]);

    await choose(user, "general 메뉴", "섹션에서 제거");
    await waitFor(() =>
      expect(linkNames(screen.getByRole("navigation", { name: "채널" }))).toEqual([
        "general",
        "random",
        "lobby",
      ]),
    );
    expect(server.puts.map((p) => p.sections.map((s) => s.items))).toEqual([
      [[DEVCH.id, GENERAL.id], []],
      [[DEVCH.id], [GENERAL.id]],
      [[DEVCH.id], []],
    ]);
  });

  it("항목 메뉴 「새 섹션…」 → 이름 → 그 항목이 든 새 섹션 하나(PUT 한 번)", async () => {
    const user = userEvent.setup();
    const server = stubServer({ dms: [DM] });
    renderRoute(`/c/${LOBBY.id}`);
    await choose(user, "Dev 봇 메뉴", "새 섹션…");
    await user.type(await screen.findByLabelText("이름"), "봇");
    await user.click(screen.getByRole("button", { name: "만들기" }));
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.sections).toEqual([
      { id: expect.any(String), name: "봇", collapsed: false, items: [DM_ID] },
    ]);
    await waitFor(async () =>
      expect(linkNames(await nav("봇"))).toEqual([expect.stringContaining("Dev 봇")]),
    );
    expect(linkNames(await nav("다이렉트 메시지"))).toEqual([]);
  });

  it("「채널 ID 복사」는 채널 줄에만 — 섹션 안에서도 같고, 줄마다 채널을 더 묻지 않는다", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    stubServer({ dms: [DM], layout: { sections: [section(S1, "업무", [RANDOM.id, DM_ID])] } });
    renderRoute(`/c/${LOBBY.id}`);
    await choose(user, "general 메뉴", "채널 ID 복사");
    expect(write).toHaveBeenLastCalledWith(`channel:${GENERAL.id}`);
    await choose(user, "random 메뉴", "채널 ID 복사");
    expect(write).toHaveBeenLastCalledWith(`channel:${RANDOM.id}`);
    const dm = await openMenu(user, "Dev 봇 메뉴");
    expect(within(dm).getByRole("menuitem", { name: "섹션에서 제거" })).toBeInTheDocument();
    expect(within(dm).queryByRole("menuitem", { name: /ID/ })).toBeNull();
    const asked = vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url));
    for (const other of [GENERAL.id, RANDOM.id, DM_ID])
      expect(asked.filter((url) => url.endsWith(`/channels/${other}`))).toEqual([]);
  });

  it("섹션 「⋯」 — 이름 바꾸기·아래로·위로·지우기(안의 것은 기본 절의 지금 순서 자리로)", async () => {
    const user = userEvent.setup();
    const server = stubServer({
      layout: { sections: [section(S1, "업무", [LOBBY.id, GENERAL.id]), section(S2, "개인", [])] },
    });
    renderRoute(`/c/${RANDOM.id}`);
    await nav("업무");

    const first = await openMenu(user, "업무 섹션 메뉴");
    expect(within(first).getByRole("menuitem", { name: "위로 이동" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.click(within(first).getByRole("menuitem", { name: "이름 바꾸기" }));
    const input = await screen.findByLabelText("이름");
    expect(input).toHaveValue("업무");
    await user.clear(input);
    await user.type(input, "회사");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await nav("회사");

    await choose(user, "회사 섹션 메뉴", "아래로 이동");
    await waitFor(() => expect(server.puts.at(-1)?.sections.map((s) => s.name)).toEqual(["개인", "회사"]));
    await choose(user, "회사 섹션 메뉴", "위로 이동");
    await waitFor(() => expect(server.puts.at(-1)?.sections.map((s) => s.name)).toEqual(["회사", "개인"]));

    await choose(user, "회사 섹션 메뉴", "삭제");
    await user.click(
      within(await screen.findByRole("alertdialog", { name: "‘회사’ 섹션을 삭제할까요?" })).getByRole(
        "button",
        { name: "삭제" },
      ),
    );
    await waitFor(() => expect(screen.queryByRole("navigation", { name: "회사" })).toBeNull());
    expect(linkNames(await nav("채널"))).toEqual(["general", "random", "dev", "lobby"]);
    expect(server.current().sections.map((s) => s.name)).toEqual(["개인"]);
  });

  it("섹션 「삭제」는 확인을 거친다 — 취소와 Esc 는 저장하지 않고 초점이 「⋯」로 돌아온다", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: { sections: [section(S1, "업무", [GENERAL.id])] } });
    renderRoute(`/c/${RANDOM.id}`);
    await nav("업무");
    for (const cancel of [
      () => user.click(screen.getByRole("button", { name: "취소" })),
      () => user.keyboard("{Escape}"),
    ]) {
      await choose(user, "업무 섹션 메뉴", "삭제");
      const dialog = await screen.findByRole("alertdialog", { name: "‘업무’ 섹션을 삭제할까요?" });
      expect(dialog).toHaveTextContent("섹션만 삭제되고, 안의 채널과 대화는 그대로 남습니다.");
      await cancel();
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await waitFor(() => expect(screen.getByRole("button", { name: "업무 섹션 메뉴" })).toHaveFocus());
    }
    expect(server.puts).toEqual([]);
    expect(linkNames(await nav("업무"))).toEqual(["general"]);
  });

  it("섹션을 삭제한 뒤 초점 — 다음 섹션, 없으면 앞 섹션, 하나도 없으면 「섹션 만들기」", async () => {
    const user = userEvent.setup();
    stubServer({
      layout: {
        sections: [section(S1, "업무", []), section(S2, "개인", []), section(uid(9_003), "기록", [])],
      },
    });
    renderRoute(`/c/${RANDOM.id}`);
    await nav("업무");
    for (const [name, next] of [
      ["개인", "기록"],
      ["기록", "업무"],
      ["업무", "섹션 만들기"],
    ] as const) {
      await choose(user, `${name} 섹션 메뉴`, "삭제");
      await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "삭제" }));
      await waitFor(() => expect(screen.queryByRole("navigation", { name })).toBeNull());
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      await waitFor(() => expect(screen.getByRole("button", { name: next })).toHaveFocus());
    }
  });
});

describe("사이드바 개인 섹션 — 접기·안 읽은 표시", () => {
  const unreadRow = (channelId: string, over: Partial<ConversationUnread> = {}): ConversationUnread => ({
    conversationId: uid(7_000 + Number(channelId.slice(-3))),
    channelId,
    lastReadSeq: 0,
    latestSeq: 3,
    unread: false,
    mentions: 0,
    ...over,
  });
  const snapshot = (...conversations: ConversationUnread[]) => {
    useUnread.getState().beginSnapshot();
    useUnread.getState().applySnapshot({
      conversations,
      channels: [...new Set(conversations.map((c) => c.channelId))],
    });
  };
  const header = (name: string) =>
    screen.findByRole("button", { name: new RegExp(`^${name}(\\s*\\(안 읽음\\))?$`) });

  it("머리를 누르면 접힌다(저장) — 접힌 섹션에 안 읽은 것이 있으면 머리에 표시, 읽으면 사라진다", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: { sections: [section(S1, "업무", [GENERAL.id])] } });
    snapshot(unreadRow(GENERAL.id, { unread: true }));
    renderRoute(`/c/${LOBBY.id}`);
    const work = await nav("업무");
    await waitFor(() => expect(linkNames(work)).toEqual([expect.stringContaining("general")]));
    const head = await header("업무");
    expect(head).toHaveAttribute("aria-expanded", "true");
    // 펼친 섹션은 줄이 굵다 — 머리에는 표시가 없다
    expect(work.querySelector("[data-section-unread]")).toBeNull();

    await user.click(head);
    await waitFor(() => expect(head).toHaveAttribute("aria-expanded", "false"));
    expect(server.puts[0]?.sections[0]?.collapsed).toBe(true);
    expect(linkNames(work)).toEqual([]);
    expect(work.querySelector("[data-section-unread]")).not.toBeNull();
    expect(head).toHaveAccessibleName(/^업무\s*\(안 읽음\)$/);

    act(() =>
      useUnread
        .getState()
        .applyRead(
          { conversationId: unreadRow(GENERAL.id).conversationId, channelId: GENERAL.id, lastReadSeq: 3 },
          { listed: true },
        ),
    );
    await waitFor(() => expect(work.querySelector("[data-section-unread]")).toBeNull());
    expect(head).toHaveAccessibleName("업무");
  });

  it("안 읽은 것이 없으면 접혀도 표시가 없다", async () => {
    stubServer({ layout: { sections: [section(S1, "업무", [GENERAL.id], true)] } });
    snapshot(unreadRow(RANDOM.id, { unread: true }));
    renderRoute(`/c/${LOBBY.id}`);
    const work = await nav("업무");
    expect(await header("업무")).toHaveAttribute("aria-expanded", "false");
    expect(work.querySelector("[data-section-unread]")).toBeNull();
  });
});

describe("사이드바 개인 섹션 — 저장 실패·wire", () => {
  it.each([
    ["400", () => json(400, { code: "VALIDATION", message: "x" })],
    ["500", () => json(500, { code: "INTERNAL", message: "x" })],
    ["네트워크", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("PUT 실패(%s) — 저장 전 배치로 돌아오고 토스트", async (_label, fail) => {
    const user = userEvent.setup();
    stubServer({ layout: { sections: [section(S1, "업무", [DEVCH.id])] }, put: fail });
    renderRoute(`/c/${LOBBY.id}`);
    const work = await nav("업무");
    await waitFor(() => expect(linkNames(work)).toEqual(["dev"]));
    await choose(user, "general 메뉴", "업무");
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(SIDEBAR_SAVE_FAILED_TEXT, expect.anything()));
    await waitFor(() => expect(linkNames(work)).toEqual(["dev"]));
    expect(linkNames(screen.getByRole("navigation", { name: "채널" }))).toEqual([
      "general",
      "random",
      "lobby",
    ]);
  });

  it("wire me.sidebar — 다른 탭의 저장이 사이드바를 바꾼다", async () => {
    stubServer({ layout: { sections: [section(S1, "업무", [DEVCH.id])] } });
    const fake = createFakeSocket();
    fake.socket.connected = true;
    fake.socket.active = true;
    const queryClient = createQueryClient(() => undefined);
    const detach = attachHandlers(fake.wire, {
      queryClient,
      subscriptions: createSubscriptions({ socket: fake.wire, queryClient }),
      onUnauthorized: () => undefined,
      notify: {
        currentChannelId: () => undefined,
        currentConversationId: () => undefined,
        openActivity: () => {},
      },
    });
    try {
      renderRoute(`/c/${LOBBY.id}`, queryClient);
      const work = await nav("업무");
      await waitFor(() => expect(linkNames(work)).toEqual(["dev"]));
      act(() =>
        fake.serverEmit("me.sidebar", {
          layout: { sections: [section(S2, "개인", [GENERAL.id]), section(S1, "업무", [])] },
        }),
      );
      await waitFor(async () => expect(linkNames(await nav("개인"))).toEqual(["general"]));
      expect(linkNames(work)).toEqual([]);
      expect(linkNames(await nav("채널"))).toEqual(["random", "dev", "lobby"]);
    } finally {
      detach();
    }
  });
});

describe("사이드바 개인 섹션 — 끌어다 놓기(키보드 센서)", () => {
  /**
   * jsdom 은 배치를 계산하지 않는다 — 끌기가 재는 줄([data-dnd-node])마다 문서 순서대로 40px 씩 아래에 둔다. 키보드 센서는 화살표마다
   * 지금 자리의 바로 위·아래 놓을 자리로 옮긴다(끄지 않은 자리만 — 항목을 끌 때 섹션 묶음, 섹션을 끌 때 항목·머리는 꺼진다)
   */
  beforeEach(() => {
    const original = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      // 손을 따라가는 이름표는 끌던 줄의 자리에서 시작한다
      const self = this.hasAttribute("data-dnd-overlay") ? document.querySelector("[data-dragging]") : this;
      if (!self?.hasAttribute("data-dnd-node")) return original.call(this);
      const index = [...document.querySelectorAll("[data-dnd-node]")].indexOf(self);
      return DOMRect.fromRect({ x: 0, y: index * 40, width: 200, height: 32 });
    });
  });

  const twoSections = () => ({
    sections: [section(S1, "업무", [DEVCH.id, GENERAL.id]), section(S2, "개인", [RANDOM.id])],
  });
  const linkTo = (name: string) => screen.getByRole("link", { name: new RegExp(`^${name}`) });
  async function lift(user: ReturnType<typeof userEvent.setup>, el: HTMLElement) {
    el.focus();
    await user.keyboard("[Space]");
  }

  it("같은 섹션 안 순서 — dev 를 들고 ↓ 한 번, 스페이스로 놓으면 general 뒤로", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: twoSections() });
    renderRoute(`/c/${LOBBY.id}`);
    const work = await nav("업무");
    await waitFor(() => expect(linkNames(work)).toEqual(["dev", "general"]));
    await lift(user, linkTo("dev"));
    await user.keyboard("[ArrowDown]");
    await user.keyboard("[Space]");
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.sections.map((s) => s.items)).toEqual([[GENERAL.id, DEVCH.id], [RANDOM.id]]);
    await waitFor(() => expect(linkNames(work)).toEqual(["general", "dev"]));
  });

  it("다른 섹션으로 — 섹션 머리에 놓으면 그 섹션의 맨 아래", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: twoSections() });
    renderRoute(`/c/${LOBBY.id}`);
    await waitFor(async () => expect(linkNames(await nav("업무"))).toEqual(["dev", "general"]));
    await lift(user, linkTo("dev"));
    await user.keyboard("[ArrowDown][ArrowDown]");
    await user.keyboard("[Space]");
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.sections.map((s) => s.items)).toEqual([[GENERAL.id], [RANDOM.id, DEVCH.id]]);
  });

  it("기본 절로(=섹션에서 빼기) — 「채널」 머리에 놓으면 기본 절의 원래 자리로", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: twoSections() });
    renderRoute(`/c/${LOBBY.id}`);
    await waitFor(async () => expect(linkNames(await nav("개인"))).toEqual(["random"]));
    await lift(user, linkTo("random"));
    await user.keyboard("[ArrowDown]");
    await user.keyboard("[Space]");
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.sections.map((s) => s.items)).toEqual([[DEVCH.id, GENERAL.id], []]);
    await waitFor(async () => expect(linkNames(await nav("채널"))).toEqual(["random", "lobby"]));
  });

  it("기본 절의 줄을 섹션으로 — lobby 를 들고 ↑ 로 「개인」 의 random 위에 놓으면 그 앞", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: twoSections() });
    renderRoute(`/c/${LOBBY.id}`);
    await waitFor(async () => expect(linkNames(await nav("채널"))).toEqual(["lobby"]));
    await lift(user, linkTo("lobby"));
    // lobby → 「채널」 머리 → random
    await user.keyboard("[ArrowUp][ArrowUp]");
    await user.keyboard("[Space]");
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.sections.map((s) => s.items)).toEqual([
      [DEVCH.id, GENERAL.id],
      [LOBBY.id, RANDOM.id],
    ]);
  });

  it("섹션 순서 — 「개인」 머리에서 들고 ↑ 로 「업무」 앞에", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: twoSections() });
    renderRoute(`/c/${LOBBY.id}`);
    await nav("개인");
    await lift(user, await screen.findByRole("button", { name: /^개인$/ }));
    await user.keyboard("[ArrowUp]");
    await user.keyboard("[Space]");
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.sections.map((s) => s.name)).toEqual(["개인", "업무"]);
    // 스페이스로 접히지 않았다
    expect(server.puts[0]?.sections.every((s) => !s.collapsed)).toBe(true);
  });

  it("Esc 는 취소 — 저장하지 않는다. 안내는 스크린 리더 라이브 영역에", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: twoSections() });
    renderRoute(`/c/${LOBBY.id}`);
    await waitFor(async () => expect(linkNames(await nav("업무"))).toEqual(["dev", "general"]));
    await lift(user, linkTo("dev"));
    const live = () =>
      screen
        .getAllByRole("status")
        .map((el) => el.textContent ?? "")
        .join(" ");
    await waitFor(() => expect(live()).toMatch(/dev 선택함/));
    await user.keyboard("[ArrowDown]");
    await waitFor(() => expect(live()).toMatch(/dev → general/));
    await user.keyboard("[Escape]");
    await waitFor(() => expect(live()).toMatch(/dev 이동 취소/));
    expect(server.puts).toHaveLength(0);
  });

  it("끌기 중 온 me.sidebar 는 놓은 뒤 그린다 — 끌던 항목이 사라지지 않고, 놓은 자리는 새 배치 위에서", async () => {
    const user = userEvent.setup();
    const server = stubServer({ layout: twoSections() });
    const fake = createFakeSocket();
    fake.socket.connected = true;
    fake.socket.active = true;
    const queryClient = createQueryClient(() => undefined);
    const detach = attachHandlers(fake.wire, {
      queryClient,
      subscriptions: createSubscriptions({ socket: fake.wire, queryClient }),
      onUnauthorized: () => undefined,
      notify: {
        currentChannelId: () => undefined,
        currentConversationId: () => undefined,
        openActivity: () => {},
      },
    });
    try {
      renderRoute(`/c/${LOBBY.id}`, queryClient);
      const work = await nav("업무");
      await waitFor(() => expect(linkNames(work)).toEqual(["dev", "general"]));
      await lift(user, linkTo("dev"));
      await user.keyboard("[ArrowDown]");
      // 다른 탭이 「업무」 에서 dev 를 빼고 새 섹션을 더했다
      const S3 = uid(9_003);
      act(() =>
        fake.serverEmit("me.sidebar", {
          layout: {
            sections: [
              section(S1, "업무", [GENERAL.id]),
              section(S2, "개인", [RANDOM.id]),
              section(S3, "새", []),
            ],
          },
        }),
      );
      // 끌기 중에는 그대로 — 끌던 dev 는 손에 있다
      expect(screen.queryByRole("navigation", { name: "새" })).toBeNull();
      expect(linkNames(work)).toEqual(["dev", "general"]);
      await user.keyboard("[Space]");
      await waitFor(() => expect(server.puts).toHaveLength(1));
      // 새 배치(새 섹션 포함) 위에 놓은 자리(general 뒤)
      expect(server.puts[0]?.sections.map((s) => [s.name, s.items])).toEqual([
        ["업무", [GENERAL.id, DEVCH.id]],
        ["개인", [RANDOM.id]],
        ["새", []],
      ]);
      expect(await nav("새")).toBeInTheDocument();
    } finally {
      detach();
    }
  });

  it("메뉴 항목을 누른 채 움직이거나 이름 대화상자에서 글자를 긁어도 끌기가 시작되지 않는다 — 머리와 줄 자체를 끌면 시작된다", async () => {
    const user = userEvent.setup();
    stubServer({ layout: twoSections() });
    renderRoute(`/c/${LOBBY.id}`);
    await waitFor(async () => expect(linkNames(await nav("업무"))).toEqual(["dev", "general"]));
    /** 마우스로 누른 채 30px 움직인 동안 끌리고 있는가 */
    const scrub = (el: HTMLElement) => {
      fireEvent.mouseDown(el, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.mouseMove(document, { clientX: 40, clientY: 10 });
      const lifted = document.querySelector("[data-dragging]") !== null;
      fireEvent.mouseUp(document);
      return lifted;
    };
    for (const [menu, item] of [
      ["업무 섹션 메뉴", "이름 바꾸기"],
      ["dev 메뉴", "새 섹션…"],
    ] as const) {
      const entry = within(await openMenu(user, menu)).getByRole("menuitem", { name: item });
      expect(scrub(entry)).toBe(false);
      await user.click(entry);
      expect(scrub(await screen.findByRole("textbox", { name: "이름" }))).toBe(false);
      await user.keyboard("[Escape]");
    }
    expect(scrub(screen.getByRole("button", { name: /^업무$/ }))).toBe(true);
    await waitFor(() => expect(document.querySelector("[data-dragging]")).toBeNull());
    expect(scrub(linkTo("dev"))).toBe(true);
  });
});
