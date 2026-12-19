import type { Conversation, SessionLayout, SessionLayoutView } from "@dodok/shared";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { attachHandlers } from "@/realtime/handlers";
import { createSubscriptions } from "@/realtime/subscriptions";
import { createFakeSocket } from "../../../test/fakeSocket";
import { CH, CH2, msg, uid, USER } from "../../../test/fixtures";
import { conversationOf, json } from "../../../test/shellApi";
import { type ConversationPages, forgetConversations, noteConversationActivity } from "./cache";
import { pinSession, unpinSession } from "./sessionLayout";
import {
  holdSessionLayout,
  SESSION_LAYOUT_SAVE_FAILED_TEXT,
  useSessionLayout,
  useSessionLayoutLease,
  useUpdateSessionLayout,
} from "./sessionLayoutQueries";

// 세션 배치의 받기·저장·실시간(세션 그룹 계획 Task 3) — 실제 핸들러를 같은 QueryClient 에 붙인다

const [A, B, C] = [uid(5_001), uid(5_002), uid(5_003)];
const G1 = uid(9_001);
const at = (min: number) => new Date(Date.UTC(2027, 0, 15, 8, min)).toISOString();
/** 응답은 스키마를 지난다 — 셸 픽스처의 만든 이 "u" 는 UUID 가 아니다 */
const conv = (id: string, over: Partial<Conversation> = {}) =>
  conversationOf(CH, {
    id,
    title: `세션-${id.slice(-1)}`,
    createdBy: { type: "user", id: USER },
    createdAt: at(0),
    ...over,
  });
const layoutOf = (pinned: string[], items: string[] = []): SessionLayout => ({
  pinned,
  groups: [{ id: G1, name: "그룹", collapsed: false, items }],
});

type Put = { channelId: string; body: SessionLayout; reply: (r: Response) => void };
let views: Record<string, SessionLayoutView>;
let gets: string[];
let puts: Put[];
let qc: QueryClient;
let toastError: MockInstance<typeof toast.error>;
let detach: () => void;
let fake: ReturnType<typeof createFakeSocket>;

beforeEach(() => {
  views = {};
  gets = [];
  puts = [];
  toastError = vi.spyOn(toast, "error");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const id = /^\/api\/v1\/channels\/([^/]+)\/session-layout$/.exec(url)?.[1];
      if (id === undefined) return json(404, { code: "NOT_FOUND", message: url });
      if ((init?.method ?? "GET") === "GET") {
        gets.push(id);
        return json(200, views[id] ?? { layout: { pinned: [], groups: [] }, conversations: [] });
      }
      return new Promise<Response>((reply) => {
        puts.push({ channelId: id, body: JSON.parse(String(init?.body)) as SessionLayout, reply });
      });
    }),
  );
  qc = createQueryClient(() => undefined);
  fake = createFakeSocket();
  fake.socket.connected = true;
  fake.socket.active = true;
  detach = attachHandlers(fake.wire, {
    queryClient: qc,
    subscriptions: createSubscriptions({ socket: fake.wire, queryClient: qc }),
    onUnauthorized: () => undefined,
    notify: {
      currentChannelId: () => undefined,
      currentConversationId: () => undefined,
      openActivity: () => {},
    },
  });
});
afterEach(() => {
  detach();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={qc}>{children}</QueryClientProvider>
);
const cached = (channelId = CH) => qc.getQueryData<SessionLayoutView>(qk.sessionLayout(channelId));
const known = (id: string) => cached()?.conversations.find((c) => c.id === id);
const emit = (event: string, ...payload: unknown[]) => act(() => fake.serverEmit(event, ...payload));
/** 화면처럼 배치를 받고 바꾸는 훅을 띄운다 */
async function open(channelId = CH) {
  const hook = renderHook(
    ({ id }: { id: string }) => {
      useSessionLayoutLease(id);
      return { query: useSessionLayout(id), update: useUpdateSessionLayout(id) };
    },
    { wrapper, initialProps: { id: channelId } },
  );
  await waitFor(() => expect(hook.result.current.query.data).toBeDefined());
  return hook;
}
const seedList = (conversations: Conversation[]) =>
  qc.setQueryData<ConversationPages>(qk.conversationList(CH, "open", ""), {
    pages: [{ conversations }],
    pageParams: [undefined],
  });
const listInvalidated = () => qc.getQueryState(qk.conversationList(CH, "open", ""))?.isInvalidated;

describe("배치와 함께 받은 세션 — 실시간 반영", () => {
  beforeEach(() => {
    views[CH] = { layout: layoutOf([A], [B]), conversations: [conv(A), conv(B)] };
  });

  it("conversation.updated — 제목·닫힘·다시 열기가 그 줄에 반영되고, 배치에 없는 세션은 더하지 않는다", async () => {
    await open();
    emit("conversation.updated", { conversation: conv(A, { title: "새 제목" }) });
    expect(known(A)?.title).toBe("새 제목");
    emit("conversation.updated", { conversation: conv(A, { closedAt: at(5) }) });
    expect(known(A)?.closedAt).toBe(at(5));
    emit("conversation.updated", { conversation: conv(A) });
    expect(known(A)?.closedAt).toBeUndefined();
    emit("conversation.updated", { conversation: conv(C) });
    expect(cached()?.conversations.map((c) => c.id)).toEqual([A, B]);
    expect(cached()?.layout).toEqual(layoutOf([A], [B]));
  });

  it("새 글은 그 줄의 활동 시각을 올리고 시스템 글은 올리지 않는다 — 그 세션이 목록에 없어도 목록을 다시 받지 않는다", async () => {
    await open();
    seedList([conv(C)]);
    noteConversationActivity(qc, msg(9, { conversationId: A, kind: "system", createdAt: at(20) }));
    expect(known(A)?.lastMessageAt).toBeUndefined();
    noteConversationActivity(qc, msg(10, { conversationId: A, createdAt: at(21) }));
    expect(known(A)).toMatchObject({ lastMessageAt: at(21), lastSeq: 10 });
    expect(listInvalidated()).toBe(false);
    // 배치에도 목록에도 없는 세션은 지금처럼 다시 받는다
    noteConversationActivity(qc, msg(11, { conversationId: uid(5_009), createdAt: at(22) }));
    expect(listInvalidated()).toBe(true);
  });

  it("목록에서 지운 세션은 배치와 받은 세션 양쪽에서 빠진다", async () => {
    await open();
    act(() => forgetConversations(qc, CH, [A]));
    expect(cached()).toEqual({ layout: layoutOf([], [B]), conversations: [conv(B)] });
  });
});

describe("me.sessionLayout", () => {
  beforeEach(() => {
    views[CH] = { layout: layoutOf([A]), conversations: [conv(A)] };
  });

  it("아는 세션뿐이면 곧바로 그리고 다시 받지 않는다", async () => {
    await open();
    emit("me.sessionLayout", { channelId: CH, layout: layoutOf([], [A]) });
    expect(cached()?.layout).toEqual(layoutOf([], [A]));
    await act(async () => undefined);
    expect(gets).toEqual([CH]);
  });

  it("모르는 세션을 실어 오면 그 채널의 배치를 한 번 다시 받아 그 세션을 안다", async () => {
    await open();
    const next = layoutOf([A, B]);
    views[CH] = { layout: next, conversations: [conv(A), conv(B, { title: "다른 탭이 넣음" })] };
    emit("me.sessionLayout", { channelId: CH, layout: next });
    expect(cached()?.layout).toEqual(next);
    await waitFor(() => expect(known(B)?.title).toBe("다른 탭이 넣음"));
    expect(gets).toEqual([CH, CH]);
  });

  it("끌기 중(hold)에 온 배치는 놓은 뒤 그린다 — 그동안 다시 받은 것도 배치를 바꾸지 않는다", async () => {
    await open();
    const release = holdSessionLayout(qc, CH);
    const next = layoutOf([B, A]);
    views[CH] = { layout: next, conversations: [conv(A), conv(B)] };
    emit("me.sessionLayout", { channelId: CH, layout: next });
    await waitFor(() => expect(known(B)).toBeDefined());
    expect(cached()?.layout).toEqual(layoutOf([A]));
    act(release);
    expect(cached()?.layout).toEqual(next);
  });

  it("받은 적 없는 채널·모양이 틀린 배치는 무시한다", async () => {
    await open();
    emit("me.sessionLayout", { channelId: CH2, layout: layoutOf([B]) });
    emit("me.sessionLayout", { channelId: CH, layout: { pinned: "x" } });
    await act(async () => undefined);
    expect(cached(CH2)).toBeUndefined();
    expect(cached()?.layout).toEqual(layoutOf([A]));
    expect(gets).toEqual([CH]);
  });
});

describe("저장", () => {
  beforeEach(() => {
    views[CH] = { layout: layoutOf([A]), conversations: [conv(A)] };
    views[CH2] = { layout: layoutOf([]), conversations: [] };
  });

  it("배치만 보내고, 넘긴 세션은 곧바로 안다 — 빼도 받은 세션은 줄이지 않는다", async () => {
    const { result } = await open();
    act(() => result.current.update((l) => pinSession(l, B), conv(B)));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({ channelId: CH, body: layoutOf([A, B]) });
    expect(cached()).toEqual({ layout: layoutOf([A, B]), conversations: [conv(A), conv(B)] });
    // 자기 저장의 메아리로는 다시 받지 않는다
    emit("me.sessionLayout", { channelId: CH, layout: layoutOf([A, B]) });
    await act(async () => puts[0]?.reply(json(200, layoutOf([A, B]))));
    act(() => result.current.update((l) => unpinSession(l, A)));
    await waitFor(() => expect(puts).toHaveLength(2));
    await act(async () => puts[1]?.reply(json(200, layoutOf([B]))));
    expect(cached()).toEqual({ layout: layoutOf([B]), conversations: [conv(A), conv(B)] });
    expect(gets).toEqual([CH]);
  });

  it("실패하면 되돌리고 토스트", async () => {
    const { result } = await open();
    act(() => result.current.update((l) => unpinSession(l, A)));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(cached()?.layout).toEqual(layoutOf([]));
    await act(async () => puts[0]?.reply(json(500, { code: "INTERNAL", message: "x" })));
    await waitFor(() => expect(cached()?.layout).toEqual(layoutOf([A])));
    expect(SESSION_LAYOUT_SAVE_FAILED_TEXT).toBe("세션 그룹을 저장하지 못했습니다");
    expect(toastError).toHaveBeenCalledWith(SESSION_LAYOUT_SAVE_FAILED_TEXT, expect.anything());
  });

  it("[Review Focus 4] A 채널의 저장이 나가 있는 동안 B 로 옮겨 저장해도 서로 건드리지 않는다", async () => {
    const hook = await open();
    act(() => hook.result.current.update((l) => unpinSession(l, A)));
    await waitFor(() => expect(puts).toHaveLength(1));
    hook.rerender({ id: CH2 });
    await waitFor(() => expect(cached(CH2)).toBeDefined());
    const other = conv(C, { channelId: CH2 });
    act(() => hook.result.current.update((l) => pinSession(l, C), other));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toMatchObject({ channelId: CH2, body: layoutOf([C]) });
    await act(async () => puts[0]?.reply(json(500, { code: "INTERNAL", message: "x" })));
    await waitFor(() => expect(cached()?.layout).toEqual(layoutOf([A])));
    expect(cached(CH2)).toEqual({ layout: layoutOf([C]), conversations: [other] });
    await act(async () => puts[1]?.reply(json(200, layoutOf([C]))));
    expect(cached(CH2)?.layout).toEqual(layoutOf([C]));
    expect(cached()?.layout).toEqual(layoutOf([A]));
  });
});

describe("다시 받기", () => {
  it("다시 붙으면 떠 있는 배치를 다시 받는다", async () => {
    await open();
    emit("connect");
    expect(gets).toEqual([CH]);
    emit("connect");
    await waitFor(() => expect(gets).toEqual([CH, CH]));
  });

  it("채널을 떠났다 돌아오면 다시 받는다 — 떠난 동안 그 채널의 제목·닫힘은 오지 않는다", async () => {
    const hook = await open();
    hook.rerender({ id: CH2 });
    await waitFor(() => expect(gets).toEqual([CH, CH2]));
    hook.rerender({ id: CH });
    await waitFor(() => expect(gets).toEqual([CH, CH2, CH]));
  });
});
