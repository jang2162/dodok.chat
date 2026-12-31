import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/ui/toast";
import { AppSettingsCard, AppSettingsRow } from "./AppSettings";

// 앱 설정 창으로 가는 길 — 누를 때만, 인자 없이 창을 열어 달라고만 한다

function stubTauri(info: unknown, opens: unknown = true) {
  const calls: [string, unknown][] = [];
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke: async (cmd: string, args?: unknown) => {
      calls.push([cmd, args]);
      if (cmd === "machine_info") return info;
      if (opens instanceof Error) throw opens;
      return opens;
    },
    transformCallback: () => 1,
  });
  return () => calls.filter(([cmd]) => cmd !== "machine_info");
}
const NEW = { hostname: "mac", os: "macos", appVersion: "0.3.0-preview.3", openSettings: true };
const { openSettings: _, ...OLD } = { ...NEW, appVersion: "0.3.0-preview.2" };
const rows = () =>
  render(
    <ul>
      <AppSettingsRow large={false} />
    </ul>,
  );

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(() => void vi.spyOn(toast, "info").mockReturnValue(""));

describe("설정 목록의 「데스크톱 앱」", () => {
  it("브라우저에는 없다", () => {
    rows();
    expect(screen.queryByText("데스크톱 앱")).toBeNull();
  });

  it("누르면 창을 열고, 그 전에는 아무것도 부르지 않는다", async () => {
    const calls = stubTauri(NEW);
    rows();
    const button = await screen.findByRole("button", { name: "데스크톱 앱" });
    expect(calls()).toEqual([]);
    await userEvent.click(button);
    expect(calls()).toEqual([["open_app_settings", {}]]);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it.each([
    ["앱이 열지 않으면", false],
    ["명령이 거절되면", new Error("not allowed")],
  ])("%s 여는 곳을 알린다", async (_name, opens) => {
    stubTauri(NEW, opens);
    rows();
    await userEvent.click(await screen.findByRole("button", { name: "데스크톱 앱" }));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith("메뉴 막대의 dodok 아이콘에서 앱 설정을 여세요.", {
        id: "app-settings",
      }),
    );
  });

  it.each([
    ["macos", "메뉴 막대의 dodok 아이콘에서 앱 설정을 여세요"],
    ["windows", "트레이의 dodok 아이콘에서 앱 설정을 여세요"],
    ["linux", "트레이의 dodok 아이콘에서 앱 설정을 여세요"],
  ])("옛 앱(%s)에서도 줄은 있고 여는 곳을 적는다", async (os, where) => {
    const calls = stubTauri({ ...OLD, os });
    rows();
    expect(await screen.findByText(where)).toBeInTheDocument();
    expect(screen.getByText("데스크톱 앱")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(calls()).toEqual([]);
  });
});

describe("업데이트 화면의 「이 컴퓨터의 앱」", () => {
  it("브라우저에는 없다", () => {
    const { container } = render(<AppSettingsCard />);
    expect(container).toBeEmptyDOMElement();
  });

  it("앱의 버전과 창을 여는 버튼", async () => {
    const calls = stubTauri(NEW);
    render(<AppSettingsCard />);
    expect(await screen.findByText("0.3.0-preview.3")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "앱 설정 열기" }));
    expect(calls()).toEqual([["open_app_settings", {}]]);
  });

  it("옛 앱이면 버튼 대신 여는 곳", async () => {
    stubTauri(OLD);
    render(<AppSettingsCard />);
    expect(await screen.findByText("0.3.0-preview.2")).toBeInTheDocument();
    expect(screen.getByText("메뉴 막대의 dodok 아이콘에서 앱 설정을 여세요")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
