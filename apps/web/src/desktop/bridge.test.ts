import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopBadgeCount, desktopInvoke, isDesktop, onDesktopEvent } from "./bridge";

// 앱 다리(데스크톱 계획 Task 7) — `__TAURI_INTERNALS__` 를 감싼 얇은 모듈. 앱 밖(보통 브라우저)에서는 아무것도 부르지 않는다

type Callback = (data: unknown) => void;

/** Tauri 2.13 이 페이지에 넣는 것 중 다리가 쓰는 부분 — invoke·transformCallback·이벤트 해제 */
function stubTauri(invoke: (cmd: string, args?: unknown) => unknown = () => undefined) {
  const callbacks = new Map<number, Callback>();
  let next = 1;
  const internals = {
    invoke: vi.fn(async (cmd: string, args?: unknown) => invoke(cmd, args)),
    transformCallback: vi.fn((cb: Callback) => {
      const id = next++;
      callbacks.set(id, cb);
      return id;
    }),
  };
  const unregisterListener = vi.fn();
  vi.stubGlobal("__TAURI_INTERNALS__", internals);
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener });
  return { internals, callbacks, unregisterListener };
}

afterEach(() => vi.unstubAllGlobals());

describe("isDesktop", () => {
  it("isDesktop is false in a plain browser", () => {
    expect("__TAURI_INTERNALS__" in window).toBe(false);
    expect(isDesktop()).toBe(false);
  });

  it("앱 안이면(__TAURI_INTERNALS__ 가 있으면) 참", () => {
    stubTauri();
    expect(isDesktop()).toBe(true);
  });
});

describe("desktopInvoke", () => {
  it("desktopInvoke forwards command and args to __TAURI_INTERNALS__.invoke", async () => {
    const { internals } = stubTauri((cmd) => (cmd === "machine_info" ? { hostname: "mac" } : null));
    await expect(desktopInvoke("set_badge", { count: 3 })).resolves.toBeNull();
    await expect(desktopInvoke("machine_info")).resolves.toEqual({ hostname: "mac" });
    expect(internals.invoke.mock.calls).toEqual([
      ["set_badge", { count: 3 }],
      ["machine_info", {}],
    ]);
  });

  it("앱 밖이면 거절한다(unsupported) — 부를 함수가 없다", async () => {
    await expect(desktopInvoke("machine_info")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("명령의 거절({code,message})을 그대로 넘긴다", async () => {
    stubTauri(() => {
      throw { code: "origin_mismatch", message: "origin mismatch" };
    });
    await expect(desktopInvoke("runner_check", {})).rejects.toEqual({
      code: "origin_mismatch",
      message: "origin mismatch",
    });
  });
});

describe("onDesktopEvent", () => {
  it("plugin:event|listen 으로 듣고, 페이로드만 넘기며, 해제하면 리스너를 지운다", async () => {
    const { internals, callbacks, unregisterListener } = stubTauri((cmd) =>
      cmd === "plugin:event|listen" ? 42 : null,
    );
    const got: unknown[] = [];
    const off = onDesktopEvent("desktop://navigate", (p) => got.push(p));
    await vi.waitFor(() => expect(internals.invoke).toHaveBeenCalledTimes(1));
    const [cmd, args] = internals.invoke.mock.calls[0] as [string, { event: string; handler: number }];
    expect(cmd).toBe("plugin:event|listen");
    expect(args).toMatchObject({ event: "desktop://navigate", target: { kind: "Any" } });
    callbacks.get(args.handler)?.({ event: "desktop://navigate", id: 42, payload: { url: "/c/x" } });
    expect(got).toEqual([{ url: "/c/x" }]);

    off();
    await vi.waitFor(() =>
      expect(internals.invoke).toHaveBeenCalledWith("plugin:event|unlisten", {
        event: "desktop://navigate",
        eventId: 42,
      }),
    );
    expect(unregisterListener).toHaveBeenCalledWith("desktop://navigate", 42);
  });

  it("listen 이 끝나기 전에 해제해도 붙은 뒤 곧바로 푼다", async () => {
    let resolveListen: (id: number) => void = () => {};
    const { internals } = stubTauri((cmd) =>
      cmd === "plugin:event|listen" ? new Promise<number>((r) => (resolveListen = r)) : null,
    );
    const off = onDesktopEvent("desktop://open-runner-connect", () => {});
    off();
    resolveListen(7);
    await vi.waitFor(() =>
      expect(internals.invoke).toHaveBeenCalledWith("plugin:event|unlisten", {
        event: "desktop://open-runner-connect",
        eventId: 7,
      }),
    );
  });

  it("앱 밖이면 아무것도 하지 않는 해제 함수", () => {
    expect(() => onDesktopEvent("desktop://navigate", () => {})()).not.toThrow();
  });
});

describe("desktopBadgeCount", () => {
  const A = "0190a000-0000-7000-8000-00000000000a";
  const B = "0190a000-0000-7000-8000-00000000000b";
  const ARCHIVED = "0190a000-0000-7000-8000-00000000000c";
  const entry = (channelId: string, mentions: number) => ({
    channelId,
    lastReadSeq: 0,
    seenSeq: 0,
    unread: mentions > 0,
    mentions,
  });

  it("desktopBadgeCount sums mentions and skips archived channels and caps at 99", () => {
    const live = { [A]: true as const, [B]: true as const };
    expect(desktopBadgeCount({ s1: entry(A, 2), s2: entry(A, 1), s3: entry(B, 4) }, live)).toBe(7);
    // 보관한 채널(목록에 없는 채널)의 항목은 세지 않는다
    expect(desktopBadgeCount({ s1: entry(A, 2), s4: entry(ARCHIVED, 9) }, live)).toBe(2);
    expect(desktopBadgeCount({ s1: entry(A, 60), s3: entry(B, 60) }, live)).toBe(99);
    expect(desktopBadgeCount({}, live)).toBe(0);
  });
});
