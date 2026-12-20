import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { HighlightEngine, HighlightResult } from "./codeHighlight";
import type { CodeReply, CodeRequest } from "./codeWorker";
import { createWorkerEngine } from "./codeWorkerClient";

/** 시험이 대신 답하는 워커 */
class FakeWorker extends EventTarget {
  static all: FakeWorker[] = [];
  asked: CodeRequest[] = [];
  ended = false;
  constructor() {
    super();
    FakeWorker.all.push(this);
  }
  postMessage(request: CodeRequest) {
    this.asked.push(request);
  }
  terminate() {
    this.ended = true;
  }
  reply(data: CodeReply) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}
const worker = () => FakeWorker.all.at(-1)!;
const paint = (code: string) => expect.objectContaining({ paint: "typescript", code });
const result = (content: string): HighlightResult => ({ tokens: [[{ content }]] });

beforeEach(() => {
  FakeWorker.all = [];
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 떠서 ts 문법까지 받은 엔진 */
async function open(): Promise<HighlightEngine> {
  const opening = createWorkerEngine();
  worker().reply({ ready: true });
  const engine = await opening;
  const loading = engine.loadLanguage("typescript");
  worker().reply({ loaded: "typescript" });
  await loading;
  return engine;
}
/** 맡기고, 지금까지의 답을 본다(`"기다림"` 이면 아직) */
function ask(engine: HighlightEngine, code: string, wanted = () => true) {
  const job: { answer: unknown } = { answer: "기다림" };
  void Promise.resolve(engine.tokens(code, "typescript", wanted)).then((r) => (job.answer = r));
  return job;
}
const flush = () => vi.advanceTimersByTimeAsync(0);

test("하나가 끝난 뒤에 다음 것을 맡긴다", async () => {
  const engine = await open();
  const [a, b] = [ask(engine, "가"), ask(engine, "나")];
  expect(worker().asked).toEqual([{ load: "typescript" }, paint("가")]);
  worker().reply({ painted: result("가") });
  await flush();
  expect(a.answer).toEqual(result("가"));
  expect(worker().asked.at(-1)).toEqual(paint("나"));
  worker().reply({ painted: null });
  await flush();
  expect(b.answer).toBeNull();
  expect(FakeWorker.all).toHaveLength(1);
});

test("시간이 넘으면 워커를 끝내고, 기다리던 코드는 새 워커가 문법부터 받아 잇는다", async () => {
  const engine = await open();
  const [sick, next] = [ask(engine, "병든 코드"), ask(engine, "보통 코드")];
  const first = worker();
  await vi.advanceTimersByTimeAsync(1_250);
  expect(first.ended).toBe(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(first.ended).toBe(true);
  expect(sick.answer).toBeNull();
  expect(FakeWorker.all).toHaveLength(2);
  expect(worker().asked).toEqual([{ load: "typescript" }]);
  // 문법을 받는 시간은 세지 않는다
  await vi.advanceTimersByTimeAsync(60_000);
  expect(next.answer).toBe("기다림");
  worker().reply({ loaded: "typescript" });
  expect(worker().asked.at(-1)).toEqual(paint("보통 코드"));
  // 끝낸 워커가 늦게 보낸 답은 다음 코드의 답이 아니다
  first.reply({ painted: result("병든 코드") });
  await flush();
  expect(next.answer).toBe("기다림");
  worker().reply({ painted: result("보통 코드") });
  await flush();
  expect(next.answer).toEqual(result("보통 코드"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(FakeWorker.all).toHaveLength(2);
});

test("아무도 보지 않게 된 코드는 차례가 오면 건너뛰고, 칠하던 것은 기다리는 코드가 있을 때만 그만둔다", async () => {
  const engine = await open();
  let seen = true;
  const gone = ask(engine, "닫은 파일", () => seen);
  const skipped = ask(engine, "지나간 블록", () => seen);
  seen = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(worker().ended).toBe(false);
  const next = ask(engine, "새 파일");
  const first = worker();
  await vi.advanceTimersByTimeAsync(500);
  expect(first.ended).toBe(true);
  expect([gone.answer, skipped.answer]).toEqual([undefined, undefined]);
  worker().reply({ loaded: "typescript" });
  expect(worker().asked).toEqual([{ load: "typescript" }, paint("새 파일")]);
  expect(next.answer).toBe("기다림");
});

test("긴 코드는 더 오래 기다리고, 워커가 그보다 먼저 스스로 그치게 한다", async () => {
  const engine = await open();
  const long = "a".repeat(100_000);
  ask(engine, long);
  expect(worker().asked.at(-1)).toEqual({ paint: "typescript", code: long, ms: 3_000 });
  await vi.advanceTimersByTimeAsync(3_250);
  expect(worker().ended).toBe(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(FakeWorker.all[0]!.ended).toBe(true);
});

test("새 언어의 문법을 기다리는 코드도 아무도 보지 않는 코드를 그만두게 한다", async () => {
  const engine = await open();
  ask(engine, "닫은 파일", () => false);
  let seen = true;
  ask(engine, "닫을 파일", () => seen);
  seen = false;
  void engine.loadLanguage("go");
  await vi.advanceTimersByTimeAsync(250);
  expect(FakeWorker.all[0]!.ended).toBe(true);
  expect(worker().asked).toEqual([{ load: "go" }]);
});

test("문법을 받는 동안 다른 언어는 먼저 칠하고, 문법을 못 받은 언어만 거절한다", async () => {
  const engine = await open();
  const loading = engine.loadLanguage("go");
  loading.catch(() => {});
  const ts = ask(engine, "가");
  worker().reply({ painted: result("가") });
  worker().reply({ loaded: "go", error: "404" });
  await expect(loading).rejects.toThrow("404");
  expect(ts.answer).toEqual(result("가"));
});

test("문법을 못 받은 언어의 코드는 놓아주고 그 문법을 다시 청하지 않는다", async () => {
  const engine = await open();
  const [sick, next] = [ask(engine, "병든 코드"), ask(engine, "보통 코드")];
  await vi.advanceTimersByTimeAsync(1_750);
  expect(sick.answer).toBeNull();
  // 새 워커가 문법부터 다시 받는데 그사이 끊겼다
  worker().reply({ loaded: "typescript", error: "404" });
  await flush();
  expect(next.answer).toBeUndefined();
  expect(worker().asked).toEqual([{ load: "typescript" }]);
});

test("새 워커를 만들지 못하면 기다리던 코드를 모두 놓아준다", async () => {
  const engine = await open();
  const [sick, next] = [ask(engine, "병든 코드"), ask(engine, "보통 코드")];
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        throw new DOMException("막힘", "SecurityError");
      }
    },
  );
  await vi.advanceTimersByTimeAsync(1_750);
  expect([sick.answer, next.answer]).toEqual([undefined, undefined]);
  await expect(engine.loadLanguage("go")).rejects.toThrow("막힘");
});

test("워커를 만들 수 없거나 조각을 받지 못하면 거절하고 다시 띄우지 않는다", async () => {
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        throw new DOMException("막힘", "SecurityError");
      }
    },
  );
  await expect(createWorkerEngine()).rejects.toThrow("막힘");

  vi.stubGlobal("Worker", FakeWorker);
  const opening = createWorkerEngine();
  worker().dispatchEvent(new Event("error"));
  await expect(opening).rejects.toThrow();
  expect(worker().ended).toBe(true);

  const engine = await open();
  const [running, waiting] = [ask(engine, "가"), ask(engine, "나")];
  worker().dispatchEvent(new Event("error"));
  await flush();
  expect([running.answer, waiting.answer]).toEqual([undefined, undefined]);
  expect(ask(engine, "다").answer).toBe("기다림");
  await expect(engine.loadLanguage("go")).rejects.toThrow();
  expect(FakeWorker.all).toHaveLength(2);
});
