import type { HighlightEngine, HighlightResult, LanguageId } from "./codeHighlight";
import type { CodeReply, CodeRequest } from "./codeWorker";
import workerUrl from "./codeWorker?worker&url";

/**
 * 한 코드를 기다리는 시간의 상한 — 문법 정규식은 50자짜리 코드에서도 끝나지 않을 수 있고, 도는 정규식은 워커를 끝내야 멈춘다.
 * 그동안 다른 코드가 기다리므로 짧은 코드는 짧게 잡는다. 길이를 더하면 100 KB 에 3.5초다(PC 에서 보통 코드는 2초 안)
 */
const limitOf = (code: string) => 1_500 + code.length / 50;
/** 워커가 스스로 그치는 것은 이만큼 앞선다 — 그때는 거기까지 칠한 것이 남는다 */
const MARGIN_MS = 500;
/**
 * 시간을 재는 간격. 화면이 멈춘 동안은 한 번으로 세어, 그사이 와 있던 결과를 받기 전에 워커를 끝내지 않는다.
 * 아무도 보지 않게 된 코드는 다른 코드가 기다리고 있으면 다음 간격에 그만둔다
 */
const TICK_MS = 250;

type Task = {
  code: string;
  lang: LanguageId;
  wanted: () => boolean;
  done: (result: HighlightResult | null | undefined) => void;
};

/**
 * 워커에서 칠하는 엔진. 코드를 하나씩 맡기고, 시간이 넘으면 워커를 끝낸 뒤 새 워커로 남은 코드를 잇는다.
 * 워커를 띄우지 못하거나 조각을 받지 못하면 거절한다 — 화면 쪽에서 대신 칠하지 않는다
 */
export function createWorkerEngine(): Promise<HighlightEngine> {
  const queue: Task[] = [];
  const loading = new Map<LanguageId, { resolve: () => void; reject: (error: Error) => void }>();
  let running: Task | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;
  let failure: Error | undefined;

  // 지금 워커의 것 — 새 워커는 문법을 다시 받는다
  let worker: Worker | undefined;
  let asked = new Set<LanguageId>();
  let loaded = new Set<LanguageId>();

  return new Promise((ready, unavailable) => {
    const send = (request: CodeRequest) => worker?.postMessage(request);

    const ask = (lang: LanguageId) => {
      if (asked.has(lang)) return;
      asked.add(lang);
      send({ load: lang });
    };

    const settle = (result: HighlightResult | null | undefined) => {
      clearInterval(watch);
      const task = running;
      running = undefined;
      task?.done(result);
    };

    const fail = (error: Error) => {
      failure = error;
      worker?.terminate();
      worker = undefined;
      settle(undefined);
      for (const task of queue.splice(0)) task.done(undefined);
      for (const { reject } of loading.values()) reject(error);
      loading.clear();
      unavailable(error);
    };

    const start = () => {
      asked = new Set();
      loaded = new Set();
      try {
        worker = new Worker(workerUrl, { type: "module" });
      } catch (error) {
        fail(error as Error);
        return;
      }
      const mine = worker;
      mine.addEventListener("error", () => {
        if (mine === worker) fail(new Error("코드를 칠하는 워커를 불러오지 못했다"));
      });
      mine.addEventListener("message", ({ data }: MessageEvent<CodeReply>) => {
        if (mine === worker) receive(data);
      });
    };

    const restart = () => {
      worker?.terminate();
      start();
      for (const lang of loading.keys()) ask(lang);
    };

    const run = (task: Task) => {
      running = task;
      const limit = limitOf(task.code);
      let ticks = 0;
      watch = setInterval(() => {
        const late = ++ticks * TICK_MS >= limit;
        // 새 언어의 문법을 기다리는 코드는 아직 줄에 없다
        const others = loading.size > 0 || queue.some((other) => other.wanted());
        if (!late && (task.wanted() || !others)) return;
        restart();
        settle(late ? null : undefined);
        next();
      }, TICK_MS);
      send({ paint: task.lang, code: task.code, ms: limit - MARGIN_MS });
    };

    /** 문법을 받은 것 가운데 먼저 온 것을 맡긴다 */
    const next = () => {
      let i = 0;
      while (!running && i < queue.length) {
        const task = queue[i]!;
        if (task.wanted() && !loaded.has(task.lang)) {
          ask(task.lang);
          i++;
          continue;
        }
        queue.splice(i, 1);
        if (task.wanted()) run(task);
        else task.done(undefined);
      }
    };

    const receive = (reply: CodeReply) => {
      if ("ready" in reply) ready(engine);
      else if ("painted" in reply) settle(reply.painted);
      else {
        const { loaded: lang, error } = reply;
        const waiter = loading.get(lang);
        loading.delete(lang);
        if (error === undefined) {
          loaded.add(lang);
          waiter?.resolve();
        } else {
          asked.delete(lang);
          waiter?.reject(new Error(error));
          for (const task of queue.filter((t) => t.lang === lang)) {
            queue.splice(queue.indexOf(task), 1);
            task.done(undefined);
          }
        }
      }
      next();
    };

    const engine: HighlightEngine = {
      loadLanguage: (lang) =>
        new Promise((resolve, reject) => {
          if (failure) return reject(failure);
          loading.set(lang, { resolve, reject });
          ask(lang);
        }),
      tokens: (code, lang, wanted) =>
        new Promise((done) => {
          if (failure) return done(undefined);
          queue.push({ code, lang, wanted, done });
          next();
        }),
    };

    start();
  });
}
