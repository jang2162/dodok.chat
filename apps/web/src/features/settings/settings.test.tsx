import type { Channel } from "@dodok/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "@/ui/toast";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { stubMedia } from "../../../test/media";
import { CH2, uid } from "../../../test/fixtures";
import { ME, channelOf, json, renderRoute } from "../../../test/shellApi";
import {
  CH,
  DEV,
  DEV_AGENT,
  FIN,
  FIN_AGENT,
  OWNER,
  agentOf,
  gate,
  memberOf,
  stubSettingsServer,
} from "../../../test/settingsServer";
import { PROMPT_SAVED_NOTICE } from "./PromptSection";

const region = (name: string) => screen.findByRole("region", { name });
/** 패널 아래 저장 막대 — 바뀐 칸이 있을 때만 있다 */
const saveBar = () => screen.getByRole("region", { name: "저장하지 않은 변경" });
const saveBarButton = () => within(saveBar()).getByRole("button", { name: /^저장/ });
const channelUrl = `/api/v1/orgs/default/channels/${CH}`;
const apiErr = (status: number, code: string, message: string) => json(status, { code, message });

let toastError: MockInstance<typeof toast.error>;
beforeEach(() => {
  toastError = vi.spyOn(toast, "error");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("패널", () => {
  it("넓은 화면: 채널 화면 오른쪽에 섹션 넷, 「설정 닫기」 → /c/:id", async () => {
    stubSettingsServer();
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`);
    const panel = await screen.findByTestId("page-channel-panel");
    expect(screen.getByTestId("page-channel")).toContainElement(panel);
    // 보이는 제목 줄은 없다 — 제목은 패널(aside)의 이름으로만 남는다
    expect(within(panel).getByRole("heading", { name: "채널 설정" })).toHaveClass("sr-only");
    expect(screen.getByRole("complementary", { name: "채널 설정" })).toBe(panel);
    const tabs = within(panel).getByRole("navigation", { name: "패널 탭" });
    expect(within(tabs).getByRole("link", { name: "설정" })).toHaveAttribute("aria-current", "page");
    expect(within(tabs).getByRole("link", { name: "활동" })).not.toHaveAttribute("aria-current");
    for (const name of ["기본", "채널 프롬프트", "릴레이 정책", "멤버"]) {
      expect(await within(panel).findByRole("region", { name })).toBeInTheDocument();
    }
    await userEvent.click(within(panel).getByRole("link", { name: "설정 닫기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}`));
    expect(screen.queryByTestId("page-channel-panel")).not.toBeInTheDocument();
  });

  /**
   * 누른 「설정 닫기」 링크는 패널과 함께 언마운트돼 초점이 `<body>` 로 떨어졌다(p2-t14 걱정 6) — 좁은 화면 시트(D14)처럼
   * 헤더의 「채널 설정」 링크로 돌려준다. 마우스로 눌러도 키보드로 눌러도
   */
  it("넓은 화면: 「설정 닫기」를 누르면 초점이 헤더의 「채널 설정」 링크로 간다 — <body> 가 아니다", async () => {
    stubMedia(false);
    stubSettingsServer();
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`);
    const header = await screen.findByTestId("channel-header");
    const opener = within(header).getByRole("link", { name: "채널 설정" });

    await userEvent.click(
      within(await screen.findByTestId("page-channel-panel")).getByRole("link", { name: "설정 닫기" }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}`));
    await waitFor(() => expect(screen.queryByTestId("page-channel-panel")).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(opener).toHaveFocus();

    // 다시 열어 키보드로 닫아도 같다
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/settings`));
    within(await screen.findByTestId("page-channel-panel"))
      .getByRole("link", { name: "설정 닫기" })
      .focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByTestId("page-channel-panel")).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it("폭이 바뀌어도(오른쪽 패널 ↔ 전체 화면 시트) 고치던 초안은 그대로다", async () => {
    const media = stubMedia(false);
    stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const basic = await region("기본");
    await userEvent.type(within(basic).getByLabelText("이름"), "-고침");
    await userEvent.type(within(await region("채널 프롬프트")).getByLabelText("채널 프롬프트"), "짧게");

    media.setNarrow(true);
    const sheet = await screen.findByRole("dialog", { name: "채널 설정" });
    expect(within(sheet).getByLabelText("이름")).toHaveValue("general-고침");
    expect(within(sheet).getByRole("textbox", { name: "채널 프롬프트" })).toHaveValue("짧게");

    media.setNarrow(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const panel = screen.getByTestId("page-channel-panel");
    expect(within(panel).getByLabelText("이름")).toHaveValue("general-고침");
    expect(within(panel).getByRole("textbox", { name: "채널 프롬프트" })).toHaveValue("짧게");
  });

  it("좁은 화면: 전체 화면 시트, 닫기 → /c/:id", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string): MediaQueryList => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
    stubSettingsServer();
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`);
    const sheet = await screen.findByRole("dialog", { name: "채널 설정" });
    expect(within(sheet).getByTestId("page-channel-panel")).toBeInTheDocument();
    expect(await within(sheet).findByRole("region", { name: "기본" })).toBeInTheDocument();
    await userEvent.click(within(sheet).getByRole("button", { name: "닫기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}`));
    expect(screen.queryByRole("dialog", { name: "채널 설정" })).not.toBeInTheDocument();
  });

  /**
   * 라우트 컴포넌트는 채널을 옮겨도 남는다 — 안쪽(`SettingsBody`)을 `key={channelId}` 로 새로 그려야 열린 대화상자(제거 확인)
   * 같은 섹션 상태가 옮겨 간 채널로 넘어가지 않는다. 바뀐 것이 없으면 묻지 않고 옮긴다 — 그래서 이 길이 `key` 를 잰다
   */
  const ch2Server = () =>
    stubSettingsServer({
      override: ({ method, url }) =>
        method === "GET" && url === `/api/v1/orgs/default/channels/${CH2}`
          ? json(200, { channel: channelOf(CH2, { name: "random" }) })
          : method === "GET" && url === `/api/v1/orgs/default/channels/${CH2}/members`
            ? json(200, { members: [] })
            : undefined,
    });
  const ch2Client = () => {
    const queryClient = createQueryClient(() => {});
    queryClient.setQueryData<Channel>(qk.channel(CH2), channelOf(CH2, { name: "random" }));
    return queryClient;
  };
  const toCh2 = (router: ReturnType<typeof renderRoute>["router"]) =>
    void router.navigate({
      to: "/c/$channelId/s/$conversationId/settings",
      params: { channelId: CH2, conversationId: CH2 },
    });

  it("채널을 옮기면(패널이 남아 있어도) 안쪽을 새로 그린다 — 열어 둔 섹션 상태(보관 펼침·확인 대화상자)가 따라가지 않는다", async () => {
    const server = ch2Server();
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`, ch2Client());
    const archive = await region("채널 보관");
    await userEvent.click(within(archive).getByRole("button", { name: "채널 보관" }));
    await userEvent.click(within(archive).getByRole("button", { name: "이 채널 보관" }));
    expect(
      await screen.findByRole("alertdialog", { name: "#general 채널을 보관할까요?" }),
    ).toBeInTheDocument();
    const panel = screen.getByTestId("page-channel-panel");

    toCh2(router);
    await waitFor(() =>
      expect(within(screen.getByTestId("page-channel-panel")).getByLabelText("이름")).toHaveValue("random"),
    );
    // 라우트 컴포넌트는 그대로다 — 안쪽만 새로 그렸다
    expect(screen.getByTestId("page-channel-panel")).toBe(panel);
    expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument();
    expect(within(await region("채널 보관")).getByRole("button", { name: "채널 보관" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(server.writes()).toEqual([]);
  });

  it("고치던 초안이 있으면 먼저 묻는다 — 「나가기」로 옮기면 옮겨 간 채널 값, 막대 없음", async () => {
    const server = ch2Server();
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`, ch2Client());
    await userEvent.type(within(await region("기본")).getByLabelText("이름"), "-초안");

    toCh2(router);
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "저장하지 않은 변경 1개" })).getByRole("button", {
        name: "나가기",
      }),
    );
    await waitFor(() =>
      expect(within(screen.getByTestId("page-channel-panel")).getByLabelText("이름")).toHaveValue("random"),
    );
    await region("기본");
    expect(screen.queryByRole("region", { name: "저장하지 않은 변경" })).not.toBeInTheDocument();
    expect(server.writes()).toEqual([]);
  });

  it("목록의 자리값으로는 폼을 채우지 않는다 — 상세를 받은 뒤 그 값으로", async () => {
    const detail = gate();
    stubSettingsServer({
      channelList: () => [channelOf(CH, { name: "목록 이름" })],
      override: async ({ method, url }) => {
        if (method === "GET" && url === channelUrl) await detail.opened;
        return undefined;
      },
    });
    const queryClient = createQueryClient(() => {});
    queryClient.setQueryData<Channel[]>(qk.channels, [channelOf(CH, { name: "목록 이름" })]);
    renderRoute(`/c/${CH}/s/${CH}/settings`, queryClient);
    const panel = await screen.findByTestId("page-channel-panel");
    // 헤더는 자리값으로 곧바로 그리지만, 패널은 기다린다
    expect(await within(screen.getByTestId("channel-header")).findByText("목록 이름")).toBeInTheDocument();
    expect(within(panel).getByRole("status")).toHaveTextContent("불러오는 중…");
    expect(within(panel).queryByRole("region", { name: "기본" })).not.toBeInTheDocument();

    detail.open();
    const basic = await within(panel).findByRole("region", { name: "기본" });
    expect(within(basic).getByLabelText("이름")).toHaveValue("general");
  });
});

describe("기본", () => {
  it("이름·주제 저장 → PATCH, 주제를 비우면 null, 캐시(상세·목록)를 응답으로 — 다시 부르지 않는다", async () => {
    const server = stubSettingsServer({ channel: { topic: "옛 주제" } });
    const queryClient = createQueryClient(() => {});
    renderRoute(`/c/${CH}/s/${CH}/settings`, queryClient);
    const basic = await region("기본");
    const name = within(basic).getByLabelText("이름");
    const topic = within(basic).getByLabelText("주제");
    expect(name).toHaveValue("general");
    expect(name).toHaveAttribute("maxLength", "80");
    expect(topic).toHaveValue("옛 주제");
    expect(topic).toHaveAttribute("maxLength", "500");
    // 고치기 전에는 저장 막대가 없다
    expect(screen.queryByRole("region", { name: "저장하지 않은 변경" })).not.toBeInTheDocument();

    await userEvent.clear(name);
    expect(within(basic).getByText("이름은 비울 수 없습니다")).toBeInTheDocument();
    // 빈 이름은 보내지 않는다 — 막대의 「저장」을 눌러도
    await userEvent.click(saveBarButton());
    expect(server.writes()).toEqual([]);
    await userEvent.type(name, "  dev-talk ");
    await userEvent.clear(topic);
    expect(within(saveBar()).getByText("변경 사항 2개")).toBeInTheDocument();
    const detailGets = server.count("GET", channelUrl);
    await userEvent.click(saveBarButton());

    await waitFor(() =>
      expect(server.writes()).toEqual([
        { method: "PATCH", url: channelUrl, body: { name: "dev-talk", topic: null } },
      ]),
    );
    expect(await within(basic).findByRole("status")).toHaveTextContent("저장했습니다");
    expect(within(basic).getByLabelText("이름")).toHaveValue("dev-talk");
    expect(screen.queryByText(/바뀐 항목/)).not.toBeInTheDocument();
    const cached = queryClient.getQueryData<Channel>(qk.channel(CH));
    expect(cached?.name).toBe("dev-talk");
    expect(cached).not.toHaveProperty("topic");
    expect(queryClient.getQueryData<Channel[]>(qk.channels)?.map((c) => c.name)).toEqual(["dev-talk"]);
    expect(
      await within(screen.getByTestId("channel-header")).findByRole("heading", { name: /dev-talk/ }),
    ).toBeInTheDocument();
    expect(server.count("GET", channelUrl)).toBe(detailGets);
    expect(server.count("GET", "/api/v1/orgs/default/channels")).toBe(1);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("VALIDATION·CONFLICT 는 섹션 안(토스트 없음), 그 밖(500)은 전역 토스트(섹션 안 없음)", async () => {
    let reply = apiErr(400, "VALIDATION", "body — name: 이상하다");
    stubSettingsServer({ override: ({ method }) => (method === "PATCH" ? reply : undefined) });
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const basic = await region("기본");
    await userEvent.type(within(basic).getByLabelText("이름"), "!");
    await userEvent.click(saveBarButton());
    expect(await within(basic).findByText("body — name: 이상하다")).toBeInTheDocument();
    // 서버 문구가 가리킨 칸에 표시가 붙는다
    expect(within(basic).getByLabelText("이름")).toHaveAttribute("aria-invalid", "true");
    expect(within(basic).getByLabelText("주제")).not.toHaveAttribute("aria-invalid");
    expect(toastError).not.toHaveBeenCalled();

    reply = apiErr(500, "INTERNAL", "서버가 넘어졌다");
    await userEvent.click(saveBarButton());
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("서버가 넘어졌다"));
    expect(within(basic).queryByRole("alert")).not.toBeInTheDocument();
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});

describe("채널 프롬프트", () => {
  it("남은 글자 수, 저장 → PATCH { prompt } 와 반영 안내, 비우면 null", async () => {
    const server = stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("채널 프롬프트");
    const box = within(section).getByRole("textbox", { name: "채널 프롬프트" });
    expect(box).toHaveAttribute("maxLength", "20000");
    expect(within(section).getByText("20,000자 남음")).toBeInTheDocument();
    expect(within(section).queryByText(PROMPT_SAVED_NOTICE)).not.toBeInTheDocument();

    await userEvent.type(box, "간결하게");
    expect(within(section).getByText("19,996자 남음")).toBeInTheDocument();
    await userEvent.click(saveBarButton());
    expect(await within(section).findByRole("status")).toHaveTextContent("다음 실행부터 적용됩니다.");
    expect(box).toHaveValue("간결하게");

    // 다시 고치면 안내를 내린다
    await userEvent.clear(box);
    expect(within(section).queryByRole("status")).not.toBeInTheDocument();
    await userEvent.type(box, "   ");
    await userEvent.click(saveBarButton());
    await waitFor(() =>
      expect(server.writes().map((c) => c.body)).toEqual([{ prompt: "간결하게" }, { prompt: null }]),
    );
    expect(await within(section).findByRole("status")).toBeInTheDocument();
    expect(box).toHaveValue("");
  });

  it("키보드로 저장하면 저장 중·저장 뒤에도 초점이 저장 버튼에 남는다 — <body> 로 떨어지지 않는다", async () => {
    const server = stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("채널 프롬프트");
    const box = within(section).getByRole("textbox", { name: "채널 프롬프트" });
    await userEvent.type(box, "간결하게");
    const save = saveBarButton();
    expect(save).not.toHaveAttribute("aria-disabled");
    save.focus();
    await userEvent.keyboard("{Enter}");
    await within(section).findByRole("status");
    expect(server.writes().map((c) => c.body)).toEqual([{ prompt: "간결하게" }]);
    // 바뀐 것이 0 이 돼도 초점이 막대 안에 있는 동안은 막대가 남는다 — 보낼 것이 없을 때의 잠금도 aria-disabled(탭 차례에 남는다)
    expect(document.activeElement).toBe(save);
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).not.toBeDisabled();
    expect(within(saveBar()).getByText("저장했습니다")).toBeInTheDocument();
    expect(box).not.toBeDisabled();

    // 잠긴 버튼을 다시 눌러도 보내지 않는다
    await userEvent.keyboard("{Enter}");
    expect(server.writes()).toHaveLength(1);
    // 초점이 막대를 떠나면 막대를 내린다
    await userEvent.click(box);
    expect(screen.queryByRole("region", { name: "저장하지 않은 변경" })).not.toBeInTheDocument();
  });
});

describe("채널 프롬프트 — 저장 중", () => {
  it("저장 중에는 Enter 다시·글 입력이 먹지 않는다 — PATCH 1회, 값 그대로, readonly", async () => {
    const hold = gate();
    const server = stubSettingsServer({
      override: async ({ method, url }) => {
        if (method === "PATCH" && url === channelUrl) await hold.opened;
        return undefined;
      },
    });
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("채널 프롬프트");
    const box = within(section).getByRole("textbox", { name: "채널 프롬프트" });
    await userEvent.type(box, "간결하게");
    const save = saveBarButton();
    save.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(box).toHaveAttribute("readonly"));
    expect(save).toHaveTextContent("저장 중…");
    expect(save).toHaveAttribute("aria-disabled", "true");

    await userEvent.keyboard("{Enter}");
    await userEvent.type(box, "추가");
    expect(box).toHaveValue("간결하게");
    expect(server.writes().map((c) => c.body)).toEqual([{ prompt: "간결하게" }]);

    hold.open();
    await within(section).findByRole("status");
    expect(server.writes()).toHaveLength(1);
  });
});

describe("릴레이 정책", () => {
  const withAgents = () => [memberOf("user", OWNER), memberOf("agent", DEV), memberOf("agent", FIN)];

  it("검증 오류는 섹션 안 + 그 칸에 표시(aria-invalid·설명) — 요청하지 않는다", async () => {
    const server = stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("릴레이 정책");
    const turns = within(section).getByLabelText("턴 한도");
    const daily = within(section).getByLabelText("일일 실행 한도");
    await userEvent.clear(turns);
    await userEvent.type(turns, "33");
    await userEvent.click(saveBarButton());
    expect(within(section).getByText(/턴 한도는 0~32/)).toBeInTheDocument();
    expect(turns).toHaveAttribute("aria-invalid", "true");
    expect(turns).toHaveAccessibleDescription(/턴 한도는 0~32/);
    expect(daily).not.toHaveAttribute("aria-invalid");

    await userEvent.clear(turns);
    await userEvent.type(turns, "3");
    expect(within(section).queryByText(/턴 한도는 0~32/)).not.toBeInTheDocument();
    expect(turns).not.toHaveAttribute("aria-invalid");
    await userEvent.type(daily, "0");
    await userEvent.click(saveBarButton());
    expect(within(section).getByText(/일일 실행 한도는 1~/)).toBeInTheDocument();
    expect(daily).toHaveAttribute("aria-invalid", "true");
    expect(daily).toHaveAccessibleDescription(/일일 실행 한도는 1~/);
    expect(turns).not.toHaveAttribute("aria-invalid");
    expect(server.writes()).toEqual([]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("숫자 칸은 붙여넣기를 자르지 않는다 — 넘치면 검증 문구로 알린다", async () => {
    const server = stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("릴레이 정책");
    const turns = within(section).getByLabelText("턴 한도");
    await userEvent.clear(turns);
    await userEvent.paste("100");
    expect(turns).toHaveValue("100"); // 「10」으로 잘려 조용히 유효값이 되지 않는다
    await userEvent.click(saveBarButton());
    expect(within(section).getByText(/턴 한도는 0~32/)).toBeInTheDocument();

    const daily = within(section).getByLabelText("일일 실행 한도");
    await userEvent.clear(turns);
    await userEvent.type(turns, "4");
    daily.focus();
    await userEvent.paste("12345678901");
    expect(daily).toHaveValue("12345678901");
    await userEvent.click(saveBarButton());
    expect(within(section).getByText(/일일 실행 한도는 1~999,999,999/)).toBeInTheDocument();
    expect(server.writes()).toEqual([]);
  });

  it("「모든 에이전트 간 호출 허용」을 끄면 from→to 격자(자기 자신 없음) — 고른 쌍·상한으로 PATCH", async () => {
    const server = stubSettingsServer({ members: withAgents() });
    const queryClient = createQueryClient(() => {});
    renderRoute(`/c/${CH}/s/${CH}/settings`, queryClient);
    const section = await region("릴레이 정책");
    const all = within(section).getByRole("switch", { name: "모든 에이전트 간 호출 허용" });
    expect(all).toBeChecked();
    expect(within(section).queryByRole("checkbox")).not.toBeInTheDocument();

    await userEvent.click(all);
    // 멤버를 받은 뒤 쌍이 뜬다
    await within(section).findByRole("checkbox", { name: "@dev → @fin" });
    expect(within(section).getAllByRole("checkbox")).toHaveLength(2);
    expect(within(section).getByRole("checkbox", { name: "@fin → @dev" })).not.toBeChecked();
    await userEvent.click(within(section).getByRole("checkbox", { name: "@dev → @fin" }));
    const turns = within(section).getByLabelText("턴 한도");
    await userEvent.clear(turns);
    await userEvent.type(turns, "2");
    await userEvent.type(within(section).getByLabelText("일일 실행 한도"), "10");
    await userEvent.click(saveBarButton());

    await waitFor(() =>
      expect(server.writes()).toEqual([
        {
          method: "PATCH",
          url: channelUrl,
          body: {
            relayPolicy: { maxRelayTurns: 2, allowPairs: [{ from: DEV, to: FIN }], dailyRunLimit: 10 },
          },
        },
      ]),
    );
    expect(await within(section).findByRole("status")).toHaveTextContent("저장했습니다");
    expect(queryClient.getQueryData<Channel>(qk.channel(CH))?.relayPolicy).toEqual({
      maxRelayTurns: 2,
      allowPairs: [{ from: DEV, to: FIN }],
      dailyRunLimit: 10,
    });
    // 저장 뒤 폼은 캐시 값 그대로
    expect(within(section).getByRole("switch", { name: "모든 에이전트 간 호출 허용" })).not.toBeChecked();
    expect(within(section).getByRole("checkbox", { name: "@dev → @fin" })).toBeChecked();
  });

  describe("허용 쌍 격자", () => {
    const OPS = uid(13);
    const three = {
      channel: { relayPolicy: { maxRelayTurns: 4, allowPairs: [] } },
      agents: [DEV_AGENT, FIN_AGENT, agentOf(OPS, "ops")],
      members: [
        memberOf("user", OWNER),
        memberOf("agent", DEV),
        memberOf("agent", FIN),
        memberOf("agent", OPS),
      ],
    } satisfies Parameters<typeof stubSettingsServer>[0];
    const grid = async () => {
      const section = await region("릴레이 정책");
      return { section, table: await within(section).findByRole("table", { name: "허용 조합" }) };
    };
    const pairsSent = (server: ReturnType<typeof stubSettingsServer>) =>
      (server.writes().at(-1)?.body?.relayPolicy as { allowPairs: unknown } | undefined)?.allowPairs;

    it("에이전트 셋이면 3×3 표 — 대각선은 「—」(체크박스 없음), 칸을 켜면 allowPairs 에 그 쌍", async () => {
      const server = stubSettingsServer(three);
      renderRoute(`/c/${CH}/s/${CH}/settings`);
      const { table } = await grid();
      const rows = within(table).getAllByRole("row");
      expect(rows).toHaveLength(4); // 머리 줄 + 셋
      for (const row of rows.slice(1)) {
        expect(within(row).getAllByRole("cell")).toHaveLength(3);
        expect(within(row).getAllByRole("checkbox")).toHaveLength(2);
        expect(within(row).getByText("—")).toBeInTheDocument();
      }
      expect(within(table).getAllByRole("checkbox")).toHaveLength(6);
      expect(within(table).queryByRole("checkbox", { name: "@dev → @dev" })).not.toBeInTheDocument();

      await userEvent.click(within(table).getByRole("checkbox", { name: "@fin → @ops" }));
      await userEvent.click(saveBarButton());
      await waitFor(() => expect(server.writes()).toHaveLength(1));
      expect(pairsSent(server)).toEqual([{ from: FIN, to: OPS }]);
    });

    it("행 머리는 그 에이전트가 보내는 쌍을 모두 켜고, 모두 켜져 있으면 모두 끈다 — 열 머리도 같다", async () => {
      const server = stubSettingsServer(three);
      renderRoute(`/c/${CH}/s/${CH}/settings`);
      const { table } = await grid();
      const box = (name: string) => within(table).getByRole("checkbox", { name });
      const row = within(table).getByRole("button", { name: "@dev에서 호출하는 조합 모두" });

      await userEvent.click(box("@dev → @fin")); // 하나만 켜져 있으면 「모두 켜기」
      await userEvent.click(row);
      expect(box("@dev → @fin")).toBeChecked();
      expect(box("@dev → @ops")).toBeChecked();
      expect(box("@fin → @dev")).not.toBeChecked();
      expect(box("@ops → @dev")).not.toBeChecked();
      await userEvent.click(row);
      expect(box("@dev → @fin")).not.toBeChecked();
      expect(box("@dev → @ops")).not.toBeChecked();

      const col = within(table).getByRole("button", { name: "@ops을 대상으로 하는 조합 모두" });
      await userEvent.click(col);
      expect(box("@dev → @ops")).toBeChecked();
      expect(box("@fin → @ops")).toBeChecked();
      expect(box("@ops → @dev")).not.toBeChecked();
      expect(box("@ops → @fin")).not.toBeChecked();
      await userEvent.click(saveBarButton());
      await waitFor(() => expect(server.writes()).toHaveLength(1));
      expect(pairsSent(server)).toEqual(
        expect.arrayContaining([
          { from: DEV, to: OPS },
          { from: FIN, to: OPS },
        ]),
      );
      expect(pairsSent(server)).toHaveLength(2);

      await userEvent.click(col);
      expect(box("@dev → @ops")).not.toBeChecked();
      expect(box("@fin → @ops")).not.toBeChecked();
    });

    it("에이전트가 하나면 안내 문구 그대로 — 표 없음", async () => {
      stubSettingsServer({
        channel: { relayPolicy: { maxRelayTurns: 4, allowPairs: [] } },
        members: [memberOf("user", OWNER), memberOf("agent", DEV)],
      });
      renderRoute(`/c/${CH}/s/${CH}/settings`);
      const section = await region("릴레이 정책");
      expect(
        await within(section).findByText("에이전트가 둘 이상일 때 선택할 수 있습니다."),
      ).toBeInTheDocument();
      expect(within(section).queryByRole("table")).not.toBeInTheDocument();
    });

    it("채널에서 빠진 에이전트의 쌍은 격자에 없고, 다른 칸·머리 단추를 바꿔 저장해도 본문에 남는다", async () => {
      const GONE = uid(14);
      const server = stubSettingsServer({
        channel: {
          relayPolicy: {
            maxRelayTurns: 4,
            allowPairs: [
              { from: GONE, to: DEV },
              { from: DEV, to: GONE },
            ],
          },
        },
        members: [memberOf("user", OWNER), memberOf("agent", DEV), memberOf("agent", FIN)],
      });
      renderRoute(`/c/${CH}/s/${CH}/settings`);
      const { table } = await grid();
      expect(within(table).getAllByRole("checkbox")).toHaveLength(2);
      for (const b of within(table).getAllByRole("checkbox")) expect(b).not.toBeChecked();

      await userEvent.click(within(table).getByRole("button", { name: "@dev을 대상으로 하는 조합 모두" }));
      await userEvent.click(within(table).getByRole("button", { name: "@dev에서 호출하는 조합 모두" }));
      await userEvent.click(within(table).getByRole("button", { name: "@dev에서 호출하는 조합 모두" }));
      await userEvent.click(saveBarButton());
      await waitFor(() => expect(server.writes()).toHaveLength(1));
      expect(pairsSent(server)).toEqual([
        { from: GONE, to: DEV },
        { from: DEV, to: GONE },
        { from: FIN, to: DEV },
      ]);
    });

    it("admin 미만이면 칸·머리 단추 모두 잠긴다", async () => {
      stubSettingsServer({ ...three, me: { ...ME, role: "member" } });
      renderRoute(`/c/${CH}/s/${CH}/settings`);
      const { table } = await grid();
      for (const b of within(table).getAllByRole("checkbox")) expect(b).toBeDisabled();
      const heads = within(table).getAllByRole("button");
      expect(heads).toHaveLength(6);
      for (const b of heads) expect(b).toBeDisabled();
    });
  });

  it("일일 상한을 비우면 없앤다(보내지 않음), 서버 VALIDATION 은 섹션 안", async () => {
    let reply: Response | undefined;
    const server = stubSettingsServer({
      channel: { relayPolicy: { maxRelayTurns: 4, allowPairs: "all", dailyRunLimit: 5 } },
      override: ({ method }) => (method === "PATCH" ? reply : undefined),
    });
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("릴레이 정책");
    const daily = within(section).getByLabelText("일일 실행 한도");
    expect(daily).toHaveValue("5");
    await userEvent.clear(daily);
    await userEvent.click(saveBarButton());
    await waitFor(() =>
      expect(server.writes().map((c) => c.body)).toEqual([
        { relayPolicy: { maxRelayTurns: 4, allowPairs: "all" } },
      ]),
    );

    reply = apiErr(400, "VALIDATION", "relayPolicy: invalid");
    await userEvent.type(daily, "7");
    await userEvent.click(saveBarButton());
    expect(await within(section).findByRole("alert")).toHaveTextContent("relayPolicy: invalid");
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("저장 막대", () => {
  const noBar = () =>
    expect(screen.queryByRole("region", { name: "저장하지 않은 변경" })).not.toBeInTheDocument();

  it("고치기 전에는 없다 — 이름을 고치면 「변경 사항 1개」와 그 칸에 바뀐 표시, 되돌리면 다시 없다", async () => {
    stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const basic = await region("기본");
    noBar();
    const name = within(basic).getByLabelText("이름");
    await userEvent.type(name, "x");
    expect(within(saveBar()).getByText("변경 사항 1개")).toBeInTheDocument();
    expect(name).toHaveAttribute("data-dirty", "true");
    expect(within(basic).getByLabelText("주제")).not.toHaveAttribute("data-dirty");
    // 손으로 원래 값으로 돌리면 바뀐 것이 아니다
    await userEvent.type(name, "{Backspace}");
    noBar();
    expect(name).not.toHaveAttribute("data-dirty");
  });

  it("이름·채널 프롬프트를 고치고 저장 → PATCH 둘(기본 먼저), 두 섹션 「저장」 안내, 바뀐 항목 없음", async () => {
    const server = stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const basic = await region("기본");
    const prompt = await region("채널 프롬프트");
    await userEvent.type(within(prompt).getByRole("textbox", { name: "채널 프롬프트" }), "짧게");
    await userEvent.type(within(basic).getByLabelText("이름"), "-2");
    expect(within(saveBar()).getByText("변경 사항 2개")).toBeInTheDocument();
    await userEvent.click(saveBarButton());
    await waitFor(() =>
      expect(server.writes().map((c) => c.body)).toEqual([
        { name: "general-2", topic: null },
        { prompt: "짧게" },
      ]),
    );
    expect(await within(basic).findByRole("status")).toHaveTextContent("저장했습니다");
    expect(await within(prompt).findByRole("status")).toHaveTextContent(PROMPT_SAVED_NOTICE);
    expect(screen.queryByText(/바뀐 항목/)).not.toBeInTheDocument();
    // 초점이 막대를 떠나면 막대도 내린다
    await userEvent.click(within(basic).getByLabelText("주제"));
    noBar();
  });

  it("기본은 성공·프롬프트는 VALIDATION → 기본은 저장됨, 프롬프트 섹션 안 오류, 막대는 「변경 사항 1개」", async () => {
    const server = stubSettingsServer({
      override: ({ method, body }) =>
        method === "PATCH" && body?.prompt !== undefined
          ? apiErr(400, "VALIDATION", "body — prompt: 너무 이상하다")
          : undefined,
    });
    const queryClient = createQueryClient(() => {});
    renderRoute(`/c/${CH}/s/${CH}/settings`, queryClient);
    const basic = await region("기본");
    const prompt = await region("채널 프롬프트");
    await userEvent.type(within(basic).getByLabelText("이름"), "-2");
    await userEvent.type(within(prompt).getByRole("textbox", { name: "채널 프롬프트" }), "짧게");
    await userEvent.click(saveBarButton());

    expect(await within(prompt).findByRole("alert")).toHaveTextContent("body — prompt: 너무 이상하다");
    expect(await within(basic).findByRole("status")).toHaveTextContent("저장했습니다");
    expect(queryClient.getQueryData<Channel>(qk.channel(CH))?.name).toBe("general-2");
    expect(within(basic).getByLabelText("이름")).not.toHaveAttribute("data-dirty");
    expect(within(prompt).getByRole("textbox", { name: "채널 프롬프트" })).toHaveValue("짧게");
    expect(within(saveBar()).getByText("변경 사항 1개")).toBeInTheDocument();
    expect(server.writes()).toHaveLength(2);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("「변경 사항 버리기」 → 세 섹션 모두 서버 값, 막대 없음, 보내지 않는다", async () => {
    const server = stubSettingsServer({ channel: { prompt: "원래" } });
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const basic = await region("기본");
    const prompt = await region("채널 프롬프트");
    const relay = await region("릴레이 정책");
    await userEvent.type(within(basic).getByLabelText("이름"), "-2");
    await userEvent.type(within(prompt).getByRole("textbox", { name: "채널 프롬프트" }), " 더");
    await userEvent.click(within(relay).getByRole("switch", { name: "모든 에이전트 간 호출 허용" }));
    expect(within(saveBar()).getByText("변경 사항 3개")).toBeInTheDocument();

    await userEvent.click(within(saveBar()).getByRole("button", { name: "변경 사항 버리기" }));
    expect(within(basic).getByLabelText("이름")).toHaveValue("general");
    expect(within(prompt).getByRole("textbox", { name: "채널 프롬프트" })).toHaveValue("원래");
    expect(within(relay).getByRole("switch", { name: "모든 에이전트 간 호출 허용" })).toBeChecked();
    expect(screen.queryByText(/바뀐 항목/)).not.toBeInTheDocument();
    expect(server.writes()).toEqual([]);
  });

  it("저장 중에 이름을 또 고치면 저장이 끝난 뒤 그 새 값이 초안으로 남는다 — 응답이 덮지 않는다", async () => {
    const hold = gate();
    const server = stubSettingsServer({
      override: async ({ method }) => {
        if (method === "PATCH") await hold.opened;
        return undefined;
      },
    });
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const basic = await region("기본");
    const name = within(basic).getByLabelText("이름");
    await userEvent.type(name, "-a");
    await userEvent.click(saveBarButton());
    await waitFor(() => expect(saveBarButton()).toHaveTextContent("저장 중…"));
    await userEvent.type(name, "b");

    hold.open();
    expect(await within(basic).findByRole("status")).toHaveTextContent("저장했습니다");
    expect(server.writes().map((c) => c.body)).toEqual([{ name: "general-a", topic: null }]);
    expect(name).toHaveValue("general-ab");
    expect(name).toHaveAttribute("data-dirty", "true");
    expect(within(saveBar()).getByText("변경 사항 1개")).toBeInTheDocument();
  });

  it("고르는 즉시 저장되는 칸(세션 정책)은 막대 없이 바로 PATCH", async () => {
    const server = stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const session = await region("세션");
    const group = within(session).getByRole("radiogroup", { name: "새 세션을 만들 수 있는 사람" });
    expect(within(group).getByRole("radio", { name: "누구나" })).toHaveAttribute("aria-checked", "true");
    const managers = within(group).getByRole("radio", { name: "세션 관리자만" });
    expect(managers).toHaveAttribute("aria-checked", "false");
    await userEvent.click(managers);
    await waitFor(() =>
      expect(server.writes().map((c) => c.body)).toEqual([{ sessionPolicy: { create: "managers" } }]),
    );
    await waitFor(() => expect(managers).toHaveAttribute("aria-checked", "true"));
    expect(managers).toHaveFocus();
    noBar();
  });
});

describe("떠날 때 확인", () => {
  const dialog = () => screen.findByRole("dialog", { name: "저장하지 않은 변경 1개" });
  const panelLink = (name: string) =>
    within(screen.getByRole("navigation", { name: "패널 탭" })).getByRole("link", { name });

  it("이름을 고친 채 활동 탭 — 「계속 수정」은 그대로, 「나가기」는 이동, 「저장」은 PATCH 뒤 이동", async () => {
    const server = stubSettingsServer();
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`);
    const name = within(await region("기본")).getByLabelText("이름");
    await userEvent.type(name, "-2");

    await userEvent.click(panelLink("활동"));
    await userEvent.click(within(await dialog()).getByRole("button", { name: "계속 수정" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument(),
    );
    expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/settings`);
    expect(within(await region("기본")).getByLabelText("이름")).toHaveValue("general-2");

    await userEvent.click(panelLink("활동"));
    await userEvent.click(within(await dialog()).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/activity`));
    expect(server.writes().map((c) => c.body)).toEqual([{ name: "general-2", topic: null }]);

    // 다시 설정 탭에서 고치고 「나가기」 — 보내지 않고 떠난다
    await userEvent.click(panelLink("설정"));
    await userEvent.type(within(await region("기본")).getByLabelText("이름"), "x");
    await userEvent.click(panelLink("파일"));
    await userEvent.click(within(await dialog()).getByRole("button", { name: "나가기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/files`));
    expect(server.writes()).toHaveLength(1);
  });

  it("「저장」인데 VALIDATION 이면 머문다 — 오류는 섹션 안", async () => {
    stubSettingsServer({
      override: ({ method }) =>
        method === "PATCH" ? apiErr(400, "VALIDATION", "body — name: 이상하다") : undefined,
    });
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`);
    const basic = await region("기본");
    await userEvent.type(within(basic).getByLabelText("이름"), "!");
    await userEvent.click(panelLink("활동"));
    await userEvent.click(within(await dialog()).getByRole("button", { name: "저장" }));
    expect(await within(basic).findByText("body — name: 이상하다")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument(),
    );
    expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/settings`);
    expect(within(saveBar()).getByText("변경 사항 1개")).toBeInTheDocument();
  });

  it("고친 채 「설정 닫기」·다른 채널로 가도 묻는다 — 바뀐 것이 없으면 묻지 않는다", async () => {
    stubSettingsServer({
      override: ({ method, url }) =>
        method === "GET" && url === `/api/v1/orgs/default/channels/${CH2}`
          ? json(200, { channel: channelOf(CH2, { name: "random" }) })
          : method === "GET" && url === `/api/v1/orgs/default/channels/${CH2}/members`
            ? json(200, { members: [] })
            : undefined,
    });
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`);
    await userEvent.type(within(await region("기본")).getByLabelText("이름"), "-2");

    await userEvent.click(
      within(screen.getByTestId("page-channel-panel")).getByRole("link", { name: "설정 닫기" }),
    );
    await userEvent.click(within(await dialog()).getByRole("button", { name: "계속 수정" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument(),
    );
    expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/settings`);

    void router.navigate({
      to: "/c/$channelId/s/$conversationId/settings",
      params: { channelId: CH2, conversationId: CH2 },
    });
    await userEvent.click(within(await dialog()).getByRole("button", { name: "계속 수정" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument(),
    );
    expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/settings`);

    // 되돌리면 묻지 않고 떠난다
    await userEvent.click(within(saveBar()).getByRole("button", { name: "변경 사항 버리기" }));
    await userEvent.click(panelLink("활동"));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/activity`));
    expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument();
  });

  /**
   * 대화상자는 트리거 없이 열려, 머물 때 닫히면 초점이 `<body>` 로 떨어졌다(리뷰 Important) — 떠나려고 누른 자리로 돌려준다.
   * 「설정 닫기」는 차단 전에 초점을 헤더로 옮기므로 누른 순간의 자리를 잰다
   */
  it("「취소」로 머물면 초점이 누른 자리로 돌아간다 — 탭 링크·「설정 닫기」·채널 링크, <body> 가 아니다", async () => {
    stubSettingsServer({
      channelList: () => [channelOf(CH, { name: "general" }), channelOf(CH2, { name: "random" })],
      override: ({ method, url }) =>
        method === "GET" && url === `/api/v1/orgs/default/channels/${CH2}`
          ? json(200, { channel: channelOf(CH2, { name: "random" }) })
          : undefined,
    });
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`);
    await userEvent.type(within(await region("기본")).getByLabelText("이름"), "-2");
    const close = within(screen.getByTestId("page-channel-panel")).getByRole("link", { name: "설정 닫기" });
    const channelLink = within(await screen.findByRole("navigation", { name: "채널" })).getByRole("link", {
      name: /random/,
    });

    for (const target of [panelLink("활동"), close, channelLink]) {
      await userEvent.click(target);
      await userEvent.click(within(await dialog()).getByRole("button", { name: "계속 수정" }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument(),
      );
      expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}/settings`);
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
      expect(target).toHaveFocus();
    }

    // 누른 자리 없이(뒤로 가기·코드 이동) 초점도 없던 채 막혔으면 막대의 「저장」으로
    const name = within(await region("기본")).getByLabelText("이름");
    name.focus();
    name.blur();
    void router.navigate({
      to: "/c/$channelId/s/$conversationId/activity",
      params: { channelId: CH, conversationId: CH },
    });
    await userEvent.click(within(await dialog()).getByRole("button", { name: "계속 수정" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(saveBarButton()).toHaveFocus());
  });

  it("「저장」이 VALIDATION 으로 실패해 머물러도 초점은 <body> 가 아니다 — 누른 탭 링크", async () => {
    stubSettingsServer({
      override: ({ method }) =>
        method === "PATCH" ? apiErr(400, "VALIDATION", "body — name: 이상하다") : undefined,
    });
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const basic = await region("기본");
    await userEvent.type(within(basic).getByLabelText("이름"), "!");
    const tab = panelLink("활동");
    await userEvent.click(tab);
    await userEvent.click(within(await dialog()).getByRole("button", { name: "저장" }));
    expect(await within(basic).findByText("body — name: 이상하다")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /저장하지 않은 변경/ })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(tab).toHaveFocus();
  });

  it("새로고침·창 닫기(beforeunload)는 바뀐 것이 있을 때만 막는다", async () => {
    stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const unload = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const name = within(await region("기본")).getByLabelText("이름");
    expect(unload()).toBe(false);
    await userEvent.type(name, "-2");
    expect(unload()).toBe(true);
    await userEvent.click(within(saveBar()).getByRole("button", { name: "변경 사항 버리기" }));
    // 막대는 초점이 그 안에 있는 동안 남는다 — 바뀐 항목 수로 되돌린 것을 본다
    await waitFor(() => expect(within(saveBar()).getByText("저장했습니다")).toBeInTheDocument());
    expect(unload()).toBe(false);
  });

  it("좁은 화면 시트를 닫아도(닫기 단추) 묻는다", async () => {
    stubMedia(true);
    stubSettingsServer();
    const { router } = renderRoute(`/c/${CH}/s/${CH}/settings`);
    const sheet = await screen.findByRole("dialog", { name: "채널 설정" });
    await userEvent.type(
      within(await within(sheet).findByRole("region", { name: "기본" })).getByLabelText("이름"),
      "-2",
    );
    await userEvent.click(within(sheet).getByRole("button", { name: "닫기" }));
    await userEvent.click(within(await dialog()).getByRole("button", { name: "나가기" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/c/${CH}/s/${CH}`));
  });
});

describe("컨트롤 꼴", () => {
  it("턴 상한 −/+ — 한 칸씩, 32 에서 「늘리기」·0 에서 「줄이기」는 잠긴다(aria-disabled, 초점 그대로)", async () => {
    stubSettingsServer({ channel: { relayPolicy: { maxRelayTurns: 31, allowPairs: "all" } } });
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("릴레이 정책");
    const turns = within(section).getByRole("textbox", { name: "턴 한도" });
    const up = within(section).getByRole("button", { name: "턴 한도 늘리기" });
    const down = within(section).getByRole("button", { name: "턴 한도 줄이기" });
    await userEvent.click(up);
    expect(turns).toHaveValue("32");
    expect(turns).toHaveAttribute("data-dirty", "true");
    expect(up).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(up);
    expect(turns).toHaveValue("32");
    expect(up).toHaveFocus();

    await userEvent.clear(turns);
    await userEvent.type(turns, "1");
    await userEvent.click(down);
    expect(turns).toHaveValue("0");
    expect(down).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(down);
    expect(turns).toHaveValue("0");
    expect(within(saveBar()).getByText("변경 사항 1개")).toBeInTheDocument();
  });

  it("「모든 에이전트 간 호출 허용」은 설명 있는 스위치 줄", async () => {
    stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("릴레이 정책");
    expect(
      within(section).getByRole("switch", { name: "모든 에이전트 간 호출 허용" }),
    ).toHaveAccessibleDescription("끄면 선택한 조합만 호출할 수 있습니다");
  });

  it("채널 보관은 맨 아래 접힌 줄 — 펼치면 안내와 「이 채널 보관」", async () => {
    stubSettingsServer();
    renderRoute(`/c/${CH}/s/${CH}/settings`);
    const section = await region("채널 보관");
    const toggle = within(section).getByRole("button", { name: "채널 보관" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(section).queryByRole("button", { name: "이 채널 보관" })).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(within(section).getByRole("button", { name: "이 채널 보관" }));
    expect(await screen.findByRole("alertdialog", { name: "#general 채널을 보관할까요?" })).toHaveTextContent(
      "채널이 읽기 전용이 됩니다.",
    );
    // 섹션 차례에서 맨 아래다
    expect(section.parentElement?.lastElementChild).toBe(section);
  });
});
