import {
  DEFAULT_RUNNER_SETTINGS,
  type RunnerCeilingView,
  type RunnerSettings,
  type RunnerSettingsReport,
} from "@dodok/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiErr, json, runnerId } from "../../../test/runnersServer";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { RunnerSettingsCard } from "./RunnerSettingsCard";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ID = runnerId(1);
const BASE = `/api/v1/runners/${ID}`;

type View = {
  version: number;
  settings: RunnerSettings;
  report: RunnerSettingsReport | null;
  ceiling?: RunnerCeilingView | null;
  supported: boolean;
  connected: boolean;
};

function viewOf(over: Partial<View> = {}): View {
  return {
    version: 3,
    settings: DEFAULT_RUNNER_SETTINGS,
    report: null,
    supported: true,
    connected: true,
    ...over,
  };
}

type Call = { method: string; url: string; body: unknown };

/**
 * 러너 설정 라우트 가짜 — GET 은 지금 값, PUT 은 기본이 받은 본문을 저장하고 버전을 하나 올린다(`put` 으로 바꾼다), path-check 는
 * `check`
 */
function stub(
  opts: {
    view?: View;
    put?: (body: { settings: RunnerSettings; baseVersion: number }) => Response | undefined;
    check?: (path: string) => Response;
  } = {},
) {
  let view = opts.view ?? viewOf();
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method, url, body });
    if (url === `${BASE}/settings` && method === "GET") return json(200, view);
    if (url === `${BASE}/settings` && method === "PUT") {
      const custom = opts.put?.(body);
      if (custom) return custom;
      view = { ...view, version: view.version + 1, settings: body.settings };
      return json(200, view);
    }
    if (url === `${BASE}/path-check` && method === "POST")
      return (opts.check ?? (() => json(200, { ok: true })))(body.path);
    throw new Error(`예상 밖 요청 ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  return {
    calls,
    puts: () =>
      calls
        .filter((c) => c.method === "PUT")
        .map((c) => c.body as { settings: RunnerSettings; baseVersion: number }),
    setView: (v: View) => {
      view = v;
    },
  };
}

async function renderCard(editable = true, qc = createQueryClient(() => {})) {
  render(
    <QueryClientProvider client={qc}>
      <RunnerSettingsCard runnerId={ID} editable={editable} />
    </QueryClientProvider>,
  );
  // 설정을 받은 뒤의 카드 — 받기 전에는 「불러오는 중」 자리만 있다
  await screen.findByRole("form", { name: "러너 설정" });
  return screen.getByRole("region", { name: "실행 설정" });
}

const settingsWith = (over: Partial<RunnerSettings>): RunnerSettings => ({
  ...DEFAULT_RUNNER_SETTINGS,
  ...over,
});

describe("러너 설정 카드 — 표시", () => {
  it("루트 목록 — 경로·천장 루트 그대로·천장 아래 상대 경로, 상태 「천장 밖」·「루트 없음」", async () => {
    stub({
      view: viewOf({
        settings: settingsWith({
          roots: [
            { id: "src", label: "내 저장소", source: { kind: "path", path: "~/src" } },
            { id: "work", label: "회사", source: { kind: "ceiling", ceilingRootId: "work", relPath: "" } },
            { id: "old", label: "옛것", source: { kind: "ceiling", ceilingRootId: "work", relPath: "a/b" } },
          ],
        }),
        report: {
          version: 3,
          hasCeiling: true,
          roots: [
            { id: "src", status: "outside_ceiling" },
            { id: "work", status: "ok" },
            { id: "old", status: "missing" },
          ],
          clipped: [],
          ceiling: { roots: [{ id: "work", label: "회사 천장" }] },
        },
      }),
    });
    const card = await renderCard();
    const roots = within(card).getByRole("list", { name: "루트" });
    const src = within(roots).getByRole("listitem", { name: "내 저장소" });
    expect(src).toHaveTextContent("~/src");
    expect(src).toHaveTextContent("천장 밖");
    const work = within(roots).getByRole("listitem", { name: "회사" });
    expect(work).toHaveTextContent("천장 루트 그대로");
    expect(work).not.toHaveTextContent("천장 밖");
    const old = within(roots).getByRole("listitem", { name: "옛것" });
    expect(old).toHaveTextContent("회사 천장/a/b");
    expect(old).toHaveTextContent("루트 없음");
  });

  it("천장이 있으면 머리 안내와 천장 값(읽기 전용), 깎인 칸 옆 「천장으로 제한됨」", async () => {
    stub({
      view: viewOf({
        settings: settingsWith({
          programs: {
            claude: { ...DEFAULT_RUNNER_SETTINGS.programs.claude!, maxPermissionMode: "bypassPermissions" },
          },
        }),
        report: {
          version: 3,
          hasCeiling: true,
          roots: [],
          clipped: ["programs.claude.maxPermissionMode"],
          ceiling: { maxConcurrentRuns: 2, programs: { claude: { maxPermissionMode: "acceptEdits" } } },
        },
      }),
    });
    const card = await renderCard();
    expect(card).toHaveTextContent("이 러너는 머신의 보안 천장 안에서만 바뀝니다");
    const ceiling = within(card).getByRole("list", { name: "머신 천장" });
    expect(ceiling).toHaveTextContent("동시 실행 수 2");
    expect(ceiling).toHaveTextContent("Claude Code 권한 상한 acceptEdits");
    const claude = within(card).getByRole("group", { name: "Claude Code" });
    expect(within(claude).getByText("천장으로 제한됨")).toBeInTheDocument();
    // 깎이지 않은 칸에는 없다
    expect(within(card).getAllByText("천장으로 제한됨")).toHaveLength(1);
  });

  it("천장이 없으면 머리 안내가 없다", async () => {
    stub({
      view: viewOf({ report: { version: 3, hasCeiling: false, roots: [], clipped: [], ceiling: null } }),
    });
    const card = await renderCard();
    expect(card).not.toHaveTextContent("보안 천장");
  });

  it("옛 러너(supported false) — 읽기 전용 값과 업데이트 안내", async () => {
    stub({ view: viewOf({ supported: false, version: 0 }) });
    const card = await renderCard();
    expect(card).toHaveTextContent("이 러너 판본은 앱 설정을 받지 않습니다 — 러너를 업데이트하세요");
    expect(within(card).getByLabelText("동시 실행 수")).toBeDisabled();
    expect(within(card).queryByRole("button", { name: "저장" })).toBeNull();
  });

  it("편집 권한이 없으면 읽기 전용", async () => {
    stub();
    const card = await renderCard(false);
    expect(within(card).getByLabelText("동시 실행 수")).toBeDisabled();
    expect(within(card).getByRole("switch", { name: "둘러보기" })).toBeDisabled();
    expect(within(card).queryByRole("button", { name: "저장" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "루트 더하기" })).toBeNull();
  });

  it("앱 MCP all 을 고르면 경고", async () => {
    stub();
    const card = await renderCard();
    expect(card).not.toHaveTextContent("코드를 돌려도 되는 사람");
    await userEvent.selectOptions(within(card).getByLabelText("앱 MCP"), "all");
    expect(card).toHaveTextContent(
      "앱의 러너 주인·admin 을 이 머신에서 코드를 돌려도 되는 사람으로 믿는다는 뜻입니다",
    );
  });
});

describe("러너 설정 카드 — 루트 더하기", () => {
  it("경로 확인이 ok 면 목록에 더하고, 저장은 확인 대화상자를 거친다", async () => {
    const server = stub();
    const card = await renderCard();
    await userEvent.type(within(card).getByLabelText("루트 경로"), "~/code");
    await userEvent.click(within(card).getByRole("button", { name: "루트 더하기" }));
    const roots = within(card).getByRole("list", { name: "루트" });
    expect(await within(roots).findByRole("listitem", { name: "code" })).toHaveTextContent("~/code");
    expect(server.calls.find((c) => c.method === "POST")?.body).toEqual({ path: "~/code" });
    await userEvent.click(within(card).getByRole("button", { name: "저장" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("루트 추가 ~/code");
    expect(server.puts()).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "넓혀서 저장" }));
    await waitFor(() => expect(server.puts()).toHaveLength(1));
    const put = server.puts()[0]!;
    expect(put.baseVersion).toBe(3);
    expect(put.settings.roots).toEqual([
      expect.objectContaining({ label: "code", source: { kind: "path", path: "~/code" } }),
    ]);
  });

  it("경로가 없으면 더하지 않고 사유를 보인다", async () => {
    stub({ check: () => json(200, { ok: false, reason: "missing" }) });
    const card = await renderCard();
    await userEvent.type(within(card).getByLabelText("루트 경로"), "/nope");
    await userEvent.click(within(card).getByRole("button", { name: "루트 더하기" }));
    expect(await within(card).findByText("그 경로가 러너 머신에 없습니다")).toBeInTheDocument();
    expect(within(card).queryByRole("listitem", { name: "nope" })).toBeNull();
  });

  it("offline ceiling runner offers ceiling-root picker", async () => {
    // 꺼진 러너라 report 는 없지만 서버가 저장해 둔 천장 보기에 루트가 있다 — 경로 입력이 아니라 천장 루트 + 상대 경로
    const server = stub({
      view: viewOf({
        connected: false,
        report: null,
        ceiling: { roots: [{ id: "src", label: "내 저장소들" }] },
      }),
    });
    const card = await renderCard();
    expect(within(card).queryByLabelText("루트 경로")).toBeNull();
    expect(within(card).getByLabelText("천장 루트")).toHaveValue("src");
    await userEvent.type(within(card).getByLabelText("상대 경로"), "app");
    await userEvent.click(within(card).getByRole("button", { name: "루트 더하기" }));
    expect(await within(card).findByRole("listitem", { name: "app" })).toBeInTheDocument();
    expect(server.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("러너가 꺼져 있어 확인하지 못하면(ok null) 안내와 함께 더한다", async () => {
    stub({ check: () => json(200, { ok: null }) });
    const card = await renderCard();
    await userEvent.type(within(card).getByLabelText("루트 경로"), "/srv/app");
    await userEvent.click(within(card).getByRole("button", { name: "루트 더하기" }));
    expect(
      await within(card).findByText(
        "러너가 꺼져 있어 확인하지 못했습니다 — 저장하면 다시 붙을 때 확인합니다",
      ),
    ).toBeInTheDocument();
    expect(within(card).getByRole("listitem", { name: "app" })).toBeInTheDocument();
  });
});

describe("러너 설정 카드 — 저장", () => {
  it("권한 상한을 auto 로 올리면 확인 대화상자, 취소하면 보내지 않는다", async () => {
    const server = stub();
    const card = await renderCard();
    await userEvent.selectOptions(within(card).getByLabelText("Claude Code 권한 상한"), "auto");
    await userEvent.click(within(card).getByRole("button", { name: "저장" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Claude Code 권한 상한 auto");
    await userEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(server.puts()).toEqual([]);
  });

  it("작업 디렉터리 밖 접근을 켜면 확인 대화상자", async () => {
    stub();
    const card = await renderCard();
    await userEvent.click(
      within(card).getByRole("switch", { name: "Claude Code 작업 디렉터리 밖 접근 허용" }),
    );
    await userEvent.click(within(card).getByRole("button", { name: "저장" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "Claude Code 작업 디렉터리 밖 접근 허용",
    );
  });

  it("앱 MCP all 저장은 확인 대화상자", async () => {
    stub();
    const card = await renderCard();
    await userEvent.selectOptions(within(card).getByLabelText("앱 MCP"), "all");
    await userEvent.click(within(card).getByRole("button", { name: "저장" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("앱 MCP all");
  });

  it("좁히는 저장(권한 상한을 plan 으로·동시 실행 수)은 대화상자 없이 바로 보내고, 응답 버전을 다음 baseVersion 으로 쓴다", async () => {
    // 서버가 보고를 받아 한 번 더 올린 것처럼 — 응답 버전이 baseVersion + 2
    let next = 10;
    const server = stub({
      put: (body) => {
        next += 2;
        return json(200, viewOf({ version: next, settings: body.settings }));
      },
    });
    const card = await renderCard();
    await userEvent.selectOptions(within(card).getByLabelText("Claude Code 권한 상한"), "plan");
    await userEvent.click(within(card).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(server.puts()).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(server.puts()[0]!.baseVersion).toBe(3);
    expect(server.puts()[0]!.settings.programs.claude?.maxPermissionMode).toBe("plan");
    const runs = within(card).getByLabelText("동시 실행 수");
    await userEvent.clear(runs);
    await userEvent.type(runs, "5");
    await userEvent.click(within(card).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(server.puts()).toHaveLength(2));
    expect(server.puts()[1]!.baseVersion).toBe(12);
    expect(server.puts()[1]!.settings.maxConcurrentRuns).toBe(5);
  });

  it("saved settings refresh runner summary and projects", async () => {
    // 저장한 상한·루트는 다시 붙지 않아도 서버 요약에 든다 — 에이전트 폼의 권한 잠금·프로젝트 루트 라벨이 다시 받게
    stub();
    const qc = createQueryClient(() => {});
    qc.setQueryData(qk.runners(), { runners: [] });
    qc.setQueryData(qk.runnerProjects(ID), { projects: [] });
    const card = await renderCard(true, qc);
    expect(qc.getQueryState(qk.runners())?.isInvalidated).toBe(false);
    await userEvent.selectOptions(within(card).getByLabelText("Claude Code 권한 상한"), "plan");
    await userEvent.click(within(card).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(qc.getQueryState(qk.runners())?.isInvalidated).toBe(true));
    expect(qc.getQueryState(qk.runnerProjects(ID))?.isInvalidated).toBe(true);
  });

  it("바뀐 것이 없으면 저장 단추가 잠긴다", async () => {
    stub();
    const card = await renderCard();
    expect(within(card).getByRole("button", { name: "저장" })).toBeDisabled();
  });

  it("409(다른 곳에서 바뀜)면 다시 불러오기 안내 — 누르면 새 값으로 돌아간다", async () => {
    const server = stub({
      put: () => apiErr(409, "CONFLICT", "settings changed", { version: 4 }),
    });
    const card = await renderCard();
    await userEvent.selectOptions(within(card).getByLabelText("Claude Code 권한 상한"), "plan");
    await userEvent.click(within(card).getByRole("button", { name: "저장" }));
    const alert = await within(card).findByRole("alert");
    expect(alert).toHaveTextContent("다른 곳에서 설정이 바뀌었습니다");
    server.setView(viewOf({ version: 4, settings: settingsWith({ maxConcurrentRuns: 7 }) }));
    await userEvent.click(within(alert).getByRole("button", { name: "다시 불러오기" }));
    await waitFor(() => expect(within(card).getByLabelText("동시 실행 수")).toHaveValue("7"));
    expect(within(card).getByLabelText("Claude Code 권한 상한")).toHaveValue("default");
    expect(within(card).queryByRole("alert")).toBeNull();
  });
});
