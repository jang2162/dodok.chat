import {
  CATALOG_ID,
  type Message,
  type MessageInteraction,
  MessageSurface,
  type StoredSurfaceComponent,
  SURFACE_POLICY_KEY,
} from "@dodok/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { resetClientState } from "@/app/session";
import { forgetChannels } from "@/features/channels/forget";
import { emptyTimeline, type Timeline, upsert } from "@/features/messages/timeline";
import { useWireStatus } from "@/realtime/wire";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { AGENT, CH, CH2, msg, uid, USER } from "../../../test/fixtures";
import { authorsClient, ME_USER, OWNER_PERSON, renderWithClient } from "../../../test/messages";
import { dropDraftsOf, PAGE_ID } from "./drafts";
import { withholdCached } from "./sent";
import { CHANGED_TEXT, Surface, TOO_LONG_TEXT } from "./Surface";
import { withOffset } from "./useForm";

let fake: FakeSocket | undefined;
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: fake?.wire, subscriptions: undefined }),
}));

const MIA = uid(77);
const path = (p: string) => ({ "@path": p });
const check = (name: string, p: string, args: object = {}) => ({
  condition: { "@call": name, args: { value: path(p), ...args } },
  message: `${name[0]?.toUpperCase()}${name.slice(1)} check failed`,
});
const ROOMS = [
  { label: "A룸", value: "a" },
  { label: "B룸", value: "b" },
];
const title = (over: object = {}) => ({
  id: "title",
  component: "TextField",
  label: "제목",
  value: path("/f/title"),
  "@checks": [check("required", "/f/title")],
  ...over,
});
const room = (over: object = {}) => ({
  id: "room",
  component: "ChoicePicker",
  label: "회의실",
  options: ROOMS,
  value: path("/f/room"),
  "@checks": [check("required", "/f/room")],
  ...over,
});
const people = (over: object = {}) => ({
  id: "people",
  component: "TextField",
  label: "인원",
  variant: "number",
  value: path("/f/people"),
  "@checks": [check("numeric", "/f/people", { min: 1, max: 12 })],
  ...over,
});
const button = (id: string, label: unknown, context?: object): StoredSurfaceComponent[] => [
  {
    id,
    component: "Button",
    child: `${id}_t`,
    action: { event: { name: id, ...(context ? { context } : {}) } },
  },
  { id: `${id}_t`, component: "Text", text: label },
];
type Over = Partial<Omit<MessageSurface, "message">> & {
  data?: object;
  allowedUsers?: string[];
  id?: string;
};
function form(
  inputs: StoredSurfaceComponent[],
  { data = {}, allowedUsers, id = "srf_1", ...rest }: Over = {},
  buttons = [...button("send", "예약", { form: path("/f") }), ...button("cancel", "취소")],
): MessageSurface {
  const children = [...inputs, ...buttons].filter((c) => !c.id.endsWith("_t")).map((c) => c.id);
  return MessageSurface.parse({
    message: {
      version: "1.0",
      createSurface: {
        surfaceId: id,
        catalogId: CATALOG_ID,
        metadata: {
          extensions: {
            [SURFACE_POLICY_KEY]: {
              ttlMs: 60_000,
              reusable: false,
              ...(allowedUsers ? { allowedUsers } : {}),
            },
          },
        },
        dataModel: data,
        components: [{ id: "root", component: "Column", children }, ...inputs, ...buttons],
      },
    },
    revision: 1,
    componentsRevision: 1,
    expiresAt: "2999-01-01T00:00:00.000Z",
    consumed: [],
    ...rest,
  });
}
const book = (over: Over = {}) => form([title(), room(), people()], over);
const cardMessage = (surface: MessageSurface, over: Partial<Message> = {}) =>
  msg(1, { authorType: "agent", authorId: AGENT, surface, ...over });
const show = (surface: MessageSurface, over: Partial<Message> = {}) => (
  <Surface message={cardMessage(surface, over)} surface={surface} />
);
const client = () =>
  authorsClient(undefined, [
    OWNER_PERSON,
    { ...OWNER_PERSON, id: MIA, handle: "mia", displayName: "미아", role: "member" },
  ]);
const render = (surface: MessageSurface, over: Partial<Message> = {}, qc = client()) =>
  renderWithClient(show(surface, over), qc);
const sent = (userId: string, values: object, n = 1): MessageInteraction => ({
  id: uid(900 + n),
  componentId: "srf_1",
  userId,
  itemId: "send",
  values: { name: "send", context: {}, ...values },
  createdAt: `2027-01-01T00:00:0${n}.000Z`,
});
const FIELDS = [
  { id: "title", label: "제목", text: "보낸 제목" },
  { id: "room", label: "회의실", text: "B룸", value: ["b"] },
];
const spent = { consumed: ["send", "cancel"] };
const send = () => screen.getByRole("button", { name: "예약" });
const titleBox = () => screen.getByRole<HTMLInputElement>("textbox", { name: /제목/ });
const stored = () =>
  Object.entries(sessionStorage).filter(([k]) => k.startsWith("dodok.form.")) as [string, string][];
const fill = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.type(titleBox(), "계획 회의");
  await user.click(screen.getByRole("radio", { name: "B룸" }));
  await user.type(screen.getByRole("textbox", { name: /인원/ }), "6");
};

beforeEach(() => {
  fake = createFakeSocket();
  useWireStatus.getState().setStatus("connected");
  sessionStorage.clear();
  // 시험의 DOM 에는 스크롤이 없다
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("채우고 보내기", () => {
  it("처음에는 오류가 없고, 버튼이 꺼진 까닭과 가야 할 칸을 알린다", async () => {
    const user = userEvent.setup();
    render(book());
    expect(titleBox()).not.toHaveAttribute("aria-invalid", "true");
    expect(send()).toHaveAttribute("aria-disabled", "true");
    expect(send()).toHaveAccessibleDescription("확인할 항목: 제목, 회의실");
    expect(screen.getByRole("button", { name: "취소" })).not.toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("button", { name: "제목" }));
    expect(titleBox()).toHaveFocus();
    expect(titleBox()).toHaveAttribute("aria-invalid", "true");
    expect(titleBox()).toHaveAccessibleDescription(/입력하세요\./);
  });

  it("칸을 떠난 뒤에 오류를 보이고, 맞게 고치면 그 자리에서 지운다", async () => {
    const user = userEvent.setup();
    render(book());
    const box = screen.getByRole("textbox", { name: /인원/ });
    await user.type(box, "20");
    expect(screen.queryByText("1에서 12 사이의 숫자를 입력하세요.")).toBeNull();
    await user.tab();
    expect(screen.getByText("1에서 12 사이의 숫자를 입력하세요.")).toBeInTheDocument();
    await user.type(box, "{Backspace}{Backspace}2");
    expect(screen.queryByText("1에서 12 사이의 숫자를 입력하세요.")).toBeNull();
  });

  it("남은 필수가 넷 이상이면 수만 적는다", () => {
    const four = ["a", "b", "c", "d"].map((id) =>
      title({ id, value: path(`/f/${id}`), "@checks": [check("required", `/f/${id}`)] }),
    );
    render(form(four));
    expect(send()).toHaveAccessibleDescription("필수 항목 4개를 입력하세요.");
  });

  it("쓴 값과 그 값을 얹은 동작을 보내고, 보낸 뒤에는 초안을 지운다", async () => {
    const user = userEvent.setup();
    fake!.onAck("surface.action", () => ({ ok: true, data: { interactionId: uid(901) } }));
    render(book({ data: { f: { note: "카드의 값" } } }));
    await fill(user);
    expect(stored()).toHaveLength(1);
    await user.click(send());
    const inputs = { title: "계획 회의", room: ["b"], people: "6" };
    expect(fake!.sent.at(-1)).toEqual({
      event: "surface.action",
      payload: {
        messageId: msg(1).id,
        surfaceId: "srf_1",
        sourceComponentId: "send",
        componentsRevision: 1,
        inputs,
        seenContext: { form: { note: "카드의 값", ...inputs } },
        seenTexts: ["예약"],
      },
    });
    await waitFor(() => expect(stored()).toEqual([]));
  });

  it("「취소」 를 눌러도 쓰다 만 글이 나가지 않는다", async () => {
    const user = userEvent.setup();
    fake!.onAck("surface.action", () => ({ ok: true, data: { interactionId: uid(901) } }));
    render(book());
    await user.type(titleBox(), "쓰다 만 글");
    await user.click(screen.getByRole("button", { name: "취소" }));
    expect(JSON.stringify(fake!.sent)).not.toContain("쓰다 만 글");
    expect(fake!.sent.at(-1)?.payload).toMatchObject({ sourceComponentId: "cancel", inputs: {} });
  });

  it("서버가 거절하거나 연결이 끊겨도 쓴 것이 남고, 끊긴 동안에도 쓸 수 있다", async () => {
    const user = userEvent.setup();
    fake!.onAck("surface.action", () => ({ ok: false, error: { code: "CONFLICT", message: "x" } }));
    render(book());
    await fill(user);
    await user.click(send());
    expect(await screen.findByText("내용이 바뀌었습니다. 다시 확인하세요")).toBeInTheDocument();
    expect(titleBox()).toHaveValue("계획 회의");
    act(() => useWireStatus.getState().setStatus("reconnecting"));
    await user.type(titleBox(), "!");
    expect(titleBox()).toHaveValue("계획 회의!");
    expect(send()).toHaveAttribute("aria-disabled", "true");
  });

  it("버튼의 글이 칸에 연결돼 있으면 쓰는 대로 바뀐다", async () => {
    const user = userEvent.setup();
    render(form([people()], {}, button("pay", path("/f/people"), { n: path("/f/people") })));
    await user.type(screen.getByRole("textbox", { name: "인원" }), "7");
    expect(screen.getByRole("button", { name: "7" })).toBeInTheDocument();
  });

  it("보내는 값이 상한을 넘으면 미리 막는다", () => {
    const long = title({ variant: "longText", "@checks": [] });
    render(form([long, title({ id: "b", value: path("/f/b"), variant: "longText", "@checks": [] })]));
    const boxes = screen.getAllByRole("textbox");
    for (const box of boxes) fireEvent.change(box, { target: { value: "가".repeat(1900) } });
    expect(send()).toHaveAccessibleDescription(expect.stringContaining(TOO_LONG_TEXT));
  });

  it("선택지가 일곱 개부터는 목록으로 접는다", () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ label: `방 ${i}`, value: `r${i}` }));
    render(form([room({ options: many })]));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByRole("button", { name: /회의실/, expanded: false })).toBeInTheDocument();
  });

  it("날짜와 시각을 모두 고를 때까지 보낼 수 없고, 처음 값에는 이 브라우저의 시간대를 붙인다", () => {
    const when = {
      id: "when",
      component: "DateTimeInput",
      label: "시작",
      value: path("/f/when"),
      enableDate: true,
      enableTime: true,
    };
    const { rerender } = render(form([when], { data: { f: { when: "2027-01-05T14:00" } } }));
    expect(screen.getByRole("group", { name: "시작 날짜" })).toHaveTextContent("01/05/2027");
    expect(send()).not.toHaveAttribute("aria-disabled", "true");
    expect(withOffset("2027-01-05T14:00")).toMatch(/^2027-01-05T14:00[+-]\d\d:\d\d$/);
    rerender(show(form([when], { data: { f: { when: "2027-02-06T09:30" } }, revision: 2 })));
    expect(screen.getByRole("group", { name: "시작 날짜" })).toHaveTextContent("02/06/2027");
  });
});

describe("쓰는 동안 에이전트가 고쳤을 때", () => {
  it("손댄 칸은 내 값이 남고 손대지 않은 칸은 새 값이 되며, 바뀐 것을 알린다", async () => {
    const user = userEvent.setup();
    const { rerender } = render(book());
    await user.type(titleBox(), "내 제목");
    const box = titleBox();
    rerender(show(book({ data: { f: { title: "에이전트의 제목", people: "3" } }, revision: 2 })));
    expect(titleBox()).toBe(box);
    expect(box).toHaveFocus();
    expect(box).toHaveValue("내 제목");
    expect(screen.getByRole("textbox", { name: /인원/ })).toHaveValue("3");
    expect(screen.getByText(CHANGED_TEXT)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "닫기" }));
    expect(screen.queryByText(CHANGED_TEXT)).toBeNull();
  });

  it("칸과 상관없는 값이 바뀌거나, 손댄 것이 없으면 알리지 않는다", async () => {
    const user = userEvent.setup();
    const { rerender } = render(book({ data: { done: 1 } }));
    rerender(show(book({ data: { done: 1, f: { people: "3" } }, revision: 2 })));
    expect(screen.queryByText(CHANGED_TEXT)).toBeNull();
    await user.type(titleBox(), "내 제목");
    rerender(show(book({ data: { done: 2, f: { people: "3" } }, revision: 3 })));
    expect(screen.queryByText(CHANGED_TEXT)).toBeNull();
  });

  it("고른 선택지가 없어지면 풀고, 무엇이 없어졌는지 그 칸에 알린다", async () => {
    const user = userEvent.setup();
    const { rerender } = render(book());
    await fill(user);
    rerender(
      show(form([title(), room({ options: [ROOMS[0]] }), people()], { revision: 2, componentsRevision: 2 })),
    );
    expect(screen.getByText("선택한 ‘B룸’ 항목이 없어졌습니다. 다시 선택하세요.")).toBeInTheDocument();
    expect(send()).toHaveAccessibleDescription("확인할 항목: 회의실");
    await user.click(screen.getByRole("radio", { name: "A룸" }));
    expect(screen.queryByText(/없어졌습니다/)).toBeNull();
    expect(titleBox()).toHaveValue("계획 회의");
  });

  it("한글을 조합하는 중에 고쳐져도 칸이 그대로이고 조합한 글이 남는다", () => {
    const { rerender } = render(book());
    const box = titleBox();
    act(() => box.focus());
    fireEvent.compositionStart(box);
    fireEvent.input(box, { target: { value: "하" }, isComposing: true });
    rerender(show(book({ data: { f: { title: "에이전트", people: "3" } }, revision: 2 })));
    fireEvent.input(box, { target: { value: "한" }, isComposing: true });
    fireEvent.compositionEnd(box, { data: "한" });
    expect(titleBox()).toBe(box);
    expect(box).toHaveFocus();
    expect(box).toHaveValue("한");
  });
});

describe("보낸 뒤", () => {
  it("칸과 버튼 대신 보낸 값의 표를 보인다. 값이 꾸밈이나 링크가 되지 않는다", () => {
    const evil = [{ id: "title", label: "제목", text: "**굵게** [가짜](https://x.example) @dev" }];
    const { container } = render(book(spent), { interactions: [sent(MIA, { fields: evil })] });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "예약" })).toBeNull();
    expect(container.querySelector("dl")).toHaveTextContent("제목**굵게** [가짜](https://x.example) @dev");
    expect(container.querySelector("a, strong")).toBeNull();
    expect(screen.getByRole("listitem")).toHaveTextContent("@mia · 예약");
  });

  it("칸과 버튼이 빠져 비어 버린 줄은 자리를 차지하지 않는다", () => {
    const all = book(spent);
    const { components } = all.message.createSurface;
    const root = components.find((c) => c.id === "root") as unknown as { children: string[] };
    const kids = root.children;
    root.children = [...kids.filter((id) => id !== "send"), "row"];
    components.push({
      id: "row",
      component: "Row",
      children: ["send"],
    } as unknown as (typeof components)[number]);
    render(all, { interactions: [sent(MIA, { fields: FIELDS })] });
    const card = screen.getByRole("group", { name: "카드" });
    expect(card).toHaveTextContent("보낸 제목");
    expect([...card.querySelectorAll("div")].filter((el) => el.childNodes.length === 0)).toEqual([]);
  });

  it("남이 먼저 보냈으면 내가 쓴 것은 보내지 않았다고 알리고 복사하게 한다", async () => {
    const user = userEvent.setup();
    const { rerender } = render(book());
    await user.type(titleBox(), "내 제목");
    await user.click(screen.getByRole("radio", { name: "B룸" }));
    rerender(show(book(spent), { interactions: [sent(MIA, { fields: FIELDS })] }));
    expect(
      screen.getByText(/미아 님이 먼저 보냈습니다\. 내가 쓴 내용은 보내지 않았습니다\./),
    ).toBeInTheDocument();
    expect(stored()).toEqual([]);
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(screen.getByRole("button", { name: "내가 쓴 내용 복사" }));
    expect(write).toHaveBeenCalledWith("제목: 내 제목\n회의실: B룸");
  });

  it("보낸 버튼이 없어지고 보낸 글(userMessage)도 없어도 기록과 「내용 삭제」 는 남는다", () => {
    const again = form(
      [title(), room(), people()],
      spent,
      button("again", "다시 예약", { form: path("/f") }),
    );
    render(again, { interactions: [sent(USER, { fields: FIELDS })] });
    expect(screen.getByRole("listitem")).toHaveTextContent("보냄 · 내용 삭제");
  });

  it("에이전트가 새 버튼을 내면 다시 열리고, 내가 보낸 값만 채운다", () => {
    const again = form(
      [title(), room(), people()],
      spent,
      button("again", "다시 예약", { form: path("/f") }),
    );
    const mine = render(again, { interactions: [sent(USER, { fields: FIELDS })] });
    expect(titleBox()).toHaveValue("보낸 제목");
    expect(screen.getByRole("radio", { name: "B룸" })).toBeChecked();
    mine.unmount();
    render(again, { interactions: [sent(MIA, { fields: FIELDS })] });
    expect(titleBox()).toHaveValue("");
  });

  it("삭제한 값과 가려 둔 값은 말로 알린다", () => {
    const { rerender } = render(book(spent), { interactions: [sent(MIA, { erased: true })] });
    expect(screen.getByText("보낸 내용을 삭제했습니다.")).toBeInTheDocument();
    act(() => useWireStatus.getState().setStatus("reconnecting"));
    rerender(show(book(spent), { interactions: [sent(MIA, { withheld: true })] }));
    expect(screen.getByText("연결되면 보낸 내용이 표시됩니다.")).toBeInTheDocument();
  });

  it("보낸 사람과 관리자에게만 「내용 삭제」 가 있고, 확인한 뒤 지운다", async () => {
    const user = userEvent.setup();
    const erased = cardMessage(book(spent), { interactions: [sent(MIA, { erased: true })] });
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(JSON.stringify({ message: erased })),
    );
    vi.stubGlobal("fetch", fetch);
    const member = client();
    member.setQueryData(qk.me, { ...ME_USER, role: "member" });
    const theirs = { interactions: [sent(MIA, { fields: FIELDS })] };
    const seen = render(book(spent), theirs, member);
    expect(screen.queryByRole("button", { name: "내용 삭제" })).toBeNull();
    seen.unmount();
    render(book(spent), theirs);
    await user.click(screen.getByRole("button", { name: "내용 삭제" }));
    expect(fetch).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const [url, init] = fetch.mock.calls[0]!;
    expect([String(url), init?.method]).toEqual([
      expect.stringMatching(new RegExp(`/messages/${msg(1).id}/interactions/${uid(901)}$`)),
      "DELETE",
    ]);
  });
});

describe("보낼 수 없는 사람과 만료", () => {
  it("누가 보낼 수 있는지 적고 칸을 잠근다", () => {
    render(book({ allowedUsers: [MIA] }));
    expect(titleBox()).toBeDisabled();
    expect(send()).toHaveAccessibleDescription(/미아 님만 보낼 수 있습니다/);
    expect(screen.queryByText(/이 채널에 표시됩니다/)).toBeNull();
  });

  it("쓰는 중에 만료되면 초안을 지우고 복사하게 한다", async () => {
    const user = userEvent.setup();
    const { rerender } = render(book());
    await user.type(titleBox(), "내 제목");
    rerender(show(book({ expiresAt: "2020-01-01T00:00:00.000Z" })));
    expect(await screen.findByText(/만료되어 보낼 수 없습니다/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "내가 쓴 내용 복사" })).toBeInTheDocument();
    expect(titleBox()).toHaveValue("내 제목");
    expect(stored()).toEqual([]);
  });
});

describe("쓰던 값", () => {
  /** 다른 페이지가 적은 것처럼 — 새로고침 */
  const reload = () => {
    for (const [k, v] of stored()) sessionStorage.setItem(k, v.replace(PAGE_ID, "앞의 페이지"));
  };

  it("세션을 오가면 말없이, 새로고침하면 알리며 되살린다. 비울 수 있다", async () => {
    const user = userEvent.setup();
    const first = render(book());
    await fill(user);
    first.unmount();
    const back = render(book());
    expect(titleBox()).toHaveValue("계획 회의");
    expect(screen.queryByText("입력하던 내용을 불러왔습니다.")).toBeNull();
    back.unmount();
    reload();
    render(book());
    expect(screen.getByText("입력하던 내용을 불러왔습니다.")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "B룸" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "비우기" }));
    expect(titleBox()).toHaveValue("");
    expect(stored()).toEqual([]);
  });

  it("떠나 있는 사이 고쳐졌으면 돌아왔을 때 알린다", async () => {
    const user = userEvent.setup();
    const first = render(book());
    await user.type(titleBox(), "내 제목");
    first.unmount();
    render(book({ data: { f: { people: "3" } }, revision: 2 }));
    expect(screen.getByText(CHANGED_TEXT)).toBeInTheDocument();
  });

  it("열쇠에 워크스페이스와 사람이 들어 있어, 다른 사람에게 보이지 않는다", async () => {
    const user = userEvent.setup();
    const first = render(book());
    await user.type(titleBox(), "내 제목");
    first.unmount();
    expect(stored()[0]?.[0]).toBe(`dodok.form.${ME_USER.workspaceId}.${USER}.srf_1`);
    for (const other of [
      { ...ME_USER, user: { ...ME_USER.user, id: MIA } },
      { ...ME_USER, workspaceId: uid(5) },
    ]) {
      const qc = client();
      qc.setQueryData(qk.me, other);
      const seen = render(book(), {}, qc);
      expect(titleBox()).toHaveValue("");
      seen.unmount();
    }
  });

  it("비밀을 묻는 칸과 비밀처럼 보이는 값은 저장소에 적지 않고 경고한다. 보내기 전에 한 번 더 묻는다", async () => {
    const user = userEvent.setup();
    const secret = title({ id: "tok", label: "배포 토큰", value: path("/f/tok"), "@checks": [] });
    fake!.onAck("surface.action", () => ({ ok: true, data: { interactionId: uid(901) } }));
    render(form([title({ "@checks": [] }), secret, people()]));
    expect(screen.getAllByText(/비밀번호나 토큰은 적지 마세요/)).toHaveLength(1);
    await user.type(screen.getByRole("textbox", { name: "배포 토큰" }), "hunter2");
    const key = `ghp_${"a".repeat(36)}`;
    await user.type(titleBox(), key);
    await user.type(screen.getByRole("textbox", { name: "인원" }), "6");
    expect(screen.getAllByText(/비밀번호나 토큰은 적지 마세요/)).toHaveLength(2);
    const kept = JSON.stringify(stored());
    expect(kept).toContain('\\"6\\"');
    expect(kept).not.toMatch(/hunter2|ghp_/);
    await user.click(send());
    expect(fake!.sent).toEqual([]);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "보내기" }));
    await waitFor(() => expect(fake!.sent).toHaveLength(1));
  });

  it("로그아웃과 401 은 모두, 볼 수 없게 된 채널은 그 채널의 것만 지운다", async () => {
    const user = userEvent.setup();
    const first = render(book());
    await user.type(titleBox(), "가");
    first.unmount();
    const other = render(book({ id: "srf_2" }), { channelId: CH2 });
    await user.type(titleBox(), "나");
    other.unmount();
    expect(stored()).toHaveLength(2);
    forgetChannels(client(), [CH2]);
    expect(stored().map(([k]) => k)).toEqual([expect.stringContaining("srf_1")]);
    resetClientState(client());
    expect(stored()).toEqual([]);
  });

  it("카드가 사라지면(에이전트가 없앰) 초안도 지운다", async () => {
    const user = userEvent.setup();
    const { rerender } = render(book());
    await user.type(titleBox(), "내 제목");
    rerender(show(form([], { revision: 2, componentsRevision: 2 }, button("ok", "확인"))));
    expect(stored()).toEqual([]);
  });
});

describe("보고 있지 않은 카드의 초안", () => {
  const draft = async (over: Over = {}) => {
    const user = userEvent.setup();
    const seen = render(book(over));
    await user.type(titleBox(), "내 제목");
    seen.unmount();
    expect(stored()).toHaveLength(1);
  };

  it("그 글에서 카드가 없어지면 지운다", async () => {
    await draft();
    dropDraftsOf("다른 글");
    expect(stored()).toHaveLength(1);
    dropDraftsOf(msg(1).id);
    expect(stored()).toEqual([]);
  });

  it("만료되면 화면에 없어도 지운다", async () => {
    await draft({ expiresAt: new Date(Date.now() + 1500).toISOString() });
    await waitFor(() => expect(stored()).toEqual([]), { timeout: 4000 });
  });
});

describe("이 탭의 메모리에 남은 보낸 값", () => {
  const cached = () => {
    const qc = client();
    const m = cardMessage(book(spent), { interactions: [sent(MIA, { fields: FIELDS })] });
    qc.setQueryData<Timeline>(qk.timeline(CH, CH), upsert(emptyTimeline(), m));
    qc.setQueryData<Timeline>(qk.thread(CH, CH, m.id), upsert(emptyTimeline(), m));
    qc.setQueryData<Timeline>(qk.timeline(CH2, CH2), upsert(emptyTimeline(), { ...m, channelId: CH2 }));
    const text = (key: readonly unknown[]) => JSON.stringify(qc.getQueryData(key));
    return { qc, m, text };
  };

  it("떠난 채널의 것은 타임라인과 스레드 모두에서 가린다", () => {
    const { qc, m, text } = cached();
    withholdCached(qc, CH);
    expect(text(qk.timeline(CH, CH))).not.toContain("보낸 제목");
    expect(text(qk.thread(CH, CH, m.id))).not.toContain("보낸 제목");
    expect(text(qk.timeline(CH2, CH2))).toContain("보낸 제목");
    withholdCached(qc);
    expect(text(qk.timeline(CH2, CH2))).not.toContain("보낸 제목");
  });

  it("가려 둔 카드가 보이면 그 글을 다시 받아 채운다. 그사이 삭제됐으면 옛 값은 한 번도 보이지 않는다", async () => {
    const { qc, m } = cached();
    withholdCached(qc);
    const fresh = { ...m, interactions: [sent(MIA, { erased: true })] };
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(JSON.stringify({ message: fresh })),
    );
    vi.stubGlobal("fetch", fetch);
    const held = qc.getQueryData<Timeline>(qk.timeline(CH, CH))!.items[0]!;
    render(held.surface!, { interactions: held.interactions }, qc);
    expect(document.body).not.toHaveTextContent("보낸 제목");
    expect(screen.getByText("보낸 내용을 불러오는 중입니다.")).toBeInTheDocument();
    await waitFor(() =>
      expect(JSON.stringify(qc.getQueryData(qk.timeline(CH, CH)))).toContain('"erased":true'),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
