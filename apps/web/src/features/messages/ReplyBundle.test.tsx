import { type Agent, type Approval, type Message, StoredComponentsV1 } from "@dodok/shared";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShallow } from "zustand/react/shallow";
import { qk } from "@/api/queries";
import { selectChannelApprovals, useApprovalStore } from "@/features/approvals/approvalStore";
import { placeApprovals } from "@/features/approvals/placeApprovals";
import { setChannelSeq } from "@/realtime/timelineCache";
import { useWireStatus } from "@/realtime/wire";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { requestJump, useJumpStore } from "./jumpTarget";
import { MessageList } from "./MessageList";
import { emptyTimeline } from "./timeline";
import { AGENT, APPROVAL, approval, CH, msg, uid } from "../../../test/fixtures";
import { authorsClient, DEV, renderWithClient } from "../../../test/messages";
import { stubScrollLayout } from "../../../test/scrollLayout";
import { useBundleExpansion } from "./bundleExpansion";
import { type Bundle, type BundleRun, computeBundles } from "./bundles";
import { ReplyBundle } from "./ReplyBundle";

// 소켓은 테스트가 쥔 가짜 — WireProvider 의 나머지는 원본(승인 카드의 결정 단추가 쓴다)
const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));
// 본문 렌더러는 원본 그대로, 한 텍스트에서만 던진다
const BOOM = "깨지는 글";
vi.mock("./MessageBody", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageBody")>();
  return {
    ...actual,
    MessageBody: (props: Parameters<typeof actual.MessageBody>[0]) => {
      if (props.bodyMd === BOOM) throw new Error("render boom");
      return <actual.MessageBody {...props} />;
    },
  };
});

const FIN = uid(12);
const FIN_AGENT: Agent = { ...DEV, id: FIN, handle: "fin", name: "Fin", providerAgentId: "fin" };
const [RA, RB] = [uid(301), uid(302)];
const root = msg(1, { bodyMd: "@dev @fin 봐줘" });
const R = root.id;
const reply = (seq: number, agentId: string, runId: string, over: Partial<Message> = {}) =>
  msg(seq, {
    authorType: "agent",
    authorId: agentId,
    runId,
    runRoot: { runId, agentId, rootMessageId: R, triggerMessageId: R },
    ...over,
  });
const CARD = StoredComponentsV1.parse({
  id: "cmp_1",
  blocks: [{ type: "actions", items: [{ type: "button", id: "ok", label: "확인" }] }],
});
const future = new Date(Date.now() + 3_600_000).toISOString();

/** 목록이 하듯 승인의 자리를 정해 묶음 줄에 넘긴다 — 카드 안은 스토어를 보므로 스토어에도 넣는다 */
const lanesOf = (bundles: ReadonlyMap<string, Bundle>, approvals: Approval[]) =>
  placeApprovals({ approvals, messages: [], bubbleRunIds: [], bundles }).byLane;
const apply = (...approvals: Approval[]) =>
  act(() => {
    for (const a of approvals) useApprovalStore.getState().apply(a);
  });
/** 만료 시계에 걸리지 않게 지금부터 한 시간 */
const waiting = (over: Partial<Approval>) => approval({ expiresAt: future, ...over });
const allowed = (a: Approval): Approval => ({
  ...a,
  status: "allowed",
  decision: "allow-once",
  decidedAt: new Date().toISOString(),
});
const cards = () => screen.queryAllByRole("group", { name: /^승인 요청/ });
/** `LaneBody` — 높이 상한(`max-h-96`)을 쥔 상자 */
const bodyOf = (el: HTMLElement) => el.closest<HTMLElement>('[data-slot="lane-body"]');

function draw(items: Message[], runs: BundleRun[] = []) {
  const bundle = computeBundles(items, runs).get(R);
  if (!bundle) throw new Error("묶음이 없다");
  const byId = new Map(items.map((m) => [m.id, m]));
  const qc = authorsClient([DEV, FIN_AGENT]);
  const view = renderWithClient(<ReplyBundle channelId={CH} bundle={bundle} messagesById={byId} />, qc);
  const redraw = (next: Message[], nextRuns: BundleRun[] = runs) => {
    const b = computeBundles(next, nextRuns).get(R);
    if (!b) throw new Error("묶음이 없다");
    view.rerender(
      <ReplyBundle channelId={CH} bundle={b} messagesById={new Map(next.map((m) => [m.id, m]))} />,
    );
  };
  return { ...view, redraw };
}
/** 줄 단추 — 이름은 「@핸들 …」로 시작한다(릴레이 줄의 「@dev → @fin」 에 걸리지 않게 앞에서 맞춘다) */
const lane = (handle: string) => screen.getByRole("button", { name: new RegExp(`^@${handle} `) });

let fake: FakeSocket;
beforeEach(() => {
  useBundleExpansion.getState().reset();
  useApprovalStore.getState().reset();
  fake = createFakeSocket();
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
});
afterEach(() => {
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

describe("ReplyBundle", () => {
  it("묶음은 이름 있는 group — 「@dev·@fin 답」", () => {
    draw([root, reply(2, AGENT, RA), reply(3, FIN, RB)]);
    expect(screen.getByRole("group", { name: "@dev·@fin 답" })).toBeInTheDocument();
  });

  it("줄은 접혀 있고 누르면 그 답을 펼친다", async () => {
    draw([root, reply(2, AGENT, RA, { bodyMd: "dev 의 답\n둘째 줄" }), reply(3, FIN, RB)]);
    const dev = lane("dev");
    expect(dev).toHaveAttribute("aria-expanded", "false");
    // 접힌 줄은 첫 줄 미리보기만
    expect(dev).toHaveTextContent("dev 의 답");
    expect(screen.queryByText("둘째 줄")).toBeNull();
    await userEvent.click(dev);
    expect(lane("dev")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/둘째 줄/)).toBeInTheDocument();
  });

  it("접힌 줄의 첫 답이 지운 글이면 미리보기는 「삭제된 메시지입니다」", () => {
    draw([
      root,
      reply(2, AGENT, RA, { bodyMd: "", deletedAt: "2027-01-15T09:00:00.000Z" }),
      reply(3, FIN, RB),
    ]);
    expect(lane("dev")).toHaveTextContent("삭제된 메시지입니다");
  });

  it("누를 수 있는 카드가 든 줄은 펼친 채, 소비된 카드면 접힘", () => {
    const live = reply(2, AGENT, RA, {
      components: CARD,
      componentState: { expiresAt: future, consumed: [] },
    });
    const used = reply(3, FIN, RB, {
      components: CARD,
      componentState: { expiresAt: future, consumed: ["ok"] },
    });
    draw([root, live, used]);
    expect(lane("dev")).toHaveAttribute("aria-expanded", "true");
    expect(lane("fin")).toHaveAttribute("aria-expanded", "false");
  });

  it("보고 있는 동안 카드가 만료되면 접힌 기본으로 돌아간다", async () => {
    const soon = new Date(Date.now() + 300).toISOString();
    const live = reply(2, AGENT, RA, { components: CARD, componentState: { expiresAt: soon, consumed: [] } });
    draw([root, live, reply(3, FIN, RB)]);
    expect(lane("dev")).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(lane("dev")).toHaveAttribute("aria-expanded", "false"), { timeout: 2_000 });
  });

  it("만료된 카드는 펼치지 않는다", () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const expired = reply(2, AGENT, RA, {
      components: CARD,
      componentState: { expiresAt: past, consumed: [] },
    });
    draw([root, expired, reply(3, FIN, RB)]);
    expect(lane("dev")).toHaveAttribute("aria-expanded", "false");
  });

  it("진행 중 줄은 상태 문구", () => {
    draw([root, reply(2, AGENT, RA)], [{ runId: RB, agentId: FIN, rootMessageId: R, status: "tool" }]);
    expect(lane("fin")).toHaveTextContent("도구 사용 중");
  });

  it("error 런은 「실패」, aborted 는 「중지됨」", () => {
    draw(
      [root],
      [
        { runId: RA, agentId: AGENT, rootMessageId: R, status: "error" },
        { runId: RB, agentId: FIN, rootMessageId: R, status: "aborted" },
      ],
    );
    expect(lane("dev")).toHaveTextContent("실패");
    expect(lane("fin")).toHaveTextContent("중지됨");
  });

  it("queued 줄은 「대기」", () => {
    draw([root, reply(2, AGENT, RA)], [{ runId: RB, agentId: FIN, rootMessageId: R, status: "queued" }]);
    expect(lane("fin")).toHaveTextContent("대기");
    expect(lane("fin")).toHaveAccessibleName(/대기/);
  });

  it("줄의 런이 끝났어도 줄 안 위임이 모으는 중이면 머리에 「아래 일 기다리는 중」(waitingBelow)", () => {
    const delegation = {
      status: "gathering" as const,
      total: 2,
      finished: 0,
      deadline: "2027-01-15T09:00:00.000Z",
    };
    const { redraw } = draw([root, reply(2, AGENT, RA, { delegation }), reply(3, FIN, RB)]);
    expect(lane("dev")).toHaveTextContent("아래 일 기다리는 중");
    expect(lane("dev")).toHaveAccessibleName(/아래 일 기다리는 중/);
    expect(lane("fin")).not.toHaveTextContent("아래 일 기다리는 중");
    redraw([root, reply(2, AGENT, RA, { delegation: { ...delegation, status: "done" } }), reply(3, FIN, RB)]);
    expect(lane("dev")).not.toHaveTextContent("아래 일 기다리는 중");
    expect(screen.getAllByLabelText("완료")).toHaveLength(2);
  });

  it("에이전트 글이 부른 줄은 「@dev → @fin」, 사람 글이 부른 줄은 화살표 없음", () => {
    // 묶음 루트가 dev 의 글(부른 글 기준 2026-11-26) — 그 글이 부른 줄마다 부른 쪽을 적는다
    const agentRoot = msg(1, { authorType: "agent", authorId: AGENT, runId: uid(300), bodyMd: "@fin @dev" });
    const first = draw([agentRoot, reply(2, FIN, RB), reply(3, AGENT, RA)]);
    expect(lane("fin")).toHaveTextContent("@dev → @fin");
    first.unmount();
    draw([root, reply(2, AGENT, RA), reply(3, FIN, RB)]);
    expect(lane("dev")).not.toHaveTextContent("→");
    expect(lane("fin")).not.toHaveTextContent("→");
  });

  it("사람이 접은 줄은 카드가 있어도 다시 펼치지 않는다", async () => {
    const live = reply(2, AGENT, RA, {
      components: CARD,
      componentState: { expiresAt: future, consumed: [] },
    });
    const { redraw } = draw([root, live, reply(3, FIN, RB)]);
    await userEvent.click(lane("dev"));
    expect(lane("dev")).toHaveAttribute("aria-expanded", "false");
    // 같은 메시지가 새로 와도(갱신) 그대로
    redraw([root, { ...live, bodyMd: "고친 답" }, reply(3, FIN, RB)]);
    expect(lane("dev")).toHaveAttribute("aria-expanded", "false");
  });
});

describe("ReplyBundle — 스레드 답글의 묶음(부른 글 기준 설계 2026-11-26 덧붙임: 메인에서도 그 자리에서 펼침)", () => {
  const TROOT = msg(1, { bodyMd: "스레드 루트" });
  const ALSO = msg(5, { threadRootId: TROOT.id, alsoInChannel: true, bodyMd: "@dev @fin 봐줘" });
  const runOn = (runId: string, agentId: string, status: BundleRun["status"] = "streaming"): BundleRun => ({
    runId,
    agentId,
    rootMessageId: ALSO.id,
    triggerMessageId: ALSO.id,
    status,
  });
  const devAnswer = msg(6, {
    authorType: "agent",
    authorId: AGENT,
    runId: RA,
    threadRootId: TROOT.id,
    bodyMd: "dev 의 스레드 답\n둘째 줄",
  });
  /** 메인이 받은 스레드 타임라인까지 합친 items 로 그린다 — `inThread` 면 스레드 패널의 묶음 */
  function drawThread(inThread = false) {
    const items = [TROOT, ALSO, devAnswer];
    const bundle = computeBundles(items, [runOn(RA, AGENT, "done"), runOn(RB, FIN)]).get(ALSO.id);
    if (!bundle) throw new Error("묶음이 없다");
    const qc = authorsClient([DEV, FIN_AGENT]);
    return renderWithClient(
      <ReplyBundle
        channelId={CH}
        bundle={bundle}
        messagesById={new Map(items.map((m) => [m.id, m]))}
        inThread={inThread}
      />,
      qc,
    );
  }

  it("메인에 그린 스레드 묶음의 런이 기다리면 줄 머리에 「승인 대기」 글만 — 카드는 그 스레드 화면의 몫", () => {
    apply(waiting({ runId: RB, agentId: FIN }));
    drawThread();
    expect(lane("fin")).toHaveTextContent("승인 대기");
    expect(cards()).toHaveLength(0);
  });

  it("머리는 보통 묶음과 같이 「@dev·@fin 답」 — 「스레드에서 진행」은 없다", () => {
    drawThread();
    expect(screen.getByRole("group", { name: "@dev·@fin 답" })).toBeInTheDocument();
    expect(screen.queryByText(/스레드에서 진행/)).toBeNull();
  });

  it("줄을 누르면 그 자리에서 스레드의 답을 펼친다 — 스레드로 옮기지 않는다", async () => {
    const { router } = drawThread();
    const before = router.state.location.pathname;
    const dev = lane("dev");
    expect(dev).toHaveAttribute("aria-expanded", "false");
    expect(dev).toHaveTextContent("dev 의 스레드 답");
    expect(screen.queryByText("둘째 줄")).toBeNull();
    await userEvent.click(dev);
    expect(lane("dev")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/둘째 줄/)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(before);
  });

  it("메인 묶음 맨 아래 「스레드에서 보기」는 그 스레드로 — 패널의 묶음에는 없다", async () => {
    const { router, unmount } = drawThread();
    const link = screen.getByRole("link", { name: "스레드에서 보기" });
    expect(link).toHaveAttribute("href", `/c/${ALSO.channelId}/s/${ALSO.conversationId}/t/${TROOT.id}`);
    await userEvent.click(link);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        `/c/${ALSO.channelId}/s/${ALSO.conversationId}/t/${TROOT.id}`,
      ),
    );
    unmount();
    drawThread(true);
    expect(screen.queryByRole("link", { name: "스레드에서 보기" })).toBeNull();
  });

  it("펼침 상태는 화면마다 따로 — 패널에서 펼친 줄은 메인에서 접힌 채", async () => {
    const { unmount } = drawThread(true);
    await userEvent.click(lane("dev"));
    expect(lane("dev")).toHaveAttribute("aria-expanded", "true");
    unmount();
    drawThread();
    expect(lane("dev")).toHaveAttribute("aria-expanded", "false");
  });
});

describe("ReplyBundle — 줄 안 하위 묶음·따라온 런(부른 글 기준 2026-11-26)", () => {
  const [C, D] = [uid(31), uid(32)];
  const [RC, RD] = [uid(331), uid(332)];
  const C_AGENT: Agent = { ...DEV, id: C, handle: "c", name: "C", providerAgentId: "c" };
  const D_AGENT: Agent = { ...DEV, id: D, handle: "d", name: "D", providerAgentId: "d" };
  const a = reply(2, AGENT, RA, { bodyMd: "dev 가 c·d 를 부른다" });
  const b = reply(3, FIN, RB);
  const called = (seq: number, agentId: string, runId: string, bodyMd: string) =>
    reply(seq, agentId, runId, {
      bodyMd,
      runRoot: { runId, agentId, rootMessageId: R, triggerMessageId: a.id },
    });
  function drawAll(items: Message[], runs: BundleRun[] = [], bubbleRunIds: string[] = []) {
    const bundles = computeBundles(items, runs);
    const bundle = bundles.get(R);
    if (!bundle) throw new Error("묶음이 없다");
    const qc = authorsClient([DEV, FIN_AGENT, C_AGENT, D_AGENT]);
    return renderWithClient(
      <ReplyBundle
        channelId={CH}
        bundle={bundle}
        bundles={bundles}
        messagesById={new Map(items.map((m) => [m.id, m]))}
        bubbleRunIds={new Set(bubbleRunIds)}
        bubbles={(runId) => <p>버블 {runId}</p>}
      />,
      qc,
    );
  }

  it("펼친 줄 안 글이 하위 묶음 루트면 그 글 아래에 하위 묶음 group", async () => {
    drawAll([root, a, b, called(4, C, RC, "c 의 답"), called(5, D, RD, "d 의 답")]);
    // 바깥 줄을 펼치기 전에는 하위 묶음이 없다
    expect(screen.queryByRole("group", { name: "@c·@d 답" })).toBeNull();
    await userEvent.click(lane("dev"));
    const sub = screen.getByRole("group", { name: "@c·@d 답" });
    const outer = screen.getByRole("group", { name: "@dev·@fin 답" });
    expect(outer).toContainElement(sub);
    const aEl = screen.getByText("dev 가 c·d 를 부른다", { selector: "p" }).closest("[data-message-id]");
    expect(aEl).not.toBeNull();
    // 하위 묶음은 그 글 바로 뒤 — 강조 상자(그 글의 data-message-id) 밖
    expect(aEl?.contains(sub)).toBe(false);
    expect(aEl!.compareDocumentPosition(sub) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // c·d 의 답은 바깥 줄에 바로 그리지 않는다 — 하위 줄을 펼쳐야 보인다
    expect(screen.queryByText("c 의 답", { selector: "p" })).toBeNull();
    await userEvent.click(lane("c"));
    expect(screen.getByText("c 의 답", { selector: "p" })).toBeInTheDocument();
  });

  it("따라온 런이 스트리밍 중이면 그 줄 안에 버블", async () => {
    // dev 의 글이 c 하나만 불렀다 — c 의 런은 dev 줄을 따라간다
    drawAll(
      [root, a, b],
      [{ runId: RC, agentId: C, rootMessageId: R, triggerMessageId: a.id, status: "streaming" }],
      [RC],
    );
    expect(screen.queryByText(`버블 ${RC}`)).toBeNull();
    await userEvent.click(lane("dev"));
    const devLane = screen.getByText("dev 가 c·d 를 부른다", { selector: "p" }).closest("[data-run-id]");
    expect(devLane).toHaveAttribute("data-run-id", RA);
    expect(devLane).toContainElement(screen.getByText(`버블 ${RC}`));
    // fin 줄에는 없다
    await userEvent.click(lane("fin"));
    expect(screen.getAllByText(`버블 ${RC}`)).toHaveLength(1);
  });

  it("접힌 줄 안 따라온 런이 답하는 중이면 줄 머리에 「@c 응답 중」", async () => {
    drawAll(
      [root, a, b],
      [{ runId: RC, agentId: C, rootMessageId: R, triggerMessageId: a.id, status: "streaming" }],
    );
    expect(lane("dev")).toHaveAttribute("aria-expanded", "false");
    expect(lane("dev")).toHaveTextContent("@c 응답 중");
    expect(lane("dev")).toHaveAccessibleName(/@c 응답 중$/);
    // 펼치면 버블이 그 줄 안에 있으므로 머리에서 뺀다
    await userEvent.click(lane("dev"));
    expect(lane("dev")).not.toHaveTextContent("@c 응답 중");
  });

  it("접힌 줄 안 따라온 런이 실패하면 줄 머리에 「@c 실패」", () => {
    drawAll(
      [root, a, b],
      [{ runId: RC, agentId: C, rootMessageId: R, triggerMessageId: a.id, status: "error" }],
    );
    expect(lane("dev")).toHaveAttribute("aria-expanded", "false");
    expect(lane("dev")).toHaveTextContent("@c 실패");
  });

  it("하위 묶음 안 누를 수 있는 카드가 있으면 바깥 줄도 펼친 채", () => {
    const card = reply(4, C, RC, {
      bodyMd: "c 의 카드",
      components: CARD,
      componentState: { expiresAt: future, consumed: [] },
      runRoot: { runId: RC, agentId: C, rootMessageId: R, triggerMessageId: a.id },
    });
    drawAll([root, a, b, card, called(5, D, RD, "d 의 답")]);
    expect(lane("dev")).toHaveAttribute("aria-expanded", "true");
    expect(lane("c")).toHaveAttribute("aria-expanded", "true");
    expect(lane("fin")).toHaveAttribute("aria-expanded", "false");
  });

  describe("승인 카드(대화 화면 다듬기 스펙 4.1)", () => {
    const items = [root, a, { ...b, bodyMd: BOOM }];
    const runs: BundleRun[] = [
      { runId: RA, agentId: AGENT, rootMessageId: R, triggerMessageId: R, status: "done" },
      { runId: RB, agentId: FIN, rootMessageId: R, triggerMessageId: R, status: "awaiting_approval" },
      { runId: RC, agentId: C, rootMessageId: R, triggerMessageId: a.id, status: "awaiting_approval" },
      { runId: RD, agentId: D, rootMessageId: R, triggerMessageId: a.id, status: "streaming" },
    ];
    /** dev 줄 안에 하위 묶음(c·d)이 있는 묶음 — 스토어의 승인을 목록이 하듯 줄에 나눠 준다 */
    function Bundled() {
      const bundles = computeBundles(items, runs);
      const views = useApprovalStore(useShallow(selectChannelApprovals(CH)));
      return (
        <ReplyBundle
          channelId={CH}
          bundle={bundles.get(R)!}
          bundles={bundles}
          messagesById={new Map(items.map((m) => [m.id, m]))}
          approvalsByLane={lanesOf(
            bundles,
            views.map((v) => v.approval),
          )}
        />
      );
    }
    const drawBundled = () =>
      renderWithClient(<Bundled />, authorsClient([DEV, FIN_AGENT, C_AGENT, D_AGENT]));
    const laneBox = (runId: string) => document.querySelector<HTMLElement>(`[data-run-id="${runId}"]`)!;
    const allowOnce = () => screen.getByRole("button", { name: "이번만 허용" });

    it("접힌 줄의 런이 기다리면 줄 머리 아래에 카드와 단추 — 「승인 대기」는 줄 단추의 글", () => {
      apply(waiting({ runId: RB, agentId: FIN }));
      drawBundled();
      expect(lane("fin")).toHaveAttribute("aria-expanded", "false");
      expect(cards()).toHaveLength(1);
      expect(laneBox(RB)).toContainElement(allowOnce());
      expect(bodyOf(allowOnce())).toBeNull();
      // 배지는 따로 누르는 단추가 아니라 줄 단추의 이름·글이다
      expect(screen.queryByRole("button", { name: /승인 카드로/ })).toBeNull();
      expect(lane("fin")).toHaveAccessibleName("@fin 답 · 승인 대기");
      expect(lane("fin")).toHaveTextContent("승인 대기");
    });

    it("펼친 줄에서도 대기 카드는 높이 상한이 있는 LaneBody 밖", async () => {
      apply(waiting({ runId: RB, agentId: FIN }));
      drawBundled();
      await userEvent.click(lane("fin"));
      expect(laneBox(RB).querySelector('[data-slot="lane-body"]')).not.toBeNull();
      expect(cards()).toHaveLength(1);
      expect(bodyOf(allowOnce())).toBeNull();
    });

    it("접힌 바깥 줄 안 하위 줄이 기다리면 바깥 줄 아래에 카드 하나 — 펼치면 하위 줄로 옮겨 가고 여전히 하나", async () => {
      apply(waiting({ runId: RC, agentId: C }));
      drawBundled();
      expect(lane("dev")).toHaveAccessibleName("@dev 답 · 완료 · 승인 대기");
      expect(cards()).toHaveLength(1);
      expect(laneBox(RA)).toContainElement(allowOnce());
      await userEvent.click(lane("dev"));
      expect(cards()).toHaveLength(1);
      expect(laneBox(RC)).toContainElement(allowOnce());
    });

    it("하위 줄에 대기가 있으면 펼친 바깥 줄의 높이 상한을 풀고, 없으면 둔다", async () => {
      apply(waiting({ runId: RC, agentId: C }));
      const { unmount } = drawBundled();
      await userEvent.click(lane("dev"));
      const outer = () => laneBox(RA).querySelector<HTMLElement>('[data-slot="lane-body"]')!;
      expect(outer()).toContainElement(allowOnce());
      expect(outer()).not.toHaveClass("max-h-96");
      // 결정한 뒤에도 그대로 — 곧바로 다시 자르면 방금 나온 결과 줄이 잘려 나간다
      apply(allowed(waiting({ runId: RC, agentId: C })));
      expect(outer()).not.toHaveClass("max-h-96");
      unmount();

      act(() => {
        useApprovalStore.getState().reset();
        useBundleExpansion.getState().reset();
      });
      drawBundled();
      await userEvent.click(lane("dev"));
      expect(outer()).toHaveClass("max-h-96");
    });

    it("확정된 승인은 접힌 줄에는 없고 펼치면 있다", async () => {
      apply(allowed(waiting({ runId: RB, agentId: FIN })));
      drawBundled();
      expect(cards()).toHaveLength(0);
      await userEvent.click(lane("fin"));
      expect(cards()).toHaveLength(1);
      expect(screen.getByText("허용됨")).toBeInTheDocument();
    });

    it("접힌 줄에서 허용을 누르면 카드가 남고 초점은 결과 글에 — 줄을 여닫으면 사라진다", async () => {
      const pending = waiting({ runId: RB, agentId: FIN });
      fake.onAck("approval.resolve", () => ({ ok: true, data: null }));
      apply(pending);
      drawBundled();
      act(() => allowOnce().focus());
      await userEvent.keyboard("{Enter}");
      expect(fake.sentOf("approval.resolve")).toEqual([{ approvalId: APPROVAL, decision: "allow-once" }]);
      apply(allowed(pending));
      expect(cards()).toHaveLength(1);
      expect(screen.getByText("허용됨")).toBeInTheDocument();
      expect(document.activeElement).toBe(document.querySelector('[data-slot="approval-outcome"]'));
      expect(lane("fin")).toHaveAttribute("aria-expanded", "false");

      await userEvent.click(lane("fin"));
      await userEvent.click(lane("fin"));
      expect(lane("fin")).toHaveAttribute("aria-expanded", "false");
      expect(cards()).toHaveLength(0);
    });

    it("줄 안 글이 예외로 죽어도 그 줄의 승인 카드는 남는다", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      apply(waiting({ runId: RB, agentId: FIN }));
      drawBundled();
      await userEvent.click(lane("fin"));
      expect(screen.getByText("표시할 수 없는 메시지")).toBeInTheDocument();
      expect(allowOnce()).toBeInTheDocument();
      vi.restoreAllMocks();
    });
  });
});

describe("ReplyBundle — 하위 묶음 안 메시지로 결과로 가기", () => {
  const [C, D] = [uid(31), uid(32)];
  const [RC, RD] = [uid(331), uid(332)];
  const RECT = { width: 800, height: 600 };
  let restore: () => void;
  beforeEach(() => {
    restore = stubScrollLayout(RECT);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ code: "NOT_FOUND", message: "없음" }), { status: 404 }),
      ),
    );
  });
  afterEach(() => {
    restore();
    vi.unstubAllGlobals();
    useJumpStore.setState({ targets: {} });
  });

  it("바깥 줄과 하위 줄이 펼쳐지고 강조", async () => {
    const a = reply(2, AGENT, RA, { bodyMd: "dev 가 c·d 를 부른다" });
    const called = (seq: number, agentId: string, runId: string, bodyMd: string) =>
      reply(seq, agentId, runId, {
        bodyMd,
        runRoot: { runId, agentId, rootMessageId: R, triggerMessageId: a.id },
      });
    const target = called(5, D, RD, "d 의 답");
    const filler = Array.from({ length: 96 }, (_, i) => msg(6 + i, { bodyMd: `본문 ${6 + i}` }));
    const items = [root, a, reply(3, FIN, RB), called(4, C, RC, "c 의 답"), target, ...filler];
    const qc = authorsClient([
      DEV,
      FIN_AGENT,
      { ...DEV, id: C, handle: "c", name: "C", providerAgentId: "c" },
      { ...DEV, id: D, handle: "d", name: "D", providerAgentId: "d" },
    ]);
    qc.setQueryData(qk.timeline(CH, CH), {
      ...emptyTimeline(),
      items,
      hasOlder: false,
      lastSeq: items.at(-1)?.seq ?? 0,
    });
    setChannelSeq(qc, CH, items.at(-1)?.seq ?? 0);
    renderWithClient(<MessageList channelId={CH} conversationId={CH} initialRect={RECT} />, qc);
    // 묶음은 맨 위 — 처음에는 끝에 붙어 그려지지 않는다
    await waitFor(() => expect(screen.queryByRole("group", { name: /답$/ })).toBeNull());
    act(() => requestJump({ conversationId: CH, messageId: target.id, seq: target.seq }));
    await waitFor(() => expect(lane("dev")).toHaveAttribute("aria-expanded", "true"));
    await waitFor(() => expect(lane("d")).toHaveAttribute("aria-expanded", "true"));
    const lit = screen.getByText("d 의 답", { selector: "p" }).closest("[data-message-id]");
    expect(lit).toHaveAttribute("data-highlighted", "true");
    // 다른 줄은 그대로 접힘
    expect(lane("fin")).toHaveAttribute("aria-expanded", "false");
    expect(lane("c")).toHaveAttribute("aria-expanded", "false");
  });
});
