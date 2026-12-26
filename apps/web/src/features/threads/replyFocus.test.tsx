import type { Message } from "@dodok/shared";
import type { Editor } from "@tiptap/core";
import { act, createEvent, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { emptyTimeline } from "@/features/messages/timeline";
import { setChannelSeq } from "@/realtime/timelineCache";
import { useWireStatus } from "@/realtime/wire";
import { flushEditorFrames } from "../../../test/composerHarness";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { AGENT, CH, msg } from "../../../test/fixtures";
import { stubMedia } from "../../../test/media";
import { stubScrollLayout } from "../../../test/scrollLayout";
import { conversationOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";

/**
 * 「스레드에서 답하기」 는 쓰려고 누르는 것이라 답글 칸이 초점을 받는다. 옮기지 않으면 Safari 에서는 이어 친 글이 쓰던 채널
 * 작성기로 들어가 Enter 에 채널로 나간다. 읽으려고 여는 길(칩·주소)은 답글 칸에 초점을 주지 않는다
 */
const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

const ROOT = msg(1, { bodyMd: "첫째 글" });
const OTHER = msg(2, { bodyMd: "둘째 글" });
const summary = { count: 2, lastAt: ROOT.createdAt, agentIds: [AGENT] };

let fake: FakeSocket;
let restore: Array<() => void>;
/** 스레드 REST 의 답 — 시험이 늦춘다 */
let threadGate: Promise<void>;
let closed: boolean;
beforeEach(() => {
  restore = [stubEditorDom(), stubScrollLayout({ width: 800, height: 600 })];
  fake = createFakeSocket();
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  threadGate = Promise.resolve();
  closed = false;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return json(200, ME);
      if (closed && url === `/api/v1/orgs/default/conversations/${CH}`)
        return json(200, {
          conversation: conversationOf(CH, { id: CH, closedAt: ROOT.createdAt, closedBy: "other" }),
        });
      const root = [ROOT, OTHER].find((m) => url.includes(`/conversations/${CH}/threads/${m.id}/`));
      if (root) {
        await threadGate;
        return json(200, { root, messages: [root], hasMore: false });
      }
      return shellGet(input, init) ?? json(404, {});
    }),
  );
});
afterEach(async () => {
  await flushEditorFrames();
  for (const fn of restore) fn();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

function open(items: Message[] = [ROOT, OTHER], path = "") {
  const qc = createQueryClient(() => {});
  qc.setQueryData(qk.timeline(CH, CH), { ...emptyTimeline(), items, lastSeq: 3 });
  setChannelSeq(qc, CH, 3);
  return renderRoute(`/c/${CH}/s/${CH}${path}`, qc);
}
const row = async (text: string) => {
  const list = await screen.findByRole("region", { name: "메시지" });
  const el = (await within(list).findByText(text)).closest("article");
  if (!el) throw new Error("행이 없다");
  return within(el);
};
const replyLink = async (text: string) => (await row(text)).findByRole("link", { name: "스레드에서 답하기" });
const replyBox = () => screen.findByRole("textbox", { name: "스레드 답글 입력" });
const mainBox = () => screen.findByRole("textbox", { name: "메시지 입력" });
const editorOf = (box: HTMLElement) => (box as unknown as { editor: Editor }).editor;

describe("「스레드에서 답하기」 의 초점", () => {
  it("누르면 답글 칸이 초점을 받는다 — 채널 작성기에서 쓰던 중이어도", async () => {
    open();
    const main = await mainBox();
    act(() => main.focus());
    act(() => document.getSelection()?.collapse(main.querySelector("p"), 0));
    // fireEvent 는 초점을 옮기지 않는다
    fireEvent.click(await replyLink("첫째 글"));
    expect(main).not.toHaveFocus();
    // Safari 는 초점이 떠나도 선택이 남은 편집기에 글자를 넣는다
    expect(main.contains(document.getSelection()?.anchorNode ?? null)).toBe(false);
    await waitFor(async () => expect(await replyBox()).toHaveFocus());
  });

  it("키보드(Enter)로 열어도 답글 칸이 초점을 받는다", async () => {
    open();
    const link = await replyLink("첫째 글");
    act(() => link.focus());
    await userEvent.keyboard("{Enter}");
    await waitFor(async () => expect(await replyBox()).toHaveFocus());
  });

  it("이미 열린 스레드를 다시 누르면 답글 칸으로 돌아온다 — 쓰던 글은 그대로", async () => {
    open();
    fireEvent.click(await replyLink("첫째 글"));
    const box = await replyBox();
    await waitFor(() => expect(box).toHaveFocus());
    act(() => void editorOf(box).commands.insertContent("쓰던 글"));
    const main = await mainBox();
    act(() => main.focus());
    fireEvent.click(await replyLink("첫째 글"));
    await waitFor(() => expect(box).toHaveFocus());
    expect(editorOf(box).getText()).toBe("쓰던 글");
  });

  it("다른 스레드로 옮기면 그 스레드의 답글 칸, 돌아오면 남은 초안의 끝에 커서", async () => {
    const { router } = open();
    fireEvent.click(await replyLink("첫째 글"));
    const first = await replyBox();
    await waitFor(() => expect(first).toHaveFocus());
    act(() => void editorOf(first).commands.insertContent("첫째 답글"));

    fireEvent.click(await replyLink("둘째 글"));
    await waitFor(() => expect(router.state.location.pathname).toContain(OTHER.id));
    await waitFor(() => expect(first.isConnected).toBe(false));
    const second = await replyBox();
    await waitFor(() => expect(second).toHaveFocus());
    expect(editorOf(second).getText()).toBe("");

    fireEvent.click(await replyLink("첫째 글"));
    await waitFor(() => expect(second.isConnected).toBe(false));
    const again = await replyBox();
    await waitFor(() => expect(again).toHaveFocus());
    act(() => void editorOf(again).commands.insertContent(" 이어서"));
    expect(editorOf(again).getText()).toBe("첫째 답글 이어서");
  });

  it("스레드를 불러오는 동안 이미 답글 칸이 초점을 받고, 친 글이 불러온 뒤에도 남는다. 그동안은 보내지 않는다", async () => {
    let release = () => {};
    threadGate = new Promise((r) => (release = r));
    open();
    fireEvent.click(await replyLink("첫째 글"));
    const box = await replyBox();
    await waitFor(() => expect(box).toHaveFocus());
    expect(screen.getByText("불러오는 중…")).toBeInTheDocument();
    act(() => void editorOf(box).commands.insertContent("먼저 친 글"));
    const enter = createEvent.keyDown(box, { key: "Enter" });
    fireEvent(box, enter);
    expect(editorOf(box).getText()).toBe("먼저 친 글");

    await act(async () => release());
    await waitFor(() => expect(screen.queryByText("불러오는 중…")).toBeNull());
    expect(await replyBox()).toBe(box);
    expect(box).toHaveFocus();
    expect(editorOf(box).getText()).toBe("먼저 친 글");
    expect(editorOf(await mainBox()).getText()).toBe("");
  });

  it("좁은 화면의 시트에서도 답글 칸이 초점을 받는다", async () => {
    stubMedia(true);
    open();
    // 좁은 화면에서는 글 메뉴에 있다
    const more = await (await row("첫째 글")).findByRole("button", { name: "더 보기" });
    act(() => more.focus());
    await userEvent.keyboard("{Enter}");
    await userEvent.click(await screen.findByRole("menuitem", { name: "스레드에서 답하기" }));
    await screen.findByRole("dialog");
    await waitFor(async () => expect(await replyBox()).toHaveFocus());
  });

  it("⌘ 누름(새 탭)은 이 화면의 초점을 건드리지 않는다", async () => {
    open();
    const main = await mainBox();
    act(() => main.focus());
    const link = await replyLink("첫째 글");
    fireEvent.click(link, { metaKey: true });
    expect(main).toHaveFocus();
  });

  it("열리기 전에 다른 입력 칸으로 옮겨 쓰고 있으면 초점을 뺏지 않는다", async () => {
    open();
    const link = await replyLink("첫째 글");
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    fireEvent.click(link);
    elsewhere.focus();
    await replyBox();
    await flushEditorFrames();
    expect(elsewhere).toHaveFocus();
    elsewhere.remove();
  });
});

describe("읽으려고 여는 길", () => {
  it("칩은 답글 칸에 초점을 주지 않는다 — 쓰던 채널 작성기에 남기지도 않는다", async () => {
    open([{ ...ROOT, threadSummary: summary }]);
    const main = await mainBox();
    act(() => main.focus());
    const chip = await (await row("첫째 글")).findByRole("link", { name: /답글 2개/ });
    fireEvent.click(chip);
    const box = await replyBox();
    await flushEditorFrames();
    expect(box).not.toHaveFocus();
    expect(main).not.toHaveFocus();
  });

  it("주소로 연 스레드는 초점을 옮기지 않는다", async () => {
    open([ROOT], `/t/${ROOT.id}`);
    const box = await replyBox();
    await flushEditorFrames();
    expect(box).not.toHaveFocus();
  });

  it("닫힌 세션에서 누른 것은 남지 않는다 — 나중에 열린 답글 칸이 뒤늦게 초점을 가져가지 않는다", async () => {
    closed = true;
    const { queryClient } = open();
    fireEvent.click(await replyLink("첫째 글"));
    const panel = await screen.findByTestId("thread-panel");
    await within(panel).findByTestId("conversation-closed");
    expect(within(panel).queryByRole("textbox")).toBeNull();

    act(() => void queryClient.setQueryData(qk.conversation(CH), conversationOf(CH, { id: CH })));
    const box = await within(panel).findByRole("textbox", { name: "스레드 답글 입력" });
    await flushEditorFrames();
    expect(box).not.toHaveFocus();
  });
});
