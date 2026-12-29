import {
  boardBrief,
  type BoardItemBrief,
  type BoardTree,
  type BoardTreeStatus,
  type BoardItemDetail,
  type BoardItemSummary,
  type BoardView,
  type Message,
  type BoardProject,
  type BoardScan,
  type BoardSelfAdd,
  type BoardSettings,
  BoardGroup,
  BOARD_GROUP_STATUSES,
} from "@dodok/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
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
  unread: false,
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
let selfAdd: BoardSelfAdd;
let scan: BoardScan;
let managerAgentId: string | undefined;
let projects: BoardProject[];
let connectable: BoardSettings["connectable"];
let outdated: BoardSettings["outdated"];
let me: object;
let archivedAt: string | null;
let answer: Map<string, (body: Record<string, unknown>) => Response>;
let sent: { key: string; body: Record<string, unknown> }[];
let othersWrote: boolean;
let places: BoardItemBrief["places"];
let gone: BoardItemBrief["gone"];
let busy: { agentId: string; number: number | null }[];
let restore: Array<() => void>;

const view = (): BoardView => ({
  board: exists
    ? {
        id: BOARD,
        channelId: CH,
        conversationId: uid(8_001),
        selfAdd,
        scan,
        ...(managerAgentId ? { managerAgentId } : {}),
        createdAt: AT,
      }
    : null,
  groups: BoardGroup.options.flatMap((group) => {
    const all = items.filter((i) => BOARD_GROUP_STATUSES[group].includes(i.status));
    return all.length === 0 ? [] : [{ group, total: all.length, items: all.slice(0, 5) }];
  }),
  myTurn: items.filter((i) => i.status === "needs_you" && i.sponsorId === "u").length,
  projects,
  mayConnect: connectable.length > 0,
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
  selfAdd = "suggest";
  scan = "off";
  managerAgentId = undefined;
  projects = [];
  connectable = [];
  outdated = [];
  me = ME;
  archivedAt = null;
  answer = new Map();
  sent = [];
  busy = [];
  places = [];
  gone = [];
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
      if (url === `${API}/boards/${BOARD}/settings`) return json(200, { outdated, connectable });
      if (url === `${API}/boards/${BOARD}/refresh`) return json(200, view());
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
                places,
                gone,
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
    expect(bodyOf(`POST /board-items/${id}/start`)).toEqual({
      agentId: AGENT,
      contentVersion: 2,
      place: "project",
    });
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
  it("스스로 올린 제안은 답 아래에서 받거나 지운다. 못 읽는 항목은 드러나지 않는다", async () => {
    items = [
      itemOf(1, {
        status: "suggested",
        number: null,
        activities: [{ seq: 1, kind: "suggested", createdAt: AT }],
      }),
      itemOf(2, {
        status: "suggested",
        number: null,
        activities: [{ seq: 1, kind: "suggested", createdAt: AT }],
      }),
    ];
    const [a, b] = items.map((i) => i.id) as [string, string];
    answer.set(`POST /board-items/${a}/accept`, () => {
      items[0] = { ...items[0]!, status: "planned", number: 7, version: 2 };
      return json(200, items[0]);
    });
    answer.set(`POST /board-items/${b}/close`, () => {
      items[1] = { ...items[1]!, status: "canceled", version: 2 };
      return json(200, items[1]);
    });
    renderRoute(
      `/c/${CH}/s/${CH}`,
      withPost({
        bodyMd: "고쳤습니다",
        authorType: "agent",
        authorId: AGENT,
        boardItemIds: [a, b, uid(9_999)],
      }),
    );
    const card = await screen.findByRole("region", { name: "현황에 제안 2개" });
    await click("예정에 추가: 항목 1", "button", card);
    expect(await within(card).findByText("예정에 추가함")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: /항목 1 7번/ })).toHaveFocus();
    await click("제거: 항목 2", "button", card);
    expect(await within(card).findByText("제거함")).toBeInTheDocument();
    expect(within(card).queryByRole("button")).toBeNull();
    expect(bodyOf(`POST /board-items/${b}/close`)).toMatchObject({ status: "canceled", version: 1 });
  });
  it("현황판이 없으면 메뉴에 없다", async () => {
    exists = false;
    renderRoute(`/c/${CH}/s/${CH}`, withPost({ bodyMd: "글" }));
    await userEvent.click((await screen.findAllByRole("button", { name: "더 보기" }))[0]!);
    await screen.findByRole("menuitem", { name: "링크 복사" });
    expect(screen.queryByRole("menuitem", { name: "현황에 항목 추가" })).toBeNull();
  });
});

describe("질문과 답", () => {
  const SET = uid(8_500);
  const asking = (askedTo: string[]): BoardItemDetail =>
    itemOf(1, {
      status: "needs_you",
      attentionReason: "question",
      attentionText: "두 가지를 정해야 합니다.",
      assignee: { type: "agent", id: AGENT },
      asking: { agentId: AGENT, count: 2, askedTo },
      question: {
        id: SET,
        agentId: AGENT,
        askedTo,
        createdAt: AT,
        questions: [
          {
            id: "q1",
            prompt: "포장비를 어떻게 받을까요?",
            options: [
              { id: "o1", label: "주문마다", detail: "한 번만 받습니다." },
              { id: "o2", label: "무료" },
            ],
            recommended: "o1",
          },
          {
            id: "q2",
            prompt: "카드도 넣을까요?",
            options: [
              { id: "o1", label: "넣기" },
              { id: "o2", label: "포장만" },
            ],
          },
        ],
      },
    });
  const ANSWER = `POST /board-questions/${SET}/answer`;

  it("추천은 고르지 않은 채 표시만 하고, 모두 답해야 한 번에 보낸다", async () => {
    items = [asking(["u"])];
    answer.set(ANSWER, () => {
      const { question: _q, asking: _a, ...rest } = items[0]!;
      items = [{ ...rest, status: "in_progress", version: 2 }];
      return json(200, items[0]);
    });
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    const first = await within(p).findByRole("radiogroup", { name: /포장비를 어떻게/ });
    for (const radio of within(p).getAllByRole("radio")) expect(radio).not.toBeChecked();
    expect(within(first).getByText("추천")).toBeInTheDocument();
    const send = within(p).getByRole("button", { name: "답 보내기" });
    await userEvent.click(within(first).getByRole("radio", { name: /주문마다/ }));
    expect(within(p).getByText("2개 중 1개 답함")).toBeInTheDocument();
    expect(send).toBeDisabled();
    const second = within(p).getByRole("radiogroup", { name: /카드도/ });
    await userEvent.click(within(second).getByRole("radio", { name: "직접 입력" }));
    await userEvent.type(within(p).getByRole("textbox", { name: /카드도/ }), "문구는 고정으로");
    // 크게 보기로 옮겨도 고르던 답이 남는다
    await userEvent.click(within(p).getByRole("link", { name: "크게 보기" }));
    const main = await screen.findByRole("textbox", { name: /카드도/ });
    expect(main).toHaveValue("문구는 고정으로");
    await click("답 보내기");
    await waitFor(() =>
      expect(bodyOf(ANSWER)).toEqual({
        answers: [
          { questionId: "q1", optionId: "o1" },
          { questionId: "q2", text: "문구는 고정으로" },
        ],
      }),
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "답 보내기" })).toBeNull());
  });

  it("키보드로 고르지 않은 질문의 첫 선택지에 닿는다", async () => {
    items = [asking(["u"])];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    const [first] = await within(p).findAllByRole("radio");
    within(p).getByRole("heading", { name: "항목 1" }).focus();
    for (let i = 0; i < 10 && document.activeElement !== first; i++) await userEvent.tab();
    expect(first).toHaveFocus();
  });

  it("답할 수 없는 멤버에게는 누가 답하는지 알리고 고르지 못하게 한다", async () => {
    me = { ...ME, role: "member" };
    items = [asking([MIA])];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    expect(await within(p).findByText(/관리자가 답할 수 있습니다/)).toBeInTheDocument();
    for (const radio of within(p).getAllByRole("radio")) expect(radio).toBeDisabled();
    expect(within(p).queryByRole("radio", { name: "직접 입력" })).toBeNull();
    expect(within(p).queryByRole("button", { name: "답 보내기" })).toBeNull();
  });

  it("다른 사람이 먼저 답했으면 까닭을 보이고 지금의 항목으로 바꾼다", async () => {
    items = [asking(["u"])];
    const now = itemOf(1, { status: "in_progress", assignee: { type: "agent", id: AGENT }, version: 5 });
    answer.set(ANSWER, () => failure("CONFLICT", { item: now }));
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    await userEvent.click(await within(p).findByRole("radio", { name: "무료" }));
    await userEvent.click(within(p).getByRole("radio", { name: "넣기" }));
    items = [now];
    await click("답 보내기", "button", p);
    await waitFor(() => expect(within(p).queryByRole("radio")).toBeNull());
    expect(within(p).getByText("진행 중")).toBeInTheDocument();
    // 폼이 사라져도 내 답이 저장되지 않은 것을 안다. 초점도 잃지 않는다
    expect(within(p).getByText("답을 보내지 못했습니다. 서버의 말")).toBeInTheDocument();
    expect(within(p).getByRole("heading", { name: "항목 1" })).toHaveFocus();
  });

  it("목록은 내 차례면 질문의 수를, 아니면 누구의 답을 기다리는지 적는다", async () => {
    items = [asking(["u"]), { ...asking([MIA]), id: uid(9_002), title: "항목 2" }];
    renderRoute(PAGE);
    const p = await panel();
    expect(await within(p).findByText(/의 질문 2개/)).toBeInTheDocument();
    expect(within(p).getByText(/님의 답을 기다리는 중/)).toBeInTheDocument();
  });

  it("저장된 답을 다시 보낸다. 답할 수 없는 멤버에게는 버튼이 없다", async () => {
    const stuck = itemOf(1, {
      status: "needs_you",
      attentionReason: "stalled",
      attentionText: "꺼져 있습니다.",
      unsentAnswer: { questionSetId: SET, askedTo: [MIA] },
    });
    items = [stuck];
    answer.set(`POST /board-questions/${SET}/resend`, () => json(200, { ...stuck, version: 2 }));
    renderRoute(`${PAGE}/${stuck.id}`);
    await click("답 다시 보내기");
    await waitFor(() => expect(sent.some((s) => s.key.endsWith("/resend"))).toBe(true));
    cleanup();
    // 답한 사람이 나갔으면 서버의 까닭을 보인다
    answer.set(`POST /board-questions/${SET}/resend`, () => failure("CONFLICT"));
    renderRoute(`${PAGE}/${stuck.id}`);
    await click("답 다시 보내기");
    expect(await screen.findByText("답을 보내지 못했습니다. 서버의 말")).toBeInTheDocument();
    cleanup();
    me = { ...ME, role: "member" };
    renderRoute(`${PAGE}/${stuck.id}`);
    await screen.findByText(/답은 저장되어 있습니다/);
    expect(screen.queryByRole("button", { name: "답 다시 보내기" })).toBeNull();
  });
});

describe("프로젝트", () => {
  const RECENT = new Date().toISOString();
  const project = (over: Partial<BoardProject> = {}): BoardProject => ({
    id: uid(6_000),
    projectId: uid(6_100),
    name: "서점-앱",
    trees: [],
    otherTrees: 0,
    runner: "작업실 맥",
    includePrs: true,
    status: {
      branch: "gift-wrap",
      changed: 5,
      unpushed: { count: 2, commits: [{ title: "[포장](https://evil.example) **문구**", at: AT }] },
      fetchedAt: AT,
    },
    prs: {
      total: 1,
      items: [
        {
          number: 31,
          title: "<b>선물</b> [포장](https://evil.example)",
          url: "https://github.com/acme/bookshop/pull/31",
          state: "open",
          draft: false,
          checks: "fail",
          updatedAt: AT,
        },
      ],
    },
    fetchedAt: RECENT,
    triedAt: RECENT,
    ...over,
  });

  it("접힌 줄에는 덩어리마다 나눈 사실과 검사 실패만, 펴면 커밋과 PR. 남이 쓴 제목은 글자 그대로", async () => {
    projects = [project()];
    renderRoute(PAGE);
    const p = await panel();
    const row = await within(p).findByRole("button", { name: /서점-앱/ });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(row).toHaveTextContent("gift-wrap · 변경된 파일 5 · push하지 않은 커밋 2 · PR 1");
    expect(within(row).getByText("PR 1")).toBeInTheDocument();
    expect(within(row).getByText("검사 실패")).toBeInTheDocument();
    await userEvent.click(row);
    const box = within(p).getByRole("region", { name: "프로젝트" });
    expect(within(box).getByText("[포장](https://evil.example) **문구**")).toBeInTheDocument();
    expect(within(box).getByText("그 밖에 커밋 1개")).toBeInTheDocument();
    const links = within(box).getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["https://github.com/acme/bookshop/pull/31"]);
    expect(links[0]).toHaveTextContent("PR 31 <b>선물</b> [포장](https://evil.example)");
    // 방금 읽은 것이면 열었다고 다시 읽지 않는다. 누르면 읽는다
    expect(sent).toEqual([]);
    await click("프로젝트 새로고침", "button", p);
    await waitFor(() => expect(bodyOf(`POST /boards/${BOARD}/refresh`)).toEqual({ auto: false }));
  });

  it("오래된 것은 현황을 열 때 저절로 한 번 읽는다", async () => {
    projects = [project({ triedAt: AT })];
    renderRoute(PAGE);
    await panel();
    await waitFor(() =>
      expect(sent).toEqual([{ key: `POST /boards/${BOARD}/refresh`, body: { auto: true } }]),
    );
  });

  it.each([
    [{ error: "offline" as const }, /러너 ‘작업실 맥’이 연결되지 않아 .*에 읽은 내용입니다/],
    [{ error: "outdated" as const }, /러너 ‘작업실 맥’을 업데이트해야/],
    [{ error: "not_git" as const }, /git 저장소의 맨 위 폴더가 아니라/],
    [{ prError: "gh_auth" as const }, /‘gh auth login’을 실행하세요/],
    [{ prError: "gh_missing" as const }, /GitHub CLI\(gh\)를 설치하고/],
  ])("읽지 못한 까닭 %o", async (over, text) => {
    projects = [project(over)];
    renderRoute(PAGE);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it("설정 — 연결하고 둘러보기를 켠다. 무엇이 모두에게 보이는지 알린다", async () => {
    connectable = [{ projectId: uid(6_100), name: "서점-앱", runner: "작업실 맥" }];
    managerAgentId = AGENT;
    answer.set(`POST /boards/${BOARD}/projects`, (b) => {
      projects = [project({ includePrs: Boolean(b.includePrs) })];
      return json(200, view());
    });
    answer.set(`PATCH /boards/${BOARD}`, () => json(200, view()));
    renderRoute(PAGE);
    await click("현황판 설정");
    const dialog = await screen.findByRole("dialog", { name: "현황판 설정" });
    const scanBox = () => within(dialog).getByRole("button", { name: /둘러보기/ });
    expect(scanBox()).toBeDisabled();
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /서점-앱/ }));
    expect(within(dialog).getByText(/브랜치 이름과 커밋 제목이/)).not.toHaveTextContent("비공개");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "GitHub PR도 읽기" }));
    expect(within(dialog).getByText(/브랜치 이름과 커밋 제목이/)).toHaveTextContent("비공개 저장소의 것도");
    await userEvent.click(scanBox());
    await userEvent.click(await screen.findByRole("option", { name: "4시간마다" }));
    expect(within(dialog).getByText(/하루 최대 6번/)).toBeInTheDocument();
    await click("저장", "button", dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent.filter((s) => !s.key.endsWith("/refresh"))).toEqual([
      { key: `POST /boards/${BOARD}/projects`, body: { projectId: uid(6_100), includePrs: true } },
      { key: `PATCH /boards/${BOARD}`, body: { scan: "h4" } },
    ]);
  });

  it("손댄 칸만 보낸다 — 창을 연 사이 다른 관리자가 바꾼 것을 되돌리지 않게", async () => {
    managerAgentId = AGENT;
    answer.set(`PATCH /boards/${BOARD}`, () => json(200, view()));
    const { queryClient } = renderRoute(PAGE);
    await click("현황판 설정");
    const dialog = await screen.findByRole("dialog", { name: "현황판 설정" });
    selfAdd = "off";
    boardChanged(queryClient, { channelId: CH });
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: /스스로 추가/ })).toHaveTextContent("안 함"),
    );
    await userEvent.click(within(dialog).getByRole("button", { name: /담당 봇/ }));
    await userEvent.click(await screen.findByRole("option", { name: "없음" }));
    await click("저장", "button", dialog);
    await waitFor(() => expect(bodyOf(`PATCH /boards/${BOARD}`)).toEqual({ managerAgentId: null }));
  });

  it("하나를 해제하고 다른 것을 연결하면 해제가 먼저다 — 다섯 개까지라", async () => {
    connectable = [
      { projectId: uid(6_100), name: "서점-앱", runner: "작업실 맥" },
      { projectId: uid(6_200), name: "소개-사이트", runner: "작업실 맥" },
    ];
    managerAgentId = AGENT;
    scan = "h4";
    projects = [project()];
    answer.set(`DELETE /boards/${BOARD}/projects/${uid(6_000)}`, () => {
      projects = [];
      scan = "off";
      return json(200, view());
    });
    answer.set(`POST /boards/${BOARD}/projects`, () => json(200, view()));
    answer.set(`PATCH /boards/${BOARD}`, () => json(200, view()));
    renderRoute(PAGE);
    await click("현황판 설정");
    const dialog = await screen.findByRole("dialog", { name: "현황판 설정" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /서점-앱/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /소개-사이트/ }));
    await click("저장", "button", dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent.map((s) => s.key.split(" ")[0])).toEqual(["DELETE", "POST", "PATCH"]);
    // 마지막 것을 해제하면 서버가 둘러보기를 끈다 — 고른 대로 다시 켠다
    expect(bodyOf(`PATCH /boards/${BOARD}`)).toEqual({ scan: "h4" });
  });

  it("설정을 받지 못했으면 연결할 것이 없다고 하지 않는다", async () => {
    answer.set(`GET /boards/${BOARD}/settings`, () => failure("NOT_FOUND", {}, 500));
    renderRoute(PAGE);
    await click("현황판 설정");
    const dialog = await screen.findByRole("dialog", { name: "현황판 설정" });
    expect(await within(dialog).findByText(/프로젝트를 불러오지 못했습니다/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/연결할 프로젝트가 없습니다/)).toBeNull();
  });

  it("담당 봇이 거절되면 프로젝트도 연결하지 않는다 — 저장하지 못했다면서 모두에게 보이지 않게", async () => {
    connectable = [{ projectId: uid(6_100), name: "서점-앱", runner: "작업실 맥" }];
    managerAgentId = AGENT;
    answer.set(`PATCH /boards/${BOARD}`, () => failure("CONFLICT"));
    renderRoute(PAGE);
    await click("현황판 설정");
    const dialog = await screen.findByRole("dialog", { name: "현황판 설정" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /서점-앱/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: /담당 봇/ }));
    await userEvent.click(await screen.findByRole("option", { name: "없음" }));
    await click("저장", "button", dialog);
    expect(await within(dialog).findByText(/저장하지 못했습니다/)).toBeInTheDocument();
    expect(sent.map((s) => s.key)).toEqual([`PATCH /boards/${BOARD}`]);
  });

  it("관리자가 아닌 러너의 소유자에게는 프로젝트만 보이고, 관리자는 남의 것을 해제만 한다", async () => {
    me = { ...ME, role: "member" };
    connectable = [{ projectId: uid(6_200), name: "내 것", runner: "내 맥" }];
    renderRoute(PAGE);
    await click("현황판 설정");
    let dialog = await screen.findByRole("dialog", { name: "현황판 설정" });
    expect(await within(dialog).findByRole("checkbox", { name: /내 것/ })).toBeEnabled();
    expect(within(dialog).queryByText("담당 봇")).toBeNull();
    expect(within(dialog).queryByText("둘러보기")).toBeNull();
    cleanup();
    me = ME;
    connectable = [];
    projects = [project()];
    answer.set(`DELETE /boards/${BOARD}/projects/${uid(6_000)}`, () => {
      projects = [];
      return json(200, view());
    });
    renderRoute(PAGE);
    await click("현황판 설정");
    dialog = await screen.findByRole("dialog", { name: "현황판 설정" });
    expect(await within(dialog).findByRole("checkbox", { name: "GitHub PR도 읽기" })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /서점-앱/ }));
    await click("저장", "button", dialog);
    await waitFor(() => expect(sent.some((s) => s.key.startsWith("DELETE"))).toBe(true));
  });

  it("항목에 연결한 PR 의 상태를 보이고, 열려 있으면 닫기를 막는 까닭으로 적는다", async () => {
    items = [
      itemOf(1, {
        status: "in_progress",
        assignee: { type: "user", id: "u" },
        links: [
          {
            kind: "url",
            id: uid(5),
            url: "https://github.com/acme/bookshop/pull/31",
            title: "선물 포장 PR",
            pr: { number: 31, state: "open" },
          },
        ],
      }),
    ];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    expect(await within(p).findByRole("link", { name: /선물 포장 PR\s*열림/ })).toBeInTheDocument();
    await click("닫기", "button", p);
    expect(await screen.findByText("열린 PR 31")).toBeInTheDocument();
  });
});

describe("앞서 온 결과", () => {
  it("질문과 함께 접혀 있고, 펴면 보인다", async () => {
    items = [
      itemOf(1, {
        status: "needs_you",
        attentionReason: "question",
        priorResult: "화면은 만들었습니다",
        question: {
          id: uid(7_000),
          agentId: AGENT,
          askedTo: ["u"],
          createdAt: AT,
          questions: [
            {
              id: "q1",
              prompt: "포장비를 받을까요?",
              options: [
                { id: "o1", label: "네" },
                { id: "o2", label: "아니요" },
              ],
            },
          ],
        },
      }),
    ];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    const more = await within(p).findByRole("button", { name: "앞서 온 결과" });
    expect(within(p).queryByText("화면은 만들었습니다")).toBeNull();
    await userEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(within(p).getByText("화면은 만들었습니다")).toBeInTheDocument();
  });
});

describe("대기와 담당 봇", () => {
  it("기다리는 것이 비면 막고, 고른 때로 보낸다", async () => {
    items = [itemOf(1)];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/wait`, (b) => {
      items = [{ ...items[0]!, ...b, status: "waiting", version: 2 } as BoardItemDetail];
      return json(200, items[0]);
    });
    renderRoute(`${PAGE}/${id}`);
    await click("더 보기", "button", (await screen.findByRole("article")) as HTMLElement);
    await userEvent.click(await screen.findByRole("menuitem", { name: "대기 중으로 변경" }));
    await click("변경");
    expect(await screen.findByText("기다리는 것을 입력하세요")).toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: /기다리는 것/ }), "결제사의 답");
    await click("변경");
    await waitFor(() => expect(bodyOf(`POST /board-items/${id}/wait`)).toBeDefined());
    const body = bodyOf(`POST /board-items/${id}/wait`)!;
    expect(body).toMatchObject({ version: 1, waitingOn: "결제사의 답" });
    const at = new Date(body.wakeAt as string);
    const want = new Date();
    want.setDate(want.getDate() + 3);
    want.setHours(9, 0, 0, 0);
    expect(at).toEqual(want);
    expect(await screen.findByText(/에 다시 확인/)).toBeInTheDocument();
  });

  it("다시 확인할 때가 된 항목은 결과라고 하지 않는다", async () => {
    items = [itemOf(1, { status: "needs_you", attentionReason: "review", waitingOn: "인쇄소의 견적" })];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const p = await panel();
    expect(await within(p).findByText("기다리던 것을 다시 확인하세요")).toBeInTheDocument();
    expect(within(p).getByText("다시 확인")).toBeInTheDocument();
    expect(within(p).queryByText("결과")).toBeNull();
    await click("닫기", "button", p);
    const dialog = await screen.findByRole("dialog", { name: "항목 닫기" });
    await click("완료로 닫기", "button", dialog);
    expect(await within(dialog).findByText("결과를 입력하세요")).toBeInTheDocument();
    expect(sent.filter((s) => s.key.endsWith("/close"))).toEqual([]);
    await click("돌아가기", "button", dialog);
    await click("더 기다리기", "button", p);
    expect(await screen.findByRole("textbox", { name: /기다리는 것/ })).toHaveValue("인쇄소의 견적");
  });

  it("담당 봇은 관리자만 정하고, 이 채널의 에이전트만 고른다", async () => {
    answer.set(`PATCH /boards/${BOARD}`, () => json(200, view()));
    renderRoute(PAGE);
    await click("현황판 설정");
    await click(/담당 봇/);
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
      "없음",
      `@${DEV.handle}`,
    ]);
    await userEvent.click(screen.getByRole("option", { name: `@${DEV.handle}` }));
    await click("저장");
    await waitFor(() => expect(bodyOf(`PATCH /boards/${BOARD}`)).toEqual({ managerAgentId: AGENT }));
    cleanup();
    me = { ...ME, role: "member" };
    renderRoute(PAGE);
    await screen.findByText("항목이 없습니다");
    expect(screen.queryByRole("button", { name: "현황판 설정" })).toBeNull();
  });

  it("스스로 추가는 바꾼 것만 보내고, 옛 버전이라 못 하는 에이전트를 알린다", async () => {
    outdated = [{ agentId: AGENT, lacks: "board", via: "runner", name: "작업실 맥" }];
    answer.set(`PATCH /boards/${BOARD}`, () => json(200, view()));
    renderRoute(PAGE);
    await click("현황판 설정");
    expect(await screen.findByText(/현황판을 쓸 수 없습니다. 러너 ‘작업실 맥’/)).toBeInTheDocument();
    await click(/에이전트가 스스로 추가/);
    await userEvent.click(await screen.findByRole("option", { name: "안 함" }));
    expect(screen.getByText("요청하지 않으면 추가하지 않습니다.")).toBeInTheDocument();
    await click("저장");
    await waitFor(() => expect(bodyOf(`PATCH /boards/${BOARD}`)).toEqual({ selfAdd: "off" }));
  });

  it("제안의 줄에는 누가 어디서 올렸는지 적는다", async () => {
    items = [
      itemOf(1, {
        status: "suggested",
        number: null,
        origin: { kind: "self", agentId: AGENT, conversationTitle: "검색 고치기" },
      }),
      itemOf(2, { status: "suggested", number: null, origin: { kind: "scan", agentId: AGENT } }),
    ];
    renderRoute(PAGE);
    const p = await panel();
    await click(/제안/, "button", p);
    expect(await within(p).findByText(`@${DEV.handle} · 대화 ‘검색 고치기’`)).toBeInTheDocument();
    expect(within(p).getByText(`@${DEV.handle} · 둘러보기`)).toBeInTheDocument();
  });

  it("제안은 예정에 추가하거나 제거한다. 맡기는 버튼은 없다", async () => {
    items = [itemOf(1, { status: "suggested", number: null })];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/accept`, () => {
      items = [itemOf(1, { version: 2 })];
      return json(200, items[0]);
    });
    renderRoute(`${PAGE}/${id}`);
    const p = await panel();
    await within(p).findByRole("button", { name: "제거" });
    expect(within(p).queryByRole("button", { name: "에이전트에게 맡기기" })).toBeNull();
    await click("예정에 추가", "button", p);
    expect(await within(p).findByRole("button", { name: "에이전트에게 맡기기" })).toBeInTheDocument();
  });
});

describe("안 읽음", () => {
  it("점은 목록에 보이고, 열면 보인 기록까지 읽은 것으로 한다", async () => {
    items = [itemOf(1, { status: "in_progress", unread: true })];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/read`, () => {
      items = [{ ...items[0]!, unread: false }];
      return json(200, items[0]);
    });
    renderRoute(PAGE);
    const p = await panel();
    expect(await within(p).findByText("읽지 않음")).toBeInTheDocument();
    expect(sent).toEqual([]);
    await click(/항목 1/, "link", p);
    await waitFor(() => expect(bodyOf(`POST /board-items/${id}/read`)).toEqual({ seq: 1 }));
    await click("목록으로", "link", p);
    await within(p).findByText("항목 1");
    await waitFor(() => expect(within(p).queryByText("읽지 않음")).toBeNull());
    expect(sent.filter((s) => s.key.endsWith("/read"))).toHaveLength(1);
  });
});

const status = (over: Partial<BoardTreeStatus> = {}): BoardTreeStatus => ({
  commits: 3,
  unpushed: 3,
  changed: 0,
  lost: false,
  built: { names: [], count: 0 },
  ignored: { names: [], count: 0, key: "" },
  ...over,
});
const treeOf = (over: Partial<BoardTree> = {}): BoardTree => ({
  branch: "dodok/1-k3f9",
  state: "active",
  status: status(),
  checkedAt: new Date().toISOString(),
  runner: "맥북",
  branchDeleted: false,
  folderKept: false,
  mayRemove: true,
  ...over,
});
const ENV = { names: [".env"], count: 1, key: "k1" };

describe("작업 위치", () => {
  const NOTE = "이 일은 새 워크트리에서 합니다";
  const placed = (tree: BoardItemBrief["places"][number]["tree"]) => {
    items = [itemOf(1)];
    places = [{ agentId: AGENT, from: "main", changed: 2, tree, ...(tree.ok ? { note: NOTE } : {}) }];
  };
  const pick = async () => {
    renderRoute(`${PAGE}/${items[0]!.id}`);
    await click("에이전트에게 맡기기");
    const dialog = await screen.findByRole("dialog", { name: "에이전트에게 맡기기" });
    await within(dialog).findByRole("group", { name: "받을 내용 전체" });
    await click(/@dev/, "radio", dialog);
    return {
      dialog,
      text: within(dialog).getByRole("group", { name: "받을 내용 전체" }),
      go: within(dialog).getByRole("button", { name: "맡기기" }),
      at: (name: RegExp) => within(dialog).queryByRole("radio", { name }),
    };
  };
  const place = () => bodyOf(`POST /board-items/${items[0]!.id}/start`)?.place;
  beforeEach(() => {
    answer.set(`POST /board-items/${uid(9_001)}/start`, () => json(200, items[0]));
  });

  it("비어 있으면 프로젝트. 새 워크트리를 고르면 에이전트가 받을 글에 그 말이 붙는다", async () => {
    placed({ ok: true, branch: "dodok/1-k3f9", resumes: false });
    const { text, go, at, dialog } = await pick();
    expect(at(/이 프로젝트/)).toBeChecked();
    expect(text).not.toHaveTextContent(NOTE);
    await userEvent.click(at(/새 워크트리/)!);
    expect(text).toHaveTextContent(NOTE);
    expect(dialog).toHaveTextContent("커밋하지 않은 파일 2개");
    await userEvent.click(go);
    await waitFor(() => expect(place()).toBe("worktree"));
  });
  it("다른 일을 하고 있으면 새 워크트리로 시작하고, 프로젝트는 고르지 못한다", async () => {
    placed({ ok: true, branch: "dodok/1-k3f9", resumes: false });
    busy = [{ agentId: AGENT, number: 6 }];
    const { text, at, go } = await pick();
    expect(at(/이 프로젝트.*6번을 하는 중/)).toBeDisabled();
    expect(at(/새 워크트리/)).toBeChecked();
    expect(text).toHaveTextContent(NOTE);
    expect(go).toBeEnabled();
  });
  it.each([
    ["not_git", /git 저장소가 아니라/],
    ["full", /5개까지입니다/],
    ["outdated", /러너를 업데이트하세요/],
    ["offline", /러너를 실행하거나/],
  ] as const)("바쁜데 나란히 할 수 없으면 까닭을 말하고 막는다 — %s", async (why, said) => {
    placed({ ok: false, why });
    busy = [{ agentId: AGENT, number: 6 }];
    const { dialog, go } = await pick();
    expect(dialog).toHaveTextContent(said);
    expect(go).toBeDisabled();
  });
  it("폴더가 없는 프로젝트의 에이전트는 고르지 못한다", async () => {
    placed({ ok: false, why: "not_git" });
    gone = [{ agentId: AGENT, issue: "not_found" }];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    await click("에이전트에게 맡기기");
    expect(await screen.findByRole("radio", { name: /@dev.*프로젝트 폴더 없음/ })).toBeDisabled();
  });
});

describe("워크트리", () => {
  const section = async () => within(await panel()).findByRole("region", { name: "워크트리" });
  it("무엇이 남아 있는지 보이고, 낡았으면 새로 읽는다", async () => {
    items = [itemOf(1, { status: "in_progress", tree: treeOf({ checkedAt: AT }) })];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/tree/refresh`, () => {
      items = [{ ...items[0]!, tree: treeOf({ status: status({ commits: 4, unpushed: 1, changed: 2 }) }) }];
      return json(200, items[0]);
    });
    renderRoute(`${PAGE}/${id}`);
    const s = await section();
    await waitFor(() =>
      expect(s).toHaveTextContent("커밋 4개, 그중 1개는 push하지 않음 · 커밋하지 않은 파일 2개"),
    );
    expect(within(s).queryByRole("button", { name: "워크트리 삭제" })).toBeNull();
  });
  it("남긴 까닭을 말한다. 커밋한 뒤 다시 누르면 러너가 판정한다", async () => {
    items = [
      itemOf(1, {
        status: "done",
        tree: treeOf({ state: "kept", reason: "dirty", status: status({ changed: 2 }) }),
      }),
    ];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    const s = await section();
    expect(s).toHaveTextContent("커밋하지 않은 파일이 있어 워크트리를 남겼습니다");
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/tree/remove`, () => json(200, items[0]));
    await click("워크트리 삭제", "button", s);
    expect(await screen.findByText(/워크트리를 남겼습니다. 이유를/)).toBeInTheDocument();
  });
  it("무시하는 파일이 있으면 이름을 보이고 물은 뒤, 본 목록의 지문과 함께 지운다", async () => {
    items = [
      itemOf(1, {
        status: "done",
        tree: treeOf({ state: "kept", reason: "ignored", status: status({ ignored: ENV }) }),
      }),
    ];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/tree/remove`, () =>
      json(200, { ...items[0]!, version: 2, tree: treeOf({ state: "removed" }) }),
    );
    renderRoute(`${PAGE}/${id}`);
    await click("워크트리 삭제", "button", await section());
    const ask = await screen.findByRole("dialog", { name: "워크트리를 삭제할까요?" });
    expect(ask).toHaveTextContent(/되돌릴 수 없습니다: \.env/);
    expect(sent).toEqual([]);
    await click("삭제", "button", ask);
    await waitFor(() => expect(bodyOf(`POST /board-items/${id}/tree/remove`)).toEqual({ ignoredKey: "k1" }));
    expect(await section()).toHaveTextContent("커밋 3개는 이 브랜치에 남아 있습니다");
  });
  it("닫기 창 — 함께 지워질 이름을 보이고 그 목록의 지문을 보낸다", async () => {
    items = [
      itemOf(1, {
        status: "needs_you",
        attentionReason: "review",
        attentionText: "했습니다",
        tree: treeOf({ status: status({ ignored: ENV, built: { names: ["dist/"], count: 1 } }) }),
      }),
    ];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/close`, () =>
      json(200, { ...items[0]!, status: "done", version: 2 }),
    );
    renderRoute(`${PAGE}/${id}`);
    await click("더 보기", "button", await panel());
    await click("닫기", "menuitem");
    const dialog = await screen.findByRole("dialog", { name: "항목 닫기" });
    expect(dialog).toHaveTextContent("커밋 3개는 브랜치 dodok/1-k3f9에 남습니다");
    expect(dialog).toHaveTextContent("함께 삭제되고 되돌릴 수 없습니다: .env");
    expect(dialog).toHaveTextContent("빌드 결과도 삭제됩니다: dist/");
    await click("완료로 닫기", "button", dialog);
    await waitFor(() =>
      expect(bodyOf(`POST /board-items/${id}/close`)).toMatchObject({ treeIgnoredKey: "k1" }),
    );
  });
  it.each<[string, Partial<BoardTree>, RegExp]>([
    [
      "커밋하지 않은 파일",
      { status: status({ changed: 2, ignored: ENV }) },
      /2개 있어 삭제하지 않고 남깁니다/,
    ],
    [
      "지울 수 없는 사람",
      { mayRemove: false, status: status({ ignored: ENV }) },
      /무시하는 파일이 있어 삭제하지 않고 남깁니다/,
    ],
    ["읽는 중", { checkedAt: AT, status: status({ ignored: ENV }) }, /상태를 읽는 중/],
  ])("닫기 창 — 목록을 보이지 않았으면 지문도 보내지 않는다: %s", async (_, over, said) => {
    items = [itemOf(1, { tree: treeOf(over) })];
    const id = items[0]!.id;
    answer.set(`POST /board-items/${id}/tree/refresh`, () => new Promise(() => {}) as never);
    answer.set(`POST /board-items/${id}/close`, () =>
      json(200, { ...items[0]!, status: "done", version: 2 }),
    );
    renderRoute(`${PAGE}/${id}`);
    await click("더 보기", "button", await panel());
    await click("닫기", "menuitem");
    const dialog = await screen.findByRole("dialog", { name: "항목 닫기" });
    expect(dialog).toHaveTextContent(said);
    expect(dialog).not.toHaveTextContent(".env");
    await userEvent.type(within(dialog).getByRole("textbox"), "끝");
    await click("완료로 닫기", "button", dialog);
    await waitFor(() => expect(bodyOf(`POST /board-items/${id}/close`)).toBeDefined());
    expect(bodyOf(`POST /board-items/${id}/close`)).not.toHaveProperty("treeIgnoredKey");
  });
  it("서브세션이 열려 있으면 그것을 닫아야 삭제한다고 닫기 창과 항목에서 말한다", async () => {
    items = [itemOf(1, { links: [subLink("needs_attention")], tree: treeOf() })];
    const id = items[0]!.id;
    renderRoute(`${PAGE}/${id}`);
    await click("더 보기", "button", await panel());
    await click("닫기", "menuitem");
    await click("강제로 닫기", "checkbox", await screen.findByRole("dialog"));
    expect(await screen.findByRole("dialog")).toHaveTextContent("항목과 서브세션을 모두 닫으면 삭제합니다");
    cleanup();
    items = [{ ...items[0]!, status: "done", tree: treeOf({ state: "removing" }) }];
    renderRoute(`${PAGE}/${id}`);
    expect(await section()).toHaveTextContent("서브세션이 열려 있으면 닫은 뒤에");
  });
  it("오래 시작하지 않은 실행은 순서를 기다린다고 말한다", async () => {
    items = [itemOf(1, { status: "in_progress", queuedSince: AT })];
    renderRoute(`${PAGE}/${items[0]!.id}`);
    expect(await within(await panel()).findByText(/순서를 기다리는 중입니다/)).toBeInTheDocument();
  });
});

describe("여러 채널의 현황", () => {
  it("내가 할 것부터 채널 이름과 함께 보이고, 누르면 그 채널에서 연다. 사이드바에 수가 보인다", async () => {
    const mine = itemOf(1, { status: "needs_you", attentionReason: "review" });
    const others = itemOf(2, { status: "needs_you", attentionReason: "question" });
    items = [mine, others];
    answer.set("GET /board-items/my-turn", () => json(200, { total: 1 }));
    answer.set("GET /board-items/overview", () =>
      json(200, {
        groups: [
          { group: "mine", total: 1, items: [mine] },
          { group: "others", total: 1, items: [others] },
        ],
      }),
    );
    renderRoute("/board");
    const page = await screen.findByTestId("page-board");
    const link = await within(page).findByRole("link", { name: /항목 1/ });
    expect(link).toHaveTextContent(`#${channelOf(CH).name}`);
    expect(link).toHaveAttribute("href", `/c/${CH}/board/${mine.id}`);
    expect(within(page).queryByRole("link", { name: /항목 2/ })).toBeNull();
    await click(/다른 사람이 할 것/, "button", page);
    expect(within(page).getByRole("link", { name: /항목 2/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^현황.*1.*내가 할 것/ })).toHaveAttribute("href", "/board");
  });
  it("다른 채널의 변경이 줄지어 와도 숫자는 곧바로 한 번, 그 뒤 한 번만 새로 받는다", async () => {
    let asked = 0;
    answer.set("GET /board-items/my-turn", () => (asked++, json(200, { total: asked })));
    const { queryClient } = renderRoute(PAGE);
    await panel();
    await waitFor(() => expect(asked).toBe(1));
    for (let i = 0; i < 20; i++) {
      boardChanged(queryClient, { channelId: MIA });
      await new Promise((r) => setTimeout(r, 10));
    }
    await waitFor(() => expect(asked).toBe(2));
    await waitFor(() => expect(asked).toBe(3), { timeout: 5000 });
    expect(await screen.findByRole("link", { name: /^현황.*3/ })).toBeInTheDocument();
  });
  it("없으면 비었다고, 실패하면 다시 시도하게 한다", async () => {
    let ok = false;
    answer.set("GET /board-items/overview", () =>
      ok ? json(200, { groups: [] }) : failure("VALIDATION", {}, 400),
    );
    renderRoute("/board");
    await screen.findByText(/현황을 불러오지 못했습니다/, {}, { timeout: 5000 });
    ok = true;
    await click("다시 시도");
    expect(await screen.findByText("할 일이 없습니다")).toBeInTheDocument();
  });
});
