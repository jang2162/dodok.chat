import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isPublicPath } from "@/app/router";
import { loginServer, problem } from "../../../test/loginServer";
import { json, renderRoute } from "../../../test/shellApi";

const KEY = "ABCDE-FGHJK-MNPQR-STVWX";

afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

const check = (more = {}) => json(200, { username: "mia", resetsSecondFactor: false, ...more });
const open = () => {
  window.location.hash = `#${KEY}`;
  return renderRoute("/recover");
};
async function fill(password: string, confirm = password) {
  await userEvent.type(await screen.findByLabelText("새 비밀번호"), password);
  await userEvent.type(screen.getByLabelText("비밀번호 확인"), confirm);
  await userEvent.click(screen.getByRole("button", { name: "비밀번호 변경" }));
}

describe("RecoverPage", () => {
  it("누구의 비밀번호인지 보이고, 키는 본문으로만 보내고 주소에서 지운다", async () => {
    const server = loginServer({ answers: { "POST recover/check": () => check() } });
    open();
    expect(await screen.findByText("mia 계정의 새 비밀번호를 입력하세요.")).toBeInTheDocument();
    expect(server.bodyOf("POST recover/check")).toEqual({ key: KEY });
    expect(window.location.hash).toBe("");
    expect(server.fetch.mock.calls.some(([url]) => String(url).includes(KEY))).toBe(false);
    expect(screen.queryByText(/모두 삭제됩니다/)).toBeNull();
  });

  it("바꾸면 로그인시키지 않고 로그인 화면에 이름을 채워 둔다", async () => {
    const server = loginServer({
      answers: {
        "POST recover/check": () => check(),
        "POST recover": () => new Response(null, { status: 204 }),
      },
    });
    const { history, router } = open();
    await fill("correct-horse-battery");
    expect(
      await screen.findByText("비밀번호를 변경했습니다. 새 비밀번호로 로그인하세요."),
    ).toBeInTheDocument();
    expect(server.bodyOf("POST recover")).toEqual({ key: KEY, password: "correct-horse-battery" });
    expect(history.location.pathname).toBe("/login");
    expect(history.location.href).not.toContain("mia");
    expect(router.history.canGoBack()).toBe(false);
    expect(screen.getByLabelText("이메일 또는 사용자 이름")).toHaveValue("mia");
    expect(screen.getByLabelText("비밀번호")).toHaveFocus();
  });

  it("2단계 인증까지 푸는 링크면 무엇이 지워지는지 먼저 알린다", async () => {
    loginServer({ answers: { "POST recover/check": () => check({ resetsSecondFactor: true }) } });
    open();
    expect(
      await screen.findByText("비밀번호를 변경하면 인증 앱, 복구 코드, 패스키가 모두 삭제됩니다."),
    ).toBeInTheDocument();
  });

  it("두 칸이 다르면 보내지 않고, 서버가 거절한 비밀번호는 그 칸에 알린다", async () => {
    const server = loginServer({
      answers: {
        "POST recover/check": () => check(),
        "POST recover": () =>
          json(400, {
            code: "validation_failed",
            errors: [{ path: "password", code: "too_common", userMessage: "흔한 비밀번호입니다." }],
          }),
      },
    });
    open();
    await fill("correct-horse-battery", "correct-horse-batterx");
    expect(await screen.findByText("비밀번호가 서로 다릅니다")).toBeInTheDocument();
    expect(server.bodyOf("POST recover")).toBeUndefined();
    await userEvent.type(screen.getByLabelText("비밀번호 확인"), "{Backspace}y");
    await userEvent.click(screen.getByRole("button", { name: "비밀번호 변경" }));
    await waitFor(() =>
      expect(screen.getByLabelText("새 비밀번호")).toHaveAccessibleDescription(/흔한 비밀번호입니다/),
    );
  });

  it("쓸 수 없는 링크와 키 없이 연 주소는 새 링크를 요청하게 한다", async () => {
    loginServer({ answers: { "POST recover/check": () => problem(401, "recovery_key_invalid") } });
    open();
    expect(await screen.findByText(/관리자에게 새 링크를 요청하세요/)).toBeInTheDocument();
    expect(screen.queryByLabelText("새 비밀번호")).toBeNull();
  });

  it("확인하지 못한 것(연결)이면 같은 키로 다시 시도한다", async () => {
    let down = true;
    loginServer({
      answers: {
        "POST recover/check": () => {
          if (down) throw new TypeError("Failed to fetch");
          return check();
        },
      },
    });
    open();
    expect(await screen.findByRole("alert")).toHaveTextContent("서버에 연결하지 못했습니다");
    down = false;
    await userEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByText("mia 계정의 새 비밀번호를 입력하세요.")).toBeInTheDocument();
  });
});

it("끊긴 세션의 401 이 로그인으로 보내지 않는 화면", () => {
  for (const path of ["/join/x", "/reset/x", "/recover", "/setup", "/setup/"])
    expect(isPublicPath(path)).toBe(true);
  for (const path of ["/", "/recovery", "/settings/security", "/c/setup"])
    expect(isPublicPath(path)).toBe(false);
});
