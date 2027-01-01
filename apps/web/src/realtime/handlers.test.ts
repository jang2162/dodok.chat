import {
  Channel,
  ChannelMember,
  type ChannelSubscribeResult,
  type Conversation,
  type Message,
  type Result,
  type RunEvent,
  type RunState,
  type OpsStatus,
  type SetupStatus,
  type SubsessionState,
} from "@dodok/shared";
import { type QueryClient, QueryObserver } from "@tanstack/react-query";
import { toast } from "@/ui/toast";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AdapterStatusResponse, qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { SUBSESSION_LIST_MAX, subsessionKeys } from "@/features/conversations/cache";
import { invitedAgentKeys } from "@/features/conversations/invitedAgents";
import { agentSettingsKeys } from "@/features/conversations/agentSettings";
import { fromLatest, jumpAround, threadFromPage } from "@/features/messages/timeline";
import { conversationTimelineQuery } from "@/features/messages/useTimeline";
import { threadQuery } from "@/features/threads/queries";
import { useBackgroundTaskStore } from "@/features/activity/useBackgroundTasks";
import { useApprovalStore } from "@/features/approvals/approvalStore";
import { notifyApproval, resetApprovalNotices } from "@/features/approvals/notify";
import { useRunStore } from "@/features/runs/runStore";
import { stubNotification } from "../../test/domStubs";
import { createFakeSocket } from "../../test/fakeSocket";
import { eventOf, opsStatusOf } from "../../test/opsServer";
import { agentOf } from "../../test/settingsServer";
import { ADAPTER_OK, conversationOf, TEST_GATEWAY } from "../../test/shellApi";
import {
  AGENT,
  APPROVAL,
  APPROVAL2,
  approval,
  CH,
  CH2,
  msg,
  RUN,
  runEvent,
  runState,
  textDelta,
  uid,
  USER,
} from "../../test/fixtures";
import { attachHandlers, NOTICE_DURATION_MS } from "./handlers";
import { onTextForgotten } from "./runReplay";
import { createSubscriptions } from "./subscriptions";
import { getChannelSeq, getThread, getTimeline, setChannelSeq, updateTimeline } from "./timelineCache";
import { typingActors, useTypingStore } from "./typing";

vi.mock("@/ui/toast", () => ({ toast: { info: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

const ok = <T>(data: T): Result<T> => ({ ok: true, data });
const seqs = (qc: QueryClient, channelId = CH) =>
  getTimeline(qc, channelId, channelId)?.items.map((m) => m.seq);
/** 구독해 둔 채널의 받아 둔 세션 — 캐시와 함께 채널 커서(본 가장 큰 seq)를 세운다(채널 세션 계획 판정 PS6) */
const seed = (qc: QueryClient, messages = [msg(1), msg(2)], channelId = CH, conversationId = channelId) => {
  updateTimeline(qc, channelId, conversationId, (t) => fromLatest(t, messages, false));
  const seen = getChannelSeq(qc, channelId) ?? 0;
  setChannelSeq(
    qc,
    channelId,
    messages.reduce((n, m) => Math.max(n, m.seq), seen),
  );
};

const channel = (over: Partial<Channel> = {}): Channel =>
  Channel.parse({
    id: CH,
    workspaceId: uid(3),
    name: "general",
    relayPolicy: {},
    visibility: "public",
    createdBy: USER,
    createdAt: "2027-01-15T08:00:00.000Z",
    archivedAt: null,
    ...over,
  });

const detachers: Array<() => void> = [];

/** 알림이 보는 화면 사정 — 테스트가 「지금 보고 있는 채널·세션」을 정하고 「눌러서 연 채널」을 받아 본다 */
const screenNow: {
  channelId: string | undefined;
  conversationId: string | undefined;
  opened: string[];
} = { channelId: undefined, conversationId: undefined, opened: [] };
const notify = {
  currentChannelId: () => screenNow.channelId,
  currentConversationId: () => screenNow.conversationId,
  openActivity: (channelId: string, conversationId: string) =>
    screenNow.opened.push(`${channelId}/${conversationId}`),
};

/** 실제 QueryClient(createQueryClient)·구독 관리자 위에 핸들러를 붙인다. onUnauthorized 는 앱과 같은 하나 */
function setup() {
  const fake = createFakeSocket();
  fake.socket.connected = true;
  fake.socket.active = true;
  fake.onAck("channel.unsubscribe", () => ok(null));
  const onUnauthorized = vi.fn();
  const queryClient = createQueryClient(onUnauthorized);
  const subscriptions = createSubscriptions({ socket: fake.wire, queryClient });
  const detach = attachHandlers(fake.wire, { queryClient, subscriptions, onUnauthorized, notify });
  detachers.push(detach);
  return { fake, queryClient, subscriptions, onUnauthorized, detach };
}

beforeEach(() => {
  useRunStore.getState().reset();
  useApprovalStore.getState().reset();
  resetApprovalNotices();
  screenNow.channelId = undefined;
  screenNow.conversationId = undefined;
  screenNow.opened = [];
  useTypingStore.setState({ byConversation: {} });
  vi.clearAllMocks();
});
afterEach(() => {
  for (const detach of detachers.splice(0)) detach();
  vi.unstubAllGlobals();
});

/** `GET /runs/:id/events` 만 답한다 — undefined 를 주면 503. 부른 주소를 돌려준다. 그 밖의 REST 는 받지 못한다 */
function stubRunEvents(answer: (url: string) => RunEvent[] | undefined | Promise<RunEvent[] | undefined>) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (!/\/runs\/[^/]+\/events/.test(url)) throw new TypeError("offline");
      calls.push(url);
      const events = await answer(url);
      return events === undefined
        ? new Response(JSON.stringify({ code: "INTERNAL", message: "x" }), { status: 503 })
        : new Response(JSON.stringify({ events }), { status: 200 });
    }),
  );
  return calls;
}

describe("서브세션 목록 — 글 줄이 다시 받지 않으므로 wire 만으로 맞아야 한다", () => {
  const PARENT = uid(6_001);
  const key = subsessionKeys.of(CH, PARENT);
  const child = (n: number, state: SubsessionState, over: Partial<Conversation> = {}) =>
    conversationOf(CH, {
      id: uid(6_100 + n),
      title: `맡긴 일 ${n}`,
      createdAt: new Date(Date.UTC(2027, 0, 15, 8, n)).toISOString(),
      subsession: {
        parentConversationId: PARENT,
        originMessageId: uid(9_001),
        depth: 1,
        brief: "b",
        state,
        agentIds: [AGENT],
      },
      ...over,
    });
  const parent = (subsessionCount?: number) =>
    conversationOf(CH, { id: PARENT, ...(subsessionCount === undefined ? {} : { subsessionCount }) });
  const states = (qc: QueryClient) =>
    qc.getQueryData<Conversation[]>(key)?.map((c) => `${c.title} ${c.subsession?.state}`);
  /** 화면의 줄처럼 목록을 본다 — 응답은 시험이 하나씩 준다 */
  const observe = (qc: QueryClient) => {
    const answers: Array<(list: Conversation[]) => void> = [];
    const queryFn = () => new Promise<Conversation[]>((resolve) => answers.push(resolve));
    const observer = new QueryObserver(qc, { queryKey: key, queryFn, staleTime: 60_000 });
    detachers.push(observer.subscribe(() => {}));
    return answers;
  };
  const idle = (qc: QueryClient) => vi.waitFor(() => expect(qc.getQueryState(key)?.fetchStatus).toBe("idle"));

  it.each([
    ["열기", "conversation.created", { conversation: child(2, "open") }],
    ["닫기·이름·상태", "conversation.updated", { conversation: child(1, "closed") }],
    ["런이 섬", "run.state", { run: runState({ conversationId: child(1, "open").id, status: "queued" }) }],
  ] as const)("목록을 받는 사이의 변경(%s)이 늦게 온 옛 응답에 묻히지 않는다", async (_, event, payload) => {
    const { fake, queryClient: qc } = setup();
    const answers = observe(qc);
    const old = [child(1, "needs_attention", { title: "옛 이름" })];
    const fresh = [child(1, "closed"), child(2, "open")];
    // 첫 받기 — 아직 값이 없다. 그다음은 다시 받기
    for (const round of [0, 2]) {
      expect(answers).toHaveLength(round + 1);
      fake.serverEmit(event, payload);
      expect(answers).toHaveLength(round + 2);
      answers[round]?.(old);
      answers[round + 1]?.(fresh);
      await idle(qc);
      expect(qc.getQueryData(key)).toEqual(fresh);
      void qc.invalidateQueries({ queryKey: key });
    }
  });

  it("받는 중이 아니면 이벤트로 고치고 요청하지 않는다", async () => {
    const { fake, queryClient: qc } = setup();
    const answers = observe(qc);
    answers[0]?.([child(1, "open")]);
    await idle(qc);
    fake.serverEmit("conversation.updated", { conversation: child(1, "closing", { title: "새 이름" }) });
    fake.serverEmit("conversation.created", { conversation: child(2, "needs_attention") });
    fake.serverEmit("run.state", {
      run: runState({ conversationId: child(2, "open").id, status: "queued" }),
    });
    expect(states(qc)).toEqual(["새 이름 closing", "맡긴 일 2 open"]);
    expect(answers).toHaveLength(1);
  });

  it("run.state: 막 열었거나 다시 연 서브세션에 런이 서면 「진행 중」 — 닫힘·닫는 중·끝난 런은 그대로", () => {
    const { fake, queryClient: qc } = setup();
    qc.setQueryData(key, [child(1, "needs_attention"), child(2, "closed"), child(3, "closing")]);
    qc.setQueryData(qk.conversation(child(1, "open").id), child(1, "needs_attention"));
    const run = (n: number, status: RunState["status"]) =>
      fake.serverEmit("run.state", { run: runState({ conversationId: child(n, "open").id, status }) });
    run(1, "done");
    expect(states(qc)?.[0]).toBe("맡긴 일 1 needs_attention");
    for (const n of [1, 2, 3]) run(n, "queued");
    expect(states(qc)).toEqual(["맡긴 일 1 open", "맡긴 일 2 closed", "맡긴 일 3 closing"]);
    expect(qc.getQueryData<Conversation>(qk.conversation(child(1, "open").id))?.subsession?.state).toBe(
      "open",
    );
  });

  it("부모의 자식 수가 받아 둔 목록과 다르면 다시 받는다(목록에서 지운 서브세션) — 같으면 받지 않는다", async () => {
    const { fake, queryClient: qc } = setup();
    const answers = observe(qc);
    answers[0]?.([child(1, "closed"), child(2, "open")]);
    await idle(qc);
    // 열기 — 새 줄이 먼저, 부모의 수가 뒤에 온다
    fake.serverEmit("conversation.created", { conversation: child(3, "open") });
    fake.serverEmit("conversation.updated", { conversation: parent(3) });
    expect(answers).toHaveLength(1);

    fake.serverEmit("conversation.updated", { conversation: parent(2) });
    expect(answers).toHaveLength(2);
    answers[1]?.([child(2, "open"), child(3, "open")]);
    await idle(qc);
    expect(states(qc)).toEqual(["맡긴 일 2 open", "맡긴 일 3 open"]);
    fake.serverEmit("conversation.updated", { conversation: parent() });
    expect(answers).toHaveLength(3);
  });

  it("목록에서 지운 서브세션의 이름이 바뀌어도 그 줄이 되살아나지 않는다 — 다시 열면 요청 없이 곧바로 보인다", async () => {
    const { fake, queryClient: qc } = setup();
    const answers = observe(qc);
    answers[0]?.([child(2, "open")]);
    await idle(qc);
    const hidden = child(1, "closed", { title: "유령" });
    fake.serverEmit("conversation.updated", { conversation: hidden });
    expect(states(qc)).toEqual(["맡긴 일 2 open"]);
    // 놓친 서브세션일 수도 있다 — 지운 것인지는 서버가 안다
    expect(answers).toHaveLength(2);
    answers[1]?.([child(2, "open")]);
    await idle(qc);
    expect(states(qc)).toEqual(["맡긴 일 2 open"]);

    fake.serverEmit("conversation.updated", { conversation: child(1, "needs_attention") });
    expect(states(qc)).toEqual(["맡긴 일 1 needs_attention", "맡긴 일 2 open"]);
    // 목록에 있는 줄이 닫히는 것은 곧바로 고친다
    fake.serverEmit("conversation.updated", { conversation: child(2, "closed") });
    expect(states(qc)).toEqual(["맡긴 일 1 needs_attention", "맡긴 일 2 closed"]);
    expect(answers).toHaveLength(2);
  });

  it("상한을 채운 목록은 자식 수가 달라도, 없는 서브세션이 닫혀도 다시 받지 않는다 — 상한 아래로 줄면 받는다", async () => {
    const { fake, queryClient: qc } = setup();
    const answers = observe(qc);
    const full = Array.from({ length: SUBSESSION_LIST_MAX }, (_, n) => child(n, "closed"));
    answers[0]?.(full);
    await idle(qc);
    fake.serverEmit("conversation.updated", { conversation: parent(SUBSESSION_LIST_MAX + 10) });
    fake.serverEmit("conversation.updated", { conversation: child(SUBSESSION_LIST_MAX + 5, "closed") });
    expect(answers).toHaveLength(1);
    expect(qc.getQueryData(key)).toEqual(full);

    fake.serverEmit("conversation.updated", { conversation: parent(SUBSESSION_LIST_MAX - 1) });
    expect(answers).toHaveLength(2);
  });

  it("줄 하나를 고쳐도 목록은 새로 받은 것이 되지 않는다 — 받은 때와 낡음 표시가 남는다", () => {
    const { fake, queryClient: qc } = setup();
    const updatedAt = Date.now() - 50_000;
    qc.setQueryData(key, [child(1, "open")], { updatedAt });
    fake.serverEmit("conversation.updated", { conversation: child(1, "closing") });
    expect(qc.getQueryState(key)?.dataUpdatedAt).toBe(updatedAt);

    void qc.invalidateQueries({ queryKey: key });
    fake.serverEmit("conversation.updated", { conversation: child(1, "closed") });
    expect(states(qc)).toEqual(["맡긴 일 1 closed"]);
    expect(qc.getQueryCache().find({ queryKey: key })?.isStaleByTime(60_000)).toBe(true);
  });
});

describe("세션 고정과 그룹", () => {
  const layout = (pinned: string[]) => ({ pinned, groups: [] });

  it("me.sessionLayout 은 그 채널의 배치만 바꾼다 — 받은 적 없는 채널·모양이 틀린 값은 무시", () => {
    const { fake, queryClient: qc } = setup();
    const view = { layout: layout([]), conversations: [conversationOf(CH)] };
    qc.setQueryData(qk.sessionLayout(CH), view);
    fake.serverEmit("me.sessionLayout", { channelId: CH, layout: layout([CH]) });
    expect(qc.getQueryData(qk.sessionLayout(CH))).toEqual({ ...view, layout: layout([CH]) });
    fake.serverEmit("me.sessionLayout", { channelId: CH, layout: { pinned: [] } });
    fake.serverEmit("me.sessionLayout", { channelId: CH2, layout: layout([]) });
    expect(qc.getQueryData(qk.sessionLayout(CH))).toEqual({ ...view, layout: layout([CH]) });
    expect(qc.getQueryData(qk.sessionLayout(CH2))).toBeUndefined();
  });

  it("다시 붙으면 배치를 낡은 것으로 둔다 — 처음 붙을 때는 아니다", () => {
    const { fake, queryClient: qc } = setup();
    qc.setQueryData(qk.sessionLayout(CH), { layout: layout([]), conversations: [] });
    const invalidated = () => qc.getQueryState(qk.sessionLayout(CH))?.isInvalidated;
    fake.serverEmit("connect");
    expect(invalidated()).toBe(false);
    fake.serverEmit("connect");
    expect(invalidated()).toBe(true);
  });
});

describe("파일함", () => {
  it("channel.activity 는 그 채널의 파일 탭 키만 무효화한다 — 다른 채널·전체 화면 키는 그대로", () => {
    const { fake, queryClient } = setup();
    const keys = [qk.files(CH), qk.files(CH2), qk.filesAll];
    for (const key of keys) queryClient.setQueryData([...key, {}], { pages: [], pageParams: [] });
    fake.serverEmit("channel.activity", {
      channelId: CH,
      conversationId: CH,
      seq: 3,
      authorType: "user",
      authorId: uid(10),
      mentionedUserIds: [],
    });
    const stale = keys.map((key) => queryClient.getQueryState([...key, {}])?.isInvalidated);
    expect(stale).toEqual([true, false, false]);
  });

  it("message.updated 가 지운 글이면 그 채널의 파일 탭과 전체 화면을 무효화한다 — 다른 채널 탭·고친 글은 아니다", () => {
    const { fake, queryClient } = setup();
    seed(queryClient);
    const keys = [qk.files(CH), qk.files(CH2), qk.filesAll];
    const stale = () => keys.map((key) => queryClient.getQueryState([...key, {}])?.isInvalidated);
    for (const key of keys) queryClient.setQueryData([...key, {}], { pages: [], pageParams: [] });
    fake.serverEmit("message.updated", {
      message: msg(2, { bodyMd: "고침", editedAt: "2027-01-15T09:00:00.000Z" }),
    });
    expect(stale()).toEqual([false, false, false]);
    fake.serverEmit("message.updated", {
      message: msg(2, { bodyMd: "", deletedAt: "2027-01-15T09:00:00.000Z" }),
    });
    expect(stale()).toEqual([true, false, true]);
  });

  it("다시 붙으면 파일 탭·전체 화면 키를 모두 무효화한다 — 끊긴 사이 온 첨부를 메운다. 처음 붙을 때는 아니다", () => {
    const { fake, queryClient } = setup();
    const keys = [qk.files(CH), qk.files(CH2), qk.filesAll];
    const stale = () => keys.map((key) => queryClient.getQueryState([...key, {}])?.isInvalidated);
    for (const key of keys) queryClient.setQueryData([...key, {}], { pages: [], pageParams: [] });
    fake.serverEmit("connect");
    expect(stale()).toEqual([false, false, false]);
    fake.serverEmit("disconnect", "transport close");
    fake.serverEmit("connect");
    expect(stale()).toEqual([true, true, true]);
  });
});

describe("타임라인 이벤트", () => {
  it("message.created: 그 채널 캐시가 있으면 upsert, 구독한 적 없는 채널(캐시 없음)은 무시한다", () => {
    const { fake, queryClient } = setup();
    seed(queryClient);

    fake.serverEmit("message.created", { message: msg(3) });
    fake.serverEmit("message.created", { message: msg(1, { channelId: CH2, id: uid(20_001) }) });

    expect(seqs(queryClient)).toEqual([1, 2, 3]);
    expect(getTimeline(queryClient, CH2, CH2)).toBeUndefined();
  });

  it("message.created(세션 B)는 B 의 캐시가 있을 때만 넣는다 — 보고 있는 세션 A 에 섞이지 않고, 받은 적 없는 B 는 만들지 않되 채널 커서는 올린다(판정 PS6)", () => {
    const { fake, queryClient, subscriptions } = setup();
    const catchUp = vi.spyOn(subscriptions, "catchUp").mockResolvedValue();
    const B = uid(3_001);
    const inB = (seq: number) => msg(seq, { conversationId: B, id: uid(30_000 + seq) });
    seed(queryClient);

    fake.serverEmit("message.created", { message: inB(3) });
    expect(seqs(queryClient)).toEqual([1, 2]);
    expect(getTimeline(queryClient, CH, B)).toBeUndefined();
    expect(getChannelSeq(queryClient, CH)).toBe(3);

    // 다음 A 의 글(seq 4)은 빈틈이 아니다 — B 의 글도 채널 번호를 같이 쓴다
    fake.serverEmit("message.created", { message: msg(4) });
    expect(seqs(queryClient)).toEqual([1, 2, 4]);
    expect(catchUp).not.toHaveBeenCalled();

    // B 를 받아 두었으면 B 에만 들어간다
    seed(queryClient, [inB(3)], CH, B);
    fake.serverEmit("message.created", { message: inB(5) });
    expect(getTimeline(queryClient, CH, B)?.items.map((m) => m.seq)).toEqual([3, 5]);
    expect(seqs(queryClient)).toEqual([1, 2, 4]);
  });

  it("세션 B 의 첫 페이지를 받는 사이 온 B 의 글은 받은 결과에 얹힌다 — 캐시가 없다고 버리지 않는다", async () => {
    const { fake, queryClient } = setup();
    const B = uid(3_001);
    const inB = (seq: number) => msg(seq, { conversationId: B, id: uid(30_000 + seq) });
    seed(queryClient);
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const fetchMock = vi.fn(async () => {
      await gate;
      // 요청 때의 스냅숏 — 그 뒤에 온 B 의 글(seq 3)은 없다
      return new Response(JSON.stringify({ messages: [], hasMore: false }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const loading = queryClient.fetchQuery(conversationTimelineQuery(queryClient, CH, B));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fake.serverEmit("message.created", { message: inB(3) });
    open();
    await loading;
    vi.unstubAllGlobals();

    expect(getTimeline(queryClient, CH, B)?.items.map((m) => m.seq)).toEqual([3]);
    expect(seqs(queryClient)).toEqual([1, 2]);
  });

  it("message.created 가 빈틈(lastSeq + 1 보다 큼)이면 넣지 않고 catchUp 한다", () => {
    const { fake, queryClient, subscriptions } = setup();
    const catchUp = vi.spyOn(subscriptions, "catchUp").mockResolvedValue();
    seed(queryClient);

    fake.serverEmit("message.created", { message: msg(5) });

    expect(catchUp).toHaveBeenCalledWith(CH);
    expect(seqs(queryClient)).toEqual([1, 2]);
  });

  it("빈 채널(적재됐고 lastSeq 0)에 seq > 1 이 오면 빈틈으로 보고 catchUp — seq 1 은 그냥 넣는다", () => {
    const { fake, queryClient, subscriptions } = setup();
    const catchUp = vi.spyOn(subscriptions, "catchUp").mockResolvedValue();
    seed(queryClient, []);

    fake.serverEmit("message.created", { message: msg(3) });
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(catchUp).toHaveBeenCalledWith(CH);
    expect(seqs(queryClient)).toEqual([]);

    catchUp.mockClear();
    fake.serverEmit("message.created", { message: msg(1) });
    expect(catchUp).not.toHaveBeenCalled();
    expect(seqs(queryClient)).toEqual([1]);
  });

  it("message.updated: 가진 메시지를 교체한다. 적재 범위 밖(더 옛것)이나 캐시 없는 채널은 넣지 않는다", () => {
    const { fake, queryClient } = setup();
    seed(queryClient, [msg(10), msg(11)]);

    fake.serverEmit("message.updated", { message: msg(11, { bodyMd: "고침" }) });
    fake.serverEmit("message.updated", { message: msg(3, { bodyMd: "옛것" }) });
    fake.serverEmit("message.updated", { message: msg(1, { channelId: CH2, id: uid(20_001) }) });

    expect(getTimeline(queryClient, CH, CH)?.items.map((m) => [m.seq, m.bodyMd])).toEqual([
      [10, "m10"],
      [11, "고침"],
    ]);
    expect(getTimeline(queryClient, CH2, CH2)).toBeUndefined();
  });
});

describe("메시지 수정·삭제(스펙 5.5·5.6)", () => {
  it("답글을 모두 지운 루트의 message.updated(threadSummary 없음)는 세션·스레드 캐시의 요약을 지운다", () => {
    const { fake, queryClient } = setup();
    const summary = { count: 1, lastAt: "2027-01-15T09:00:00.000Z", agentIds: [] };
    const root = msg(2, { threadSummary: summary });
    seed(queryClient, [msg(1), root]);
    queryClient.setQueryData(qk.thread(CH, CH, root.id), threadFromPage(undefined, root, [], false));
    fake.serverEmit("message.updated", { message: msg(2) });
    expect(
      getTimeline(queryClient, CH, CH)?.items.find((m) => m.id === root.id)?.threadSummary,
    ).toBeUndefined();
    expect(getThread(queryClient, CH, CH, root.id)?.items[0]?.threadSummary).toBeUndefined();
  });

  it("message.updated 는 링크 카드 캐시가 받아 둔 글을 갈아 끼운다 — 고친 본문·지운 글, 못 읽는 글(null)·받지 않은 글은 그대로", () => {
    const { fake, queryClient } = setup();
    seed(queryClient);
    const view = (m: Message) => ({
      message: m,
      channelKind: "channel" as const,
      channelName: "general",
      conversationTitle: "이전 대화",
    });
    const hidden = msg(1);
    queryClient.setQueryData(["message", msg(2).id], view(msg(2, { bodyMd: "옛 본문" })));
    queryClient.setQueryData(["message", hidden.id], null);
    const linked = () =>
      queryClient.getQueryData<{ message: Message; channelName: string }>(["message", msg(2).id]);

    fake.serverEmit("message.updated", {
      message: msg(2, { bodyMd: "고친 본문", editedAt: "2027-01-15T09:00:00.000Z" }),
    });
    expect(linked()?.message.bodyMd).toBe("고친 본문");
    expect(linked()?.channelName).toBe("general");

    fake.serverEmit("message.updated", {
      message: msg(2, { bodyMd: "", deletedAt: "2027-01-15T09:00:00.000Z" }),
    });
    expect(linked()?.message).toMatchObject({ bodyMd: "", deletedAt: "2027-01-15T09:00:00.000Z" });

    fake.serverEmit("message.updated", { message: msg(1, { bodyMd: "고침" }) });
    fake.serverEmit("message.updated", { message: msg(3, { bodyMd: "새것" }) });
    expect(queryClient.getQueryData(["message", hidden.id])).toBeNull();
    expect(queryClient.getQueryState(["message", msg(3).id])).toBeUndefined();
  });

  it("지운 에이전트 답의 message.updated 는 그 런의 텍스트·추론 글을 비우고 런 이벤트 쿼리를 버린다 — 다른 런은 그대로", () => {
    const { fake, queryClient } = setup();
    seed(queryClient);
    const other = uid(102);
    fake.serverEmit("run.state", { run: runState({ status: "streaming" }) });
    fake.serverEmit("run.state", { run: runState({ id: other, status: "streaming" }) });
    fake.serverEmit("run.event", { event: textDelta(1, "지울 답") });
    fake.serverEmit("run.event", { event: textDelta(1, "남을 답", other) });
    queryClient.setQueryData(qk.runEvents(RUN), [textDelta(1, "지울 답")]);
    queryClient.setQueryData(qk.runEvents(other), [textDelta(1, "남을 답", other)]);

    fake.serverEmit("message.updated", {
      message: msg(3, {
        authorType: "agent",
        authorId: AGENT,
        runId: RUN,
        bodyMd: "",
        deletedAt: "2027-01-15T09:00:00.000Z",
      }),
    });
    expect(useRunStore.getState().runs[RUN]?.text).toBe("");
    expect(useRunStore.getState().runs[other]?.text).toBe("남을 답");
    expect(queryClient.getQueryData(qk.runEvents(RUN))).toBeUndefined();
    expect(queryClient.getQueryData(qk.runEvents(other))).toBeDefined();
  });

  it("다시 붙으면 보고 있지 않은 세션·스레드 캐시를 낡게 둔다 — 끊긴 사이의 고침·지움을 열 때 메운다. 보고 있는 세션은 refreshWatched 몫, 처음 붙을 때는 아니다", () => {
    const { fake, queryClient } = setup();
    const B = uid(3_001);
    seed(queryClient);
    seed(queryClient, [msg(5, { conversationId: B, id: uid(30_005) })], CH, B);
    seed(queryClient, [msg(1, { channelId: CH2, id: uid(20_001) })], CH2);
    queryClient.setQueryData(qk.thread(CH, CH, msg(1).id), threadFromPage(undefined, msg(1), [], false));
    const viewing = new QueryObserver(queryClient, {
      queryKey: qk.timeline(CH, CH),
      queryFn: () => new Promise<never>(() => undefined),
      staleTime: Infinity,
    });
    const unsubscribe = viewing.subscribe(() => undefined);
    const stale = () =>
      [qk.timeline(CH, CH), qk.timeline(CH, B), qk.timeline(CH2, CH2), qk.thread(CH, CH, msg(1).id)].map(
        (key) => queryClient.getQueryState(key)?.isInvalidated,
      );
    try {
      fake.serverEmit("connect");
      expect(stale()).toEqual([false, false, false, false]);
      fake.serverEmit("disconnect", "transport close");
      fake.serverEmit("connect");
      expect(stale()).toEqual([false, true, true, true]);
    } finally {
      unsubscribe();
    }
  });
});

describe("결과로 가기(around)로 갈아 끼운 뒤의 wire 이벤트", () => {
  const ROOT = msg(1);
  const reply = (seq: number) => msg(seq, { threadRootId: ROOT.id });
  /** 구독한 채널(루트 40·44, 끝 46)을 루트 5·9·12 의 around 페이지로 — 더 새것이 있어 떨어진 창이다 */
  function jumped(hasMoreAfter = true) {
    const t = setup();
    seed(t.queryClient, [msg(40), msg(44)]);
    updateTimeline(t.queryClient, CH, CH, (x) => ({ ...x, lastSeq: 46 }));
    setChannelSeq(t.queryClient, CH, 46);
    updateTimeline(t.queryClient, CH, CH, (x) =>
      jumpAround(x, { messages: [msg(5), msg(9), msg(12)], hasMore: true, hasMoreAfter }),
    );
    return { ...t, catchUp: vi.spyOn(t.subscriptions, "catchUp").mockResolvedValue() };
  }

  it("다음 seq 는 빈틈이 아니다 — 창보다 새 루트는 목록에 넣지 않고 lastSeq 만, 답글도 seq 만", () => {
    const { fake, queryClient, catchUp } = jumped();
    fake.serverEmit("message.created", { message: msg(47) });
    fake.serverEmit("message.created", { message: reply(48) });
    fake.serverEmit("message.created", { message: msg(49) });

    expect(catchUp).not.toHaveBeenCalled();
    expect(seqs(queryClient)).toEqual([5, 9, 12]);
    expect(getTimeline(queryClient, CH, CH)?.lastSeq).toBe(49);
  });

  it("창 안 루트의 수정(message.updated)은 그대로 반영한다", () => {
    const { fake, queryClient } = jumped();
    fake.serverEmit("message.updated", { message: msg(9, { bodyMd: "고침" }) });
    expect(getTimeline(queryClient, CH, CH)?.items[1]?.bodyMd).toBe("고침");
  });

  it("진짜 빈틈(채널의 끝 + 1 보다 큼)은 여전히 catchUp — 기준은 창의 끝이 아니라 채널의 끝", () => {
    const { fake, queryClient, catchUp } = jumped();
    fake.serverEmit("message.created", { message: msg(50) });
    expect(catchUp).toHaveBeenCalledWith(CH);
    expect(seqs(queryClient)).toEqual([5, 9, 12]);
  });

  it("재동기화(lastSeq 구독)가 창보다 새 루트를 돌려줘도 창에 붙이지 않는다 — 이어 받기는 창의 끝에서", async () => {
    const { fake, queryClient, catchUp } = jumped();
    catchUp.mockRestore();
    fake.onAck("channel.subscribe", () =>
      ok<ChannelSubscribeResult>({
        tasks: [],
        messages: [msg(47), reply(48)],
        hasMore: false,
        latestSeq: 48,
        activeRuns: [],
        pendingApprovals: [],
      }),
    );
    fake.serverEmit("message.created", { message: msg(50) });
    await vi.waitFor(() => expect(getTimeline(queryClient, CH, CH)?.lastSeq).toBe(48));
    expect(fake.sentOf("channel.subscribe")).toEqual([{ channelId: CH, lastSeq: 46 }]);
    expect(seqs(queryClient)).toEqual([5, 9, 12]);
    expect(getTimeline(queryClient, CH, CH)?.hasNewer).toBe(true);
  });

  it("페이지가 끝까지 닿았으면(hasMoreAfter 없음) 새 루트는 끝에 붙는다", () => {
    const { fake, queryClient, catchUp } = jumped(false);
    fake.serverEmit("message.created", { message: msg(47) });
    expect(catchUp).not.toHaveBeenCalled();
    expect(seqs(queryClient)).toEqual([5, 9, 12, 40, 44, 47]);
  });
});

describe("스레드 답글 이벤트(스레드·검색 스펙 4.1 — 채널 룸 하나로 받아 웹이 나눈다)", () => {
  const ROOT = msg(1);
  const reply = (seq: number, over: Parameters<typeof msg>[1] = {}) =>
    msg(seq, { threadRootId: ROOT.id, ...over });
  const summary = (count: number) => ({ count, lastAt: msg(9).createdAt, agentIds: [] });
  /** 연 스레드(REST 로 받은 첫 페이지) */
  const openThread = (qc: QueryClient, messages = [ROOT, reply(2)]) =>
    qc.setQueryData(qk.thread(CH, CH, ROOT.id), threadFromPage(undefined, ROOT, messages, false));
  const threadSeqs = (qc: QueryClient) => getThread(qc, CH, CH, ROOT.id)?.items.map((m) => m.seq);

  it("답글은 채널 타임라인에 넣지 않고 lastSeq 만 올린다 — 연 스레드 캐시에 넣는다", () => {
    const { fake, queryClient, subscriptions } = setup();
    const catchUp = vi.spyOn(subscriptions, "catchUp").mockResolvedValue();
    seed(
      queryClient,
      [ROOT, reply(2)].filter((m) => !m.threadRootId),
    );
    openThread(queryClient);
    // 채널 lastSeq 는 1(루트만 받았다) — 답글 2 는 이미 스레드에 있다
    fake.serverEmit("message.created", { message: reply(2) });
    fake.serverEmit("message.created", { message: reply(3) });

    expect(seqs(queryClient)).toEqual([1]);
    expect(getTimeline(queryClient, CH, CH)?.lastSeq).toBe(3);
    expect(threadSeqs(queryClient)).toEqual([1, 2, 3]);
    expect(catchUp).not.toHaveBeenCalled();
  });

  it("채널에도 보낸 답글은 세션 타임라인과 연 스레드 둘 다에 넣고, 수정(반응)은 둘 다 바꾼다", () => {
    const { fake, queryClient } = setup();
    seed(queryClient, [ROOT]);
    openThread(queryClient, [ROOT]);
    const also = reply(2, { alsoInChannel: true });
    fake.serverEmit("message.created", { message: also });

    expect(seqs(queryClient)).toEqual([1, 2]);
    expect(threadSeqs(queryClient)).toEqual([1, 2]);
    const reactions = [{ emoji: "👍" as const, count: 1, userIds: [uid(77)] }];
    fake.serverEmit("message.updated", { message: { ...also, reactions } });
    expect(getTimeline(queryClient, CH, CH)?.items[1]?.reactions).toEqual(reactions);
    expect(getThread(queryClient, CH, CH, ROOT.id)?.items[1]?.reactions).toEqual(reactions);
  });

  it("뒤늦게 채널에도 올린 답글(message.updated, 지난 seq)은 세션 타임라인 적재 범위 안이면 새로 넣는다 — 범위 밖(더 옛것)은 넣지 않는다", () => {
    const { fake, queryClient } = setup();
    seed(queryClient, [msg(5), msg(9)]);
    updateTimeline(queryClient, CH, CH, (x) => ({ ...x, hasOlder: true }));
    setChannelSeq(queryClient, CH, 12);
    fake.serverEmit("message.updated", { message: reply(7, { alsoInChannel: true }) });
    fake.serverEmit("message.updated", { message: reply(3, { alsoInChannel: true }) });
    expect(seqs(queryClient)).toEqual([5, 7, 9]);
    expect(getTimeline(queryClient, CH, CH)?.items[1]?.alsoInChannel).toBe(true);
  });

  it("답글 뒤의 루트는 빈틈이 아니다 — 루트만 든 타임라인에서 거짓 빈틈을 내지 않는다", () => {
    const { fake, queryClient, subscriptions } = setup();
    const catchUp = vi.spyOn(subscriptions, "catchUp").mockResolvedValue();
    seed(queryClient, [ROOT]);

    fake.serverEmit("message.created", { message: reply(2) });
    fake.serverEmit("message.created", { message: reply(3) });
    fake.serverEmit("message.created", { message: msg(4) });

    expect(catchUp).not.toHaveBeenCalled();
    expect(seqs(queryClient)).toEqual([1, 4]);
  });

  it("답글로도 빈틈은 잡는다 — 앞의 seq 를 놓쳤으면 catchUp", () => {
    const { fake, queryClient, subscriptions } = setup();
    const catchUp = vi.spyOn(subscriptions, "catchUp").mockResolvedValue();
    seed(queryClient, [ROOT]);
    openThread(queryClient, [ROOT]);

    fake.serverEmit("message.created", { message: reply(5) });

    expect(catchUp).toHaveBeenCalledWith(CH);
    expect(threadSeqs(queryClient)).toEqual([1]);
  });

  it("연 적 없는 스레드의 답글은 버린다 — 스레드 캐시를 만들지 않는다", () => {
    const { fake, queryClient } = setup();
    seed(queryClient, [ROOT]);
    fake.serverEmit("message.created", { message: reply(2) });
    expect(getThread(queryClient, CH, CH, ROOT.id)).toBeUndefined();
  });

  it("루트 message.updated(요약)는 채널 캐시의 루트를, 연 스레드의 루트도 바꾼다", () => {
    const { fake, queryClient } = setup();
    seed(queryClient, [ROOT]);
    openThread(queryClient);
    fake.serverEmit("message.updated", { message: msg(1, { threadSummary: summary(2) }) });

    expect(getTimeline(queryClient, CH, CH)?.items[0]?.threadSummary).toEqual(summary(2));
    expect(getThread(queryClient, CH, CH, ROOT.id)?.items[0]?.threadSummary).toEqual(summary(2));
  });

  it("적재 범위 밖의 루트 수정도 연 스레드의 루트는 바꾼다(채널 목록에는 넣지 않는다)", () => {
    const { fake, queryClient } = setup();
    seed(queryClient, [msg(10), msg(11)]);
    openThread(queryClient);
    fake.serverEmit("message.updated", { message: msg(1, { bodyMd: "고침" }) });

    expect(seqs(queryClient)).toEqual([10, 11]);
    expect(getThread(queryClient, CH, CH, ROOT.id)?.items[0]?.bodyMd).toBe("고침");
  });

  it("답글 message.updated(카드 상호작용)는 스레드 캐시의 그 답글을 바꾼다 — 채널 목록은 그대로", () => {
    const { fake, queryClient } = setup();
    seed(queryClient, [ROOT]);
    setChannelSeq(queryClient, CH, 2);
    openThread(queryClient);
    fake.serverEmit("message.updated", { message: reply(2, { bodyMd: "고친 답글" }) });

    expect(seqs(queryClient)).toEqual([1]);
    expect(getThread(queryClient, CH, CH, ROOT.id)?.items[1]?.bodyMd).toBe("고친 답글");
  });

  it("과거가 남은 스레드에서 가장 옛 답글보다 앞 답글의 수정은 넣지 않는다 — 범위 안 수정은 넣는다", () => {
    const { fake, queryClient } = setup();
    seed(queryClient, [ROOT]);
    setChannelSeq(queryClient, CH, 11);
    queryClient.setQueryData(
      qk.thread(CH, CH, ROOT.id),
      threadFromPage(undefined, ROOT, [reply(10), reply(11)], true),
    );

    fake.serverEmit("message.updated", { message: reply(5, { bodyMd: "옛 답글 고침" }) });
    expect(threadSeqs(queryClient)).toEqual([1, 10, 11]);

    fake.serverEmit("message.updated", { message: reply(11, { bodyMd: "고친 답글" }) });
    expect(getThread(queryClient, CH, CH, ROOT.id)?.items[2]?.bodyMd).toBe("고친 답글");
  });

  describe("스레드 REST 가 도는 사이 온 답글이 스레드에 남는다(p4t-t6 리뷰 I1)", () => {
    /** 스레드 REST 를 약속으로 막는다 — 응답은 그 요청 때의 스냅숏(루트·답글 2) */
    function gateThreadRest() {
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          calls.push(String(input));
          await gate;
          return new Response(JSON.stringify({ root: ROOT, messages: [reply(2)], hasMore: false }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }),
      );
      return { open, calls };
    }
    afterEach(() => vi.unstubAllGlobals());

    it("첫 열기 — 캐시가 없어도 받는 중이면 그 사이 답글을 결과에 얹는다", async () => {
      const { fake, queryClient, subscriptions } = setup();
      const catchUp = vi.spyOn(subscriptions, "catchUp").mockResolvedValue();
      seed(queryClient, [ROOT]);
      setChannelSeq(queryClient, CH, 2);
      const rest = gateThreadRest();

      const loading = queryClient.fetchQuery(threadQuery(queryClient, CH, CH, ROOT.id));
      await vi.waitFor(() => expect(rest.calls).toHaveLength(1));
      fake.serverEmit("message.created", { message: reply(3) });
      rest.open();
      await loading;

      expect(threadSeqs(queryClient)).toEqual([1, 2, 3]);
      expect(catchUp).not.toHaveBeenCalled();
    });

    it("다시 받기(invalidate) — 옛 캐시에 들어간 답글을 새 페이지가 지우지 않는다", async () => {
      const { fake, queryClient } = setup();
      seed(queryClient, [ROOT]);
      setChannelSeq(queryClient, CH, 2);
      const first = gateThreadRest();
      first.open();
      await queryClient.fetchQuery(threadQuery(queryClient, CH, CH, ROOT.id));
      expect(threadSeqs(queryClient)).toEqual([1, 2]);

      const rest = gateThreadRest();
      const again = queryClient.invalidateQueries({ queryKey: qk.threads(CH, CH), refetchType: "all" });
      await vi.waitFor(() => expect(rest.calls).toHaveLength(1));
      fake.serverEmit("message.created", { message: reply(3) });
      expect(threadSeqs(queryClient)).toEqual([1, 2, 3]);
      rest.open();
      await again;

      expect(threadSeqs(queryClient)).toEqual([1, 2, 3]);
    });

    it("받는 중 온 수정도 순서대로 얹는다 — 스냅숏의 옛 본문이 이기지 않는다", async () => {
      const { fake, queryClient } = setup();
      seed(queryClient, [ROOT]);
      setChannelSeq(queryClient, CH, 2);
      const rest = gateThreadRest();

      const loading = queryClient.fetchQuery(threadQuery(queryClient, CH, CH, ROOT.id));
      await vi.waitFor(() => expect(rest.calls).toHaveLength(1));
      fake.serverEmit("message.updated", { message: reply(2, { bodyMd: "고친 답글" }) });
      rest.open();
      await loading;

      expect(getThread(queryClient, CH, CH, ROOT.id)?.items[1]?.bodyMd).toBe("고친 답글");
    });
  });
});

describe("런 이벤트", () => {
  it("tasks.updated 는 그 대화의 백그라운드 작업을 바꿔 끼운다", () => {
    const { fake } = setup();
    const task = {
      taskId: "t1",
      kind: "shell" as const,
      description: "pnpm dev",
      startedAt: "2027-01-15T08:00:00.000Z",
      originRunId: RUN,
    };
    fake.serverEmit("tasks.updated", {
      channelId: CH,
      conversationId: CH,
      runnerConnected: true,
      tasks: [task],
    });
    expect(useBackgroundTaskStore.getState().byChannel[CH]?.[CH]).toEqual({
      conversationId: CH,
      runnerConnected: true,
      tasks: [task],
    });
    fake.serverEmit("tasks.updated", { channelId: CH, conversationId: CH, runnerConnected: true, tasks: [] });
    expect(useBackgroundTaskStore.getState().byChannel[CH]).toEqual({});
  });

  it("run.state 는 applyState, run.event 는 applyEvent", () => {
    const { fake } = setup();
    fake.serverEmit("run.state", { run: runState({ status: "queued" }) });
    fake.serverEmit("run.state", { run: runState({ status: "streaming" }) });
    fake.serverEmit("run.event", { event: textDelta(1, "안") });
    fake.serverEmit("run.event", { event: textDelta(2, "녕") });

    expect(useRunStore.getState().runs[RUN]).toMatchObject({
      state: { status: "streaming" },
      text: "안녕",
      lastEventSeq: 2,
    });
  });

  it("run.state resync(소켓 재생으로 물러난 때): afterSeq = lastEventSeq 로 재생해 이벤트마다 이어 붙인다 — 앞 텍스트를 잃지 않는다", async () => {
    const { fake } = setup();
    fake.serverEmit("run.state", { run: runState() });
    fake.serverEmit("run.event", { event: textDelta(1, "안") });
    fake.serverEmit("run.event", { event: textDelta(2, "녕") });
    fake.onAck("run.events.replay", () =>
      ok({ run: runState(), events: [textDelta(3, "하"), textDelta(4, "세")] }),
    );

    fake.serverEmit("run.state", { run: runState(), resync: true });

    await vi.waitFor(() => expect(useRunStore.getState().runs[RUN]?.text).toBe("안녕하세"));
    expect(fake.sentOf("run.events.replay")).toEqual([{ runId: RUN, afterSeq: 2 }]);
    expect(useRunStore.getState().runs[RUN]?.lastEventSeq).toBe(4);
  });

  it("끝난 런의 resync 는 이미 내린 버블을 되살리지 않는다 — 보는 화면이 없으면 재생도 청하지 않는다", () => {
    const { fake } = setup();
    fake.serverEmit("run.state", { run: runState({ status: "done" }), resync: true });
    expect(useRunStore.getState().runs[RUN]).toBeUndefined();
    expect(fake.sentOf("run.events.replay")).toEqual([]);
    // 도는 런이면 모르던 것이어도 지금처럼 들인다
    fake.serverEmit("run.state", { run: runState(), resync: true });
    expect(useRunStore.getState().runs[RUN]).toBeDefined();
  });

  describe("열린 활동 카드·서브에이전트 패널이 보는 런", () => {
    const inner = (seq: number) =>
      runEvent({
        type: "TOOL_CALL_START",
        seq,
        subagentRunId: uid(401),
        toolCallId: `x${seq}`,
        toolCallName: "Read",
      });
    const seqsOf = (qc: QueryClient) => qc.getQueryData<RunEvent[]>(qk.runEvents(RUN))?.map((e) => e.seq);
    /** 그 런의 이벤트를 받아 두고 보고 있는 화면 */
    function watch(qc: QueryClient, events: RunEvent[]) {
      const queryFn = vi.fn(async () => events);
      qc.setQueryData(qk.runEvents(RUN), events);
      const off = new QueryObserver(qc, {
        queryKey: qk.runEvents(RUN),
        queryFn,
        staleTime: Infinity,
      }).subscribe(() => undefined);
      detachers.push(off);
      return queryFn;
    }

    it("끝난 런의 resync 면 받아 둔 마지막 seq 뒤를 안의 활동까지 받아 잇는다", async () => {
      const { fake, queryClient } = setup();
      watch(queryClient, [inner(1), inner(2)]);
      const calls = stubRunEvents(() => [inner(3), inner(4)]);
      fake.serverEmit("run.state", { run: runState({ status: "done" }), resync: true });
      await vi.waitFor(() => expect(seqsOf(queryClient)).toEqual([1, 2, 3, 4]));
      expect(calls).toEqual([`/api/v1/orgs/default/runs/${RUN}/events?subagents=1&afterSeq=2`]);
      expect(useRunStore.getState().runs[RUN]).toBeUndefined();
    });

    it("이어 받기가 실패하면 처음부터 다시 받는다", async () => {
      const { fake, queryClient } = setup();
      const queryFn = watch(queryClient, [inner(1)]);
      stubRunEvents(() => undefined);
      fake.serverEmit("run.state", { run: runState({ status: "done" }), resync: true });
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
    });

    /** 손으로 놓는 이벤트 요청으로 처음 받기를 하는 화면 */
    function load(qc: QueryClient) {
      const answers: Array<(events: RunEvent[]) => void> = [];
      const off = new QueryObserver(qc, {
        queryKey: qk.runEvents(RUN),
        queryFn: () => new Promise<RunEvent[]>((resolve) => answers.push(resolve)),
        staleTime: Infinity,
      }).subscribe(() => undefined);
      detachers.push(off);
      return answers;
    }
    const subscribed = () =>
      ok<ChannelSubscribeResult>({
        tasks: [],
        messages: [],
        hasMore: false,
        latestSeq: 0,
        activeRuns: [],
        pendingApprovals: [],
      });
    const removed = (seq = 1) => ({
      message: msg(seq, {
        authorType: "agent",
        authorId: AGENT,
        runId: RUN,
        bodyMd: "",
        deletedAt: "2027-01-15T09:00:00.000Z",
      }),
    });

    it("구독 응답을 받으면 잇는다 — 처음 붙을 때, 채널을 옮길 때, 다시 붙을 때 모두", async () => {
      const { fake, queryClient, subscriptions } = setup();
      fake.onAck("channel.subscribe", subscribed);
      watch(queryClient, [inner(1)]);
      let seq = 1;
      const calls = stubRunEvents(() => [inner(++seq)]);
      // 붙기 전에 들어간 채널은 붙은 뒤 구독한다
      fake.socket.connected = false;
      await subscriptions.enter(CH);
      expect(calls).toEqual([]);
      fake.socket.connected = true;
      fake.serverEmit("connect");
      await vi.waitFor(() => expect(seqsOf(queryClient)).toEqual([1, 2]));
      await subscriptions.enter(CH2);
      await vi.waitFor(() => expect(seqsOf(queryClient)).toEqual([1, 2, 3]));
      fake.serverEmit("disconnect", "transport close");
      fake.serverEmit("connect");
      await vi.waitFor(() => expect(seqsOf(queryClient)).toEqual([1, 2, 3, 4]));
      expect(calls).toHaveLength(3);
    });

    it("늘 것이 없으면 화면이 보는 값도 상태도 그대로다", async () => {
      const { fake, queryClient, subscriptions } = setup();
      fake.onAck("channel.subscribe", subscribed);
      const events = [inner(1)];
      queryClient.setQueryData(qk.runEvents(RUN), events);
      const seen = vi.fn();
      const observer = new QueryObserver<RunEvent[]>(queryClient, {
        queryKey: qk.runEvents(RUN),
        queryFn: async () => events,
        staleTime: Infinity,
      });
      detachers.push(observer.subscribe(seen));
      const calls = stubRunEvents(() => []);
      await subscriptions.enter(CH);
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(seen).not.toHaveBeenCalled();
      expect(queryClient.getQueryData(qk.runEvents(RUN))).toBe(events);
    });

    it("처음 받는 중이면 그 응답을 버리고 새로 받는다 — 룸에 들기 전에 읽은 것일 수 있다", async () => {
      const { fake, queryClient, subscriptions } = setup();
      fake.onAck("channel.subscribe", subscribed);
      const answers = load(queryClient);
      expect(answers).toHaveLength(1);
      await subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]?.([inner(1), inner(2)]);
      answers[0]?.([inner(1)]);
      await vi.waitFor(() => expect(seqsOf(queryClient)).toEqual([1, 2]));
    });

    it("다시 받는 중일 때도 새로 받는다 — 늦은 옛 응답이 이은 것을 덮지 않는다", async () => {
      const { fake, queryClient, subscriptions } = setup();
      fake.onAck("channel.subscribe", subscribed);
      queryClient.setQueryData(qk.runEvents(RUN), [inner(1)]);
      const answers = load(queryClient);
      const calls = stubRunEvents(() => [inner(2)]);
      void queryClient.invalidateQueries({ queryKey: qk.runEvents(RUN), exact: true });
      expect(answers).toHaveLength(1);
      await subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]?.([inner(1), inner(2)]);
      answers[0]?.([inner(1)]);
      await vi.waitFor(() => expect(seqsOf(queryClient)).toEqual([1, 2]));
      expect(calls).toEqual([]);
    });

    it("답이 지워지면 지우기 전에 읽은 이어 받기는 버린다", async () => {
      const { fake, queryClient } = setup();
      const secret = runEvent({
        type: "TEXT_MESSAGE_CONTENT",
        seq: 2,
        subagentRunId: uid(401),
        messageId: "s",
        delta: "비밀",
      });
      const queryFn = watch(queryClient, [inner(1)]);
      let answer: (events: RunEvent[]) => void = () => undefined;
      const calls = stubRunEvents(() => new Promise((resolve) => (answer = resolve)));
      fake.serverEmit("run.state", { run: runState({ status: "done" }), resync: true });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      fake.serverEmit("message.updated", removed());
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(seqsOf(queryClient)).toEqual([1]));
      answer([secret]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(seqsOf(queryClient)).toEqual([1]);
    });

    describe("이 탭이 모르는 사이 지워진 답", () => {
      const written = (seq: number) =>
        runEvent({
          type: "TEXT_MESSAGE_CONTENT",
          seq,
          subagentRunId: uid(401),
          messageId: "s",
          delta: "비밀",
        });
      const answerOf = (seq = 1, over: Partial<Message> = {}) =>
        msg(seq, { authorType: "agent", authorId: AGENT, runId: RUN, bodyMd: "비밀 답", ...over });
      const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

      /** 답의 글까지 받아 둔 화면과, 지웠는지(`now.deleted`)에 따라 답하는 서버 */
      function scene({ thread = false } = {}) {
        const s = setup();
        const { fake, queryClient } = s;
        const now = { deleted: false, ack: [] as Message[], hasMore: false };
        const over = thread ? { threadRootId: msg(1).id } : {};
        const current = () => (now.deleted ? { ...removed(2).message, ...over } : answerOf(2, over));
        fake.onAck("channel.subscribe", () =>
          ok<ChannelSubscribeResult>({
            tasks: [],
            messages: now.ack,
            hasMore: now.hasMore,
            latestSeq: 2,
            activeRuns: [],
            pendingApprovals: [],
          }),
        );
        vi.stubGlobal(
          "fetch",
          vi.fn<typeof fetch>(async (input) => {
            const url = String(input);
            if (/\/events/.test(url)) return new Response(JSON.stringify({ events: [] }));
            if (!/\/messages\?/.test(url)) throw new TypeError("offline");
            return new Response(
              JSON.stringify({ messages: thread ? [msg(1)] : [msg(1), current()], hasMore: false }),
            );
          }),
        );
        const page = () => fromLatest(undefined, [msg(1), current()], false);
        const key = thread ? qk.thread(CH, CH, msg(1).id) : qk.timeline(CH, CH);
        queryClient.setQueryData(key, page());
        setChannelSeq(queryClient, CH, 2);
        detachers.push(
          new QueryObserver(queryClient, {
            queryKey: key,
            queryFn: async () => page(),
            staleTime: Infinity,
          }).subscribe(() => undefined),
        );
        const events = [inner(1), written(2)];
        const reload = watch(queryClient, events);
        reload.mockImplementation(async () => (now.deleted ? [inner(1)] : events));
        const forgotten = vi.fn();
        detachers.push(onTextForgotten(RUN, forgotten));
        const reconnect = async (between: () => void = () => undefined) => {
          fake.socket.connected = false;
          fake.serverEmit("disconnect", "transport close");
          between();
          fake.socket.connected = true;
          fake.serverEmit("connect");
          await flush();
        };
        return { ...s, now, reload, forgotten, reconnect };
      }

      it("끊긴 사이 지워졌으면 다시 붙을 때 기록·생각 글·모아 둔 이벤트를 걷는다 — 다음에 또 붙어도 다시 받지 않는다", async () => {
        const { fake, queryClient, subscriptions, now, reload, forgotten, reconnect } = scene();
        fake.serverEmit("run.state", { run: runState({ status: "queued" }) });
        fake.serverEmit("run.event", {
          event: runEvent({ type: "REASONING_MESSAGE_CONTENT", seq: 1, messageId: "r", delta: "비밀" }),
        });
        fake.serverEmit("run.event", { event: runEvent({ type: "RUN_FINISHED", messageIds: [], seq: 2 }) });
        await subscriptions.enter(CH);
        await reconnect();
        expect(reload).not.toHaveBeenCalled();
        expect(forgotten).not.toHaveBeenCalled();
        expect(useRunStore.getState().activity[RUN]?.events).toHaveLength(1);

        await reconnect(() => (now.deleted = true));
        expect(getTimeline(queryClient, CH, CH)?.items[1]?.bodyMd).toBe("");
        expect(seqsOf(queryClient)).toEqual([1]);
        expect(forgotten).toHaveBeenCalledTimes(1);
        expect(useRunStore.getState().activity[RUN]?.events).toEqual([]);
        expect(reload).toHaveBeenCalledTimes(1);

        await reconnect();
        expect(reload).toHaveBeenCalledTimes(1);
      });

      it("끊긴 사이 올라왔다 지워진 답은 이어 받기 응답에서 찾는다 — 캐시에 없던 스레드 답글이어도", async () => {
        const { queryClient, subscriptions, now, reload, forgotten, reconnect } = scene();
        await subscriptions.enter(CH);
        await reconnect(() => {
          now.ack = [{ ...removed(3).message, threadRootId: msg(1).id }];
          reload.mockImplementation(async () => [inner(1)]);
        });
        expect(forgotten).toHaveBeenCalledTimes(1);
        expect(seqsOf(queryClient)).toEqual([1]);
      });

      it("열린 스레드의 답이면 그 스레드를 다시 받을 때 걷는다", async () => {
        const { queryClient, subscriptions, now, forgotten, reconnect } = scene({ thread: true });
        await subscriptions.enter(CH);
        await reconnect();
        expect(forgotten).not.toHaveBeenCalled();
        await reconnect(() => (now.deleted = true));
        expect(forgotten).toHaveBeenCalledTimes(1);
        expect(seqsOf(queryClient)).toEqual([1]);
      });

      it("재동기화가 넘쳐(hasMore) 세션을 통째로 다시 받아도 걷는다", async () => {
        const { queryClient, subscriptions, now, forgotten, reconnect } = scene();
        await subscriptions.enter(CH);
        await reconnect(() => {
          now.deleted = true;
          now.hasMore = true;
        });
        expect(forgotten).toHaveBeenCalledTimes(1);
        expect(seqsOf(queryClient)).toEqual([1]);
      });

      it("REST 가 지움을 먼저 알린 뒤 온 옛 글도 걷는다 — 뒤따라온 message.updated 로든, 그것이 닿기 전에 끊겼으면 다시 붙을 때든", async () => {
        const { fake, subscriptions, now, forgotten, reconnect } = scene();
        now.deleted = true;
        await subscriptions.enter(CH);
        await flush();
        expect(forgotten).toHaveBeenCalledTimes(1);
        fake.serverEmit("run.event", { event: written(3) });
        fake.serverEmit("message.updated", removed(2));
        expect(forgotten).toHaveBeenCalledTimes(2);
        fake.serverEmit("run.event", { event: written(4) });
        await reconnect();
        expect(forgotten).toHaveBeenCalledTimes(3);
      });
    });
  });

  it("run.state 없이 끝난 런에 이어 온 run.event 는 버블을 만들지 않는다", () => {
    const { fake } = setup();
    fake.serverEmit("run.event", {
      event: runEvent({ type: "SUBAGENT_FINISHED", seq: 9, subagentRunId: uid(401) }),
    });
    expect(useRunStore.getState().runs).toEqual({});
  });

  describe("입장 재생은 REST 로 — 서브에이전트 안의 활동은 받지 않는다", () => {
    const inner = (seq: number) =>
      runEvent({
        type: "TEXT_MESSAGE_CONTENT",
        seq,
        subagentRunId: uid(401),
        messageId: "s",
        delta: "속글",
      });
    const subscribed = (activeRuns: RunState[]) =>
      ok<ChannelSubscribeResult>({
        tasks: [],
        messages: [],
        hasMore: false,
        latestSeq: 0,
        activeRuns,
        pendingApprovals: [],
      });
    /** 답을 손으로 놓는 REST */
    function pendingRest() {
      const answers: Array<(events: RunEvent[] | undefined) => void> = [];
      const calls = stubRunEvents(() => new Promise((resolve) => answers.push(resolve)));
      return { answers, calls };
    }
    const view = () => useRunStore.getState().runs[RUN];

    it("재생보다 먼저 온 큰 seq(소속 붙은 것 포함)가 뒤늦은 본 답을 밀어내지 않는다 — 뒤섞여 와도 seq 순", async () => {
      const { fake, subscriptions } = setup();
      fake.onAck("channel.subscribe", () => subscribed([runState()]));
      const { answers, calls } = pendingRest();
      const entering = subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      fake.serverEmit("run.event", { event: inner(9) });
      fake.serverEmit("run.event", { event: textDelta(8, "d") });
      fake.serverEmit("run.event", { event: textDelta(3, "c") });
      expect(view()).toMatchObject({ text: "", lastEventSeq: 0 });
      answers[0]?.([textDelta(1, "a"), textDelta(2, "b"), textDelta(3, "c")]);
      await entering;
      expect(view()).toMatchObject({ text: "abcd", lastEventSeq: 9 });
      expect(calls).toEqual([`/api/v1/orgs/default/runs/${RUN}/events?afterSeq=0`]);
      expect(fake.sentOf("run.events.replay")).toEqual([]);
    });

    it("재생 도중 런이 끝나면 끝난 상태로 쌓고, 이미 내린 런이면 되살리지 않는다", async () => {
      const { fake, subscriptions } = setup();
      fake.onAck("channel.subscribe", () => subscribed([runState(), runState({ id: uid(102) })]));
      const { answers } = pendingRest();
      const entering = subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      fake.serverEmit("run.event", { event: runEvent({ type: "RUN_FINISHED", seq: 3, messageIds: [] }) });
      fake.serverEmit("run.state", { run: runState({ status: "done" }) });
      useRunStore.getState().remove(uid(102));
      answers[0]?.([textDelta(1, "a"), textDelta(2, "b")]);
      answers[1]?.([textDelta(1, "x", uid(102))]);
      await entering;
      expect(view()).toMatchObject({ state: { status: "done" }, text: "ab" });
      expect(useRunStore.getState().activity[RUN]?.complete).toBe(true);
      expect(useRunStore.getState().runs[uid(102)]).toBeUndefined();
    });

    it("채널을 떠났다 돌아온 사이 늦게 온 옛 응답은 새 재생을 덮지 않는다", async () => {
      const { fake, subscriptions } = setup();
      fake.onAck("channel.subscribe", () => subscribed([runState()]));
      const { answers } = pendingRest();
      const first = subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      subscriptions.leave(CH);
      const second = subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]?.([textDelta(1, "a"), textDelta(2, "b"), textDelta(3, "c")]);
      await second;
      answers[0]?.([textDelta(1, "a")]);
      await first;
      expect(view()).toMatchObject({ text: "abc", lastEventSeq: 3 });
    });

    it("REST 가 실패하면 소켓 재생으로 물러난다", async () => {
      const { fake, subscriptions } = setup();
      fake.onAck("channel.subscribe", () => subscribed([runState()]));
      stubRunEvents(() => undefined);
      fake.onAck("run.events.replay", () => ok({ run: runState(), events: [textDelta(1, "a"), inner(2)] }));
      await subscriptions.enter(CH);
      expect(fake.sentOf("run.events.replay")).toEqual([{ runId: RUN, afterSeq: 0 }]);
      expect(view()).toMatchObject({ text: "a", lastEventSeq: 2 });
    });

    it("재생 도중 소켓이 끊기고 REST 도 실패하면 매달리지 않고 모아 둔 것을 흘린다 — 다시 붙으면 처음부터 쌓는다", async () => {
      const { fake, subscriptions } = setup();
      fake.onAck("channel.subscribe", () => subscribed([runState()]));
      const { answers } = pendingRest();
      const entering = subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      fake.serverEmit("run.event", { event: textDelta(3, "c") });
      fake.socket.connected = false;
      answers[0]?.(undefined);
      await entering;
      expect(fake.sentOf("run.events.replay")).toEqual([]);
      expect(view()?.text).toBe("c");
      fake.socket.connected = true;
      const again = subscriptions.resubscribeAll();
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]?.([textDelta(1, "a"), textDelta(2, "b"), textDelta(3, "c")]);
      await again;
      expect(view()).toMatchObject({ text: "abc", lastEventSeq: 3 });
    });

    it("입장 재생 중에 resync 가 오면 처음부터 새로 받는다 — 늦은 옛 응답이 가운데를 비우지 않는다", async () => {
      const { fake, subscriptions } = setup();
      fake.onAck("channel.subscribe", () => subscribed([runState()]));
      // 앞 연결에서 재생을 못 마쳐 가운데가 빈 채 남은 글 — 가진 것 뒤만 받으면 메워지지 않는다
      useRunStore.getState().applyState(runState());
      useRunStore.getState().applyEvent(textDelta(2, "2"));
      const { answers, calls } = pendingRest();
      const entering = subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      // 서버가 막힌 소켓에 3·4 를 버렸다
      fake.serverEmit("run.state", { run: runState(), resync: true });
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      expect(calls[1]).toBe(`/api/v1/orgs/default/runs/${RUN}/events?afterSeq=0`);
      answers[1]?.([1, 2, 3, 4].map((n) => textDelta(n, String(n))));
      await vi.waitFor(() => expect(view()?.text).toBe("1234"));
      fake.serverEmit("run.event", { event: textDelta(5, "5") });
      answers[0]?.([1, 2].map((n) => textDelta(n, String(n))));
      await entering;
      expect(view()).toMatchObject({ text: "12345", lastEventSeq: 5 });
    });

    it("끊긴 소켓의 재생이 매달려 있어도 다시 붙은 재생이 끝나면 실시간이 이어진다", async () => {
      const { fake, subscriptions } = setup();
      fake.onAck("channel.subscribe", () => subscribed([runState()]));
      const { answers } = pendingRest();
      const entering = subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      fake.socket.connected = false;
      fake.serverEmit("disconnect", "transport close");
      // 끊기는 대로 놓는다 — 매달린 REST 의 시간 제한을 기다리지 않는다
      const late = new Promise((resolve) => setTimeout(resolve, 1_000, "매달림"));
      expect(await Promise.race([entering, late])).toBeUndefined();
      fake.socket.connected = true;
      const again = subscriptions.resubscribeAll();
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]?.([textDelta(1, "1")]);
      await again;
      fake.serverEmit("run.event", { event: textDelta(2, "2") });
      expect(view()?.text).toBe("12");
    });

    it("답이 지워지면 도는 재생을 버리고 새로 받는다 — 지우기 전에 읽은 글도, 모아 둔 글도 되살아나지 않는다", async () => {
      const { fake, subscriptions } = setup();
      fake.onAck("channel.subscribe", () => subscribed([runState()]));
      const { answers } = pendingRest();
      const entering = subscriptions.enter(CH);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      fake.serverEmit("run.event", { event: textDelta(3, "모아 둔 비밀") });
      fake.serverEmit("message.updated", {
        message: msg(1, {
          authorType: "agent",
          authorId: AGENT,
          runId: RUN,
          bodyMd: "",
          deletedAt: "2027-01-15T09:00:00.000Z",
        }),
      });
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[0]?.([textDelta(1, "비밀")]);
      await entering;
      expect(view()?.text).toBe("");
      // 서버는 지운 글을 빼고 준다 — 그 뒤의 글은 이어진다
      answers[1]?.([runEvent({ type: "TEXT_MESSAGE_START", seq: 1, messageId: "m", role: "assistant" })]);
      fake.serverEmit("run.event", { event: textDelta(4, "다음") });
      await vi.waitFor(() => expect(view()?.text).toBe("다음"));
    });

    it("resync 의 이어 받기도 안의 활동을 빼고 받는다", async () => {
      const { fake } = setup();
      const calls = stubRunEvents(() => [textDelta(7, "녕")]);
      fake.serverEmit("run.state", { run: runState() });
      fake.serverEmit("run.event", { event: textDelta(1, "안") });
      fake.serverEmit("run.state", { run: runState(), resync: true });
      await vi.waitFor(() => expect(view()?.text).toBe("안녕"));
      expect(calls).toEqual([`/api/v1/orgs/default/runs/${RUN}/events?afterSeq=1`]);
      expect(fake.sentOf("run.events.replay")).toEqual([]);
    });
  });

  it("소켓 재생으로 물러난 때도 ack 전에 온 실시간 델타는 모았다가 재생 뒤에 붙인다 — 겹친 seq 는 한 번만", async () => {
    const { fake, subscriptions } = setup();
    let answer: (r: Result<unknown>) => void = () => {};
    fake.onAck("channel.subscribe", () =>
      ok<ChannelSubscribeResult>({
        tasks: [],
        messages: [],
        hasMore: false,
        latestSeq: 0,
        activeRuns: [runState()],
        pendingApprovals: [],
      }),
    );
    fake.onAck("run.events.replay", () => new Promise((resolve) => (answer = resolve)));

    const entering = subscriptions.enter(CH);
    await vi.waitFor(() => expect(fake.sentOf("run.events.replay")).toHaveLength(1));
    // 서버는 재생을 계산한 뒤에도 델타를 흘린다 — seq 3 은 재생에도 실시간에도, seq 4 는 실시간에만
    fake.serverEmit("run.event", { event: textDelta(3, "c") });
    fake.serverEmit("run.event", { event: textDelta(4, "d") });
    answer(ok({ run: runState(), events: [textDelta(1, "a"), textDelta(2, "b"), textDelta(3, "c")] }));
    await entering;

    expect(useRunStore.getState().runs[RUN]).toMatchObject({ text: "abcd", lastEventSeq: 4 });
  });

  it("입장 재생이 실패하면 모아 둔 실시간 델타를 그대로 흘린다", async () => {
    const { fake, subscriptions } = setup();
    let answer: (r: Result<unknown>) => void = () => {};
    fake.onAck("channel.subscribe", () =>
      ok<ChannelSubscribeResult>({
        tasks: [],
        messages: [],
        hasMore: false,
        latestSeq: 0,
        activeRuns: [runState()],
        pendingApprovals: [],
      }),
    );
    fake.onAck("run.events.replay", () => new Promise((resolve) => (answer = resolve)));

    const entering = subscriptions.enter(CH);
    await vi.waitFor(() => expect(fake.sentOf("run.events.replay")).toHaveLength(1));
    fake.serverEmit("run.event", { event: textDelta(3, "c") });
    expect(useRunStore.getState().runs[RUN]?.text).toBe("");
    answer({ ok: false, error: { code: "NOT_FOUND", message: "run not found" } });
    await entering;

    expect(useRunStore.getState().runs[RUN]).toMatchObject({ text: "c", lastEventSeq: 3 });
  });
});

describe("승인 이벤트", () => {
  it("approval.requested·approval.resolved 는 승인 스토어에 넣는다 — 확정이 요구를 덮는다", () => {
    const { fake } = setup();
    fake.serverEmit("approval.requested", { approval: approval() });
    expect(useApprovalStore.getState().byChannel[CH]?.[APPROVAL]?.approval.status).toBe("pending");

    fake.serverEmit("approval.resolved", {
      approval: approval({ status: "allowed", decision: "allow-once", reason: "user" }),
    });
    expect(useApprovalStore.getState().byChannel[CH]?.[APPROVAL]?.approval).toMatchObject({
      status: "allowed",
      decision: "allow-once",
    });
  });

  it("같은 승인이 프레임 둘로 와도 카드는 하나 — 뒤엣것이 빈 자리를 채운다(p2-t6 Ruling C)", () => {
    const { fake } = setup();
    fake.serverEmit("approval.requested", { approval: approval({ toolCallId: undefined, urlPath: "/a" }) });
    fake.serverEmit("approval.requested", {
      approval: approval({ toolCallId: "toolu_9", urlPath: undefined }),
    });

    expect(Object.keys(useApprovalStore.getState().byChannel[CH] ?? {})).toEqual([APPROVAL]);
    expect(useApprovalStore.getState().byChannel[CH]?.[APPROVAL]?.approval).toMatchObject({
      toolCallId: "toolu_9",
      urlPath: "/a",
    });
  });
});

describe("홈", () => {
  const stale = (qc: QueryClient, key: readonly string[]) => qc.getQueryState(key)?.isInvalidated === true;
  const held = () => {
    const s = setup();
    for (const key of [APPROVALS, RECENT]) s.queryClient.setQueryData(key, []);
    return s;
  };
  const APPROVALS = ["home", "approvals"];
  const RECENT = ["home", "conversations"];

  it.each([
    ["승인이 생겼다", "approval.requested", { approval: approval() }],
    ["승인이 끝났다", "approval.resolved", { approval: approval({ status: "expired" }) }],
    ["답할 차례가 바뀌었다", "channel.work", { channelId: CH, agentIds: [], needsReply: true }],
    ["누구의 역할이 바뀌었다", "people.changed", { people: [] }],
    ["에이전트의 DM 허용이 바뀌었다", "agents.changed", {}],
    ["비공개 채널의 참여자가 바뀌었다", "channel.member.changed", { channelId: CH, members: [] }],
  ])("%s — 답할 승인을 다시 받는다", (_why, event, payload) => {
    const { fake, queryClient } = held();
    fake.serverEmit(event, payload);
    expect(stale(queryClient, APPROVALS)).toBe(true);
  });

  it("일을 시작하고 끝내는 것만으로는 다시 받지 않는다", () => {
    const { fake, queryClient } = held();
    fake.serverEmit("channel.work", { channelId: CH, agentIds: [AGENT], needsReply: false });
    expect(stale(queryClient, APPROVALS)).toBe(false);
  });

  it("어느 대화에 글이 오면 최근 대화를 다시 받는다 — 줄지어 와도 곧바로 한 번, 그 뒤로는 모아서", () => {
    vi.useFakeTimers();
    try {
      const { fake, queryClient } = held();
      const fresh = () => queryClient.setQueryData(RECENT, []);
      const say = () =>
        fake.serverEmit("channel.activity", {
          channelId: CH,
          conversationId: CH,
          seq: 1,
          authorType: "agent",
          authorId: AGENT,
          mentions: [],
        });
      say();
      expect(stale(queryClient, RECENT)).toBe(true);
      fresh();
      say();
      say();
      expect(stale(queryClient, RECENT)).toBe(false);
      vi.advanceTimersByTime(3_000);
      expect(stale(queryClient, RECENT)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("승인 알림", () => {
  let stub: ReturnType<typeof stubNotification>;
  /** 알림이 뜰 수 있는 판 — 권한 있음, 에이전트·채널 이름은 캐시에 */
  function armed(permission: NotificationPermission = "granted", role: string | null = "owner") {
    stub = stubNotification(permission);
    const s = setup();
    s.queryClient.setQueryData(qk.me, {
      user: { id: "u", handle: "owner" },
      workspaceId: "w",
      ...(role === null ? {} : { role }),
    });
    s.queryClient.setQueryData(qk.agents, [agentOf(AGENT, "dev")]);
    s.queryClient.setQueryData(qk.channels, [channel({ name: "일반" })]);
    return s;
  }
  afterEach(() => {
    stub.restore();
    // 이 묶음은 window.focus·document.visibilityState 를 흉내 낸다 — 다음 테스트로 새지 않게 되돌린다
    vi.restoreAllMocks();
  });

  it("다른 채널을 보고 있으면 알림을 띄우고, 누르면 그 승인의 세션 활동 탭으로 간다", () => {
    const { fake } = armed();
    screenNow.channelId = CH2;
    screenNow.conversationId = CH2;

    fake.serverEmit("approval.requested", { approval: approval() });

    expect(stub.made).toHaveLength(1);
    expect(stub.made[0]?.title).toBe("승인 필요. @dev가 Write를 실행하려고 합니다");
    expect(stub.made[0]?.options?.body).toBe("일반 채널");
    // jsdom 에는 창을 앞으로 내는 동작이 없다 — 가짜로 둬야 「구현되지 않음」 잡음이 나지 않는다
    vi.spyOn(window, "focus").mockImplementation(() => {});
    stub.made[0]?.click();
    expect(screenNow.opened).toEqual([`${CH}/${CH}`]);
  });

  /**
   * 브라우저 검증 D1 — 서버가 승인을 채널 룸에만 내보내 「다른 채널을 보고 있어도」(스펙 5.4)가 도달 불가였다.
   * 서버 쪽 팬아웃은 서버가 고친다. 웹은 프레임만 닿으면 되므로 여기서 잠근다:
   * 보고 있지 않은 채널의 요구도 **스토어에 들어가고**(사이드바·나중에 열 카드가 쓴다) **탭이 보여도 알린다**
   */
  it("보고 있지 않은 채널의 승인은 탭이 보여도 스토어에 들어가고 알린다(D1)", () => {
    const { fake } = armed();
    screenNow.channelId = CH2;
    expect(document.visibilityState).toBe("visible");

    fake.serverEmit("approval.requested", { approval: approval() });

    expect(useApprovalStore.getState().byChannel[CH]?.[APPROVAL]?.approval).toMatchObject({
      channelId: CH,
      status: "pending",
    });
    expect(stub.made).toHaveLength(1);
  });

  it("admin 도 알린다, member·역할 모름은 알리지 않는다 — 결정은 관리자 몫이다(팀 스펙 5장)", () => {
    for (const [role, n] of [
      ["admin", 1],
      ["member", 0],
      [null, 0],
    ] as const) {
      resetApprovalNotices();
      const { fake } = armed("granted", role);
      screenNow.channelId = CH2;
      fake.serverEmit("approval.requested", { approval: approval() });
      expect(stub.made, String(role)).toHaveLength(n);
      // 카드(스토어)에는 누구에게나 들어간다 — 결과는 모두에게 보인다
      expect(useApprovalStore.getState().byChannel[CH]?.[APPROVAL]).toBeDefined();
      stub.restore();
    }
  });

  /**
   * 승인 이벤트는 워크스페이스 방으로 온다 — 확인 카드(dodok_control)를 역할로만 거르면 남이 시킨 일의 알림이 admin 모두에게 뜬다.
   * 시킨 사람(requestedBy)이 나일 때만, 역할과 상관없이 알린다(제어 MCP 스펙 「확인 카드」 장)
   */
  it("확인 카드는 시킨 사람 본인에게만 알린다 — owner·admin 이라도 남의 것은 알리지 않고, member 라도 내 것은 알린다", () => {
    const control = (requestedBy: string | undefined) =>
      approval({
        kind: "dodok_control",
        toolCallId: undefined,
        toolName: "update_channel",
        title: "@dev 가 #일반 의 이름을 바꾸려 합니다",
        allowedDecisions: ["allow-once", "deny"],
        requestedBy,
      });
    const ME_ID = "01a00000-0000-7000-8000-000000000098";
    const OTHER = "01a00000-0000-7000-8000-000000000099";
    for (const [role, requestedBy, n] of [
      ["owner", OTHER, 0],
      ["admin", OTHER, 0],
      ["owner", undefined, 0],
      ["member", ME_ID, 1],
      ["owner", ME_ID, 1],
    ] as const) {
      resetApprovalNotices();
      const { fake, queryClient } = armed("granted", role);
      queryClient.setQueryData(qk.me, { user: { id: ME_ID, handle: "owner" }, workspaceId: "w", role });
      screenNow.channelId = CH2;
      fake.serverEmit("approval.requested", { approval: control(requestedBy) });
      expect(stub.made, `${role} · ${requestedBy}`).toHaveLength(n);
      expect(useApprovalStore.getState().byChannel[CH]?.[APPROVAL]).toBeDefined();
      stub.restore();
    }
  });

  it("보고 있는 세션의 승인은 알리지 않는다 — 카드가 이미 화면에 있다", () => {
    const { fake } = armed();
    screenNow.channelId = CH;
    screenNow.conversationId = CH;
    fake.serverEmit("approval.requested", { approval: approval() });
    expect(stub.made).toHaveLength(0);
    // 스토어에는 그대로 들어간다
    expect(useApprovalStore.getState().byChannel[CH]?.[APPROVAL]).toBeDefined();
  });

  it("같은 채널의 다른 세션을 보고 있으면 알린다 — 카드는 그 승인의 세션에만 있다(채널 세션 계획 판정 PS7)", () => {
    const { fake } = armed();
    screenNow.channelId = CH;
    screenNow.conversationId = uid(3_001);
    fake.serverEmit("approval.requested", { approval: approval() });
    expect(stub.made).toHaveLength(1);
  });

  it("탭이 숨겨져 있으면 보고 있는 세션이어도 알린다", () => {
    const { fake } = armed();
    screenNow.channelId = CH;
    screenNow.conversationId = CH;
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fake.serverEmit("approval.requested", { approval: approval() });
    expect(stub.made).toHaveLength(1);
  });

  /**
   * 사람 간 DM 태스크 5 리뷰 L1 — 부팅 직후 승인 되감기가 `GET /directs` 보다 먼저 오면 그 그룹 DM 은 어느 캐시에도 없다. 일반 채널
   * 규칙(admin 이상)으로 알리면 시킨 사람이 아닌 admin 에게 뜬다 — 종류를 모르면 알리지 않는다. 상세·보관 목록에 있으면 일반 채널 규칙
   */
  it("어느 캐시에도 없는 채널의 승인은 owner 에게도 알리지 않는다 — 카드(스토어)에는 들어가고, 상세·보관 목록 캐시에 있으면 알린다", () => {
    const { fake, queryClient } = armed();
    screenNow.channelId = CH;
    const unknown = uid(4_001);
    const id = (n: number) => uid(4_100 + n);
    fake.serverEmit("approval.requested", { approval: approval({ id: id(1), channelId: unknown }) });
    expect(stub.made).toHaveLength(0);
    expect(useApprovalStore.getState().byChannel[unknown]?.[id(1)]).toBeDefined();

    queryClient.setQueryData(qk.channel(unknown), channel({ id: unknown }));
    fake.serverEmit("approval.requested", { approval: approval({ id: id(2), channelId: unknown }) });
    expect(stub.made).toHaveLength(1);

    const archived = uid(4_002);
    queryClient.setQueryData(qk.archivedChannels, [
      channel({ id: archived, archivedAt: "2027-01-16T00:00:00.000Z" }),
    ]);
    fake.serverEmit("approval.requested", { approval: approval({ id: id(3), channelId: archived }) });
    expect(stub.made).toHaveLength(2);
  });

  it("이미 확정된 승인이 요구로 와도 알리지 않는다", () => {
    const { fake } = armed();
    screenNow.channelId = CH2;
    fake.serverEmit("approval.requested", {
      approval: approval({ status: "expired", reason: "timeout" }),
    });
    expect(stub.made).toHaveLength(0);
  });

  it("같은 승인이 프레임 둘로 와도 한 번만 울린다 — 다른 승인은 막히지 않는다", () => {
    const { fake } = armed();
    screenNow.channelId = CH2;

    // 어댑터가 전역·세션 프레임을 병합해 다시 발행한다(p2-t6 Ruling C) — 같은 승인이 두 번 온다
    fake.serverEmit("approval.requested", { approval: approval({ toolCallId: undefined }) });
    fake.serverEmit("approval.requested", { approval: approval({ toolCallId: "toolu_9" }) });
    expect(stub.made).toHaveLength(1);

    fake.serverEmit("approval.requested", { approval: approval({ id: APPROVAL2 }) });
    expect(stub.made).toHaveLength(2);
  });

  it("확정 프레임은 알린 기록을 지운다 — 집합이 끝없이 자라지 않게", () => {
    const { fake } = armed();
    screenNow.channelId = CH2;
    fake.serverEmit("approval.requested", { approval: approval() });
    expect(stub.made).toHaveLength(1);

    fake.serverEmit("approval.resolved", {
      approval: approval({ status: "allowed", decision: "allow-once", reason: "user" }),
    });

    // 서버는 확정된 승인에 requested 를 다시 내지 않으므로(approvals/service.ts 의 발행 이름은 병합된 행의
    // 상태를 따른다) 프레임 순서로는 잴 수 없다 — 기록이 비었는지는 알림 문을 직접 두드려 확인한다
    expect(notifyApproval(approval(), { visible: false, onClick: () => {} })).toBe(true);
  });

  it("권한을 안 줬으면 조용하다 — 카드가 정본이라 스토어는 그대로 채운다", () => {
    const { fake } = armed("default");
    screenNow.channelId = CH2;
    fake.serverEmit("approval.requested", { approval: approval() });
    expect(stub.made).toHaveLength(0);
    expect(useApprovalStore.getState().byChannel[CH]?.[APPROVAL]?.approval.status).toBe("pending");
  });

  // 채널이 어느 캐시에도 없으면 아예 알리지 않는다(위 「어느 캐시에도 없는 채널」) — 여기서는 상세 캐시로 종류만 안다. 목록이 없을 때
  // 알림이 사라지지 않게 하는 것은 셸이 채널 목록을 늘 드는 쪽(layout.test 「좁은 화면에서도 …」)
  it("에이전트·채널 목록은 없고 채널 상세만 있으면 일반 문구로 띄운다 — 알림 때문에 REST 를 부르지 않는다", () => {
    stub = stubNotification("granted");
    const { fake, queryClient } = setup();
    queryClient.setQueryData(qk.me, { user: { id: "u", handle: "owner" }, workspaceId: "w", role: "owner" });
    queryClient.setQueryData(qk.channel(CH), channel());
    screenNow.channelId = CH2;
    fake.serverEmit("approval.requested", { approval: approval({ toolName: undefined }) });
    expect(stub.made[0]?.title).toBe("승인 필요. 에이전트가 도구를 실행하려고 합니다");
    expect(stub.made[0]?.options?.body).toBeUndefined();
  });
});

describe("캐시 패치", () => {
  it("channel.created: 사이드바가 보는 채널 목록 끝에 더한다 — 목록을 아직 안 받았으면 만들지 않는다", () => {
    const { fake, queryClient } = setup();
    const created = channel({ id: CH2, name: "random" });

    // 목록을 받기 전(구독 전)에 온 것은 한 채널짜리 목록을 만들지 않는다 — 완전한 목록인 척하지 않게
    fake.serverEmit("channel.created", { channel: created });
    expect(queryClient.getQueryData(qk.channels)).toBeUndefined();

    queryClient.setQueryData(qk.channels, [channel()]);
    fake.serverEmit("channel.created", { channel: created });

    expect(queryClient.getQueryData<Channel[]>(qk.channels)?.map((c) => c.name)).toEqual([
      "general",
      "random",
    ]);
  });

  it("channel.created: 같은 id 가 두 번 와도 한 번만 — 늦게 온 것이 그새 바뀐 값을 되돌리지 않는다", () => {
    const { fake, queryClient } = setup();
    // 만든 사람 화면: useCreateChannel 이 넣은 뒤 이름이 바뀌었고, 그제야 created 가 닿는다
    queryClient.setQueryData(qk.channels, [channel({ name: "renamed" })]);

    fake.serverEmit("channel.created", { channel: channel({ name: "general" }) });
    fake.serverEmit("channel.created", { channel: channel({ name: "general" }) });

    expect(queryClient.getQueryData<Channel[]>(qk.channels)?.map((c) => c.name)).toEqual(["renamed"]);
  });

  it("channel.updated: 채널 목록의 같은 id 를 교체하고 [channel, id] 를 채운다", () => {
    const { fake, queryClient } = setup();
    const other = channel({ id: CH2, name: "random" });
    queryClient.setQueryData(qk.channels, [channel(), other]);

    fake.serverEmit("channel.updated", { channel: channel({ name: "renamed" }) });

    expect(queryClient.getQueryData<Channel[]>(qk.channels)?.map((c) => c.name)).toEqual([
      "renamed",
      "random",
    ]);
    expect(queryClient.getQueryData<Channel>(qk.channel(CH))?.name).toBe("renamed");
  });

  it("channel.updated: 목록을 아직 안 받았으면 목록은 만들지 않는다", () => {
    const { fake, queryClient } = setup();
    fake.serverEmit("channel.updated", { channel: channel({ name: "renamed" }) });
    expect(queryClient.getQueryData(qk.channels)).toBeUndefined();
    expect(queryClient.getQueryData<Channel>(qk.channel(CH))?.name).toBe("renamed");
  });

  it("channel.updated 보관: 사이드바 목록에서 빼고 [channel, id] 는 보관된 채널로, 보관 목록에 넣는다", () => {
    const { fake, queryClient } = setup();
    const other = channel({ id: CH2, name: "random" });
    queryClient.setQueryData(qk.channels, [channel(), other]);
    queryClient.setQueryData(qk.archivedChannels, []);
    const archived = channel({ archivedAt: "2027-01-16T00:00:00.000Z" });

    fake.serverEmit("channel.updated", { channel: archived });

    expect(queryClient.getQueryData<Channel[]>(qk.channels)?.map((c) => c.id)).toEqual([CH2]);
    expect(queryClient.getQueryData<Channel>(qk.channel(CH))?.archivedAt).toBe(archived.archivedAt);
    expect(queryClient.getQueryData<Channel[]>(qk.archivedChannels)?.map((c) => c.id)).toEqual([CH]);
  });

  it("channel.updated 보관 해제: 사이드바 목록의 만든 순서 자리로 돌아오고 보관 목록에서 빠진다", () => {
    const { fake, queryClient } = setup();
    // CH 가 먼저 만든 채널 — 서버 목록 순서(createdAt, id)대로 앞에 돌아와야 한다
    const later = channel({ id: CH2, name: "random", createdAt: "2027-01-16T08:00:00.000Z" });
    queryClient.setQueryData(qk.channels, [later]);
    queryClient.setQueryData(qk.archivedChannels, [channel({ archivedAt: "2027-01-16T00:00:00.000Z" })]);

    fake.serverEmit("channel.updated", { channel: channel() });

    expect(queryClient.getQueryData<Channel[]>(qk.channels)?.map((c) => c.id)).toEqual([CH, CH2]);
    expect(queryClient.getQueryData<Channel[]>(qk.archivedChannels)).toEqual([]);
    expect(queryClient.getQueryData<Channel>(qk.channel(CH))?.archivedAt).toBeNull();
  });

  it("channel.updated 보관: 보관 목록을 아직 안 받았으면 만들지 않는다", () => {
    const { fake, queryClient } = setup();
    fake.serverEmit("channel.updated", { channel: channel({ archivedAt: "2027-01-16T00:00:00.000Z" }) });
    expect(queryClient.getQueryData(qk.archivedChannels)).toBeUndefined();
  });

  it("channel.hidden: 보관 목록·사이드바 목록에서 빼고, 보지 않는 상세 캐시는 지우고 보고 있는 상세는 비우고 다시 받는다", () => {
    const { fake, queryClient } = setup();
    const CH3 = uid(77);
    const archivedAt = "2027-01-16T00:00:00.000Z";
    const live = channel({ id: CH2, name: "random" });
    // CH 는 보관을 놓친 탭이라 사이드바에 아직 남아 있다
    queryClient.setQueryData(qk.channels, [channel(), live]);
    queryClient.setQueryData(qk.archivedChannels, [
      channel({ archivedAt }),
      channel({ id: CH3, name: "old", archivedAt }),
    ]);
    queryClient.setQueryData(qk.channel(CH), channel({ archivedAt }));
    queryClient.setQueryData(qk.channel(CH2), live);
    // 지운 채널을 지금 보고 있는 화면 — 옛 데이터를 비우고 다시 받아 「찾을 수 없음」으로 바뀐다
    queryClient.setQueryData(qk.channel(CH3), channel({ id: CH3, name: "old", archivedAt }));
    const viewing = new QueryObserver(queryClient, {
      queryKey: qk.channel(CH3),
      queryFn: () => new Promise<Channel>(() => undefined),
      staleTime: Infinity,
    });
    const unsubscribe = viewing.subscribe(() => undefined);
    try {
      fake.serverEmit("channel.hidden", { channelIds: [CH, CH3] });

      expect(queryClient.getQueryData<Channel[]>(qk.archivedChannels)).toEqual([]);
      expect(queryClient.getQueryData<Channel[]>(qk.channels)?.map((c) => c.id)).toEqual([CH2]);
      expect(queryClient.getQueryState(qk.channel(CH))).toBeUndefined();
      expect(queryClient.getQueryState(qk.channel(CH3))).toMatchObject({
        data: undefined,
        fetchStatus: "fetching",
      });
      expect(queryClient.getQueryData<Channel>(qk.channel(CH2))).toEqual(live);
    } finally {
      unsubscribe();
    }
  });

  it("channel.hidden: 목록을 아직 안 받았으면 만들지 않는다", () => {
    const { fake, queryClient } = setup();
    fake.serverEmit("channel.hidden", { channelIds: [CH] });
    expect(queryClient.getQueryData(qk.channels)).toBeUndefined();
    expect(queryClient.getQueryData(qk.archivedChannels)).toBeUndefined();
  });

  it("channel.member.changed: [members, channelId] 를 통째로 바꾼다", () => {
    const { fake, queryClient } = setup();
    const member = ChannelMember.parse({
      id: uid(40),
      channelId: CH,
      memberType: "agent",
      memberId: AGENT,
      joinedAt: "2027-01-15T08:00:00.000Z",
    });
    queryClient.setQueryData(qk.members(CH), []);

    fake.serverEmit("channel.member.changed", { channelId: CH, members: [member] });

    expect(queryClient.getQueryData(qk.members(CH))).toEqual([member]);
  });

  it("agents.changed: 에이전트 목록과 채널 멤버를 다시 받게 낡은 것으로 둔다 — 찾기 목록은 건드리지 않는다", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(qk.agents, []);
    queryClient.setQueryData(qk.members(CH), []);
    queryClient.setQueryData(qk.members(CH2), []);
    queryClient.setQueryData(qk.discoverOf("runner"), []);

    fake.serverEmit("agents.changed", {});

    expect(queryClient.getQueryState(qk.agents)?.isInvalidated).toBe(true);
    // 보관하면 서버는 channel.member.changed 를 내지 않는다 — 멤버 줄·멘션 후보가 보관한 에이전트를 내려놓게
    expect(queryClient.getQueryState(qk.members(CH))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.members(CH2))?.isInvalidated).toBe(true);
    // 고르는 중인 등록 대화상자의 목록을 다시 부르지 않는다(adapter.status 의 exact 와 같은 까닭)
    expect(queryClient.getQueryState(qk.discoverOf("runner"))?.isInvalidated).toBe(false);
  });

  it("people.changed: [people] 를 통째로 바꾼다", () => {
    const { fake, queryClient } = setup();
    const people = [{ id: uid(30), handle: "mina", displayName: "미나", role: "member" as const }];
    fake.serverEmit("people.changed", { people });
    expect(queryClient.getQueryData(qk.people)).toEqual(people);
  });

  it("people.changed: 받는 중이던 목록의 옛 응답이 늦게 와도 덮지 않는다 — 다시 받는다", async () => {
    const { fake, queryClient } = setup();
    const person = (displayName: string) => ({
      id: uid(30),
      handle: "mina",
      displayName,
      role: "member" as const,
    });
    let respondOld: (people: unknown) => void = () => {};
    const queryFn = vi
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise((resolve) => (respondOld = resolve)))
      .mockResolvedValue([person("새 이름")]);
    const unsubscribe = new QueryObserver(queryClient, { queryKey: qk.people, queryFn }).subscribe(() => {});
    try {
      fake.serverEmit("people.changed", { people: [person("새 이름")] });
      respondOld([person("옛 이름")]);
      await vi.waitFor(() => expect(queryClient.getQueryState(qk.people)?.fetchStatus).toBe("idle"));
      expect(queryClient.getQueryData(qk.people)).toEqual([person("새 이름")]);
      expect(queryFn).toHaveBeenCalledTimes(2);

      // 받는 중이 아니면 다시 받지 않는다 — 이벤트가 전체 목록을 싣고 온다
      fake.serverEmit("people.changed", { people: [person("또 새 이름")] });
      expect(queryFn).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("people.changed: 멤버 표·대기 초대는 다시 받게 낡은 것으로 둔다(다른 관리자의 가입·역할·비활성화)", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(qk.teamMembers, []);
    queryClient.setQueryData(qk.invites, []);
    fake.serverEmit("people.changed", { people: [] });
    expect(queryClient.getQueryState(qk.teamMembers)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.invites)?.isInvalidated).toBe(true);
  });

  it("people.changed 에서 내 역할이 me 와 다르면 me 를 다시 받는다 — 같으면 부르지 않는다", async () => {
    const { fake, queryClient } = setup();
    const me = { user: { id: uid(30), handle: "mina" }, workspaceId: "w", role: "admin" };
    queryClient.setQueryData(qk.me, me);
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ...me, role: "member" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    try {
      fake.serverEmit("people.changed", {
        people: [{ id: uid(30), handle: "mina", displayName: "미나", role: "admin" }],
      });
      expect(fetch).not.toHaveBeenCalled();
      fake.serverEmit("people.changed", {
        people: [{ id: uid(30), handle: "mina", displayName: "미나", role: "member" }],
      });
      await vi.waitFor(() => expect(queryClient.getQueryData<{ role?: string }>(qk.me)?.role).toBe("member"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["승격", "member", "admin"],
    ["강등", "admin", "member"],
  ] as const)(
    "people.changed 에서 내 역할이 바뀌면(%s) 에이전트 목록을 새 역할로 다시 받는다 — 받는 중이던 첫 목록도",
    async (_, from, to) => {
      const { fake, queryClient } = setup();
      const me = { user: { id: uid(30), handle: "mina" }, workspaceId: "w", role: from as string };
      queryClient.setQueryData(qk.me, me);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify({ ...me, role: to }), { status: 200 })),
      );
      const answers: Array<(list: string) => void> = [];
      const queryFn = () => new Promise<string>((resolve) => answers.push(resolve));
      const found = vi.fn(async () => []);
      const people = (role: "admin" | "member") => [
        { id: uid(30), handle: "mina", displayName: "미나", role },
      ];
      const observed = [
        new QueryObserver(queryClient, { queryKey: qk.agents, queryFn, staleTime: 60_000 }),
        new QueryObserver(queryClient, { queryKey: qk.discoverOf("runner"), queryFn: found }),
      ].map((o) => o.subscribe(() => {}));
      const list = () => queryClient.getQueryData(qk.agents);
      try {
        expect(answers).toHaveLength(1);
        fake.serverEmit("people.changed", { people: people(from) });
        expect(answers).toHaveLength(1);

        // 첫 받기 중 — 옛 역할의 응답이 뒤늦게 와도 남지 않는다
        fake.serverEmit("people.changed", { people: people(to) });
        expect(answers).toHaveLength(2);
        answers[0]?.(from);
        answers[1]?.(to);
        await vi.waitFor(() => expect(list()).toBe(to));
        await vi.waitFor(() => expect(queryClient.getQueryData<{ role?: string }>(qk.me)?.role).toBe(to));

        // 받아 둔 목록 — 새 목록이 올 때까지 옛 목록을 비우지 않는다(열린 화면이 사라지지 않게)
        fake.serverEmit("people.changed", { people: people(from) });
        expect(answers).toHaveLength(3);
        expect(list()).toBe(to);
        answers[2]?.(from);
        await vi.waitFor(() => expect(list()).toBe(from));
        expect(found).toHaveBeenCalledTimes(1);
      } finally {
        for (const unsubscribe of observed) unsubscribe();
        vi.unstubAllGlobals();
      }
    },
  );

  it("setup.status: [setup, status] 를 통째로 바꾸고 남은 Gateway 의 토큰 목록만 다시 받게 낡은 것으로 둔다", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData([...qk.bridgeTokens, "gw-live"], []);
    queryClient.setQueryData([...qk.bridgeTokens, "gw-gone"], []);
    const status = { gateways: [{ id: "gw-live" }] } as unknown as SetupStatus;
    fake.serverEmit("setup.status", { status });
    expect(queryClient.getQueryData(qk.setupStatus)).toBe(status);
    expect(queryClient.getQueryState([...qk.bridgeTokens, "gw-live"])?.isInvalidated).toBe(true);
    // 지워진 Gateway 의 목록을 다시 부르면 404 — 그대로 둔다(쓰는 카드가 사라지면 gcTime 뒤 걷힌다)
    expect(queryClient.getQueryState([...qk.bridgeTokens, "gw-gone"])?.isInvalidated).toBe(false);
  });

  it("ops.event: [ops, status] 의 unacked 를 곧바로 덮고 상태·사건 목록은 다시 받게 낡은 것으로 둔다 — 상태가 아직 없으면 만들지 않는다", () => {
    const { fake, queryClient } = setup();
    const event = eventOf(1);
    fake.serverEmit("ops.event", { event, unacked: { warn: 1, error: 0 } });
    expect(queryClient.getQueryData(qk.opsStatus)).toBeUndefined();

    queryClient.setQueryData(qk.opsStatus, opsStatusOf({ runsToday: 7 }));
    queryClient.setQueryData(qk.opsEvents(undefined), { pages: [], pageParams: [] });
    fake.serverEmit("ops.event", { event, unacked: { warn: 2, error: 1 } });
    const status = queryClient.getQueryData<OpsStatus>(qk.opsStatus);
    expect(status?.unacked).toEqual({ warn: 2, error: 1 });
    expect(status?.runsToday).toBe(7);
    expect(queryClient.getQueryState(qk.opsEvents(undefined))?.isInvalidated).toBe(true);
    // 배지 밖의 칸(디스크·버전·런 수)은 사건이 바꿨을 수 있다 — 상태도 다시 받게 낡은 것으로 둔다(브라우저 검증 D1)
    expect(queryClient.getQueryState(qk.opsStatus)?.isInvalidated).toBe(true);
  });

  it("adapter.status: [adapter] 에 병합한다 — capabilities 는 유지, 아직 없으면 만들지 않는다", () => {
    const { fake, queryClient } = setup();
    const down = { ...TEST_GATEWAY, gateway: "down", bridge: "down" } as const;
    fake.serverEmit("adapter.status", { provider: "openclaw", gateways: [down] });
    expect(queryClient.getQueryData(qk.adapter)).toBeUndefined();

    const capabilities = { agentsList: true, configSet: false };
    const cached: AdapterStatusResponse = { ...ADAPTER_OK, capabilities };
    queryClient.setQueryData(qk.adapter, cached);
    const reconnecting = { ...TEST_GATEWAY, gateway: "reconnecting", bridge: "down" } as const;
    fake.serverEmit("adapter.status", { provider: "openclaw", gateways: [reconnecting] });

    // Gateway 목록을 통째로 바꾼다 — 점·배너·운영 화면이 저마다 모은다
    expect(queryClient.getQueryData(qk.adapter)).toEqual({
      provider: "openclaw",
      gateways: [reconnecting],
      capabilities,
    });
  });

  it("adapter.status: Gateway 의 id·이름 집합이 바뀌면 에이전트 목록을 낡게 한다 — 상태만 바뀌면 그대로(리뷰 I1)", () => {
    const { fake, queryClient } = setup();
    const HOME = { ...TEST_GATEWAY, id: "gw-home", name: "집" } as const;
    queryClient.setQueryData(qk.adapter, { ...ADAPTER_OK, gateways: [TEST_GATEWAY, HOME] });
    queryClient.setQueryData(qk.agents, []);
    queryClient.setQueryData(qk.discoverOf("openclaw"), []);
    const agentsStale = () => queryClient.getQueryState(qk.agents)?.isInvalidated;

    // 상태만 바뀜 — 에이전트 줄이 보이는 이름은 그대로라 다시 받지 않는다
    fake.serverEmit("adapter.status", {
      provider: "openclaw",
      gateways: [TEST_GATEWAY, { ...HOME, gateway: "reconnecting", bridge: "down" }],
    });
    expect(agentsStale()).toBe(false);

    // 이름 바꿈
    fake.serverEmit("adapter.status", {
      provider: "openclaw",
      gateways: [TEST_GATEWAY, { ...HOME, name: "본가" }],
    });
    expect(agentsStale()).toBe(true);

    // 지움 — 다른 탭의 에이전트 줄이 「Gateway가 삭제됨」을 보이게
    queryClient.setQueryData(qk.agents, []);
    fake.serverEmit("adapter.status", { provider: "openclaw", gateways: [TEST_GATEWAY] });
    expect(agentsStale()).toBe(true);
    // 찾기 목록은 [agents] 아래 키지만 건드리지 않는다 — 지운 Gateway 의 찾기를 다시 부르면 404 다
    expect(queryClient.getQueryState(qk.discoverOf("openclaw"))?.isInvalidated).toBe(false);
  });

  it("adapter.status: 어댑터 캐시가 아직 없으면 에이전트 목록을 건드리지 않는다", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(qk.agents, []);
    fake.serverEmit("adapter.status", { provider: "openclaw", gateways: [TEST_GATEWAY] });
    expect(queryClient.getQueryState(qk.agents)?.isInvalidated).toBe(false);
  });

  it("adapter.status: OpenClaw 가 아닌 어댑터의 상태는 [adapter] 를 건드리지 않는다(판정 P7)", () => {
    const { fake, queryClient } = setup();
    const cached: AdapterStatusResponse = ADAPTER_OK;
    queryClient.setQueryData(qk.adapter, cached);
    fake.serverEmit("adapter.status", { provider: "runner", runners: { connected: 0, tokens: 1 } });
    expect(queryClient.getQueryData(qk.adapter)).toEqual(cached);
  });

  it("adapter.status(runner): 「러너」 탭의 러너·프로젝트를 낡게 한다 — 붙고 끊길 때마다 온다. 둘러보기(분당 60번)·OpenClaw 것은 아니다", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(qk.runners(), []);
    queryClient.setQueryData(qk.runnerProjects("r1"), []);
    queryClient.setQueryData(qk.runnerFs("r1", "src", ""), { entries: [], truncated: false });
    queryClient.setQueryData(qk.discoverOf("openclaw"), []);
    fake.serverEmit("adapter.status", { provider: "openclaw", gateways: [] });
    expect(queryClient.getQueryState(qk.runners())?.isInvalidated).toBe(false);
    fake.serverEmit("adapter.status", { provider: "runner", runners: { connected: 1, tokens: 1 } });
    expect(queryClient.getQueryState(qk.runners())?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.runnerProjects("r1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.runnerFs("r1", "src", ""))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(qk.discoverOf("openclaw"))?.isInvalidated).toBe(false);
  });

  it("adapter.status(runner): 작성기 위 상태 줄의 권한 상한(대화 줄·새 세션 창의 agent-ceilings)도 낡게 한다 [리뷰 건 1]", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(agentSettingsKeys.of("c1"), []);
    queryClient.setQueryData(agentSettingsKeys.ceilings("ch1"), []);
    fake.serverEmit("adapter.status", { provider: "openclaw", gateways: [] });
    expect(queryClient.getQueryState(agentSettingsKeys.of("c1"))?.isInvalidated).toBe(false);
    fake.serverEmit("adapter.status", { provider: "runner", runners: { connected: 1, tokens: 1 } });
    expect(queryClient.getQueryState(agentSettingsKeys.of("c1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(agentSettingsKeys.ceilings("ch1"))?.isInvalidated).toBe(true);
  });

  it("agents.changed: 「러너」 탭 프로젝트 줄(에이전트 수)을 낡게 한다 — 러너 목록·둘러보기는 그대로", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(qk.runners(), []);
    queryClient.setQueryData(qk.runnerProjects("r1"), []);
    queryClient.setQueryData(qk.runnerFs("r1", "src", ""), { entries: [], truncated: false });
    fake.serverEmit("agents.changed", {});
    expect(queryClient.getQueryState(qk.runnerProjects("r1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.runners())?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(qk.runnerFs("r1", "src", ""))?.isInvalidated).toBe(false);
  });

  it("connections.changed refreshes the tree — 연결 목록·러너 목록·프로젝트를 낡게 한다, 둘러보기·에이전트는 그대로", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(qk.connections, { gateways: [], runners: [], projects: [] });
    queryClient.setQueryData(qk.runners(), []);
    queryClient.setQueryData(qk.runnerProjects("r1"), []);
    queryClient.setQueryData(qk.runnerFs("r1", "src", ""), { entries: [], truncated: false });
    queryClient.setQueryData(qk.agents, []);
    fake.serverEmit("connections.changed", {});
    expect(queryClient.getQueryState(qk.connections)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.runners())?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.runnerProjects("r1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.runnerFs("r1", "src", ""))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(qk.agents)?.isInvalidated).toBe(false);
  });
});

describe("작성 중·알림", () => {
  it("typing 은 그 세션의 작성 중 저장소에 기록한다 — 같은 채널의 다른 세션에는 보이지 않는다(판정 PS7)", () => {
    const { fake } = setup();
    fake.serverEmit("typing", { channelId: CH, conversationId: CH, actorType: "agent", actorId: AGENT });
    expect(typingActors(useTypingStore.getState(), CH, Date.now())).toEqual([
      { actorType: "agent", actorId: AGENT },
    ]);
    expect(typingActors(useTypingStore.getState(), uid(3_001), Date.now())).toEqual([]);
  });

  it("system.notice 는 수준별 토스트 — info 4초·warn 6초·error 유지", () => {
    const { fake } = setup();
    fake.serverEmit("system.notice", { level: "info", message: "알림" });
    fake.serverEmit("system.notice", { level: "warn", message: "주의" });
    fake.serverEmit("system.notice", { level: "error", message: "오류" });

    expect(toast.info).toHaveBeenCalledWith("알림", { duration: 4_000 });
    expect(toast.warning).toHaveBeenCalledWith("주의", { duration: 6_000 });
    expect(toast.error).toHaveBeenCalledWith("오류", { duration: Infinity });
    expect(NOTICE_DURATION_MS).toEqual({ info: 4_000, warn: 6_000, error: Infinity });
  });
});

describe("러너 에이전트 세션 설정 [세션 설정 스펙 5.2·S9]", () => {
  const row = (over: object = {}) => ({
    agentId: AGENT,
    model: null,
    effort: null,
    permissionMode: null,
    contextPercent: 10,
    ceiling: null,
    context: null,
    models: [],
    ...over,
  });
  const breakdown = (percentage: number) => ({
    model: "claude-opus-5-5",
    totalTokens: percentage * 1000,
    maxTokens: 100_000,
    percentage,
    categories: [{ name: "Messages", tokens: percentage * 1000, kind: "used" }],
  });

  it("conversation.agent_settings — 대화 키는 줄 그대로, 스레드 키는 값만 바꾸고 그 스레드의 컨텍스트 %·세부는 둔다 [Review Focus 5 · 작성기 칩 스펙 5.3]", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(agentSettingsKeys.of(CH), [row()]);
    queryClient.setQueryData(agentSettingsKeys.of(CH, uid(77)), [
      row({ contextPercent: 70, context: breakdown(70) }),
    ]);
    queryClient.setQueryData(agentSettingsKeys.of(CH2), [row()]);
    fake.serverEmit("conversation.agent_settings", {
      channelId: CH,
      conversationId: CH,
      settings: row({ model: "opus", permissionMode: "plan", contextPercent: 42, context: breakdown(42) }),
    });
    expect(queryClient.getQueryData(agentSettingsKeys.of(CH))).toEqual([
      row({ model: "opus", permissionMode: "plan", contextPercent: 42, context: breakdown(42) }),
    ]);
    expect(queryClient.getQueryData(agentSettingsKeys.of(CH, uid(77)))).toEqual([
      row({ model: "opus", permissionMode: "plan", contextPercent: 70, context: breakdown(70) }),
    ]);
    // 다른 대화는 그대로
    expect(queryClient.getQueryData(agentSettingsKeys.of(CH2))).toEqual([row()]);
  });

  it("conversation.agents — 그 대화의 초대 목록을 갈아 끼우고 그 대화의 상태 줄을 낡게 둔다, 다른 대화는 그대로 [세션 에이전트 초대 스펙 5.3]", () => {
    const { fake, queryClient } = setup();
    const invited = [{ agentId: uid(91), invitedBy: USER, invitedAt: "2026-11-13T00:00:00.000Z" }];
    queryClient.setQueryData(invitedAgentKeys.of(CH), []);
    queryClient.setQueryData(invitedAgentKeys.of(CH2), []);
    queryClient.setQueryData(agentSettingsKeys.of(CH), [row()]);
    fake.serverEmit("conversation.agents", { channelId: CH, conversationId: CH, invited });
    expect(queryClient.getQueryData(invitedAgentKeys.of(CH))).toEqual(invited);
    expect(queryClient.getQueryData(invitedAgentKeys.of(CH2))).toEqual([]);
    expect(queryClient.getQueryState(agentSettingsKeys.of(CH))?.isInvalidated).toBe(true);
  });

  it("끝난 run.state 는 그 대화의 상태 줄을 낡게 둔다 — 컨텍스트 % 를 다시 받는다", () => {
    const { fake, queryClient } = setup();
    queryClient.setQueryData(agentSettingsKeys.of(CH), [row()]);
    fake.serverEmit("run.state", { run: runState({ id: RUN, status: "streaming" }) });
    expect(queryClient.getQueryState(agentSettingsKeys.of(CH))?.isInvalidated).toBe(false);
    fake.serverEmit("run.state", { run: runState({ id: RUN, status: "done" }) });
    expect(queryClient.getQueryState(agentSettingsKeys.of(CH))?.isInvalidated).toBe(true);
  });
});
