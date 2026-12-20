import { afterEach, beforeEach, expect, test, vi } from "vitest";

class PasswordException extends Error {}
class InvalidPDFException extends Error {}

type Task = { promise: Promise<unknown>; destroy: ReturnType<typeof vi.fn> };
const getDocument = vi.fn<(params: Record<string, unknown>) => Task>();
const workerDestroy = vi.fn();

vi.mock("pdfjs-dist/legacy/build/pdf.min.mjs", () => ({
  version: "9.9.9",
  VerbosityLevel: { ERRORS: 0 },
  PDFWorker: { create: () => ({ destroy: workerDestroy }) },
  getDocument: (params: Record<string, unknown>) => getDocument(params),
  PasswordException,
  InvalidPDFException,
}));
vi.mock("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url", () => ({ default: "/assets/pdf-worker.js" }));

const { openPdf, PdfBroken, PdfLocked } = await import("./pdf");

class FakeWorker extends EventTarget {
  static made: FakeWorker[] = [];
  terminate = vi.fn();
  constructor(
    readonly url: string,
    readonly options: WorkerOptions,
  ) {
    super();
    FakeWorker.made.push(this);
  }
}

const bytes = () => new Uint8Array([1, 2, 3]).buffer;
const task = (promise: Promise<unknown>): Task => {
  // 실제 작업처럼 놓으면 조용히 끝난다
  promise.catch(() => {});
  return { promise, destroy: vi.fn(() => Promise.resolve()) };
};
const never = new Promise<never>(() => {});

/** 크기 600×800 인 쪽 — render 가 받은 것을 남긴다 */
function fakePage(size = { width: 600, height: 800 }, promise: Promise<unknown> = Promise.resolve()) {
  type Render = (params: { viewport: { scale: number } }) => { promise: Promise<unknown>; cancel(): void };
  const render = vi.fn<Render>(() => ({ promise, cancel: vi.fn() }));
  return {
    render,
    cleanup: vi.fn(),
    getViewport: ({ scale }: { scale: number }) => ({
      scale,
      width: size.width * scale,
      height: size.height * scale,
    }),
  };
}
async function open(page: ReturnType<typeof fakePage>) {
  getDocument.mockReturnValue(task(Promise.resolve({ numPages: 3, getPage: async () => page })));
  return openPdf(bytes(), new AbortController().signal);
}

beforeEach(() => {
  vi.stubGlobal("Worker", FakeWorker);
  FakeWorker.made = [];
  getDocument.mockReset();
  workerDestroy.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

test("wasm 과 XFA 를 끄고 글자표·글꼴·대체 파일을 이 출처에서만 받는다", async () => {
  await open(fakePage());
  const params = getDocument.mock.calls[0]![0];
  expect(params).toMatchObject({ useWasm: false, enableXfa: false });
  for (const [key, dir] of [
    ["cMapUrl", "cmaps"],
    ["standardFontDataUrl", "standard_fonts"],
    ["wasmUrl", "wasm"],
  ] as const)
    expect(params[key]).toBe(`${location.origin}/assets/pdfjs-9.9.9/${dir}/`);
  expect(FakeWorker.made.map((w) => [w.url, w.options])).toEqual([
    ["/assets/pdf-worker.js", { type: "module" }],
  ]);
});

test("암호가 걸린 것과 읽지 못하는 것을 가른다", async () => {
  getDocument.mockReturnValueOnce(task(Promise.reject(new PasswordException("need"))));
  await expect(openPdf(bytes(), new AbortController().signal)).rejects.toBeInstanceOf(PdfLocked);
  for (const error of [new InvalidPDFException("bad"), new Error("root")]) {
    getDocument.mockReturnValueOnce(task(Promise.reject(error)));
    await expect(openPdf(bytes(), new AbortController().signal)).rejects.toBeInstanceOf(PdfBroken);
  }
  // 열지 못한 것도 워커를 남기지 않는다
  expect(FakeWorker.made).toHaveLength(3);
  await vi.waitFor(() => {
    for (const w of FakeWorker.made) expect(w.terminate).toHaveBeenCalledTimes(1);
  });
});

test("워커 파일을 받지 못한 것은 깨진 파일이 아니다 — 다시 열면 새 워커로 된다", async () => {
  getDocument.mockReturnValueOnce(task(never));
  const opening = openPdf(bytes(), new AbortController().signal);
  FakeWorker.made[0]!.dispatchEvent(new Event("error"));
  const error = await opening.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(PdfBroken);

  await open(fakePage());
  expect(FakeWorker.made).toHaveLength(2);
});

test("여는 중에 끊으면 작업을 놓고 AbortError 로 거절한다", async () => {
  const loading = task(never);
  getDocument.mockReturnValue(loading);
  const ac = new AbortController();
  const opening = openPdf(bytes(), ac.signal);
  ac.abort();
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(loading.destroy).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(FakeWorker.made[0]!.terminate).toHaveBeenCalledTimes(1));
});

test("이미 끊긴 신호로는 워커를 만들지 않는다", async () => {
  await expect(openPdf(bytes(), AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(FakeWorker.made).toHaveLength(0);
});

test("close 는 두 번 불러도 한 번만 놓는다", async () => {
  const loading = task(Promise.resolve({ numPages: 3, getPage: async () => fakePage() }));
  getDocument.mockReturnValue(loading);
  const doc = await openPdf(bytes(), new AbortController().signal);
  expect(doc.pageCount).toBe(3);
  doc.close();
  doc.close();
  expect(loading.destroy).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(FakeWorker.made[0]!.terminate).toHaveBeenCalledTimes(1));
});

test.each([
  ["배율 1", 1, 300, { width: 300, height: 400 }],
  ["배율 2", 2, 300, { width: 600, height: 800 }],
  ["배율 3 도 2 로", 3, 300, { width: 600, height: 800 }],
  ["긴 변은 4096 까지", 2, 3000, { width: 3072, height: 4096 }],
])("캔버스 픽셀 — %s", async (_, dpr, cssWidth, want) => {
  vi.stubGlobal("devicePixelRatio", dpr);
  const page = fakePage();
  const doc = await open(page);
  const first = await doc.page(1);
  expect(first).toMatchObject({ width: 600, height: 800 });
  const canvas = document.createElement("canvas");
  await first.draw(canvas, cssWidth, new AbortController().signal);
  expect({ width: canvas.width, height: canvas.height }).toEqual(want);
  expect(page.render.mock.calls[0]![0].viewport.scale).toBeCloseTo(want.width / 600);
  // 그린 쪽의 그림·명령은 놓는다 — 300쪽을 다 지나도 쌓이지 않게
  expect(page.cleanup).toHaveBeenCalledTimes(1);
});

test("그리는 중에 끊으면 그리기를 멈추고 AbortError 로 거절한다", async () => {
  let fail!: (e: unknown) => void;
  const page = fakePage(undefined, new Promise((_, reject) => (fail = reject)));
  const doc = await open(page);
  const ac = new AbortController();
  const drawing = (await doc.page(1)).draw(document.createElement("canvas"), 300, ac.signal);
  ac.abort();
  expect(page.render.mock.results[0]!.value.cancel).toHaveBeenCalledTimes(1);
  fail(new Error("cancelled"));
  await expect(drawing).rejects.toMatchObject({ name: "AbortError" });
});

test("그리지 못하면 그 까닭으로 거절한다", async () => {
  const doc = await open(fakePage(undefined, Promise.reject(new Error("bad page"))));
  await expect(
    (await doc.page(1)).draw(document.createElement("canvas"), 300, new AbortController().signal),
  ).rejects.toThrow("bad page");
});

test("답하지 않는 워커도 닫으면 끊는다", async () => {
  vi.useFakeTimers();
  try {
    const loading = task(Promise.resolve({ numPages: 1, getPage: async () => fakePage() }));
    loading.destroy.mockReturnValue(never);
    getDocument.mockReturnValue(loading);
    const doc = await openPdf(bytes(), new AbortController().signal);
    doc.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWorker.made[0]!.terminate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
