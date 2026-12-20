import type { Attachment } from "@dodok/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { uid } from "../../../../test/fixtures";
import { attachmentSource, FileMissing, localSource } from "./source";

const ID = uid(700);
const file = (over: Partial<Attachment> = {}): Attachment => ({
  id: ID,
  kind: "file",
  name: "a.log",
  mime: "application/octet-stream",
  size: 10,
  url: `artifact://${ID}`,
  ...over,
});
const signal = () => new AbortController().signal;

/** 조각을 하나씩 내는 응답 — 끝까지 읽었는지, 끊었는지 본다 */
function respond(chunks: string[], status = 200) {
  const cancel = vi.fn();
  let i = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        const chunk = chunks[i++];
        if (chunk === undefined) c.close();
        else c.enqueue(new TextEncoder().encode(chunk));
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return { fetch, cancel };
}
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
afterEach(() => vi.unstubAllGlobals());

describe("서버 파일", () => {
  test("첨부 주소를 부르고 전부 준다 — 신호를 넘긴다", async () => {
    const { fetch } = respond(["abc", "def"]);
    const source = attachmentSource(file())!;
    expect(source).toMatchObject({
      id: ID,
      name: "a.log",
      kind: "text",
      downloadHref: `/api/v1/attachments/${ID}?download=1`,
    });
    const s = signal();
    const got = await source.load(s);
    expect(text(got.bytes)).toBe("abcdef");
    expect(got.truncated).toBe(false);
    // PDF.js 가 버퍼를 통째로 가져간다
    expect(got.bytes.buffer.byteLength).toBe(6);
    expect(fetch.mock.calls[0]![0]).toBe(`/api/v1/attachments/${ID}`);
    expect(fetch.mock.calls[0]![1]!.signal).toBe(s);
  });

  test("상한을 넘으면 거기서 끊고 그만큼만 준다", async () => {
    const { cancel } = respond(["abc", "def", "ghi"]);
    const got = await attachmentSource(file())!.load(signal(), 5);
    expect([text(got.bytes), got.truncated]).toEqual(["abcde", true]);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test("상한과 딱 맞으면 잘린 것이 아니다", async () => {
    const { cancel } = respond(["abc", "def"]);
    const got = await attachmentSource(file())!.load(signal(), 6);
    expect([text(got.bytes), got.truncated]).toEqual(["abcdef", false]);
    expect(cancel).not.toHaveBeenCalled();
  });

  test("404 는 없는 파일, 그 밖의 실패는 아니다", async () => {
    respond(["{}"], 404);
    await expect(attachmentSource(file())!.load(signal())).rejects.toBeInstanceOf(FileMissing);
    respond(["{}"], 500);
    const error = await attachmentSource(file())!
      .load(signal())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(FileMissing);
  });

  test("보일 이름을 주어도 종류는 첨부 이름으로 정한다", () => {
    const report = file({ name: "report.pdf", mime: "application/pdf" });
    expect(attachmentSource(report, "보고서")).toMatchObject({ name: "보고서", kind: "pdf" });
    expect(attachmentSource(file({ name: "a.zip" }), "보고서.md")).toBeUndefined();
    expect(attachmentSource(file({ name: "a.ts" }), "코드")).toMatchObject({
      name: "코드",
      fileName: "a.ts",
    });
  });

  test("사진, 바깥 주소, 열 수 없는 종류는 없다", () => {
    expect(attachmentSource(file({ kind: "image", name: "a.svg", mime: "image/png" }))).toBeUndefined();
    expect(attachmentSource(file({ url: "https://x.test/a.log" }))).toBeUndefined();
    expect(attachmentSource(file({ name: "a.zip" }))).toBeUndefined();
  });
});

describe("보내기 전 파일", () => {
  const local = (body: string, name = "a.md") => localSource("k1", new File([body], name))!;

  test("서버를 부르지 않고 같은 결과를 준다 — 내려받기는 없다", async () => {
    const { fetch } = respond([]);
    const source = local("abcdef");
    expect(source).toMatchObject({ id: "k1", name: "a.md", kind: "markdown" });
    expect(source.downloadHref).toBeUndefined();
    const all = await source.load(signal());
    const cut = await source.load(signal(), 5);
    const exact = await source.load(signal(), 6);
    expect([all, cut, exact].map((g) => [text(g.bytes), g.truncated])).toEqual([
      ["abcdef", false],
      ["abcde", true],
      ["abcdef", false],
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("열 수 없는 종류는 없다", () => {
    expect(localSource("k1", new File(["x"], "a.zip"))).toBeUndefined();
  });
});
