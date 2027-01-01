import type { Agent, ChannelMember, Conversation } from "@dodok/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "@/ui/toast";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { MessageItem } from "@/features/messages/MessageItem";
import { emptyTimeline } from "@/features/messages/timeline";
import { AGENT, CH, msg, uid, USER } from "../../../test/fixtures";
import { authorsClient, DEV, ME_USER, renderWithClient } from "../../../test/messages";
import { channelOf, conversationOf, json } from "../../../test/shellApi";
import { ClosedNotice } from "./ClosedNotice";
import { ConversationHeader, type HeaderFrame } from "@/app/layout/ConversationHeader";
import { headerMenuNames, pickInHeader } from "../../../test/headerMenu";
import { canOpenSubsessionIn, SubsessionOpenContext } from "./OpenSubsessionDialog";
import { SubsessionHeader } from "./SubsessionHeader";

// 화면 없이 머리만 그린다 — 메뉴 버튼은 지금 주소를 읽는다
vi.mock("@/app/layout/sidebarSheet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/layout/sidebarSheet")>()),
  OpenSidebarButton: () => null,
}));

// 서브세션 머리·닫기·열기 대화상자(서브세션 계획 태스크 9). 세션 화면 없이 그 조각만 그리고, 캐시를 미리 채워 REST 는 쓰기만 본다

const PARENT = uid(6_001);
const SUB = uid(6_002);
const OPS_ID = uid(12);
const OPS: Agent = { ...DEV, id: OPS_ID, handle: "ops", name: "Ops", providerAgentId: "ops" };

const parent = conversationOf(CH, { id: PARENT, title: "배포 회의" });
const subsession = (over: Partial<Conversation> = {}): Conversation =>
  conversationOf(CH, {
    id: SUB,
    title: "@dev · 로그 확인",
    createdBy: { type: "user", id: USER },
    subsession: {
      parentConversationId: PARENT,
      originMessageId: uid(9_001),
      depth: 1,
      brief: "배포 로그를 확인해 줘",
      state: "needs_attention",
      agentIds: [AGENT],
    },
    ...over,
  });
const agentMember = (agentId: string, n: number): ChannelMember => ({
  id: uid(8_000 + n),
  channelId: CH,
  memberType: "agent",
  memberId: agentId,
  role: "member",
  autoRespond: false,
  aliases: [],
  joinedAt: "2027-01-01T00:00:00.000Z",
});

/** 대화 머리 — 이름 바꾸기와 닫기는 그 「더 보기」 에 있다 */
const FRAME: HeaderFrame = {
  railShown: true,
  listOpen: true,
  onToggleList: () => {},
  listRef: { current: null },
  panelRef: { current: null },
  labels: true,
  tight: false,
};
const Header = ({ conversationId }: { conversationId: string }) => (
  <ConversationHeader
    testId="channel-header"
    channelId={CH}
    conversationId={conversationId}
    frame={FRAME}
    title={<h1>채널</h1>}
    canCreate
    panels={["files"]}
  />
);
const header = () => screen.getByTestId("channel-header");

type Call = { method: string; url: string; body?: unknown };

/** 쓰기만 기록한다 — 응답은 `reply` 가 정한다(없으면 200 {}) */
function stubFetch(reply: (call: Call) => Response | undefined = () => undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      const call = { method, url, ...(body === undefined ? {} : { body }) };
      calls.push(call);
      const r = reply(call);
      if (r) return r;
      if (url.endsWith("/agents") && method === "GET") return json(200, { invited: [] });
      return json(200, {});
    }),
  );
  return { writes: () => calls.filter((c) => c.method !== "GET") };
}

/** 세션 권한(owner)·멤버·세션 캐시를 채운 QueryClient */
function client(conversations: Conversation[]) {
  const qc = authorsClient([DEV, OPS]);
  qc.setQueryData(qk.me, { ...ME_USER, role: "owner" });
  qc.setQueryData(qk.channel(CH), channelOf(CH));
  qc.setQueryData(qk.members(CH), [agentMember(AGENT, 1), agentMember(OPS_ID, 2)]);
  for (const c of conversations) qc.setQueryData(qk.conversation(c.id), c);
  return qc;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("서브세션 머리", () => {
  it("본 세션 링크는 부모 주소, 상태, 브리프는 펼칠 때 — 서브세션이 아니면 그리지 않는다", async () => {
    stubFetch();
    const qc = client([parent, subsession()]);
    const view = renderWithClient(<SubsessionHeader channelId={CH} conversationId={SUB} />, qc);
    const bar = screen.getByTestId("subsession-header");
    expect(within(bar).getByRole("link", { name: /본 세션 ‘배포 회의’/ })).toHaveAttribute(
      "href",
      `/c/${CH}/s/${PARENT}`,
    );
    expect(within(bar).getByText("확인 필요")).toBeInTheDocument();
    expect(within(bar).queryByText("배포 로그를 확인해 줘")).toBeNull();
    const toggle = within(bar).getByRole("button", { name: "요청 내용" });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(bar).getByText("배포 로그를 확인해 줘")).toBeInTheDocument();
    view.unmount();

    renderWithClient(<SubsessionHeader channelId={CH} conversationId={PARENT} />, qc);
    expect(screen.queryByTestId("subsession-header")).toBeNull();
  });

  it("닫힌 뒤 「결과 · …」 줄은 마크다운 표시를 걷은 평문", () => {
    stubFetch();
    const closed = subsession({
      closedAt: "2027-01-15T08:00:00.000Z",
      subsession: {
        ...subsession().subsession!,
        state: "closed",
        resultText: "**coder**: 「계속」 잘 `받았어요`\n- 다음은 _없음_",
      },
    });
    renderWithClient(<SubsessionHeader channelId={CH} conversationId={SUB} />, client([parent, closed]));
    const line = within(screen.getByTestId("subsession-header")).getByText("결과").closest("p");
    expect(line).toHaveTextContent("결과 · coder: 「계속」 잘 받았어요 다음은 없음");
  });
});

describe("서브세션 닫기", () => {
  async function openClose(conversation = subsession()) {
    const qc = client([parent, conversation]);
    // 결과 칸은 받아 둔 타임라인의 마지막 에이전트 글로 채운다 — 그 뒤의 사람 글이 아니라
    qc.setQueryData(qk.timeline(CH, SUB), {
      ...emptyTimeline(),
      items: [
        msg(1, { conversationId: SUB, bodyMd: "@dev 배포 로그를 확인해 줘" }),
        msg(2, {
          conversationId: SUB,
          authorType: "agent",
          authorId: AGENT,
          bodyMd: "에러 3건, 모두 타임아웃",
        }),
        msg(3, { conversationId: SUB, bodyMd: "고마워" }),
      ],
    });
    renderWithClient(<SubsessionHeader channelId={CH} conversationId={SUB} />, qc);
    await userEvent.click(
      within(screen.getByTestId("subsession-header")).getByRole("button", { name: "닫기" }),
    );
    return screen.findByRole("dialog", { name: "서브세션 닫기" });
  }

  it("결과 칸은 마지막 에이전트 글로 미리 채우고, 고친 결과로 POST close-subsession", async () => {
    const server = stubFetch(({ url, method }) =>
      method === "POST" && url.endsWith("/close-subsession")
        ? json(200, { conversation: subsession({ closedAt: "2027-01-15T08:00:00.000Z" }) })
        : undefined,
    );
    const dialog = await openClose();
    const result = within(dialog).getByRole("textbox", { name: "결과" });
    expect(result).toHaveValue("에러 3건, 모두 타임아웃");
    await userEvent.clear(result);
    await userEvent.type(result, "타임아웃 3건 — 재시도 필요");
    await userEvent.click(within(dialog).getByRole("button", { name: "서브세션 닫기" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.writes()).toEqual([
      {
        method: "POST",
        url: `/api/v1/orgs/default/conversations/${SUB}/close-subsession`,
        body: { result: "타임아웃 3건 — 재시도 필요" },
      },
    ]);
  });

  it("미리 채움은 글 본문 그대로 — 그 에이전트가 글 앞에 단 자기 이름 표지(`**dev**:`)만 뺀다", async () => {
    stubFetch();
    const qc = client([parent, subsession()]);
    qc.setQueryData(qk.timeline(CH, SUB), {
      ...emptyTimeline(),
      items: [
        msg(2, {
          conversationId: SUB,
          authorType: "agent",
          authorId: AGENT,
          bodyMd: "**dev**: 에러 **3건**, 모두 타임아웃",
        }),
      ],
    });
    renderWithClient(<SubsessionHeader channelId={CH} conversationId={SUB} />, qc);
    await userEvent.click(
      within(screen.getByTestId("subsession-header")).getByRole("button", { name: "닫기" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "서브세션 닫기" });
    expect(within(dialog).getByRole("textbox", { name: "결과" })).toHaveValue("에러 **3건**, 모두 타임아웃");
  });

  it("비우면 result 없이 보낸다(서버가 「(결과 없이 사람이 닫음)」)", async () => {
    const server = stubFetch(({ url, method }) =>
      method === "POST" && url.endsWith("/close-subsession")
        ? json(200, { conversation: subsession({ closedAt: "2027-01-15T08:00:00.000Z" }) })
        : undefined,
    );
    const dialog = await openClose();
    await userEvent.clear(within(dialog).getByRole("textbox", { name: "결과" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "서브세션 닫기" }));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    expect(server.writes()[0]?.body).toEqual({});
  });

  it("열린 손자가 있어 409 면 「열린 서브세션 n개도 함께 닫습니다」 — 「함께 닫기」가 같은 결과로 cascade:true", async () => {
    const server = stubFetch(({ url, method, body }) => {
      if (method !== "POST" || !url.endsWith("/close-subsession")) return undefined;
      return (body as { cascade?: boolean }).cascade === true
        ? json(200, { conversation: subsession({ closedAt: "2027-01-15T08:00:00.000Z" }) })
        : json(409, {
            code: "CONFLICT",
            message: "열린 서브세션 1개가 있습니다",
            details: { openSubsessions: 1 },
          });
    });
    const dialog = await openClose();
    await userEvent.click(within(dialog).getByRole("button", { name: "서브세션 닫기" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("열린 서브세션 1개도 함께 닫습니다");
    const again = screen.getByRole("button", { name: "함께 닫기" });
    await waitFor(() => expect(again.matches(":disabled, [aria-disabled=true]")).toBe(false), {
      timeout: 2_000,
    });
    await userEvent.click(again);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.writes().map((w) => w.body)).toEqual([
      { result: "에러 3건, 모두 타임아웃" },
      { result: "에러 3건, 모두 타임아웃", cascade: true },
    ]);
  });
});

describe("부모 세션 닫기의 다른 CONFLICT", () => {
  it("열린 서브세션 수가 없는 409 는 확인 대화상자 안에 문구로 보인다 — 「함께 닫기」로 넘어가지 않는다", async () => {
    const server = stubFetch(({ url, method, body }) =>
      method === "PATCH" && url.endsWith(`/conversations/${PARENT}`)
        ? json(409, {
            code: "CONFLICT",
            message: "다른 요청과 겹쳤습니다",
            ...((body as { ifIdle?: boolean }).ifIdle ? { details: { working: true } } : {}),
          })
        : undefined,
    );
    renderWithClient(<Header conversationId={PARENT} />, client([parent]));
    await pickInHeader(header(), "세션 닫기");
    const dialog = await screen.findByRole("dialog", { name: "‘배포 회의’ 세션을 닫을까요?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "세션 닫기" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("다른 요청과 겹쳤습니다");
    expect(within(dialog).getByRole("button", { name: "세션 닫기" })).toBeEnabled();
    expect(server.writes().map((w) => w.body)).toEqual([{ closed: true, ifIdle: true }, { closed: true }]);
  });

  it("「함께 닫기」로 다시 보낸 요청이 또 409 여도 대화상자 안에 보인다", async () => {
    stubFetch(({ url, method }) =>
      method === "PATCH" && url.endsWith(`/conversations/${PARENT}`)
        ? json(409, {
            code: "CONFLICT",
            message: "열린 서브세션 2개가 있습니다",
            details: { openSubsessions: 2 },
          })
        : undefined,
    );
    renderWithClient(<Header conversationId={PARENT} />, client([parent]));
    await pickInHeader(header(), "세션 닫기");
    await screen.findByRole("dialog", { name: "‘배포 회의’ 세션을 닫을까요?" });
    const again = await screen.findByRole("button", { name: "함께 닫기" });
    await waitFor(() => expect(again.matches(":disabled, [aria-disabled=true]")).toBe(false), {
      timeout: 2_000,
    });
    await userEvent.click(again);
    expect(await screen.findByRole("alert")).toHaveTextContent("열린 서브세션 2개가 있습니다");
  });
});

describe("닫힌 부모 아래 서브세션 다시 열기", () => {
  const CLOSED_AT = "2027-01-15T08:00:00.000Z";
  const closedSub = subsession({ closedAt: CLOSED_AT });

  it("부모가 열려 있으면 「다시 열기」", () => {
    stubFetch();
    renderWithClient(
      <ClosedNotice channelId={CH} conversation={closedSub} reopen />,
      client([parent, closedSub]),
    );
    expect(screen.getByRole("button", { name: "다시 열기" })).toBeInTheDocument();
  });

  it("부모가 닫혀 있으면 단추 대신 이유 — 서버도 CONFLICT 로 거절한다", () => {
    stubFetch();
    const closedParent = { ...parent, closedAt: CLOSED_AT };
    renderWithClient(
      <ClosedNotice channelId={CH} conversation={closedSub} reopen />,
      client([closedParent, closedSub]),
    );
    expect(screen.queryByRole("button", { name: "다시 열기" })).toBeNull();
    expect(screen.getByText("본 세션이 닫혀 있습니다. 본 세션을 먼저 다시 여세요.")).toBeInTheDocument();
  });

  it("조부모가 닫혀 있어도 같다(손자)", () => {
    stubFetch();
    const GRAND = uid(6_003);
    const grand = conversationOf(CH, {
      id: GRAND,
      title: "@ops · 손자",
      closedAt: CLOSED_AT,
      subsession: { ...subsession().subsession!, parentConversationId: SUB, depth: 2 },
    });
    const closedParent = { ...parent, closedAt: CLOSED_AT };
    const openSub = subsession();
    renderWithClient(
      <ClosedNotice channelId={CH} conversation={grand} reopen />,
      client([closedParent, openSub, grand]),
    );
    expect(screen.queryByRole("button", { name: "다시 열기" })).toBeNull();
    expect(screen.getByText("본 세션이 닫혀 있습니다. 본 세션을 먼저 다시 여세요.")).toBeInTheDocument();
  });
});

describe("에이전트가 연 서브세션의 관리 판정", () => {
  // 서버(`conversationActor`)는 위임자 런을 시킨 사람(`subsession.requestedBy`)을 만든 사람으로 친다 — 웹도 같은 판정 하나로 닫기·다시
  // 열기·제목 바꾸기를 가른다. 세션 관리자도 admin 도 아닌 member 로 본다
  const OTHER = uid(6_050);
  const byAgent = (requestedBy: string[], over: Partial<Conversation> = {}) =>
    subsession({
      createdBy: { type: "agent", id: OPS_ID },
      subsession: { ...subsession().subsession!, requestedBy },
      ...over,
    });
  function asMember(conversation: Conversation) {
    const qc = client([parent, conversation]);
    qc.setQueryData(qk.me, { ...ME_USER, role: "member" });
    return qc;
  }
  function renderAll(conversation: Conversation) {
    const qc = asMember(conversation);
    renderWithClient(
      <>
        <Header conversationId={SUB} />
        <SubsessionHeader channelId={CH} conversationId={SUB} />
      </>,
      qc,
    );
  }

  it("위임자 런을 시킨 사람 — 「세션 닫기」·「닫기」·「세션 이름 바꾸기」, 닫힌 뒤엔 「다시 열기」", async () => {
    stubFetch();
    renderAll(byAgent([OTHER, USER]));
    expect(await headerMenuNames(header())).toEqual(["세션 이름 바꾸기", "서브세션 ID 복사", "세션 닫기"]);
    expect(
      within(screen.getByTestId("subsession-header")).getByRole("button", { name: "닫기" }),
    ).toBeInTheDocument();

    const closed = byAgent([USER], { closedAt: "2027-01-15T08:00:00.000Z" });
    renderWithClient(<ClosedNotice channelId={CH} conversation={closed} reopen />, asMember(closed));
    expect(screen.getByRole("button", { name: "다시 열기" })).toBeInTheDocument();
  });

  it("시키지 않은 member — 「세션 닫기」·「닫기」·「세션 이름 바꾸기」·「다시 열기」가 없다", async () => {
    stubFetch();
    renderAll(byAgent([OTHER]));
    expect(await headerMenuNames(header())).toEqual(["서브세션 ID 복사"]);
    expect(
      within(screen.getByTestId("subsession-header")).queryByRole("button", { name: "닫기" }),
    ).toBeNull();

    const closed = byAgent([OTHER], { closedAt: "2027-01-15T08:00:00.000Z" });
    renderWithClient(<ClosedNotice channelId={CH} conversation={closed} reopen />, asMember(closed));
    expect(screen.queryByRole("button", { name: "다시 열기" })).toBeNull();
  });
});

describe("서브세션 열기", () => {
  it("메시지의 「서브세션 열기」 — 대상 둘을 고르면 targets 둘(대상마다 브리프·제목), originMessageId 는 그 글", async () => {
    const server = stubFetch(({ url, method }) =>
      method === "POST" && url.endsWith("/subsessions")
        ? json(201, { anchorMessageId: uid(9_100), subsessions: [], blocked: [] })
        : undefined,
    );
    const qc = client([parent]);
    const origin = msg(5, { conversationId: PARENT, bodyMd: "배포가 왜 느린지 봐야 한다" });
    renderWithClient(
      <SubsessionOpenContext.Provider value={true}>
        <MessageItem message={origin} head />
      </SubsessionOpenContext.Provider>,
      qc,
    );
    const opener = screen.getByRole("button", { name: "서브세션 열기" });
    // 앞 시험이 키보드로 끝났으면 마우스를 쓰는 중이라는 것부터 알린다
    fireEvent.pointerMove(document.body);
    await userEvent.hover(opener);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("서브세션 열기");
    await userEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "서브세션 열기" });
    const checks = await within(dialog).findAllByRole("checkbox");
    expect(checks).toHaveLength(2);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /@dev/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /@ops/ }));
    // 브리프는 그 글로 채워 두고 대상마다 고친다
    expect(within(dialog).getByRole("textbox", { name: "@dev 요청 내용" })).toHaveValue(
      "배포가 왜 느린지 봐야 한다",
    );
    const opsBrief = within(dialog).getByRole("textbox", { name: "@ops 요청 내용" });
    await userEvent.clear(opsBrief);
    await userEvent.type(opsBrief, "DB 쿼리만 본다");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "@ops 서브세션 제목" }), "DB 조사");
    await userEvent.click(within(dialog).getByRole("button", { name: "서브세션 2개 열기" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.writes()).toEqual([
      {
        method: "POST",
        url: `/api/v1/orgs/default/conversations/${PARENT}/subsessions`,
        body: {
          originMessageId: origin.id,
          targets: [
            { agentId: AGENT, brief: "배포가 왜 느린지 봐야 한다" },
            { agentId: OPS_ID, brief: "DB 쿼리만 본다", title: "DB 조사" },
          ],
        },
      },
    ]);
  });

  it("요청 내용의 멘션은 내부 코드(`<@a:…>`)가 아니라 「@핸들」 로 채우고 그대로 보낸다", async () => {
    const server = stubFetch(({ url, method }) =>
      method === "POST" && url.endsWith("/subsessions")
        ? json(201, { anchorMessageId: uid(9_100), subsessions: [], blocked: [] })
        : undefined,
    );
    renderWithClient(
      <SubsessionOpenContext.Provider value={true}>
        <MessageItem
          message={msg(5, { conversationId: PARENT, bodyMd: `<@a:${OPS_ID}> 로그를 **먼저** 봐 줘` })}
          head
        />
      </SubsessionOpenContext.Provider>,
      client([parent]),
    );
    await userEvent.click(screen.getByRole("button", { name: "서브세션 열기" }));
    const dialog = await screen.findByRole("dialog", { name: "서브세션 열기" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /@dev/ }));
    expect(within(dialog).getByRole("textbox", { name: "@dev 요청 내용" })).toHaveValue(
      "@ops 로그를 **먼저** 봐 줘",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "서브세션 열기" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.writes()[0]?.body).toMatchObject({
      targets: [{ agentId: AGENT, brief: "@ops 로그를 **먼저** 봐 줘" }],
    });
  });

  it("메시지 목록에서 열고 닫으면 초점만 연 단추로 — 새 글에 밀려난 글로 스크롤하지 않는다", async () => {
    stubFetch();
    renderWithClient(
      <div data-scroller="">
        <SubsessionOpenContext.Provider value={true}>
          <MessageItem message={msg(5, { conversationId: PARENT, bodyMd: "봐 줘" })} head />
        </SubsessionOpenContext.Provider>
      </div>,
      client([parent]),
    );
    const opener = screen.getByRole("button", { name: "서브세션 열기" });
    await userEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "서브세션 열기" });
    const focus = vi.spyOn(opener, "focus");
    await userEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(opener).toHaveFocus());
    for (const [options] of focus.mock.calls) expect(options).toEqual({ preventScroll: true });
  });

  it("서버가 막은 대상은 「열지 못함」과 「열었지만 시작 못 함(확인 필요)」으로 갈라 알린다", async () => {
    const warn = vi.spyOn(toast, "warning");
    stubFetch(({ url, method }) =>
      method === "POST" && url.endsWith("/subsessions")
        ? json(201, {
            anchorMessageId: uid(9_100),
            subsessions: [{ agentId: OPS_ID, handle: "ops", conversationId: uid(9_101), title: "t" }],
            blocked: [
              { agentId: AGENT, handle: "dev", reason: "disabled" },
              { agentId: OPS_ID, handle: "ops", reason: "run_limit", conversationId: uid(9_101) },
            ],
          })
        : undefined,
    );
    renderWithClient(
      <SubsessionOpenContext.Provider value={true}>
        <MessageItem message={msg(5, { conversationId: PARENT, bodyMd: "봐 줘" })} head />
      </SubsessionOpenContext.Provider>,
      client([parent]),
    );
    await userEvent.click(screen.getByRole("button", { name: "서브세션 열기" }));
    const dialog = await screen.findByRole("dialog", { name: "서브세션 열기" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /@dev/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /@ops/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "서브세션 2개 열기" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      "열지 못한 에이전트: @dev",
      "시작하지 못한 에이전트: @ops",
    ]);
  });

  it("세션 화면의 판정 — 만들 수 있고, 열린 세션이고, 중첩 상한(손자) 아래일 때만", () => {
    const at = (depth: 1 | 2) => subsession({ subsession: { ...subsession().subsession!, depth } });
    expect(canOpenSubsessionIn(parent, true)).toBe(true);
    expect(canOpenSubsessionIn(at(1), true)).toBe(true);
    expect(canOpenSubsessionIn(at(2), true)).toBe(false);
    expect(canOpenSubsessionIn(parent, false)).toBe(false);
    expect(canOpenSubsessionIn(parent, undefined)).toBe(false);
    expect(canOpenSubsessionIn({ ...parent, closedAt: "2027-01-15T08:00:00.000Z" }, true)).toBe(false);
    expect(canOpenSubsessionIn(undefined, true)).toBe(false);
  });

  it("닫는 중인 서브세션 안에서는 열 수 없다 — 예약한 런이 끝나면 연쇄로 닫힌다", () => {
    const closing = subsession({ subsession: { ...subsession().subsession!, state: "closing" } });
    expect(canOpenSubsessionIn(closing, true)).toBe(false);
  });

  it("세션 화면이 「못 연다」면(기본값 — 상한·권한·닫힘) 단추가 없다", () => {
    stubFetch();
    renderWithClient(<MessageItem message={msg(5, { conversationId: PARENT })} head />, client([parent]));
    expect(screen.queryByRole("button", { name: "서브세션 열기" })).toBeNull();
  });
});
