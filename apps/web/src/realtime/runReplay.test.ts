import type { RunEvent } from "@dodok/shared";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { useRunStore } from "@/features/runs/runStore";
import { createFakeSocket } from "../../test/fakeSocket";
import { RUN, runEvent, runState, textDelta, uid } from "../../test/fixtures";
import { createRunReplay, forgetRunText } from "./runReplay";

beforeEach(() => useRunStore.getState().reset());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const text = () => useRunStore.getState().runs[RUN]?.text;

describe("재생 REST 의 제한과 끊기", () => {
  /** 끊어야만 끝나는 REST */
  function hangingRest() {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((_url, init) => {
        const signal = init?.signal as AbortSignal;
        signals.push(signal);
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("abort"))));
      }),
    );
    return signals;
  }
  function setup() {
    const fake = createFakeSocket();
    fake.socket.connected = true;
    useRunStore.getState().applyState(runState());
    return { fake, replay: createRunReplay(fake.wire) };
  }

  it("REST 가 10초 매달리면 끊고 소켓 재생으로 물러난다", async () => {
    vi.useFakeTimers();
    const signals = hangingRest();
    const { fake, replay } = setup();
    fake.onAck("run.events.replay", () => ({
      ok: true,
      data: { run: runState(), events: [textDelta(1, "a")] },
    }));
    const done = replay.fromStart(runState());
    replay.live(textDelta(2, "b"));
    await vi.advanceTimersByTimeAsync(9_900);
    expect(signals[0]?.aborted).toBe(false);
    expect(text()).toBe("");
    await vi.advanceTimersByTimeAsync(200);
    await done;
    expect(signals[0]?.aborted).toBe(true);
    expect(text()).toBe("ab");
  });

  it("새 재생은 앞 재생을 끊는다 — 앞 것은 소켓 재생으로 물러나지 않고 바로 끝난다", async () => {
    const signals = hangingRest();
    const { fake, replay } = setup();
    const old = replay.fromStart(runState());
    void replay.fromStart(runState());
    await old;
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    expect(fake.sentOf("run.events.replay")).toEqual([]);
  });

  it("앞 재생이 소켓 재생을 기다리는 중이어도 새 재생이 끝나면 실시간이 바로 이어진다", async () => {
    const answers: Array<(res: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() => new Promise((resolve) => answers.push(resolve))),
    );
    const { fake, replay } = setup();
    fake.onAck("run.events.replay", () => new Promise(() => undefined));
    const old = replay.fromStart(runState());
    answers[0]?.(new Response("{}", { status: 503 }));
    await vi.waitFor(() => expect(fake.sentOf("run.events.replay")).toHaveLength(1));
    const next = replay.fromStart(runState());
    await old;
    answers[1]?.(new Response(JSON.stringify({ events: [textDelta(1, "a")] })));
    await next;
    replay.live(textDelta(2, "b"));
    expect(text()).toBe("ab");
  });

  it("앞 재생이 모아 둔 실시간은 새 재생이 넘겨받는다 — 새 재생이 실패해도 남는다", async () => {
    const answers: Array<(res: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() => new Promise((resolve) => answers.push(resolve))),
    );
    const { replay } = setup();
    void replay.fromStart(runState());
    replay.live(textDelta(1, "a"));
    const next = replay.fromStart(runState());
    replay.live(textDelta(2, "b"));
    answers[1]?.(new Response("{}", { status: 503 }));
    await next;
    expect(text()).toBe("ab");
  });

  it("소켓이 끊기면 도는 재생을 끊고 모아 둔 것을 흘린다", async () => {
    const signals = hangingRest();
    const { fake, replay } = setup();
    const done = replay.fromStart(runState());
    replay.live(textDelta(3, "c"));
    fake.socket.connected = false;
    replay.disconnected();
    await done;
    expect(signals[0]?.aborted).toBe(true);
    expect(text()).toBe("c");
  });
});

/**
 * 순서를 섞은 재생 — 소켓은 보낸 순서대로, REST 는 아무 순서로나 답한다. 어떤 차례로 섞여도 끝에는 서버의 글과 같아야 한다.
 * 씨앗을 고정한 작은 판이다. 재생을 고치면 REPLAY_FUZZ_SEEDS=600 으로 넓혀 돌린다
 */
describe("뒤섞인 순서에서도 글이 끝까지 맞는다", () => {
  type Mix = { drops?: true; reconnect?: true; reenter?: true; remove?: true; restFail: number };
  const MIXES: Record<string, Mix> = {
    순서만: { restFail: 0 },
    "REST 실패": { restFail: 0.5 },
    "나갔다 들어옴": { reenter: true, restFail: 0.2 },
    재접속: { reconnect: true, restFail: 0.2 },
    "막힘(resync)": { drops: true, restFail: 0 },
    모두: { drops: true, reconnect: true, reenter: true, restFail: 0.2 },
    "모두와 글 지움": { drops: true, reconnect: true, reenter: true, remove: true, restFail: 0.2 },
  };
  const SEEDS = Number(process.env.REPLAY_FUZZ_SEEDS ?? 200);

  function random(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  /** 약속 사슬이 다 돌 때까지 */
  const settle = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };

  async function simulate(seed: number, mix: Mix): Promise<{ got: string; want: string }> {
    const r = random(seed);
    useRunStore.getState().reset();
    const log: RunEvent[] = [];
    /** 글이 지워진 때의 마지막 seq — 그 뒤 서버 재생에는 글이 없다 */
    let removedAt = 0;
    const read = (afterSeq: number) =>
      log.filter((e) => e.seq > afterSeq && (removedAt === 0 || e.type !== "TEXT_MESSAGE_CONTENT"));
    let toClient: Array<() => void> = [];
    let toServer: Array<() => void> = [];
    const rest: Array<{ afterSeq: number; fail: boolean; events?: RunEvent[]; done(r: Response): void }> = [];
    const lost = new Set<() => void>();
    let subscribed = false;
    let told = false;

    const socket = {
      connected: true,
      timeout: () => ({
        emitWithAck: (_event: string, { afterSeq }: { afterSeq: number }) =>
          new Promise((resolve, reject) => {
            const lose = () => reject(new Error("disconnected"));
            lost.add(lose);
            toServer.push(() => {
              const events = read(afterSeq);
              toClient.push(() => {
                lost.delete(lose);
                resolve({ ok: true, data: { run: runState(), events } });
              });
            });
          }),
      }),
    };
    vi.stubGlobal(
      "fetch",
      (url: string) =>
        new Promise<Response>((done) =>
          rest.push({ afterSeq: Number(/afterSeq=(\d+)/.exec(url)?.[1]), fail: r() < mix.restFail, done }),
        ),
    );
    const replay = createRunReplay(socket as never);
    const store = useRunStore.getState;

    const enter = () => {
      subscribed = true;
      told = false;
      toClient.push(() => {
        store().applyState(runState());
        void replay.fromStart(runState());
      });
    };
    const send = (e: RunEvent) => {
      log.push(e);
      if (!subscribed) return;
      // 막힌 소켓 — 서버는 이벤트를 버리고 다시 맞추라고 한 번 알린다
      if (mix.drops && toClient.length >= 4) {
        if (!told)
          toClient.push(() => {
            store().applyState(runState());
            void replay.resync(runState());
          });
        told = true;
        return;
      }
      told = false;
      toClient.push(() => replay.live(e));
    };
    const next = () => {
      const seq = log.length + 1;
      send(
        r() < 0.3
          ? runEvent({
              type: "TEXT_MESSAGE_CONTENT",
              seq,
              subagentRunId: uid(401),
              messageId: "s",
              delta: "#",
            })
          : textDelta(seq, `${seq},`),
      );
    };
    const remove = () => {
      removedAt = log.length;
      if (!subscribed) return;
      toClient.push(() => {
        store().forgetText(RUN);
        replay.forgetText(RUN);
      });
    };
    /** REST 하나를 한 걸음 — 서버가 읽는 때와 답이 닿는 때가 다르다 */
    const stepRest = () => {
      const i = Math.floor(r() * rest.length);
      const q = rest[i];
      if (!q) return;
      if (!q.events) {
        q.events = read(q.afterSeq).filter((e) => !("subagentRunId" in e));
        return;
      }
      rest.splice(i, 1);
      const [status, body] = q.fail ? [503, {}] : [200, { events: q.events }];
      q.done({ ok: status < 400, status, text: async () => JSON.stringify(body) } as Response);
    };
    const disconnect = () => {
      socket.connected = false;
      subscribed = false;
      toClient = [];
      toServer = [];
      for (const lose of lost) lose();
      lost.clear();
      replay.disconnected();
    };
    const connect = () => {
      socket.connected = true;
      enter();
    };
    const drain = async () => {
      while (toClient.length || toServer.length || rest.length) {
        toClient.shift()?.();
        toServer.shift()?.();
        stepRest();
        await settle();
      }
    };

    for (let i = 0; i < 4; i++) next();
    enter();
    for (let step = 0; step < 70; step++) {
      const x = r();
      if (mix.remove && step === 35) remove();
      if (x < 0.45) next();
      else if (x < 0.7) toClient.shift()?.();
      else if (x < 0.8) toServer.shift()?.();
      else if (x < 0.94) stepRest();
      else if (x < 0.97) {
        if (mix.reconnect) (socket.connected ? disconnect : connect)();
      } else if (mix.reenter && subscribed) {
        // 떠난 사이의 이벤트는 오지 않는다
        subscribed = false;
        next();
        next();
        enter();
      }
      await settle();
    }
    if (!socket.connected) connect();
    for (let i = 0; i < 3; i++) {
      await drain();
      next();
    }
    await drain();

    const got = text() ?? "";
    const wrote = log.flatMap((e) =>
      e.type === "TEXT_MESSAGE_CONTENT" && !("subagentRunId" in e) ? [e.delta] : [],
    );
    if (removedAt === 0) return { got, want: wrote.join("") };
    // 지운 뒤의 글이 어디까지 남는가는 그 뒤에 다시 받았는가에 달렸다 — 지우기 전의 글만 없으면 된다
    return {
      got: got
        .split(",")
        .filter((n) => n !== "" && Number(n) <= removedAt)
        .join(","),
      want: "",
    };
  }

  it.each(Object.entries(MIXES))("%s", { timeout: 300_000 }, async (_name, mix) => {
    const wrong: Array<{ seed: number; got: string; want: string }> = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const result = await simulate(seed, mix);
      if (result.got !== result.want) wrong.push({ seed, ...result });
    }
    expect(wrong).toEqual([]);
  });
});

describe("지운 답의 글을 걷기", () => {
  const written = runEvent({
    type: "TEXT_MESSAGE_CONTENT",
    seq: 1,
    subagentRunId: uid(401),
    messageId: "s",
    delta: "비밀",
  });
  function watched(answers: Array<Promise<RunEvent[]>>) {
    const qc = new QueryClient();
    const queryFn = vi.fn(() => answers.shift() ?? Promise.resolve<RunEvent[]>([]));
    const off = new QueryObserver(qc, { queryKey: qk.runEvents(RUN), queryFn }).subscribe(() => undefined);
    const forget = (fresh: boolean) =>
      forgetRunText(qc, createRunReplay(createFakeSocket().wire), RUN, fresh);
    return { qc, queryFn, off, forget };
  }

  it("받는 중인 기록은 새로 안 지움일 때만 버린다 — 이미 알던 지움이면 그 응답에 글이 없다", () => {
    const { queryFn, off, forget } = watched([new Promise(() => undefined)]);
    forget(false);
    expect(queryFn).toHaveBeenCalledTimes(1);
    forget(true);
    expect(queryFn).toHaveBeenCalledTimes(2);
    off();
  });

  it("받아 둔 기록에 글이 있을 때만 다시 받는다", async () => {
    const { qc, queryFn, off, forget } = watched([Promise.resolve([written])]);
    await vi.waitFor(() => expect(qc.getQueryData(qk.runEvents(RUN))).toEqual([written]));
    forget(false);
    await vi.waitFor(() => expect(qc.getQueryData(qk.runEvents(RUN))).toEqual([]));
    expect(queryFn).toHaveBeenCalledTimes(2);
    forget(true);
    expect(queryFn).toHaveBeenCalledTimes(2);
    off();
  });
});
