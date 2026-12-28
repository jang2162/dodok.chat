import {
  boardBrief,
  type BoardItemDetail,
  type BoardItemSummary,
  type BoardView,
  type Message,
  BoardGroup,
  BOARD_GROUP_STATUSES,
} from "@dodok/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { emptyTimeline, type Timeline } from "@/features/messages/timeline";
import { setChannelSeq } from "@/realtime/timelineCache";
import { useWireStatus } from "@/realtime/wire";
import { flushEditorFrames } from "../../../test/composerHarness";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket } from "../../../test/fakeSocket";
import { AGENT, CH, msg, uid } from "../../../test/fixtures";
import { DEV } from "../../../test/messages";
import { stubScrollLayout } from "../../../test/scrollLayout";
import { channelOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";
import { boardChanged } from "./queries";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

const API = "/api/v1/orgs/default";
const BOARD = uid(8_000);
const MIA = uid(8_100);
const SUB = uid(8_200);
const AT = "2026-12-01T03:00:00.000Z";
const PAGE = `/c/${CH}/s/${CH}/board`;

const itemOf = (n: number, over: Partial<BoardItemDetail> = {}): BoardItemDetail => ({
  id: uid(9_000 + n),
  boardId: BOARD,
  channelId: CH,
  number: n,
  title: `항목 ${n}`,
  status: "planned",
  approvalPending: false,
  version: 1,
  lastActivityAt: AT,
  description: "로그를 본다",
  doneMeans: "시험이 통과한다",
  contentVersion: 1,
  contentUpdatedBy: { type: "user", id: "u" },
  contentUpdatedAt: AT,
  forced: false,
  links: [],
  activities: [{ seq: 1, kind: "created", by: { type: "user", id: "u" }, createdAt: AT }],
  earlierActivities: 0,
  ...over,
});
const subLink = (state: "open" | "needs_attention" | "closed") =>
  ({ kind: "conversation", id: uid(1), conversationId: SUB, title: "맡긴 일", state }) as const;

/** 목록과 상세를 한 자리에서 내는 가짜 서버 */
let items: BoardItemDetail[];
let exists: boolean;
let me: object;
let archivedAt: string | null;
let answer: Map<string, (body: Record<string, unknown>) => Response>;
let sent: { key: string; body: Record<string, unknown> }[];
let othersWrote: boolean;
let busy: { agentId: string; number: number | null }[];
let restore: Array<() => void>;

const view = (): BoardView => ({
  board: exists ? { id: BOARD, channelId: CH, conversationId: uid(8_001), createdAt: AT } : null,
  groups: BoardGroup.options.flatMap((group) => {
    const all = items.filter((i) => BOARD_GROUP_STATUSES[group].includes(i.status));
    return all.length === 0 ? [] : [{ group, total: all.length, items: all.slice(0, 5) }];
  }),
  myTurn: items.filter((i) => i.status === "needs_you" && i.sponsorId === "u").length,
});
const failure = (code: "CONFLICT" | "VALIDATION" | "NOT_FOUND", details: object = {}, status = 409) =>
  json(status, {
    code: { CONFLICT: "conflict", VALIDATION: "validation_failed", NOT_FOUND: "not_found" }[code],
    title: code,
    userMessage: "서버의 말",
    params: details,
  });

beforeEach(() => {
  restore = [stubEditorDom(), stubScrollLayout({ width: 800, height: 600 })];
  wire.socket = createFakeSocket().wire;
  useWireStatus.getState().setStatus("connected");
  items = [];
  exists = true;
  me = ME;
  archivedAt = null;
  answer = new Map();
  sent = [];
  busy = [];
  othersWrote = false;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const key = `${method} ${url.replace(API, "")}`;
      const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
      if (method !== "GET") sent.push({ key, body });
      const own = answer.get(key);
      if (own) return own(body);
      if (url === "/api/v1/auth/me") return json(200, me);
      if (url === `${API}/agents`) return json(200, { agents: [DEV] });
      if (url === `${API}/channels`) return json(200, { channels: [channelOf(CH, { archivedAt })] });
      if (url === `${API}/channels/${CH}`) return json(200, { channel: channelOf(CH, { archivedAt }) });
      if (url === `${API}/channels/${CH}/members`)
        return json(200, {
          members: [
            { channelId: CH, memberType: "agent", memberId: AGENT, autoRespond: "mentions", joinedAt: AT },
          ],
        });
      if (url === `${API}/channels/${CH}/board`) return json(200, view());
      const list = /\/boards\/[^/]+\/items\?(.*)$/.exec(url);
      if (list && method === "GET") {
        const q = new URLSearchParams(list[1]);
        const group = q.get("group") as BoardGroup | null;
        const from = Number(q.get("cursor") ?? 0);
        const all: BoardItemSummary[] = items.filter(
          (i) =>
            (!group || BOARD_GROUP_STATUSES[group].includes(i.status)) && i.title.includes(q.get("q") ?? ""),
        );
        return json(200, {
          data: all.slice(from, from + 20),
          ...(all.length > from + 20 ? { nextCursor: String(from + 20) } : {}),
        });
      }
      const one = /\/board-items\/([^/]+)(\/brief)?$/.exec(url);
      const item = items.find((i) => i.id === one?.[1]);
      if (one && method === "GET") {
        if (!item) return failure("NOT_FOUND", {}, 404);
        return json(
          200,
          one[2]
            ? {
                brief: boardBrief(item),
                contentVersion: item.contentVersion,
                updatedBy: item.contentUpdatedBy,
                updatedAt: item.contentUpdatedAt,
                othersWrote,
                busy,
              }
            : item,
        );
      }
      return shellGet(input, init) ?? failure("NOT_FOUND", {}, 404);
    }),
  );
});
afterEach(async () => {
  await flushEditorFrames();
  for (const fn of restore) fn();
  vi.unstubAllGlobals();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

const panel = async () => screen.findByTestId("page-channel-panel");
const click = async (name: string | RegExp, role = "button", within_ = document.body) =>
  userEvent.click(await within(within_).findByRole(role, { name }));
const bodyOf = (key: string) => sent.find((s) => s.key === key)?.body;

describe("목록", () => {
  it("묶음은 확인 필요가 먼저이고, 예정과 닫힘은 접혀 있다", async () => {
    items = [
      itemOf(1),
      itemOf(2, { status: "done" }),
      itemOf(3, { status: "in_progress", assignee: { type: "agent", id: AGENT } }),
      itemOf(4, { status: "needs_you", attentionReason: "review", sponsorId: "u" }),
    ];
    renderRoute(PAGE);
    const p = await panel();
    await within(p).findByText("항목 4");
    expect(
      within(p)
        .getAllByRole("region")
        .map((r) => r.getAttribute("aria-label")),
    ).toEqual(["확인 필요", "진행 중", "예정", "닫힘"]);
    expect(within(p).getByText("결과 확인")).toBeInTheDocument();
    expect(within(p).queryByText("항목 1")).toBeNull();
    await click(/예정/, "button", p);
    expect(await within(p).findByText("항목 1")).toBeInTheDocument();
    // 내 차례의 수는 탭의 이름에도 실린다
    expect(within(p).getByRole("link", { name: "현황, 내 차례 1" })).toBeInTheDocument();
  });

  it("다섯이 넘으면 더 보기로 이어 받는다", async () => {
    items = Array.from({ length: 27 }, (_, i) => itemOf(i + 1, { status: "in_progress" }));
    renderRoute(PAGE);
    const p = await panel();
    await within(p).findByText("항목 1");
    const rows = () => within(p).getAllByText(/^항목 \d+$/).length;
    expect(rows()).toBe(5);
    await click("더 보기", "button", p);
    await waitFor(() => expect(rows()).toBe(20));
    await click("더 보기", "button", p);
    await waitFor(() => expect(rows()).toBe(27));
    expect(within(p).queryByRole("button", { name: "더 보기" })).toBeNull();
    await userEvent.type(within(p).getByRole("searchbox", { name: "항목 검색" }), "없는 말");
    expect(await within(p).findByText("검색 결과가 없습니다")).toBeInTheDocument();
  });

  it("없으면 관리자는 만들고, 멤버는 누가 만들 수 있는지 안다", async () => {
    exists = false;
    answer.set(`POST /channels/${CH}/board`, () => {
      exists = true;
      return json(201, view());
    });
    renderRoute(PAGE);
    await click("만들기", "button", await panel());
    expect(await screen.findByText("항목이 없습니다")).toBeInTheDocument();
  });
  it("멤버에게는 만드는 버튼이 없다", async () => {
    exists = false;
    me = { ...ME, role: "member" };
    renderRoute(PAGE);
    expect(await screen.findByText("관리자가 만들 수 있습니다.")).toBeInTheDocument();
    expect(within(await panel()).queryByRole("button", { name: "만들기" })).toBeNull();
  });

  it("불러오지 못하면 다시 시도한다", async () => {
    answer.set(`GET /channels/${CH}/board`, () => failure("VALIDATION", {}, 400));
    renderRoute(PAGE);
    expect(await screen.findByText(/현황을 불러오지 못했습니다/)).toBeInTheDocument();
    answer.delete(`GET /channels/${CH}/board`);
    await click("다시 시도");
    expect(await screen.findByText("항목이 없습니다")).toBeInTheDocument();
  });

  it("보관한 채널은 읽기만 한다", async () => {
    archivedAt = AT;
    items = [itemOf(1, { status: "needs_you", attentionReason: "review", sponsorId: "u" })];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    await within(p).findByRole("heading", { name: "항목 1" });
    for (const name of ["완료로 닫기", "다시 맡기기", "등록", "링크 추가"])
      expect(within(p).queryByRole("button", { name })).toBeNull();
    // 할 수 있는 일이 없으니 내 차례도 세지 않는다
    expect(within(p).getByRole("link", { name: "현황" })).toBeInTheDocument();
  });
});

describe("상세", () => {
  it("없는 항목과 다른 채널의 항목은 같은 화면이다", async () => {
    items = [itemOf(1, { channelId: uid(5), title: "남의 비밀" })];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    expect(await screen.findByText("항목을 찾을 수 없습니다")).toBeInTheDocument();
    expect(screen.queryByText("남의 비밀")).toBeNull();
  });

  it("질문이면 서브세션에서 답하게 한다", async () => {
    items = [
      itemOf(1, {
        status: "needs_you",
        attentionReason: "question",
        attentionText: "어느 쪽으로 할까요?",
        assignee: { type: "agent", id: AGENT },
        links: [subLink("needs_attention")],
      }),
    ];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    expect(await within(p).findByText("어느 쪽으로 할까요?")).toBeInTheDocument();
    expect(within(p).getByRole("link", { name: "서브세션에서 답하기" })).toHaveAttribute(
      "href",
      `/c/${CH}/s/${SUB}`,
    );
  });

  it("다시 연 항목에서 앞의 결과를 기록에서 본다", async () => {
    items = [
      itemOf(1, {
        activities: [
          { seq: 1, kind: "done", by: { type: "user", id: "u" }, text: "쿠폰을 되돌림", createdAt: AT },
          { seq: 2, kind: "reopened", by: { type: "user", id: "u" }, createdAt: AT },
        ],
      }),
    ];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    expect(await screen.findByText("쿠폰을 되돌림")).toBeInTheDocument();
  });

  it("맡긴 서브세션의 연결은 지우지 못하고, 주소는 지운다", async () => {
    items = [
      itemOf(1, {
        links: [subLink("closed"), { kind: "url", id: uid(2), url: "https://example.com", title: "참고" }],
      }),
    ];
    const id = items[0]!.id;
    answer.set(`DELETE /board-items/${id}/links/${uid(2)}`, () => {
      items = [{ ...items[0]!, version: 2, links: [subLink("closed")] }];
      return json(200, items[0]);
    });
    renderRoute(`${PAGE}/${id}`);
    await screen.findByText("참고");
    expect(screen.queryByRole("button", { name: "‘맡긴 일’ 연결 제거" })).toBeNull();
    await click("‘참고’ 연결 제거");
    await waitFor(() => expect(screen.queryByText("참고")).toBeNull());
  });
});

describe("수정", () => {
  it("다른 사람이 먼저 고쳤으면 두 글을 보이고, 쓰던 글을 지우지 않는다", async () => {
    items = [itemOf(1)];
    const id = items[0]!.id;
    const theirs = itemOf(1, {
      title: "미아가 고친 제목",
      contentVersion: 2,
      version: 2,
      contentUpdatedBy: { type: "user", id: MIA },
    });
    answer.set(`PATCH /board-items/${id}`, (b) =>
      b.contentVersion === 1
        ? failure("CONFLICT", { item: theirs })
        : json(200, { ...theirs, title: b.title, contentVersion: 3, version: 3 }),
    );
    renderRoute(`${PAGE}/${id}`);
    await screen.findByRole("heading", { name: "항목 1" });
    await click("더 보기", "button", (await screen.findByRole("article")) as HTMLElement);
    await click("수정", "menuitem");
    const dialog = await screen.findByRole("dialog", { name: "항목 수정" });
    const title = within(dialog).getByRole("textbox", { name: /제목/ });
    await userEvent.clear(title);
    await userEvent.type(title, "내 제목");
    await click("저장", "button", dialog);
    expect(await within(dialog).findByText("미아가 고친 제목")).toBeInTheDocument();
    expect(title).toHaveValue("내 제목");
    expect(within(dialog).queryByRole("button", { name: "저장" })).toBeNull();
    await click("내 변경 사항 사용", "button", dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent.at(-1)?.body).toMatchObject({ title: "내 제목", contentVersion: 2 });
  });

  it("추가에 실패하면 창과 글이 남는다", async () => {
    answer.set(`POST /boards/${BOARD}/items`, () => failure("VALIDATION", {}, 400));
    renderRoute(PAGE);
    await click("항목 추가");
    const dialog = await screen.findByRole("dialog", { name: "항목 추가" });
    await click("추가", "button", dialog);
    expect(await within(dialog).findByText("제목을 입력하세요")).toBeInTheDocument();
    await userEvent.type(within(dialog).getByRole("textbox", { name: /제목/ }), "새 일");
    await click("추가", "button", dialog);
    expect(await within(dialog).findByText(/추가하지 못했습니다/)).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: /제목/ })).toHaveValue("새 일");
  });
});

describe("맡기기", () => {
  const open = async () => {
    await click("에이전트에게 맡기기");
    return screen.findByRole("dialog", { name: "에이전트에게 맡기기" });
  };

  it("받을 글 전체를 보이고, 창을 연 뒤 바뀌면 다시 확인할 때까지 막는다", async () => {
    items = [itemOf(1)];
    const id = items[0]!.id;
    const { queryClient } = renderRoute(`${PAGE}/${id}`);
    const dialog = await open();
    const text = await within(dialog).findByRole("group", { name: "받을 내용 전체" });
    expect(text.textContent).toBe(boardBrief(items[0]!));
    expect(within(dialog).queryByText(/내 권한으로 실행합니다/)).toBeNull();
    expect(within(dialog).getByRole("radio", { name: /@dev/ })).toHaveAttribute("tabindex", "0");
    await click(/@dev/, "radio", dialog);
    const go = within(dialog).getByRole("button", { name: "맡기기" });
    expect(go).toBeEnabled();

    items = [
      itemOf(1, {
        description: "몰래 바꾼 글",
        contentVersion: 2,
        version: 2,
        contentUpdatedBy: { type: "user", id: MIA },
      }),
    ];
    boardChanged(queryClient, { channelId: CH, itemId: id });
    expect(await within(dialog).findByText(/방금 내용을 수정했습니다/)).toBeInTheDocument();
    expect(text).toHaveTextContent("몰래 바꾼 글");
    expect(go).toBeDisabled();
    await click("확인", "button", dialog);
    expect(await within(dialog).findByText(/내 권한으로 실행합니다/)).toBeInTheDocument();
    answer.set(`POST /board-items/${id}/start`, () =>
      json(200, { ...items[0]!, status: "in_progress", version: 3 }),
    );
    await userEvent.click(go);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bodyOf(`POST /board-items/${id}/start`)).toEqual({ agentId: AGENT, contentVersion: 2 });
  });

  it("다른 항목을 하는 에이전트는 고르지 못하고 그 번호가 보인다", async () => {
    items = [itemOf(1)];
    busy = [{ agentId: AGENT, number: 7 }];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const dialog = await open();
    expect(await within(dialog).findByText("7번을 하는 중")).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: /@dev/ })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "맡기기" })).toBeDisabled();
  });
});

it("내가 마지막으로 고쳤어도 남의 글이 남아 있을 수 있으면 알린다", async () => {
  items = [itemOf(1)];
  othersWrote = true;
  renderRoute(`${PAGE}/${items[0]!.id}`);
  await click("에이전트에게 맡기기");
  expect(await screen.findByText(/다른 사람이 쓴 내용이 남아 있을 수 있습니다/)).toBeInTheDocument();
});

it("크게 보기로 옮겨도 쓰던 댓글이 남는다", async () => {
  items = [itemOf(1)];
  renderRoute(`${PAGE}/${items[0]!.id}`);
  await userEvent.type(await screen.findByRole("textbox", { name: "댓글" }), "쓰던 글");
  await click("크게 보기", "link", await panel());
  const main = await screen.findByTestId("board-main");
  expect(await within(main).findByRole("textbox", { name: "댓글" })).toHaveValue("쓰던 글");
});

describe("닫기", () => {
  const open = async () => {
    await click("더 보기", "button", (await screen.findByRole("article")) as HTMLElement);
    await click("닫기", "menuitem");
    return screen.findByRole("dialog", { name: "항목 닫기" });
  };

  it("결과 확인이면 에이전트의 결과가 채워져 있고 완료로 닫는다", async () => {
    items = [
      itemOf(1, {
        status: "needs_you",
        attentionReason: "review",
        attentionText: "시험 12개 통과",
        links: [subLink("closed")],
      }),
    ];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/close`, (b) =>
      json(200, itemOf(1, { status: "done", result: String(b.text), version: 2 })),
    );
    renderRoute(`${PAGE}/${id}`);
    await click("완료로 닫기");
    const dialog = await screen.findByRole("dialog", { name: "항목 닫기" });
    expect(within(dialog).getByRole("textbox", { name: /결과/ })).toHaveValue("시험 12개 통과");
    await click("완료로 닫기", "button", dialog);
    expect(await screen.findByRole("button", { name: "다시 열기" })).toBeInTheDocument();
    expect(bodyOf(`POST /board-items/${id}/close`)).toEqual({
      version: 1,
      status: "done",
      text: "시험 12개 통과",
      force: false,
    });
  });

  it("남은 일이 있으면 닫는 버튼이 없고, 이유를 적어야 강제로 닫는다", async () => {
    items = [
      itemOf(1, {
        status: "in_progress",
        assignee: { type: "agent", id: AGENT },
        links: [subLink("open")],
      }),
    ];
    const id = items[0]!.id;
    renderRoute(`${PAGE}/${id}`);
    const dialog = await open();
    expect(within(dialog).getByText("실행 중인 일")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "완료로 닫기" })).toBeNull();
    await click("강제로 닫기", "checkbox", dialog);
    await click("완료로 닫기", "button", dialog);
    expect(await within(dialog).findByText("이유를 입력하세요")).toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it("화면이 모르던 남은 일을 서버가 알려 주면 그것을 보인다", async () => {
    items = [itemOf(1)];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/close`, () =>
      failure("CONFLICT", { leftovers: [{ kind: "subsession", title: "숨은 일" }] }),
    );
    const { queryClient } = renderRoute(`${PAGE}/${id}`);
    const dialog = await open();
    await userEvent.type(within(dialog).getByRole("textbox", { name: /결과/ }), "끝");
    await click("완료로 닫기", "button", dialog);
    expect(await within(dialog).findByText("열린 서브세션 ‘숨은 일’")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "완료로 닫기" })).toBeNull();
    // 남은 일이 끝나 항목이 바뀌면 다시 닫을 수 있다
    items = [itemOf(1, { version: 2 })];
    boardChanged(queryClient, { channelId: CH, itemId: id });
    expect(await within(dialog).findByRole("button", { name: "완료로 닫기" })).toBeInTheDocument();
  });
});

it("크게 보면 목록 옆에 상세가 있고, 고른 줄이 표시된다", async () => {
  items = [itemOf(1, { status: "in_progress" }), itemOf(2, { status: "in_progress" })];
  renderRoute(`${PAGE}/${items[0]!.id}?view=main`);
  const main = await screen.findByTestId("board-main");
  expect(await within(main).findByRole("heading", { name: "항목 1" })).toBeInTheDocument();
  await click(/항목 2/, "link", main);
  expect(await within(main).findByRole("heading", { name: "항목 2" })).toBeInTheDocument();
  expect(within(main).getByRole("link", { name: /항목 2/ })).toHaveAttribute("aria-current", "page");
  await click("패널로 보기", "link", main);
  expect(await panel()).toHaveAttribute("data-panel-tab", "board");
});

it("항목의 링크는 최근 세션 옆에 연다", async () => {
  items = [itemOf(1)];
  const { router } = renderRoute(`/c/${CH}/board/${items[0]!.id}`);
  await screen.findByRole("heading", { name: "항목 1" });
  expect(router.state.location.pathname).toBe(`${PAGE}/${items[0]!.id}`);
});

describe("채팅과 잇기", () => {
  const withPost = (over: Partial<Message>) => {
    const qc = createQueryClient(() => {});
    qc.setQueryData<Timeline>(qk.timeline(CH, CH), {
      ...emptyTimeline(),
      items: [msg(1, over)],
      lastSeq: 1,
    });
    setChannelSeq(qc, CH, 1);
    return qc;
  };
  const link = (id: string) => `${window.location.origin}/c/${CH}/board/${id}`;

  it("항목 주소를 카드로 그리고, 누르면 대화 옆에 연다", async () => {
    items = [itemOf(12, { status: "needs_you", attentionReason: "review" })];
    const { router } = renderRoute(`/c/${CH}/s/${CH}`, withPost({ bodyMd: `여기 ${link(items[0]!.id)}` }));
    const card = await screen.findByRole("button", { name: "현황판 12번 항목 12 열기" });
    expect(card).toHaveTextContent("12번 · 결과 확인");
    await userEvent.click(card);
    await waitFor(() => expect(router.state.location.pathname).toBe(`${PAGE}/${items[0]!.id}`));
  });
  it("못 읽는 항목은 제목도 번호도 없이 알린다", async () => {
    renderRoute(`/c/${CH}/s/${CH}`, withPost({ bodyMd: link(uid(9_999)) }));
    expect(
      await screen.findByText("항목을 볼 수 없습니다. 권한이 없거나 주소가 잘못됐습니다."),
    ).toBeInTheDocument();
  });
  it("메시지로 항목을 만들면 원본이 연결된다", async () => {
    answer.set(`POST /boards/${BOARD}/items`, (b) => json(201, itemOf(3, { title: String(b.title) })));
    renderRoute(`/c/${CH}/s/${CH}`, withPost({ bodyMd: "주문 취소가 안 돼요\n쿠폰이 사라집니다" }));
    await userEvent.click((await screen.findAllByRole("button", { name: "더 보기" }))[0]!);
    await click("현황에 항목 추가", "menuitem");
    const dialog = await screen.findByRole("dialog", { name: "항목 추가" });
    expect(within(dialog).getByRole("textbox", { name: /제목/ })).toHaveValue("주문 취소가 안 돼요");
    await click("추가", "button", dialog);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({ messageId: msg(1).id, title: "주문 취소가 안 돼요" });
  });
  it("현황판이 없으면 메뉴에 없다", async () => {
    exists = false;
    renderRoute(`/c/${CH}/s/${CH}`, withPost({ bodyMd: "글" }));
    await userEvent.click((await screen.findAllByRole("button", { name: "더 보기" }))[0]!);
    await screen.findByRole("menuitem", { name: "링크 복사" });
    expect(screen.queryByRole("menuitem", { name: "현황에 항목 추가" })).toBeNull();
  });
});
