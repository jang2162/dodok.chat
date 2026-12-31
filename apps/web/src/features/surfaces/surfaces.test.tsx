import {
  applySurfaceMessages,
  CATALOG_ID,
  INPUT_COMPONENT_NAMES,
  MEDIA_COMPONENT_NAMES,
  type Message,
  type MessageInteraction,
  MessageSurface,
  type StoredSurfaceComponent,
  SURFACE_COMPONENT_NAMES,
  SURFACE_POLICY_KEY,
  SurfaceUpdateMessage,
} from "@dodok/shared";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelArchivedContext } from "@/features/channels/archived";
import { DISABLED_REASON_TEXT } from "@/features/components/state";
import { MENTION_HREF_PREFIX } from "@/features/messages/mentionMarkdown";
import { hasLiveCard } from "@/features/messages/ReplyBundle";
import { emptyTimeline, refreshRoots, upsert } from "@/features/messages/timeline";
import { canDeleteInWeb, canEditInWeb } from "@/features/messages/useMessageMutations";
import { useWireStatus } from "@/realtime/wire";
import * as announcer from "@/ui/announce";
import { toast } from "@/ui/toast";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { AGENT, msg, uid, USER } from "../../../test/fixtures";
import { renderWithClient } from "../../../test/messages";
import { UNSUPPORTED_TEXT } from "./registry";
import { CONFLICT_TEXT, Surface, UNSUPPORTED_LOCK_TEXT } from "./Surface";

// 소켓은 테스트가 쥔 가짜 — WireProvider 의 나머지는 원본
let fake: FakeSocket | undefined;
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: fake?.wire, subscriptions: undefined }),
}));

const ID = "srf_1";
const text = (id: string, value: unknown): StoredSurfaceComponent => ({ id, component: "Text", text: value });
const column = (...children: string[]): StoredSurfaceComponent => ({
  id: "root",
  component: "Column",
  children,
});
const button = (id: string, label: unknown, action: unknown): StoredSurfaceComponent[] => [
  { id, component: "Button", child: `${id}_child`, action },
  text(`${id}_child`, label),
];
const event = (name: string, more: object = {}) => ({ event: { name, ...more } });
const open = (url: unknown) => ({ functionCall: { "@call": "openUrl", args: { url } } });

type Over = Partial<Omit<MessageSurface, "message">> & {
  reusable?: boolean;
  allowedUsers?: string[];
  catalogId?: string;
};
function card(components: StoredSurfaceComponent[], dataModel: object = {}, over: Over = {}): MessageSurface {
  const { reusable = false, allowedUsers, catalogId = CATALOG_ID, ...rest } = over;
  const policy = { ttlMs: 60_000, reusable, ...(allowedUsers ? { allowedUsers } : {}) };
  return MessageSurface.parse({
    message: {
      version: "1.0",
      createSurface: {
        surfaceId: ID,
        catalogId,
        metadata: { extensions: { [SURFACE_POLICY_KEY]: policy } },
        dataModel,
        components,
      },
    },
    revision: 1,
    componentsRevision: 1,
    expiresAt: "2999-01-01T00:00:00.000Z",
    consumed: [],
    ...rest,
  });
}
const withCard = (surface: MessageSurface, over: Partial<Message> = {}) =>
  msg(1, { authorType: "agent", authorId: AGENT, surface, ...over });
const show = (surface: MessageSurface, over: Partial<Message> = {}) => (
  <Surface message={withCard(surface, over)} surface={surface} />
);
const render = (surface: MessageSurface, over: Partial<Message> = {}) =>
  renderWithClient(show(surface, over));

const deploy = (done: number, over: Over = {}) =>
  card(
    [
      column("bar", "stop"),
      {
        id: "bar",
        component: "Progress",
        label: "배포",
        value: { "@path": "/done" },
        max: { "@path": "/total" },
      },
      ...button(
        "stop",
        "중지",
        event("stop_deploy", { userMessage: "배포 중지", context: { done: { "@path": "/done" } } }),
      ),
    ],
    { done, total: 8 },
    over,
  );

beforeEach(() => {
  fake = createFakeSocket();
  useWireStatus.getState().setStatus("connected");
});
afterEach(() => {
  fake = undefined;
  useWireStatus.getState().setStatus("idle");
  vi.restoreAllMocks();
});

describe("부품", () => {
  it("보여 주는 부품을 모두 그린다", () => {
    const { container } = render(
      card([
        column("t", "row", "card", "bar", "list", "pairs"),
        text("t", "**굵은** 글"),
        { id: "row", component: "Row", children: ["go", "line"] },
        ...button("go", "열기", event("go")),
        { id: "line", component: "Divider", axis: "vertical" },
        { id: "card", component: "Card", child: "in" },
        text("in", "안쪽"),
        { id: "bar", component: "Progress", label: "진행", value: 3, max: 8 },
        { id: "list", component: "Checklist", items: [{ label: "빌드", state: "done" }] },
        { id: "pairs", component: "KeyValue", items: [{ label: "버전", value: 3 }] },
      ]),
    );
    // 입력 칸은 form.test.tsx, 표와 첨부는 media.test.tsx, 차트는 chart.test.tsx 가 본다
    const elsewhere = [...INPUT_COMPONENT_NAMES, ...MEDIA_COMPONENT_NAMES].length;
    expect(SURFACE_COMPONENT_NAMES).toHaveLength(9 + elsewhere);
    expect(screen.getByText("굵은")).toHaveAttribute("data-streamdown", "strong");
    expect(screen.getByText("안쪽")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "열기" })).toBeEnabled();
    expect(screen.getByRole("separator")).toHaveAttribute("aria-orientation", "vertical");
    expect(screen.getByRole("progressbar", { name: "진행" })).toHaveAttribute("aria-valuetext", "3/8");
    expect(screen.getByRole("listitem")).toHaveTextContent("빌드완료");
    expect(container.querySelector("dl")).toHaveTextContent("버전3");
    expect(screen.queryByText(UNSUPPORTED_TEXT)).toBeNull();
  });

  it("Checklist 의 상태 넷을 모두 글로 읽을 수 있다", () => {
    const items = ["pending", "running", "done", "failed"].map((state) => ({ label: "일", state }));
    render(
      card([column("list"), { id: "list", component: "Checklist", items: { "@path": "/s" } }], { s: items }),
    );
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "일대기",
      "일진행 중",
      "일완료",
      "일실패",
    ]);
  });

  it("경로에 값이 없어도 그린다", () => {
    const none = { "@path": "/none" };
    const { container } = render(
      card([
        column("t", "bar", "list", "pairs", "go"),
        text("t", none),
        { id: "bar", component: "Progress", label: none, value: none, max: none },
        { id: "list", component: "Checklist", items: none },
        { id: "pairs", component: "KeyValue", items: [{ label: "버전", value: none }] },
        ...button("go", none, event("go")),
      ]),
    );
    expect(screen.getByRole("progressbar", { name: "진행률" })).toHaveAttribute("aria-valuenow", "0");
    expect(container.querySelector("dd")).toHaveTextContent("-");
    expect(screen.getByRole("button", { name: "go" })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/undefined|NaN|null/);
  });

  it.each([
    [3, 0, "0", "3/0"],
    [9, 8, "8", "9/8"],
    [-1, 8, "0", "-1/8"],
    [0.355, 1, "0.355", "36%"],
    [72, 100, "72", "72%"],
  ])("Progress %s / %s", (value, max, now, label) => {
    render(card([{ id: "root", component: "Progress", label: "a", value, max }]));
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", now);
    expect(bar).toHaveAttribute("aria-valuetext", label);
    expect(bar.innerHTML).not.toContain("NaN");
  });

  it("다 찼을 때 한 번만 알린다 — 처음부터 다 찬 카드는 알리지 않는다", () => {
    const announce = vi.spyOn(announcer, "announce");
    const { rerender, unmount } = render(deploy(3));
    for (const n of [4, 7]) rerender(show(deploy(n)));
    expect(announce).not.toHaveBeenCalled();
    for (const n of [8, 7, 8]) rerender(show(deploy(n)));
    expect(announce.mock.calls).toEqual([["배포 완료"]]);
    unmount();
    render(deploy(8));
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it("모르는 부품은 그 자리만, 모르는 카탈로그는 통째로 「표시할 수 없는 항목입니다」", () => {
    const parts = [
      column("t", "x", "bad"),
      text("t", "글"),
      { id: "x", component: "Hologram" },
      { id: "bad", component: "Progress", label: 3 },
    ];
    const { unmount } = render(card(parts));
    expect(screen.getByText("글")).toBeInTheDocument();
    expect(screen.getAllByText(UNSUPPORTED_TEXT)).toHaveLength(2);
    unmount();
    render(card(parts, {}, { catalogId: "other" }));
    expect(screen.queryByText("글")).toBeNull();
    expect(screen.getAllByText(UNSUPPORTED_TEXT)).toHaveLength(1);
  });

  it("저장된 카드가 자기를 담고 있어도 끝난다", () => {
    render(card([column("a", "root"), { id: "a", component: "Column", children: ["root"] }]));
    expect(screen.getAllByText(UNSUPPORTED_TEXT)).toHaveLength(2);
  });
});

describe("카드의 글은 본문의 다른 기능을 켜지 않는다", () => {
  const links = (value: string) => {
    const { container } = render(card([text("root", value)]));
    return { container, hrefs: Array.from(container.querySelectorAll("a"), (a) => a.getAttribute("href")) };
  };
  it("https 링크만 연다", () => {
    const { hrefs } = links(
      "[밖](https://example.com/a) [http](http://example.com) [앱](/settings) [해시](#x) [스크립트](javascript:alert(1)) [메일](mailto:a@b.c) [첨부](artifact://a.pdf)",
    );
    expect(hrefs).toEqual(["https://example.com/a"]);
  });
  it("멘션 토큰과 멘션 주소는 칩이 되지 않는다", () => {
    const { container, hrefs } = links(`<@a:${AGENT}> @dev [@dev](${MENTION_HREF_PREFIX}a-${AGENT})`);
    expect(hrefs).toEqual([]);
    expect(container.querySelector('[data-slot="mention"], button')).toBeNull();
    expect(container).toHaveTextContent("@dev @dev");
  });
  it("이미지를 불러오지 않고 HTML 을 만들지 않는다", () => {
    const { container, hrefs } = links(
      "![그림](https://example.com/a.png)\n\n![밖](http://e.com/b.png)\n\n<img src=x onerror=alert(1)>",
    );
    expect(container.querySelector("img, script, iframe")).toBeNull();
    expect(hrefs).toEqual(["https://example.com/a.png"]);
  });
  it("다이어그램은 코드로 둔다", () => {
    const { container } = links("```mermaid\ngraph TD; A-->B\n```");
    expect(container.querySelector('[data-slot="mermaid-block"], iframe')).toBeNull();
  });
});

describe("누르기", () => {
  it("동작 이름은 보내지 않고, 본 값과 구조 번호를 보낸다", async () => {
    fake?.onAck("surface.action", () => ({ ok: true, data: { interactionId: uid(500) } }));
    render(deploy(3, { componentsRevision: 4 }));
    await userEvent.click(screen.getByRole("button", { name: "중지" }));
    expect(fake?.sentOf("surface.action")).toEqual([
      {
        messageId: uid(10_001),
        surfaceId: ID,
        sourceComponentId: "stop",
        componentsRevision: 4,
        inputs: {},
        seenContext: { done: 3 },
        seenTexts: ["중지", "배포 중지"],
      },
    ]);
  });

  it("키보드만으로 누른다", async () => {
    fake?.onAck("surface.action", () => ({ ok: true, data: { interactionId: uid(500) } }));
    render(deploy(3));
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "중지" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(fake?.sentOf("surface.action")).toHaveLength(1);
  });

  it("CONFLICT 는 카드 안에 알리고, 버튼과 초점을 살려 둔다. 다시 누르면 지운다", async () => {
    const error = vi.spyOn(toast, "error");
    fake?.onAck("surface.action", () => ({ ok: false, error: { code: "CONFLICT", message: "x" } }));
    const { rerender } = render(deploy(3));
    const stop = screen.getByRole("button", { name: "중지" });
    await userEvent.click(stop);
    expect(await screen.findByRole("alert")).toHaveTextContent(CONFLICT_TEXT);
    rerender(show(deploy(5, { revision: 2 })));
    expect(stop).toHaveFocus();
    expect(stop).not.toHaveAttribute("aria-disabled", "true");
    expect(error).not.toHaveBeenCalled();
    fake?.onAck("surface.action", () => ({ ok: true, data: { interactionId: uid(500) } }));
    await userEvent.click(stop);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(fake?.sentOf("surface.action").at(-1)).toMatchObject({ seenContext: { done: 5 } });
  });

  it("다른 오류는 v1 과 같은 문구로 알린다", async () => {
    const error = vi.spyOn(toast, "error");
    fake?.onAck("surface.action", () => ({ ok: false, error: { code: "CONSUMED", message: "x" } }));
    render(deploy(3));
    await userEvent.click(screen.getByRole("button", { name: "중지" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("이미 처리된 항목입니다"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("보내는 동안 다시 눌리지 않고, 에이전트가 고쳐도 초점이 남는다", async () => {
    let answer: (v: unknown) => void = () => {};
    fake?.onAck("surface.action", (() => new Promise((r) => (answer = r))) as never);
    const { rerender } = render(deploy(3));
    const stop = screen.getByRole("button", { name: "중지" });
    await userEvent.click(stop);
    await userEvent.click(stop);
    expect(fake?.sentOf("surface.action")).toHaveLength(1);
    rerender(show(deploy(4, { revision: 2 })));
    expect(screen.getByRole("button", { name: "중지" })).toBe(stop);
    expect(stop).toHaveFocus();
    await act(async () => answer({ ok: false, error: { code: "CONFLICT", message: "x" } }));
  });

  it.each<[string, () => void, Over, string]>([
    ["만료", () => {}, { expiresAt: "2020-01-01T00:00:00.000Z" }, DISABLED_REASON_TEXT.expired],
    ["소비", () => {}, { consumed: ["stop"] }, DISABLED_REASON_TEXT.consumed],
    ["권한", () => {}, { allowedUsers: [uid(99)] }, DISABLED_REASON_TEXT.forbidden],
    ["끊김", () => useWireStatus.getState().setStatus("idle"), {}, DISABLED_REASON_TEXT.disconnected],
  ])("잠김 — %s", async (_, before, over, reason) => {
    before();
    render(deploy(3, over));
    const stop = screen.getByRole("button", { name: "중지" });
    expect(stop).toHaveAttribute("aria-disabled", "true");
    expect(stop).toHaveAccessibleDescription(reason);
    await userEvent.click(stop);
    expect(fake?.sentOf("surface.action")).toEqual([]);
    // 잠겨도 표시는 그대로다
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "3/8");
  });
  it("잠김 — 보관한 채널", () => {
    renderWithClient(<ChannelArchivedContext value>{show(deploy(3))}</ChannelArchivedContext>);
    expect(screen.getByRole("button", { name: "중지" })).toHaveAccessibleDescription(
      DISABLED_REASON_TEXT.archived,
    );
  });
  it("잠김 — 못 그린 부품이 있으면 보내는 버튼만. 만료 같은 다른 까닭이 먼저다", async () => {
    const parts = [
      column("x", "send", "link"),
      { id: "x", component: "DateTimeInput" },
      ...button("send", "예약", event("book")),
      ...button("link", "안내", open("https://example.com")),
    ];
    const { unmount } = render(card(parts));
    const send = screen.getByRole("button", { name: "예약" });
    expect(send).toHaveAccessibleDescription(UNSUPPORTED_LOCK_TEXT);
    await userEvent.click(send);
    expect(fake?.sentOf("surface.action")).toEqual([]);
    expect(screen.getByRole("link", { name: "안내" })).toBeInTheDocument();
    unmount();
    render(card(parts, {}, { expiresAt: "2020-01-01T00:00:00.000Z" }));
    expect(screen.getByRole("button", { name: "예약" })).toHaveAccessibleDescription(
      DISABLED_REASON_TEXT.expired,
    );
  });
  it("재사용 카드는 누른 뒤에도 눌리고, 나를 허용한 카드는 눌린다", () => {
    render(deploy(3, { consumed: ["stop"], reusable: true, allowedUsers: [USER] }));
    expect(screen.getByRole("button", { name: "중지" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("하나를 누르면 모두 잠기고 까닭은 한 번만. 에이전트가 새 버튼을 내면 그것만 눌리고 잠긴 것의 이름을 적는다", () => {
    const pair = [...button("a", "A 업체", event("pick")), ...button("b", "B 업체", event("pick"))];
    const { rerender } = render(card([column("a", "b"), ...pair], {}, { consumed: ["a", "b"] }));
    for (const name of ["A 업체", "B 업체"]) {
      const locked = screen.getByRole("button", { name });
      expect(locked).toHaveAttribute("aria-disabled", "true");
      expect(locked).toHaveAccessibleDescription(DISABLED_REASON_TEXT.consumed);
    }
    expect(screen.getAllByText(DISABLED_REASON_TEXT.consumed)).toHaveLength(1);
    rerender(
      show(
        card(
          [column("a", "b", "yes"), ...pair, ...button("yes", "확정", event("yes"))],
          {},
          { consumed: ["a", "b"], revision: 2, componentsRevision: 2 },
        ),
      ),
    );
    expect(screen.getByRole("button", { name: "확정" })).not.toHaveAttribute("aria-disabled", "true");
    const [hint, ...more] = document.querySelectorAll('[data-slot="disabled-hint"]');
    expect(more).toEqual([]);
    expect(hint).toHaveTextContent(`A 업체, B 업체: ${DISABLED_REASON_TEXT.consumed}`);
  });

  it("링크 버튼은 새 탭 링크다. 데이터에서 온 위험한 주소는 열지 않는다", () => {
    render(
      card(
        [
          column("ok", "bad", "none"),
          ...button("ok", "열기", open("https://example.com")),
          ...button("bad", "위험", open({ "@path": "/u" })),
          ...button("none", "없음", open({ "@path": "/none" })),
        ],
        { u: "javascript:alert(1)" },
      ),
    );
    const link = screen.getByRole("link", { name: "열기" });
    expect(link).toHaveAttribute("href", "https://example.com");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    for (const name of ["위험", "없음"])
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });
});

describe("결과 줄", () => {
  const pressed = (itemId: string, name: string, userMessage?: string): MessageInteraction => ({
    id: uid(500),
    componentId: ID,
    userId: USER,
    itemId,
    values: { name, context: {}, ...(userMessage ? { userMessage } : {}) },
    createdAt: "2027-01-15T08:00:00.000Z",
  });
  const lines = (surface: MessageSurface, ...interactions: MessageInteraction[]) => {
    const { unmount } = render(surface, { interactions });
    const log = screen.queryByRole("list", { name: "상호작용 기록" });
    const got = Array.from(log?.children ?? [], (li) => li.textContent);
    unmount();
    return got;
  };
  it("그대로인 버튼은 버튼의 글, 바뀌었거나 없어졌으면 userMessage, 그것도 없으면 그리지 않는다", () => {
    expect(lines(deploy(3), pressed("stop", "stop_deploy", "배포 중지"))).toEqual(["@owner · 중지"]);
    expect(lines(deploy(3), pressed("stop", "old", "배포 중지"))).toEqual(["@owner · 배포 중지"]);
    expect(lines(deploy(3), pressed("gone", "old", "배포 중지"))).toEqual(["@owner · 배포 중지"]);
    expect(lines(deploy(3), pressed("gone", "old"))).toEqual([]);
  });
  it("데이터에 연결된 버튼의 글은 바뀌었을 수 있어 누를 때의 userMessage 를 쓴다", () => {
    const pay = card([column("pay"), ...button("pay", { "@path": "/label" }, event("pay"))], {
      label: "5만 원 결제",
    });
    expect(lines(pay, pressed("pay", "pay", "3만 원 결제"))).toEqual(["@owner · 3만 원 결제"]);
    expect(lines(pay, pressed("pay", "pay"))).toEqual(["@owner · 5만 원 결제"]);
  });
  it("내가 누른 줄로 초점이 간다", async () => {
    fake?.onAck("surface.action", () => ({ ok: true, data: { interactionId: uid(500) } }));
    const { rerender } = render(deploy(3));
    await userEvent.click(screen.getByRole("button", { name: "중지" }));
    rerender(show(deploy(3, { consumed: ["stop"] }), { interactions: [pressed("stop", "stop_deploy")] }));
    await waitFor(() => expect(screen.getByText("@owner · 중지")).toHaveFocus());
  });
});

describe("메시지 캐시", () => {
  const at = (revision: number, over: Over = {}) => withCard(deploy(revision, { revision, ...over }));
  const shown = (t: { items: Message[] }) => t.items[0]?.surface;
  it("늦게 온 옛 revision 이 새 카드를 덮지 않는다 — 본문 같은 다른 칸은 받는다", () => {
    const t = upsert(upsert(emptyTimeline(), at(5)), { ...at(3), bodyMd: "새 본문" });
    expect(shown(t)?.revision).toBe(5);
    expect(t.items[0]?.bodyMd).toBe("새 본문");
    expect(shown(refreshRoots(t, [at(4)]))?.revision).toBe(5);
    expect(shown(upsert(t, at(6)))?.revision).toBe(6);
  });
  it("누른 버튼은 옛 revision 으로 와도 남는다", () => {
    const t = upsert(upsert(emptyTimeline(), at(5)), at(4, { consumed: ["stop"] }));
    expect(shown(t)).toMatchObject({ revision: 5, consumed: ["stop"] });
    expect(shown(upsert(t, at(5)))?.consumed).toEqual(["stop"]);
  });
  it("카드를 없앤 메시지는 카드가 사라진다", () => {
    const { surface: _, ...bare } = at(5);
    expect(shown(upsert(upsert(emptyTimeline(), at(5)), bare))).toBeUndefined();
  });
});

it("shared 가 고친 카드를 그대로 그린다 — 3/8 에서 8/8", () => {
  const before = deploy(3);
  const { rerender } = render(before);
  const update = SurfaceUpdateMessage.parse({
    version: "1.0",
    updateDataModel: { surfaceId: ID, path: "/done", value: 8 },
  });
  const { surface } = applySurfaceMessages(before.message.createSurface, [update]);
  rerender(show(card(surface?.components ?? [], surface?.dataModel, { revision: 2 })));
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "8/8");
});

it("카드가 있는 글은 고치거나 지울 수 없고, 누를 버튼이 남아 있으면 살아 있는 카드다", () => {
  const me = { id: USER, role: "owner" };
  expect(canDeleteInWeb(withCard(deploy(3)), me, null)).toBe(false);
  expect(canEditInWeb(withCard(deploy(3), { authorType: "user", authorId: USER }), USER)).toBe(false);
  const live = (surface: MessageSurface) => hasLiveCard(withCard(surface), Date.now());
  expect(live(deploy(3))).toBe(true);
  expect(live(deploy(3, { consumed: ["stop"] }))).toBe(false);
  expect(live(deploy(3, { consumed: ["stop"], reusable: true }))).toBe(true);
  expect(live(deploy(3, { expiresAt: "2020-01-01T00:00:00.000Z" }))).toBe(false);
  expect(live(card([column("ok"), ...button("ok", "열기", open("https://a.b"))]))).toBe(false);
});
