import type { Channel, Conversation } from "@dodok/shared";
import { fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { useFileDrop } from "@/app/fileDrop";
import { emptyTimeline, threadFromPage, type Timeline } from "@/features/messages/timeline";
import { useWireStatus } from "@/realtime/wire";
import { flushEditorFrames } from "../../../test/composerHarness";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket } from "../../../test/fakeSocket";
import { FakeXhr, pngFile, stubObjectUrls } from "../../../test/fakeXhr";
import { CH, msg, uid } from "../../../test/fixtures";
import { stubScrollLayout } from "../../../test/scrollLayout";
import { ME, channelOf, conversationOf, json, renderRoute, shellGet } from "../../../test/shellApi";

// 실제 화면(ChannelPage·ThreadPanel)이 칸을 어디에 두고 무엇이라 부르는지. 끌기 자체는 app/fileDrop.test.tsx
const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

const A = uid(5_301);
const TS = "2027-01-15T08:00:00.000Z";
const ROOT = msg(1, { conversationId: A, bodyMd: "루트 질문" });

let restore: Array<() => void>;
let state: { channel: Channel; conversation: Conversation };
beforeEach(() => {
  const urls = stubObjectUrls();
  restore = [stubEditorDom(), stubScrollLayout(), urls.restore];
  FakeXhr.reset();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  wire.socket = createFakeSocket().wire;
  useWireStatus.getState().setStatus("connected");
  state = {
    channel: channelOf(CH),
    conversation: conversationOf(CH, { id: A, title: "결제 화면 고치기", createdAt: TS }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/auth/me") return json(200, ME);
      if (url === `/api/v1/orgs/default/channels/${CH}`) return json(200, { channel: state.channel });
      if (url.startsWith(`/api/v1/orgs/default/channels/${CH}/conversations`))
        return json(200, { conversations: [state.conversation] });
      if (url === `/api/v1/orgs/default/conversations/${A}`)
        return json(200, { conversation: state.conversation });
      return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: "x" });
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

function open(path: string) {
  const qc = createQueryClient(() => {});
  qc.setQueryData<Timeline>(qk.timeline(CH, A), { ...emptyTimeline(), items: [ROOT], lastSeq: 1 });
  qc.setQueryData<Timeline>(qk.thread(CH, A, ROOT.id), threadFromPage(undefined, ROOT, [ROOT], false));
  renderHook(() => useFileDrop());
  renderRoute(path, qc);
}
const files = (...list: File[]) => ({ dataTransfer: { types: ["Files"], files: list, dropEffect: "copy" } });
const overlay = () => screen.queryByTestId("file-drop-overlay");
const chipsIn = (el: HTMLElement) => within(el).queryByRole("list", { name: "첨부할 파일" });

it("대화와 스레드가 나란하면 놓은 쪽의 입력칸에 들어간다", async () => {
  open(`/c/${CH}/s/${A}/t/${ROOT.id}`);
  const panel = await screen.findByTestId("thread-panel");
  const reply = await within(panel).findByRole("textbox", { name: "스레드 답글 입력" });
  const main = await screen.findByRole("textbox", { name: "메시지 입력" });
  const mainZone = main.closest<HTMLElement>("[data-file-drop]") as HTMLElement;
  expect(mainZone.contains(panel)).toBe(false);

  const [inPanel] = within(panel).getAllByText("루트 질문");
  fireEvent.dragOver(inPanel as HTMLElement, files());
  expect(overlay()).toHaveTextContent("스레드에 첨부");
  expect(panel.contains(overlay())).toBe(true);
  fireEvent.drop(inPanel as HTMLElement, files(pngFile("답글.png")));
  expect(overlay()).toBeNull();
  expect(chipsIn(panel)).toHaveTextContent("답글.png");
  expect(chipsIn(mainZone)).toBeNull();
  await waitFor(() => expect(reply).toHaveFocus());

  const [inMain] = within(mainZone).getAllByText("루트 질문");
  await waitFor(() => {
    fireEvent.dragOver(inMain as HTMLElement, files());
    expect(overlay()).toHaveTextContent("‘결제 화면 고치기’에 첨부");
  });
  fireEvent.drop(inMain as HTMLElement, files(pngFile("본문.png")));
  expect(chipsIn(mainZone)).toHaveTextContent("본문.png");
  expect(chipsIn(panel)).not.toHaveTextContent("본문.png");
  // 바로 보내지 않는다
  expect(chipsIn(mainZone)).toBeInTheDocument();
});

it("새 세션 창은 「새 세션에 첨부」", async () => {
  open(`/c/${CH}/s/new`);
  const box = await screen.findByRole("textbox", { name: "메시지 입력" });
  fireEvent.dragOver(box, files());
  expect(overlay()).toHaveTextContent("새 세션에 첨부");
});

it.each([
  [
    "보관된 채널",
    () => (state.channel = channelOf(CH, { archivedAt: TS })),
    "보관된 채널에는 첨부할 수 없습니다",
  ],
  [
    "닫힌 세션",
    () => (state.conversation = { ...state.conversation, closedAt: TS, closedBy: "other" }),
    "닫힌 세션에는 첨부할 수 없습니다",
  ],
])("%s 는 대화와 스레드 모두 이유를 보이고 받지 않는다", async (_name, change, reason) => {
  change();
  open(`/c/${CH}/s/${A}/t/${ROOT.id}`);
  const panel = await screen.findByTestId("thread-panel");
  await waitFor(() => {
    for (const el of screen.getAllByText("루트 질문")) {
      fireEvent.dragOver(el, files());
      expect(screen.getByTestId("file-drop-blocked")).toHaveTextContent(reason);
    }
  });
  for (const el of screen.getAllByText("루트 질문")) expect(fireEvent.drop(el, files(pngFile()))).toBe(false);
  expect(panel).toBeInTheDocument();
  expect(FakeXhr.all).toHaveLength(0);
  expect(screen.queryByTestId("file-drop-blocked")).toBeNull();
});
