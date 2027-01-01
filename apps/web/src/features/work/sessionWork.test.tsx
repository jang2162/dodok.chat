import type { Approval, Conversation, RunState } from "@dodok/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useApprovalStore } from "@/features/approvals/approvalStore";
import { useRunStore } from "@/features/runs/runStore";
import { stubEditorDom } from "../../../test/domStubs";
import { AGENT, approval, CH, runState, uid } from "../../../test/fixtures";
import { agentOf } from "../../../test/settingsServer";
import { channelOf, conversationOf, json, ME, renderRoute, shellGet } from "../../../test/shellApi";
import { useWorkStore } from "./store";

// 세션 목록의 줄 — 어느 세션이 답을 기다리고 어느 세션이 일하는 중인지. 있는지 없는지는 서버가 보낸 채널의 값을 따른다

const [HERE, WAITING, PLAIN, CHILD] = [uid(5_001), uid(5_002), uid(5_003), uid(5_101)];
const conv = (id: string, title: string, over: Partial<Conversation> = {}) =>
  conversationOf(CH, { id, title, ...over });
const child = conv(CHILD, "조사 맡김", {
  subsession: {
    parentConversationId: WAITING,
    originMessageId: uid(9_001),
    depth: 1,
    brief: "맡김",
    state: "open",
    agentIds: [AGENT],
  },
});
const DEV = agentOf(AGENT, "dev", { name: "개발" });

function stub(rows: Conversation[]) {
  const gets: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input), "http://x");
      const path = url.pathname.replace("/api/v1/orgs/default", "");
      gets.push(path);
      if (path === "/api/v1/auth/me") return json(200, ME);
      if (path === "/agents") return json(200, { agents: [DEV] });
      if (path === `/channels/${CH}`) return json(200, { channel: channelOf(CH) });
      if (path === `/channels/${CH}/conversations`)
        return json(200, {
          conversations: rows.filter(
            (c) => (c.subsession?.parentConversationId ?? null) === url.searchParams.get("parentId"),
          ),
        });
      const one = rows.find((c) => path === `/conversations/${c.id}`);
      if (one) return json(200, { conversation: one });
      return shellGet(input, init) ?? json(404, { code: "NOT_FOUND", message: path });
    }),
  );
  return { gets };
}
const channelWork = (agentIds: string[], needsReply: boolean) =>
  act(() => useWorkStore.getState().applySnapshot([{ channelId: CH, agentIds, needsReply }]));
const ask = (over: Partial<Approval> = {}) =>
  act(() => useApprovalStore.getState().apply(approval({ conversationId: WAITING, ...over })));
const run = (over: Partial<RunState> = {}) =>
  act(() => useRunStore.getState().applyState(runState({ conversationId: WAITING, ...over })));
const row = async (name: RegExp) =>
  within(await screen.findByRole("navigation", { name: "세션 목록" })).findByRole("link", { name });

let restore: () => void;
const resetAll = () => {
  useWorkStore.getState().reset();
  useApprovalStore.getState().reset();
  useRunStore.getState().reset();
};
beforeEach(() => {
  restore = stubEditorDom();
  resetAll();
});
afterEach(() => {
  restore();
  act(resetAll);
  vi.unstubAllGlobals();
});

it("답을 기다리는 세션의 줄에만 「답 필요」가 시각 대신 보이고, 답하면 사라진다", async () => {
  stub([conv(HERE, "보던 것"), conv(WAITING, "선물하기 화면"), conv(PLAIN, "그 밖")]);
  renderRoute(`/c/${CH}/s/${HERE}`);
  await row(/^선물하기 화면/);
  ask();
  // 내가 답할 수 있는 것인지는 서버가 정한다 — 채널의 값이 오기 전에는 보이지 않는다
  expect(await row(/^선물하기 화면/)).not.toHaveAccessibleName(/답 필요/);
  channelWork([AGENT], true);
  const waiting = await row(/^선물하기 화면\s*\(답 필요\)$/);
  expect(waiting.querySelector("time")).toBeNull();
  for (const name of [/^보던 것/, /^그 밖/]) {
    expect(await row(name)).not.toHaveAccessibleName(/답 필요/);
    expect((await row(name)).querySelector("time")).not.toBeNull();
  }
  ask({ status: "allowed", decision: "allow-once" });
  await waitFor(() => expect(waiting).not.toHaveAccessibleName(/답 필요/));
});

it("일하는 중인 세션의 줄에만 누가 일하는지 읽히고, 끝나면 사라진다", async () => {
  stub([conv(HERE, "보던 것"), conv(WAITING, "재고 조사")]);
  renderRoute(`/c/${CH}/s/${HERE}`);
  await row(/^재고 조사/);
  run({ status: "streaming" });
  channelWork([AGENT], false);
  const working = await row(/^재고 조사\s*\(@dev 작업 중\)/);
  expect(working.querySelector("time")).not.toBeNull();
  expect(await row(/^보던 것/)).not.toHaveAccessibleName(/작업 중/);
  run({ status: "done" });
  await waitFor(() => expect(working).not.toHaveAccessibleName(/작업 중/));
});

it("접힌 세션은 서브세션의 것을 모아 보이고, 펼치면 서브세션의 줄에 보인다", async () => {
  const server = stub([conv(HERE, "보던 것"), conv(WAITING, "본 세션", { subsessionCount: 1 }), child]);
  renderRoute(`/c/${CH}/s/${HERE}`);
  await row(/^본 세션/);
  ask({ conversationId: CHILD });
  channelWork([AGENT], true);
  await row(/^본 세션\s*\(답 필요\)$/);
  await userEvent.click(screen.getByRole("button", { name: "‘본 세션’의 서브세션 1개" }));
  await row(/조사 맡김\s*\(답 필요\)$/);
  expect(await row(/^본 세션/)).not.toHaveAccessibleName(/답 필요/);
  // 본 세션을 찾으려고 받는 것은 목록에 없는 세션 하나뿐이다
  expect(server.gets.filter((p) => p === `/conversations/${CHILD}`)).toHaveLength(1);
  expect(server.gets).not.toContain(`/conversations/${PLAIN}`);
});
