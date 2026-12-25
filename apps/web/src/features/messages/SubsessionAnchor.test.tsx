import type { Agent, Conversation, SubsessionState } from "@dodok/shared";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT, CH, msg, uid, USER } from "../../../test/fixtures";
import { authorsClient, DEV, renderWithClient } from "../../../test/messages";
import { conversationOf, json } from "../../../test/shellApi";
import { MessageItem } from "./MessageItem";
import { SubsessionParentContext } from "./SubsessionAnchor";
import { SystemCard } from "./SystemCard";

// 본 세션의 앵커 글 카드(서브세션 계획 태스크 10) — 대상 줄: 핸들 · 제목 · 상태 · 링크

const PARENT = uid(6_101);
const mk = (n: number, handle: string): Agent => ({
  ...DEV,
  id: uid(20 + n),
  handle,
  name: handle,
  providerAgentId: handle,
});
const WEB = mk(1, "web-agent");
const API = mk(2, "api-agent");
const DOCS = mk(3, "docs-agent");

const child = (
  n: number,
  origin: string,
  agent: Agent,
  title: string,
  state: SubsessionState,
  by: "agent" | "user" = "agent",
): Conversation =>
  conversationOf(CH, {
    id: uid(6_200 + n),
    title,
    createdAt: new Date(Date.UTC(2027, 0, 15, 8, n)).toISOString(),
    // 에이전트가 열면 참여자는 위임자(dev) + 맡은 에이전트, 사람이 열면 맡은 에이전트만
    createdBy: by === "agent" ? { type: "agent", id: AGENT } : { type: "user", id: USER },
    subsession: {
      parentConversationId: PARENT,
      originMessageId: origin,
      depth: 1,
      brief: "b",
      state,
      agentIds: by === "agent" ? [AGENT, agent.id] : [agent.id],
    },
    ...(state === "closed" ? { closedAt: "2027-01-15T09:00:00.000Z" } : {}),
  });

function stubChildren(rows: Conversation[]) {
  const gets: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      gets.push(url);
      if (
        url.startsWith(`/api/v1/orgs/default/channels/${CH}/conversations?`) &&
        url.includes(`parentId=${PARENT}`)
      )
        return json(200, { conversations: rows });
      return json(404, { code: "NOT_FOUND", message: "x" });
    }),
  );
  return gets;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SubsessionAnchor", () => {
  it("에이전트가 연 앵커 글(delegation.subsessions) — 대상 셋의 핸들·제목·상태·링크, 다른 글의 서브세션은 빼고 본문 대신 카드", async () => {
    const anchor = msg(3, {
      conversationId: PARENT,
      authorType: "agent",
      authorId: AGENT,
      bodyMd: "서브세션 3개로 맡김\n- web-agent · oxc 지침 검토",
      delegation: { status: "gathering", total: 3, finished: 1, subsessions: true },
    });
    const rows = [
      child(1, anchor.id, WEB, "oxc 지침 검토", "closed"),
      child(2, anchor.id, API, "orca 바꿈 충돌 확인", "open"),
      child(3, anchor.id, DOCS, "public-docs 적용", "needs_attention"),
      child(4, uid(9_999), WEB, "다른 앵커의 일", "open"),
    ];
    stubChildren(rows);
    renderWithClient(<MessageItem message={anchor} head />, authorsClient([DEV, WEB, API, DOCS]));
    const card = await screen.findByRole("list", { name: "서브세션 3개" });
    const items = within(card).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringMatching(/@web-agent.*oxc 지침 검토.*닫힘/),
      expect.stringMatching(/@api-agent.*orca 바꿈 충돌 확인.*진행 중/),
      expect.stringMatching(/@docs-agent.*public-docs 적용.*확인 필요/),
    ]);
    expect(within(items[2] as HTMLElement).getByRole("link")).toHaveAttribute(
      "href",
      `/c/${CH}/s/${rows[2]?.id}`,
    );
    expect(screen.queryByText("다른 앵커의 일")).toBeNull();
    // 본문(앵커 글 원문)은 카드가 대신한다 — 상태 줄은 그대로
    expect(screen.queryByText(/- web-agent · oxc 지침 검토/)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("결과 1/3");
  });

  it("기본 제목(`@핸들 · 브리프`)이면 줄에 핸들을 한 번만 — 제목의 핸들 머리를 뺀다", async () => {
    const anchor = msg(5, {
      conversationId: PARENT,
      authorType: "agent",
      authorId: AGENT,
      bodyMd: "서브세션 2개로 맡김",
      delegation: { status: "gathering", total: 2, finished: 0, subsessions: true },
    });
    const rows = [
      child(1, anchor.id, WEB, "@web-agent · 맡은 몫을 살펴보고", "open"),
      child(2, anchor.id, API, "API 조사", "open"),
    ];
    stubChildren(rows);
    renderWithClient(<MessageItem message={anchor} head />, authorsClient([DEV, WEB, API]));
    const card = await screen.findByRole("list", { name: "서브세션 2개" });
    const items = within(card).getAllByRole("listitem");
    expect(items[0]?.textContent?.match(/@web-agent/g)).toHaveLength(1);
    expect(items[0]).toHaveTextContent(/@web-agent.*맡은 몫을 살펴보고/);
    expect(items[1]).toHaveTextContent(/@api-agent.*API 조사/);
    // 링크 이름은 제목 그대로
    const link = within(items[0] as HTMLElement).getByRole("link");
    expect(link).toHaveAccessibleName("‘@web-agent · 맡은 몫을 살펴보고’ 서브세션으로 이동");
    fireEvent.pointerMove(document.body);
    await userEvent.hover(link);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "‘@web-agent · 맡은 몫을 살펴보고’ 서브세션으로 이동",
    );
  });

  it("사람이 연 앵커(시스템 글)는 세션 화면이 서브세션이 있다고 알려 줄 때 자식 목록에서 찾는다 — 없으면 묻지 않는다", async () => {
    const anchor = msg(4, {
      conversationId: PARENT,
      kind: "system",
      authorType: "system",
      authorId: USER,
      bodyMd: "서브세션 1개로 맡김\n- api-agent · 확인",
      systemMeta: { kind: "info" },
    });
    const gets = stubChildren([child(1, anchor.id, API, "확인", "open", "user")]);
    const qc = authorsClient([DEV, API]);
    const view = renderWithClient(<SystemCard message={anchor} />, qc);
    expect(screen.getByText(/서브세션 1개로 맡김/)).toBeInTheDocument();
    expect(gets).toEqual([]);
    view.unmount();

    renderWithClient(
      <SubsessionParentContext.Provider value={PARENT}>
        <SystemCard message={anchor} />
      </SubsessionParentContext.Provider>,
      qc,
    );
    const card = await screen.findByRole("list", { name: "서브세션 1개" });
    expect(within(card).getByRole("listitem")).toHaveTextContent(/@api-agent.*확인.*진행 중/);
  });
});
