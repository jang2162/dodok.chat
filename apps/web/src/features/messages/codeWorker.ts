import type { HighlightResult, LanguageId } from "./codeHighlight";
import { createShikiEngine } from "./shikiEngine";

/** 화면 → 워커. 칠하기는 앞의 것이 끝난 뒤에만, 문법을 받은 언어로만 온다 */
export type CodeRequest = { load: LanguageId } | { paint: LanguageId; code: string; ms: number };
/** 워커 → 화면. `ready` 는 조각을 받아 처음 한 번 */
export type CodeReply =
  | { ready: true }
  | { loaded: LanguageId; error?: string }
  | { painted: HighlightResult | null };

/** 요청을 받는 함수를 낸다 — 시험이 워커 없이 같은 것을 돌린다 */
export function serveCode(reply: (message: CodeReply) => void): (request: CodeRequest) => Promise<void> {
  const engine = createShikiEngine();
  void engine.then(() => reply({ ready: true }));
  return async (request) => {
    const shiki = await engine;
    if ("load" in request) {
      await shiki.loadLanguage(request.load).then(
        () => reply({ loaded: request.load }),
        (error: unknown) => reply({ loaded: request.load, error: String(error) }),
      );
      return;
    }
    let painted: HighlightResult | null = null;
    try {
      painted = shiki.paint(request.code, request.paint, request.ms);
    } catch {
      // 칠하지 않는다
    }
    reply({ painted });
  };
}

// 워커로 떴을 때만 — 시험은 이 모듈을 화면 쪽에서 불러온다
if (typeof document === "undefined") {
  const serve = serveCode((message) => postMessage(message));
  addEventListener("message", (event: MessageEvent<CodeRequest>) => void serve(event.data));
}
