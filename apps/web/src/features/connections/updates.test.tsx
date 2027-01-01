import type { ConnectionsResponse, ConnectionUpdate, UpdateRef } from "@dodok/shared";
import { gatewayCommands } from "@dodok/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json } from "../../../test/runnersServer";
import {
  gatewayDetailPath,
  GATEWAY_ID,
  OWNER as SHELL_OWNER,
  renderConnection,
  statusOf,
  stubSetupServer,
  tokenId,
} from "../../../test/setupServer";
import { groupUpdates, updateKey, useUpdateBatch } from "./updates";

// 업데이트 한꺼번에(작은 개선 셋 스펙 2장) — 무엇이 왜인지는 서버가 정하고 화면은 그대로 그린다

const OWNER = { ...SHELL_OWNER, user: { ...SHELL_OWNER.user, id: tokenId(90) } };
const ME = { id: OWNER.user.id, name: "나" };
const MIA = { id: tokenId(99), name: "미아" };
const PATH = "/settings/connection/updates";
const URL_ = "/api/v1/orgs/default/updates";
const AT = "2026-12-29T00:00:00.000Z";

const item = (n: number, over: Partial<ConnectionUpdate> = {}): ConnectionUpdate => ({
  kind: "runner",
  id: tokenId(n),
  name: `러너${n}`,
  owner: ME,
  version: "0.21.0",
  latest: "0.22.0",
  state: "ready",
  activeRuns: 0,
  backgroundTasks: 0,
  queued: null,
  update: null,
  ...over,
});
const queued = (waiting: NonNullable<ConnectionUpdate["queued"]>["waiting"], pausing = false) => ({
  requestedAt: AT,
  waiting,
  pausing,
});
const updating = {
  state: "updating" as const,
  targetVersion: "0.22.0",
  startedAt: AT,
  deadline: "2999-01-01T00:00:00.000Z",
};
const listOf = (owner: { id: string; name: string } | null): ConnectionsResponse => ({
  gateways: [],
  runners: [{ id: tokenId(1), label: "러너1", connected: true, revoked: false, owner }],
  projects: [],
});

let items: ConnectionUpdate[] = [];
/** 보낸 뒤 서버의 목록 */
let afterPost: ConnectionUpdate[] | undefined;
const sent: Array<[string, string, unknown]> = [];
function open(
  over: { me?: typeof OWNER; path?: string; connections?: ConnectionsResponse; refuse?: UpdateRef } = {},
) {
  const server = stubSetupServer({
    connections: over.connections ?? listOf(ME),
    ...(over.me === undefined ? {} : { me: over.me }),
    updates: (method, url, body) => {
      if (method === "GET") return json(200, { latest: { runner: "0.22.0", plugin: "0.5.1" }, items });
      sent.push([method, url.slice(URL_.length), body]);
      if (method === "POST" && url === URL_) {
        items = afterPost ?? items;
        return json(202, {
          refused: over.refuse ? [{ ...over.refuse, message: "이미 최신 버전입니다" }] : [],
        });
      }
      return new Response(null, { status: 204 });
    },
  });
  renderConnection(over.me ?? OWNER, undefined, over.path ?? PATH);
  return server;
}
const card = (name: string) => screen.findByRole("region", { name });
const rowOf = async (name: string) => (await screen.findByText(name)).closest("li")!;

beforeEach(() => {
  items = [];
  afterPost = undefined;
  sent.length = 0;
  useUpdateBatch.getState().clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("업데이트 화면", () => {
  it("처음에는 내 연결만 골라 두고, 고른 것만 보낸다", async () => {
    items = [item(1), item(2, { owner: MIA }), item(3, { activeRuns: 2, backgroundTasks: 1 })];
    open();
    const box = await card("업데이트 가능");
    expect(within(box).getByRole("checkbox", { name: "러너1" })).toBeChecked();
    expect(within(box).getByRole("checkbox", { name: "러너2" })).not.toBeChecked();
    expect(box).toHaveTextContent("소유자 미아");
    expect(await rowOf("러너3")).toHaveTextContent(
      "실행 2개가 끝나면 시작합니다. 백그라운드 작업 1개가 종료됩니다.",
    );
    await userEvent.click(within(box).getByRole("checkbox", { name: "러너3" }));
    await userEvent.click(within(box).getByRole("checkbox", { name: "러너2" }));
    await userEvent.click(screen.getByRole("button", { name: "2개 업데이트" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual(["POST", "", { items: [1, 2].map((n) => ({ kind: "runner", id: tokenId(n) })) }]);
  });

  it("고른 것이 없으면 누를 수 없고, 서버가 거절한 것은 이름과 까닭을 보인다", async () => {
    items = [item(1)];
    open({ refuse: { kind: "runner", id: tokenId(1) } });
    await userEvent.click(await screen.findByRole("button", { name: "1개 업데이트" }));
    expect(
      await screen.findByText(/‘러너1’을 업데이트하지 못했습니다. 이미 최신 버전입니다/),
    ).toBeInTheDocument();
    await userEvent.click(within(await card("업데이트 가능")).getByRole("checkbox", { name: "러너1" }));
    expect(screen.getByRole("button", { name: "0개 업데이트" })).toBeDisabled();
  });

  it("Gateway — 기다리는 동안 얼마나 걸리는지, 상한이 지나면 켜는 명령부터, 실패하면 기록을 보인다", async () => {
    const commands = gatewayCommands({ install: { owner: null }, version: "0.8.0", origin: "https://x" });
    const gateway = { kind: "gateway" as const, latest: "0.8.0", commands };
    const startedAt = new Date(Date.now() - 4 * 60_000).toISOString();
    items = [
      item(1, { ...gateway, state: "offline", version: "0.7.0", update: { ...updating, startedAt } }),
      item(2, { ...gateway, state: "offline", version: null, update: { state: "timeout", at: AT } }),
      item(3, { ...gateway, update: { state: "failed", message: "실패", detail: "자세한 기록", at: AT } }),
    ];
    open();
    expect(await rowOf("러너1")).toHaveTextContent(/연결이 끊깁니다. 4분 지났습니다.*10분까지/);
    expect(await rowOf("러너1")).toHaveTextContent("0.7.0 → 0.8.0");
    expect(await rowOf("러너2")).toHaveTextContent(
      /openclaw gateway start.*끊지 말고 기다리세요.*그래도 안 되면.*plugins install.*끊지 말고 기다리세요/,
    );
    expect(within(await rowOf("러너3")).getByText("자세한 기록")).not.toBeVisible();
    expect(await rowOf("러너3")).toHaveTextContent(/직접 설치하려면:.*plugins install.*끊지 말고 기다리세요/);
  });

  it("진행 — 끊겨 있어도 업데이트 중인 줄이 남고, 기다리는 까닭과 실패를 보이고, 취소와 다시 시도를 한다", async () => {
    items = [
      item(1, { state: "offline", version: null, update: updating }),
      item(2, { activeRuns: 1, queued: queued("runs", true) }),
      item(3, { queued: queued("turn") }),
      item(4, { update: { state: "failed", message: "디스크 공간이 부족합니다", at: AT } }),
      item(5, { state: "offline", version: null, update: { state: "timeout", at: AT } }),
    ];
    open();
    expect(await rowOf("러너1")).toHaveTextContent("업데이트 중");
    expect(await rowOf("러너2")).toHaveTextContent(
      "실행 1개가 끝나면 시작합니다. 그동안 새 실행은 기다립니다",
    );
    expect(await rowOf("러너3")).toHaveTextContent("다른 업데이트가 끝나면 시작합니다");
    expect(await rowOf("러너4")).toHaveTextContent("업데이트하지 못했습니다. 디스크 공간이 부족합니다");
    expect(await rowOf("러너5")).toHaveTextContent("응답이 없습니다");
    expect(await rowOf("러너5")).toHaveTextContent("npm i -g @dodok/runner@latest");
    expect(screen.queryByText(/버전을 확인할 수 없는/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "러너2 취소" }));
    await waitFor(() => expect(sent).toEqual([["DELETE", `/runner/${tokenId(2)}`, undefined]]));
    await waitFor(() => expect(screen.getByRole("button", { name: "러너4 다시 시도" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "러너4 다시 시도" }));
    await waitFor(() => expect(sent.at(-1)?.[2]).toEqual({ items: [{ kind: "runner", id: tokenId(4) }] }));
    await waitFor(() => expect(screen.getByRole("button", { name: "대기 모두 취소" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "대기 모두 취소" }));
    await waitFor(() =>
      expect(sent.slice(-2).map(([m, u]) => [m, u])).toEqual(
        [2, 3].map((n) => ["DELETE", `/runner/${tokenId(n)}`]),
      ),
    );
  });

  it("응답이 없어 멈추면 알리고, 「나머지 계속」 은 멈춘 것만 보낸다", async () => {
    items = [
      item(1, { state: "offline", version: null, update: { state: "timeout", at: AT } }),
      item(2, { queued: queued("halted") }),
    ];
    open();
    expect(await screen.findByText(/나머지 1개를 멈췄습니다/)).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: /^업데이트 멈춤, 2개 중 0개 완료$/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "나머지 계속" }));
    await waitFor(() =>
      expect(sent).toEqual([["POST", "/resume", { items: [{ kind: "runner", id: tokenId(2) }] }]]),
    );
  });

  it("직접 해야 하는 것 — 갈래마다 까닭과 그 연결의 명령. 막힌 것과 버전을 모르는 플러그인은 명령이 없다", async () => {
    const commands = gatewayCommands({ install: { owner: null }, version: "0.5.1", origin: "https://x" });
    const plugin = {
      kind: "gateway" as const,
      latest: "0.5.1",
      version: "0.5.0",
      state: "manual" as const,
      commands,
    };
    items = [
      item(1, { state: "manual", reason: "off" }),
      item(2, { ...plugin, name: "집", reason: "unsupported" }),
      item(3, { ...plugin, name: "회의실", reason: "blocked", reasonText: "Gateway를 업데이트하세요." }),
      item(4, {
        ...plugin,
        name: "옛집",
        reason: "unsupported",
        latest: null,
        commands: { ...commands, update: null },
      }),
      item(5, { state: "offline", version: null }),
      item(6, { ...plugin, name: "앱", reason: "app" }),
      item(7, { ...plugin, name: "상자", reason: "container" }),
    ];
    open();
    expect(await rowOf("앱")).toHaveTextContent(
      /앱이 백그라운드 서비스 없이.*plugins install.*앱이 Gateway를 다시 시작합니다/,
    );
    expect(await rowOf("상자")).toHaveTextContent(/컨테이너 안에서.*컨테이너를 다시 시작하세요/);
    expect(await rowOf("러너1")).toHaveTextContent("원격 업데이트가 꺼져 있습니다");
    expect(await rowOf("러너1")).toHaveTextContent("npm i -g @dodok/runner@latest");
    expect(await rowOf("집")).toHaveTextContent("이 버전은 앱에서 업데이트할 수 없습니다");
    expect(await rowOf("집")).toHaveTextContent("npm:@dodok/openclaw-plugin@0.5.1");
    expect(await rowOf("회의실")).toHaveTextContent("Gateway를 업데이트하세요.");
    expect(within(await rowOf("회의실")).queryByRole("button")).toBeNull();
    expect(await rowOf("옛집")).toHaveTextContent("새 토큰 발급");
    expect(within(await rowOf("옛집")).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText(/버전을 확인할 수 없는 연결: 러너5/)).toBeInTheDocument();
  });

  it("끝난 것은 이 화면에서 시작했으면 「완료」 로 남는다", async () => {
    const a = item(1);
    const b = item(2, { queued: queued("turn") });
    expect(groupUpdates([b], [a, b])).toMatchObject({ done: [a], progress: [b] });
    // 그사이 폐기했거나 꺼 둔 것은 끝난 것이 아니다
    expect(groupUpdates([b], [a, b], () => false).done).toEqual([]);
    items = [item(1)];
    open();
    afterPost = [item(2, { queued: queued("turn") })];
    await userEvent.click(await screen.findByRole("button", { name: "1개 업데이트" }));
    await waitFor(() => expect(useUpdateBatch.getState().items.map(updateKey)).toEqual([updateKey(a)]));
    await waitFor(async () => expect(await rowOf("러너1")).toHaveTextContent("완료"));
    expect(await screen.findByRole("link", { name: /^업데이트 중, 2개 중 1개 완료$/ })).toBeInTheDocument();
  });
});

describe("연결 목록의 「업데이트」 줄", () => {
  const member = { ...OWNER, role: "member" };

  it("할 것이 있으면 수가 붙고, 없으면 이름만 있다", async () => {
    items = [
      item(1),
      item(2, { state: "manual", reason: "off" }),
      item(3, { state: "offline", version: null }),
    ];
    open({ path: "/settings/connection" });
    expect(await screen.findByRole("link", { name: /^업데이트 ?\(2개\)$/ })).toHaveAttribute("href", PATH);
    cleanup();
    vi.unstubAllGlobals();
    items = [item(3, { state: "offline", version: null })];
    const server = open({ path: "/settings/connection" });
    await waitFor(() => expect(server.count("GET", URL_)).toBeGreaterThan(0));
    expect(screen.getByRole("link", { name: "업데이트" })).toHaveAttribute("href", PATH);
  });

  it("관리하는 연결이 없는 멤버는 부르지도 않는다. 자기 연결이 있으면 부른다", async () => {
    items = [item(1)];
    const none = open({ me: member, path: "/settings/connection", connections: listOf(MIA) });
    await screen.findAllByText("러너1");
    expect(none.count("GET", URL_)).toBe(0);
    expect(none.count("GET", "/api/v1/orgs/default/setup/status")).toBe(0);
    expect(none.count("GET", "/api/v1/orgs/default/runners")).toBe(0);
    expect(screen.queryByRole("link", { name: /^업데이트/ })).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    const own = open({ me: member, path: "/settings/connection" });
    expect(await screen.findByRole("link", { name: /^업데이트 ?\(1개\)$/ })).toBeInTheDocument();
    expect(own.count("GET", "/api/v1/orgs/default/runners")).toBe(0);
  });
});

describe("Gateway 상세의 대기", () => {
  it("왜 기다리는지와 「취소」", async () => {
    items = [item(1, { kind: "gateway", id: GATEWAY_ID, activeRuns: 3, queued: queued("runs") })];
    stubSetupServer({
      status: statusOf({ plugin: { remoteUpdate: "on" }, pluginMatches: false }),
      updates: (method, url) => {
        if (method === "GET") return json(200, { latest: { runner: null, plugin: null }, items });
        sent.push([method, url.slice(URL_.length), undefined]);
        return new Response(null, { status: 204 });
      },
    });
    renderConnection(OWNER, undefined, gatewayDetailPath());
    const box = await screen.findByRole("group", { name: "플러그인 업데이트" });
    expect(await within(box).findByText("실행 3개가 끝나면 시작합니다")).toBeInTheDocument();
    await userEvent.click(within(box).getByRole("button", { name: "취소" }));
    await waitFor(() => expect(sent).toEqual([["DELETE", `/gateway/${GATEWAY_ID}`, undefined]]));
  });
});
