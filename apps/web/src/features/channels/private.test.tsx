import type { Channel, ChannelMember, ChannelVisibilityInfo } from "@dodok/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { draftsOf } from "@/features/composer/drafts";
import { useApprovalStore } from "@/features/approvals/approvalStore";
import { emptyTimeline, upsertMany } from "@/features/messages/timeline";
import { useUnread } from "@/features/reads/useUnread";
import { attachHandlers } from "@/realtime/handlers";
import { createSubscriptions } from "@/realtime/subscriptions";
import { useWireStatus } from "@/realtime/wire";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { approval, CH, CH2, iso, msg, uid } from "../../../test/fixtures";
import { stubScrollLayout } from "../../../test/scrollLayout";
import { channelOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";
import { useLostChannels } from "./private";

// 비공개 채널(비공개 채널 스펙) — 채널 관리자와 참여자에게 보이는 것, 공개 범위를 바꾸는 창, 못 보게 된 순간 이 탭에 남는 것
const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
const gate = vi.hoisted(() => ({ open: true }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
  useChannelSubscription: vi.fn(),
}));
vi.mock("./private", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./private")>()),
  privateChannelsOpen: () => gate.open,
}));

const [ME_ID, MIA, JUN] = [ME.user.id, uid(31), uid(32)];
const seat = (memberId: string, over: Partial<ChannelMember> = {}): ChannelMember => ({
  id: `m-${memberId}`,
  channelId: CH,
  memberType: "user",
  memberId,
  autoRespond: false,
  aliases: [],
  role: "member",
  joinedAt: iso(0),
  ...over,
});
const INFO: ChannelVisibilityInfo = {
  visibility: "private",
  marked: false,
  mayChange: true,
  participants: [],
  people: 3,
  sharedDocuments: 1,
  sessions: 2,
  messages: 14,
  files: 3,
  documents: 1,
};

let server: {
  role: string;
  channels: Channel[];
  members: ChannelMember[];
  info: ChannelVisibilityInfo;
  marked: { id: string; name: string; participants: string[] }[];
  abandoned: { id: string; createdAt: string; lastActivityAt: string | null; messages: number }[];
  calls: { method: string; url: string; body: unknown }[];
  answer: (method: string, url: string) => Response | undefined;
};
let fake: FakeSocket;
let restoreDom: Array<() => void>;

beforeEach(() => {
  server = {
    role: "member",
    channels: [channelOf(CH, { name: "채용", visibility: "private" }), channelOf(CH2, { name: "공지" })],
    members: [seat(ME_ID, { channelAdmin: true }), seat(MIA)],
    info: { ...INFO, participants: [MIA] },
    marked: [],
    abandoned: [],
    calls: [],
    answer: () => undefined,
  };
  restoreDom = [stubEditorDom(), stubScrollLayout()];
  fake = createFakeSocket();
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  useLostChannels.setState({ names: {} });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input).replace("/api/v1/orgs/default", "");
      const method = init?.method ?? "GET";
      if (method !== "GET")
        server.calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const own = server.answer(method, url);
      if (own) return own;
      if (url === "/api/v1/auth/me") return json(200, { ...ME, role: server.role });
      if (url === "/channels" && method === "GET") return json(200, { channels: server.channels });
      if (url === "/channels?archived=1") return json(200, { channels: [] });
      if (url === "/channels/marked") return json(200, { channels: server.marked });
      if (url === "/channels/abandoned") return json(200, { channels: server.abandoned });
      if (url === "/people")
        return json(200, {
          people: [
            { id: ME_ID, handle: "owner", displayName: "한결", role: server.role, deactivatedAt: null },
            { id: MIA, handle: "mia", displayName: "미아", role: "member", deactivatedAt: null },
            { id: JUN, handle: "jun", displayName: "준", role: "member", deactivatedAt: null },
          ],
        });
      if (url === `/channels/${CH}/members` && method === "GET")
        return json(200, { members: server.members });
      if (url === `/channels/${CH}/visibility` && method === "GET") return json(200, server.info);
      const one = /^\/channels\/([^/]+)$/.exec(url);
      const found = one && server.channels.find((c) => c.id === one[1]);
      if (one && method === "GET")
        return found ? json(200, { channel: found }) : json(404, { code: "NOT_FOUND", message: "x" });
      return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: "x" });
    }),
  );
});
afterEach(() => {
  gate.open = true;
  for (const restore of restoreDom) restore();
  vi.unstubAllGlobals();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
  useApprovalStore.getState().reset();
  useUnread.getState().reset();
});

const settings = () => renderRoute(`/c/${CH}/s/${CH}/settings`);
const region = (name: string) => screen.findByRole("region", { name });

describe("채널의 표시", () => {
  it("목록은 # 대신 자물쇠, 머리에는 「비공개」", async () => {
    renderRoute(`/c/${CH}/s/${CH}`);
    const nav = await screen.findByRole("navigation", { name: "채널" });
    expect(await within(nav).findByRole("link", { name: /비공개 채널\s*채용/ })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "공지" })).toBeInTheDocument();
    expect(within(await screen.findByTestId("channel-header")).getByText("비공개")).toBeInTheDocument();
  });
});

describe("참여자", () => {
  it("채널 관리자는 내보내고, 내 줄은 「나가기」 다. 워크스페이스 관리자가 아니어도 설정이 잠기지 않는다", async () => {
    settings();
    const people = await region("참여자");
    expect(await within(people).findByText("채널 관리자")).toBeInTheDocument();
    expect(within(people).getByRole("button", { name: "@mia 내보내기" })).toBeInTheDocument();
    expect(within(people).getByRole("button", { name: "채널 나가기" })).toBeInTheDocument();
    expect(within(people).queryByRole("button", { name: "@owner 내보내기" })).toBeNull();
    expect(screen.queryByText("관리자만 변경할 수 있습니다")).toBeNull();
  });

  it("채널 관리자가 아니면 나가기만 — 워크스페이스 소유자도", async () => {
    server.role = "owner";
    server.members = [seat(MIA, { channelAdmin: true }), seat(ME_ID)];
    server.info = { ...server.info, mayChange: false };
    settings();
    const people = await region("참여자");
    expect(await within(people).findByRole("button", { name: "채널 나가기" })).toBeInTheDocument();
    expect(within(people).queryByRole("button", { name: /내보내기/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "공개로 변경" })).toBeNull();
  });

  it("마지막 참여자면 보관된다고 알리고, 나가면 그 채널을 떠난다", async () => {
    server.members = [seat(ME_ID, { channelAdmin: true })];
    server.answer = (method) => (method === "DELETE" ? json(200, { members: [] }) : undefined);
    const { router } = settings();
    await userEvent.click(await screen.findByRole("button", { name: "채널 나가기" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("마지막 참여자입니다");
    await userEvent.click(within(dialog).getByRole("button", { name: "나가기" }));
    await waitFor(() => expect(router.state.location.pathname).not.toContain("/settings"));
    expect(server.calls).toEqual([
      { method: "DELETE", url: `/channels/${CH}/members/${ME_ID}`, body: undefined },
    ]);
  });
});

describe("공개 범위 바꾸기", () => {
  it("공개로 — 드러날 것을 보이고, 이름을 그대로 적어야 눌린다", async () => {
    server.answer = (method, url) =>
      method === "POST" && url.endsWith("/visibility")
        ? json(200, { channel: channelOf(CH, { name: "채용" }) })
        : undefined;
    settings();
    await userEvent.click(await screen.findByRole("button", { name: "공개로 변경" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(
      await within(dialog).findByText("세션 2개 · 메시지 14개 · 파일 3개 · 문서 1개"),
    ).toBeInTheDocument();
    expect(dialog).toHaveTextContent("멤버 3명 모두가");
    const confirm = within(dialog).getByRole("button", { name: "공개로 변경" });
    const box = within(dialog).getByRole("textbox");
    await userEvent.type(box, "채");
    await userEvent.click(confirm);
    expect(server.calls).toEqual([]);
    await userEvent.type(box, "용");
    await userEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(server.calls.at(-1)?.body).toEqual({ visibility: "public", name: "채용" });
    expect(await screen.findByText("모든 멤버가 볼 수 있습니다.")).toBeInTheDocument();
  });

  it("비공개로 — 창에 보인 사람만 보내고, 그사이 멤버가 바뀌었으면 바뀐 사람으로 다시 보인다", async () => {
    server.channels = [channelOf(CH, { name: "채용" })];
    server.members = [seat(ME_ID), seat(MIA)];
    server.info = { ...server.info, visibility: "public", participants: [MIA, JUN] };
    server.answer = (method, url) =>
      method === "POST" && url.endsWith("/visibility")
        ? json(409, { code: "CONFLICT", message: "채널 멤버가 바뀌었습니다. 다시 확인하세요" })
        : undefined;
    settings();
    await userEvent.click(await screen.findByRole("button", { name: "비공개로 변경" }));
    const dialog = await screen
      .findByRole("dialog", { name: /비공개로 변경할까요/ })
      .catch(() => screen.findByRole("alertdialog"));
    const list = await within(dialog).findByRole("list", { name: "계속 볼 참여자" });
    // 바꾸는 사람은 참여하지 않았어도 남는다
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(dialog).toHaveTextContent("링크로 공개한 문서 1개의 공개가 중지됩니다.");
    server.info = { ...server.info, participants: [MIA] };
    await userEvent.click(within(dialog).getByRole("button", { name: "비공개로 변경" }));
    expect(server.calls.at(-1)?.body).toEqual({ visibility: "private", participants: [ME_ID, MIA, JUN] });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("채널 멤버가 바뀌었습니다");
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(2));
  });

  it("만들기 창에서 비공개를 고르면 그대로 보낸다", async () => {
    server.answer = (method, url) =>
      method === "POST" && url === "/channels"
        ? json(201, { channel: channelOf(CH2, { name: "평가", visibility: "private" }) })
        : undefined;
    renderRoute(`/c/${CH}/s/${CH}`);
    const nav = await screen.findByRole("navigation", { name: "채널" });
    await userEvent.click(within(nav).getByRole("button", { name: "채널 만들기" }));
    const dialog = await screen.findByRole("dialog", { name: "채널 만들기" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "이름" }), "평가");
    await userEvent.click(within(dialog).getByRole("radio", { name: /비공개/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "만들기" }));
    await waitFor(() => expect(server.calls[0]?.body).toEqual({ name: "평가", visibility: "private" }));
  });
});

describe("설정의 채널 화면", () => {
  it("길이 열리기 전에는 만들기 창의 공개 범위도, 고를 채널도 없다", async () => {
    gate.open = false;
    server.role = "admin";
    server.marked = [{ id: CH2, name: "급여", participants: [MIA] }];
    server.abandoned = [{ id: uid(77), createdAt: iso(0), lastActivityAt: null, messages: 128 }];
    renderRoute("/settings/channels");
    await region("참여자가 없는 비공개 채널");
    expect(screen.queryByRole("region", { name: "공개 범위를 선택할 채널" })).toBeNull();
    // 채널 목록은 설정에서 나와야 있다 — 그동안 사이드바는 설정 메뉴다
    await userEvent.click(screen.getByRole("link", { name: "대화로 돌아가기" }));
    const nav = await screen.findByRole("navigation", { name: "채널" });
    await userEvent.click(within(nav).getByRole("button", { name: "채널 만들기" }));
    const dialog = await screen.findByRole("dialog", { name: "채널 만들기" });
    expect(within(dialog).queryByRole("radio")).toBeNull();
  });

  it("고를 채널과, 관리자에게 이름 없는 채널을 보인다", async () => {
    server.role = "admin";
    server.marked = [{ id: CH2, name: "급여", participants: [MIA] }];
    server.abandoned = [{ id: uid(77), createdAt: iso(0), lastActivityAt: null, messages: 128 }];
    server.answer = (method) => {
      if (method === "POST") server.marked = [];
      if (method === "DELETE") server.abandoned = [];
      return method === "POST"
        ? json(200, { channel: channelOf(CH2, { name: "급여" }) })
        : method === "DELETE"
          ? json(200, { ok: true })
          : undefined;
    };
    renderRoute("/settings/channels");
    const marked = await region("공개 범위를 선택할 채널");
    expect(marked).toHaveTextContent("참여자 미아");
    await userEvent.click(within(marked).getByRole("button", { name: "급여 공개로 유지" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "공개 범위를 선택할 채널" })).toBeNull());
    const empty = await region("참여자가 없는 비공개 채널");
    expect(empty).toHaveTextContent("메시지 128개");
    await userEvent.click(within(empty).getByRole("button", { name: /비공개 채널 삭제/ }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "삭제" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "참여자가 없는 비공개 채널" })).toBeNull(),
    );
    expect(server.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST /channels/${CH2}/visibility`,
      `DELETE /channels/abandoned/${uid(77)}`,
    ]);
  });

  it("멤버는 참여자가 없는 채널을 묻지도 않는다", async () => {
    renderRoute("/settings/channels");
    await screen.findByText("보관된 채널이 없습니다");
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(asked.some((u) => u.endsWith("/channels/abandoned"))).toBe(false);
  });
});

describe("못 보게 된 순간", () => {
  function attached() {
    const queryClient = createQueryClient(() => {});
    fake.socket.connected = true;
    fake.socket.active = true;
    const subscriptions = createSubscriptions({ socket: fake.wire, queryClient });
    const detach = attachHandlers(fake.wire, {
      queryClient,
      subscriptions,
      onUnauthorized: vi.fn(),
      notify: { currentChannelId: () => CH, currentConversationId: () => undefined, openActivity: vi.fn() },
    });
    return { queryClient, detach, subscriptions };
  }

  it("보던 화면이 이름과 함께 바뀌고, 그 채널의 것이 이 탭에 남지 않는다", async () => {
    const { queryClient: qc, detach } = attached();
    const SECRET = "비밀 이야기";
    const line = msg(1, { channelId: CH, conversationId: CH, bodyMd: SECRET });
    renderRoute(`/c/${CH}/s/${CH}`, qc);
    expect(await screen.findByRole("textbox", { name: "메시지 입력" })).toBeInTheDocument();
    act(() => {
      qc.setQueryData(qk.timeline(CH, uid(5)), upsertMany(emptyTimeline(), [line]));
      qc.setQueryData(["search", "비밀"], { hits: [{ channelId: CH, text: SECRET }] });
      qc.setQueryData(["search", "공지"], { hits: [{ channelId: CH2, text: "공지 글" }] });
      qc.setQueryData(qk.recentChannels, [CH, CH2]);
      draftsOf(qc).set(`${CH}:${CH}`, { doc: { type: "doc" } });
      draftsOf(qc).set(`${CH2}:${CH2}`, { doc: { type: "doc" } });
      useApprovalStore.getState().apply(approval({ channelId: CH }));
      server.channels = server.channels.filter((c) => c.id !== CH);
      fake.serverEmit("channel.hidden", { channelIds: [CH] });
    });
    expect(await screen.findByText("이 채널을 더 볼 수 없습니다")).toBeInTheDocument();
    expect(screen.getByText(/‘채용’ 채널의 참여자가 아닙니다/)).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "채널" });
    expect(within(nav).queryByRole("link", { name: /채용/ })).toBeNull();
    const kept = JSON.stringify(
      qc
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data ?? null),
    );
    expect(kept).not.toContain(SECRET);
    expect(kept).not.toContain("채용");
    expect(kept).toContain("공지 글");
    expect(qc.getQueryData(qk.recentChannels)).toEqual([CH2]);
    expect([...draftsOf(qc).keys()]).toEqual([`${CH2}:${CH2}`]);
    expect(useApprovalStore.getState().byChannel[CH]).toBeUndefined();
    detach();
  });

  it("다시 초대받으면 그 자리에서 다시 구독한다", async () => {
    const { detach, subscriptions } = attached();
    const again = vi.spyOn(subscriptions, "catchUp").mockResolvedValue();
    void subscriptions.enter(CH).catch(() => undefined);
    useLostChannels.setState({ names: { [CH]: "채용" } });
    act(() =>
      fake.serverEmit("channel.created", { channel: channelOf(CH, { name: "채용", visibility: "private" }) }),
    );
    expect(again).toHaveBeenCalledWith(CH);
    expect(useLostChannels.getState().names).toEqual({});
    detach();
  });
});
