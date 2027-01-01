import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { toast } from "@/ui/toast";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { useWireStatus } from "@/realtime/wire";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { FakeXhr, stubObjectUrls } from "../../../test/fakeXhr";
import { stubMedia } from "../../../test/media";
import { qk } from "@/api/queries";
import { resetClientState } from "@/app/session";
import { agentSettingsKeys } from "@/features/conversations/agentSettings";
import { invitedAgentKeys, useNewSessionInvites } from "@/features/conversations/invitedAgents";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { AGENT, CH, CH2, uid, USER } from "../../../test/fixtures";
import { Composer } from "./Composer";
import { draftsOf } from "./drafts";
import { mentionedAgentIds } from "./mentionedAgents";
import { PICKER_LABEL } from "./MentionPicker";
import {
  confirmed,
  DEV,
  doc,
  FIN,
  ME,
  memberOf,
  flushEditorFrames,
  mention,
  p,
  renderComposer,
  setDoc,
  t,
} from "../../../test/composerHarness";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

let fake: FakeSocket;
let restoreDom: () => void;
let toastInfo: MockInstance<typeof toast.info>;

beforeEach(() => {
  restoreDom = stubEditorDom();
  fake = createFakeSocket();
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  toastInfo = vi.spyOn(toast, "info");
});
afterEach(async () => {
  await flushEditorFrames();
  restoreDom();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

it("(a) Enter → message.send 의 bodyMd 는 토큰 본문, 보낸 뒤 비운다", async () => {
  fake.onAck("message.send", confirmed);
  const { box, editor } = renderComposer();
  setDoc(editor, doc(p(mention(`a:${AGENT}`, "dev"), t(" 안녕"))));
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toEqual([
    { channelId: CH, conversationId: CH, clientMsgId: expect.any(String), bodyMd: `<@a:${AGENT}> 안녕` },
  ]);
  await waitFor(() => expect(editor.isEmpty).toBe(true));
});

it("보내기 버튼도 같은 전송, 비었으면 비활성·공백만이면 보내지 않는다", async () => {
  fake.onAck("message.send", confirmed);
  const { box, editor } = renderComposer();
  const button = screen.getByRole("button", { name: "보내기" });
  expect(button).toBeDisabled();
  setDoc(editor, doc(p(t("   "))));
  expect(button).toBeEnabled();
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toEqual([]);

  setDoc(editor, doc(p(t("버튼으로"))));
  await userEvent.click(button);
  expect(fake.sentOf("message.send")).toEqual([
    { channelId: CH, conversationId: CH, clientMsgId: expect.any(String), bodyMd: "버튼으로" },
  ]);
});

it("(b) 한글 조합 중(isComposing·keyCode 229) Enter 는 보내지도 줄을 나누지도 않는다", () => {
  fake.onAck("message.send", confirmed);
  const { box, editor } = renderComposer();
  setDoc(editor, doc(p(t("안녕하세"))));
  fireEvent.keyDown(box, { key: "Enter", isComposing: true });
  fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
  expect(fake.sentOf("message.send")).toEqual([]);
  expect(editor.getJSON()).toEqual(doc(p(t("안녕하세"))));
});

it("(c) Shift+Enter 는 보내지 않고 줄바꿈 — 코드 블록이면 코드 줄, 목록이면 새 항목", () => {
  fake.onAck("message.send", confirmed);
  const { box, editor } = renderComposer();
  setDoc(editor, doc(p(t("첫"))));
  fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
  expect(editor.getJSON()).toEqual(doc(p(t("첫"), { type: "hardBreak" })));

  setDoc(editor, doc({ type: "codeBlock", attrs: { language: null }, content: [t("a")] }), 2);
  fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
  expect(editor.getJSON().content?.[0]?.content).toEqual([t("a\n")]);

  setDoc(editor, doc({ type: "bulletList", content: [{ type: "listItem", content: [p(t("가"))] }] }), 4);
  fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
  expect(editor.getJSON().content?.[0]?.content).toHaveLength(2);
  expect(fake.sentOf("message.send")).toEqual([]);
});

it("목록·코드 블록 안에서도 Enter 는 전송(코어 keymap·목록보다 먼저)", () => {
  fake.onAck("message.send", confirmed);
  const { box, editor } = renderComposer();
  setDoc(editor, doc({ type: "bulletList", content: [{ type: "listItem", content: [p(t("가"))] }] }));
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toEqual([
    { channelId: CH, conversationId: CH, clientMsgId: expect.any(String), bodyMd: "- 가" },
  ]);
});

it("(d) wire 가 connected 가 아니면 전송 버튼 비활성 + 「연결되면 보낼 수 있습니다」, 입력은 받고 Enter 는 보내지 않는다", () => {
  fake.onAck("message.send", confirmed);
  useWireStatus.getState().setStatus("reconnecting");
  const { box, editor } = renderComposer();
  setDoc(editor, doc(p(t("나중에"))));
  const button = screen.getByRole("button", { name: "보내기" });
  expect(button).toBeDisabled();
  expect(button).toHaveAccessibleDescription("연결되면 보낼 수 있습니다");
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toEqual([]);
  expect(editor.getJSON()).toEqual(doc(p(t("나중에"))));

  act(() => useWireStatus.getState().setStatus("connected"));
  expect(screen.queryByText("연결되면 보낼 수 있습니다")).not.toBeInTheDocument();
  expect(button).toBeEnabled();
});

describe("(g) 붙여넣기·끌어 놓기 — 이미지 아닌 파일도 칩(칩 꼴은 Composer.attachments.test)", () => {
  const pdf = () => new File(["x"], "a.pdf", { type: "application/pdf" });
  const chips = () => screen.queryByRole("list", { name: "첨부할 파일" });
  // 칩은 곧바로 올린다 — 실제 XHR 이 나가지 않게
  let urls: ReturnType<typeof stubObjectUrls>;
  beforeEach(() => {
    FakeXhr.reset();
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    urls = stubObjectUrls();
  });
  afterEach(() => {
    urls.restore();
    vi.unstubAllGlobals();
  });

  it("이미지 아닌 파일만 온 붙여넣기 → 칩, 토스트 없음, 본문 변화 없음", () => {
    const { box, editor } = renderComposer();
    setDoc(editor, doc(p(t("그대로"))));
    fireEvent.paste(box, { clipboardData: { files: [pdf()], types: ["Files"], getData: () => "" } });
    expect(toastInfo).not.toHaveBeenCalled();
    expect(editor.getJSON()).toEqual(doc(p(t("그대로"))));
    expect(within(chips() as HTMLElement).getByText("a.pdf")).toBeInTheDocument();
  });

  it("글과 이미지 아닌 파일이 함께 오면 글도 들어가고 칩도 생긴다", () => {
    const { box, editor } = renderComposer();
    setDoc(editor, doc(p(t("앞 "))));
    const getData = (type: string) => (type === "text/plain" ? "붙인 글" : "");
    fireEvent.paste(box, { clipboardData: { files: [pdf()], types: ["text/plain", "Files"], getData } });
    expect(toastInfo).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("앞 붙인 글");
    expect(within(chips() as HTMLElement).getAllByRole("listitem")).toHaveLength(1);
  });

  it("이미지 아닌 파일 끌어 놓기 → 칩, 브라우저가 열지 않게 막는다", () => {
    const { box } = renderComposer();
    const dropped = fireEvent.drop(box, {
      dataTransfer: { files: [pdf()], types: ["Files"], getData: () => "" },
    });
    expect(dropped).toBe(false);
    expect(toastInfo).not.toHaveBeenCalled();
    expect(within(chips() as HTMLElement).getByText("a.pdf")).toBeInTheDocument();
  });
});

it("입력이 바뀌면 typing(3초 스로틀), 비우는 것(보낸 뒤 포함)은 알리지 않는다", () => {
  fake.onAck("message.send", confirmed);
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { box, editor } = renderComposer();
  act(() => editor.commands.insertContent("가"));
  act(() => editor.commands.insertContent("나"));
  expect(fake.sentOf("typing")).toEqual([{ channelId: CH, conversationId: CH }]);

  now += 3_000; // 스로틀 창 밖
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toHaveLength(1);
  expect(editor.isEmpty).toBe(true);
  expect(fake.sentOf("typing")).toHaveLength(1);

  act(() => editor.commands.insertContent("다"));
  expect(fake.sentOf("typing")).toHaveLength(2);
});

it("초안은 채널마다 — 옮겨 가면 비고, 돌아오면 되살아난다", () => {
  const { editor, rerender } = renderComposer(CH);
  setDoc(editor, doc(p(t("CH 초안"))));
  act(() => rerender(CH2));
  expect(editor.isEmpty).toBe(true);
  setDoc(editor, doc(p(t("CH2 초안"))));
  act(() => rerender(CH));
  expect(editor.getText()).toBe("CH 초안");
  act(() => rerender(CH2));
  expect(editor.getText()).toBe("CH2 초안");
});

it("로그아웃하면 초안을 버린다 — 그 뒤에 내려가는 작성기가 적어도 다음 사람에게 가지 않는다", () => {
  const { editor, qc } = renderComposer(CH);
  setDoc(editor, doc(p(t("앞사람 초안"))));
  act(() => resetClientState(qc));
  cleanup();
  expect([...draftsOf(qc).keys()]).toEqual([]);
});

describe("세션이 만료된 뒤", () => {
  /** 만료로 작성기가 내려간다 — 마지막 글은 비운 뒤에 내려가면서 적는다 */
  const expire = (text: string) => {
    const { editor, qc } = renderComposer(CH);
    setDoc(editor, doc(p(t(text))));
    act(() => resetClientState(qc, "expired"));
    // 401 은 겹쳐 온다
    act(() => resetClientState(qc, "expired"));
    cleanup();
  };
  /** 다시 로그인해 같은 채널을 연다 */
  const signInAs = (id: string) => renderComposer(CH, { ...ME, user: { ...ME.user, id } });
  afterEach(() => resetClientState(new QueryClient()));

  it("같은 사람이 다시 로그인하면 쓰던 글이 그대로 있다", () => {
    expire("쓰던 글");
    expect(signInAs(ME.user.id).editor.getText()).toBe("쓰던 글");
  });

  it("다른 사람이 로그인하면 보이지 않고, 뒤이어 그 사람이 돌아와도 없다", () => {
    expire("앞사람 글");
    expect(signInAs(uid(77)).editor.isEmpty).toBe(true);
    cleanup();
    expect(signInAs(ME.user.id).editor.isEmpty).toBe(true);
  });

  it("만료된 뒤 로그아웃하면 버린다", () => {
    expire("쓰던 글");
    resetClientState(new QueryClient());
    expect(signInAs(ME.user.id).editor.isEmpty).toBe(true);
  });
});

it("입력 상자 안 도구 줄 — 첨부·보내기 버튼과 입력이 한 상자에, 러너가 없으면 에이전트 칸 없음", () => {
  renderComposer();
  const toolbar = screen.getByTestId("composer-toolbar");
  expect(within(toolbar).getByRole("button", { name: "파일 첨부" })).toBeInTheDocument();
  expect(within(toolbar).getByRole("button", { name: "보내기" })).toBeInTheDocument();
  expect(screen.queryByTestId("agent-settings-bar")).toBeNull();
  // 입력과 도구 줄이 한 상자 안에
  const box = screen.getByRole("textbox", { name: "메시지 입력" });
  expect(toolbar.parentElement?.contains(box)).toBe(true);
});

describe("스레드 작성기의 「채널에도 보내기」(스레드 글 채널에도 보이기 설계)", () => {
  const ROOT = uid(500);
  function renderThreadComposer() {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    qc.setQueryData(qk.me, ME);
    qc.setQueryData(qk.people, [{ id: USER, handle: "owner", displayName: "주인", role: "owner" }]);
    qc.setQueryData(qk.agents, [DEV, FIN]);
    qc.setQueryData(qk.members(CH), [memberOf(DEV.id), memberOf(FIN.id)]);
    qc.setQueryData(invitedAgentKeys.of(CH), []);
    render(
      <QueryClientProvider client={qc}>
        <Composer channelId={CH} conversationId={CH} threadRootId={ROOT} />
      </QueryClientProvider>,
    );
    const box = screen.getByRole("textbox", { name: "스레드 답글 입력" });
    const editor = (box as unknown as { editor: Editor }).editor;
    return { box, editor };
  }
  const toggle = () => screen.getByRole("checkbox", { name: "채널에도 보내기" });
  const two = () => doc(p(mention(`a:${DEV.id}`, "dev"), t(" "), mention(`a:${FIN.id}`, "fin"), t(" 봐줘")));

  it("기본값: 서로 다른 에이전트 둘을 멘션하면 켜짐, 하나면 꺼짐", () => {
    const { editor } = renderThreadComposer();
    expect(toggle()).not.toBeChecked();
    setDoc(editor, two());
    expect(toggle()).toBeChecked();
    setDoc(editor, doc(p(mention(`a:${DEV.id}`, "dev"), t(" 봐줘"))));
    expect(toggle()).not.toBeChecked();
  });

  it("사람이 손대면 초안이 바뀌어도 그 값 — 보낼 때 그 값을 alsoInChannel 로 명시, 보낸 뒤 다시 자동", async () => {
    fake.onAck("message.send", confirmed);
    const { box, editor } = renderThreadComposer();
    setDoc(editor, two());
    await userEvent.click(toggle());
    expect(toggle()).not.toBeChecked();
    setDoc(editor, doc(p(mention(`a:${DEV.id}`, "dev"), t(" "), mention(`a:${FIN.id}`, "fin"), t(" 다시"))));
    expect(toggle()).not.toBeChecked();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(fake.sentOf("message.send")[0]).toMatchObject({ threadRootId: ROOT, alsoInChannel: false });
    await waitFor(() => expect(editor.isEmpty).toBe(true));

    setDoc(editor, two());
    expect(toggle()).toBeChecked();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(fake.sentOf("message.send")[1]).toMatchObject({ alsoInChannel: true });
    setDoc(editor, doc(p(t("혼잣말"))));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(fake.sentOf("message.send")[2]).toMatchObject({ alsoInChannel: false });
  });

  describe("손댄 선택은 초안과 함께", () => {
    const ROOT2 = uid(501);
    /** 스레드 자리 — `at` 은 작성기를 둔 채 옮기고(없으면 내린다), `reopen` 은 내렸다가 새로 띄운다 */
    function renderPlace(strict = false) {
      const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
      qc.setQueryData(qk.me, ME);
      qc.setQueryData(qk.people, [{ id: USER, handle: "owner", displayName: "주인", role: "owner" }]);
      qc.setQueryData(qk.agents, [DEV, FIN]);
      qc.setQueryData(qk.members(CH), [memberOf(DEV.id), memberOf(FIN.id)]);
      qc.setQueryData(invitedAgentKeys.of(CH), []);
      const ui = (root: string | undefined) => {
        const tree = (
          <QueryClientProvider client={qc}>
            {root !== undefined && <Composer channelId={CH} conversationId={CH} threadRootId={root} />}
          </QueryClientProvider>
        );
        return strict ? <StrictMode>{tree}</StrictMode> : tree;
      };
      const view = render(ui(ROOT));
      const at = (root: string | undefined) => act(() => view.rerender(ui(root)));
      const reopen = (root: string) => {
        at(undefined);
        at(root);
      };
      const box = () => screen.getByRole("textbox", { name: "스레드 답글 입력" });
      const editor = () => (box() as unknown as { editor: Editor }).editor;
      return { at, reopen, box, editor, qc };
    }

    it.each([false, true])(
      "끈 채 떠났다 오면 꺼진 그대로고, 그 값으로 나간다(StrictMode %s)",
      async (strict) => {
        fake.onAck("message.send", confirmed);
        const { reopen, box, editor } = renderPlace(strict);
        setDoc(editor(), two());
        await userEvent.click(toggle());
        expect(toggle()).not.toBeChecked();
        reopen(ROOT);
        expect(mentionedAgentIds(editor().getJSON()).size).toBe(2);
        expect(toggle()).not.toBeChecked();
        fireEvent.keyDown(box(), { key: "Enter" });
        expect(fake.sentOf("message.send")[0]).toMatchObject({ threadRootId: ROOT, alsoInChannel: false });
        // 보내면 선택도 지워진다 — 떠났다 와도 다음 글은 자동
        reopen(ROOT);
        setDoc(editor(), two());
        expect(toggle()).toBeChecked();
      },
    );

    it("켠 것도 남고, 손대지 않은 초안은 자동이다", async () => {
      const { reopen, editor } = renderPlace();
      setDoc(editor(), doc(p(t("혼잣말"))));
      await userEvent.click(toggle());
      reopen(ROOT);
      expect(toggle()).toBeChecked();
      reopen(ROOT2);
      setDoc(editor(), two());
      reopen(ROOT2);
      expect(toggle()).toBeChecked();
      setDoc(editor(), doc(p(t("혼잣말"))));
      expect(toggle()).not.toBeChecked();
    });

    it.each(["작성기를 둔 채", "작성기를 내렸다가"])("%s 스레드를 오가도 각자 것이 남는다", async (how) => {
      const { at, reopen, editor } = renderPlace();
      const move = how === "작성기를 둔 채" ? at : reopen;
      setDoc(editor(), two());
      await userEvent.click(toggle()); // 첫째는 끔
      move(ROOT2);
      expect(toggle()).not.toBeChecked();
      setDoc(editor(), doc(p(t("혼잣말"))));
      await userEvent.click(toggle()); // 둘째는 켬
      move(ROOT);
      expect(toggle()).not.toBeChecked();
      expect(mentionedAgentIds(editor().getJSON()).size).toBe(2);
      move(ROOT2);
      expect(toggle()).toBeChecked();
    });

    it("글을 다 지우고 떠나면 선택도 버린다", async () => {
      const { reopen, editor } = renderPlace();
      setDoc(editor(), two());
      await userEvent.click(toggle());
      act(() => {
        editor().commands.clearContent();
      });
      reopen(ROOT);
      setDoc(editor(), two());
      expect(toggle()).toBeChecked();
    });

    it("로그아웃하면 초안과 함께 버린다", async () => {
      const { at, editor, qc } = renderPlace();
      setDoc(editor(), two());
      await userEvent.click(toggle());
      act(() => resetClientState(qc));
      at(undefined);
      expect([...draftsOf(qc).keys()]).toEqual([]);
    });
  });

  it("세션 작성기에는 체크가 없다", () => {
    renderComposer();
    expect(screen.queryByRole("checkbox", { name: "채널에도 보내기" })).toBeNull();
  });
});

describe("링크한 메시지 미리보기 카드(메시지 링크 스펙)", () => {
  const LINKED_ID = "01a00000-0000-7000-8000-000000077001";
  const linkText = () => `${window.location.origin}/c/${CH}/s/${CH}?m=${LINKED_ID}`;
  const seed = (qc: ReturnType<typeof renderComposer>["qc"]) =>
    qc.setQueryData(["message", LINKED_ID], {
      message: {
        id: LINKED_ID,
        channelId: CH,
        conversationId: CH,
        seq: 3,
        kind: "normal",
        authorType: "user",
        authorId: USER,
        bodyMd: "스키마 변경안 정리했습니다",
        mentions: { users: [], agents: [] },
        attachments: [],
        interactions: [],
        reactions: [],
        createdAt: "2026-11-25T05:11:00.000Z",
      },
      channelKind: "channel",
      channelName: "dodok-dev",
      conversationTitle: "스레드 UI 개선",
    });
  const cards = () => screen.queryAllByRole("button", { name: /^링크한 메시지, / });

  it("링크를 붙여넣으면 작성기 위에 카드, ✕ 는 카드만 닫고 본문 링크는 남는다", async () => {
    fake.onAck("message.send", confirmed);
    const { box, editor, qc } = renderComposer();
    seed(qc);
    const text = linkText();
    fireEvent.paste(box, {
      clipboardData: {
        files: [],
        types: ["text/plain"],
        getData: (type: string) => (type === "text/plain" ? text : ""),
      },
    });
    // jsdom 의 붙여넣기가 글을 넣지 않으면 같은 글을 넣는다 — 시험하는 것은 본문의 링크가 카드가 되는가다
    if (!editor.getText().includes(text)) setDoc(editor, doc(p(t(text))));
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(cards()[0]).toHaveAccessibleName(/주인: 스키마 변경안 정리했습니다/);
    expect(cards()[0]).toHaveTextContent("# dodok-dev · 스레드 UI 개선");
    fireEvent.pointerMove(document.body);
    await userEvent.hover(screen.getByRole("button", { name: "인용 미리보기 닫기" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("인용 미리보기 닫기");
    await userEvent.click(screen.getByRole("button", { name: "인용 미리보기 닫기" }));
    expect(cards()).toHaveLength(0);
    expect(editor.getText()).toContain(text);
    // 사라진 ✕ 대신 입력이 초점을 받는다 — 이어서 Enter 로 보낸다
    await flushEditorFrames();
    expect(box).toHaveFocus();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(fake.sentOf("message.send")).toMatchObject([{ bodyMd: text }]);
  });

  it("못 읽는 링크(null)면 카드가 없다", async () => {
    const { editor, qc } = renderComposer();
    qc.setQueryData(["message", LINKED_ID], null);
    setDoc(editor, doc(p(t(`봐 ${linkText()}`))));
    await act(async () => {});
    expect(cards()).toHaveLength(0);
  });
});

describe("좁은 화면의 빈 작성기는 한 줄(대화 화면 다듬기 스펙 4.3)", () => {
  const ROOT = uid(500);
  const CODER = { ...DEV, id: uid(13), provider: "runner", handle: "coder", name: "coder" } as const;

  function renderFold({
    threadRootId,
    conversationId = CH,
    onOutside,
  }: { threadRootId?: string; conversationId?: string; onOutside?: () => void } = {}) {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    qc.setQueryData(qk.me, ME);
    qc.setQueryData(qk.people, [{ id: USER, handle: "owner", displayName: "주인", role: "owner" }]);
    qc.setQueryData(qk.agents, [DEV, FIN, CODER]);
    qc.setQueryData(qk.members(CH), [memberOf(DEV.id), memberOf(FIN.id), memberOf(CODER.id)]);
    qc.setQueryData(invitedAgentKeys.of(CH), []);
    qc.setQueryData(agentSettingsKeys.of(CH, threadRootId), [
      {
        agentId: CODER.id,
        model: null,
        effort: null,
        permissionMode: null,
        contextPercent: 42,
        ceiling: null,
        context: null,
        models: [],
      },
    ]);
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <Composer
          channelId={CH}
          conversationId={conversationId}
          {...(threadRootId === undefined ? {} : { threadRootId })}
        />
        <button type="button" onClick={onOutside}>
          바깥
        </button>
      </QueryClientProvider>,
    );
    const input = screen.getByRole("textbox");
    return { input, editor: (input as unknown as { editor: Editor }).editor, unmount };
  }
  const box = () => screen.getByTestId("composer-box");
  const folded = () => box().hasAttribute("data-folded");
  const button = (name: string) => screen.getByRole("button", { name });
  const focus = (el: HTMLElement) => act(() => el.focus());

  it("비어 있고 초점이 없으면 접힘 — 첨부·입력·설정·보내기만, 초점이 오면 펼침, 상자 밖으로 나가면 다시 접힘", () => {
    stubMedia(true);
    const { input } = renderFold();
    expect(folded()).toBe(true);
    expect(
      within(box())
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["파일 첨부", "@coder 설정", "보내기"]);
    expect(within(box()).getByRole("textbox")).toBe(input);
    focus(input);
    expect(folded()).toBe(false);
    expect(button(PICKER_LABEL)).toBeInTheDocument();
    // 상자 안의 단추로 옮겨 간 초점은 접지 않는다
    focus(button("파일 첨부"));
    expect(folded()).toBe(false);
    focus(button("바깥"));
    expect(folded()).toBe(true);
  });

  it("단추의 초점으로는 펼치지 않는다", () => {
    stubMedia(true);
    renderFold();
    focus(button("파일 첨부"));
    expect(folded()).toBe(true);
  });

  it("스레드 — 접히면 「채널에도 보내기」가 없고, 켜 두면 초점이 나가도 펼친 채", async () => {
    stubMedia(true);
    const { input } = renderFold({ threadRootId: ROOT });
    expect(folded()).toBe(true);
    expect(screen.queryByRole("checkbox", { name: "채널에도 보내기" })).toBeNull();
    focus(input);
    await userEvent.click(screen.getByRole("checkbox", { name: "채널에도 보내기" }));
    focus(button("바깥"));
    expect(folded()).toBe(false);
  });

  it("글이 있으면 초점이 나가도 펼친 채", async () => {
    stubMedia(true);
    const { editor } = renderFold();
    setDoc(editor, doc(p(t("쓰던 글"))));
    await flushEditorFrames();
    focus(button("바깥"));
    expect(folded()).toBe(false);
  });

  it("첨부가 있으면 초점이 없어도 펼친 채, 다 빼면 접힌다", async () => {
    FakeXhr.reset();
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const urls = stubObjectUrls();
    try {
      stubMedia(true);
      renderFold();
      const file = new File(["x"], "a.pdf", { type: "application/pdf" });
      fireEvent.change(box().querySelector('input[type="file"]')!, { target: { files: [file] } });
      expect(folded()).toBe(false);
      await userEvent.click(button("a.pdf 제거"));
      expect(folded()).toBe(true);
    } finally {
      urls.restore();
    }
  });

  it("새 세션 창에서 고른 초대가 있으면 펼친 채", () => {
    stubMedia(true);
    renderFold({ conversationId: NEW_CONVERSATION });
    expect(folded()).toBe(true);
    act(() => useNewSessionInvites.getState().add(CH, DEV.id));
    expect(screen.getByRole("list", { name: "함께 초대" })).toBeInTheDocument();
    expect(folded()).toBe(false);
    act(() => useNewSessionInvites.getState().clear(CH));
    expect(folded()).toBe(true);
  });

  it("접힌 채 설정 단추를 누르면 시트가 열리고 접힘은 그대로", async () => {
    stubMedia(true);
    renderFold();
    await userEvent.click(button("@coder 설정"));
    expect(await screen.findByRole("dialog")).toHaveAttribute("role", "dialog");
    expect(folded()).toBe(true);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(folded()).toBe(true);
  });

  it("펼친 채 첨부를 터치 — 입력이 먼저 초점을 잃어도 click 이 끝날 때까지 펼친 채, 파일 고르기가 불리고 나서 접힌다", async () => {
    stubMedia(true);
    const { input } = renderFold();
    const attach = button("파일 첨부");
    let foldedAtPick: boolean | undefined;
    const pick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {
      foldedAtPick = folded();
    });
    focus(input);
    fireEvent.pointerDown(attach);
    act(() => input.blur());
    expect(folded()).toBe(false);
    fireEvent.pointerUp(attach);
    expect(folded()).toBe(false);
    fireEvent.click(attach);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(foldedAtPick).toBe(false);
    // click 의 기본 동작(label → 체크)이 끝난 다음 차례에 접는다
    expect(folded()).toBe(false);
    await waitFor(() => expect(folded()).toBe(true));
  });

  it("누른 채 밖으로 끌어 click 이 없어도 결국 접힌다 — 스크롤로 바뀐 터치(pointercancel)는 곧바로", () => {
    vi.useFakeTimers();
    try {
      stubMedia(true);
      const { input } = renderFold();
      focus(input);
      fireEvent.pointerDown(button("파일 첨부"));
      act(() => input.blur());
      fireEvent.pointerUp(document.body);
      expect(folded()).toBe(false);
      act(() => void vi.advanceTimersByTime(1_000));
      expect(folded()).toBe(true);

      focus(input);
      fireEvent.pointerDown(button("파일 첨부"));
      act(() => input.blur());
      fireEvent.pointerCancel(button("파일 첨부"));
      act(() => void vi.advanceTimersByTime(0));
      expect(folded()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{ threadRootId: undefined }, { threadRootId: ROOT }])(
    "펼친 채 작성기 밖의 단추를 터치(스레드 $threadRootId) — 누름이 끝날 때까지 펼친 채라 단추가 달아나지 않고, 한 번 눌린 뒤 접힌다",
    async ({ threadRootId }) => {
      stubMedia(true);
      let foldedAtClick: boolean | undefined;
      const onOutside = vi.fn(() => {
        foldedAtClick = folded();
      });
      const { input } = renderFold({ onOutside, ...(threadRootId === undefined ? {} : { threadRootId }) });
      const outside = button("바깥");
      focus(input);
      fireEvent.pointerDown(outside);
      act(() => input.blur());
      expect(folded()).toBe(false);
      fireEvent.pointerUp(outside);
      expect(folded()).toBe(false);
      fireEvent.click(outside);
      expect(onOutside).toHaveBeenCalledTimes(1);
      expect(foldedAtClick).toBe(false);
      await waitFor(() => expect(folded()).toBe(true));
    },
  );

  it("누른 곳이 이벤트 전파를 막아도 누르는 동안 펼친 채, click 다음 차례에 접힌다", () => {
    vi.useFakeTimers();
    try {
      stubMedia(true);
      const { input } = renderFold();
      const outside = button("바깥");
      for (const type of ["pointerdown", "pointerup", "click"])
        outside.addEventListener(type, (e) => e.stopPropagation());
      focus(input);
      fireEvent.pointerDown(outside);
      act(() => input.blur());
      expect(folded()).toBe(false);
      fireEvent.pointerUp(outside);
      fireEvent.click(outside);
      act(() => void vi.advanceTimersByTime(0));
      expect(folded()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("목록을 밀어 스크롤하면(pointercancel) 초점이 입력에 남아 있으므로 펼친 채", () => {
    vi.useFakeTimers();
    try {
      stubMedia(true);
      const { input } = renderFold();
      focus(input);
      fireEvent.pointerDown(button("바깥"));
      fireEvent.pointerCancel(button("바깥"));
      act(() => void vi.advanceTimersByTime(1_000));
      expect(folded()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("누름은 좁은 화면에서 펼친 동안만 듣는다 — 접히거나 넓어지거나 언마운트되면 리스너와 타이머를 걷는다", () => {
    const listening = new Map<string, Set<unknown>>();
    const of = (type: string) => listening.get(type) ?? new Set();
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation((...args: Parameters<typeof add>) => {
      listening.set(args[0], of(args[0]).add(args[1]));
      add(...args);
    });
    vi.spyOn(window, "removeEventListener").mockImplementation((...args: Parameters<typeof remove>) => {
      of(args[0]).delete(args[1]);
      remove(...args);
    });
    const counts = () => ["pointerdown", "pointerup", "pointercancel", "click"].map((type) => of(type).size);
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    const clearTimer = vi.spyOn(globalThis, "clearTimeout");

    const media = stubMedia(true);
    const { input, unmount } = renderFold();
    const idle = counts();
    const press = () => {
      fireEvent.pointerDown(button("바깥"));
      fireEvent.pointerUp(button("바깥"));
      const at = setTimer.mock.calls.findLastIndex(([, ms]) => ms === 500);
      return setTimer.mock.results[at]?.value as unknown;
    };
    const pressing = idle.map((n) => n + 1);

    focus(input);
    expect(counts()).toEqual([pressing[0], ...idle.slice(1)]);
    focus(button("바깥"));
    expect(folded()).toBe(true);
    expect(counts()).toEqual(idle);

    focus(input);
    const first = press();
    expect(counts()).toEqual(pressing);
    media.setNarrow(false);
    expect(counts()).toEqual(idle);
    expect(clearTimer).toHaveBeenCalledWith(first);

    media.setNarrow(true);
    const second = press();
    expect(second).not.toBe(first);
    expect(counts()).toEqual(pressing);
    unmount();
    expect(counts()).toEqual(idle);
    expect(clearTimer).toHaveBeenCalledWith(second);
  });

  it("누름 없이 초점이 갈 곳 없이 사라져도 접힌다 — 화면 키보드를 내린 경우", () => {
    stubMedia(true);
    const { input } = renderFold();
    focus(input);
    expect(folded()).toBe(false);
    act(() => input.blur());
    expect(folded()).toBe(true);
  });

  it("누른 채 또 누르면 앞 누름의 리스너를 걷는다 — 두 손가락이어도 하나씩만 듣는다", () => {
    stubMedia(true);
    const { input } = renderFold();
    focus(input);
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const left = (type: string) => {
      const of = (spy: typeof add | typeof remove) =>
        spy.mock.calls.filter(([t]) => t === type).map(([, fn]) => fn);
      const removed = of(remove);
      return of(add).filter((fn) => !removed.includes(fn));
    };
    fireEvent.pointerDown(button("바깥"));
    fireEvent.pointerDown(button("바깥"));
    expect(left("pointerup")).toHaveLength(1);
    expect(left("click")).toHaveLength(1);
  });

  it("누르는 사이 넓어져 그 누름을 버려도, 다시 좁아지면 초점이 없으니 접힌다", () => {
    const media = stubMedia(true);
    const { input } = renderFold();
    focus(input);
    fireEvent.pointerDown(button("바깥"));
    act(() => input.blur());
    media.setNarrow(false);
    media.setNarrow(true);
    expect(folded()).toBe(true);
  });

  it("키보드로 보내 비면 — 잠긴 「보내기」에서 초점이 이벤트 없이 사라져도 접힌다", async () => {
    stubMedia(true);
    fake.onAck("message.send", confirmed);
    const { editor } = renderFold();
    setDoc(editor, doc(p(t("키보드로"))));
    await flushEditorFrames();
    focus(button("보내기"));
    fireEvent.click(button("보내기")); // Enter·Space — pointerdown 이 없다
    expect(fake.sentOf("message.send")).toMatchObject([{ bodyMd: "키보드로" }]);
    expect(button("보내기")).toBeDisabled();
    expect(folded()).toBe(true);
  });

  it("스레드 — 키보드로 「채널에도 보내기」를 꺼도 초점이 거기 있는 동안 펼친 채, 떠나면 접힌다", async () => {
    stubMedia(true);
    const { input } = renderFold({ threadRootId: ROOT });
    const also = () => screen.getByRole("checkbox", { name: "채널에도 보내기" });
    for (const next of ["바깥", "@coder 설정"]) {
      focus(input);
      await userEvent.click(also());
      focus(button("바깥"));
      focus(also());
      await userEvent.keyboard(" ");
      expect(also()).not.toBeChecked();
      expect(also()).toHaveFocus();
      expect(folded()).toBe(false);
      focus(button(next));
      expect(folded()).toBe(true);
      expect(button(next)).toHaveFocus();
    }
  });

  it("초점이 옮겨 가는 도중(focusout)에는 접지 않고 도착한 뒤(focusin)에 접는다 — 시트의 초점 가둠이 가로채지 않게", () => {
    stubMedia(true);
    const { input } = renderFold();
    focus(input);
    fireEvent.focusOut(input, { relatedTarget: button("바깥") });
    expect(folded()).toBe(false);
    fireEvent.focusIn(button("바깥"));
    expect(folded()).toBe(true);
  });

  it("스레드 — 끈 「채널에도 보내기」에서 「에이전트 멘션」로 가도 펼친 채 — 그 단추도 접으면 사라진다", async () => {
    stubMedia(true);
    const { input } = renderFold({ threadRootId: ROOT });
    const also = () => screen.getByRole("checkbox", { name: "채널에도 보내기" });
    focus(input);
    await userEvent.click(also());
    focus(button("바깥"));
    focus(also());
    await userEvent.keyboard(" ");
    focus(button(PICKER_LABEL));
    expect(folded()).toBe(false);
    expect(button(PICKER_LABEL)).toHaveFocus();
    focus(button("바깥"));
    expect(folded()).toBe(true);
  });

  it.each([
    ["목록", doc({ type: "bulletList", content: [{ type: "listItem", content: [p()] }] })],
    ["코드 블록", doc({ type: "codeBlock", attrs: { language: null } })],
    ["인용", doc({ type: "blockquote", content: [p()] })],
    ["빈 문단 둘", doc(p(), p())],
  ])("글 없는 %s 만 있어도 접지 않는다 — 보내기는 여전히 잠긴다", async (_name, content) => {
    stubMedia(true);
    const { editor } = renderFold();
    setDoc(editor, content);
    await flushEditorFrames();
    focus(button("바깥"));
    expect(folded()).toBe(false);
    expect(button("보내기")).toBeDisabled();
    act(() => void editor.commands.clearContent());
    expect(folded()).toBe(true);
  });

  it("펼친 채 보내기를 누르면 한 번 가고, 비워진 뒤 접힌다", async () => {
    stubMedia(true);
    fake.onAck("message.send", confirmed);
    const { input, editor } = renderFold();
    setDoc(editor, doc(p(t("폰에서"))));
    await flushEditorFrames();
    expect(input).toHaveFocus();
    await userEvent.click(button("보내기"));
    expect(fake.sentOf("message.send")).toMatchObject([{ bodyMd: "폰에서" }]);
    await waitFor(() => expect(folded()).toBe(true));
  });

  it("「에이전트 멘션」를 열어 초점이 목록으로 가도 펼친 채 — 고르는 동안 목록이 사라지지 않는다", async () => {
    stubMedia(true);
    const { input, editor } = renderFold();
    focus(input);
    await userEvent.click(button(PICKER_LABEL));
    const picker = await screen.findByRole("dialog", { name: PICKER_LABEL });
    await waitFor(() => expect(picker.contains(document.activeElement)).toBe(true));
    expect(folded()).toBe(false);
    await userEvent.click(within(picker).getByRole("checkbox", { name: /dev/ }));
    await userEvent.click(within(picker).getByRole("button", { name: "1명 멘션" }));
    await waitFor(() => expect(editor.getText()).toContain("@dev"));
  });

  it("접힘이 바뀌어도 입력과 설정 단추는 같은 DOM 요소", () => {
    stubMedia(true);
    const { input } = renderFold();
    const settings = button("@coder 설정");
    focus(input);
    expect(folded()).toBe(false);
    expect(screen.getByRole("textbox")).toBe(input);
    expect(button("@coder 설정")).toBe(settings);
    focus(button("바깥"));
    expect(folded()).toBe(true);
    expect(screen.getByRole("textbox")).toBe(input);
    expect(button("@coder 설정")).toBe(settings);
  });

  it("넓은 화면은 접지 않는다 — 폭이 넓어져도", () => {
    const media = stubMedia(false);
    renderFold();
    expect(folded()).toBe(false);
    expect(button(PICKER_LABEL)).toBeInTheDocument();
    media.setNarrow(true);
    expect(folded()).toBe(true);
    media.setNarrow(false);
    expect(folded()).toBe(false);
  });
});
