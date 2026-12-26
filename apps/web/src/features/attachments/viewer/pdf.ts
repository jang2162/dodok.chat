// @ts-expect-error 줄인 파일에는 타입 선언이 없다 — 아래에서 패키지의 타입을 입힌다
import * as minified from "pdfjs-dist/legacy/build/pdf.min.mjs";
// `?worker` 로 부르면 다이어그램 틀의 이름(`mmd-`)으로 나간다(vite.config.ts `worker`)
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

const pdfjs: typeof import("pdfjs-dist") = minified;

/** 글자표·표준 글꼴·wasm 을 대신하는 JS — build/pdfAssets.ts 가 이 자리에 낸다 */
const ASSETS = new URL(`${import.meta.env.BASE_URL}assets/pdfjs-${pdfjs.version}/`, location.origin).href;

/** 화면이 이보다 촘촘해도 더 그리지 않는다 */
const MAX_RATIO = 2;
/** iOS 는 캔버스가 이 정사각형보다 크면 그리지 않는다 */
const MAX_SIDE = 4096;
/** 바쁜 워커는 멈추라는 말에 답하지 않는다 — 이만큼 기다린 뒤 끊는다 */
const RELEASE_MS = 1000;

/** 암호가 걸렸다 */
export class PdfLocked extends Error {}
/** 읽지 못했다 */
export class PdfBroken extends Error {}

export type PdfPage = {
  /** 배율 1 의 크기(CSS px, 회전 반영) */
  width: number;
  height: number;
  /** 폭을 cssWidth 로 맞춰 그린다. signal 로 끊으면 AbortError 로 거절 */
  draw(canvas: HTMLCanvasElement, cssWidth: number, signal: AbortSignal): Promise<void>;
};
export type PdfDoc = { pageCount: number; page(n: number): Promise<PdfPage>; close(): void };

const aborted = () => new DOMException("그만둔 일", "AbortError");

/**
 * PDF 를 연다. 워커를 직접 띄워 넘긴다 — PDF.js 에 맡기면 워커를 한 번 못 받았을 때(오프라인) 그 사실을 페이지가 끝날 때까지
 * 기억해, 다시 열어도 되지 않는다
 */
export async function openPdf(data: ArrayBuffer, signal: AbortSignal): Promise<PdfDoc> {
  if (signal.aborted) throw aborted();
  const port = new Worker(workerUrl, { type: "module" });
  const verbosity = pdfjs.VerbosityLevel.ERRORS;
  const worker = pdfjs.PDFWorker.create({ port, verbosity });
  const task = pdfjs.getDocument({
    data: new Uint8Array(data),
    worker,
    verbosity,
    // CSP 에 wasm-unsafe-eval 이 없다 — JPEG2000·JBIG2 는 wasmUrl 의 JS 로 푼다
    useWasm: false,
    enableXfa: false,
    cMapUrl: `${ASSETS}cmaps/`,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
    wasmUrl: `${ASSETS}wasm/`,
  });

  let released = false;
  const close = () => {
    if (released) return;
    released = true;
    // 답을 받아야 이 파일의 글꼴이 문서에서 걷힌다
    const answered = task.destroy().catch(() => {});
    const waited = new Promise((resolve) => setTimeout(resolve, RELEASE_MS));
    void Promise.race([answered, waited]).then(() => {
      worker.destroy();
      port.terminate();
    });
  };

  const listening = new AbortController();
  try {
    const doc = await new Promise<Awaited<typeof task.promise>>((resolve, reject) => {
      task.promise.then(resolve, (error: unknown) =>
        reject(error instanceof pdfjs.PasswordException ? new PdfLocked() : new PdfBroken(String(error))),
      );
      port.addEventListener("error", () => reject(new Error("PDF 워커를 불러오지 못했습니다")), listening);
      signal.addEventListener("abort", () => reject(aborted()), listening);
    });
    return { pageCount: doc.numPages, page: async (n) => toPage(await doc.getPage(n)), close };
  } catch (error) {
    close();
    throw error;
  } finally {
    listening.abort();
  }
}

type PageProxy = Awaited<ReturnType<Awaited<ReturnType<typeof pdfjs.getDocument>["promise"]>["getPage"]>>;

function toPage(page: PageProxy): PdfPage {
  const { width, height } = page.getViewport({ scale: 1 });
  return {
    width,
    height,
    async draw(canvas, cssWidth, signal) {
      if (signal.aborted) throw aborted();
      const wanted = (cssWidth * Math.min(devicePixelRatio, MAX_RATIO)) / width;
      const scale = Math.min(wanted, MAX_SIDE / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const drawing = page.render({ canvas, viewport: page.getViewport({ scale }) });
      const cancel = () => drawing.cancel();
      signal.addEventListener("abort", cancel);
      try {
        await drawing.promise;
      } catch (error) {
        throw signal.aborted ? aborted() : error;
      } finally {
        signal.removeEventListener("abort", cancel);
        // 쪽의 그림·그리기 명령을 놓는다 — 다시 그릴 때 다시 읽는다
        page.cleanup();
      }
    },
  };
}
