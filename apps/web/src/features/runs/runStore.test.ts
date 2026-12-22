import { RunEvent, RunState } from "@dodok/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ACTIVITY_KEEP,
  reduceEvent,
  reduceReplay,
  reduceState,
  selectChannelRuns,
  selectScopeRuns,
  useRunStore,
} from "./runStore";

const id = (n: number) => `01a00000-0000-7000-8000-${String(n).padStart(12, "0")}`;
// uuid v7 은 생성 순 = 문자열 순. R1 < R2 < R3
const [R1, R2, R3] = [id(101), id(102), id(103)];
const [C1, C2, A1] = [id(1), id(2), id(11)];
const TS = "2027-01-15T08:00:00.000Z";

/** 픽스처는 shared 스키마를 통과시켜 계약과 맞춘다 */
const state = (over: Partial<RunState> = {}): RunState =>
  RunState.parse({
    id: R1,
    channelId: C1,
    conversationId: over.channelId ?? C1,
    agentId: A1,
    status: "streaming",
    relayDepth: 0,
    hasCanonical: false,
    ...over,
  });
const ev = (e: Record<string, unknown>): RunEvent => RunEvent.parse({ runId: R1, ts: TS, ...e });
const text = (seq: number, delta: string): RunEvent =>
  ev({ type: "TEXT_MESSAGE_CONTENT", seq, messageId: "m", delta });

describe("run reducers", () => {
  it("reduceState 는 처음이면 빈 텍스트로 만들고, 종료 상태로 처음 바뀔 때 terminalAt 을 찍는다", () => {
    const v = reduceState(undefined, state(), 1);
    expect(v).toMatchObject({ text: "", lastEventSeq: 0 });
    expect(v.terminalAt).toBeUndefined();
    const done = reduceState(v, state({ status: "done" }), 50);
    expect(done.terminalAt).toBe(50);
    expect(reduceState(done, state({ status: "done" }), 99).terminalAt).toBe(50);
  });
  it("reduceEvent 는 seq 가 커질 때만 델타를 잇는다(재생과 실시간 중복 방지)", () => {
    let v = reduceState(undefined, state(), 0);
    v = reduceEvent(v, text(2, "안")) ?? v;
    v = reduceEvent(v, text(3, "녕")) ?? v;
    v = reduceEvent(v, text(3, "녕")) ?? v;
    expect(v).toMatchObject({ text: "안녕", lastEventSeq: 3 });
  });
  it("TEXT_MESSAGE_REPLACE 는 통째로 바꾸고, 다른 이벤트는 seq 만 올린다", () => {
    let v = reduceState(undefined, state(), 0);
    v = reduceEvent(v, text(2, "x")) ?? v;
    v = reduceEvent(v, ev({ type: "TEXT_MESSAGE_REPLACE", seq: 3, messageId: "m", text: "전체" })) ?? v;
    v = reduceEvent(v, ev({ type: "STATE_SNAPSHOT", seq: 4, snapshot: state() })) ?? v;
    expect(v).toMatchObject({ text: "전체", lastEventSeq: 4 });
  });
  it("서브에이전트의 글은 본 답에 섞이지 않는다 — 실시간·재생 모두 seq 만 올린다", () => {
    const inner = ev({
      type: "TEXT_MESSAGE_CONTENT",
      seq: 3,
      messageId: "s",
      subagentRunId: id(401),
      delta: "속글",
    });
    let v = reduceState(undefined, state(), 0);
    for (const e of [text(2, "답"), inner, text(4, "이다")]) v = reduceEvent(v, e) ?? v;
    expect(v).toMatchObject({ text: "답이다", lastEventSeq: 4 });
    expect(reduceReplay(state(), [text(2, "답"), inner], 0)).toMatchObject({ text: "답", lastEventSeq: 3 });
  });
  it("모르는 런의 이벤트는 버린다(입장 때 activeRuns 재생이 채운다)", () => {
    expect(reduceEvent(undefined, text(2, "x"))).toBeUndefined();
  });
  it("reduceReplay 는 새로 쌓는다", () => {
    expect(reduceReplay(state(), [text(2, "a"), text(3, "b")], 0)).toMatchObject({
      text: "ab",
      lastEventSeq: 3,
    });
  });
});

describe("useRunStore", () => {
  beforeEach(() => useRunStore.getState().reset());
  it("applyState·applyEvent·remove, 채널별 선택", () => {
    const s = useRunStore.getState();
    s.applyState(state({ id: R2, channelId: C1 }));
    s.applyState(state({ id: R1, channelId: C1 }));
    s.applyState(state({ id: R3, channelId: C2 }));
    useRunStore.getState().applyEvent(text(2, "x"));
    expect(selectChannelRuns(C1)(useRunStore.getState()).map((v) => v.state.id)).toEqual([R1, R2]);
    expect(useRunStore.getState().runs[R1]?.text).toBe("x");
    useRunStore.getState().remove(R1);
    expect(useRunStore.getState().runs[R1]).toBeUndefined();
  });
  it("모르는 런의 이벤트·없는 런 remove 는 상태를 바꾸지 않는다", () => {
    const before = useRunStore.getState().runs;
    useRunStore.getState().applyEvent(text(2, "x"));
    useRunStore.getState().remove(R1);
    expect(useRunStore.getState().runs).toBe(before);
  });
  it("applyReplay 는 런을 재생 결과로 채우고, reset 은 모두 비운다", () => {
    useRunStore.getState().applyReplay(state(), [text(2, "a"), text(3, "b")]);
    expect(useRunStore.getState().runs[R1]).toMatchObject({ text: "ab", lastEventSeq: 3 });
    useRunStore.getState().reset();
    expect(useRunStore.getState().runs).toEqual({});
  });
});

describe("런의 루트(답 묶음 설계)", () => {
  const [ROOT, TRIGGER] = [id(600), id(601)];
  beforeEach(() => useRunStore.getState().reset());

  it("reduceState 는 rootMessageId·triggerMessageId 를 담고 빠진 상태에도 잊지 않는다", () => {
    const v = reduceState(undefined, state({ rootMessageId: ROOT, triggerMessageId: TRIGGER }), 1);
    expect(v).toMatchObject({ rootMessageId: ROOT, triggerMessageId: TRIGGER });
    const later = reduceState(v, state({ status: "done" }), 2);
    expect(later).toMatchObject({ rootMessageId: ROOT, triggerMessageId: TRIGGER });
  });

  it("roots 는 remove 뒤에도 런의 루트와 마지막 상태를 남긴다 — reset 에서만 비운다", () => {
    const s = useRunStore.getState();
    s.applyState(state({ id: R1, rootMessageId: ROOT, triggerMessageId: TRIGGER }));
    s.applyState(state({ id: R2 }));
    useRunStore.getState().applyState(state({ id: R1, status: "done" }));
    useRunStore.getState().remove(R1);
    expect(useRunStore.getState().roots[R1]).toEqual({
      runId: R1,
      agentId: A1,
      channelId: C1,
      conversationId: C1,
      rootMessageId: ROOT,
      triggerMessageId: TRIGGER,
      status: "done",
    });
    // 루트를 모르는 런(옛 서버)은 남기지 않는다
    expect(useRunStore.getState().roots[R2]).toBeUndefined();
    useRunStore.getState().reset();
    expect(useRunStore.getState().roots).toEqual({});
  });

  it("정리 런(gather)이면 roots 에 gather 를 싣고 빠진 상태에도 잊지 않는다 — 묶음이 위임 글을 앵커로 삼지 않게", () => {
    const s = useRunStore.getState();
    s.applyState(state({ id: R1, rootMessageId: ROOT, triggerMessageId: TRIGGER, gather: true }));
    useRunStore.getState().applyState(state({ id: R1, status: "done" }));
    expect(useRunStore.getState().roots[R1]).toMatchObject({ gather: true, status: "done" });
    s.applyState(state({ id: R2, rootMessageId: ROOT }));
    expect(useRunStore.getState().roots[R2]?.gather).toBeUndefined();
  });
});

describe("런의 스레드 소속(판정 R3′)", () => {
  const ROOT = id(500);
  const started = (sessionKey: string) =>
    ev({ type: "RUN_STARTED", seq: 1, threadId: C1, agentId: A1, sessionKey });
  beforeEach(() => useRunStore.getState().reset());

  it("run.state 의 threadRootId 가 1순위 — queued 로 RUN_STARTED 전이어도 스레드 런이다", () => {
    expect(reduceState(undefined, state({ status: "queued", threadRootId: ROOT }), 1).threadRootId).toBe(
      ROOT,
    );
    // 뒤따른 상태에 필드가 빠져도 잊지 않는다
    const v = reduceState(reduceState(undefined, state({ threadRootId: ROOT }), 1), state(), 2);
    expect(v.threadRootId).toBe(ROOT);
  });

  it("threadRootId 가 없으면 RUN_STARTED 의 세션 키를 shared 파서로 풀어 가른다 — 채널 키는 채널 런", () => {
    const base = reduceState(undefined, state({ status: "queued" }), 1);
    const thread = reduceEvent(base, started(`agent:dev:dodok:channel:${C1}:thread:${ROOT.toUpperCase()}`));
    expect(thread?.threadRootId).toBe(ROOT);
    const channel = reduceEvent(base, started(`agent:dev:dodok:channel:${C1}`));
    expect(channel?.threadRootId).toBeUndefined();
  });

  it("세션 키로 정한 스레드는 뒤의 run.state 에 threadRootId 가 없어도(옛 서버) 유지", () => {
    const s = useRunStore.getState();
    s.applyState(state({ id: R1, status: "queued" }));
    s.applyEvent(
      ev({
        type: "RUN_STARTED",
        runId: R1,
        seq: 1,
        threadId: C1,
        agentId: A1,
        sessionKey: `agent:dev:dodok:channel:${C1}:thread:${ROOT}`,
      }),
    );
    useRunStore.getState().applyState(state({ id: R1, status: "streaming" }));
    useRunStore.getState().applyState(state({ id: R1, status: "done" }));
    expect(useRunStore.getState().runs[R1]?.threadRootId).toBe(ROOT);
    expect(selectScopeRuns(C1, C1)(useRunStore.getState())).toEqual([]);
  });

  it("selectScopeRuns: 채널 범위는 스레드 런을, 스레드 범위는 채널 런·다른 스레드 런을 뺀다", () => {
    const s = useRunStore.getState();
    s.applyState(state({ id: R1 }));
    s.applyState(state({ id: R2, threadRootId: ROOT }));
    s.applyState(state({ id: R3, threadRootId: id(501) }));
    const now = useRunStore.getState();
    expect(selectScopeRuns(C1, C1)(now).map((v) => v.state.id)).toEqual([R1]);
    expect(selectScopeRuns(C1, C1, ROOT)(now).map((v) => v.state.id)).toEqual([R2]);
    // 활동 탭·재동기화는 여전히 채널의 전부를 본다
    expect(selectChannelRuns(C1)(now)).toHaveLength(3);
  });

  it("selectScopeRuns: 같은 채널의 다른 세션 런은 빼다 — 버블·/stop 이 세션을 넘지 않는다(채널 세션 계획 판정 PS7)", () => {
    const other = id(601);
    const s = useRunStore.getState();
    s.applyState(state({ id: R1 }));
    s.applyState(state({ id: R2, conversationId: other }));
    s.applyState(state({ id: R3, conversationId: other, threadRootId: ROOT }));
    const now = useRunStore.getState();
    expect(selectScopeRuns(C1, C1)(now).map((v) => v.state.id)).toEqual([R1]);
    expect(selectScopeRuns(C1, other)(now).map((v) => v.state.id)).toEqual([R2]);
    expect(selectScopeRuns(C1, C1, ROOT)(now)).toEqual([]);
    expect(selectScopeRuns(C1, other, ROOT)(now).map((v) => v.state.id)).toEqual([R3]);
  });

  it("런을 스토어에서 지워도 스레드 소속은 남는다 — 확정된 승인 카드가 채널로 새지 않게", () => {
    const s = useRunStore.getState();
    s.applyState(state({ id: R2, threadRootId: ROOT }));
    s.remove(R2);
    expect(useRunStore.getState().threads[R2]).toBe(ROOT);
    useRunStore.getState().reset();
    expect(useRunStore.getState().threads).toEqual({});
  });

  it("재생(applyReplay)의 RUN_STARTED 로도 소속을 기록한다", () => {
    useRunStore
      .getState()
      .applyReplay(state({ id: R1 }), [started(`agent:dev:dodok:channel:${C1}:thread:${ROOT}`)]);
    expect(useRunStore.getState().threads[R1]).toBe(ROOT);
  });
});

describe("활동 기록(응답 안의 활동)", () => {
  const tool = (seq: number) =>
    ev({ type: "TOOL_CALL_START", seq, toolCallId: `t${seq}`, toolCallName: "Read" });
  const finished = (seq: number) => ev({ type: "RUN_FINISHED", seq, messageIds: [] });
  beforeEach(() => useRunStore.getState().reset());

  it("대기로 처음 본 런은 처음부터 본 것 — 행이 되는 이벤트만 모으고, 끝 이벤트를 보면 complete", () => {
    const s = useRunStore.getState();
    s.applyState(state({ status: "queued" }));
    expect(useRunStore.getState().activity[R1]).toEqual({ events: [], fromStart: true, complete: false });
    s.applyEvent(ev({ type: "REASONING_MESSAGE_CONTENT", seq: 1, messageId: "r", delta: "생각" }));
    s.applyEvent(tool(2));
    const before = useRunStore.getState().activity;
    s.applyEvent(text(3, "답"));
    // 텍스트 델타는 활동 기록의 참조를 바꾸지 않는다 — 버블이 델타마다 행을 다시 접지 않게
    expect(useRunStore.getState().activity).toBe(before);
    expect(useRunStore.getState().activity[R1]?.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(useRunStore.getState().activity[R1]?.complete).toBe(false);
    s.applyEvent(finished(4));
    expect(useRunStore.getState().activity[R1]).toMatchObject({ fromStart: true, complete: true });
    expect(useRunStore.getState().activity[R1]?.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it.each([
    ["RUN_ERROR", { type: "RUN_ERROR", seq: 2, message: "실패" }],
    ["RUN_ABORTED", { type: "RUN_ABORTED", seq: 2, by: "user" }],
  ])("%s 도 끝 이벤트다", (_, end) => {
    const s = useRunStore.getState();
    s.applyState(state({ status: "queued" }));
    s.applyEvent(tool(1));
    s.applyEvent(ev(end));
    expect(useRunStore.getState().activity[R1]?.complete).toBe(true);
  });

  it("끝을 상태로만 알았거나 끝 이벤트 없이 지운 런(끊긴 사이 끝남)은 complete 가 아니다", () => {
    const s = useRunStore.getState();
    s.applyState(state({ status: "queued" }));
    s.applyEvent(tool(1));
    s.applyState(state({ status: "done" }));
    expect(useRunStore.getState().activity[R1]?.complete).toBe(false);
    s.remove(R1);
    expect(useRunStore.getState().activity[R1]).toMatchObject({ fromStart: true, complete: false });
  });

  it("도중에 처음 본 런은 모으되 complete 가 아니다 — 처음부터 재생해도 끝 이벤트가 있어야 complete", () => {
    const s = useRunStore.getState();
    s.applyState(state({ status: "tool" }));
    s.applyEvent(tool(5));
    expect(useRunStore.getState().activity[R1]).toMatchObject({ fromStart: false, complete: false });
    // 처음부터가 아니면 끝 이벤트를 봐도 사이를 놓쳤을 수 있다
    s.applyEvent(finished(6));
    expect(useRunStore.getState().activity[R1]?.complete).toBe(false);
    s.applyReplay(state({ status: "tool" }), [text(1, "가"), tool(2), tool(5)]);
    expect(useRunStore.getState().activity[R1]).toEqual({
      events: [tool(2), tool(5)],
      fromStart: true,
      complete: false,
    });
    s.applyReplay(state({ status: "done" }), [text(1, "가"), tool(2), tool(5), finished(6)]);
    expect(useRunStore.getState().activity[R1]).toMatchObject({ fromStart: true, complete: true });
  });

  it("지웠다 다시 들인 런에 같은 이벤트가 또 와도 활동은 한 번만 남는다", () => {
    const s = useRunStore.getState();
    const tool = (seq: number) =>
      ev({ type: "TOOL_CALL_START", seq, toolCallId: `t${seq}`, toolCallName: "Read" });
    s.applyState(state());
    s.applyEvent(tool(1));
    s.applyEvent(tool(2));
    s.remove(R1);
    s.applyState(state());
    for (const seq of [1, 2, 3]) s.applyEvent(tool(seq));
    expect(useRunStore.getState().activity[R1]?.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("런을 지워도 활동 기록은 남는다 — 최근 ACTIVITY_KEEP 개까지", () => {
    const s = useRunStore.getState();
    const ids = Array.from({ length: ACTIVITY_KEEP + 2 }, (_, i) => id(1000 + i));
    for (const runId of ids) {
      s.applyState(state({ id: runId, status: "queued" }));
      s.remove(runId);
    }
    const kept = Object.keys(useRunStore.getState().activity).sort();
    expect(kept).toEqual(ids.slice(2));
    useRunStore.getState().reset();
    expect(useRunStore.getState().activity).toEqual({});
  });
});

describe("지운 글의 런 본문 걷기(메시지 수정·삭제 — 서버 재생과 같게)", () => {
  beforeEach(() => useRunStore.getState().reset());

  it("forgetText 는 런 텍스트를 비우고 활동 기록의 추론 글만 뺀다 — 도구 행·추론 시작/끝은 남는다", () => {
    const s = useRunStore.getState();
    s.applyState(state({ status: "queued" }));
    s.applyEvent(ev({ type: "REASONING_MESSAGE_START", seq: 1, messageId: "r" }));
    s.applyEvent(ev({ type: "REASONING_MESSAGE_CONTENT", seq: 2, messageId: "r", delta: "비밀 생각" }));
    s.applyEvent(ev({ type: "REASONING_MESSAGE_END", seq: 3, messageId: "r" }));
    s.applyEvent(ev({ type: "TOOL_CALL_START", seq: 4, toolCallId: "t", toolCallName: "Read" }));
    s.applyEvent(text(5, "지울 답"));
    s.forgetText(R1);
    const after = useRunStore.getState();
    expect(after.runs[R1]).toMatchObject({ text: "", lastEventSeq: 5 });
    expect(after.activity[R1]?.events.map((e) => e.type)).toEqual([
      "REASONING_MESSAGE_START",
      "REASONING_MESSAGE_END",
      "TOOL_CALL_START",
    ]);
  });

  it("forgetText 는 서브에이전트의 글·생각도 빼고 오류 문구를 비운다", () => {
    const s = useRunStore.getState();
    const sub = { subagentRunId: id(401) };
    s.applyState(state({ status: "queued" }));
    s.applyEvent(ev({ type: "SUBAGENT_STARTED", seq: 1, ...sub, name: "Explore" }));
    s.applyEvent(ev({ type: "REASONING_MESSAGE_CONTENT", seq: 2, ...sub, messageId: "r", delta: "비밀" }));
    s.applyEvent(ev({ type: "TEXT_MESSAGE_CONTENT", seq: 3, ...sub, messageId: "m", delta: "비밀 글" }));
    s.applyEvent(ev({ type: "SUBAGENT_ERROR", seq: 4, ...sub, message: "비밀 끝", code: "failed" }));
    expect(useRunStore.getState().activity[R1]?.events).toHaveLength(4);
    s.forgetText(R1);
    const { events } = useRunStore.getState().activity[R1] ?? { events: [] };
    expect(events.map((e) => e.seq)).toEqual([1, 4]);
    expect(events[1]).toMatchObject({ message: "", code: "failed" });
  });

  it("모르는 런이면 아무것도 바꾸지 않는다", () => {
    const before = useRunStore.getState();
    before.forgetText(R2);
    expect(useRunStore.getState()).toBe(before);
  });
});
