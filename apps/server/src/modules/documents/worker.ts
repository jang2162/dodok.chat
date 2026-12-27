import { parentPort, workerData } from "node:worker_threads";
import type { DocumentFormat } from "@dodok/shared";
import { CleanError, type CleanResult, cleanDocument } from "./clean";

/** 문서 하나를 정리하고 끝나는 워커 — 답은 하나다 */
export type CleanAnswer = { ok: true; result: CleanResult } | { ok: false; message: string | null };

const { source, format } = workerData as { source: string; format: DocumentFormat };
let answer: CleanAnswer;
try {
  answer = { ok: true, result: cleanDocument(source, format) };
} catch (err) {
  // 고칠 수 있는 까닭만 글로 보낸다 — 나머지는 우리 쪽 문제라 부른 쪽이 던진다
  if (!(err instanceof CleanError)) throw err;
  answer = { ok: false, message: err.message };
}
parentPort?.postMessage(answer);
