import type { Agent, AgentCommandsResponse } from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { DmViewContext } from "@/features/dms/context";
import { useRunStore } from "@/features/runs/runStore";
import { useWireStatus } from "@/realtime/wire";
import { toast } from "@/ui/toast";
import {
  confirmed,
  DEV,
  doc,
  flushEditorFrames,
  memberOf,
  mention,
  p,
  renderComposer,
  setDoc,
  t,
} from "../../../test/composerHarness";
import { dmChannelOf } from "../../../test/dms";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { AGENT, CH, CH2, RUN, runState, uid, USER } from "../../../test/fixtures";
import { channelOf, conversationOf, json } from "../../../test/shellApi";
import { agentCommandsKeys } from "./commands";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

const MIA = { id: uid(20), handle: "mia", displayName: "미아", role: "member" };
const JUN = { id: uid(21), handle: "jun", displayName: "준", role: "member" };
const OPS: Agent = { ...DEV, id: uid(30), handle: "ops", name: "운영" };
const RUNNER: Agent = { ...DEV, provider: "runner", handle: "dev", program: "claude" };

let fake: FakeSocket;
let restoreDom: () => void;
let calls: { method: string; path: string; body: unknown }[];
let answer: (method: string, path: string) => Response | undefined;

beforeEach(() => {
  restoreDom = stubEditorDom();
  fake = createFakeSocket();
  fake.onAck("message.send", confirmed);
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  useRunStore.getState().reset();
  calls = [];
  answer = () => undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = String(input).replace(/^.*\/api\/v1(\/orgs\/[^/]+)?/, "");
      const method = init?.method ?? "GET";
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return answer(method, path) ?? json(404, { code: "NOT_FOUND", message: "없음" });
    }),
  );
});
afterEach(async () => {
  await flushEditorFrames();
  toast.clear();
  restoreDom();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

/** 사람이 자판으로 친다 — 글자마다 beforeinput 과 트랜잭션 하나(Composer.hangul 의 순서) */
async function type(editor: Editor, text: string) {
  const box = editor.view.dom;
  act(() => {
    editor.view.focus();
  });
  for (const ch of text) {
    act(() => {
      box.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, inputType: "insertText", data: ch }));
      editor.view.dispatch(editor.state.tr.insertText(ch));
    });
  }
  await flushEditorFrames();
}
const press = async (box: HTMLElement, key: string) => {
  fireEvent.keyDown(box, { key });
  await flushEditorFrames();
};
const chips = (editor: Editor) =>
  (editor.getJSON().content?.[0]?.content ?? [])
    .filter((n) => n.type === "appCommand")
    .map((n) => ("attrs" in n ? n.attrs : undefined));
const list = () => screen.queryByRole("listbox", { name: "명령" });
const rows = (el: HTMLElement) =>
  within(el)
    .getAllByRole("option")
    .map((o) => o.querySelector("span")?.textContent);
const sent = () => fake.sentOf("message.send").map((m) => (m as { bodyMd: string }).bodyMd);
const writes = () => calls.filter((c) => c.method !== "GET");

function seed(qc: QueryClient, over: { role?: string } = {}) {
  act(() => {
    qc.setQueryData(qk.channel(CH), channelOf(CH, { topic: "옛 주제" }));
    qc.setQueryData(
      qk.conversation(CH),
      conversationOf(CH, { id: CH, title: "옛 제목", createdBy: { type: "user", id: uid(77) } }),
    );
    qc.setQueryData(qk.people, [{ id: USER, handle: "owner", displayName: "주인", role: "owner" }, MIA, JUN]);
    qc.setQueryData(qk.agents, [DEV, OPS]);
    qc.setQueryData(["board", "view", CH], { board: { id: uid(50) }, myTurn: 0 });
    qc.setQueryData(qk.members(CH), [
      memberOf(AGENT),
      { ...memberOf(USER), memberType: "user", role: "member" },
    ]);
    if (over.role)
      qc.setQueryData(qk.me, { user: { id: USER, handle: "me", displayName: "나" }, role: over.role });
  });
}
const channel = (over?: { role?: string }) => {
  const view = renderComposer();
  seed(view.qc, over);
  return view;
};
type Row = AgentCommandsResponse["agents"][number];
/** 러너 에이전트와의 1:1 DM. `row` 가 없으면 그 에이전트의 명령 목록을 아직 모른다 */
const direct = (row?: Partial<Row>, agent: Agent = RUNNER) => {
  const channelRow = dmChannelOf(CH, USER, AGENT);
  const view = renderComposer(CH, undefined, (children) => (
    <DmViewContext.Provider value={{ kind: "dm", channel: channelRow, readOnly: null }}>
      {children}
    </DmViewContext.Provider>
  ));
  seed(view.qc);
  act(() => {
    view.qc.setQueryData(qk.channel(CH), channelRow);
    view.qc.setQueryData(qk.agents, [agent]);
    if (row)
      view.qc.setQueryData(agentCommandsKeys.of(CH, CH), [
        { agentId: AGENT, supported: true, commands: [], ...row },
      ]);
  });
  return view;
};
/** jsdom 에는 ClipboardEvent 가 없다 */
const PASTE = new Event("paste") as ClipboardEvent;
const SKILL = { name: "user:invite", description: "초대장 쓰기", aliases: ["invite"] };

describe("에이전트에게 가던 글은 그대로 간다", () => {
  it("DM — 같은 이름의 스킬이 있으면 빈칸까지 쳐도 글자이고, 그 에이전트에게 간다", async () => {
    const { box, editor } = direct({ commands: [SKILL] });
    await type(editor, "/invite 독서 모임");
    expect(chips(editor)).toEqual([]);
    expect(screen.getByText("@dev에게 보내는 명령입니다")).toBeInTheDocument();
    await press(box, "Enter");
    expect(sent()).toEqual(["/invite 독서 모임"]);
  });

  it("DM — 겹치면 둘 다 보이고 에이전트의 것이 먼저다", async () => {
    const { box, editor } = direct({ commands: [SKILL] });
    await type(editor, "/invite");
    expect(rows(list()!)).toEqual(["/user:invite", "/invite"]);
    await press(box, "Enter");
    expect(chips(editor)).toEqual([]);
    expect(editor.getText()).toBe("/user:invite ");
  });

  it.each([
    ["아직 못 받았다", undefined],
    ["받지 못했다", { listFailed: true }],
    ["끊겼거나 옛 버전이다", { supported: false }],
  ])("DM — 목록을 모르면(%s) dodok 명령이 Enter 와 빈칸을 가로채지 않는다", async (_why, row) => {
    const { box, editor } = direct(row);
    await type(editor, "/close");
    expect(rows(list()!)).toEqual(["/close"]);
    await press(box, "Enter");
    expect(sent()).toEqual(["/close"]);
    await type(editor, "/close 해 줘");
    expect(chips(editor)).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it("DM — 목록을 몰라도 화살표로 고르면 dodok 명령이다", async () => {
    const { box, editor } = direct();
    await type(editor, "/invi");
    await press(box, "ArrowDown");
    await press(box, "Enter");
    expect(chips(editor)).toMatchObject([{ name: "invite" }]);
    expect(sent()).toEqual([]);
  });

  it("DM — 겹치지 않는 것을 확인했으면 dodok 명령이 된다", async () => {
    const { editor } = direct({ commands: [SKILL] });
    await type(editor, "/rename 새 이름");
    expect(chips(editor)).toMatchObject([{ name: "rename" }]);
  });

  it("OpenClaw DM 에는 dodok 의 /model 이 없다 — 그 에이전트의 것이다", async () => {
    const { box, editor } = direct({ commands: [{ name: "model", description: "모델" }] }, DEV);
    await type(editor, "/model opus");
    await press(box, "Enter");
    expect(sent()).toEqual(["/model opus"]);
  });

  it("채널 — @에이전트 /이름 은 앱 명령과 같은 이름이어도 그 에이전트에게", async () => {
    const { box, editor } = channel();
    setDoc(editor, doc(p(mention(`a:${AGENT}`, "dev"), t(" /status"))));
    await press(box, "Enter");
    expect(sent()).toEqual([`<@a:${AGENT}> /status`]);
  });
});

describe("쓰던 글이 도중에 명령이 되지 않는다", () => {
  it("DM — 글을 쓰는 사이 명령 목록이 도착해도 그대로 글자다", async () => {
    const { box, editor, qc } = direct();
    await type(editor, "/rename 이 함수 이름");
    act(() =>
      qc.setQueryData(agentCommandsKeys.of(CH, CH), [{ agentId: AGENT, supported: true, commands: [SKILL] }]),
    );
    await flushEditorFrames();
    await type(editor, "을");
    expect(chips(editor)).toEqual([]);
    await press(box, "Enter");
    expect(writes()).toEqual([]);
  });

  it("`/` 로 시작하는 초안끼리 옮겨도 되살린 글은 사람이 친 것이 아니다", async () => {
    const { editor, rerender } = channel();
    act(() => {
      editor.commands.setContent(doc(p(t("/clo"))));
    });
    rerender(CH2);
    await type(editor, "/x");
    rerender(CH);
    act(() => {
      editor.commands.focus("end");
    });
    await type(editor, "se ");
    expect(editor.getText()).toBe("/close ");
    expect(chips(editor)).toEqual([]);
  });

  it("붙여 넣은 글 앞에 / 를 쳐도 그 글이 곧바로 칩이 되지 않는다", async () => {
    const { editor } = channel();
    act(() => {
      editor.commands.setContent(doc(p(t("rename 함수를 쓰세요"))));
      editor.commands.setTextSelection(1);
    });
    await type(editor, "/");
    expect(chips(editor)).toEqual([]);
  });
});

describe("사람이 고른 칩만 실행한다", () => {
  it("붙여 넣은 /close 는 목록도 열지 않고 메시지로 간다 — 이어서 쳐도", async () => {
    const { box, editor } = channel();
    act(() => {
      box.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, inputType: "insertFromPaste" }));
      editor.view.pasteText("/close", PASTE);
    });
    await flushEditorFrames();
    expect(list()).not.toBeInTheDocument();
    expect(screen.getByText("명령이 아니라 메시지로 보냅니다")).toBeInTheDocument();
    await type(editor, " 라고 쓰세요");
    expect(chips(editor)).toEqual([]);
    await press(box, "Enter");
    expect(sent()).toEqual(["/close 라고 쓰세요"]);
    expect(writes()).toEqual([]);
  });

  it("칩 모양의 HTML 을 붙여 넣어도 글자다", () => {
    const { editor } = channel();
    act(() => {
      editor.view.pasteHTML(
        '<span data-type="appCommand" name="close" class="border-ui-accent">/close</span>',
        PASTE,
      );
    });
    expect(chips(editor)).toEqual([]);
    expect(editor.getText()).toBe("/close");
  });

  it("경로와 글 중간의 / 는 명령이 아니다", async () => {
    const { box, editor } = channel();
    for (const text of ["/new/bin 확인", "/newest 소식", "이것 /close 는", "/todo/a b"]) {
      await type(editor, text);
      expect(chips(editor)).toEqual([]);
      await press(box, "Enter");
    }
    expect(sent()).toEqual(["/new/bin 확인", "/newest 소식", "이것 /close 는", "/todo/a b"]);
  });

  it("Backspace 로 글자로 풀면 다시 명령이 되지 않는다", async () => {
    const { box, editor } = channel();
    await type(editor, "/close ");
    expect(chips(editor)).toHaveLength(1);
    await press(box, "Backspace");
    expect(editor.getText()).toBe("/close");
    await type(editor, " 를 쓰세요");
    await press(box, "Enter");
    expect(sent()).toEqual(["/close 를 쓰세요"]);
  });

  it("앞에 글을 쓰면 칩이 글자로 풀린다", async () => {
    const { box, editor } = channel();
    await type(editor, "/close ");
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("참고: ", 1));
    });
    expect(chips(editor)).toEqual([]);
    await press(box, "Enter");
    expect(sent()).toEqual(["참고: /close"]);
  });

  it("Esc 로 목록을 닫은 뒤의 Enter 는 메시지다", async () => {
    const { box, editor } = channel();
    await type(editor, "/close");
    await press(box, "Escape");
    expect(list()).not.toBeInTheDocument();
    await press(box, "Enter");
    expect(sent()).toEqual(["/close"]);
  });
});

describe("목록", () => {
  it("채널 — dodok 명령 여덟(러너가 없으면 /model 은 없다)과 에이전트마다 한 줄", async () => {
    const { editor } = channel();
    await type(editor, "/");
    expect(
      within(list()!)
        .getAllByRole("group")
        .map((g) => g.firstChild?.textContent),
    ).toEqual(["dodok", "에이전트에게 보내기"]);
    expect(rows(list()!).slice(0, -1)).toEqual([
      "/invite",
      "/todo",
      "/new",
      "/rename",
      "/close",
      "/topic",
      "/stop",
    ]);
  });

  it("권한이 없으면 까닭과 함께 끝에 두고, 고를 수 없다", async () => {
    const { box, editor } = channel({ role: "member" });
    await type(editor, "/clo");
    const row = within(list()!).getByRole("option");
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveTextContent("세션을 만든 사람과 관리자만 사용 가능");
    fireEvent.click(row);
    expect(chips(editor)).toEqual([]);
    // 끝까지 쳐서 보내도 채널에 나가지 않는다
    await type(editor, "se ");
    expect(chips(editor)).toEqual([]);
    await press(box, "Enter");
    expect(screen.getByRole("alert")).toHaveTextContent("세션을 만든 사람과 관리자만 사용 가능");
    expect(sent()).toEqual([]);
  });

  it("채널 자료가 늦게 와도 끝까지 친 명령이 메시지로 나가지 않고, 오면 목록이 다시 그려진다", async () => {
    const { box, editor, qc } = channel();
    act(() => {
      qc.setQueryData(qk.agents, [RUNNER]);
      qc.setQueryData(qk.members(CH), []);
    });
    await type(editor, "/model");
    await press(box, "Enter");
    expect(sent()).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent("여기서 사용할 수 없는 명령입니다");
    act(() => {
      editor.commands.clearContent();
    });
    await type(editor, "/mod");
    expect(list()).not.toBeInTheDocument();
    act(() => qc.setQueryData(qk.members(CH), [memberOf(AGENT)]));
    await flushEditorFrames();
    expect(rows(list()!)).toContain("/model");
  });

  it("에이전트 줄을 고르면 그 에이전트의 목록이 이어서 열린다", async () => {
    const { box, editor, qc } = channel();
    act(() =>
      qc.setQueryData(agentCommandsKeys.of(CH, CH), [
        { agentId: AGENT, supported: true, commands: [{ name: "compact", description: "압축" }] },
      ]),
    );
    await type(editor, "/");
    await press(box, "ArrowUp");
    await press(box, "Enter");
    expect(editor.getJSON().content?.[0]?.content?.[1]).toEqual({ type: "text", text: " /" });
    expect(rows(await screen.findByRole("listbox", { name: "명령 후보" }))).toEqual(["/compact"]);
  });

  it("DM 의 빈 목록은 에이전트 다섯과 더 보기, 그 아래 dodok", async () => {
    const commands = Array.from({ length: 7 }, (_, i) => ({ name: `user:a${i}`, description: "" }));
    const { editor } = direct({ commands });
    await type(editor, "/");
    expect(rows(list()!).slice(4, 7)).toEqual(["/user:a4", "더 보기 (2)", "/invite"]);
    fireEvent.click(within(list()!).getByText("더 보기 (2)"));
    await flushEditorFrames();
    expect(rows(list()!).slice(4, 8)).toEqual(["/user:a4", "/user:a5", "/user:a6", "/invite"]);
  });
});

describe("/invite", () => {
  const picker = () => screen.getByRole("listbox", { name: "초대할 대상" });
  const scope = () =>
    within(picker())
      .getAllByRole("option")
      .slice(0, 2)
      .find((o) => o.getAttribute("aria-checked") === "true")?.textContent;
  const start = async () => {
    const view = channel();
    answer = (method, path) => {
      if (method !== "POST") return undefined;
      const { memberType, memberId } = calls.at(-1)!.body as { memberType?: string; memberId?: string };
      return path.endsWith("/members")
        ? json(200, { member: { id: `m-${memberId}`, channelId: CH, memberType, memberId, aliases: [] } })
        : json(200, { invited: [{ agentId: OPS.id }] });
    };
    await type(view.editor, "/invite ");
    return view;
  };

  it("사람은 채널에, 에이전트는 이 세션에", async () => {
    const { box, editor } = await start();
    expect(scope()).toBe("이 세션에만");
    await press(box, " ");
    await type(editor, "op");
    await press(box, " ");
    await press(box, "Enter");
    expect(editor.getText()).toBe("/invite @mia @ops ");
    expect(writes()).toEqual([]);
    await press(box, "Enter");
    await waitFor(() => expect(editor.isEmpty).toBe(true));
    expect(writes().map((c) => [c.path, c.body])).toEqual([
      [`/channels/${CH}/members`, { memberType: "user", memberId: MIA.id }],
      [`/conversations/${CH}/agents`, { agentId: OPS.id }],
    ]);
    expect(sent()).toEqual([]);
  });

  it("키보드로 채널을 고른다 — 첫 대상에서 ↑, 그리고 →", async () => {
    const { box, editor } = await start();
    await press(box, "ArrowUp");
    await press(box, "ArrowRight");
    expect(scope()).toBe("채널에");
    await press(box, "ArrowDown");
    await type(editor, "ops");
    await press(box, "Enter");
    expect(screen.getByText(/에이전트도 채널에 초대합니다/)).toBeInTheDocument();
    await press(box, "Enter");
    await waitFor(() => expect(editor.isEmpty).toBe(true));
    expect(writes()[0]).toMatchObject({
      path: `/channels/${CH}/members`,
      body: { memberType: "agent", memberId: OPS.id },
    });
    // 다음 명령은 다시 좁은 쪽에서 시작한다
    await type(editor, "/invite ");
    expect(scope()).toBe("이 세션에만");
  });

  it("이름을 찾는 중에는 화살표와 빈칸이 곳을 바꾸지 않는다", async () => {
    const { box, editor } = await start();
    await press(box, "ArrowUp");
    await type(editor, "o");
    for (const key of ["ArrowRight", "ArrowLeft", " "]) await press(box, key);
    expect(chips(editor)).toMatchObject([{ scope: "session" }]);
  });

  it("찾는 중에는 ↑↓ 로 한 바퀴 돌아도 곳을 고르는 자리에 닿지 않는다", async () => {
    const { box, editor } = await start();
    await type(editor, "ops");
    await press(box, "ArrowDown");
    await press(box, "ArrowUp");
    await press(box, "Enter");
    expect(editor.getText()).toBe("/invite @ops ");
    expect(chips(editor)).toMatchObject([{ scope: "session" }]);
  });

  it("체크한 것이 있으면 고르는 자리의 Enter 도 넣기다", async () => {
    const { box, editor } = await start();
    await press(box, " ");
    await press(box, "ArrowUp");
    await press(box, "Enter");
    expect(editor.getText()).toBe("/invite @mia ");
    expect(chips(editor)).toMatchObject([{ scope: "session" }]);
  });

  it("Tab 은 넣기, 곳을 고르는 자리에서는 내려가기. Shift+Tab 은 먹고 만다", async () => {
    const { box, editor } = await start();
    expect(fireEvent.keyDown(box, { key: "Tab", shiftKey: true })).toBe(false);
    await press(box, "ArrowUp");
    await press(box, "Tab");
    expect(editor.getText()).toBe("/invite ");
    await press(box, "Tab");
    expect(editor.getText()).toBe("/invite @mia ");
  });

  it("핸들을 끝까지 손으로 쳤으면 빈칸은 글자이고, 그대로 실행된다. 체크한 것이 있으면 체크다", async () => {
    const { box, editor } = await start();
    await type(editor, "ops");
    expect(fireEvent.keyDown(box, { key: " " })).toBe(true);
    await press(box, "Backspace");
    await type(editor, "x");
    act(
      () =>
        void editor.commands.deleteRange({
          from: editor.state.selection.from - 4,
          to: editor.state.selection.from,
        }),
    );
    await flushEditorFrames();
    await press(box, " "); // mia
    await type(editor, "ops");
    expect(fireEvent.keyDown(box, { key: " " })).toBe(false);
    await flushEditorFrames();
    expect(screen.getByRole("button", { name: "2명 선택" })).toBeInTheDocument();
  });

  it("둘째 문단에 글이 있으면 실행하지 않는다 — 말없이 지우지 않게", async () => {
    const { box, editor } = await start();
    await press(box, "Enter");
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size, p(t("환영합니다")));
    });
    await press(box, "Enter");
    expect(await screen.findByRole("alert")).toHaveTextContent("초대할 대상을 목록에서 선택하세요");
    expect(writes()).toEqual([]);
  });

  it("DM 에는 고르는 자리가 없고 에이전트만 있다", async () => {
    const { editor, qc } = direct({});
    act(() => qc.setQueryData(qk.agents, [RUNNER, { ...OPS, dmAccess: "everyone" }]));
    await type(editor, "/invite ");
    expect(
      within(picker())
        .getAllByRole("option")
        .map((o) => o.getAttribute("aria-label")),
    ).toEqual(["운영 @ops"]);
  });

  it("일부만 되면 안 된 것만 남기고 까닭을 보인다", async () => {
    const { box, editor } = await start();
    const ok = answer;
    answer = (method, path) =>
      path.endsWith("/agents")
        ? json(409, { code: "CONFLICT", message: "이미 이 세션에 초대한 에이전트입니다" })
        : ok(method, path);
    await press(box, "Enter");
    await type(editor, "ops");
    await press(box, "Enter");
    await press(box, "Enter");
    expect(await screen.findByRole("alert")).toHaveTextContent("이미 이 세션에 초대한 에이전트입니다");
    expect(editor.getText()).toBe("/invite @ops ");
  });

  it("목록에 없는 이름이면 실행하지 않는다", async () => {
    const { box, editor } = await start();
    await type(editor, "nobody");
    await press(box, "Enter");
    expect(await screen.findByRole("alert")).toHaveTextContent("초대할 대상을 목록에서 선택하세요");
    expect(writes()).toEqual([]);
    expect(editor.getText()).toBe("/invite nobody");
  });
});

describe("실행", () => {
  it("/todo — 첫 줄이 제목, 나머지가 설명", async () => {
    const { box, editor } = channel();
    answer = (method, path) =>
      method === "POST" && path.endsWith("/items")
        ? json(200, { id: uid(60), number: 5, version: 1, channelId: CH })
        : undefined;
    await type(editor, "/todo 표지 줄이기");
    act(() => {
      editor.commands.setHardBreak();
    });
    await type(editor, "WebP 로");
    await press(box, "Enter");
    await waitFor(() => expect(editor.isEmpty).toBe(true));
    expect(writes()).toEqual([
      {
        method: "POST",
        path: `/boards/${uid(50)}/items`,
        body: { title: "표지 줄이기", description: "WebP 로" },
      },
    ]);
  });

  it("/rename·/topic — 실패하면 글이 남는다", async () => {
    const { box, editor } = channel();
    answer = () => json(500, { code: "INTERNAL", message: "x" });
    await type(editor, "/rename 새 제목");
    await press(box, "Enter");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "세션 이름을 바꾸지 못했습니다. 다시 시도하세요.",
    );
    expect(editor.getText()).toBe("/rename 새 제목");
    answer = () => json(200, { conversation: conversationOf(CH, { id: CH, title: "새 제목" }) });
    await press(box, "Enter");
    await waitFor(() => expect(editor.isEmpty).toBe(true));
    answer = () => json(200, { channel: channelOf(CH, { topic: "새 주제" }) });
    await type(editor, "/topic 새 주제");
    await press(box, "Enter");
    await waitFor(() => expect(editor.isEmpty).toBe(true));
    expect(writes().map((c) => c.body)).toEqual([
      { title: "새 제목" },
      { title: "새 제목" },
      { topic: "새 주제" },
    ]);
  });

  it("인수가 비었으면 실행하지 않는다", async () => {
    const { box, editor } = channel();
    await type(editor, "/topic ");
    await press(box, "Enter");
    expect(await screen.findByRole("alert")).toHaveTextContent("주제를 입력하세요");
    expect(writes()).toEqual([]);
  });

  it("/close — 이름을 끝까지 치면 Enter 한 번, 멈출 일이 있으면 묻는다", async () => {
    const { box, editor } = channel();
    answer = () => json(409, { code: "CONFLICT", message: "x", details: { working: true } });
    await type(editor, "/close");
    await press(box, "Enter");
    expect(await screen.findByRole("dialog")).toHaveTextContent("진행 중인 실행이 중지됩니다.");
    expect(writes()).toEqual([
      { method: "PATCH", path: `/conversations/${CH}`, body: { closed: true, ifIdle: true } },
    ]);
  });

  it("이름의 일부만 치고 Enter 면 칩만 넣는다", async () => {
    const { box, editor } = channel();
    await type(editor, "/clo");
    await press(box, "Enter");
    expect(chips(editor)).toMatchObject([{ name: "close" }]);
    expect(writes()).toEqual([]);
  });

  it("인수를 받지 않는 명령 뒤에 글이 있으면 실행하지 않는다", async () => {
    const { box, editor } = channel();
    await type(editor, "/close 할까요");
    await press(box, "Enter");
    expect(await screen.findByRole("alert")).toHaveTextContent("뒤의 글을 지우세요");
    expect(writes()).toEqual([]);
  });

  it("/stop 은 칩이어도 실행을 멈춘다", async () => {
    fake.onAck("run.abort", () => ({ ok: true, data: null }));
    act(() => useRunStore.getState().applyState(runState({ id: RUN, status: "streaming" })));
    const { box, editor } = channel();
    await type(editor, "/stop ");
    await press(box, "Enter");
    expect(fake.sentOf("run.abort")).toEqual([{ runId: RUN }]);
    expect(editor.isEmpty).toBe(true);
  });

  it("파일을 붙였어도 /stop 은 멈춘다", async () => {
    fake.onAck("run.abort", () => ({ ok: true, data: null }));
    act(() => useRunStore.getState().applyState(runState({ id: RUN, status: "streaming" })));
    const { box, editor } = channel();
    fireEvent.drop(screen.getByTestId("composer-box"), {
      dataTransfer: { types: ["Files"], files: [new File(["x"], "a.txt")], items: [] },
    });
    await type(editor, "/stop");
    await press(box, "Enter");
    expect(fake.sentOf("run.abort")).toEqual([{ runId: RUN }]);
  });

  it("명령을 막은 까닭은 다른 자리로 따라가지 않는다", async () => {
    const { box, editor, rerender } = channel();
    await type(editor, "/topic ");
    await press(box, "Enter");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    rerender(CH2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("끊겼으면 실행하지 않고 글을 남긴다", async () => {
    const { box, editor } = channel();
    await type(editor, "/topic 새 주제");
    act(() => useWireStatus.getState().setStatus("reconnecting" as never));
    await press(box, "Enter");
    expect(writes()).toEqual([]);
    expect(editor.getText()).toBe("/topic 새 주제");
  });

  it("실행하는 사이 고친 글은 지우지 않고, 다시 명령으로 보내지지도 않는다", async () => {
    const { box, editor } = channel();
    let release = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            release = () => resolve(json(200, { channel: channelOf(CH, { topic: "새 주제" }) }));
          }),
      ),
    );
    await type(editor, "/topic 새 주제");
    await press(box, "Enter");
    await type(editor, "입니다");
    act(() => release());
    await waitFor(() => expect(chips(editor)).toEqual([]));
    expect(editor.getText().trim()).toBe("새 주제입니다");
  });
});
