/** 데스크톱 앱에서 패스키로 로그인하기 — 앱의 화면과, 앱이 연 브라우저의 화면 */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NEW_APP, OLD_APP, desktopApp } from "../../../test/desktopApp";
import { CODES, loginServer, problem, signedIn } from "../../../test/loginServer";
import { json, renderRoute } from "../../../test/shellApi";
import { authClient } from "./client";
import { appLink } from "./passkeyWay";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

const TAG = "AbCdEfGhIjKlMnOpQrSt-_";
const RETURNED = "desktop://sign-in-returned";
const UPDATE = "패스키로 로그인하려면 메뉴 막대의 dodok 아이콘에서 앱을 업데이트하세요.";
const button = (name: string) => screen.findByRole("button", { name });
const press = async (name: string) => userEvent.click(await button(name));
const typeNumber = async (code: string) => {
  await userEvent.click((await screen.findAllByRole("textbox", { name: /1번째 자리/ }))[0]!);
  await userEvent.keyboard(code);
};

type Answers = NonNullable<Parameters<typeof loginServer>[0]>["answers"];
const START = () => json(200, { request: "request.signed", tag: TAG, expiresIn: 300 });
/** 공개 주소가 이 화면의 주소이고 패스키를 등록한 사람이 있는 서버 */
function server(answers: Answers = {}, methods = ["password", "passkey"]) {
  const api = loginServer({ auth: { methods }, answers: { "POST app-sign-in/start": START, ...answers } });
  const { fetch } = api;
  const inner = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (input, init) => {
    const res = await inner(input, init);
    if (String(input) !== "/api/config") return res;
    return json(200, { ...((await res.json()) as object), publicUrl: window.location.origin });
  });
  const to = (path: string) => api.sent.filter((s) => s.to === `POST app-sign-in/${path}`).map((s) => s.body);
  return { ...api, to };
}
const secondStep = (...methods: string[]) => ({
  "POST sign-in": () => json(200, { status: "second_factor_required", methods }),
});
async function password() {
  await userEvent.type(await screen.findByLabelText("이메일 또는 사용자 이름"), "mia@example.com");
  await userEvent.type(screen.getByLabelText("비밀번호"), "correct-horse-battery{Enter}");
}

describe("앱의 로그인 화면", () => {
  it("브라우저를 열고 기다리다가, 돌아온 링크로 로그인한다", async () => {
    const api = server({ "POST app-sign-in/finish": () => signedIn() });
    const app = desktopApp(NEW_APP);
    const { router } = renderRoute("/login");
    await press("패스키로 로그인");
    expect(await screen.findByRole("heading", { name: "브라우저에서 확인하세요" })).toBeInTheDocument();
    // 화면은 요청만 준다. 주소는 앱이 짓는다
    expect(app.sent("open_sign_in")).toEqual([{ request: "request.signed" }]);
    await press("브라우저 다시 열기");
    expect(app.sent("open_sign_in")).toHaveLength(2);
    expect(api.to("start")).toHaveLength(1);

    await app.emit(RETURNED, { request: TAG, code: "048320" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    const [start] = api.to("start") as { verifierHash: string }[];
    const [finish] = api.to("finish") as { request: string; verifier: string; code: string }[];
    expect(finish).toEqual({
      request: "request.signed",
      code: "048320",
      verifier: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(finish!.verifier).not.toBe(start!.verifierHash);
  });

  it("이 화면이 시작하지 않은 링크로는 아무것도 보내지 않는다", async () => {
    const api = server();
    const app = desktopApp(NEW_APP);
    renderRoute("/login");
    await button("패스키로 로그인");
    await app.emit(RETURNED, { request: TAG, code: "048320" });
    await press("패스키로 로그인");
    await screen.findByText("브라우저에서 확인하세요");
    for (const payload of [
      { request: "ZZZZZZZZZZZZZZZZZZZZZZ", code: "048320" },
      { request: TAG },
      { code: "048320" },
      null,
      "x",
    ])
      await app.emit(RETURNED, payload);
    await press("다른 방법으로 로그인");
    await app.emit(RETURNED, { request: TAG, code: "048320" });
    expect(screen.getByLabelText("비밀번호")).toBeInTheDocument();
    expect(api.to("finish")).toEqual([]);
  });

  it("숫자를 옮겨 적어도 된다. 틀리면 그 칸에 알리고 계속 기다린다", async () => {
    let tries = 0;
    const api = server({
      "POST app-sign-in/finish": () => (++tries === 1 ? problem(401, "app_code_invalid") : signedIn()),
    });
    desktopApp(NEW_APP);
    const { router } = renderRoute("/login");
    await press("패스키로 로그인");
    await press("앱으로 돌아오지 않으면 숫자로 로그인");
    await press("로그인");
    expect(screen.getByText("숫자 여섯 자리를 입력하세요.")).toBeInTheDocument();
    expect(api.to("finish")).toEqual([]);
    await typeNumber("483210");
    await press("로그인");
    expect(
      await screen.findByText("숫자가 올바르지 않습니다. 브라우저에 나온 숫자를 확인하세요."),
    ).toBeInTheDocument();
    await press("로그인");
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it.each([
    ["app_sign_in_expired", "시간이 지나 만료되었습니다. 다시 시작하세요."],
    ["app_code_exhausted", "숫자를 다섯 번 잘못 입력했습니다. 다시 시작하세요."],
  ])("끝난 요청(%s)은 까닭을 알리고 새로 시작한다", async (reason, text) => {
    const api = server({ "POST app-sign-in/finish": () => problem(401, reason) });
    const app = desktopApp(NEW_APP);
    renderRoute("/login");
    await press("패스키로 로그인");
    await screen.findByText("브라우저에서 확인하세요");
    await app.emit(RETURNED, { request: TAG, code: "048320" });
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    await press("패스키로 다시 로그인");
    await button("브라우저 다시 열기");
    expect(api.to("start")).toHaveLength(2);
    expect(app.sent("open_sign_in")).toHaveLength(2);
  });

  it("브라우저를 열지 못하면 알리고, 다시 열 수 있다", async () => {
    server();
    desktopApp(NEW_APP, {
      open_sign_in: () => {
        throw { code: "failed", message: "x" };
      },
    });
    renderRoute("/login");
    await press("패스키로 로그인");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "브라우저를 열지 못했습니다. 다시 시도하세요.",
    );
    expect(await button("브라우저 다시 열기")).toBeEnabled();
  });

  it("2단계 인증의 패스키도 같은 길로 간다. 그만두면 그 단계로 돌아온다", async () => {
    const api = server(secondStep("totp", "recovery_code", "passkey"), ["password"]);
    const app = desktopApp(NEW_APP);
    renderRoute("/login");
    await password();
    await press("패스키로 로그인");
    await screen.findByText("브라우저에서 확인하세요");
    expect(app.sent("open_sign_in")).toHaveLength(1);
    await press("다른 방법으로 로그인");
    expect(await screen.findByText("인증 앱의 코드")).toBeInTheDocument();
    expect(api.to("finish")).toEqual([]);
  });

  it("복구 코드가 하나도 없는 사람에게는 들어온 뒤 새 코드를 보인다", async () => {
    server({
      "POST app-sign-in/finish": () => signedIn({ recoveryCodesLeft: 0 }),
      "POST recovery-codes": () => json(200, { recoveryCodes: CODES }),
    });
    const app = desktopApp(NEW_APP);
    const { router } = renderRoute("/login");
    await press("패스키로 로그인");
    await screen.findByText("브라우저에서 확인하세요");
    await app.emit(RETURNED, { request: TAG, code: "048320" });
    expect(await screen.findByText(CODES[0]!)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/login");
    await press("완료");
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("패스키를 쓰는 사람이 없는 서버에는 버튼도 안내도 없다", async () => {
    server({}, ["password"]);
    desktopApp(OLD_APP);
    renderRoute("/login");
    await screen.findByLabelText("비밀번호");
    expect(screen.queryByRole("button", { name: "패스키로 로그인" })).toBeNull();
    expect(screen.queryByText(UPDATE)).toBeNull();
  });

  it("공개 주소가 아닌 주소로 연결한 앱에는 버튼도 안내도 없고, 2단계 인증에서도 뺀다", async () => {
    loginServer({
      auth: { methods: ["password", "passkey"] },
      answers: secondStep("passkey", "recovery_code"),
    });
    desktopApp(NEW_APP);
    renderRoute("/login");
    await password();
    expect(await screen.findByLabelText("복구 코드")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "패스키로 로그인" })).toBeNull();
  });
});

describe("업데이트하지 않은 앱", () => {
  // 공개된 앱이 저마다 답하는 그대로
  it.each([
    { ...OLD_APP, appVersion: "0.1.0" },
    OLD_APP,
    { ...OLD_APP, appVersion: "0.3.0-preview.3", openDocument: true, openSettings: true },
  ])("$appVersion: 버튼을 숨기고 어디서 업데이트하는지 알린다", async (info) => {
    server();
    desktopApp(info);
    renderRoute("/login");
    expect(await screen.findByText(UPDATE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "패스키로 로그인" })).toBeNull();
  });

  it("수단이 패스키뿐인 사람은 복구 코드로 들어온다", async () => {
    server({
      ...secondStep("passkey", "recovery_code"),
      "POST sign-in/second-factor": () => signedIn({ recoveryCodesLeft: 9 }),
    });
    desktopApp(OLD_APP);
    const { router } = renderRoute("/login");
    await password();
    expect(await screen.findByText(/이 버전의 앱에서는 패스키를 사용할 수 없습니다/)).toHaveTextContent(
      "메뉴 막대의 dodok 아이콘에서 앱을 업데이트하세요.",
    );
    expect(screen.queryByRole("button", { name: "패스키로 로그인" })).toBeNull();
    await press("복구 코드로 로그인");
    await userEvent.type(await screen.findByLabelText("복구 코드"), CODES[0]!);
    expect(screen.queryByRole("button", { name: "패스키로 로그인" })).toBeNull();
    await press("로그인");
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("복구 코드도 없으면 처음으로만 돌아간다", async () => {
    server(secondStep("passkey"));
    desktopApp({ ...OLD_APP, os: "windows" });
    renderRoute("/login");
    await password();
    expect(await screen.findByText(/트레이의 dodok 아이콘에서/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "복구 코드로 로그인" })).toBeNull();
    await press("처음으로");
    expect(await screen.findByLabelText("비밀번호")).toBeInTheDocument();
  });
});

describe("앱이 연 브라우저의 화면", () => {
  const PERSON = { id: "u", username: "mia", name: "미아", email: "mia@example.com", role: "user" };
  const APPROVAL = { code: "483201", tag: TAG, user: PERSON, expiresIn: 200 };

  /** 화면을 열고, 패스키의 창은 바로 확인한 것으로 한다 */
  function open({
    hash = "#request.signed",
    loggedIn = false,
    approve = [APPROVAL] as (object | Error)[],
  } = {}) {
    const api = loginServer({ loggedIn });
    const asked: string[] = [];
    const answers = [...approve];
    const spy = vi.spyOn(authClient, "openAppSignIn").mockImplementation(async (request) => {
      asked.push(request);
      if (request === "old") throw authClient.errorFor("app_sign_in_expired");
      return {
        expiresIn: 300,
        approve: async () => {
          const next = answers.length > 1 ? answers.shift()! : answers[0]!;
          if (next instanceof Error) throw next;
          return next as typeof APPROVAL & { user: typeof PERSON & { role: "user" } };
        },
      };
    });
    const go = vi.spyOn(appLink, "open").mockReturnValue();
    window.history.replaceState(null, "", `/sign-in/app${hash}`);
    return { api, asked, spy, go, ...renderRoute(`/sign-in/app${hash}`) };
  }

  it("로그인된 브라우저여도 누르기 전에는 승인하지 않는다. 요청은 주소창에서 지운다", async () => {
    const { asked, router } = open({ loggedIn: true });
    expect(await screen.findByText(/직접 누르지 않았다면 이 창을 닫으세요/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "dodok 앱에 로그인" })).toBeInTheDocument();
    expect(await button("패스키로 확인")).toBeEnabled();
    expect(asked.every((request) => request === "request.signed")).toBe(true);
    expect(window.location.hash).toBe("");
    expect(router.state.location.pathname).toBe("/sign-in/app");
    expect(screen.queryByText("미아")).toBeNull();
  });

  it("누구로 로그인되는지 보이고 앱으로 돌려보낸다. 숫자는 펴야 보인다", async () => {
    const { go } = open();
    await press("패스키로 확인");
    expect(await screen.findByText("미아")).toBeInTheDocument();
    expect(screen.getByText("mia@example.com")).toBeInTheDocument();
    await press("dodok 앱으로 돌아가기");
    expect(go).toHaveBeenCalledExactlyOnceWith(
      `dodok://sign-in?server=${encodeURIComponent(window.location.origin)}&request=${TAG}&code=483201`,
    );
    // 링크를 복사해 남에게 줄 수 없게 화면에 링크를 두지 않는다
    expect(document.body.innerHTML).not.toContain("483201");
    expect(document.querySelector("a[href^='dodok:']")).toBeNull();
    await press("앱이 열리지 않으면 숫자로 로그인");
    expect(screen.getByLabelText("앱에 입력할 숫자")).toHaveTextContent("483 201");
    expect(screen.getByText(/다른 사람에게 알려 주지 마세요/)).toBeInTheDocument();
  });

  it("다른 계정을 고르면 앞 숫자를 버리고 다시 확인한다", async () => {
    const second = {
      ...APPROVAL,
      code: "111222",
      user: { ...PERSON, name: "준", email: null, username: "jun" },
    };
    const { spy } = open({ approve: [APPROVAL, authClient.errorFor("passkey_cancelled"), second] });
    await press("패스키로 확인");
    const before = spy.mock.calls.length;
    await press("다른 계정 사용");
    // 취소했다. 앞사람의 것이 남아 있지 않다
    expect(await screen.findByRole("alert")).toHaveTextContent("패스키 확인을 마치지 못했습니다");
    expect(screen.queryByText("미아")).toBeNull();
    expect(spy.mock.calls.length).toBe(before + 1);
    await press("패스키로 확인");
    expect(await screen.findByText("준")).toBeInTheDocument();
    expect(screen.getByText("jun")).toBeInTheDocument();
  });

  it.each([
    ["만료된 요청", "#old"],
    ["요청 없이 연 화면", ""],
  ])("%s이면 앱에서 다시 시작하게 한다", async (_name, hash) => {
    const { go } = open({ hash });
    expect(await screen.findByRole("heading", { name: "만료된 로그인 요청입니다" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "패스키로 확인" })).toBeNull();
    await press("dodok 앱으로 돌아가기");
    expect(go).toHaveBeenCalledExactlyOnceWith(
      `dodok://connect?server=${encodeURIComponent(window.location.origin)}`,
    );
  });
});
