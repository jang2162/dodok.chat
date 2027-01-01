import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODES, TOTP, loginServer, problem, signedIn } from "../../../test/loginServer";
import { json, renderRoute } from "../../../test/shellApi";
import { authClient } from "./client";

const KEY = "ABCDE-FGHJK-MNPQR-STVWX";
const NEW = {
  setup: {
    required: true,
    signInPolicies: ["password", "password_and_second_factor"],
    previousToken: false,
  },
};

afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const open = (key = KEY) => {
  if (key) window.location.hash = `#${key}`;
  return renderRoute("/setup");
};
/** 로그인 방식의 「비밀번호」와 이름이 같다 */
const passwordField = () => screen.getByLabelText("비밀번호", { selector: "input[type=password]" });
async function fill() {
  await userEvent.type(await screen.findByLabelText("워크스페이스 이름"), "도독 팀");
  await userEvent.type(screen.getByLabelText("사용자 이름"), "mia");
  await userEvent.type(passwordField(), "correct-horse-battery");
  await userEvent.type(screen.getByLabelText("비밀번호 확인"), "correct-horse-battery");
}
const finish = () => userEvent.click(screen.getByRole("button", { name: "설정 완료" }));
const checked = { "POST setup/check": () => json(200, { expiresAt: "2027-01-03T00:00:00.000Z" }) };

describe("SetupPage", () => {
  it("로그의 링크로 열면 키를 확인하고, 마치면 로그인된 채 홈으로 간다", async () => {
    const server = loginServer({ auth: NEW, answers: { ...checked, "POST setup": () => signedIn() } });
    const { history } = open();
    await fill();
    expect(window.location.hash).toBe("");
    expect(screen.getByRole("radio", { name: "비밀번호" })).toBeChecked();
    await finish();
    expect(await screen.findByTestId("page-home")).toBeInTheDocument();
    expect(history.location.pathname).toBe("/");
    expect(server.bodyOf("POST setup")).toEqual({
      key: KEY,
      organizationName: "도독 팀",
      signInPolicy: "password",
      username: "mia",
      password: "correct-horse-battery",
    });
  });

  it("2단계 인증을 고르면 등록하고 복구 코드를 본 뒤에 들어간다", async () => {
    const server = loginServer({
      auth: NEW,
      answers: {
        ...checked,
        "POST setup": () => json(200, { status: "second_factor_setup_required", methods: ["totp"] }),
        "POST totp/setup": () => json(200, TOTP),
        "POST totp": () => signedIn({ recoveryCodes: CODES }),
      },
    });
    open();
    await fill();
    await userEvent.click(screen.getByRole("radio", { name: /비밀번호와 2단계 인증/ }));
    await finish();
    await userEvent.click(await screen.findByRole("button", { name: /^인증 앱/ }));
    expect(server.bodyOf("POST setup")).toMatchObject({ signInPolicy: "password_and_second_factor" });
    await userEvent.click((await screen.findAllByRole("textbox", { name: /1번째 자리/ }))[0]!);
    await userEvent.keyboard("123456");
    await userEvent.click(screen.getByRole("button", { name: "등록" }));
    expect(await screen.findByText(CODES[0]!)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "완료" }));
    expect(await screen.findByTestId("page-home")).toBeInTheDocument();
  });

  it("비밀번호만 골랐고 패스키가 되는 브라우저면 한 번 권하고, 건너뛸 수 있다", async () => {
    vi.spyOn(authClient, "supportsPasskeys").mockReturnValue(true);
    loginServer({ auth: NEW, answers: { ...checked, "POST setup": () => signedIn() } });
    open();
    await fill();
    await finish();
    expect(await screen.findByRole("heading", { name: "패스키 등록" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "나중에" }));
    expect(await screen.findByTestId("page-home")).toBeInTheDocument();
  });

  it("서버가 가리킨 칸 아래에 오류를 붙인다", async () => {
    loginServer({
      auth: NEW,
      answers: {
        ...checked,
        "POST setup": () =>
          json(400, {
            code: "validation_failed",
            errors: [{ path: "username", code: "invalid_format", userMessage: "쓸 수 없는 이름입니다." }],
          }),
      },
    });
    open();
    await fill();
    await finish();
    await waitFor(() =>
      expect(screen.getByLabelText("사용자 이름")).toHaveAccessibleDescription(/쓸 수 없는 이름입니다/),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(passwordField()).toHaveValue("correct-horse-battery");
  });

  it("키 없이 열면 키를 묻고 로그를 보는 명령을 보인다. 틀린 키는 그 칸에 알린다", async () => {
    const server = loginServer({
      auth: NEW,
      answers: { "POST setup/check": () => problem(401, "setup_key_invalid") },
    });
    open("");
    expect(await screen.findByLabelText("명령")).toHaveValue("docker compose logs app");
    await userEvent.click(screen.getByRole("button", { name: "다음" }));
    expect(await screen.findByText("설정 키를 입력하세요.")).toBeInTheDocument();
    expect(server.bodyOf("POST setup/check")).toBeUndefined();
    await userEvent.type(screen.getByLabelText("설정 키"), KEY);
    await userEvent.click(screen.getByRole("button", { name: "다음" }));
    await waitFor(() =>
      expect(screen.getByLabelText("설정 키")).toHaveAccessibleDescription(/설정 키가 올바르지 않습니다/),
    );
  });

  it("만료된 키면 새 키를 발급하는 명령을 보인다", async () => {
    loginServer({ auth: NEW, answers: { "POST setup/check": () => problem(401, "setup_key_expired") } });
    open();
    expect(await screen.findByText("설정 키가 만료되었습니다")).toBeInTheDocument();
    expect(screen.getByLabelText("명령")).toHaveValue("docker compose exec app dodok-server setup key");
  });

  it.each([
    ["이미 설정을 마친 서버", {}, {}],
    ["그사이 다른 사람이 마침", NEW, { "POST setup/check": () => problem(409, "setup_completed") }],
  ])("%s면 로그인 화면으로 보낸다", async (_name, auth, answers) => {
    let done = false;
    loginServer({
      auth,
      answers: {
        ...answers,
        "GET /api/config": () => {
          const setup = "setup" in auth && !done ? auth.setup : { required: false };
          done = true;
          return json(200, {
            publicUrl: null,
            auth: { setup, methods: [], secondFactors: [], singleAccount: false },
          });
        },
      },
    });
    const { history } = open();
    expect(await screen.findByLabelText("이메일 또는 사용자 이름")).toBeInTheDocument();
    expect(history.location.pathname).toBe("/login");
  });
});
