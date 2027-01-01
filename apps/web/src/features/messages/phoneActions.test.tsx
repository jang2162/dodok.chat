import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubsessionOpenContext } from "@/features/conversations/OpenSubsessionDialog";
import { useWireStatus } from "@/realtime/wire";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { CH, msg, USER } from "../../../test/fixtures";
import { stubMedia } from "../../../test/media";
import { authorsClient, DEV, OWNER_PERSON, renderWithClient } from "../../../test/messages";
import { json } from "../../../test/shellApi";
import { MessageItem } from "./MessageItem";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

/** 좁은 화면에서는 글마다 늘 보이던 단추 넷이 이름과 시각을 덮었다 — 「더 보기」 하나로 모은다 */
const ROOT = msg(1, { bodyMd: "맡길 일", authorId: USER });
const NAMES = ["스레드에서 답하기", "반응 추가", "서브세션 열기"];

let restore: () => void;
let fake: FakeSocket;
beforeEach(() => {
  restore = stubEditorDom();
  fake = createFakeSocket();
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => json(404, { code: "NOT_FOUND", message: "x" })),
  );
});
afterEach(() => {
  restore();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (head = true) =>
  renderWithClient(
    <SubsessionOpenContext.Provider value>
      <MessageItem message={ROOT} head={head} />
    </SubsessionOpenContext.Provider>,
    authorsClient([DEV], [OWNER_PERSON]),
  );
const more = () => screen.getByRole("button", { name: "더 보기" });
async function openMenu() {
  act(() => more().focus());
  await userEvent.keyboard("{Enter}");
  return screen.findByRole("menu");
}
const choose = async (name: string) =>
  userEvent.click(within(await openMenu()).getByRole("menuitem", { name }));

describe("좁은 화면의 메시지 동작", () => {
  beforeEach(() => void stubMedia(true));

  it("단추는 「더 보기」 하나고, 나머지는 메뉴에 있다", async () => {
    show();
    for (const name of NAMES) {
      expect(screen.queryByRole("button", { name })).toBeNull();
      expect(screen.queryByRole("link", { name })).toBeNull();
    }
    const items = within(await openMenu()).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      ...NAMES,
      "텍스트 복사",
      "링크 복사",
      "문서로 만들기",
      "수정",
      "삭제",
    ]);
  });

  // 이어진 글은 한 줄(27px)이라 40px 버튼은 위아래 글의 것과 겹쳤다. 겹치지 않는지는 실제 브라우저로 잰다
  it("머리 줄이 없는 이어진 글의 「더 보기」 는 그 줄 안에 든다", () => {
    show(false);
    expect(more()).toHaveClass("h-[1.6875rem]");
    expect(more().parentElement).toHaveClass("top-0");
  });

  it("「스레드에서 답하기」 는 그 스레드로 간다", async () => {
    const { router } = show();
    await choose("스레드에서 답하기");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/t/${ROOT.id}`));
  });

  it("「반응 추가」 는 이모지 줄을 열고, 고르면 단다. 닫으면 초점이 「더 보기」 로 돌아온다", async () => {
    show();
    await choose("반응 추가");
    const picker = await screen.findByRole("dialog", { name: "반응 추가" });
    await userEvent.click(within(picker).getAllByRole("button")[0]!);
    await waitFor(() =>
      expect(fake.sentOf("reaction.set")).toMatchObject([{ messageId: ROOT.id, on: true }]),
    );
    await waitFor(() => expect(more()).toHaveFocus());
  });

  it("「서브세션 열기」 는 창을 열고, 닫으면 「더 보기」 로 돌아온다", async () => {
    show();
    await choose("서브세션 열기");
    await screen.findByRole("dialog", { name: "서브세션 열기" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(more()).toHaveFocus());
  });
});

it("넓은 화면은 전처럼 단추 넷이다", () => {
  stubMedia(false);
  show();
  expect(screen.getByRole("link", { name: "스레드에서 답하기" })).toBeInTheDocument();
  for (const name of ["반응 추가", "서브세션 열기", "더 보기"])
    expect(screen.getByRole("button", { name })).toBeInTheDocument();
});
