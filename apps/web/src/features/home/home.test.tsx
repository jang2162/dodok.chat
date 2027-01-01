import type { Approval, BoardOverview, Channel, DmSummary, HomeApprovals, Result } from "@dodok/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useApprovalStore } from "@/features/approvals/approvalStore";
import { useUnread } from "@/features/reads/useUnread";
import { useWireStatus } from "@/realtime/wire";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { AGENT, approval, CH, CH2, iso, uid } from "../../../test/fixtures";
import { channelOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";
import { homeApprovalsChanged } from "./queries";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

const SOON = Date.now() + 5 * 60_000;
const ask = (
  n: number,
  over: Partial<Approval> = {},
  title = `세션 ${n}`,
): HomeApprovals["data"][number] => ({
  approval: approval({
    id: uid(100 + n),
    conversationId: uid(200 + n),
    kind: "tool",
    toolName: "Bash",
    title: "Bash",
    description: `명령 ${n}`,
    detail: JSON.stringify({ command: `명령 ${n}` }),
    createdAt: iso(SOON - 600_000),
    expiresAt: iso(SOON + n * 1000),
    ...over,
  }),
  conversationTitle: title,
});
const item = (n: number) => ({
  id: uid(300 + n),
  channelId: CH,
  number: n,
  title: `항목 ${n}`,
  status: "needs_you",
  attentionReason: "review",
  assignee: null,
  sponsorId: "u",
  approvalPending: false,
  unread: false,
  lastActivityAt: iso(SOON),
});

let fake: FakeSocket;
let role: string;
let channels: Channel[];
let agents: unknown[];
let dms: DmSummary[];
let approvals: HomeApprovals["data"];
let total: number | undefined;
let groups: BoardOverview["groups"];
let recent: unknown[];
let directs: unknown[];
let broken: string[];

beforeEach(() => {
  fake = createFakeSocket();
  fake.socket.connected = true;
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  useApprovalStore.getState().reset();
  role = "owner";
  channels = [channelOf(CH, { name: "홈페이지" }), channelOf(CH2, { name: "배송" })];
  agents = [{ id: AGENT, handle: "coder", name: "코더", enabled: true, archivedAt: null }];
  dms = [];
  approvals = [];
  total = undefined;
  groups = [];
  recent = [];
  directs = [];
  broken = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input).replace("/api/v1/orgs/default", "");
      if (broken.includes(path)) return json(400, { code: "VALIDATION", message: "안 됩니다" });
      if (path === "/api/v1/auth/me") return json(200, { ...ME, role });
      if (path === "/channels" && init?.method === "POST")
        return json(201, { channel: channelOf("new-1", { name: "general" }) });
      if (path === "/channels") return json(200, { channels });
      if (path === "/agents") return json(200, { agents });
      if (path === "/dms") return json(200, { dms });
      if (path === "/directs") return json(200, { directs });
      if (path === "/home/approvals") return json(200, { data: approvals, total: total ?? approvals.length });
      if (path === "/home/conversations") return json(200, { data: recent });
      if (path === "/board-items/overview") return json(200, { groups });
      if (path === "/board-items/my-turn")
        return json(200, { total: groups.find((g) => g.group === "mine")?.total ?? 0 });
      return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: path });
    }),
  );
});
afterEach(() => {
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
  useApprovalStore.getState().reset();
  useUnread.getState().reset();
  vi.unstubAllGlobals();
});

const ok: Result<null> = { ok: true, data: null };
const home = () => screen.findByTestId("page-home");
const cards = () => screen.queryAllByRole("group").filter((el) => el.hasAttribute("data-approval-id"));
const card = (n: number) => cards().find((el) => el.textContent?.includes(`명령 ${n}`))!;
const settle = (a: Approval, over: Partial<Approval>) =>
  act(() => useApprovalStore.getState().apply({ ...a, ...over }));

describe("홈으로 들어오기", () => {
  it("앱을 열면 채널로 넘기지 않고 홈에 머문다", async () => {
    const { router, history } = renderRoute("/");
    const moves: string[] = [];
    history.subscribe(({ action }) => moves.push(action.type));
    expect(within(await home()).getByRole("heading", { level: 1, name: "홈" })).toBeInTheDocument();
    await screen.findByText("할 일이 없습니다");
    expect(router.state.location.pathname).toBe("/");
    expect(moves).toEqual([]);
  });

  it("예전 「현황」의 주소도 홈을 연다 — 뒤로 가기가 걸리지 않게 바꿔 쓴다", async () => {
    const { router, history } = renderRoute("/board");
    await home();
    expect(router.state.location.pathname).toBe("/");
    expect(history.length).toBe(1);
  });

  it("사이드바의 수는 내가 할 것과 답할 승인을 더한 것이다", async () => {
    approvals = [ask(1), ask(2)];
    groups = [{ group: "mine", total: 3, items: [item(1)] }] as unknown as BoardOverview["groups"];
    renderRoute("/");
    const link = await screen.findByRole("link", { name: /^홈(?!페)/ });
    await waitFor(() => expect(link).toHaveAccessibleName(/5개, 내가 할 것/));
    expect(link).toHaveAttribute("aria-current", "page");
    expect(within(await home()).getByRole("button", { name: /^내가 할 것 ?5$/ })).toBeInTheDocument();
  });
});

describe("승인에 답하기", () => {
  it("어느 대화의 무슨 명령인지 보이고, 홈에서 누른 답은 대화의 카드와 같은 길로 간다", async () => {
    approvals = [ask(1, {}, "선물하기 화면")];
    fake.onAck("approval.resolve", () => ok);
    renderRoute("/");
    await screen.findByText("명령 1");
    const row = card(1);
    expect(within(row).getByRole("link", { name: "@coder의 Bash 승인 요청" })).toHaveAttribute(
      "href",
      `/c/${CH}/s/${uid(201)}`,
    );
    expect(row).toHaveTextContent("#홈페이지 · 선물하기 화면");
    await userEvent.click(within(row).getByRole("button", { name: "이번만 허용" }));
    expect(fake.sentOf("approval.resolve")).toEqual([{ approvalId: uid(101), decision: "allow-once" }]);
    // 서버의 확정이 오기 전에는 다시 누를 수 없다
    expect(within(card(1)).getByRole("button", { name: "거부" })).toHaveAttribute("aria-disabled", "true");
  });

  it("답한 줄은 결과를 남기고 제자리에 있다 — 아래 줄이 누르던 자리로 올라오지 않는다", async () => {
    approvals = [ask(1), ask(2)];
    const { queryClient } = renderRoute("/");
    await screen.findByText("명령 1");
    settle(approvals[0]!.approval, { status: "denied", decision: "deny", reason: "user" });
    await waitFor(() => expect(card(1)).toHaveTextContent("거부함"));
    // 목록을 다시 받기 전에도 수는 맞다
    expect(screen.getByRole("button", { name: /^내가 할 것 ?1$/ })).toBeInTheDocument();
    approvals = [ask(2)];
    act(() => homeApprovalsChanged(queryClient));
    await waitFor(() => expect(screen.getByRole("link", { name: /^홈(?!페)/ })).toHaveAccessibleName(/1개/));
    expect(cards().map((el) => el.dataset.approvalId)).toEqual([uid(101), uid(102)]);
    expect(within(card(1)).queryByRole("button", { name: "거부" })).toBeNull();
  });

  it("답할 수 없게 된 것은 사라진다", async () => {
    approvals = [ask(1), ask(2)];
    const { queryClient } = renderRoute("/");
    await screen.findByText("명령 1");
    approvals = [ask(2)];
    act(() => homeApprovalsChanged(queryClient));
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(screen.queryByText("명령 1")).toBeNull();
  });

  it("실패하면 까닭을 그 줄에 적고 다시 누를 수 있다", async () => {
    approvals = [ask(1)];
    fake.onAck("approval.resolve", () => ({ ok: false, error: { code: "FORBIDDEN", message: "x" } }));
    renderRoute("/");
    await screen.findByText("명령 1");
    await userEvent.click(within(card(1)).getByRole("button", { name: "이번만 허용" }));
    expect(await within(card(1)).findByText("권한이 없습니다")).toBeInTheDocument();
    expect(within(card(1)).getByRole("button", { name: "이번만 허용" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("줄여서 온 명령은 여기서 허용할 수 없고 대화로 보낸다", async () => {
    approvals = [ask(1, { detail: '{"command":"명령 1 …(뒤 900자 생략)' })];
    const { router } = renderRoute("/");
    await screen.findByText(/명령 1/);
    expect(within(card(1)).getByText("일부만 보입니다.")).toBeInTheDocument();
    expect(within(card(1)).queryByRole("button", { name: /허용/ })).toBeNull();
    expect(within(card(1)).getByRole("button", { name: "거부" })).toBeInTheDocument();
    await userEvent.click(within(card(1)).getByRole("button", { name: "대화에서 보기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${uid(201)}`));
    expect(fake.sentOf("approval.resolve")).toEqual([]);
  });

  it("확인 카드는 바뀔 내용과 누가 시켰는지를 보인다", async () => {
    approvals = [
      ask(1, {
        kind: "dodok_control",
        title: "@coder가 채널을 만들려고 합니다",
        description: "이름: 명령 1",
        detail: "요청: @owner",
      }),
    ];
    renderRoute("/");
    await screen.findByText("이름: 명령 1");
    expect(within(card(1)).getByText("요청: @owner")).toBeInTheDocument();
    expect(
      within(card(1)).getByRole("link", { name: "@coder가 채널을 만들려고 합니다" }),
    ).toBeInTheDocument();
    expect(within(card(1)).getByRole("button", { name: "허용" })).toBeInTheDocument();
  });

  it("연결이 끊기면 누를 수 없다", async () => {
    approvals = [ask(1)];
    renderRoute("/");
    await screen.findByText("명령 1");
    act(() => useWireStatus.getState().setStatus("reconnecting"));
    expect(within(card(1)).getByRole("button", { name: "이번만 허용" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("여럿이면 다섯만 펼쳐 두고, 더 보면 새로 나온 첫 줄로 초점이 간다", async () => {
    approvals = Array.from({ length: 30 }, (_, i) => ask(i + 1));
    total = 70;
    renderRoute("/");
    await screen.findByText("명령 1");
    expect(cards()).toHaveLength(5);
    // 답하면 다음 것이 아래에 이어진다
    settle(approvals[0]!.approval, { status: "allowed", decision: "allow-once", reason: "user" });
    await waitFor(() => expect(cards()).toHaveLength(6));
    await userEvent.click(screen.getByRole("button", { name: "승인 요청 64개 더 보기" }));
    expect(cards()).toHaveLength(30);
    expect(document.activeElement).toBe(card(7));
    expect(screen.getByText(/먼저 만료되는 29개/)).toBeInTheDocument();
  });
});

describe("모으지 못했거나 모을 것이 없을 때", () => {
  it("승인을 불러오지 못했으면 할 일이 없다고 하지 않는다", async () => {
    broken = ["/home/approvals"];
    renderRoute("/");
    expect(await screen.findByText(/승인 요청을 불러오지 못했습니다/)).toBeInTheDocument();
    expect(screen.queryByText("할 일이 없습니다")).toBeNull();
    broken = [];
    await userEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByText("할 일이 없습니다")).toBeInTheDocument();
  });

  it("받아 둔 뒤 다시 받지 못했을 때도 할 일이 없다고 하지 않는다", async () => {
    const { queryClient } = renderRoute("/");
    expect(await screen.findByText("할 일이 없습니다")).toBeInTheDocument();
    for (const [path, said] of [
      ["/home/approvals", /승인 요청을 불러오지 못했습니다/],
      ["/board-items/overview", /현황을 불러오지 못했습니다/],
    ] as const) {
      broken = [path];
      void queryClient.invalidateQueries();
      expect(await screen.findByText(said)).toBeInTheDocument();
      expect(screen.queryByText("할 일이 없습니다")).toBeNull();
      broken = [];
      void queryClient.invalidateQueries();
      expect(await screen.findByText("할 일이 없습니다")).toBeInTheDocument();
    }
  });

  it("현황을 불러오지 못해도 승인에는 답할 수 있다", async () => {
    broken = ["/board-items/overview"];
    approvals = [ask(1)];
    renderRoute("/");
    expect(await screen.findByText(/현황을 불러오지 못했습니다/)).toBeInTheDocument();
    expect(within(card(1)).getByRole("button", { name: "이번만 허용" })).toBeInTheDocument();
  });

  it("에이전트가 없으면 연결하게 한다", async () => {
    agents = [];
    renderRoute("/");
    expect(await screen.findByText("연결한 에이전트가 없습니다")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "연결 추가" })).toHaveAttribute(
      "href",
      "/settings/connection/new",
    );
  });
});

describe("처음 쓸 때", () => {
  const steps = async () =>
    within(await screen.findByRole("list", { name: "시작하기" })).getAllByRole("listitem");

  it("채널이 없으면 할 일을 차례로 보인다 — 마친 것은 표시한다", async () => {
    channels = [];
    renderRoute("/");
    const [connect, channel, invite] = await steps();
    expect(within(connect!).getByRole("img", { name: "완료" })).toBeInTheDocument();
    expect(within(connect!).queryByRole("link")).toBeNull();
    expect(within(invite!).getByRole("link", { name: "멤버로 이동" })).toBeInTheDocument();
    expect(within(channel!).getByRole("button", { name: "채널 만들기" })).toBeInTheDocument();
  });

  it("여기서 채널을 만들면 그 채널의 설정으로 가서 에이전트를 넣는다", async () => {
    channels = [];
    const { router } = renderRoute("/");
    const [, channel] = await steps();
    await userEvent.click(within(channel!).getByRole("button", { name: "채널 만들기" }));
    const dialog = await screen.findByRole("dialog", { name: "채널 만들기" });
    await userEvent.type(within(dialog).getByLabelText("이름"), "general{Enter}");
    await waitFor(() => expect(router.state.location.pathname).toBe("/c/new-1/s/new/settings"));
  });

  it("초대할 수 없는 사람에게는 초대를 보이지 않는다", async () => {
    channels = [];
    agents = [];
    role = "member";
    renderRoute("/");
    const all = await steps();
    expect(all).toHaveLength(2);
    expect(within(all[0]!).getByRole("link", { name: "연결 추가" })).toBeInTheDocument();
  });

  it("채널이 없어도 답할 것이 있으면 함께 보인다", async () => {
    channels = [];
    approvals = [ask(1)];
    renderRoute("/");
    await steps();
    expect(await screen.findByText("명령 1")).toBeInTheDocument();
  });
});

describe("최근 대화", () => {
  it("어디의 대화인지, 안 읽었는지, 답이 필요한지 보인다", async () => {
    dms = [
      {
        channel: channelOf(uid(9), { kind: "dm", name: "dm" }),
        agent: { id: AGENT, name: "코더", handle: "coder" },
      },
    ] as unknown as DmSummary[];
    recent = [
      { id: uid(201), channelId: CH, title: "선물하기 화면", lastMessageAt: iso(SOON) },
      { id: uid(202), channelId: uid(9), title: "둘이서", lastMessageAt: iso(SOON) },
    ];
    approvals = [ask(1)];
    act(() => {
      useUnread.getState().beginSnapshot();
      useUnread.getState().applySnapshot({
        conversations: [
          {
            conversationId: uid(202),
            channelId: uid(9),
            lastReadSeq: 0,
            latestSeq: 3,
            unread: true,
            mentions: 0,
          },
        ],
        channels: [CH, uid(9)],
      });
    });
    renderRoute("/");
    const list = within(await screen.findByRole("region", { name: "최근 대화" }));
    const waiting = await list.findByRole("link", { name: /선물하기 화면/ });
    await waitFor(() => expect(waiting).toHaveAccessibleName(/답 필요/));
    expect(waiting).toHaveTextContent("#홈페이지");
    expect(waiting).toHaveAttribute("href", `/c/${CH}/s/${uid(201)}`);
    const unread = list.getByRole("link", { name: /둘이서/ });
    expect(unread).toHaveTextContent("DM · 코더");
    expect(unread).toHaveAccessibleName(/읽지 않음/);
  });

  it("세션이 없는 사람 DM 은 상대의 이름이 제목이다", async () => {
    directs = [
      {
        channel: channelOf(uid(9), { kind: "direct", name: "direct" }),
        users: [{ id: uid(50), handle: "mia", displayName: "정미아" }],
        agents: [],
        sessions: false,
      },
    ];
    recent = [{ id: uid(202), channelId: uid(9), title: "DM", lastMessageAt: iso(SOON) }];
    renderRoute("/");
    const list = within(await screen.findByRole("region", { name: "최근 대화" }));
    expect(await list.findByRole("link", { name: /정미아/ })).toHaveTextContent(/^정미아 ?DM/);
  });
});
