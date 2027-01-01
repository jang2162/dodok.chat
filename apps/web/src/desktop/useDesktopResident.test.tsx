import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "@/app/queryClient";
import { resetClientState } from "@/app/session";
import { useUnread } from "@/features/reads/useUnread";
import { NotificationsPage } from "@/features/settings-shell/NotificationsPage";
import { WireProvider } from "@/realtime/WireProvider";
import { createdSockets } from "../../test/fakeSocket";
import { USER, uid } from "../../test/fixtures";
import { DesktopResident, type ResidentRouter } from "./useDesktopResident";

// 앱 안 상주(데스크톱 계획 Task 7) — wire 알림 → 네이티브 알림, 안 읽음 → 배지·트레이, 알림 누르기 → 이동, 웹 푸시 건너뛰기

vi.mock("@/pwa/push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/pwa/push")>()),
  syncPushSubscription: vi.fn(async () => {}),
  dropLocalPush: vi.fn(async () => {}),
}));
const push = await import("@/pwa/push");

type Callback = (data: unknown) => void;
type Call = [string, Record<string, unknown> | undefined];

/** Tauri 2.13 이 페이지에 넣는 것 중 다리가 쓰는 부분. 명령 답은 `answer` 가 정한다(throw 면 거절) */
function stubTauri(
  answer: (cmd: string, args?: Record<string, unknown>) => unknown = (cmd) =>
    cmd === "runner_service" ? { state: "not_registered", output: "" } : null,
) {
  const callbacks = new Map<number, Callback>();
  const listeners = new Map<string, number>();
  let next = 1;
  const calls: Call[] = [];
  const internals = {
    invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push([cmd, args]);
      if (cmd === "plugin:event|listen") {
        listeners.set(String(args?.event), Number(args?.handler));
        return Number(args?.handler);
      }
      if (cmd === "plugin:event|unlisten") return null;
      return answer(cmd, args);
    }),
    transformCallback: (cb: Callback) => {
      const id = next++;
      callbacks.set(id, cb);
      return id;
    },
  };
  vi.stubGlobal("__TAURI_INTERNALS__", internals);
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: () => {} });
  return {
    calls,
    /** 이 명령으로 보낸 인자들 */
    argsOf: (cmd: string) => calls.filter(([c]) => c === cmd).map(([, a]) => a),
    /** 네이티브가 이벤트를 보낸다 */
    emit(event: string, payload: unknown) {
      const handler = listeners.get(event);
      if (handler === undefined) throw new Error(`no listener for ${event}`);
      callbacks.get(handler)?.({ event, id: handler, payload });
    },
    listening: (event: string) => listeners.has(event),
  };
}

const ME = { user: { id: USER, handle: "owner" }, workspaceId: uid(3), role: "owner" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

let queryClient: QueryClient;
let router: ResidentRouter & { navigate: ReturnType<typeof vi.fn> };

beforeEach(() => {
  queryClient = createQueryClient(() => {});
  useUnread.getState().reset();
  router = {
    navigate: vi.fn(async () => {}),
    state: { location: { pathname: "/" } },
    subscribe: () => () => {},
  };
  vi.mocked(push.syncPushSubscription).mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async () => json(200, ME)),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Tree({ children, resident = true }: { children?: ReactNode; resident?: boolean }) {
  return (
    <QueryClientProvider client={queryClient}>
      <WireProvider
        onUnauthorized={() => {}}
        notify={{
          currentChannelId: () => undefined,
          currentConversationId: () => undefined,
          openActivity: () => {},
        }}
      >
        {resident && <DesktopResident router={router} />}
        {children}
      </WireProvider>
    </QueryClientProvider>
  );
}

const CH_A = uid(30);
const CH_B = uid(31);

describe("알림", () => {
  it("me.notify calls notify with title body url tag", async () => {
    const tauri = stubTauri();
    render(<Tree />);
    await waitFor(() => expect(createdSockets[0]?.isListening("me.notify")).toBe(true));
    const notification = {
      kind: "mention",
      channelId: CH_A,
      title: "#일반 — mia",
      body: "@owner 확인 부탁",
      url: `/c/${CH_A}`,
      tag: `mention:${CH_A}`,
    };
    act(() => createdSockets[0]?.serverEmit("me.notify", { notification }));
    await waitFor(() =>
      expect(tauri.argsOf("notify")).toEqual([
        { title: "#일반 — mia", body: "@owner 확인 부탁", url: `/c/${CH_A}`, tag: `mention:${CH_A}` },
      ]),
    );
  });

  it("desktop://navigate routes to the given path — 채널 경로만, 그 밖은 /", async () => {
    const tauri = stubTauri();
    render(<Tree />);
    await waitFor(() => expect(tauri.listening("desktop://navigate")).toBe(true));
    act(() => tauri.emit("desktop://navigate", { url: `/c/${CH_A}` }));
    expect(router.navigate).toHaveBeenLastCalledWith({ href: `/c/${CH_A}` });
    act(() => tauri.emit("desktop://navigate", { url: "//evil.example.com/c" }));
    expect(router.navigate).toHaveBeenLastCalledWith({ href: "/" });
    act(() => tauri.emit("desktop://navigate", null));
    expect(router.navigate).toHaveBeenLastCalledWith({ href: "/" });
  });
});

describe("세션이 만료되면", () => {
  const signedIn = async () => {
    const tauri = stubTauri();
    render(<Tree />);
    await waitFor(() => expect(createdSockets).toHaveLength(1));
    return tauri;
  };

  it("「다시 로그인하세요」 를 한 번 알린다 — 401 이 겹쳐 와도", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const tauri = await signedIn();
    act(() => resetClientState(queryClient, "expired"));
    act(() => resetClientState(queryClient, "expired"));
    expect(tauri.argsOf("notify")).toEqual([
      {
        title: "다시 로그인하세요",
        body: "로그인이 만료되어 알림을 받을 수 없습니다.",
        url: "/",
        tag: "signed-out",
      },
    ]);
  });

  it("로그아웃했거나 앱을 보고 있으면 알리지 않는다", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const tauri = await signedIn();
    act(() => resetClientState(queryClient, "left"));
    await waitFor(() => expect(createdSockets).toHaveLength(2));
    focus.mockReturnValue(true);
    act(() => resetClientState(queryClient, "expired"));
    expect(tauri.argsOf("notify")).toEqual([]);
  });
});

describe("배지·트레이", () => {
  it("badge updates when unread changes — 멘션 합, 보관 채널 제외, 스냅숏 전에는 0", async () => {
    const tauri = stubTauri((cmd) => (cmd === "runner_service" ? { state: "running", output: "" } : null));
    render(<Tree />);
    await waitFor(() => expect(tauri.argsOf("set_badge")).toEqual([{ count: 0 }]));

    act(() =>
      useUnread.getState().applySnapshot({
        conversations: [
          {
            conversationId: uid(20),
            channelId: CH_A,
            lastReadSeq: 0,
            latestSeq: 3,
            unread: true,
            mentions: 2,
          },
          {
            conversationId: uid(21),
            channelId: CH_B,
            lastReadSeq: 0,
            latestSeq: 3,
            unread: true,
            mentions: 1,
          },
          // 보관한 채널(스냅숏의 channels 에 없음)
          {
            conversationId: uid(22),
            channelId: uid(12),
            lastReadSeq: 0,
            latestSeq: 3,
            unread: true,
            mentions: 5,
          },
        ],
        channels: [CH_A, CH_B],
      }),
    );
    await waitFor(() => expect(tauri.argsOf("set_badge").at(-1)).toEqual({ count: 3 }));
    await waitFor(() => expect(tauri.argsOf("tray_update").at(-1)).toEqual({ unread: 3, runner: "running" }));

    act(() => useUnread.getState().reset());
    await waitFor(() => expect(tauri.argsOf("set_badge").at(-1)).toEqual({ count: 0 }));
  });

  it("tray runner state polls runner_service status every 60s and sends null on failure", async () => {
    vi.useFakeTimers();
    let fail = false;
    const tauri = stubTauri((cmd) => {
      if (cmd !== "runner_service") return null;
      if (fail) throw { code: "unsupported", message: "Windows 지원 예정" };
      return { state: "stopped", output: "" };
    });
    render(<Tree />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(tauri.argsOf("runner_service")).toEqual([{ action: "status" }]);
    expect(tauri.argsOf("tray_update").at(-1)).toMatchObject({ runner: "stopped" });

    fail = true;
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(tauri.argsOf("runner_service")).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(tauri.argsOf("runner_service")).toHaveLength(2);
    expect(tauri.argsOf("tray_update").at(-1)).toMatchObject({ runner: null });
    // 무거운 점검(로그인 셸)은 상주가 부르지 않는다
    expect(tauri.argsOf("runner_check")).toEqual([]);
  });
});

describe("정리", () => {
  it("언마운트하면 러너 상태 폴링과 me.notify 리스너가 남지 않는다 — 소켓은 그대로 살아 있어도", async () => {
    vi.useFakeTimers();
    const tauri = stubTauri();
    const view = render(<Tree />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    // 상주가 듣는 소켓 — WireProvider 의 지금 소켓(마지막에 만든 것)
    const socket = createdSockets.at(-1);
    expect(socket).toBeDefined();
    expect(tauri.argsOf("runner_service")).toHaveLength(1);
    const notification = {
      kind: "mention",
      channelId: CH_A,
      title: "#일반 — mia",
      body: "확인",
      url: `/c/${CH_A}`,
      tag: `mention:${CH_A}`,
    };
    act(() => socket?.serverEmit("me.notify", { notification }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(tauri.argsOf("notify")).toHaveLength(1);

    // 상주만 내린다 — WireProvider(소켓)는 남는다
    view.rerender(<Tree resident={false} />);
    await act(() => vi.advanceTimersByTimeAsync(3 * 60_000));
    expect(tauri.argsOf("runner_service")).toHaveLength(1);
    // 상주가 듣던 소켓에도, 그 사이 WireProvider 가 새로 만든 소켓이 있으면 그것에도 — 어느 쪽도 알림을 넘기지 않는다
    for (const s of new Set([socket, createdSockets.at(-1)]))
      act(() => s?.serverEmit("me.notify", { notification }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(tauri.argsOf("notify")).toHaveLength(1);
  });
});

describe("웹 푸시", () => {
  it("push subscription sync is skipped inside the app", async () => {
    stubTauri();
    render(<Tree />);
    await waitFor(() => expect(createdSockets).toHaveLength(1));
    expect(push.syncPushSubscription).not.toHaveBeenCalled();
  });

  it("브라우저(앱 밖)에서는 그대로 동기화한다", async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <WireProvider
          onUnauthorized={() => {}}
          notify={{
            currentChannelId: () => undefined,
            currentConversationId: () => undefined,
            openActivity: () => {},
          }}
        >
          {null}
        </WireProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(push.syncPushSubscription).toHaveBeenCalledWith(USER));
  });

  it("알림 설정 탭은 앱 안이면 앱 알림을 쓴다는 한 줄만 — 푸시 켜기 단추가 없다", async () => {
    stubTauri();
    render(
      <QueryClientProvider client={queryClient}>
        <NotificationsPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("데스크톱 앱은 앱 알림을 사용합니다")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "푸시 알림 켜기" })).toBeNull();
  });
});
