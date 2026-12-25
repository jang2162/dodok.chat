import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "@/app/queryClient";
import type { MachineInfo, RunnerCheck } from "@/desktop/commands";
import { DesktopResident, type ResidentRouter } from "@/desktop/useDesktopResident";
import { qk } from "@/api/queries";
import {
  OWNER,
  RAW_RUNNER_TOKEN,
  renderConnection,
  runnerDetailPath,
  stubSetupServer,
  tokenId,
  tokenOf,
} from "../../../test/setupServer";
import { ME } from "../../../test/shellApi";
import { firstRunKey, markFirstRunOffered, shouldOfferFirstRun, THIS_COMPUTER_PATH } from "./firstRun";

// 「이 컴퓨터를 러너로 연결」(데스크톱 스펙 6.2·6.4, 계획 Task 8) — 점검 → 연결 → 「연결됨」 → 그 러너 상세. 기존 러너는 덮지 않는다

type Callback = (data: unknown) => void;
type Args = Record<string, unknown> | undefined;

/** Tauri 2.13 이 페이지에 넣는 것 중 다리가 쓰는 부분. 명령 답은 `answer`(throw 면 거절) */
function stubTauri(answer: (cmd: string, args: Args) => unknown) {
  const callbacks = new Map<number, Callback>();
  const listeners = new Map<string, number>();
  let next = 1;
  const calls: Array<[string, Args]> = [];
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke: vi.fn(async (cmd: string, args?: Args) => {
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
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: () => {} });
  return {
    argsOf: (cmd: string) => calls.filter(([c]) => c === cmd).map(([, a]) => a),
    emit(event: string, payload: unknown) {
      const handler = listeners.get(event);
      if (handler === undefined) throw new Error(`no listener for ${event}`);
      callbacks.get(handler)?.({ event, id: handler, payload });
    },
    listening: (event: string) => listeners.has(event),
  };
}

const HOST = "Byeonghyeon-ui-MacBookPro";
const MAC: MachineInfo = { hostname: HOST, os: "macos", appVersion: "0.1.0", runnerSupported: true };
const DEFAULT_PATH = "/Users/me/.dodok-runner/config.json";
const CHECK: RunnerCheck = {
  pathSource: "login_interactive",
  node: { status: "ok", path: "/opt/homebrew/bin/node", version: "v24.21.0" },
  npm: { status: "ok", prefix: "/opt/homebrew" },
  claude: { status: "installed", path: "/Users/me/.local/bin/claude", version: "2.1.300", loggedIn: true },
  config: { path: DEFAULT_PATH, state: "absent", service: "not_registered" },
};
const withConfig = (config: Partial<RunnerCheck["config"]>): RunnerCheck => ({
  ...CHECK,
  config: { ...CHECK.config, ...config },
});
const CONNECTED = {
  configPath: DEFAULT_PATH,
  steps: [
    { name: "install", ok: true, output: "설치했습니다 — 0.19.0" },
    { name: "token", ok: true, output: "" },
    { name: "setup", ok: true, output: "" },
    { name: "service", ok: true, output: "서비스를 등록했습니다" },
  ],
};

/** 토큰 목록 GET 의 connected 를 참으로 — 러너가 서버에 붙은 뒤의 모습 */
function connectAfterIssue() {
  const base = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const r = await base(input, init);
      if (String(input) !== "/api/v1/orgs/default/setup/runner-tokens" || (init?.method ?? "GET") !== "GET")
        return r;
      const body = (await r.json()) as { tokens: Array<{ connected: boolean }> };
      return new Response(JSON.stringify({ tokens: body.tokens.map((t) => ({ ...t, connected: true })) }), {
        status: 200,
      });
    }),
  );
}

/** 연결에서 발급하는 토큰(`stubSetupServer` 의 8번)의 폐기 주소 */
const revokeUrl = `/api/v1/orgs/default/setup/runner-tokens/${tokenId(8)}`;
const renderScreen = () => renderConnection(OWNER, undefined, THIS_COMPUTER_PATH);
const connectButton = () => screen.findByRole("button", { name: "연결" });

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("기존 러너", () => {
  it("does not issue a token when the machine already runs this server's runner", async () => {
    const server = stubSetupServer({ runnerTokens: [tokenOf(3, { label: "내 맥", connected: true })] });
    const tauri = stubTauri((cmd) =>
      cmd === "machine_info"
        ? MAC
        : cmd === "runner_check"
          ? withConfig({ state: "same_server", tokenId: tokenId(3), tokenLabel: "내 맥", service: "running" })
          : { state: "running", output: "" },
    );
    renderScreen();
    expect(await screen.findByText("이미 연결되어 있습니다")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "러너 보기" })).toHaveAttribute(
      "href",
      runnerDetailPath(tokenId(3)),
    );
    expect(screen.queryByRole("button", { name: "연결" })).toBeNull();
    expect(screen.getByRole("button", { name: "다시 시작" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "로그 보기" })).toBeInTheDocument();
    expect(server.count("POST", "/api/v1/orgs/default/setup/runner-tokens")).toBe(0);
    expect(tauri.argsOf("runner_connect")).toEqual([]);
  });

  it("이 서버인데 서비스가 없으면 터미널 러너를 끄라는 경고와 함께 「서비스로 등록」 — 토큰 발급 없이 install", async () => {
    const server = stubSetupServer();
    const tauri = stubTauri((cmd) =>
      cmd === "machine_info"
        ? MAC
        : cmd === "runner_check"
          ? withConfig({ state: "same_server", tokenId: tokenId(3), service: "not_registered" })
          : { state: "running", output: "등록했습니다" },
    );
    renderScreen();
    const register = await screen.findByRole("button", { name: "서비스로 등록" });
    expect(screen.getByText(/터미널에서 실행한 러너가 있으면 먼저 종료하세요/)).toBeInTheDocument();
    await userEvent.click(register);
    await waitFor(() =>
      expect(tauri.argsOf("runner_service")).toContainEqual({ action: "install", configPath: DEFAULT_PATH }),
    );
    expect(server.count("POST", "/api/v1/orgs/default/setup/runner-tokens")).toBe(0);
    expect(await screen.findByText("이미 연결되어 있습니다")).toBeInTheDocument();
  });

  it("등록 전에 시작한 점검이 늦게 와도 등록 결과를 덮지 않는다", async () => {
    stubSetupServer();
    let release: (v: unknown) => void = () => {};
    let n = 0;
    stubTauri((cmd) => {
      if (cmd === "machine_info") return MAC;
      if (cmd === "runner_check") {
        n += 1;
        const check = withConfig({ state: "same_server", tokenId: tokenId(3), service: "not_registered" });
        return n === 1 ? check : new Promise((r) => (release = () => r(check)));
      }
      return { state: "running", output: "" };
    });
    renderScreen();
    const register = await screen.findByRole("button", { name: "서비스로 등록" });
    await userEvent.click(screen.getByRole("button", { name: "다시 점검" }));
    await userEvent.click(register);
    expect(await screen.findByText("이미 연결되어 있습니다")).toBeInTheDocument();
    await act(async () => release(undefined));
    expect(screen.getByText("이미 연결되어 있습니다")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "서비스로 등록" })).toBeNull();
  });

  it("other_server offers a new config path and never passes replace for the default path", async () => {
    const server = stubSetupServer();
    const newPath = "/Users/me/.dodok-runner-byeonghyeonuimacbookpro/config.json";
    const tauri = stubTauri((cmd, args) => {
      if (cmd === "machine_info") return MAC;
      if (cmd === "runner_check")
        return args?.configPath
          ? withConfig({ path: newPath, state: "absent" })
          : withConfig({ state: "other_server", serverUrl: "https://other.example.com" });
      if (cmd === "runner_connect") return { ...CONNECTED, configPath: newPath };
      return { state: "running", output: "" };
    });
    renderScreen();
    expect(
      await screen.findByText(
        "이 컴퓨터의 기본 러너는 다른 서버(https://other.example.com)에 연결되어 있습니다",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "연결" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "새 러너 만들기" }));
    await waitFor(() =>
      expect(tauri.argsOf("runner_check")).toContainEqual({
        configPath: "~/.dodok-runner-byeonghyeonuimacbookpro/config.json",
      }),
    );
    await userEvent.click(await connectButton());
    await waitFor(() => expect(tauri.argsOf("runner_connect")).toHaveLength(1));
    const [args] = tauri.argsOf("runner_connect");
    expect(args).toMatchObject({ token: RAW_RUNNER_TOKEN, configPath: newPath });
    expect(args).not.toHaveProperty("replace");
    expect(server.count("POST", "/api/v1/orgs/default/setup/runner-tokens")).toBe(1);
  });

  it("이 서버의 설정인데 토큰이 폐기됐으면 「다시 연결」 — 새 토큰으로 replace 해 그 설정에 다시 붙인다", async () => {
    const server = stubSetupServer();
    const tauri = stubTauri((cmd) => {
      if (cmd === "machine_info") return MAC;
      if (cmd === "runner_check")
        return withConfig({ state: "same_server", tokenStatus: "revoked", service: "running" });
      if (cmd === "runner_connect") return CONNECTED;
      return { state: "running", output: "" };
    });
    connectAfterIssue();
    const { router } = renderScreen();
    const reconnect = await screen.findByRole("button", { name: "다시 연결" });
    expect(
      screen.getAllByText(/이 컴퓨터의 러너 토큰이 폐기되었거나 이 서버에 없습니다/).length,
    ).toBeGreaterThan(0);
    // 막다른 길이던 것 — 폐기된 토큰으로 「이미 연결되어 있습니다」·「서비스로 등록」을 보이지 않는다
    expect(screen.queryByText("이미 연결되어 있습니다")).toBeNull();
    expect(screen.queryByRole("button", { name: "서비스로 등록" })).toBeNull();
    await userEvent.click(reconnect);
    await waitFor(() => expect(tauri.argsOf("runner_connect")).toHaveLength(1));
    expect(tauri.argsOf("runner_connect")[0]).toEqual({
      token: RAW_RUNNER_TOKEN,
      configPath: DEFAULT_PATH,
      replace: true,
    });
    expect(server.count("POST", "/api/v1/orgs/default/setup/runner-tokens")).toBe(1);
    await waitFor(() => expect(router.state.location.pathname).toBe(runnerDetailPath(tokenId(8))));
  });

  it("설정을 읽을 수 없으면 이유만 — 연결 단추가 없다", async () => {
    stubSetupServer();
    stubTauri((cmd) =>
      cmd === "machine_info" ? MAC : withConfig({ state: "unreadable", reason: "JSON 이 아닙니다" }),
    );
    renderScreen();
    expect(await screen.findByText(/JSON 이 아닙니다/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "연결" })).toBeNull();
  });
});

describe("연결", () => {
  it("issues a token labelled with the hostname and passes it to runner_connect with latestVersion", async () => {
    const longHost = "h".repeat(70);
    const server = stubSetupServer({
      runnerTokens: [tokenOf(3, { label: "다른 컴퓨터" })],
      runnerSummary: (s) => ({ ...s, latestVersion: "0.19.0" }),
    });
    const tauri = stubTauri((cmd) =>
      cmd === "machine_info"
        ? { ...MAC, hostname: longHost }
        : cmd === "runner_check"
          ? CHECK
          : cmd === "runner_connect"
            ? CONNECTED
            : { state: "running", output: "" },
    );
    connectAfterIssue();
    const { router } = renderScreen();
    // 점검 줄
    expect(await screen.findByText("Node v24.21.0: /opt/homebrew/bin/node")).toBeInTheDocument();
    await userEvent.click(await connectButton());
    await waitFor(() => expect(tauri.argsOf("runner_connect")).toHaveLength(1));
    const post = server.calls.find(
      (c) => c.method === "POST" && c.url === "/api/v1/orgs/default/setup/runner-tokens",
    );
    expect(post?.body).toEqual({ label: "h".repeat(60) });
    expect(tauri.argsOf("runner_connect")[0]).toEqual({
      token: RAW_RUNNER_TOKEN,
      configPath: DEFAULT_PATH,
      version: "0.19.0",
    });
    // 「연결됨」이면 그 러너 상세로
    await waitFor(() => expect(router.state.location.pathname).toBe(runnerDetailPath(tokenId(8))));
  });

  it("서버가 판을 모르면 version 없이(npm 최신)", async () => {
    stubSetupServer();
    const tauri = stubTauri((cmd) =>
      cmd === "machine_info"
        ? MAC
        : cmd === "runner_check"
          ? CHECK
          : cmd === "runner_connect"
            ? CONNECTED
            : null,
    );
    connectAfterIssue();
    renderScreen();
    await userEvent.click(await connectButton());
    await waitFor(() => expect(tauri.argsOf("runner_connect")).toHaveLength(1));
    expect(tauri.argsOf("runner_connect")[0]).not.toHaveProperty("version");
  });

  it("단계가 실패하면 마지막 출력 줄과 「로그 보기」 — 로그는 runner_service logs", async () => {
    stubSetupServer();
    const tauri = stubTauri((cmd, args) => {
      if (cmd === "machine_info") return MAC;
      if (cmd === "runner_check") return CHECK;
      if (cmd === "runner_connect")
        return {
          configPath: DEFAULT_PATH,
          steps: [
            { name: "install", ok: true, output: "이미 설치되어 있습니다: 0.18.0" },
            { name: "token", ok: true, output: "" },
            { name: "setup", ok: true, output: "" },
            {
              name: "service",
              ok: false,
              output: "launchctl 준비\n서비스 등록(launchctl bootstrap)에 실패했습니다(코드 1)",
            },
          ],
        };
      if (cmd === "runner_service" && args?.action === "logs")
        throw { code: "failed", message: "dodok-runner: 로그가 아직 없습니다 — /tmp/x.log" };
      return { state: "not_registered", output: "" };
    });
    renderScreen();
    await userEvent.click(await connectButton());
    expect(
      await screen.findByText("서비스 등록(launchctl bootstrap)에 실패했습니다(코드 1)"),
    ).toBeInTheDocument();
    expect(screen.queryByText("launchctl 준비")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "로그 보기" }));
    expect(await screen.findByText(/로그가 아직 없습니다/)).toBeInTheDocument();
    expect(tauri.argsOf("runner_service")).toContainEqual({ action: "logs", configPath: DEFAULT_PATH });
  });

  it("토큰 뒤 단계가 실패하면 다시 점검해 지금 상태(이 서버·서비스 없음)를 보이고, 실패 줄은 남긴다 — 「연결」을 다시 누를 수 없다", async () => {
    const server = stubSetupServer();
    let written = false;
    const tauri = stubTauri((cmd) => {
      if (cmd === "machine_info") return MAC;
      if (cmd === "runner_check")
        return written
          ? withConfig({ state: "same_server", tokenId: tokenId(8), service: "not_registered" })
          : CHECK;
      if (cmd === "runner_connect") {
        written = true;
        return {
          configPath: DEFAULT_PATH,
          steps: [
            { name: "install", ok: true, output: "" },
            { name: "token", ok: true, output: "" },
            { name: "setup", ok: true, output: "" },
            { name: "service", ok: false, output: "서비스 등록(launchctl bootstrap)에 실패했습니다(코드 1)" },
          ],
        };
      }
      return { state: "not_registered", output: "" };
    });
    renderScreen();
    await userEvent.click(await connectButton());
    expect(await screen.findByRole("button", { name: "서비스로 등록" })).toBeInTheDocument();
    expect(tauri.argsOf("runner_check")).toHaveLength(2);
    expect(screen.getByText("서비스 등록(launchctl bootstrap)에 실패했습니다(코드 1)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "연결" })).toBeNull();
    expect(server.count("POST", "/api/v1/orgs/default/setup/runner-tokens")).toBe(1);
    // 설정·토큰 파일이 이미 그 토큰을 쓴다 — 폐기하지 않는다
    expect(server.count("DELETE", revokeUrl)).toBe(0);
  });

  it("명령이 거절하면(설정 파일이 이미 있음 등) 그 문구를 보이고 방금 발급한 토큰을 폐기한다", async () => {
    const server = stubSetupServer();
    stubTauri((cmd) => {
      if (cmd === "machine_info") return MAC;
      if (cmd === "runner_check") return CHECK;
      if (cmd === "runner_connect")
        throw { code: "failed", message: "설정 파일이 이미 있습니다. 교체하려면 replace로 다시 호출하세요" };
      return null;
    });
    renderScreen();
    await userEvent.click(await connectButton());
    expect(await screen.findByText(/설정 파일이 이미 있습니다/)).toHaveAttribute("role", "alert");
    await waitFor(() => expect(server.count("DELETE", revokeUrl)).toBe(1));
    expect(server.count("POST", "/api/v1/orgs/default/setup/runner-tokens")).toBe(1);
  });

  it.each(["install", "token", "setup"] as const)(
    "%s 단계에서 멈추면(러너가 그 토큰으로 붙은 적 없음) 방금 발급한 토큰을 폐기한다",
    async (stop) => {
      const server = stubSetupServer();
      const names = ["install", "token", "setup", "service"] as const;
      const steps = names
        .slice(0, names.indexOf(stop) + 1)
        .map((name) => ({ name, ok: name !== stop, output: name === stop ? `${name} 실패` : "" }));
      stubTauri((cmd) => {
        if (cmd === "machine_info") return MAC;
        if (cmd === "runner_check") return CHECK;
        if (cmd === "runner_connect") return { configPath: DEFAULT_PATH, steps };
        return { state: "not_registered", output: "" };
      });
      renderScreen();
      await userEvent.click(await connectButton());
      expect(await screen.findByText(`${stop} 실패`)).toHaveAttribute("role", "alert");
      await waitFor(() => expect(server.count("DELETE", revokeUrl)).toBe(1));
    },
  );

  it("모자란 도구가 있으면 연결 단추를 잠그고 명령과 「다시 점검」을 보인다", async () => {
    stubSetupServer();
    let check: RunnerCheck = { ...CHECK, npm: { status: "needs_admin", prefix: "/usr/local" } };
    const tauri = stubTauri((cmd) => (cmd === "machine_info" ? MAC : cmd === "runner_check" ? check : null));
    renderScreen();
    expect(await connectButton()).toBeDisabled();
    expect(screen.getByText("npm i -g @dodok/runner")).toBeInTheDocument();
    check = CHECK;
    await userEvent.click(screen.getByRole("button", { name: "다시 점검" }));
    await waitFor(() => expect(tauri.argsOf("runner_check")).toHaveLength(2));
    await waitFor(async () => expect(await connectButton()).toBeEnabled());
  });
});

describe("Windows·앱 밖", () => {
  it("shows Windows as coming soon and hides the connect button", async () => {
    stubSetupServer();
    const tauri = stubTauri((cmd) =>
      cmd === "machine_info" ? { ...MAC, os: "windows", runnerSupported: false } : null,
    );
    renderScreen();
    expect(await screen.findByText("Windows 지원 예정")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "연결" })).toBeNull();
    expect(tauri.argsOf("runner_check")).toEqual([]);
  });

  it("앱 밖에서 이 주소를 열면 연결 탭으로 돌린다", async () => {
    stubSetupServer();
    const { router } = renderScreen();
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/connection"));
  });
});

describe("첫 실행", () => {
  it("first run opens once per user and not after 나중에", async () => {
    const OTHER = "0190a000-0000-7000-8000-0000000000d2";
    // 앱 밖이면 열지 않는다
    expect(shouldOfferFirstRun(localStorage, ME.user.id, true)).toBe(false);
    stubTauri((cmd) => (cmd === "machine_info" ? MAC : { state: "not_registered", output: "" }));
    stubSetupServer();
    expect(shouldOfferFirstRun(localStorage, ME.user.id, true)).toBe(true);
    // Windows(러너를 붙일 수 없음)면 열지 않는다
    expect(shouldOfferFirstRun(localStorage, ME.user.id, false)).toBe(false);

    // 상주가 로그인 뒤 한 번 연다 — 다시 마운트해도 같은 사람에게는 다시 열지 않는다
    const mount = (path: string) => {
      const qc = createQueryClient(() => {});
      qc.setQueryData(qk.me, OWNER);
      const router: ResidentRouter & { navigate: ReturnType<typeof vi.fn> } = {
        navigate: vi.fn(async () => {}),
        state: { location: { pathname: path } },
        subscribe: () => () => {},
      };
      const view = render(
        <QueryClientProvider client={qc}>
          <DesktopResident router={router} />
        </QueryClientProvider>,
      );
      return { router, view };
    };
    // 로그인 화면에서는 열지 않는다
    const atLogin = mount("/login");
    await act(async () => {});
    expect(atLogin.router.navigate).not.toHaveBeenCalledWith({ href: THIS_COMPUTER_PATH });
    atLogin.view.unmount();

    const first = mount("/");
    await waitFor(() => expect(first.router.navigate).toHaveBeenCalledWith({ href: THIS_COMPUTER_PATH }));
    expect(localStorage.getItem(firstRunKey(ME.user.id))).not.toBeNull();
    first.view.unmount();
    const again = mount("/");
    await act(async () => {});
    expect(again.router.navigate).not.toHaveBeenCalledWith({ href: THIS_COMPUTER_PATH });
    again.view.unmount();
    expect(shouldOfferFirstRun(localStorage, OTHER, true)).toBe(true);

    // 「나중에」 — 그 사람에게 다시 띄우지 않고 화면을 떠난다
    localStorage.clear();
    stubTauri((cmd) => (cmd === "machine_info" ? MAC : cmd === "runner_check" ? CHECK : null));
    const { router } = renderScreen();
    await userEvent.click(await screen.findByRole("button", { name: "나중에" }));
    expect(shouldOfferFirstRun(localStorage, ME.user.id, true)).toBe(false);
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("트레이 「러너 연결…」(desktop://open-runner-connect)은 이 화면을 연다", async () => {
    markFirstRunOffered(localStorage, ME.user.id);
    const tauri = stubTauri((cmd) => (cmd === "machine_info" ? MAC : { state: "running", output: "" }));
    stubSetupServer();
    const qc = createQueryClient(() => {});
    const router: ResidentRouter & { navigate: ReturnType<typeof vi.fn> } = {
      navigate: vi.fn(async () => {}),
      state: { location: { pathname: "/" } },
      subscribe: () => () => {},
    };
    render(
      <QueryClientProvider client={qc}>
        <DesktopResident router={router} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(tauri.listening("desktop://open-runner-connect")).toBe(true));
    act(() => tauri.emit("desktop://open-runner-connect", null));
    expect(router.navigate).toHaveBeenCalledWith({ href: THIS_COMPUTER_PATH });
  });
});
