import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RUNNER_NO_DRIVER_REASON } from "@dodok/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeAgent } from "../../../test/agentsPage";
import {
  apiErr,
  json,
  programOf,
  projectOf,
  projectPath,
  renderRunnersPage,
  runnerOf,
  runnerPath,
  runnerId,
  stubRunners,
} from "../../../test/runnersServer";
import { CHECK_REASON, ROOT_MISSING } from "./copy";
import { runnerFacts } from "./RunnerParts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 러너 REST 와 에이전트 목록(옮기기 400 의 이름 풀기) */
function stub(opts: Parameters<typeof stubRunners>[0] = {}, agents = [] as ReturnType<typeof makeAgent>[]) {
  const server = stubRunners(opts, async (input) => {
    if (String(input) === "/api/v1/orgs/default/agents") return json(200, { agents });
    throw new Error(`예상 밖 요청 ${String(input)}`);
  });
  vi.stubGlobal("fetch", vi.fn(server.fetch));
  return server;
}

/** 러너 상세(「연결」 탭의 `/settings/connection/runner/<id>`) — 상세 본문은 러너 라벨을 이름으로 한 article */
const card = (name: string) => screen.findByRole("article", { name });

/**
 * 프로젝트 줄의 「⋯」 메뉴(연결 재설계 — 확인·이름 바꾸기·옮기기·보관은 메뉴에). 초점을 준 뒤 Enter 로 연다(sidebar.test 의 까닭 —
 * jsdom 의 window blur 가 메뉴를 닫는다)
 */
async function rowMenu(row: HTMLElement) {
  within(row)
    .getAllByRole("button", { name: / 더 보기$/ })[0]!
    .focus();
  await userEvent.keyboard("{Enter}");
  return screen.findByRole("menu");
}
async function choose(row: HTMLElement, item: string) {
  await userEvent.click(within(await rowMenu(row)).getByRole("menuitem", { name: item }));
}

describe("러너 상세 — 권한", () => {
  it("member 는 러너·프로젝트 API 를 부르지 않는다 — 에이전트의 러너 요약으로 머리와 경고만", async () => {
    const coder = makeAgent({
      provider: "runner",
      providerAgentId: "r-coder",
      handle: "coder",
      name: "Coder",
      runner: { tokenId: runnerId(1), label: "맥북", revoked: false },
    });
    const server = stub({}, [coder]);
    renderRunnersPage("member");
    const detail = await screen.findByTestId("runner-detail");
    expect(within(detail).getByRole("heading", { level: 1, name: "맥북" })).toBeInTheDocument();
    expect(within(detail).getByRole("link", { name: /Coder/ })).toBeInTheDocument();
    expect(within(detail).queryByRole("button", { name: "프로젝트 추가" })).toBeNull();
    expect(server.calls).toEqual([]);
  });

  it("member 가 프로젝트 상세를 열면 「권한이 없습니다」 — 러너 API 를 부르지 않는다", async () => {
    const server = stub();
    renderRunnersPage("member", undefined, projectPath(projectOf(1).id));
    expect(await screen.findByText(/권한이 없습니다/)).toBeInTheDocument();
    expect(server.calls).toEqual([]);
  });

  it("admin 은 러너 카드를 본다", async () => {
    stub();
    renderRunnersPage("admin");
    expect(await card("러너-1")).toBeInTheDocument();
  });
});

describe("러너 카드", () => {
  it("붙은 러너 — 판본·루트 라벨·프로그램 카드(판본·로그인·권한 상한·도구 상한), 못 쓰는 프로그램은 사유", async () => {
    stub({
      runners: [
        runnerOf(1, {
          label: "맥북",
          programs: [
            programOf({ ceiling: { maxPermissionMode: "default", allowedToolsCeiling: ["Read", "Grep"] } }),
            programOf({ program: "codex", available: false, auth: "unknown", reason: "설치되지 않음" }),
          ],
        }),
      ],
    });
    renderRunnersPage();
    const mac = await card("맥북");
    expect(within(mac).getByText("연결됨")).toBeInTheDocument();
    expect(mac).toHaveTextContent("0.2.0");
    expect(mac).toHaveTextContent("내 저장소들 · 회사");
    expect(within(mac).getByRole("listitem", { name: "Claude Code" })).toHaveTextContent(
      "Claude Code 2.1.283 · 로그인됨 · 최대 권한 default · 허용 도구 Read, Grep",
    );
    // 프로그램 카드(연결 재설계 스펙 목표 4) — RunnerProgram 의 줄 셋: 쓸 수 있음 · 설치 안 됨(+설치 방법) · 지원 예정
    const programs = within(mac).getByRole("region", { name: "에이전트 프로그램" });
    expect(
      within(programs)
        .getAllByRole("listitem")
        .map((li) => li.getAttribute("aria-label")),
    ).toEqual(["Claude Code", "Codex", "OpenCode"]);
    const claude = within(programs).getByRole("listitem", { name: "Claude Code" });
    expect(within(claude).getByRole("img", { name: "Claude Code" })).toHaveTextContent("CC");
    // 정상은 배지로 그리지 않는다 — 낭독기에는 남긴다
    expect(within(claude).getByText("사용 가능")).toHaveClass("sr-only");
    expect(claude.querySelector("[data-tone]")).toBeNull();
    const codex = within(programs).getByRole("listitem", { name: "Codex" });
    expect(within(codex).getByText("설치되지 않음")).toHaveAttribute("data-tone", "muted");
    expect(codex).toHaveTextContent("설치되지 않음");
    expect(within(codex).getByText("설치 방법")).toBeInTheDocument();
    expect(codex).not.toHaveTextContent("최대 권한");
    // 작업 디렉터리 밖 허용 상한을 알리지 않은 러너(옛 러너·막음)는 그 말이 없다
    expect(mac).not.toHaveTextContent("작업 디렉터리 밖");
    const opencode = within(programs).getByRole("listitem", { name: "OpenCode" });
    expect(within(opencode).getByText("지원 예정")).toHaveAttribute("data-tone", "muted");
    expect(opencode).not.toHaveTextContent("러너를 업데이트하면 사용할 수 있습니다");
  });

  it("작업 디렉터리 밖 허용 상한을 연 러너는 프로그램 줄 끝에 「작업 디렉터리 밖 접근 허용」", async () => {
    stub({
      runners: [
        runnerOf(1, {
          label: "맥북",
          programs: [
            programOf({
              ceiling: { maxPermissionMode: "default", allowedToolsCeiling: null, allowOutsideWorkdir: true },
            }),
          ],
        }),
      ],
    });
    renderRunnersPage();
    expect(within(await card("맥북")).getByRole("listitem", { name: "Claude Code" })).toHaveTextContent(
      "Claude Code 2.1.283 · 로그인됨 · 최대 권한 default · 작업 디렉터리 밖 접근 허용",
    );
  });

  it("프로그램 줄 — hello 에 드라이버 없음 사유로 실린 프로그램은 아직 만들지 않은 것이면 「지원 예정」만(업데이트·설치 안내 없음)", async () => {
    stub({
      runners: [
        runnerOf(1, {
          label: "맥북",
          programs: [
            programOf(),
            programOf({
              program: "codex",
              available: false,
              auth: "unknown",
              reason: RUNNER_NO_DRIVER_REASON,
            }),
          ],
        }),
      ],
    });
    renderRunnersPage();
    const programs = within(await card("맥북")).getByRole("region", { name: "에이전트 프로그램" });
    const codex = within(programs).getByRole("listitem", { name: "Codex" });
    expect(within(codex).getByText("지원 예정")).toHaveAttribute("data-tone", "muted");
    expect(codex).not.toHaveTextContent(RUNNER_NO_DRIVER_REASON);
    expect(codex).not.toHaveTextContent("러너를 업데이트하면 사용할 수 있습니다");
    expect(within(codex).queryByText("설치 방법")).not.toBeInTheDocument();
    // hello 에 없어도 같다
    const opencode = within(programs).getByRole("listitem", { name: "OpenCode" });
    expect(within(opencode).getByText("지원 예정")).toBeInTheDocument();
    expect(within(opencode).queryByText("설치 방법")).not.toBeInTheDocument();
  });

  it("프로그램 줄 — 드라이버가 있는 프로그램이 이 러너 판에만 없으면 「업데이트 필요」, 러너가 알리지 않으면 「꺼짐」", async () => {
    stub({
      runners: [
        runnerOf(1, {
          label: "옛 러너",
          programs: [programOf({ available: false, auth: "unknown", reason: RUNNER_NO_DRIVER_REASON })],
        }),
      ],
    });
    renderRunnersPage();
    const old = within(await card("옛 러너")).getByRole("listitem", { name: "Claude Code" });
    expect(within(old).getByText("업데이트 필요")).toHaveAttribute("data-tone", "warning");
    expect(old).toHaveTextContent("러너를 업데이트하면 사용할 수 있습니다");
    expect(old).not.toHaveTextContent("지원 예정");
    expect(old).not.toHaveTextContent(RUNNER_NO_DRIVER_REASON);
    cleanup();
    stub({ runners: [runnerOf(1, { label: "맥북", programs: [] })] });
    renderRunnersPage();
    const off = within(await card("맥북")).getByRole("listitem", { name: "Claude Code" });
    expect(within(off).getByText("꺼짐")).toHaveAttribute("data-tone", "muted");
    expect(off).toHaveTextContent("실행 설정에서 켜면 사용할 수 있습니다");
  });

  it("프로그램 줄 — 로그인이 없으면(auth missing) 「로그인 필요」 칩과 사유, 모르면(unknown) 칩 없이 판 줄에", async () => {
    stub({
      runners: [
        runnerOf(1, {
          label: "맥북",
          programs: [programOf({ auth: "missing", reason: "claude 에 로그인하세요" })],
        }),
      ],
    });
    renderRunnersPage();
    const line = within(await card("맥북")).getByRole("listitem", { name: "Claude Code" });
    expect(within(line).getByText("로그인 필요")).toHaveAttribute("data-tone", "warning");
    expect(line).toHaveTextContent("claude 에 로그인하세요");
    cleanup();
    vi.unstubAllGlobals();
    stub({ runners: [runnerOf(1, { label: "맥북", programs: [programOf({ auth: "unknown" })] })] });
    renderRunnersPage();
    const unknown = within(await card("맥북")).getByRole("listitem", { name: "Claude Code" });
    expect(unknown).toHaveTextContent("Claude Code 2.1.283 · 로그인 확인 안 됨 · 최대 권한 acceptEdits");
    expect(unknown.querySelector("[data-tone]")).toBeNull();
  });

  it("프로그램 줄 — login default 면 로그인 상태 뒤에 (기본 로그인)", async () => {
    stub({ runners: [runnerOf(1, { label: "맥북", programs: [programOf({ login: "default" })] })] });
    renderRunnersPage();
    const mac = await card("맥북");
    expect(within(mac).getByRole("listitem", { name: "Claude Code" })).toHaveTextContent(
      "Claude Code 2.1.283 · 로그인됨 (기본 로그인) · 최대 권한 acceptEdits",
    );
  });

  it("프로그램 줄 — 상한을 연 러너는 auto·bypassPermissions 를 그대로 보인다", async () => {
    for (const maxPermissionMode of ["auto", "bypassPermissions"] as const) {
      stub({
        runners: [
          runnerOf(1, {
            label: "맥북",
            programs: [programOf({ ceiling: { maxPermissionMode, allowedToolsCeiling: null } })],
          }),
        ],
      });
      renderRunnersPage();
      const line = within(await card("맥북")).getByRole("listitem", { name: "Claude Code" });
      expect(line).toHaveTextContent(`· 최대 권한 ${maxPermissionMode}`);
      cleanup();
    }
  });

  it("프로그램 줄 — login dedicated 면 (전용 로그인)", async () => {
    stub({ runners: [runnerOf(1, { label: "맥북", programs: [programOf({ login: "dedicated" })] })] });
    renderRunnersPage();
    const mac = await card("맥북");
    const line = within(mac).getByRole("listitem", { name: "Claude Code" });
    expect(line).toHaveTextContent("Claude Code 2.1.283 · 로그인됨 (전용 로그인) · 최대 권한 acceptEdits");
    expect(line).not.toHaveTextContent("기본 로그인");
  });

  it("프로그램 줄 — cli 가 있으면 판본 뒤에 (설치됨)·(내장), 없으면(옛 러너) 붙지 않는다", async () => {
    const cases = [
      [programOf({ version: "2.1.322", cli: "installed" }), "Claude Code 2.1.322 (설치됨) · 로그인됨"],
      [programOf({ cli: "bundled" }), "Claude Code 2.1.283 (내장) · 로그인됨"],
      [programOf({}), "Claude Code 2.1.283 · 로그인됨"],
    ] as const;
    for (const [program, text] of cases) {
      stub({ runners: [runnerOf(1, { label: "맥북", programs: [program] })] });
      renderRunnersPage();
      const line = within(await card("맥북")).getByRole("listitem", { name: "Claude Code" });
      expect(line).toHaveTextContent(`${text} · 최대 권한 acceptEdits`);
      if (!program.cli) expect(line).not.toHaveTextContent(/설치본|내장/);
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("끊긴 러너는 「연결 끊김」 하나 — 판본·프로그램이 없고 프로젝트 추가가 잠긴다. 폐기한 러너는 옮기라는 안내", async () => {
    stub({
      runners: [
        runnerOf(1, { label: "집", connected: false }),
        runnerOf(2, { label: "옛것", revoked: true }),
      ],
    });
    renderRunnersPage();
    const home = await card("집");
    expect(within(home).getByText("연결 끊김")).toBeInTheDocument();
    expect(home).not.toHaveTextContent("dodok-runner");
    // 끊긴 러너는 programs 가 빈 목록 — 「지원 예정」 줄을 만들지 않고 한 줄 안내만 [Review Focus 1]
    const programs = within(home).getByRole("region", { name: "에이전트 프로그램" });
    expect(within(programs).queryAllByRole("listitem")).toHaveLength(0);
    expect(programs).toHaveTextContent("에이전트 프로그램러너가 연결되면 프로그램이 표시됩니다");
    expect(programs).not.toHaveTextContent("지원 예정");
    expect(within(home).getByRole("button", { name: "프로젝트 추가" })).toBeDisabled();
    cleanup();
    renderRunnersPage("admin", undefined, runnerPath(runnerId(2)));
    const old = await card("옛것");
    expect(within(old).getByText("폐기됨")).toBeInTheDocument();
    expect(old).toHaveTextContent("토큰이 폐기된 러너입니다.");
    expect(within(old).queryByRole("region", { name: "에이전트 프로그램" })).toBeNull();
    expect(within(old).getByRole("button", { name: "프로젝트 추가" })).toBeDisabled();
  });

  it("없는 러너 id 면 「이 연결을 찾을 수 없습니다」", async () => {
    stub({ runners: [] });
    renderRunnersPage("owner");
    expect(await screen.findByText("이 연결을 찾을 수 없습니다")).toBeInTheDocument();
  });
});

describe("프로젝트 줄", () => {
  it("라벨·`루트 라벨/relPath`·에이전트 수 — 붙은 러너가 그 루트를 안 알리면 「루트 없음」 [Review Focus 2]", async () => {
    stub({
      projects: [
        projectOf(1, { label: "dodok", relPath: "dodok", agentCount: 2 }),
        projectOf(2, { label: "사라진", rootId: "gone", rootLabel: null, relPath: "x" }),
      ],
    });
    renderRunnersPage();
    const row = await within(await card("러너-1")).findByRole("listitem", { name: /^dodok \(/ });
    expect(row).toHaveTextContent("내 저장소들/dodok · 에이전트 2");
    expect(row).not.toHaveTextContent(ROOT_MISSING);
    const gone = within(await card("러너-1")).getByRole("listitem", { name: /^사라진 \(/ });
    expect(gone).toHaveTextContent(ROOT_MISSING);
    expect(gone).toHaveTextContent("gone/x");
  });

  it("폴더가 없으면 까닭과 할 일을 보이고 워크트리 만들기를 감춘다. 끊긴 러너의 것은 말하지 않는다", async () => {
    const projects = [projectOf(1, { label: "dodok", relPath: "dodok", pathIssue: "not_found" })];
    stub({ projects });
    renderRunnersPage();
    const row = await within(await card("러너-1")).findByRole("listitem", { name: /^dodok \(/ });
    expect(row).toHaveTextContent("폴더 없음");
    expect(row).toHaveTextContent("‘위치 변경’으로 다시 선택하고");
    expect(within(row).queryByRole("button", { name: /워크트리 만들기/ })).toBeNull();
  });

  it("라벨이 같은 프로젝트 둘은 줄·버튼의 접근성 이름이 자리로 갈린다(O2) — 화면 글은 라벨 그대로", async () => {
    stub({
      projects: [
        projectOf(1, { label: "dodok", relPath: "dodok" }),
        projectOf(2, { label: "dodok", relPath: ".config/dodok" }),
      ],
    });
    renderRunnersPage();
    const runner = await card("러너-1");
    const a = await within(runner).findByRole("listitem", { name: "dodok (내 저장소들/dodok)" });
    const b = within(runner).getByRole("listitem", { name: "dodok (내 저장소들/.config/dodok)" });
    for (const [row, place] of [
      [a, "내 저장소들/dodok"],
      [b, "내 저장소들/.config/dodok"],
    ] as const) {
      expect(within(row).getByRole("link", { name: "dodok" })).toHaveAttribute(
        "href",
        projectPath(row === a ? projectOf(1).id : projectOf(2).id),
      );
      // 줄의 버튼 — 「워크트리 만들기」와 「⋯」, 둘 다 자리로 갈린다. 메뉴 항목 글은 동작 이름 그대로
      expect(
        within(row).getByRole("button", { name: `dodok (${place}) 워크트리 만들기` }),
      ).toBeInTheDocument();
      within(row)
        .getByRole("button", { name: `dodok (${place}) 더 보기` })
        .focus();
      await userEvent.keyboard("{Enter}");
      const menu = await screen.findByRole("menu");
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((i) => i.textContent),
      ).toEqual(["확인", "이름 바꾸기", "위치 변경", "이동", "보관"]);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "이름 바꾸기" }));
      expect(
        await within(row).findByRole("textbox", { name: `dodok (${place}) 새 이름` }),
      ).toBeInTheDocument();
    }
  });

  it("끊긴 러너의 프로젝트는 루트 라벨을 몰라도 「루트 없음」을 달지 않는다(카드에 「연결 끊김」), 「확인」은 잠긴다", async () => {
    stub({
      runners: [runnerOf(1, { connected: false })],
      projects: [projectOf(1, { label: "dodok", rootLabel: null })],
    });
    renderRunnersPage();
    const row = await within(await card("러너-1")).findByRole("listitem", { name: /^dodok \(/ });
    expect(row).not.toHaveTextContent(ROOT_MISSING);
    const menu = await rowMenu(row);
    expect(within(menu).getByRole("menuitem", { name: "확인" })).toHaveAttribute("aria-disabled", "true");
  });

  it("「확인」 — 결과 한 줄(git 여부), 실패 사유는 고정 문구, 끊김은 그 줄에", async () => {
    let reply = () => json(200, { ok: true, isGitRepo: true });
    stub({ projects: [projectOf(1, { label: "dodok" })], check: () => reply() });
    renderRunnersPage();
    const row = await within(await card("러너-1")).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "확인");
    expect(await within(row).findByText("확인됨 · git 저장소")).toBeInTheDocument();

    reply = () => json(200, { ok: false, reason: "outside_root" });
    await choose(row, "확인");
    expect(await within(row).findByText(CHECK_REASON.outside_root)).toBeInTheDocument();

    reply = () => apiErr(503, "ADAPTER_UNAVAILABLE", "runner is not connected");
    await choose(row, "확인");
    expect(await within(row).findByText(/러너가 연결되어 있지 않습니다/)).toBeInTheDocument();
    expect(row).not.toHaveTextContent("runner is not connected");
  });

  it("이름 바꾸기 — 빈 이름은 보내지 않고, 저장하면 PATCH { label }", async () => {
    const server = stub({ projects: [projectOf(1, { label: "dodok" })] });
    renderRunnersPage();
    const row = await within(await card("러너-1")).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "이름 바꾸기");
    const input = await within(row).findByRole("textbox", { name: /^dodok \(.+\) 새 이름$/ });
    await userEvent.clear(input);
    await userEvent.click(within(row).getByRole("button", { name: "저장" }));
    expect(input).toHaveAccessibleDescription("이름은 1~64자로 입력하세요");
    expect(server.calls.filter((c) => c.method === "PATCH")).toEqual([]);
    await userEvent.type(input, " 도독 ");
    await userEvent.click(within(row).getByRole("button", { name: "저장" }));
    expect(
      await within(await card("러너-1")).findByRole("listitem", { name: /^도독 \(/ }),
    ).toBeInTheDocument();
    expect(server.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ label: "도독" }]);
  });

  it("이름을 바꾸면 에이전트 목록도 다시 받는다 — DM 머리의 프로젝트 이름이 거기 있고 wire 는 알리지 않는다", async () => {
    stub({ projects: [projectOf(1, { label: "dodok" })] });
    const agentsCalls = () =>
      vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/v1/orgs/default/agents").length;
    renderRunnersPage();
    const row = await within(await card("러너-1")).findByRole("listitem", { name: /^dodok \(/ });
    await waitFor(() => expect(agentsCalls()).toBe(1));
    await choose(row, "이름 바꾸기");
    const input = await within(row).findByRole("textbox", { name: /^dodok \(.+\) 새 이름$/ });
    await userEvent.clear(input);
    await userEvent.type(input, "도독");
    expect(agentsCalls()).toBe(1);
    await userEvent.click(within(row).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(agentsCalls()).toBe(2));
  });

  it("보관 — 확인을 거치고, 이미 있는 에이전트는 남는다고 알린다. 줄은 「보관한 프로젝트」로, 초점은 「프로젝트 추가」로", async () => {
    stub({ projects: [projectOf(1, { label: "dodok", agentCount: 2 })] });
    renderRunnersPage();
    const runner = await card("러너-1");
    const row = await within(runner).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "보관");
    const confirm = await screen.findByRole("dialog");
    expect(confirm).toHaveTextContent("기존 에이전트 2개는 계속 답합니다");
    await userEvent.click(within(confirm).getByRole("button", { name: "보관" }));
    await waitFor(() => expect(within(runner).queryByRole("listitem", { name: /^dodok \(/ })).toBeNull());
    expect(within(runner).getByRole("button", { name: "보관한 프로젝트 1" })).toBeInTheDocument();
    await waitFor(() => expect(within(runner).getByRole("button", { name: "프로젝트 추가" })).toHaveFocus());
  });
});

describe("보관한 프로젝트 지우기(비활성 항목 숨김 스펙 4.4)", () => {
  const ARCHIVED = "2026-10-29T00:00:00.000Z";

  it("보관한 줄마다 「제거」 — 확인 없이 POST 한 번, 줄이 빠지고 초점은 옆 줄의 「제거」로. 보관하지 않은 줄에는 없다", async () => {
    const server = stub({
      projects: [
        projectOf(1, { label: "live" }),
        projectOf(2, { label: "old-a", archivedAt: ARCHIVED }),
        projectOf(3, { label: "old-b", archivedAt: ARCHIVED }),
      ],
    });
    renderRunnersPage();
    const runner = await card("러너-1");
    await userEvent.click(await within(runner).findByRole("button", { name: "보관한 프로젝트 2" }));
    expect(within(runner).getAllByRole("button", { name: /목록에서 제거/ })).toHaveLength(2);
    await userEvent.click(within(runner).getByRole("button", { name: /^old-a .* 목록에서 제거$/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(within(runner).queryByRole("listitem", { name: /^old-a \(/ })).toBeNull());
    expect(server.calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([
      `/api/v1/orgs/default/runner-projects/${projectOf(2).id}/hide`,
    ]);
    await waitFor(() =>
      expect(within(runner).getByRole("button", { name: /^old-b .* 목록에서 제거$/ })).toHaveFocus(),
    );
  });

  it("「모두 제거」는 확인 뒤에만 POST — 다 지우면 묶음째 사라진다", async () => {
    const server = stub({
      projects: [
        projectOf(1, { label: "old-a", archivedAt: ARCHIVED }),
        projectOf(2, { label: "old-b", archivedAt: ARCHIVED }),
      ],
    });
    renderRunnersPage();
    const runner = await card("러너-1");
    await userEvent.click(await within(runner).findByRole("button", { name: "보관한 프로젝트 2" }));
    await userEvent.click(within(runner).getByRole("button", { name: "모두 제거" }));
    const dialog = await screen.findByRole("alertdialog", { name: "모두 제거할까요?" });
    expect(dialog).toHaveTextContent("2개를 목록에서 제거합니다. 기록은 남습니다.");
    expect(server.calls.filter((c) => c.method === "POST")).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "모두 제거" }));
    await waitFor(() =>
      expect(within(runner).queryByRole("button", { name: /^보관한 프로젝트/ })).toBeNull(),
    );
    // 묶음째 사라졌다 — 초점은 「프로젝트 추가」로(보관·옮기기 뒤와 같은 자리)
    await waitFor(() => expect(within(runner).getByRole("button", { name: "프로젝트 추가" })).toHaveFocus());
    expect(server.calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([
      `/api/v1/orgs/default/runners/${runnerOf(1).id}/projects/hide-inactive`,
    ]);
  });
});

describe("다른 러너로 옮기기", () => {
  const runners = [
    runnerOf(1, { label: "맥북" }),
    runnerOf(2, { label: "데스크톱" }),
    runnerOf(3, { label: "집", connected: false }),
    runnerOf(4, { label: "옛것", revoked: true }),
  ];

  it("고를 수 있는 것은 폐기하지 않은 다른 러너 중 붙은 것 — 끊긴 것은 잠기고 폐기한 것은 없다", async () => {
    stub({ runners, projects: [projectOf(1, { label: "dodok" })] });
    renderRunnersPage();
    const row = await within(await card("맥북")).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "이동");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: "데스크톱" })).toBeEnabled();
    expect(within(dialog).getByRole("radio", { name: "집 (연결 끊김)" })).toBeDisabled();
    expect(within(dialog).queryByRole("radio", { name: /옛것|맥북/ })).toBeNull();
  });

  it("옮길 러너의 천장 밖 에이전트가 있으면(400 runnerId) 그 이름들을 늘어놓는다 — 서버 문구는 보이지 않는다", async () => {
    const a = makeAgent({ providerAgentId: "r-1", handle: "coder", name: "코더", provider: "runner" });
    const b = makeAgent({ providerAgentId: "r-2", handle: "fixer", name: "픽서", provider: "runner" });
    stub(
      {
        runners,
        projects: [projectOf(1, { label: "dodok" })],
        move: () =>
          apiErr(400, "VALIDATION", "러너 설정이 이 에이전트를 허용하지 않습니다(permissionMode)", {
            field: "runnerId",
            agentIds: [a.id, b.id],
            item: "permissionMode",
          }),
      },
      [a, b],
    );
    renderRunnersPage();
    const row = await within(await card("맥북")).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "이동");
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "데스크톱" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "이동" }));
    expect(
      await within(dialog).findByText(
        "이 러너에서 허용하지 않는 에이전트가 있습니다: @coder, @fixer. 권한과 도구를 줄이거나 보관하세요.",
      ),
    ).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("permissionMode");
  });

  it("옮기기가 실패하면 초점은 잠기지 않는 오류 줄로 — 「이동」는 잠긴 채일 수 있다(옮길 러너 끊김)", async () => {
    stub({
      runners,
      projects: [projectOf(1, { label: "dodok" })],
      move: () => apiErr(503, "RUNNER_UNAVAILABLE", "runner not connected"),
    });
    renderRunnersPage();
    const row = await within(await card("맥북")).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "이동");
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "데스크톱" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "이동" }));
    const alert = await within(dialog).findByRole("alert");
    await waitFor(() => expect(alert).toHaveFocus());
  });

  it("옮기면 줄이 그 러너의 상세로 간다", async () => {
    const server = stub({ runners, projects: [projectOf(1, { label: "dodok" })] });
    const { router } = renderRunnersPage();
    const row = await within(await card("맥북")).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "이동");
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "데스크톱" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "이동" }));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("runner-detail")).queryByRole("listitem", { name: /^dodok \(/ }),
      ).toBeNull(),
    );
    await act(() => router.navigate({ to: runnerPath(runnerId(2)) }));
    expect(
      await within(await card("데스크톱")).findByRole("listitem", { name: /^dodok \(/ }),
    ).toBeInTheDocument();
    expect(server.calls.find((c) => c.url.endsWith("/move"))?.body).toEqual({ runnerId: runnerId(2) });
  });
});

// 러너 일반화 태스크 5 리뷰 M2 — 끊긴·폐기한 러너 카드의 「프로젝트 추가」는 잠겨 있어 focus() 가 아무것도 하지 않았다(초점이 body)
describe("줄이 빠진 뒤 초점 — 「프로젝트 추가」가 잠긴 카드", () => {
  it("폐기한 러너에서 옮기면 초점은 그 카드 머리", async () => {
    stub({
      runners: [
        runnerOf(1, { label: "옛것", connected: false, revoked: true }),
        runnerOf(2, { label: "새것" }),
      ],
      projects: [projectOf(1, { label: "dodok" })],
    });
    renderRunnersPage();
    const old = await card("옛것");
    const row = await within(old).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "이동");
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "새것" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "이동" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(old).getByRole("button", { name: "프로젝트 추가" })).toBeDisabled();
    await waitFor(() => expect(within(old).getByRole("heading", { name: "옛것" })).toHaveFocus());
  });

  it("끊긴 러너에서 보관하면 초점은 그 카드 머리", async () => {
    stub({
      runners: [runnerOf(1, { label: "집", connected: false })],
      projects: [projectOf(1, { label: "dodok" })],
    });
    renderRunnersPage();
    const home = await card("집");
    const row = await within(home).findByRole("listitem", { name: /^dodok \(/ });
    await choose(row, "보관");
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "보관" }));
    await waitFor(() => expect(within(home).queryByRole("listitem", { name: /^dodok \(/ })).toBeNull());
    await waitFor(() => expect(within(home).getByRole("heading", { name: "집" })).toHaveFocus());
  });
});

describe("러너 머리 값 줄 — 루트 상태", () => {
  it("쓸 수 없다고 보고된 루트에는 상태를 덧붙이고, 「확인 전」·쓸 수 있는 루트는 라벨만", () => {
    const runner = runnerOf(1, {
      roots: [
        { id: "src", label: "내 저장소들", status: "ok" },
        { id: "work", label: "회사", status: "missing" },
        { id: "new", label: "코드", status: "unchecked" },
      ],
    });
    render(<>{runnerFacts(runner)}</>);
    expect(screen.getByText(/^루트/)).toHaveTextContent("루트 내 저장소들 · 회사(루트 없음) · 코드");
  });
});
