import type { Message } from "@dodok/shared";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { useJumpStore } from "@/features/messages/jumpTarget";
import { emptyTimeline, type Timeline } from "@/features/messages/timeline";
import { attachHandlers } from "@/realtime/handlers";
import { createSubscriptions } from "@/realtime/subscriptions";
import { setChannelSeq } from "@/realtime/timelineCache";
import { useWireStatus } from "@/realtime/wire";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket } from "../../../test/fakeSocket";
import { AGENT, CH, msg } from "../../../test/fixtures";
import { DEV } from "../../../test/messages";
import { stubScrollLayout } from "../../../test/scrollLayout";
import { channelOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";
import type { LinkedMessageView } from "./messageLink";
import { applyMessageResult } from "./useMessageMutations";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));
vi.mock("@/ui/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/toast")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));

const RECT = { width: 800, height: 600 };
const range = (from: number, to: number): Message[] =>
  Array.from({ length: to - from + 1 }, (_, i) => msg(from + i, { bodyMd: `본문 ${from + i}` }));
const viewOf = (m: Message): LinkedMessageView => ({
  message: m,
  channelKind: "channel",
  channelName: "general",
  conversationTitle: "이전 대화",
});

let restore: Array<() => void>;
let routes: Map<string, () => Response>;
let fetchMock: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
beforeEach(() => {
  restore = [stubEditorDom(), stubScrollLayout(RECT)];
  wire.socket = createFakeSocket().wire;
  useWireStatus.getState().setStatus("connected");
  routes = new Map();
  fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    if (url === "/api/v1/auth/me") return json(200, ME);
    if (url === "/api/v1/orgs/default/agents") return json(200, { agents: [DEV] });
    if (url === "/api/v1/orgs/default/channels")
      return json(200, { channels: [channelOf(CH, { name: "general" })] });
    const r = routes.get(url);
    if (r) return r();
    if (url.startsWith("/api/v1/messages/"))
      return json(404, { code: "NOT_FOUND", message: "message not found" });
    return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: url });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  for (const fn of restore) fn();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
  useJumpStore.setState({ targets: {} });
});

/** 채널 CH 에 들어가 구독 응답까지 받은 상태(루트 60~100, lastSeq 100) */
function subscribedClient() {
  const qc = createQueryClient(() => {});
  qc.setQueryData<Timeline>(qk.timeline(CH, CH), {
    ...emptyTimeline(),
    items: range(60, 100),
    hasOlder: true,
    lastSeq: 100,
  });
  setChannelSeq(qc, CH, 100);
  return qc;
}

const linkTo = (m: Message) => `${window.location.origin}/c/${m.channelId}/s/${m.conversationId}?m=${m.id}`;
const cards = () => screen.queryAllByRole("button", { name: /^링크한 메시지, / });

/** 맨 아래(101)에 링크 글을 둔 채널 */
function withLinkPost(bodyMd: string) {
  const qc = subscribedClient();
  qc.setQueryData<Timeline>(qk.timeline(CH, CH), (t) => ({
    ...t!,
    items: [...t!.items, msg(101, { bodyMd })],
    lastSeq: 101,
  }));
  setChannelSeq(qc, CH, 101);
  return qc;
}

describe("보낸 글의 인용 카드", () => {
  it("작성자·「# 채널 · 세션 제목 · 시각」·본문 첫 2줄(멘션 @핸들, 마크다운 걷음), 누르면 그 메시지로 가 강조", async () => {
    const target: Message = {
      // 셸의 사람 목록은 id "u" 의 「주인」 하나 — 픽스처의 uuid 검사를 지난 뒤 바꾼다
      ...msg(80, { bodyMd: `**스키마** 변경안 <@a:${AGENT}>\n\n---\n둘째 줄\n셋째 줄` }),
      authorId: ME.user.id,
    };
    routes.set(`/api/v1/orgs/default/messages/${target.id}`, () => json(200, viewOf(target)));
    const { router } = renderRoute(`/c/${CH}/s/${CH}`, withLinkPost(`이거 봐 [글](${linkTo(target)}).`));
    const [card] = await waitFor(() => {
      const found = cards();
      expect(found).toHaveLength(1);
      return found;
    });
    expect(card).toHaveTextContent("# general · 이전 대화 ·");
    expect(card).toHaveAccessibleName(`링크한 메시지, 주인: 스키마 변경안 @dev\n둘째 줄`);
    await userEvent.click(card!);
    await waitFor(() =>
      expect(screen.getByText("본문 80").closest("[data-index]")).toHaveAttribute("data-highlighted", "true"),
    );
    expect(router.state.location.search).not.toHaveProperty("m");
  });

  it("지운 글을 가리키면 미리보기 자리에 「삭제된 메시지입니다」(메시지 수정·삭제 스펙 5.5)", async () => {
    const target: Message = {
      ...msg(80, { bodyMd: "", deletedAt: "2027-01-15T09:00:00.000Z" }),
      authorId: ME.user.id,
    };
    routes.set(`/api/v1/orgs/default/messages/${target.id}`, () => json(200, viewOf(target)));
    renderRoute(`/c/${CH}/s/${CH}`, withLinkPost(`이거 봐 [글](${linkTo(target)}).`));
    const [card] = await waitFor(() => {
      const found = cards();
      expect(found).toHaveLength(1);
      return found;
    });
    expect(card).toHaveTextContent("삭제된 메시지입니다");
    expect(card).toHaveAccessibleName("링크한 메시지, 주인: 삭제된 메시지입니다");
  });

  it("카드를 띄운 뒤 그 글이 고쳐지거나 지워지면(wire message.updated) 카드가 새 본문·「삭제된 메시지입니다」로 바뀐다 — 다시 받지 않는다", async () => {
    const target: Message = { ...msg(80, { bodyMd: "옛 본문 첫 줄\n옛 둘째 줄" }), authorId: ME.user.id };
    routes.set(`/api/v1/orgs/default/messages/${target.id}`, () => json(200, viewOf(target)));
    const qc = withLinkPost(`이거 봐 ${linkTo(target)}`);
    const fake = createFakeSocket();
    fake.onAck("channel.unsubscribe", () => ({ ok: true, data: null }));
    const subscriptions = createSubscriptions({ socket: fake.wire, queryClient: qc });
    const detach = attachHandlers(fake.wire, {
      queryClient: qc,
      subscriptions,
      onUnauthorized: () => {},
      notify: { currentChannelId: () => CH, currentConversationId: () => CH, openActivity: () => {} },
    });
    restore.push(detach);
    renderRoute(`/c/${CH}/s/${CH}`, qc);
    await waitFor(() => expect(cards()[0]).toHaveTextContent("옛 본문 첫 줄"));
    const fetched = () =>
      fetchMock.mock.calls.filter((c) => String(c[0]) === `/api/v1/orgs/default/messages/${target.id}`)
        .length;
    expect(fetched()).toBe(1);

    act(() =>
      fake.serverEmit("message.updated", {
        message: { ...target, bodyMd: "고친 본문", editedAt: "2027-01-15T09:00:00.000Z" },
      }),
    );
    await waitFor(() => expect(cards()[0]).toHaveAccessibleName("링크한 메시지, 주인: 고친 본문"));

    act(() =>
      fake.serverEmit("message.updated", {
        message: { ...target, bodyMd: "", deletedAt: "2027-01-15T09:01:00.000Z" },
      }),
    );
    await waitFor(() => expect(cards()[0]).toHaveAccessibleName("링크한 메시지, 주인: 삭제된 메시지입니다"));
    expect(cards()[0]).not.toHaveTextContent("옛 본문");
    expect(fetched()).toBe(1);
  });

  it("이 탭에서 지운 글(DELETE 응답 — applyMessageResult)도 그 자리의 카드를 「삭제된 메시지입니다」로", async () => {
    const target: Message = { ...msg(80, { bodyMd: "옛 본문" }), authorId: ME.user.id };
    routes.set(`/api/v1/orgs/default/messages/${target.id}`, () => json(200, viewOf(target)));
    const qc = withLinkPost(`이거 봐 ${linkTo(target)}`);
    renderRoute(`/c/${CH}/s/${CH}`, qc);
    await waitFor(() => expect(cards()[0]).toHaveTextContent("옛 본문"));
    act(() => applyMessageResult(qc, { ...target, bodyMd: "", deletedAt: "2027-01-15T09:01:00.000Z" }));
    await waitFor(() => expect(cards()[0]).toHaveAccessibleName("링크한 메시지, 주인: 삭제된 메시지입니다"));
  });

  it("보는 사람이 못 읽는 메시지(404)면 카드 없이 링크 글만", async () => {
    const hidden = msg(70);
    const qc = withLinkPost(`비밀 ${linkTo(hidden)}`);
    renderRoute(`/c/${CH}/s/${CH}`, qc);
    await screen.findByText(/비밀/);
    await waitFor(() => expect(qc.getQueryState(["message", hidden.id])?.status).toBe("success"));
    expect(cards()).toHaveLength(0);
  });

  it("링크가 넷이면 카드 셋", async () => {
    const targets = [81, 82, 83, 84].map((n) => msg(n));
    for (const m of targets) routes.set(`/api/v1/orgs/default/messages/${m.id}`, () => json(200, viewOf(m)));
    renderRoute(`/c/${CH}/s/${CH}`, withLinkPost(targets.map(linkTo).join(" ")));
    await waitFor(() => expect(cards()).toHaveLength(3));
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).not.toContain(
      `/api/v1/orgs/default/messages/${targets[3]!.id}`,
    );
  });
});
