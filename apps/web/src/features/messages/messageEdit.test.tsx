import { type Channel, ComponentsV1, type Message, type Person } from "@dodok/shared";
import { type QueryClient, skipToken, useQuery } from "@tanstack/react-query";
import { fireEvent, act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { ChannelArchivedContext } from "@/features/channels/archived";
import { type DmView, DmViewContext } from "@/features/dms/context";
import { fromLatest, type Timeline } from "@/features/messages/timeline";
import { updateTimeline } from "@/realtime/timelineCache";
import { stubEditorDom } from "../../../test/domStubs";
import { dmChannelOf } from "../../../test/dms";
import { AGENT, CH, msg, uid, USER } from "../../../test/fixtures";
import { authorsClient, DEV, ME_USER, OWNER_PERSON, renderWithClient } from "../../../test/messages";
import { channelOf, json } from "../../../test/shellApi";
import { MessageItem } from "./MessageItem";

// 메시지 수정·삭제(스펙 5.6, 계획 Task 6) — 메뉴의 권한 표시·그 자리 편집·삭제 확인·흔적 줄

const MIA = uid(12);
const MIA_PERSON: Person = { ...OWNER_PERSON, id: MIA, handle: "mia", displayName: "미아", role: "member" };
const asMember = (qc: QueryClient) =>
  qc.setQueryData(qk.me, { ...ME_USER, user: { ...ME_USER.user, id: MIA, handle: "mia" }, role: "member" });

/** 그 글을 타임라인 캐시에서 읽어 그린다 — 뮤테이션이 고친 캐시가 화면에 오는지 본다 */
function Live({ id }: { id: string }) {
  const m = useQuery<Timeline, Error, Message | undefined>({
    queryKey: qk.timeline(CH, CH),
    queryFn: skipToken,
    select: (t) => t.items.find((x) => x.id === id),
  }).data;
  return m ? <MessageItem message={m} head /> : null;
}

function renderLive(m: Message, qc: QueryClient = client()) {
  updateTimeline(qc, CH, CH, (t) => fromLatest(t, [m], false));
  return renderWithClient(<Live id={m.id} />, qc);
}

const client = () => authorsClient([DEV], [OWNER_PERSON, MIA_PERSON]);

let restore: () => void;
let user: ReturnType<typeof userEvent.setup>;
let requests: { method: string; url: string; body: unknown }[];
let reply: (method: string, url: string, body: unknown) => Response;
beforeEach(() => {
  restore = stubEditorDom();
  user = userEvent.setup();
  requests = [];
  reply = () => json(404, { code: "NOT_FOUND", message: "x" });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      requests.push({ method, url: String(input), body });
      return reply(method, String(input), body);
    }),
  );
});
afterEach(() => {
  restore();
  vi.unstubAllGlobals();
});

const menuButton = () => screen.queryByRole("button", { name: "더 보기" });
/** jsdom 에서는 메뉴를 키보드로 연다(작성기 이름 메뉴 시험과 같은 꼴) */
async function openMenu(): Promise<HTMLElement> {
  (menuButton() as HTMLElement).focus();
  await user.keyboard("{Enter}");
  return screen.findByRole("menu");
}
async function menuItems(): Promise<string[]> {
  const button = menuButton();
  if (!button) return [];
  const menu = await openMenu();
  const items = within(menu)
    .getAllByRole("menuitem")
    .map((i) => i.textContent ?? "");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return items;
}
const dmView = (kind: DmView["kind"], channel: Channel): DmView => ({ kind, channel, readOnly: null });
const inDm = (view: DmView, ui: ReactElement) => (
  <DmViewContext.Provider value={view}>{ui}</DmViewContext.Provider>
);

/** 권한과 상관없이 늘 맨 위에 있는 둘 */
const COPY = ["텍스트 복사", "링크 복사"];
/** 쓸 수 있는 채널에서는 문서로도 만든다 */
const MENU = [...COPY, "문서로 만들기"];

describe("메뉴 — 권한 표시", () => {
  it("내 글에는 글 복사·링크 복사·수정·삭제 순서", async () => {
    renderWithClient(<MessageItem message={msg(1)} head />, client());
    expect(await menuItems()).toEqual([...MENU, "수정", "삭제"]);
  });

  it("member 의 남의 글(사람·에이전트) 메뉴는 복사와 문서로 만들기뿐이다", async () => {
    const qc = client();
    asMember(qc);
    const view = renderWithClient(<MessageItem message={msg(1)} head />, qc);
    expect(await menuItems()).toEqual(MENU);
    view.rerender(
      <MessageItem message={msg(2, { authorType: "agent", authorId: AGENT, runId: uid(101) })} head />,
    );
    expect(await menuItems()).toEqual(MENU);
  });

  it("owner·admin 은 일반 채널의 남의 사람 글·에이전트 글에 삭제만", async () => {
    const view = renderWithClient(<MessageItem message={msg(1, { authorId: MIA })} head />, client());
    expect(await menuItems()).toEqual([...MENU, "삭제"]);
    view.rerender(
      <MessageItem message={msg(2, { authorType: "agent", authorId: AGENT, runId: uid(101) })} head />,
    );
    expect(await menuItems()).toEqual([...MENU, "삭제"]);
  });

  it("사람 DM·그룹 DM(direct)에서는 owner 도 남의 글은 고치거나 지울 수 없다 — 내 글은 수정·삭제", async () => {
    const direct = dmView("direct", channelOf(CH, { kind: "direct" }));
    const view = renderWithClient(
      inDm(direct, <MessageItem message={msg(1, { authorId: MIA })} head />),
      client(),
    );
    expect(await menuItems()).toEqual(MENU);
    view.rerender(inDm(direct, <MessageItem message={msg(2)} head />));
    expect(await menuItems()).toEqual([...MENU, "수정", "삭제"]);
  });

  it("에이전트 DM 의 주인은 에이전트 글을 지울 수 있다 — 주인이 아니면 지울 수 없다", async () => {
    const agentMsg = msg(1, { authorType: "agent", authorId: AGENT, runId: uid(101) });
    const qc = client();
    const mine = dmView("dm", dmChannelOf(CH, USER, AGENT));
    const view = renderWithClient(inDm(mine, <MessageItem message={agentMsg} head />), qc);
    expect(await menuItems()).toEqual([...MENU, "삭제"]);
    view.rerender(inDm(dmView("dm", dmChannelOf(CH, MIA, AGENT)), <MessageItem message={agentMsg} head />));
    expect(await menuItems()).toEqual(MENU);
  });

  it("카드·자동화·위임 글(서브세션 앵커 포함)은 고치거나 지울 수 없고, 시스템 글에는 메뉴가 없다", async () => {
    const view = renderWithClient(
      <MessageItem
        message={msg(1, {
          authorType: "agent",
          authorId: AGENT,
          components: ComponentsV1.parse({
            id: "cmp_1",
            blocks: [{ type: "actions", items: [{ type: "button", id: "ok", label: "확인" }] }],
          }),
        })}
        head
      />,
      client(),
    );
    expect(await menuItems()).toEqual(MENU);
    for (const m of [
      msg(3, { authorType: "automation", authorId: uid(77) }),
      msg(4, {
        authorType: "agent",
        authorId: AGENT,
        delegation: { status: "gathering", total: 1, finished: 0 },
      }),
      msg(5, {
        authorType: "agent",
        authorId: AGENT,
        delegation: { status: "gathering", total: 1, finished: 0, subsessions: true },
      }),
    ]) {
      view.rerender(<MessageItem message={m} head />);
      expect(await menuItems()).toEqual(MENU);
    }
    view.rerender(
      <MessageItem
        message={msg(6, {
          kind: "system",
          authorType: "system",
          authorId: undefined,
          systemMeta: { kind: "info" },
        })}
        head
      />,
    );
    expect(menuButton()).toBeNull();
  });

  it("보관한 채널과 읽기 전용 DM 에서는 내 글도 복사 둘뿐이다", async () => {
    const view = renderWithClient(
      <ChannelArchivedContext.Provider value>
        <MessageItem message={msg(1)} head />
      </ChannelArchivedContext.Provider>,
      client(),
    );
    expect(await menuItems()).toEqual(COPY);
    view.rerender(
      inDm(
        { ...dmView("dm", dmChannelOf(CH, USER, AGENT)), readOnly: "agent_disabled" },
        <MessageItem message={msg(2)} head />,
      ),
    );
    expect(await menuItems()).toEqual(COPY);
  });

  it("본문 없는 글(첨부만)에는 「텍스트 복사」가 없다", async () => {
    renderWithClient(<MessageItem message={msg(1, { bodyMd: "" })} head />, client());
    expect(await menuItems()).toEqual(["링크 복사", "수정", "삭제"]);
  });
});

describe("수정", () => {
  it("수정 → 본문을 고쳐 Enter → PATCH(멘션은 토큰 그대로) → 그 자리에 새 본문과 (수정됨)", async () => {
    const m = msg(1, { bodyMd: `<@a:${AGENT}> 보고 부탁` });
    reply = (method, _url, body) =>
      method === "PATCH"
        ? json(200, {
            message: {
              ...m,
              bodyMd: (body as { bodyMd: string }).bodyMd,
              editedAt: "2027-01-15T09:00:00.000Z",
            },
          })
        : json(404, { code: "NOT_FOUND", message: "x" });
    renderLive(m);
    await user.click(within(await openMenu()).getByRole("menuitem", { name: "수정" }));
    const box = await screen.findByRole("textbox", { name: "메시지 수정" });
    expect(box).toHaveTextContent("@dev 보고 부탁");
    await waitFor(() => expect(box).toHaveFocus());
    await user.keyboard(" 지금{Enter}");

    await waitFor(() => expect(screen.queryByRole("textbox", { name: "메시지 수정" })).toBeNull());
    expect(requests.filter((r) => r.method === "PATCH")).toEqual([
      {
        method: "PATCH",
        url: `/api/v1/orgs/default/messages/${m.id}`,
        body: { bodyMd: `<@a:${AGENT}> 보고 부탁 지금` },
      },
    ]);
    expect(screen.getByText(/보고 부탁 지금/)).toBeInTheDocument();
    expect(screen.getByText("(수정됨)")).toBeInTheDocument();
  });

  it("Esc 는 요청 없이 취소하고 원래 본문으로", async () => {
    renderLive(msg(1, { bodyMd: "원래 본문" }));
    await user.click(within(await openMenu()).getByRole("menuitem", { name: "수정" }));
    const box = await screen.findByRole("textbox", { name: "메시지 수정" });
    await waitFor(() => expect(box).toHaveFocus());
    await user.keyboard(" 덧붙임{Escape}");
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "메시지 수정" })).toBeNull());
    expect(requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(screen.getByText("원래 본문")).toBeInTheDocument();
  });

  it("동작 줄의 단추에 올리면 이름이 뜬다", async () => {
    renderWithClient(<MessageItem message={msg(1, { bodyMd: "글" })} head />, client());
    for (const name of ["더 보기", "반응 추가", "스레드에서 답하기"]) {
      const target = screen.getByLabelText(name);
      fireEvent.pointerMove(document.body);
      await user.hover(target);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(name);
      expect(target).not.toHaveAttribute("title");
      await user.unhover(target);
    }
  });

  it("고치는 동안에는 반응·더보기·답글 단추가 편집 칸 위에 뜨지 않는다", async () => {
    renderLive(msg(1, { bodyMd: "글" }));
    expect(screen.getByRole("button", { name: "반응 추가" })).toBeInTheDocument();
    await user.click(within(await openMenu()).getByRole("menuitem", { name: "수정" }));
    await screen.findByRole("textbox", { name: "메시지 수정" });
    for (const name of ["반응 추가", "더 보기", "스레드에서 답하기"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  /** 수정 메뉴로 편집 칸을 열고 초점이 들어올 때까지 — PATCH 는 받은 본문을 그대로 돌려준다 */
  async function startEditing(m: Message, qc?: QueryClient): Promise<HTMLElement> {
    reply = (method, _url, body) =>
      method === "PATCH"
        ? json(200, { message: { ...m, bodyMd: (body as { bodyMd: string }).bodyMd } })
        : json(404, { code: "NOT_FOUND", message: "x" });
    renderLive(m, qc);
    await user.click(within(await openMenu()).getByRole("menuitem", { name: "수정" }));
    const box = await screen.findByRole("textbox", { name: "메시지 수정" });
    await waitFor(() => expect(box).toHaveFocus());
    return box;
  }
  const patches = () => requests.filter((r) => r.method === "PATCH").map((r) => r.body);
  const closed = () =>
    waitFor(() => expect(screen.queryByRole("textbox", { name: "메시지 수정" })).toBeNull());

  it("여러 줄 글(빈 줄 포함)은 줄을 그대로 두고 돌아간다 — 끝에 덧붙이면 그 한 곳만 바뀐다", async () => {
    await startEditing(msg(1, { bodyMd: "첫 줄\n\n셋째 줄" }));
    await user.keyboard(" 끝{Enter}");
    await closed();
    expect(patches()).toEqual([{ bodyMd: "첫 줄\n\n셋째 줄 끝" }]);
  });

  it("Shift+Enter 는 저장하지 않고 줄을 바꾼다 — 저장한 본문에 줄바꿈 하나", async () => {
    const box = await startEditing(msg(1, { bodyMd: "한 줄" }));
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(patches()).toEqual([]);
    expect(box).toBeInTheDocument();
    await user.keyboard("둘째{Enter}");
    await closed();
    expect(patches()).toEqual([{ bodyMd: "한 줄\n둘째" }]);
  });

  it("고치지 않고 Enter 면 요청 없이 닫는다", async () => {
    await startEditing(msg(1, { bodyMd: `<@a:${AGENT}> 그대로\n둘째 줄` }));
    await user.keyboard("{Enter}");
    await closed();
    expect(requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("@ 를 치면 작성기와 같은 멘션 후보가 뜬다 — 후보가 열린 동안 Esc 는 후보만 닫고 편집은 남는다", async () => {
    const qc = client();
    qc.setQueryData(qk.members(CH), [
      {
        id: "m-dev",
        channelId: CH,
        memberType: "agent",
        memberId: DEV.id,
        autoRespond: false,
        aliases: [],
        joinedAt: "2027-01-15T08:00:00.000Z",
      },
    ]);
    await startEditing(msg(1, { bodyMd: "글" }), qc);
    await user.keyboard(" @de");
    const list = await screen.findByRole("listbox", { name: "멘션 후보" });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([expect.stringContaining("@dev")]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "멘션 후보" })).toBeNull());
    expect(screen.getByRole("textbox", { name: "메시지 수정" })).toBeInTheDocument();
    expect(requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("서버가 VALIDATION 으로 거절하면 편집 칸을 남기고 그 문구를 보인다", async () => {
    reply = (method) =>
      method === "PATCH"
        ? json(400, { code: "VALIDATION", message: "본문이 비었습니다" })
        : json(404, { code: "NOT_FOUND", message: "x" });
    renderLive(msg(1, { bodyMd: "글" }));
    await user.click(within(await openMenu()).getByRole("menuitem", { name: "수정" }));
    const box = await screen.findByRole("textbox", { name: "메시지 수정" });
    await waitFor(() => expect(box).toHaveFocus());
    await user.keyboard(" 더{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("본문이 비었습니다");
    expect(screen.getByRole("textbox", { name: "메시지 수정" })).toBeInTheDocument();
  });
});

describe("삭제", () => {
  it("삭제 → 확인 대화상자 → DELETE → 「삭제된 메시지입니다」 흔적 줄", async () => {
    const m = msg(1, { bodyMd: "지울 글", reactions: [{ emoji: "👍", count: 1, userIds: [USER] }] });
    reply = (method) =>
      method === "DELETE"
        ? json(200, {
            message: { ...m, bodyMd: "", reactions: [], deletedAt: "2027-01-15T09:00:00.000Z" },
          })
        : json(404, { code: "NOT_FOUND", message: "x" });
    renderLive(m);
    await user.click(within(await openMenu()).getByRole("menuitem", { name: "삭제" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(requests.filter((r) => r.method === "DELETE")).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "삭제" }));

    expect(await screen.findByText("삭제된 메시지입니다")).toBeInTheDocument();
    expect(requests.filter((r) => r.method === "DELETE").map((r) => r.url)).toEqual([
      `/api/v1/orgs/default/messages/${m.id}`,
    ]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByText("지울 글")).toBeNull();
  });
});

describe("지운 글 렌더", () => {
  const deleted = (over: Partial<Message> = {}) =>
    msg(1, { bodyMd: "", deletedAt: "2027-01-15T09:00:00.000Z", ...over });

  it("작성자·시각과 흐린 「삭제된 메시지입니다」 — 메뉴·반응·답글 단추 없음", () => {
    renderWithClient(<MessageItem message={deleted()} head />, client());
    expect(screen.getByText("삭제된 메시지입니다")).toBeInTheDocument();
    expect(screen.getByText("주인")).toBeInTheDocument();
    for (const name of ["더 보기", "반응 추가", "스레드에서 답하기"])
      expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByRole("link", { name: "스레드에서 답하기" })).toBeNull();
  });

  it("답글이 남은 루트는 스레드 칩이 남는다", () => {
    renderWithClient(
      <MessageItem
        message={deleted({
          threadSummary: { count: 2, lastAt: "2027-01-15T09:00:00.000Z", agentIds: [] },
        })}
        head
      />,
      client(),
    );
    expect(screen.getByText("삭제된 메시지입니다")).toBeInTheDocument();
    expect(document.querySelector('[data-slot="thread-chip"]')).not.toBeNull();
  });

  it("에이전트 DM 에서 지운 에이전트 답도 흔적 줄이다", () => {
    act(() => {
      renderWithClient(
        inDm(
          dmView("dm", dmChannelOf(CH, USER, AGENT)),
          <MessageItem message={deleted({ authorType: "agent", authorId: AGENT, runId: uid(101) })} head />,
        ),
        client(),
      );
    });
    expect(screen.getByText("삭제된 메시지입니다")).toBeInTheDocument();
  });
});
