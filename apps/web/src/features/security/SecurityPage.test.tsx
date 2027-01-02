import type { SecurityOverview } from "@sillplate/auth/react";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authClient } from "@/features/auth/client";
import { NEW_APP, OLD_APP, desktopApp } from "../../../test/desktopApp";
import { CODES, OVERVIEW, TOTP, USER, loginServer, problem, signedIn } from "../../../test/loginServer";
import { ME, json, renderRoute } from "../../../test/shellApi";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MEMBER = { ...ME, role: "member" };
const done = () => new Response(null, { status: 204 });
const AT = "2026-12-24T09:00:00.000Z";
const KEY = { id: "01a00000-0000-7000-8000-0000000000b1", name: "Mac", createdAt: AT, lastUsedAt: null };
const ON: Partial<SecurityOverview> = { enabled: true, totp: { createdAt: AT }, recoveryCodesLeft: 8 };

type Answers = NonNullable<Parameters<typeof loginServer>[0]>["answers"];
/** 보안 탭을 연다. `overview` 를 바꾸면 다음에 받을 때 따라온다 */
async function open(
  overview: Partial<SecurityOverview> = {},
  {
    me = MEMBER,
    answers = {},
    token = { usable: null, isPassword: false },
  }: { me?: unknown; answers?: Answers; token?: unknown } = {},
) {
  const now = { ...OVERVIEW, ...overview };
  const server = loginServer({
    loggedIn: true,
    me,
    answers: {
      "GET security": () => json(200, now),
      "GET session": () => json(200, { user: { ...USER, username: "mia", email: "mia@example.com" } }),
      "GET /api/v1/orgs/default/local-token": () => json(200, token),
      ...answers,
    },
  });
  const { history } = renderRoute("/settings/security");
  const page = within(await screen.findByTestId("page-security"));
  await page.findByText("인증 앱");
  return { server, page, history, now };
}
const press = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));

describe("SecurityPage — 비밀번호", () => {
  const fill = async (current: string, next: string, confirm = next) => {
    await press("비밀번호 변경");
    await userEvent.type(await screen.findByLabelText("현재 비밀번호"), current);
    await userEvent.type(screen.getByLabelText("새 비밀번호"), next);
    await userEvent.type(screen.getByLabelText("새 비밀번호 확인"), confirm);
    await press("변경");
  };

  it("바꾸면 창을 닫고 다른 기기의 로그인이 끊겼다고 알린다", async () => {
    const { server } = await open({}, { answers: { "POST change-password": done } });
    await fill("old-password-12", "correct-horse-battery");
    expect(
      await screen.findByText("비밀번호를 변경했습니다. 다른 기기에서는 로그아웃됩니다."),
    ).toBeInTheDocument();
    expect(server.bodyOf("POST change-password")).toEqual({
      currentPassword: "old-password-12",
      newPassword: "correct-horse-battery",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("틀린 현재 비밀번호(401)는 그 칸 아래에 알리고 초점을 옮긴다 — 로그인 화면으로 가지 않는다", async () => {
    const { history } = await open(
      {},
      { answers: { "POST change-password": () => problem(401, "invalid_credentials") } },
    );
    await fill("wrong-password-1", "correct-horse-battery");
    const current = screen.getByLabelText("현재 비밀번호");
    await waitFor(() => expect(current).toHaveAccessibleDescription("현재 비밀번호가 올바르지 않습니다"));
    await waitFor(() => expect(current).toHaveFocus());
    expect(history.location.pathname).toBe("/settings/security");
  });

  it("두 칸이 다르면 보내지 않고, 서버가 거절한 새 비밀번호는 그 칸에 알린다", async () => {
    const { server } = await open(
      {},
      {
        answers: {
          "POST change-password": () =>
            json(400, {
              code: "validation_failed",
              errors: [{ path: "newPassword", code: "too_common", userMessage: "흔한 비밀번호입니다." }],
            }),
        },
      },
    );
    await fill("old-password-12", "correct-horse-battery", "correct-horse-batterx");
    expect(await screen.findByText("비밀번호가 서로 다릅니다")).toBeInTheDocument();
    expect(server.bodyOf("POST change-password")).toBeUndefined();
    await userEvent.type(screen.getByLabelText("새 비밀번호 확인"), "{Backspace}y");
    await press("변경");
    await waitFor(() =>
      expect(screen.getByLabelText("새 비밀번호")).toHaveAccessibleDescription(/흔한 비밀번호입니다/),
    );
  });

  it("그사이 로그인이 끊겼으면 로그인 화면으로 가고, 로그인하면 이 탭으로 돌아온다", async () => {
    const onExpired = vi.fn();
    const { registerUnauthorized } = await import("@/app/session");
    const off = registerUnauthorized(onExpired);
    await open({}, { answers: { "POST change-password": () => problem(401, "session_required") } });
    await fill("old-password-12", "correct-horse-battery");
    await waitFor(() => expect(onExpired).toHaveBeenCalled());
    off();
  });
});

describe("SecurityPage — 소유자의 로컬 토큰", () => {
  const OWNER = { ...ME, role: "owner" };
  const token = {
    usable: { expiresAt: "2027-04-02T00:00:00.000Z", lastUsedAt: null },
    isPassword: true,
  };

  it("비밀번호가 아직 토큰이면 바꾸라고 알리고, 기한과 폐기를 보인다", async () => {
    let usable: unknown = token.usable;
    const { server } = await open(
      {},
      {
        me: OWNER,
        answers: {
          "GET /api/v1/orgs/default/local-token": () => json(200, { ...token, usable }),
          "DELETE /api/v1/orgs/default/local-token": () => {
            usable = null;
            return done();
          },
        },
      },
    );
    expect(await screen.findByText(/비밀번호가 아직 로컬 토큰입니다/)).toBeInTheDocument();
    expect(screen.getByText(/스크립트에서 2027-04-02까지/)).toBeInTheDocument();
    await press("이전 로컬 토큰 폐기");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(server.sent.some((s) => s.to.startsWith("DELETE"))).toBe(false);
    await userEvent.click(dialog.getByRole("button", { name: "폐기" }));
    await waitFor(() => expect(screen.queryByText("이전 로컬 토큰")).toBeNull());
  });

  it("멤버에게는 묻지도 보이지도 않는다", async () => {
    const { server } = await open();
    expect(screen.queryByText("이전 로컬 토큰")).toBeNull();
    expect(server.sent.some((s) => s.to.includes("local-token"))).toBe(false);
  });
});

describe("SecurityPage — 2단계 인증", () => {
  it("인증 앱을 등록하면 복구 코드를 보이고, 완료를 눌러야 닫힌다", async () => {
    const { server, now } = await open(
      {},
      {
        answers: {
          "POST totp/setup": () => json(200, TOTP),
          "POST totp": () => {
            Object.assign(now, ON);
            return signedIn({ recoveryCodes: CODES });
          },
        },
      },
    );
    await press("인증 앱 등록");
    const first = (await screen.findAllByRole("textbox", { name: /1번째 자리/ }))[0]!;
    await userEvent.click(first);
    await userEvent.keyboard("123456");
    await press("등록");
    expect(await screen.findByText(CODES[0]!)).toBeInTheDocument();
    expect(server.bodyOf("POST totp")).toEqual({ state: "sealed", code: "123456" });
    await userEvent.keyboard("{Escape}");
    expect(screen.getByText(CODES[0]!)).toBeInTheDocument();
    await press("완료");
    await waitFor(() => expect(screen.queryByText(CODES[0]!)).toBeNull());
    expect(await screen.findByText("8개 남음")).toBeInTheDocument();
  });

  it("마지막 수단을 끄기 전에 비밀번호만으로 로그인하게 된다고 묻는다", async () => {
    const { server } = await open(ON, { answers: { "POST totp/remove": done } });
    await press("인증 앱 끄기");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText(/이제 비밀번호만으로 로그인할 수 있습니다/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "끄기" }));
    await waitFor(() => expect(server.sent.some((s) => s.to === "POST totp/remove")).toBe(true));
  });

  it("필수인 서버에서는 하나뿐인 수단을 뺄 수 없고 그 이유를 보인다", async () => {
    await open({ ...ON, required: true });
    expect(screen.getByText(/하나뿐인 수단은 삭제할 수 없습니다/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "인증 앱 끄기" })).toBeNull();
    expect(screen.getByRole("button", { name: "인증 앱 변경" })).toBeInTheDocument();
  });

  it("확인한 지 오래됐으면 본인 확인을 거쳐 하던 일을 잇는다 — 취소하면 오류로 보이지 않는다", async () => {
    let confirmed = false;
    const { server } = await open(ON, {
      answers: {
        "POST recovery-codes": () =>
          confirmed ? json(200, { recoveryCodes: CODES }) : problem(403, "confirmation_required"),
        "POST confirm": () => {
          confirmed = true;
          return done();
        },
      },
    });
    const reissue = async () => {
      await press("복구 코드 새로 발급");
      const ask = within(await screen.findByRole("dialog", { name: "복구 코드를 새로 발급할까요?" }));
      await userEvent.click(ask.getByRole("button", { name: "새로 발급" }));
      return within(await screen.findByRole("dialog", { name: "본인 확인" }));
    };
    await userEvent.click((await reissue()).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/본인 확인이 필요합니다/)).toBeNull();

    const confirm = await reissue();
    await userEvent.type(confirm.getByLabelText("비밀번호"), "correct-horse-battery");
    await userEvent.click(confirm.getAllByRole("textbox", { name: /1번째 자리/ })[0]!);
    await userEvent.keyboard("123456");
    await userEvent.click(confirm.getByRole("button", { name: "확인" }));
    expect(await screen.findByText(CODES[0]!)).toBeInTheDocument();
    expect(server.bodyOf("POST confirm")).toEqual({ password: "correct-horse-battery", code: "123456" });
  });

  it("받지 못하면 다시 시도하게 한다", async () => {
    let down = true;
    loginServer({
      loggedIn: true,
      me: MEMBER,
      answers: {
        "GET security": () => {
          if (down) throw new TypeError("Failed to fetch");
          return json(200, OVERVIEW);
        },
      },
    });
    renderRoute("/settings/security");
    expect(await screen.findByText(/서버에 연결하지 못했습니다/)).toBeInTheDocument();
    down = false;
    await press("다시 시도");
    expect(await screen.findByText("인증 앱")).toBeInTheDocument();
  });
});

describe("SecurityPage — 패스키", () => {
  it("쓸 수 있는 브라우저면 등록한 것과 추가를 보인다", async () => {
    vi.spyOn(authClient, "supportsPasskeys").mockReturnValue(true);
    const remove = vi.fn(done);
    const { server } = await open({ passkeys: [KEY] }, { answers: { "POST passkeys/remove": remove } });
    const row = screen.getByRole("region", { name: "패스키" });
    expect(within(row).getByText("2026-12-24 등록")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "패스키 추가" })).toBeInTheDocument();
    await press("Mac 패스키 삭제");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText("‘Mac’ 패스키를 삭제할까요?")).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(server.bodyOf("POST passkeys/remove")).toEqual({ id: KEY.id }));
  });

  it("쓸 수 없는 브라우저(데스크톱 앱 포함)면 추가하지 못하지만, 등록한 것은 보고 지울 수 있다", async () => {
    await open({ passkeys: [KEY] });
    const row = screen.getByRole("region", { name: "패스키" });
    expect(within(row).queryByRole("button", { name: "패스키 추가" })).toBeNull();
    expect(within(row).getByRole("button", { name: "Mac 패스키 삭제" })).toBeInTheDocument();
  });

  it("쓸 수 없고 등록한 것도 없으면 그 묶음이 없다", async () => {
    await open();
    expect(screen.queryByRole("region", { name: "패스키" })).toBeNull();
  });
});

describe("SecurityPage — 데스크톱 앱", () => {
  const passkeys = () => screen.getByRole("region", { name: "패스키" });

  it("패스키는 브라우저에서 추가한다. 주소는 앱이 짓는다", async () => {
    const app = desktopApp(NEW_APP);
    await open();
    await userEvent.click(
      await within(await screen.findByRole("region", { name: "패스키" })).findByRole("button", {
        name: "브라우저에서 패스키 추가",
      }),
    );
    expect(app.sent("open_security")).toEqual([{}]);
    expect(within(passkeys()).queryByRole("button", { name: "패스키 추가" })).toBeNull();
  });

  it("브라우저를 열지 못하면 알린다", async () => {
    desktopApp(NEW_APP, {
      open_security: () => {
        throw new Error("no browser");
      },
    });
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "브라우저에서 패스키 추가" }));
    expect(await screen.findByText("브라우저를 열지 못했습니다. 다시 시도하세요.")).toBeInTheDocument();
  });

  it("그 일을 모르는 옛 앱에는 추가가 없다", async () => {
    desktopApp(OLD_APP);
    await open({ passkeys: [KEY] });
    expect(within(passkeys()).queryByRole("button", { name: /추가/ })).toBeNull();
  });

  /** 수단이 패스키뿐이고 복구 코드도 다 쓴 사람이 본인 확인을 받아야 할 때 */
  async function stuck() {
    await open(
      { enabled: true, passkeys: [KEY], recoveryCodesLeft: 0 },
      { answers: { "POST passkeys/remove": () => problem(403, "confirmation_required") } },
    );
    await press("Mac 패스키 삭제");
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "삭제" }),
    );
    return within(await screen.findByRole("dialog", { name: "본인 확인" }));
  }

  it("앱 안에서 본인을 확인할 수 없는 사람은 브라우저로 보낸다", async () => {
    const app = desktopApp(NEW_APP);
    const dialog = await stuck();
    expect(
      dialog.getByText("이 앱에서는 패스키로 확인할 수 없습니다. 브라우저에서 보안 설정을 변경하세요."),
    ).toBeInTheDocument();
    expect(dialog.queryByLabelText("비밀번호")).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "브라우저에서 열기" }));
    expect(app.sent("open_security")).toEqual([{}]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("브라우저를 열 줄 모르는 옛 앱이면 버튼 없이 알리기만 한다", async () => {
    desktopApp(OLD_APP);
    const dialog = await stuck();
    expect(dialog.getByText(/브라우저에서 보안 설정을 변경하세요/)).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "브라우저에서 열기" })).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
