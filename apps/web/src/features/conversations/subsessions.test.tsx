import type { Agent, ChannelMember, Conversation } from "@dodok/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { MessageItem } from "@/features/messages/MessageItem";
import { emptyTimeline } from "@/features/messages/timeline";
import { AGENT, CH, msg, uid, USER } from "../../../test/fixtures";
import { authorsClient, DEV, ME_USER, renderWithClient } from "../../../test/messages";
import { channelOf, conversationOf, json } from "../../../test/shellApi";
import { ClosedNotice } from "./ClosedNotice";
import { CloseConversationButton, ConversationTitle } from "./ConversationTitle";
import { canOpenSubsessionIn, SubsessionOpenContext } from "./OpenSubsessionDialog";
import { SubsessionHeader } from "./SubsessionHeader";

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
    expect(within(bar).getByRole("link", { name: /본 세션 『배포 회의』/ })).toHaveAttribute(
      "href",
      `/c/${CH}/s/${PARENT}`,
    );
    expect(within(bar).getByText("확인 필요")).toBeInTheDocument();
    expect(within(bar).queryByText("배포 로그를 확인해 줘")).toBeNull();
    const toggle = within(bar).getByRole("button", { name: "브리프" });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(bar).getByText("배포 로그를 확인해 줘")).toBeInTheDocument();
    view.unmount();

    renderWithClient(<SubsessionHeader channelId={CH} conversationId={PARENT} />, qc);
    expect(screen.queryByTestId("subsession-header")).toBeNull();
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
        url: `/api/v1/conversations/${SUB}/close-subsession`,
        body: { result: "타임아웃 3건 — 재시도 필요" },
      },
    ]);
  });

  it("비우면 result 없이 보낸다(서버가 「(결과 없음 — 사람이 닫음)」)", async () => {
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
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("열린 서브세션 1개도 함께 닫습니다");
    const again = within(dialog).getByRole("button", { name: "함께 닫기" });
    await waitFor(() => expect(again).toBeEnabled(), { timeout: 2_000 });
    await userEvent.click(again);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.writes().map((w) => w.body)).toEqual([
      { result: "에러 3건, 모두 타임아웃" },
      { result: "에러 3건, 모두 타임아웃", cascade: true },
    ]);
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
        <ConversationTitle channelId={CH} conversationId={SUB} />
        <CloseConversationButton channelId={CH} conversationId={SUB} />
        <SubsessionHeader channelId={CH} conversationId={SUB} />
      </>,
      qc,
    );
  }

  it("위임자 런을 시킨 사람 — 「세션 닫기」·「닫기」·제목 바꾸기 단추, 닫힌 뒤엔 「다시 열기」", () => {
    stubFetch();
    renderAll(byAgent([OTHER, USER]));
    expect(screen.getByRole("button", { name: "세션 닫기" })).toBeInTheDocument();
    expect(
      within(screen.getByTestId("subsession-header")).getByRole("button", { name: "닫기" }),
    ).toBeInTheDocument();
    // 제목은 바꿀 수 있으면 「이름 바꾸기」 대화상자를 여는 버튼, 아니면 글자(둘 다 같은 testid)
    expect(screen.getByTestId("conversation-title").tagName).toBe("BUTTON");

    const closed = byAgent([USER], { closedAt: "2027-01-15T08:00:00.000Z" });
    renderWithClient(<ClosedNotice channelId={CH} conversation={closed} reopen />, asMember(closed));
    expect(screen.getByRole("button", { name: "다시 열기" })).toBeInTheDocument();
  });

  it("시키지 않은 member — 「세션 닫기」·「닫기」·제목 단추·「다시 열기」가 없다", () => {
    stubFetch();
    renderAll(byAgent([OTHER]));
    expect(screen.queryByRole("button", { name: "세션 닫기" })).toBeNull();
    expect(
      within(screen.getByTestId("subsession-header")).queryByRole("button", { name: "닫기" }),
    ).toBeNull();
    expect(screen.getByTestId("conversation-title").tagName).toBe("SPAN");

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
    await userEvent.click(screen.getByRole("button", { name: "서브세션 열기" }));
    const dialog = await screen.findByRole("dialog", { name: "서브세션 열기" });
    const checks = await within(dialog).findAllByRole("checkbox");
    expect(checks).toHaveLength(2);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /@dev/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /@ops/ }));
    // 브리프는 그 글로 채워 두고 대상마다 고친다
    expect(within(dialog).getByRole("textbox", { name: "@dev 브리프" })).toHaveValue(
      "배포가 왜 느린지 봐야 한다",
    );
    const opsBrief = within(dialog).getByRole("textbox", { name: "@ops 브리프" });
    await userEvent.clear(opsBrief);
    await userEvent.type(opsBrief, "DB 쿼리만 본다");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "@ops 서브세션 제목" }), "DB 조사");
    await userEvent.click(within(dialog).getByRole("button", { name: "서브세션 2개 열기" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.writes()).toEqual([
      {
        method: "POST",
        url: `/api/v1/conversations/${PARENT}/subsessions`,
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
