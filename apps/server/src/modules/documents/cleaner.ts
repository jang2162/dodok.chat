import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { DocumentFormat } from "@dodok/shared";
import { apiError } from "../../http/errors";
import { isBundled } from "../../runtime";
import type { CleanResult } from "./clean";
import type { CleanAnswer } from "./worker";

/**
 * 정리를 워커 스레드에서 시간과 메모리를 묶어 돌린다. 서버는 프로세스 하나라 여기서 하면 문서 하나가 모두를 멈춘다 — 겹친 요소처럼 파서를
 * 느리게 하는 글은 막는 목록을 늘 앞지른다. 워커는 문서마다 새로 띄우고, 넘으면 끝낸다
 */
export type Cleaner = (source: string, format: DocumentFormat) => Promise<CleanResult>;

export const CLEAN_TIMEOUT_MS = 5_000;
const AT_ONCE = 2;
/** 기다리는 수가 이만큼이면 받지 않는다 — 원문을 메모리에 쥐고 기다린다 */
const WAITING_MAX = 16;

function startWorker(source: string, format: DocumentFormat): Worker {
  const options = { workerData: { source, format }, resourceLimits: { maxOldGenerationSizeMb: 256 } };
  if (isBundled()) return new Worker(new URL("./documents-worker.js", import.meta.url), options);
  // 소스로 돌 때(tsx·vitest) — 워커가 TypeScript 를 읽게 tsx 를 먼저 싣는다
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return new Worker(new URL("./worker.ts", import.meta.url), { ...options, execArgv: ["--import", tsx] });
}

const SLOW = "문서를 정리하는 데 너무 오래 걸립니다. 문서를 나누거나 단순하게 수정하세요";

export function createCleaner(
  opts: { timeoutMs?: number; start?: (source: string, format: DocumentFormat) => Worker } = {},
): Cleaner {
  const start = opts.start ?? startWorker;
  const waiting: (() => void)[] = [];
  let running = 0;

  /** 기다리는 것이 있으면 자리를 그대로 넘긴다 */
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };

  const one = (source: string, format: DocumentFormat): Promise<CleanResult> =>
    new Promise((resolve, reject) => {
      let worker: Worker;
      try {
        worker = start(source, format);
      } catch (err) {
        release();
        throw err;
      }
      const timer = setTimeout(() => {
        reject(apiError("VALIDATION", SLOW));
        void worker.terminate();
      }, opts.timeoutMs ?? CLEAN_TIMEOUT_MS);
      worker.once("message", (answer: CleanAnswer) => {
        if (answer.ok) resolve(answer.result);
        else reject(apiError("VALIDATION", answer.message ?? SLOW));
        void worker.terminate();
      });
      worker.once("error", (err) => {
        // 메모리 한도를 넘은 것도 보낸 쪽이 고칠 일이다
        const heavy = (err as { code?: unknown }).code === "ERR_WORKER_OUT_OF_MEMORY";
        reject(heavy ? apiError("VALIDATION", SLOW) : err);
      });
      // 자리는 답한 때가 아니라 스레드가 끝난 때 넘긴다 — 끝나는 중인 워커도 메모리를 쥐고 있다
      worker.once("exit", () => {
        clearTimeout(timer);
        release();
        reject(new Error("문서 정리 워커가 답 없이 끝났습니다")); // 이미 답했으면 아무 일도 없다
      });
    });

  return async (source, format) => {
    if (running >= AT_ONCE) {
      if (waiting.length >= WAITING_MAX)
        throw apiError("RATE_LIMITED", "문서를 처리하는 중입니다. 잠시 뒤 다시 시도하세요");
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else running++;
    return one(source, format);
  };
}
