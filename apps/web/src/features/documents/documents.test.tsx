import type { DocumentDetail, DocumentList, DocumentVersion, Message } from "@dodok/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { emptyTimeline, type Timeline } from "@/features/messages/timeline";
import { setChannelSeq } from "@/realtime/timelineCache";
import { useWireStatus } from "@/realtime/wire";
import { toast } from "@/ui/toast";
import { flushEditorFrames } from "../../../test/composerHarness";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket } from "../../../test/fakeSocket";
import { AGENT, CH, msg, uid } from "../../../test/fixtures";
import { DEV } from "../../../test/messages";
import { stubScrollLayout } from "../../../test/scrollLayout";
import { channelOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));
vi.mock("@/ui/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/toast")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));

const DOC = uid(7_001);
const API = "/api/v1/orgs/default/documents";
const version = (n: number, over: Partial<DocumentVersion> = {}): DocumentVersion => ({
  version: n,
  title: "판매 현황",
  author: { type: "agent", id: AGENT },
  size: 100,
  createdAt: "2026-12-01T03:00:00.000Z",
  removed: {},
  ...over,
});
const docOf = (over: Partial<DocumentDetail> = {}): DocumentDetail => ({
  id: DOC,
  channelId: CH,
  conversationId: CH,
  conversationTitle: "이전 대화",
  title: "판매 현황",
  version: 2,
  author: { type: "agent", id: AGENT },
  createdAt: "2026-12-01T03:00:00.000Z",
  updatedAt: "2026-12-02T03:00:00.000Z",
  channelArchived: false,
  canDelete: false,
  shared: false,
  linkState: "not_allowed",
  versions: [version(2, { note: "표를 고침" }), version(1)],
  ...over,
});

let restore: Array<() => void>;
let routes: Map<string, (init?: RequestInit) => Response>;
let calls: string[];
const serve = (doc: DocumentDetail) => {
  routes.set(`GET ${API}/${doc.id}`, () => json(200, doc));
  for (const v of doc.versions)
    routes.set(`HEAD ${API}/${doc.id}/versions/${v.version}/content`, () => new Response(null));
};
beforeEach(() => {
  restore = [stubEditorDom(), stubScrollLayout({ width: 800, height: 600 })];
  wire.socket = createFakeSocket().wire;
  useWireStatus.getState().setStatus("connected");
  routes = new Map();
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const key = `${init?.method ?? "GET"} ${url}`;
      calls.push(key);
      const r = routes.get(key);
      if (r) return r(init);
      if (url === "/api/v1/auth/me") return json(200, ME);
      if (url === "/api/v1/orgs/default/agents") return json(200, { agents: [DEV] });
      if (url === "/api/v1/orgs/default/channels")
        return json(200, { channels: [channelOf(CH, { name: "general" })] });
      return shellGet(input, init) ?? json(404, { code: "not_found", userMessage: "없습니다" });
    }),
  );
});
afterEach(async () => {
  await flushEditorFrames();
  for (const fn of restore) fn();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete window.__TAURI_INTERNALS__;
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

const frame = () =>
  waitFor(() => {
    const f = document.querySelector("iframe");
    expect(f).not.toBeNull();
    return f as HTMLIFrameElement;
  });
const desktop = (machine: object) => {
  const invoked: Array<[string, unknown]> = [];
  window.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args?: unknown) => {
      invoked.push([cmd, args]);
      return cmd === "machine_info" ? machine : null;
    },
    transformCallback: () => 1,
  };
  return invoked;
};
const openMore = () => userEvent.click(screen.getByRole("button", { name: "더 보기" }));

describe("문서 전체 화면", () => {
  it("틀은 스크립트도 같은 출처도 받지 않는다", async () => {
    serve(docOf());
    renderRoute(`/d/${DOC}`);
    const f = await frame();
    expect(f.getAttribute("sandbox")).toBe("allow-popups allow-popups-to-escape-sandbox");
    expect(f.getAttribute("src")).toBe(`${API}/${DOC}/versions/2/content`);
    expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(document.title).toBe("판매 현황");
    expect(document.querySelector("[data-slot=document-removed]")).toBeNull();
  });
  it("버전을 고르면 그 버전을 열고, 최신으로 돌아온다", async () => {
    serve(docOf());
    const { router } = renderRoute(`/d/${DOC}`);
    await frame();
    await userEvent.click(screen.getByRole("button", { name: "버전 2" }));
    expect(await screen.findByText("표를 고침")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: /버전 1/ }));
    expect(await screen.findByText("이전 버전입니다 (버전 1)")).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ v: 1 });
    await waitFor(() => expect(document.querySelector("iframe")?.src).toContain("/versions/1/content"));
    await userEvent.click(screen.getByRole("button", { name: "최신 버전 보기" }));
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });
  it("없어진 버전을 가리키면 말하고 최신을 보인다", async () => {
    serve(docOf());
    renderRoute(`/d/${DOC}?v=9`);
    expect(await screen.findByText("버전 9 없음. 최신 버전을 표시합니다.")).toBeInTheDocument();
    expect((await frame()).src).toContain("/versions/2/content");
  });
  it("정리에서 빠진 것을 알린다", async () => {
    serve(docOf({ version: 1, versions: [version(1, { removed: { image: 2, script: 1 } })] }));
    renderRoute(`/d/${DOC}`);
    expect(await screen.findByText("표시하지 않은 내용: 스크립트, 외부 이미지")).toBeInTheDocument();
  });
  it("못 읽는 문서와 없는 문서는 같은 화면이다", async () => {
    renderRoute(`/d/${DOC}`);
    expect(await screen.findByText("문서를 볼 수 없습니다")).toBeInTheDocument();
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("link", { name: "대화 목록으로 이동" })).toHaveAttribute("href", "/");
  });
  it("내용을 못 받으면 다시 시도할 수 있다", async () => {
    serve(docOf());
    const content = `HEAD ${API}/${DOC}/versions/2/content`;
    routes.set(content, () => new Response(null, { status: 500 }));
    renderRoute(`/d/${DOC}`);
    expect(await screen.findByText("문서를 불러오지 못했습니다")).toBeInTheDocument();
    routes.set(content, () => new Response(null));
    await userEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await frame()).toBeInTheDocument();
  });
  it("삭제는 할 수 있는 사람에게만 보이고, 묻고, 대화로 돌아간다", async () => {
    serve(docOf({ canDelete: true }));
    routes.set(`DELETE ${API}/${DOC}`, () => new Response(null, { status: 204 }));
    const { router } = renderRoute(`/d/${DOC}`);
    await frame();
    await openMore();
    await userEvent.click(screen.getByRole("menuitem", { name: "문서 삭제" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("버전 2개가 모두 삭제되며 되돌릴 수 없습니다.");
    expect(calls).not.toContain(`DELETE ${API}/${DOC}`);
    await userEvent.click(within(dialog).getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}`));
    expect(calls).toContain(`DELETE ${API}/${DOC}`);
  });
  it("데스크톱 앱에서는 「인쇄용으로 열기」 를 숨긴다. 삭제도 권한이 없으면 없다", async () => {
    serve(docOf());
    // 옛 앱 — machine_info 에 openDocument 가 없다
    desktop({ hostname: "mac", os: "macos", appVersion: "0.2.0", runnerSupported: true });
    renderRoute(`/d/${DOC}`);
    await frame();
    await openMore();
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["링크 복사"]);
  });
  it("새 데스크톱 앱에서는 「브라우저로 열기」 가 문서의 id 와 보는 버전만 넘긴다", async () => {
    serve(docOf());
    const invoked = desktop({ openDocument: true });
    renderRoute(`/d/${DOC}?v=1`);
    await frame();
    await openMore();
    await userEvent.click(await screen.findByRole("menuitem", { name: "브라우저로 열기" }));
    expect(invoked.filter(([cmd]) => cmd === "open_document")).toEqual([
      ["open_document", { id: DOC, version: 1 }],
    ]);
  });
  it("보는 동안 새 버전이 올라오면 읽던 글을 두고 알린다. 눌러야 바뀐다", async () => {
    serve(docOf());
    const { queryClient: qc } = renderRoute(`/d/${DOC}`);
    expect((await frame()).src).toContain("/versions/2/content");
    expect(screen.queryByText(/새 버전이 있습니다/)).toBeNull();
    serve(docOf({ version: 3, versions: [version(3), version(2), version(1)] }));
    await qc.invalidateQueries({ queryKey: ["documents", "one", DOC] });
    expect(await screen.findByText("새 버전이 있습니다 (버전 3)")).toBeInTheDocument();
    expect((await frame()).src).toContain("/versions/2/content");
    expect(screen.queryByText(/이전 버전입니다/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "새 버전 보기" }));
    await waitFor(() => expect(document.querySelector("iframe")?.src).toContain("/versions/3/content"));
    expect(screen.queryByText(/새 버전이 있습니다/)).toBeNull();
  });
});

/** 글 하나가 든 채널 */
function withPost(over: Partial<Message>) {
  const qc = createQueryClient(() => {});
  qc.setQueryData<Timeline>(qk.timeline(CH, CH), {
    ...emptyTimeline(),
    items: [msg(1, over)],
    lastSeq: 1,
  });
  setChannelSeq(qc, CH, 1);
  return qc;
}
const link = () => `${window.location.origin}/d/${DOC}`;

describe("글 속의 카드", () => {
  it("문서 주소를 카드로 그리고, 누르면 대화 옆에 연다", async () => {
    serve(docOf());
    const { router } = renderRoute(
      `/c/${CH}/s/${CH}`,
      withPost({ bodyMd: `정리했습니다. [현황](${link()})` }),
    );
    const card = await screen.findByRole("button", { name: "문서 판매 현황 열기" });
    expect(card).toHaveTextContent("버전 2 ·");
    await userEvent.click(card);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/d/${DOC}`));
    expect(await screen.findByTestId("page-channel-panel")).toHaveAttribute("data-panel-tab", "document");
    expect(await frame()).toBeInTheDocument();
  });
  it("못 읽는 문서는 이름 없이 알린다", async () => {
    renderRoute(`/c/${CH}/s/${CH}`, withPost({ bodyMd: link() }));
    expect(await screen.findByText("문서를 볼 수 없습니다. 삭제됐거나 권한이 없습니다.")).toBeInTheDocument();
  });
  it("첨부한 마크다운으로 문서를 만들어 연다. 못 만들면 이유를 알린다", async () => {
    serve(docOf());
    const make = `POST ${API}/from-attachment`;
    routes.set(make, () =>
      json(400, {
        type: "about:blank",
        title: "x",
        status: 400,
        code: "validation",
        userMessage: "문서는 5MB까지 만들 수 있습니다",
      }),
    );
    const file = {
      id: uid(9_001),
      kind: "file" as const,
      url: `artifact://${uid(9_001)}`,
      name: "a.md",
      mime: "text/markdown",
      size: 10,
    };
    const { router } = renderRoute(`/c/${CH}/s/${CH}`, withPost({ bodyMd: "", attachments: [file] }));
    const button = await screen.findByRole("button", { name: "a.md 문서로 만들기" });
    await userEvent.click(button);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("문서를 만들지 못했습니다", {
        description: "문서는 5MB까지 만들 수 있습니다",
      }),
    );
    routes.set(make, () => json(200, { documentId: DOC, version: 1 }));
    await userEvent.click(button);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/d/${DOC}`));
  });
});

describe("메시지로 문서 만들기", () => {
  const menu = async (over: Partial<Message>) => {
    const r = renderRoute(`/c/${CH}/s/${CH}`, withPost(over));
    await userEvent.click((await screen.findAllByRole("button", { name: "더 보기" }))[0]!);
    await screen.findByRole("menuitem", { name: "링크 복사" });
    return r;
  };
  it("메뉴에서 만들어 대화 옆에 연다", async () => {
    serve(docOf());
    let sent: unknown;
    routes.set(`POST ${API}/from-message`, (init) => {
      sent = JSON.parse(String(init?.body));
      return json(200, { documentId: DOC, version: 1 });
    });
    const { router } = await menu({ bodyMd: "# 정리" });
    await userEvent.click(screen.getByRole("menuitem", { name: "문서로 만들기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/d/${DOC}`));
    expect(sent).toEqual({ messageId: msg(1).id });
  });
  it("글이 없으면 항목이 없다", async () => {
    await menu({ bodyMd: "" });
    expect(screen.queryByRole("menuitem", { name: "문서로 만들기" })).toBeNull();
  });
});

describe("파일함의 「문서」", () => {
  const listOf = (l: DocumentList) => () => json(200, l);
  const summary = (n: number, title: string) => {
    const { canDelete: _, versions: __, linkState: ___, ...s } = docOf({ id: uid(7_100 + n), title });
    return s;
  };
  it("문서 도구를 가진 에이전트가 있으면 말로 부탁하라고 안내한다", async () => {
    routes.set(`GET ${API}?channelId=${CH}`, listOf({ data: [], agentsPublish: true }));
    renderRoute(`/c/${CH}/s/${CH}/files`);
    await userEvent.click(await screen.findByRole("radio", { name: "문서" }));
    expect(await screen.findByText(/에이전트에게 ‘문서로 정리해 줘’라고 요청하거나/)).toBeInTheDocument();
  });
  it("쪽을 이어 받고, 누르면 대화 옆에 연다", async () => {
    routes.set(`GET ${API}?channelId=${CH}`, listOf({ data: [summary(1, "가")], nextCursor: "n1" }));
    routes.set(`GET ${API}?channelId=${CH}&cursor=n1`, listOf({ data: [summary(2, "나")] }));
    renderRoute(`/c/${CH}/s/${CH}/files`);
    await userEvent.click(await screen.findByRole("radio", { name: "문서" }));
    expect(await screen.findByRole("link", { name: /^가/ })).toHaveAttribute(
      "href",
      `/c/${CH}/s/${CH}/d/${uid(7_101)}`,
    );
    expect(screen.queryByRole("combobox", { name: "업로드한 사람" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "더 보기" }));
    expect(await screen.findByRole("link", { name: /^나/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "더 보기" })).toBeNull();
  });
  it("비었으면 만드는 법을, 찾은 것이 없으면 푸는 버튼을 보인다", async () => {
    routes.set(`GET ${API}`, listOf({ data: [] }));
    routes.set(`GET ${API}?q=x`, listOf({ data: [] }));
    renderRoute("/files");
    await userEvent.click(await screen.findByRole("radio", { name: "문서" }));
    expect(await screen.findByText("문서가 없습니다")).toBeInTheDocument();
    // 지금 문서를 만들 수 있는 에이전트가 없다
    expect(
      screen.getByText(/HTML이나 마크다운 파일을 요청한 뒤, 그 파일에서 ‘문서로 만들기’를/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/문서로 정리해 줘/)).toBeNull();
    await userEvent.type(screen.getByRole("searchbox", { name: "이름 검색" }), "x");
    await userEvent.click(await screen.findByRole("button", { name: "필터 초기화" }));
    expect(await screen.findByText("문서가 없습니다")).toBeInTheDocument();
  });
});

describe("문서 공유", () => {
  const LINK = { version: 2, expiresAt: "2027-01-04T03:00:00.000Z", path: `/p/${"a".repeat(32)}` };
  const PUT = `PUT ${API}/${DOC}/link`;
  const open = async (over: Partial<DocumentDetail>, me: object = ME) => {
    serve(docOf(over));
    routes.set("GET /api/v1/auth/me", () => json(200, me));
    renderRoute(`/d/${DOC}`);
    await userEvent.click(await screen.findByRole("button", { name: "공유" }));
    return screen.findByRole("dialog", { name: "문서 공유" });
  };
  const field = (dialog: HTMLElement, value: string) => within(dialog).findByDisplayValue(value);

  it("켜기 전에 누가, 무엇을, 언제까지 보는지 적는다. 켜면 주소와 끄는 버튼이 나온다", async () => {
    let sent: unknown;
    routes.set(PUT, (init) => {
      sent = JSON.parse(String(init?.body));
      return json(200, docOf({ linkState: "available", shared: true, link: LINK }));
    });
    const dialog = await open({ linkState: "available" });
    expect(await field(dialog, `${window.location.origin}/d/${DOC}`)).toBeInTheDocument();
    expect(dialog).toHaveTextContent("링크를 아는 누구나 로그인 없이 이 문서를 볼 수 있습니다.");
    expect(dialog).toHaveTextContent("대화와 다른 버전은 보이지 않습니다.");
    expect(dialog).toHaveTextContent(/공개할 버전: 2 · \d+월 \d+일 .+까지/);
    expect(
      within(dialog)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["1일 동안", "7일 동안", "30일 동안"]);
    await userEvent.selectOptions(within(dialog).getByRole("combobox", { name: "공개 기간" }), "1");
    await userEvent.click(within(dialog).getByRole("button", { name: "링크로 공개" }));
    expect(await field(dialog, window.location.origin + LINK.path)).toBeInTheDocument();
    expect(sent).toEqual({ version: 2, days: 1 });
    expect(within(dialog).getByRole("button", { name: "공개 중지" })).toBeInTheDocument();
  });
  it("새 버전이 있으면 알리고, 누르면 주소는 두고 버전만 바꾼다", async () => {
    let sent: unknown;
    routes.set(PUT, (init) => {
      sent = JSON.parse(String(init?.body));
      return json(200, docOf({ linkState: "available", shared: true, link: LINK }));
    });
    const dialog = await open({ linkState: "available", shared: true, link: { ...LINK, version: 1 } });
    expect(dialog).toHaveTextContent("공개 중인 버전: 1 (최신 버전: 2)");
    await userEvent.click(within(dialog).getByRole("button", { name: "최신 버전 공개" }));
    await waitFor(() => expect(dialog).toHaveTextContent("공개 중인 버전: 2"));
    expect(sent).toEqual({ version: 2 });
  });
  it("중지하면 다시 켜는 자리로 돌아간다. 실패하면 이유를 보인다", async () => {
    const off = `DELETE ${API}/${DOC}/link`;
    routes.set(off, () => json(500, { code: "INTERNAL", message: "x" }));
    const dialog = await open({ linkState: "available", shared: true, link: LINK });
    await userEvent.click(within(dialog).getByRole("button", { name: "공개 중지" }));
    expect(await within(dialog).findByText(/공개를 변경하지 못했습니다/)).toBeInTheDocument();
    routes.set(off, () => json(200, docOf({ linkState: "available" })));
    await userEvent.click(within(dialog).getByRole("button", { name: "공개 중지" }));
    expect(await within(dialog).findByRole("button", { name: "링크로 공개" })).toBeInTheDocument();
  });
  it.each([
    ["off", "owner", "설정의 ‘운영’ 탭에서"],
    ["off", "member", "관리자가 문서 공개를 허용하지 않았습니다."],
    ["archived", "owner", "보관한 채널의 문서는 공개할 수 없습니다."],
    ["not_allowed", "member", "문서를 요청한 사람과 관리자만 변경할 수 있습니다."],
  ] as const)("켤 수 없으면 이유만 — %s, %s", async (linkState, role, text) => {
    const dialog = await open({ linkState }, { ...ME, role });
    await waitFor(() => expect(dialog).toHaveTextContent(text));
    expect(within(dialog).queryByRole("button", { name: "링크로 공개" })).toBeNull();
  });
  it("켤 수 없는 사람에게도 공개 중인 것은 알리되 주소는 없다", async () => {
    const { path: _, ...link } = LINK;
    const dialog = await open({ linkState: "not_allowed", shared: true, link });
    expect(dialog).toHaveTextContent("까지 누구나 볼 수 있습니다.");
    expect(dialog).not.toHaveTextContent("/p/");
  });
});
