import type { Agent, ChannelMember } from "@dodok/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushEditorFrames } from "../../../test/composerHarness";
import { stubEditorDom } from "../../../test/domStubs";
import { CH, uid } from "../../../test/fixtures";
import { agentOf } from "../../../test/settingsServer";
import { channelOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";

// 새 세션 창의 빈 자리 — 부를 수 있는 에이전트만 보이고, 누르면 그대로 쓰기 시작할 수 있다

const DEV = agentOf(uid(301), "dev", { name: "개발" });
const FIN = agentOf(uid(302), "fin", { name: "회계" });
const OFF = agentOf(uid(303), "off", { name: "꺼진 것", enabled: false });
const AWAY = agentOf(uid(304), "away", { name: "다른 채널" });
const memberOf = (agent: Agent, n: number): ChannelMember => ({
  id: uid(8_000 + n),
  channelId: CH,
  memberType: "agent",
  memberId: agent.id,
  role: "member",
  autoRespond: false,
  aliases: [],
  joinedAt: "2027-01-01T00:00:00.000Z",
});

function serve(here: Agent[], { archived = false } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = String(input).replace("/api/v1/orgs/default", "");
      if (path === "/api/v1/auth/me") return json(200, ME);
      if (path === "/agents") return json(200, { agents: [DEV, FIN, OFF, AWAY] });
      if (path === `/channels/${CH}`)
        return json(200, {
          channel: channelOf(CH, archived ? { archivedAt: "2027-01-02T00:00:00.000Z" } : {}),
        });
      if (path === `/channels/${CH}/members`) return json(200, { members: here.map(memberOf) });
      return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: path });
    }),
  );
}

let restore: () => void;
beforeEach(() => {
  restore = stubEditorDom();
});
afterEach(async () => {
  await flushEditorFrames();
  restore();
  vi.unstubAllGlobals();
});

it("이 채널에서 켜져 있는 에이전트만 보이고, 누르면 작성기에 멘션이 들어간다", async () => {
  serve([DEV, FIN, OFF]);
  renderRoute(`/c/${CH}/s/new`);
  const guide = await screen.findByTestId("new-session-guide");
  expect(
    within(guide)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["개개발@dev", "회회계@fin"]);
  await userEvent.click(within(guide).getByRole("button", { name: /회계/ }));
  const box = screen.getByRole("textbox", { name: "메시지 입력" });
  await waitFor(() => expect(box).toHaveTextContent("@fin"));
  expect(box).not.toHaveTextContent("@dev");
});

it("에이전트가 없는 채널은 비었다고만 한다 — 고를 것이 없는 안내를 두지 않는다", async () => {
  serve([]);
  renderRoute(`/c/${CH}/s/new`);
  expect(await screen.findByText("메시지가 없습니다")).toBeInTheDocument();
  expect(screen.queryByTestId("new-session-guide")).toBeNull();
});

it("글을 쓸 수 없는 보관한 채널에서는 부르라고 하지 않는다", async () => {
  serve([DEV], { archived: true });
  renderRoute(`/c/${CH}/s/new`);
  expect(await screen.findByText("메시지가 없습니다")).toBeInTheDocument();
  expect(screen.queryByTestId("new-session-guide")).toBeNull();
});
