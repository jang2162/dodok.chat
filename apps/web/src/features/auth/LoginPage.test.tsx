import type { QueryClient } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "@/app/queryClient";
import { toast } from "@/ui/toast";
import { CODES, TOTP, loginServer, problem, signedIn } from "../../../test/loginServer";
import { json, renderRoute } from "../../../test/shellApi";
import { authClient } from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const WRONG = () => problem(401, "invalid_credentials");
const WRONG_TEXT = "계정이나 비밀번호가 올바르지 않습니다.";
const NAME = "이메일 또는 사용자 이름";

async function submit(login = "mia@example.com", password = "correct-horse-battery") {
  await userEvent.type(await screen.findByLabelText(NAME), login);
  const input = screen.getByLabelText("비밀번호");
  await userEvent.type(input, `${password}{Enter}`);
  return input;
}
const typeCode = async (label: string, code: string) => {
  await userEvent.click((await screen.findAllByRole("textbox", { name: /1번째 자리/ }))[0]!);
  expect(screen.getByText(label)).toBeInTheDocument();
  await userEvent.keyboard(code);
};
const button = (name: string) => screen.getByRole("button", { name });
/** 뮤테이션 캐시에 남은 모든 상태(variables·data 포함)를 문자열로 */
const mutationStates = (qc: QueryClient) =>
  JSON.stringify(
    qc
      .getMutationCache()
      .getAll()
      .map((m) => m.state),
  );

describe("LoginPage — 비밀번호", () => {
  it("카드에 dodok 과 화면 제목 — 소개 문구는 없다", async () => {
    loginServer();
    renderRoute("/login");
    const card = (await screen.findByLabelText(NAME)).closest("[data-slot=auth-card]");
    expect(card).toHaveTextContent("dodok");
    expect(screen.getByRole("heading", { level: 1, name: "로그인" })).toBeInTheDocument();
    expect(card).not.toHaveTextContent("같은 채널에서 대화합니다");
    expect(card?.querySelector('img[src="/favicon.svg"]')).toHaveAttribute("alt", "");
  });

  it("칸 하나에 이메일이나 사용자 이름을 받는다 — 로컬 토큰을 쓰지 않던 서버에는 그 안내가 없다", async () => {
    loginServer();
    renderRoute("/login");
    const name = await screen.findByLabelText(NAME);
    expect(name).toHaveAttribute("autocomplete", "username");
    expect(name).toHaveFocus();
    expect(screen.getByLabelText("비밀번호")).toHaveAttribute("type", "password");
    expect(screen.queryByText("소유자 로컬 토큰으로 로그인")).toBeNull();
    expect(screen.queryByRole("button", { name: "패스키로 로그인" })).toBeNull();
  });

  it("틀리면 비밀번호 칸만 비우고 적은 이름은 남긴다", async () => {
    const server = loginServer({ answers: { "POST sign-in": WRONG } });
    const { router } = renderRoute("/login");
    const password = await submit("mia@example.com", "wrong-password");
    expect(await screen.findByRole("alert")).toHaveTextContent(WRONG_TEXT);
    expect(password).toHaveValue("");
    expect(screen.getByLabelText(NAME)).toHaveValue("mia@example.com");
    expect(router.state.location.pathname).toBe("/login");
    expect(server.bodyOf("POST sign-in")).toEqual({ login: "mia@example.com", password: "wrong-password" });
  });

  it.each([
    ["틀림", WRONG, WRONG_TEXT],
    [
      "시도가 너무 많음",
      () =>
        new Response(JSON.stringify({ code: "rate_limited", reason: "too_many_attempts" }), {
          status: 429,
          headers: { "retry-after": "120" },
        }),
      "시도 횟수를 초과했습니다. 2분 뒤에 다시 시도하세요.",
    ],
  ])(
    "실패(%s) 뒤 초점은 비워진 비밀번호 칸으로 — 비활성이 된 버튼과 함께 body 로 떨어지지 않게(n1)",
    async (_name, answer, text) => {
      loginServer({ answers: { "POST sign-in": answer } });
      renderRoute("/login");
      await userEvent.type(await screen.findByLabelText(NAME), "mia");
      const password = screen.getByLabelText("비밀번호");
      await userEvent.type(password, "wrong-password");
      await userEvent.click(button("로그인"));
      expect(await screen.findByRole("alert")).toHaveTextContent(text);
      await waitFor(() => expect(password).toHaveFocus());
    },
  );

  it("비활성 멤버면 서버가 준 문구 — 「권한이 없습니다」 토스트는 없다", async () => {
    const toastError = vi.spyOn(toast, "error");
    const text = "비활성화된 계정입니다. 관리자에게 문의하세요.";
    loginServer({
      answers: { "POST sign-in": () => problem(403, "account_blocked", { userMessage: text }) },
    });
    const { router } = renderRoute("/login");
    await submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(router.state.location.pathname).toBe("/login");
    expect(toastError).not.toHaveBeenCalled();
  });

  it("연결하지 못하면 폼 안에서만 알린다", async () => {
    const toastError = vi.spyOn(toast, "error");
    loginServer({
      answers: {
        "POST sign-in": () => {
          throw new TypeError("Failed to fetch");
        },
      },
    });
    renderRoute("/login");
    await submit();
    expect(await screen.findByRole("alert")).toHaveTextContent("서버에 연결하지 못했습니다");
    expect(toastError).not.toHaveBeenCalled();
  });

  it("성공하면 next 로 가고 비밀번호가 뮤테이션 캐시에 남지 않는다", async () => {
    loginServer({ answers: { "POST sign-in": () => signedIn() } });
    const queryClient = createQueryClient(() => {});
    const { router } = renderRoute("/login?next=%2Fsettings%2Fagents", queryClient);
    await submit();
    expect(await screen.findByTestId("page-connection")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings/connection");
    expect(mutationStates(queryClient)).not.toContain("correct-horse-battery");
  });

  it("next 가 다른 출처면 버리고 / 로 간다", async () => {
    loginServer({ answers: { "POST sign-in": () => signedIn() } });
    const { router } = renderRoute("/login?next=%2F%2Fevil.example");
    await submit();
    expect(await screen.findByTestId("page-home")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
  });

  it("로그인은 됐는데 세션을 확인하지 못하면(me 가 계속 401) 폼에 알린다", async () => {
    loginServer({ answers: { "POST sign-in": () => signedIn() }, cookieSticks: false });
    const { router } = renderRoute("/login");
    await submit();
    expect(await screen.findByText("로그인했지만 세션을 확인하지 못했습니다")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/login");
  });

  it("이미 로그인돼 있으면 / 로 보낸다", async () => {
    loginServer({ loggedIn: true });
    const { router } = renderRoute("/login");
    expect(await screen.findByTestId("page-home")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
  });

  it("로컬 토큰을 쓰던 서버에는 바뀐 방법을 그 자리에 접어 둔다", async () => {
    loginServer({ auth: { localToken: true } });
    renderRoute("/login");
    const toggle = await screen.findByRole("button", { name: "소유자 로컬 토큰으로 로그인" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/사용자 이름은/)).toHaveTextContent("owner");
    await userEvent.click(toggle);
    expect(screen.queryByText(/사용자 이름은/)).toBeNull();
  });

  it("첫 설정을 마치지 않은 서버면 첫 설정 화면으로 보낸다", async () => {
    loginServer({ auth: { setup: { required: true, signInPolicies: ["password"], previousToken: false } } });
    const { router } = renderRoute("/login");
    expect(await screen.findByLabelText("설정 키")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/setup");
  });

  it("서버의 설정을 받지 못하면 칸을 그리지 않고 다시 시도하게 한다", async () => {
    let down = true;
    loginServer({
      answers: {
        "GET /api/config": () => {
          if (down) throw new TypeError("Failed to fetch");
          return json(200, {
            publicUrl: null,
            auth: { setup: { required: false }, methods: [], secondFactors: [], singleAccount: false },
          });
        },
      },
    });
    renderRoute("/login");
    expect(await screen.findByRole("alert")).toHaveTextContent("서버에 연결하지 못했습니다");
    expect(screen.queryByLabelText("비밀번호")).toBeNull();
    down = false;
    await userEvent.click(button("다시 시도"));
    expect(await screen.findByLabelText("비밀번호")).toBeInTheDocument();
  });
});

describe("LoginPage — 둘째 단계", () => {
  const second = (methods: string[]) => () => json(200, { status: "second_factor_required", methods });
  const meCalls = (server: ReturnType<typeof loginServer>) =>
    server.sent.filter((s) => s.to === "GET /api/v1/auth/me").length;

  it("비밀번호만 맞힌 상태로는 로그인되지 않는다 — 코드를 맞혀야 next 로 간다", async () => {
    let tries = 0;
    const server = loginServer({
      answers: {
        "POST sign-in": second(["totp", "recovery_code"]),
        "POST sign-in/second-factor": () =>
          ++tries === 1 ? problem(401, "second_factor_invalid") : signedIn({ recoveryCodesLeft: 8 }),
      },
    });
    const { router } = renderRoute("/login?next=%2Fsettings%2Fagents");
    await submit();
    await typeCode("인증 앱의 코드", "111111");
    expect(meCalls(server)).toBe(1);
    await userEvent.click(button("로그인"));
    expect(await screen.findByText("코드가 올바르지 않거나 이미 사용한 코드입니다.")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/login");
    await userEvent.click(button("로그인"));
    expect(await screen.findByTestId("page-connection")).toBeInTheDocument();
    expect(server.bodyOf("POST sign-in/second-factor")).toEqual({ code: "111111" });
  });

  it("여섯 자리를 다 적지 않으면 보내지 않는다", async () => {
    const server = loginServer({ answers: { "POST sign-in": second(["totp"]) } });
    renderRoute("/login");
    await submit();
    await typeCode("인증 앱의 코드", "123");
    await userEvent.click(button("로그인"));
    expect(await screen.findByText("6자리 코드를 입력하세요.")).toBeInTheDocument();
    expect(server.bodyOf("POST sign-in/second-factor")).toBeUndefined();
  });

  it("마지막 복구 코드로 들어오면 새 코드를 다 볼 때까지 떠나지 않는다", async () => {
    const server = loginServer({
      answers: {
        "POST sign-in": second(["totp", "recovery_code"]),
        "POST sign-in/second-factor": () => signedIn({ recoveryCodesLeft: 0 }),
        "POST recovery-codes": () => json(200, { recoveryCodes: CODES }),
      },
    });
    const { router, queryClient } = renderRoute("/login");
    await submit();
    await userEvent.click(await screen.findByRole("button", { name: "복구 코드로 로그인" }));
    await userEvent.type(screen.getByLabelText("복구 코드"), "AAAAA-AAAAA-AAAAA");
    await userEvent.click(button("로그인"));
    expect(await screen.findByText(CODES[0]!)).toBeInTheDocument();
    expect(server.bodyOf("POST sign-in/second-factor")).toEqual({ recoveryCode: "AAAAA-AAAAA-AAAAA" });
    // 창에 초점이 돌아와 me 를 다시 받아도 그대로다 — 이미 로그인된 상태다
    await queryClient.refetchQueries({ queryKey: ["me"] });
    expect(queryClient.getQueryState(["me"])?.status).toBe("success");
    expect(screen.getByText(CODES[1]!)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/login");
    await userEvent.click(button("완료"));
    expect(await screen.findByTestId("page-home")).toBeInTheDocument();
  });

  it("필수인 서버에서 아직 없으면 등록하고, 복구 코드를 본 뒤에 들어간다", async () => {
    const server = loginServer({
      answers: {
        "POST sign-in": () =>
          json(200, { status: "second_factor_setup_required", methods: ["totp", "passkey"] }),
        "POST totp/setup": () => json(200, TOTP),
        "POST totp": () => signedIn({ recoveryCodes: CODES }),
      },
    });
    const { router } = renderRoute("/login");
    await submit();
    expect(await screen.findByRole("heading", { name: "2단계 인증 등록" })).toBeInTheDocument();
    // 이 브라우저(jsdom)에서는 패스키를 쓸 수 없어 권하지 않는다
    expect(screen.queryByRole("button", { name: /^패스키/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^인증 앱/ }));
    expect(await screen.findByRole("img", { name: "인증 앱에 등록하는 QR 코드" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("ABCD EFGH IJKL MNOP")).toBeInTheDocument();
    await typeCode("앱에 표시된 코드", "123456");
    await userEvent.click(button("등록"));
    expect(await screen.findByText(CODES[0]!)).toBeInTheDocument();
    expect(server.bodyOf("POST totp")).toEqual({ state: "sealed", code: "123456" });
    expect(router.state.location.pathname).toBe("/login");
    await userEvent.click(button("완료"));
    expect(await screen.findByTestId("page-home")).toBeInTheDocument();
  });

  it("쓸 수 있는 방법이 하나도 없으면 소유자에게 요청하게 한다", async () => {
    loginServer({ answers: { "POST sign-in": second([]) } });
    renderRoute("/login");
    await submit();
    expect(await screen.findByText(/소유자에게 2단계 인증 초기화를 요청하세요/)).toBeInTheDocument();
    await userEvent.click(button("다른 계정으로 로그인"));
    expect(await screen.findByLabelText(NAME)).toBeInTheDocument();
  });
});

describe("LoginPage — 패스키", () => {
  const withPasskeys = { auth: { methods: ["password", "passkey"] } };

  it("등록한 사람이 있는 서버이고 이 브라우저에서 되면 버튼이 있다", async () => {
    vi.spyOn(authClient, "supportsPasskeys").mockReturnValue(true);
    const signIn = vi.spyOn(authClient, "signInWithPasskey").mockResolvedValue({
      status: "signed_in",
      user: { id: "u", username: "mia", name: "미아", email: null, role: "user" },
    });
    const server = loginServer({ ...withPasskeys, cookieSticks: false });
    renderRoute("/login");
    await userEvent.click(await screen.findByRole("button", { name: "패스키로 로그인" }));
    expect(signIn).toHaveBeenCalledOnce();
    await screen.findByText("로그인했지만 세션을 확인하지 못했습니다");
    expect(server.sent.filter((s) => s.to === "GET /api/v1/auth/me")).toHaveLength(2);
  });

  it("데스크톱 앱 안에서는 브라우저가 된다고 해도 숨긴다", async () => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("PublicKeyCredential", class {});
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { get: async () => null, create: async () => null },
    });
    try {
      expect(authClient.supportsPasskeys()).toBe(true);
      vi.stubGlobal("__TAURI_INTERNALS__", { invoke: async () => null });
      expect(authClient.supportsPasskeys()).toBe(false);
      loginServer(withPasskeys);
      renderRoute("/login");
      await screen.findByLabelText(NAME);
      expect(screen.queryByRole("button", { name: "패스키로 로그인" })).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, "credentials");
    }
  });
});
