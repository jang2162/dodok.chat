import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/ui/toast";
import { DESKTOP_EVENT } from "./commands";
import { DesktopUpdateRow } from "./DesktopUpdateRow";

// 앱의 새 버전 줄 — 앱이 알린 값만 그리고, 누르면 인자 없이 물어봐 달라고만 한다

function stubTauri(answer: (cmd: string) => unknown) {
  const callbacks: ((data: unknown) => void)[] = [];
  const calls: [string, unknown][] = [];
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke: async (cmd: string, args?: unknown) => {
      calls.push([cmd, args]);
      return cmd.startsWith("plugin:event|") ? 0 : answer(cmd);
    },
    transformCallback: (cb: (data: unknown) => void) => callbacks.push(cb),
  });
  return {
    of: (cmd: string) => calls.filter(([c]) => c === cmd),
    listening: () =>
      calls.some(
        ([c, a]) =>
          c === "plugin:event|listen" && (a as { event: string }).event === DESKTOP_EVENT.updateChanged,
      ),
    emit: (payload: unknown) => act(() => callbacks.forEach((cb) => cb({ payload }))),
  };
}
const row = () => screen.queryByTestId("desktop-update");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(() => void vi.spyOn(toast, "info").mockReturnValue(""));

describe("새 버전 줄", () => {
  it("브라우저에는 없다", () => {
    render(<DesktopUpdateRow />);
    expect(row()).toBeNull();
  });

  it("받아 둔 버전이면 「업데이트」가 있고, 누르면 아무것도 넘기지 않고 묻게 한다", async () => {
    const app = stubTauri((cmd) => (cmd === "update_state" ? { version: "0.3.0", ready: true } : true));
    render(<DesktopUpdateRow />);
    expect(await screen.findByText("0.3.0")).toBeInTheDocument();
    expect(app.of("update_ask")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "업데이트 0.3.0" }));
    expect(app.of("update_ask")).toEqual([["update_ask", {}]]);
    // 「나중에」를 골라도 줄은 남는다
    expect(row()).not.toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("앱이 묻지 않으면(방금 「나중에」) 트레이로 안내한다", async () => {
    stubTauri((cmd) => (cmd === "update_state" ? { version: "0.3.0", ready: true } : false));
    render(<DesktopUpdateRow />);
    await userEvent.click(await screen.findByRole("button", { name: "업데이트 0.3.0" }));
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining("트레이"), { id: "desktop-update" });
  });

  it("앱 설정 창을 여는 앱이면 트레이 대신 그 창을 연다", async () => {
    const app = stubTauri((cmd) =>
      cmd === "update_state"
        ? { version: "0.3.0", ready: true }
        : cmd === "machine_info"
          ? { os: "macos", openSettings: true }
          : cmd === "open_app_settings",
    );
    const view = render(<DesktopUpdateRow />);
    await waitFor(() => expect(app.of("machine_info")).toHaveLength(1));
    await userEvent.click(await screen.findByRole("button", { name: "업데이트 0.3.0" }));
    await waitFor(() => expect(app.of("open_app_settings")).toEqual([["open_app_settings", {}]]));
    expect(toast.info).not.toHaveBeenCalled();
    view.unmount();

    const linux = stubTauri((cmd) =>
      cmd === "update_state"
        ? { version: "0.3.0", ready: false }
        : cmd === "machine_info"
          ? { os: "linux", openSettings: true }
          : cmd === "open_app_settings",
    );
    render(<DesktopUpdateRow />);
    await userEvent.click(await screen.findByRole("button", { name: "앱 설정 열기" }));
    expect(linux.of("open_app_settings")).toHaveLength(1);
    expect(linux.of("update_ask")).toEqual([]);
  });

  it("받아 두지 않았으면 버튼 없이 트레이로 안내한다", async () => {
    stubTauri((cmd) => (cmd === "update_state" ? { version: "0.3.0", ready: false } : null));
    render(<DesktopUpdateRow />);
    expect(await screen.findByText("트레이에서 설치")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("macOS 의 옛 앱에는 메뉴 막대라고 말한다", async () => {
    stubTauri((cmd) =>
      cmd === "update_state" ? { version: "0.3.0", ready: false } : { os: "macos", openDocument: true },
    );
    render(<DesktopUpdateRow />);
    expect(await screen.findByText("메뉴 막대에서 설치")).toBeInTheDocument();
  });

  it("켜 둔 동안 바뀌면 따라가고, 늦게 온 처음 답이 덮지 않는다", async () => {
    let answer: (v: unknown) => void = () => undefined;
    const app = stubTauri((cmd) => (cmd === "update_state" ? new Promise((r) => (answer = r)) : null));
    render(<DesktopUpdateRow />);
    await waitFor(() => expect(app.listening()).toBe(true));
    app.emit({ version: "0.3.1", ready: true });
    expect(screen.getByText("0.3.1")).toBeInTheDocument();
    await act(async () => answer(null));
    expect(row()).not.toBeNull();
    app.emit(null);
    expect(row()).toBeNull();
  });

  it("이 명령을 모르는 옛 앱이나 모르는 모양이면 없다", async () => {
    const old = stubTauri(() => Promise.reject(new Error("update_state not allowed")));
    const view = render(<DesktopUpdateRow />);
    await waitFor(() => expect(old.of("update_state")).toHaveLength(1));
    expect(row()).toBeNull();
    view.unmount();
    const odd = stubTauri(() => ({ version: 3 }));
    render(<DesktopUpdateRow />);
    await waitFor(() => expect(odd.of("update_state")).toHaveLength(1));
    odd.emit("0.3.0");
    expect(row()).toBeNull();
  });
});
