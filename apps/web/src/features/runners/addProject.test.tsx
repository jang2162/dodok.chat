import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiErr,
  json,
  renderRunnersPage,
  runnerId,
  runnerOf,
  stubRunners,
} from "../../../test/runnersServer";
import { qk } from "@/api/queries";
import { BROWSE_RATE_LIMITED, REL_PATH_RULE, TRUNCATED_NOTE, UNUSABLE_NAME } from "./AddProjectDialog";
import { BROWSE_OFF, CHECK_REASON, PROJECT_LABEL_RULE, RUNNER_OFFLINE, RUNNER_TIMEOUT } from "./copy";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stub(opts: Parameters<typeof stubRunners>[0] = {}) {
  const server = stubRunners(opts);
  vi.stubGlobal("fetch", vi.fn(server.fetch));
  return server;
}

/** 디렉터리 나무 — src 루트 아래 dodok(git)·notes, dodok 아래 apps */
const TREE: Record<string, { name: string; isGitRepo: boolean }[]> = {
  "": [
    { name: "dodok", isGitRepo: true },
    { name: "notes", isGitRepo: false },
  ],
  dodok: [{ name: "apps", isGitRepo: false }],
};

async function openAdd() {
  const card = await screen.findByRole("article", { name: "러너-1" });
  await userEvent.click(within(card).getByRole("button", { name: "프로젝트 추가" }));
  return screen.findByRole("dialog");
}

const fsCalls = (server: ReturnType<typeof stub>) => server.calls.filter((c) => c.url.includes("/fs?"));

describe("프로젝트 추가 — 둘러보기", () => {
  it("루트를 고르고 디렉터리로 들어가 빵 부스러기로 돌아온다 — git 표시, 고른 자리로 더한다", async () => {
    const server = stub({
      fs: (_id, _root, rel) => json(200, { entries: TREE[rel] ?? [], truncated: false }),
    });
    renderRunnersPage();
    const dialog = await openAdd();
    const list = await within(dialog).findByRole("list", { name: "하위 디렉터리" });
    expect(within(list).getByRole("button", { name: /dodok/ })).toHaveTextContent("git");
    expect(within(list).getByRole("button", { name: /notes/ })).not.toHaveTextContent("git");

    await userEvent.click(within(list).getByRole("button", { name: /dodok/ }));
    const crumbs = within(dialog).getByRole("navigation", { name: "경로" });
    expect(await within(dialog).findByRole("button", { name: /apps/ })).toBeInTheDocument();
    expect(within(crumbs).getByRole("button", { name: "dodok" })).toHaveAttribute("aria-current", "location");

    await userEvent.click(within(crumbs).getByRole("button", { name: "내 저장소들" }));
    expect(await within(dialog).findByRole("button", { name: /notes/ })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: /dodok/ }));
    await within(dialog).findByRole("button", { name: /apps/ });
    await userEvent.click(within(dialog).getByRole("button", { name: "선택" }));

    expect(dialog).toHaveTextContent("내 저장소들/dodok · git 저장소");
    expect(within(dialog).getByLabelText("이름")).toHaveAttribute("placeholder", "dodok");
    await userEvent.click(within(dialog).getByRole("button", { name: "확인하고 추가" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(server.calls.find((c) => c.method === "POST")).toMatchObject({
      url: `/api/v1/orgs/default/runners/${runnerId(1)}/projects`,
      body: { rootId: "src", relPath: "dodok" },
    });
    expect(fsCalls(server).map((c) => c.url)).toEqual([
      `/api/v1/orgs/default/runners/${runnerId(1)}/fs?rootId=src&relPath=`,
      `/api/v1/orgs/default/runners/${runnerId(1)}/fs?rootId=src&relPath=dodok`,
    ]);
    expect(await screen.findByRole("listitem", { name: /^dodok \(/ })).toBeInTheDocument();
  });

  it("다른 루트를 고르면 그 루트를 둘러본다", async () => {
    const server = stub();
    renderRunnersPage();
    const dialog = await openAdd();
    await userEvent.click(within(dialog).getByRole("radio", { name: "회사" }));
    await waitFor(() => expect(fsCalls(server).at(-1)?.url).toContain("rootId=work&relPath="));
  });

  it("목록이 잘렸으면(truncated) 직접 입력하라는 안내", async () => {
    stub({ fs: () => json(200, { entries: [{ name: "a", isGitRepo: false }], truncated: true }) });
    renderRunnersPage();
    const dialog = await openAdd();
    expect(await within(dialog).findByText(TRUNCATED_NOTE)).toBeInTheDocument();
  });

  it("둘러보기 403 이면 「이 러너는 둘러보기를 끄고 있습니다. 경로를 직접 입력하세요.」와 직접 입력", async () => {
    stub({ fs: () => apiErr(403, "FORBIDDEN", "browse is off") });
    renderRunnersPage();
    const dialog = await openAdd();
    expect(await within(dialog).findByText(BROWSE_OFF)).toBeInTheDocument();
    expect(within(dialog).getByLabelText("루트 안의 경로")).toBeInTheDocument();
    expect(within(dialog).queryByRole("radio", { name: "둘러보기" })).toBeNull();
    expect(dialog).not.toHaveTextContent("browse is off");
  });

  it("hello 가 browse: false 면 둘러보기를 부르지 않고 처음부터 직접 입력", async () => {
    const server = stub({ runners: [runnerOf(1, { browse: false })] });
    renderRunnersPage();
    const dialog = await openAdd();
    expect(within(dialog).getByText(BROWSE_OFF)).toBeInTheDocument();
    expect(within(dialog).getByLabelText("루트 안의 경로")).toBeInTheDocument();
    expect(fsCalls(server)).toEqual([]);
  });

  it("없는 디렉터리(404)·끊김(503)은 둘러보기 칸 안에 문구와 「다시 시도」", async () => {
    let reply = () => apiErr(404, "NOT_FOUND", "x");
    stub({ fs: () => reply() });
    renderRunnersPage();
    const dialog = await openAdd();
    expect(await within(dialog).findByText(/디렉터리를 찾지 못했습니다/)).toBeInTheDocument();
    reply = () => apiErr(503, "ADAPTER_UNAVAILABLE", "x");
    await userEvent.click(within(dialog).getByRole("button", { name: "다시 시도" }));
    expect(await within(dialog).findByText(/러너가 연결되어 있지 않습니다/)).toBeInTheDocument();
  });
});

describe("프로젝트 추가 — 직접 입력·확인", () => {
  async function typePath(dialog: HTMLElement, path: string) {
    await userEvent.click(within(dialog).getByRole("radio", { name: "직접 입력" }));
    if (path) await userEvent.type(within(dialog).getByLabelText("루트 안의 경로"), path);
    await userEvent.click(within(dialog).getByRole("button", { name: "다음" }));
  }

  it("상대 경로를 적어 더한다 — 뒤의 / 는 걷고, 이름을 적으면 함께 보낸다. 비우면 루트 자신", async () => {
    const server = stub();
    renderRunnersPage();
    let dialog = await openAdd();
    await typePath(dialog, "work/app/");
    expect(dialog).toHaveTextContent("내 저장소들/work/app");
    await userEvent.type(within(dialog).getByLabelText("이름"), "앱");
    await userEvent.click(within(dialog).getByRole("button", { name: "확인하고 추가" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    dialog = await openAdd();
    await typePath(dialog, "");
    await userEvent.click(within(dialog).getByRole("button", { name: "확인하고 추가" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(server.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      { rootId: "src", relPath: "work/app", label: "앱" },
      { rootId: "src", relPath: "" },
    ]);
  });

  it.each(["/Users/me/src", "/", "///", "../etc", "a//b", "a\\b", "./a"])(
    "루트 밖을 가리키는 꼴(%s)은 보내지 않는다",
    async (path) => {
      const server = stub();
      renderRunnersPage();
      const dialog = await openAdd();
      await typePath(dialog, path);
      expect(within(dialog).getByLabelText("루트 안의 경로")).toHaveAccessibleDescription(
        expect.stringContaining(REL_PATH_RULE),
      );
      expect(server.calls.filter((c) => c.method === "POST")).toEqual([]);
    },
  );

  it.each(Object.entries(CHECK_REASON))(
    "확인 실패(400 details.reason %s)는 고정 문구 — 대화상자는 열린 채, 「뒤로」로 다시 고른다",
    async (reason, text) => {
      stub({
        create: () => apiErr(400, "VALIDATION", `runner refused: ${reason}`, { field: "relPath", reason }),
      });
      renderRunnersPage();
      const dialog = await openAdd();
      await typePath(dialog, "x");
      await userEvent.click(within(dialog).getByRole("button", { name: "확인하고 추가" }));
      expect(await within(dialog).findByText(text)).toBeInTheDocument();
      expect(dialog).not.toHaveTextContent("runner refused");
      await userEvent.click(within(dialog).getByRole("button", { name: "뒤로" }));
      expect(within(dialog).getByLabelText("루트 안의 경로")).toBeInTheDocument();
    },
  );

  it("같은 자리(409)는 고정 문구", async () => {
    stub({ create: () => apiErr(409, "CONFLICT", "dup", { projectId: "p" }) });
    renderRunnersPage();
    const dialog = await openAdd();
    await typePath(dialog, "x");
    await userEvent.click(within(dialog).getByRole("button", { name: "확인하고 추가" }));
    expect(await within(dialog).findByText(/이 위치에 프로젝트가 이미 있거나/)).toBeInTheDocument();
  });
});

describe("프로젝트 추가 — 둘러보기 경계", () => {
  it("특수 문자가 든 디렉터리 이름은 쿼리에 인코딩해 싣는다", async () => {
    const server = stub({
      fs: (_id, _root, rel) =>
        json(200, { entries: rel === "" ? [{ name: "a&b #50%+", isGitRepo: false }] : [], truncated: false }),
    });
    renderRunnersPage();
    const dialog = await openAdd();
    await userEvent.click(await within(dialog).findByRole("button", { name: /a&b #50%\+/ }));
    await within(dialog).findByText("하위 디렉터리가 없습니다");
    expect(fsCalls(server).at(-1)?.url).toBe(
      `/api/v1/orgs/default/runners/${runnerId(1)}/fs?rootId=src&relPath=a%26b%20%2350%25%2B`,
    );
  });

  it("서버가 받지 않을 이름(\\ 가 든 것)은 잠그고 까닭을 보인다 — 눌러도 요청하지 않는다", async () => {
    const server = stub({
      fs: () =>
        json(200, {
          entries: [
            { name: "a\\b", isGitRepo: false },
            { name: "ok", isGitRepo: false },
          ],
          truncated: false,
        }),
    });
    renderRunnersPage();
    const dialog = await openAdd();
    const bad = await within(dialog).findByRole("button", { name: /a\\b/ });
    expect(bad).toBeDisabled();
    expect(bad).toHaveTextContent(UNUSABLE_NAME);
    expect(within(dialog).getByRole("button", { name: "ok" })).toBeEnabled();
    await userEvent.click(bad);
    expect(fsCalls(server)).toHaveLength(1);
  });

  it("429 는 「잠시 뒤 다시 시도하세요. 둘러보기는 1분에 60번까지입니다.」, 504 는 「러너가 제때 답하지 않았습니다」", async () => {
    let reply = () => apiErr(429, "RATE_LIMITED", "too many");
    stub({ fs: () => reply() });
    renderRunnersPage();
    const dialog = await openAdd();
    expect(await within(dialog).findByText(BROWSE_RATE_LIMITED)).toBeInTheDocument();
    reply = () => apiErr(504, "TIMEOUT", "runner timed out");
    await userEvent.click(within(dialog).getByRole("button", { name: "다시 시도" }));
    expect(await within(dialog).findByText(RUNNER_TIMEOUT)).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("runner timed out");
  });

  it("닫았다 다시 열면 지난 목록을 버리고 새로 받는다 — 열린 동안 빵 부스러기로 돌아와도 다시 받지 않는다", async () => {
    const server = stub({
      fs: (_id, _root, rel) => json(200, { entries: TREE[rel] ?? [], truncated: false }),
    });
    renderRunnersPage();
    let dialog = await openAdd();
    await userEvent.click(await within(dialog).findByRole("button", { name: /dodok/ }));
    await within(dialog).findByRole("button", { name: /apps/ });
    await userEvent.click(
      within(within(dialog).getByRole("navigation", { name: "경로" })).getByRole("button", {
        name: "내 저장소들",
      }),
    );
    await within(dialog).findByRole("button", { name: /notes/ });
    expect(fsCalls(server)).toHaveLength(2);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    dialog = await openAdd();
    await within(dialog).findByRole("button", { name: /notes/ });
    expect(fsCalls(server).map((c) => c.url.split("relPath=")[1])).toEqual(["", "dodok", ""]);
  });
});

// 러너 일반화 태스크 5 리뷰 L1 — 열어 둔 사이 러너가 끊기면 대화상자가 머리만 남고 비었다
describe("프로젝트 추가 — 열린 채 러너가 끊김", () => {
  it.each(["둘러보기", "확인"])(
    "%s 단계에서 끊기면 「러너가 연결되어 있지 않습니다 — …」, 다시 붙으면 돌아온다",
    async (step) => {
      const server = stub();
      const qc = renderRunnersPage();
      const dialog = await openAdd();
      if (step === "확인") {
        await userEvent.click(within(dialog).getByRole("radio", { name: "직접 입력" }));
        await userEvent.type(within(dialog).getByLabelText("루트 안의 경로"), "work");
        await userEvent.click(within(dialog).getByRole("button", { name: "다음" }));
        await within(dialog).findByRole("button", { name: "확인하고 추가" });
      }
      server.runners[0] = runnerOf(1, { connected: false });
      await act(() => qc.invalidateQueries({ queryKey: qk.runners() }));
      expect(await within(dialog).findByText(RUNNER_OFFLINE)).toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "확인하고 추가" })).toBeNull();
      server.runners[0] = runnerOf(1);
      await act(() => qc.invalidateQueries({ queryKey: qk.runners() }));
      await waitFor(() => expect(within(dialog).queryByText(RUNNER_OFFLINE)).toBeNull());
      if (step === "확인") expect(dialog).toHaveTextContent("내 저장소들/work");
    },
  );
});

// 러너 설정 앱 — 루트 목록은 서버에 저장된 앱 설정의 루트 + 마지막 보고의 상태다
describe("프로젝트 추가 — 루트 상태", () => {
  it("쓸 수 없다고 보고된 루트(루트 없음)는 고르지 않고, 「확인 전」 루트는 고른다", async () => {
    const server = stub({
      runners: [
        runnerOf(1, {
          roots: [
            { id: "src", label: "내 저장소들", status: "missing" },
            { id: "work", label: "회사", status: "unchecked" },
          ],
        }),
      ],
    });
    renderRunnersPage();
    const dialog = await openAdd();
    await waitFor(() => expect(fsCalls(server).at(-1)?.url).toContain("rootId=work&relPath="));
    expect(within(dialog).queryByRole("radiogroup", { name: "루트" })).toBeNull();
    expect(fsCalls(server).some((c) => c.url.includes("rootId=src"))).toBe(false);
  });

  it("고를 루트가 하나도 없으면 「프로젝트 추가」가 잠긴다", async () => {
    stub({
      runners: [
        runnerOf(1, {
          roots: [
            { id: "src", label: "내 저장소들", status: "not_directory" },
            { id: "work", label: "회사", status: "outside_ceiling" },
          ],
        }),
      ],
    });
    renderRunnersPage();
    const card = await screen.findByRole("article", { name: "러너-1" });
    expect(within(card).getByRole("button", { name: "프로젝트 추가" })).toBeDisabled();
  });
});

describe("프로젝트 추가 — 이름 거절", () => {
  it("서버가 이름을 거절하면(400 field: label) 이름 규칙 문구 — 경로 문구가 아니다", async () => {
    stub({ create: () => apiErr(400, "VALIDATION", "label too long", { field: "label" }) });
    renderRunnersPage();
    const dialog = await openAdd();
    await userEvent.click(within(dialog).getByRole("radio", { name: "직접 입력" }));
    await userEvent.type(within(dialog).getByLabelText("루트 안의 경로"), "x");
    await userEvent.click(within(dialog).getByRole("button", { name: "다음" }));
    await userEvent.type(within(dialog).getByLabelText("이름"), "이름");
    await userEvent.click(within(dialog).getByRole("button", { name: "확인하고 추가" }));
    expect(await within(dialog).findByText(PROJECT_LABEL_RULE)).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(REL_PATH_RULE);
  });
});
