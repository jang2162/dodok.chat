import { type CodeReply, type CodeRequest, serveCode } from "./codeWorker";

/** 시험용 — jsdom 에는 Worker 가 없다. `codeWorker.ts` 가 하는 일을 화면 쪽에서 그대로 한다 */
export class InlineCodeWorker extends EventTarget {
  #ended = false;
  #serve = serveCode((data: CodeReply) => {
    if (!this.#ended) this.dispatchEvent(new MessageEvent("message", { data }));
  });
  postMessage(request: CodeRequest) {
    void this.#serve(request);
  }
  terminate() {
    this.#ended = true;
  }
}
